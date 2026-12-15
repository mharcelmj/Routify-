<?php

declare(strict_types=1);

namespace App\Services;

use App\Auth\AuthContext;
use App\Config\Database;
use App\Core\Env;
use App\Core\HttpException;
use App\Patterns\Observer\TrackingEvent;
use App\Patterns\Observer\TrackingSubject;
use App\Repositories\ActivityLogRepository;
use App\Repositories\RouteRepository;
use App\Repositories\TimetableRepository;
use App\Repositories\TrackingUpdateRepository;
use App\Repositories\TripRepository;
use DateInterval;
use DateTimeImmutable;
use DateTimeZone;
use PDO;
use Throwable;

/**
 * Keeps the operating day filled from the default timetable, automatically.
 *
 * - Once per day (the first time anyone uses the site that day) that day's trips are created
 *   from the default timetable (public.timetable_slots, edited by admins on the Trips page).
 *   Changes an admin makes to one day's trips last only that day: every new day starts from
 *   the timetable again. Trips an admin scheduled by hand are left alone.
 * - The first time the timetable is needed it is filled with a copy of the current day's
 *   automatic schedule (or, if there is none, a planned day of round trips: each bus makes one
 *   trip out from 03:00 on and its trip back), so admins start from something to edit.
 * - Throughout the day, checkpoint arrivals/departures are logged as their planned times
 *   pass, so buses move along the corridor in step with the clock. Anything a real
 *   timekeeper logs is kept; the automatic log continues from the latest real check-in.
 *   An occasional trip reports a short delay on the road, which clears at the next stop.
 * - On the very first run only, the trips already on that day are replaced.
 *
 * Runs inside normal API requests (throttled to once a minute per server) so it needs no
 * cron job. Turn it off with AUTO_DAILY_SCHEDULE=false.
 */
final class DailyScheduleService
{
    public const REMARKS = 'Regular schedule';

    private const FIRST_DEPARTURE = '03:00';
    private const LAST_DEPARTURE = '17:00';
    /** Latest time a planned trip back may leave; fresh buses that could not make it back by then stay put. */
    private const LAST_RETURN = '19:00';
    private const STOP_DWELL_MINUTES = 6;
    private const TICK_SECONDS = 60;
    private const MINUTES_PER_KM = 1.5;
    private const FALLBACK_SEGMENT_MINUTES = 25;
    private const LOG_ACTION = 'daily_schedule.generated';
    private const DONE_ACTION = 'daily_schedule.completed';
    /** Most work done in one request; the rest continues on the next one. */
    private const BUDGET_SECONDS = 6.0;

    /** Approximate road distance of each terminal from Mati (same markers as the fare table). */
    private const KM_FROM_MATI = [
        'MATI' => 0, 'MANIKLING' => 24, 'LUPON' => 47, 'BANAYBANAY' => 60, 'PANTUKAN' => 88,
        'MABINI' => 100, 'MACO' => 114, 'TAGUM' => 128, 'CARMEN' => 140, 'PANABO' => 152, 'DAVAO' => 168,
    ];

    private const DELAY_REASONS = [
        'Heavy traffic at the town proper',
        'Road works, one lane open',
        'Passenger loading took longer than usual',
        'Minor engine check',
        'Heavy rain, slow traffic along the highway',
    ];

    /** @var array<string, array> */
    private array $routeCache = [];
    private float $deadline = 0.0;
    private ?string $lastSlotError = null;

    public function __construct(
        private readonly PDO $db,
        private readonly RouteRepository $routes,
        private readonly TripRepository $trips,
        private readonly TrackingUpdateRepository $trackingUpdates,
        private readonly DailyDispatchService $dispatchService,
        private readonly TripService $tripService,
        private readonly DelayReportService $delayService,
        private readonly TrackingSubject $trackingSubject,
        private readonly ActivityLogRepository $activityLogs,
        private readonly ShiftService $shifts,
        private readonly TimetableRepository $timetable
    ) {
    }

    public static function enabled(): bool
    {
        $v = strtolower(trim((string) (Env::get('AUTO_DAILY_SCHEDULE', 'true') ?? 'true')));
        return !in_array($v, ['0', 'false', 'off', 'no'], true);
    }

    /**
     * AUTO_PROGRESS=true makes the app log checkpoint arrivals/departures by itself as the
     * planned times pass (a simulation). Off by default: buses move only when timekeepers
     * log them.
     */
    public static function autoProgress(): bool
    {
        $v = strtolower(trim((string) (Env::get('AUTO_PROGRESS', 'false') ?? 'false')));
        return in_array($v, ['1', 'true', 'yes', 'on'], true);
    }

    /**
     * Called on API requests. Cheap when there is nothing to do; never throws.
     */
    public function tick(bool $force = false, ?DateTimeImmutable $at = null): void
    {
        // With the automatic timetable off, only the trips-back catch-up runs.
        $phases = self::enabled()
            ? (self::autoProgress() ? ['fillDay', 'advanceDay', 'settleShifts'] : ['fillDay', 'settleShifts'])
            : ['settleShifts'];

        $stamp = sys_get_temp_dir() . '/routify-daily-schedule.stamp';
        if (!$force) {
            $last = @filemtime($stamp);
            if ($last !== false && time() - $last < self::TICK_SECONDS) {
                return;
            }
        }
        @touch($stamp);

        try {
            @set_time_limit(120);
            $this->deadline = microtime(true) + self::BUDGET_SECONDS;
            $actor = $this->systemActor();
            if ($actor === null) {
                return;
            }
            $now = $at ?? new DateTimeImmutable('now', $this->tz());
            $today = $now->format('Y-m-d');
            foreach ($phases as $phase) {
                try {
                    match ($phase) {
                        'fillDay' => $this->fillDay($actor, $today),
                        'advanceDay' => $this->advanceDay($actor, $today, $now),
                        default => $this->settleShifts($actor, $today),
                    };
                } catch (Throwable $e) {
                    if ($this->db->inTransaction()) {
                        $this->db->rollBack();
                    }
                    $this->reportProblem($actor, $e->getMessage());
                }
            }
        } catch (Throwable $e) {
            if ($this->db->inTransaction()) {
                $this->db->rollBack();
            }
            error_log('[daily-schedule] ' . $e->getMessage());
        }
    }

    /** Writes a problem to the Audit Logs (at most once every 10 minutes) and the server log. */
    private function reportProblem(AuthContext $actor, string $message): void
    {
        error_log('[daily-schedule] ' . $message);
        $stamp = sys_get_temp_dir() . '/routify-daily-schedule-error.stamp';
        $last = @filemtime($stamp);
        if ($last !== false && time() - $last < 600) {
            return;
        }
        @touch($stamp);
        try {
            $this->activityLogs->record(
                $actor->id,
                'daily_schedule.error',
                'daily_schedule',
                null,
                'Automatic schedule problem: ' . mb_substr($message, 0, 400),
                null,
                null,
                null
            );
        } catch (Throwable) {
        }
    }

    /* ------------------------------------------------------------------
       Timetable
       ------------------------------------------------------------------ */

    private function fillDay(AuthContext $actor, string $date): void
    {
        // Claim the day exactly once, even with concurrent requests.
        $claim = Database::transaction(function () use ($actor, $date): ?array {
            $this->db->query("SELECT pg_advisory_xact_lock(hashtext('routify-daily-schedule'))");
            $stmt = $this->db->prepare(
                'SELECT 1 FROM public.activity_logs WHERE action = :a AND entity_id = CAST(:id AS UUID) LIMIT 1'
            );
            $stmt->execute([':a' => self::LOG_ACTION, ':id' => $this->dayUuid($date)]);
            if ($stmt->fetchColumn()) {
                return null;
            }
            $this->activityLogs->record(
                $actor->id,
                self::LOG_ACTION,
                'daily_schedule',
                $this->dayUuid($date),
                "Daily timetable created for {$date}.",
                null,
                ['operating_date' => $date],
                null
            );

            return ['new' => true];
        });

        // One-time switch-over: replace the trips that were on the day before the timetable
        // took over. Retried on every request until it has succeeded once.
        $switchedOver = false;
        if (!$this->everLogged('daily_schedule.replaced_day')) {
            $this->clearDate($actor, $date);
            $switchedOver = true;
        }
        if ($claim !== null || $switchedOver) {
            $this->fillMissingSegmentTimes();
        }
        // Once a day is done, admins own it: cancelled or changed trips are not put back.
        if (!$switchedOver && $this->dayLogged(self::DONE_ACTION, $date)) {
            return;
        }

        $this->ensureTimetable($date);
        $plan = $this->templatePlan($date);
        if ($plan === []) {
            $this->activityLogs->record($actor->id, self::DONE_ACTION, 'daily_schedule', $this->dayUuid($date), sprintf('Daily timetable for %s: the default timetable has no active departures, so no trips were created.', $date), null, ['operating_date' => $date], null);
            return;
        }
        if (!$this->scheduleDay($actor, $date, $plan)) {
            return; // ran out of time; continues on the next request
        }
        if ($this->timetableTripCount($date) === 0) {
            $this->reportProblem($actor, sprintf(
                'No trips could be scheduled for %s. %s',
                $date,
                $this->lastSlotError ?? 'Check that there are active routes, active buses (status Active) without a dispatch that day, and active drivers.'
            ));
            return;
        }
        if (!$this->dayLogged(self::DONE_ACTION, $date)) {
            $this->activityLogs->record($actor->id, self::DONE_ACTION, 'daily_schedule', $this->dayUuid($date), sprintf('Daily timetable for %s is complete (%d trips).', $date, $this->timetableTripCount($date)), null, ['operating_date' => $date], null);
        }
    }

    private function everLogged(string $action): bool
    {
        $stmt = $this->db->prepare('SELECT 1 FROM public.activity_logs WHERE action = :a LIMIT 1');
        $stmt->execute([':a' => $action]);
        return (bool) $stmt->fetchColumn();
    }

    private function timetableTripCount(string $date): int
    {
        $stmt = $this->db->prepare(
            "SELECT COUNT(*) FROM public.trips t JOIN public.daily_dispatches d ON d.id = t.daily_dispatch_id
             WHERE d.operating_date = :d AND d.remarks LIKE :m AND t.status <> 'cancelled'"
        );
        $stmt->execute([':d' => $date, ':m' => self::REMARKS . '%']);
        return (int) $stmt->fetchColumn();
    }

    private function dayLogged(string $action, string $date): bool
    {
        $stmt = $this->db->prepare('SELECT 1 FROM public.activity_logs WHERE action = :a AND entity_id = CAST(:id AS UUID) LIMIT 1');
        $stmt->execute([':a' => $action, ':id' => $this->dayUuid($date)]);
        return (bool) $stmt->fetchColumn();
    }

    private function outOfTime(): bool
    {
        return $this->deadline > 0 && microtime(true) > $this->deadline;
    }

    /**
     * Plans the day as round trips and saves it. Each bus makes one round trip: it leaves
     * one end, and its trip back leaves the far end TURNAROUND_MINUTES after it is due
     * there, with the same driver. Fresh buses fill the hours before the first buses come
     * back; departures from the same terminal stay at least an hour apart.
     *
     * @param list<array{route_id: string, out_route_id: ?string, leg: int, start: DateTimeImmutable, end: ?DateTimeImmutable, pair: array{bus_id: string, driver_id: string}}> $plan
     * @return bool true when every planned trip was handled (false: ran out of time, continue next request)
     */
    private function scheduleDay(AuthContext $actor, string $date, array $plan): bool
    {
        $made = [];
        foreach ($plan as $leg) {
            if ($this->outOfTime()) {
                return false;
            }
            $key = $leg['pair']['bus_id'] . '|' . $leg['route_id'];
            if ($this->regularTripExists($leg['pair']['bus_id'], $leg['route_id'], $date)) {
                $made[$key] = true;
                continue;
            }
            // The trip back only exists if the trip out does.
            if ($leg['leg'] === 2 && !isset($made[$leg['pair']['bus_id'] . '|' . $leg['out_route_id']])) {
                continue;
            }
            try {
                Database::transaction(function () use ($actor, $date, $leg): void {
                    $dispatchId = $this->dispatchFor($actor, $leg['pair'], $date);
                    $this->tripService->create($actor, [
                        'daily_dispatch_id' => $dispatchId,
                        'bus_id' => null,
                        'operating_date' => null,
                        'route_id' => $leg['route_id'],
                        'trip_code' => null,
                        'scheduled_departure' => $leg['start']->format(DATE_ATOM),
                        'expected_arrival' => $leg['end']?->format(DATE_ATOM),
                        'primary_driver_id' => $leg['pair']['driver_id'],
                        'relief_driver_ids' => [],
                    ], null);
                });
                $made[$key] = true;
            } catch (Throwable $e) {
                if ($this->db->inTransaction()) {
                    $this->db->rollBack();
                }
                $this->lastSlotError = 'Last error: ' . $e->getMessage();
                error_log('[daily-schedule] ' . $leg['start']->format('H:i') . ': ' . $e->getMessage());
            }
        }

        return true;
    }

    /**
     * Fills the default timetable the first time it is needed: with the current day's automatic
     * trips if there are any, otherwise with a planned day of round trips. Runs once ever; after
     * that the timetable is whatever admins make of it (even empty).
     */
    public function ensureTimetable(?string $date = null): void
    {
        $this->timetable->ensureTable();
        if ($this->everLogged('timetable.seeded')) {
            return;
        }
        $date ??= (new DateTimeImmutable('now', $this->tz()))->format('Y-m-d');
        Database::transaction(function () use ($date): void {
            $this->db->query("SELECT pg_advisory_xact_lock(hashtext('routify-timetable-seed'))");
            if ($this->everLogged('timetable.seeded')) {
                return;
            }
            $rows = [];
            if ($this->timetable->count() === 0) {
                $stmt = $this->db->prepare(
                    "SELECT t.route_id, to_char(t.scheduled_departure AT TIME ZONE :tz, 'HH24:MI') AS hhmm, d.bus_id,
                            COALESCE(p.driver_id, d.default_driver_id) AS driver_id
                     FROM public.trips t
                     JOIN public.daily_dispatches d ON d.id = t.daily_dispatch_id
                     LEFT JOIN public.trip_personnel p ON p.trip_id = t.id AND p.assignment_role = 'primary_driver'
                     WHERE d.operating_date = :d AND d.remarks LIKE :m AND t.status <> 'cancelled'
                     ORDER BY t.scheduled_departure"
                );
                $stmt->execute([':tz' => $this->tz()->getName(), ':d' => $date, ':m' => self::REMARKS . '%']);
                foreach ($stmt->fetchAll(PDO::FETCH_ASSOC) as $r) {
                    if ($r['driver_id'] !== null) {
                        $rows[] = ['route_id' => (string) $r['route_id'], 'departure_time' => (string) $r['hhmm'], 'bus_id' => (string) $r['bus_id'], 'driver_id' => (string) $r['driver_id']];
                    }
                }
                if ($rows === []) {
                    $routeIds = array_map('strval', $this->db->query('SELECT id FROM public.routes WHERE is_active = true ORDER BY route_code')->fetchAll(PDO::FETCH_COLUMN));
                    foreach ($this->planDay($date, $routeIds) as $leg) {
                        $rows[] = ['route_id' => $leg['route_id'], 'departure_time' => $leg['start']->format('H:i'), 'bus_id' => $leg['pair']['bus_id'], 'driver_id' => $leg['pair']['driver_id']];
                    }
                }
                // One round trip per bus: keep at most two departures per bus.
                $perBus = [];
                foreach ($rows as $row) {
                    if (($perBus[$row['bus_id']] = ($perBus[$row['bus_id']] ?? 0) + 1) <= 2) {
                        $this->timetable->create($row + ['is_active' => true]);
                    }
                }
            }
            $actor = $this->systemActor();
            $this->activityLogs->record($actor?->id, 'timetable.seeded', 'timetable', null, sprintf('Default timetable set up with %d departures (copied from %s).', $this->timetable->count(), $date), null, null, null);
        });
    }

    /** Buses per starting terminal in a rebuilt timetable. */
    public const BUSES_PER_TERMINAL = 5;

    /**
     * Rebuilds the default timetable from the buses available now: up to 5 start in Davao and
     * 5 in Mati, each with its own active driver. At each terminal they leave an hour apart from
     * FIRST_DEPARTURE on, and each makes its trip back the same day (leaving by LAST_RETURN).
     *
     * @return array{departures: int, buses: list<string>, starts: array<string, list<string>>, problem: ?string}
     */
    public function rebuildTimetable(AuthContext $actor): array
    {
        $this->timetable->ensureTable();
        $date = (new DateTimeImmutable('now', $this->tz()))->format('Y-m-d');
        $routeIds = array_map('strval', $this->db->query('SELECT id FROM public.routes WHERE is_active = true ORDER BY route_code')->fetchAll(PDO::FETCH_COLUMN));

        $buses = $this->db->query("SELECT id, bus_number FROM public.buses WHERE is_active = true AND status = 'active' ORDER BY bus_number")->fetchAll(PDO::FETCH_ASSOC);
        $drivers = $this->db->query('SELECT id FROM public.drivers WHERE is_active = true ORDER BY full_name')->fetchAll(PDO::FETCH_COLUMN);
        $max = self::BUSES_PER_TERMINAL * max(1, count($routeIds));
        $pairs = [];
        $numbers = [];
        foreach ($buses as $i => $b) {
            if (count($pairs) >= $max || !isset($drivers[$i])) {
                break;
            }
            $pairs[] = ['bus_id' => (string) $b['id'], 'driver_id' => (string) $drivers[$i]];
            $numbers[(string) $b['id']] = (string) $b['bus_number'];
        }
        if ($pairs === []) {
            return ['departures' => 0, 'buses' => [], 'starts' => [], 'problem' => 'No active bus with a free active driver. Add buses or drivers first.'];
        }

        $plan = $this->planDay($date, $routeIds, $pairs);
        $starts = [];
        Database::transaction(function () use ($plan, $numbers, &$starts): void {
            $this->db->exec('DELETE FROM public.timetable_slots');
            foreach ($plan as $leg) {
                $this->timetable->create([
                    'route_id' => $leg['route_id'],
                    'departure_time' => $leg['start']->format('H:i'),
                    'bus_id' => $leg['pair']['bus_id'],
                    'driver_id' => $leg['pair']['driver_id'],
                    'is_active' => true,
                ]);
                if ($leg['leg'] === 1) {
                    $route = $this->route($leg['route_id']);
                    $from = $route !== null ? (string) $route['stops'][0]['terminal_name'] : '?';
                    $starts[$from][] = 'Bus ' . $numbers[$leg['pair']['bus_id']] . ' ' . $leg['start']->format('g:i A');
                }
            }
        });
        if (!$this->everLogged('timetable.seeded')) {
            $this->activityLogs->record($actor->id, 'timetable.seeded', 'timetable', null, 'Default timetable set up.', null, null, null);
        }
        $this->activityLogs->record($actor->id, 'timetable.rebuilt', 'timetable', null, sprintf(
            'Default timetable rebuilt from the available buses: %s.',
            implode('; ', array_map(static fn(string $t, array $l): string => "from {$t}: " . implode(', ', $l), array_keys($starts), $starts))
        ), null, null, null);

        $used = count($pairs);
        return [
            'departures' => count($plan),
            'buses' => array_values($numbers),
            'starts' => $starts,
            'problem' => $used < $max ? sprintf('Only %d bus(es) have a free active driver (up to %d can run). Add drivers or activate buses, then rebuild.', $used, $max) : null,
        ];
    }

    /**
     * Starts today over (for demos): removes all of today's trips and their check-ins, then
     * creates the day again from the default timetable, so every bus is back at its starting
     * terminal and the timekeepers can send it off. With $startNow the whole day is moved so the
     * first buses leave now (trips that would then run past midnight are left out).
     *
     * @return array{removed: int, cancelled: int, created: int, skipped: int, shift_minutes: int}
     */
    public function startNewDay(AuthContext $actor, bool $startNow): array
    {
        $this->ensureTimetable();
        $tz = $this->tz();
        $now = new DateTimeImmutable('now', $tz);
        $date = $now->format('Y-m-d');
        $this->deadline = 0.0;

        $cleared = $this->clearDate($actor, $date, true);

        $plan = $this->templatePlan($date);
        $shift = 0;
        $skipped = 0;
        if ($startNow && $plan !== []) {
            $first = min(array_map(static fn(array $l): int => $l['start']->getTimestamp(), $plan));
            $target = (int) (ceil($now->getTimestamp() / 300) * 300); // next 5 minutes
            $shift = intdiv($target - $first, 60);
            $kept = [];
            foreach ($plan as $leg) {
                $leg['start'] = $leg['start']->modify(($shift >= 0 ? '+' : '') . $shift . ' minutes');
                if ($leg['start']->format('Y-m-d') !== $date) {
                    $skipped++;
                    continue;
                }
                $kept[] = $leg;
            }
            $plan = $kept;
        }

        // The day now belongs to this reset: the automatic fill must not add to it.
        foreach ([self::LOG_ACTION, self::DONE_ACTION] as $action) {
            if (!$this->dayLogged($action, $date)) {
                $this->activityLogs->record($actor->id, $action, 'daily_schedule', $this->dayUuid($date), "Daily timetable for {$date}.", null, ['operating_date' => $date], null);
            }
        }
        $this->scheduleDay($actor, $date, $plan);
        $created = $this->timetableTripCount($date);

        $this->activityLogs->record($actor->id, 'daily_schedule.new_day', 'daily_schedule', $this->dayUuid($date), sprintf(
            'Started %s over from the default timetable%s: removed %d trip(s)%s, created %d.',
            $date,
            $startNow ? sprintf(' with the first buses leaving at %s', $plan !== [] ? min(array_map(static fn(array $l): string => $l['start']->format('H:i'), $plan)) : '-') : '',
            $cleared['removed'],
            $cleared['cancelled'] > 0 ? sprintf(' (%d with corrections were cancelled instead)', $cleared['cancelled']) : '',
            $created
        ), null, null, null);

        return ['removed' => $cleared['removed'], 'cancelled' => $cleared['cancelled'], 'created' => $created, 'skipped' => $skipped, 'shift_minutes' => $shift];
    }

    /**
     * The day's trips from the default timetable, in time order. A bus's second departure is
     * its trip back, created only if its trip out was.
     *
     * @return list<array{route_id: string, out_route_id: ?string, leg: int, start: DateTimeImmutable, end: ?DateTimeImmutable, pair: array{bus_id: string, driver_id: string}}>
     */
    private function templatePlan(string $date): array
    {
        $tz = $this->tz();
        $plan = [];
        $firstRoute = [];
        foreach ($this->timetable->listAll(true) as $slot) {
            $busId = $slot['bus']['id'];
            $leg = isset($firstRoute[$busId]) ? 2 : 1;
            $firstRoute[$busId] ??= $slot['route']['id'];
            $plan[] = [
                'route_id' => $slot['route']['id'],
                'out_route_id' => $leg === 2 ? $firstRoute[$busId] : null,
                'leg' => $leg,
                'start' => new DateTimeImmutable("{$date} {$slot['departure_time']}", $tz),
                'end' => null, // worked out from the route's segment times
                'pair' => ['bus_id' => $busId, 'driver_id' => $slot['driver']['id']],
            ];
        }
        return $plan;
    }

    /**
     * Works out the day's departures in time order (same result on every run of the day).
     *
     * At each terminal the next departure is either a bus that came in from the other end
     * and has had its turnaround, or a fresh bus starting its day. A fresh bus only leaves
     * if it does not hold up a bus that is due back, and only if it can still make its own
     * trip back by LAST_RETURN.
     *
     * @param list<string> $routeIds
     * @return list<array{route_id: string, out_route_id: ?string, leg: int, start: DateTimeImmutable, end: DateTimeImmutable, pair: array{bus_id: string, driver_id: string}}>
     */
    private function planDay(string $date, array $routeIds, ?array $pairs = null): array
    {
        $tz = $this->tz();
        $hour = new DateInterval('PT' . TripService::MIN_DEPARTURE_GAP_MINUTES . 'M');
        $turnaround = new DateInterval('PT' . ShiftService::TURNAROUND_MINUTES . 'M');
        $first = new DateTimeImmutable("{$date} " . self::FIRST_DEPARTURE, $tz);
        $lastFresh = new DateTimeImmutable("{$date} " . self::LAST_DEPARTURE, $tz);
        $lastReturn = new DateTimeImmutable("{$date} " . self::LAST_RETURN, $tz);

        $routes = [];
        foreach ($routeIds as $routeId) {
            $route = $this->route($routeId);
            if ($route === null || count($route['stops']) < 2) {
                continue;
            }
            $routes[$routeId] = [
                'origin' => (string) $route['stops'][0]['terminal_id'],
                'dest' => (string) $route['stops'][count($route['stops']) - 1]['terminal_id'],
                'minutes' => array_sum($route['minutes']) + self::STOP_DWELL_MINUTES * max(0, count($route['stops']) - 2),
            ];
        }
        foreach ($routes as $id => $r) {
            $routes[$id]['reverse'] = null;
            foreach ($routes as $otherId => $o) {
                if ($o['origin'] === $r['dest'] && $o['dest'] === $r['origin']) {
                    $routes[$id]['reverse'] = $otherId;
                }
            }
        }

        $fresh = $pairs ?? $this->busDriverPairs($date);
        $blocked = $pairs === null ? $this->adminDepartures($date) : [];
        $nextFree = [];
        $waiting = [];
        foreach ($routes as $id => $r) {
            $nextFree[$r['origin']] = $first;
            $waiting[$id] = [];
        }

        // Pushes a time past departures an admin scheduled by hand (an hour either side).
        $clear = function (string $origin, DateTimeImmutable $t) use ($blocked, $hour): DateTimeImmutable {
            for ($guard = 0; $guard < 50; $guard++) {
                $moved = false;
                foreach ($blocked[$origin] ?? [] as $b) {
                    if (abs($t->getTimestamp() - $b->getTimestamp()) < TripService::MIN_DEPARTURE_GAP_MINUTES * 60) {
                        $t = $b->add($hour);
                        $moved = true;
                    }
                }
                if (!$moved) {
                    break;
                }
            }
            return $t;
        };

        $plan = [];
        for ($guard = 0; $guard < 1000; $guard++) {
            $best = null;
            foreach ($routes as $id => $r) {
                $earliest = $clear($r['origin'], max($nextFree[$r['origin']], $first));
                $back = $waiting[$id][0] ?? null;
                $candidate = null;
                if ($back !== null && $back['ready'] <= $earliest) {
                    $candidate = ['t' => $earliest, 'kind' => 'back'];
                } elseif (
                    $fresh !== []
                    && $earliest <= $lastFresh
                    && ($back === null || $earliest->add($hour) <= $back['ready'])
                    && ($r['reverse'] === null || $earliest->add(new DateInterval("PT{$r['minutes']}M"))->add($turnaround) <= $lastReturn)
                ) {
                    $candidate = ['t' => $earliest, 'kind' => 'fresh'];
                } elseif ($back !== null) {
                    $candidate = ['t' => $clear($r['origin'], $back['ready']), 'kind' => 'back'];
                }
                if ($candidate !== null && ($best === null || $candidate['t'] < $best['t'])) {
                    $best = $candidate + ['route' => $id];
                }
            }
            if ($best === null) {
                break;
            }
            $id = $best['route'];
            $r = $routes[$id];
            if ($best['t']->format('Y-m-d') !== $date) {
                if ($best['kind'] === 'back') {
                    array_shift($waiting[$id]); // too late for a trip back today
                    continue;
                }
                break;
            }
            $outRoute = null;
            if ($best['kind'] === 'back') {
                $item = array_shift($waiting[$id]);
                $pair = $item['pair'];
                $outRoute = $item['out_route'];
            } else {
                $pair = array_shift($fresh);
            }
            $end = $best['t']->add(new DateInterval("PT{$r['minutes']}M"));
            $plan[] = [
                'route_id' => $id,
                'out_route_id' => $outRoute,
                'leg' => $best['kind'] === 'back' ? 2 : 1,
                'start' => $best['t'],
                'end' => $end,
                'pair' => $pair,
            ];
            $nextFree[$r['origin']] = $best['t']->add($hour);
            if ($best['kind'] === 'fresh' && $r['reverse'] !== null) {
                $waiting[$r['reverse']][] = ['ready' => $end->add($turnaround), 'pair' => $pair, 'out_route' => $id];
                usort($waiting[$r['reverse']], static fn(array $a, array $b): int => $a['ready'] <=> $b['ready']);
            }
        }

        return $plan;
    }

    private function regularTripExists(string $busId, string $routeId, string $date): bool
    {
        $stmt = $this->db->prepare(
            "SELECT 1 FROM public.trips t JOIN public.daily_dispatches d ON d.id = t.daily_dispatch_id
             WHERE d.bus_id = :b AND d.operating_date = :d AND d.remarks LIKE :m AND t.route_id = :r AND t.status <> 'cancelled' LIMIT 1"
        );
        $stmt->execute([':b' => $busId, ':d' => $date, ':m' => self::REMARKS . '%', ':r' => $routeId]);
        return (bool) $stmt->fetchColumn();
    }

    /** @return array<string, list<DateTimeImmutable>> origin terminal_id => departures an admin scheduled by hand */
    private function adminDepartures(string $date): array
    {
        $stmt = $this->db->prepare(
            "SELECT rt.terminal_id, t.scheduled_departure
             FROM public.trips t
             JOIN public.daily_dispatches d ON d.id = t.daily_dispatch_id
             JOIN public.route_terminals rt ON rt.route_id = t.route_id AND rt.sequence_order = 1
             WHERE d.operating_date = :d AND t.status <> 'cancelled' AND (d.remarks IS NULL OR d.remarks NOT LIKE :m)"
        );
        $stmt->execute([':d' => $date, ':m' => self::REMARKS . '%']);
        $tz = $this->tz();
        $out = [];
        foreach ($stmt->fetchAll(PDO::FETCH_ASSOC) as $row) {
            $out[(string) $row['terminal_id']][] = new DateTimeImmutable((string) $row['scheduled_departure'], $tz);
        }
        return $out;
    }

    /**
     * Catch-up for trips back: a bus that finished its trip out today but has no trip back
     * yet (its arrival was logged while the server was being updated, or setting it up failed
     * for a moment) gets it now. Works for automatic and admin-scheduled trips alike.
     */
    private function settleShifts(AuthContext $actor, string $date): void
    {
        $stmt = $this->db->prepare(
            "SELECT t.id FROM public.trips t
             JOIN public.daily_dispatches d ON d.id = t.daily_dispatch_id
             WHERE d.operating_date = :d AND t.status = 'completed'
               AND NOT EXISTS (SELECT 1 FROM public.trips o WHERE o.daily_dispatch_id = t.daily_dispatch_id AND o.id <> t.id AND o.status <> 'cancelled')
               AND NOT EXISTS (SELECT 1 FROM public.activity_logs a WHERE a.entity_id = t.id AND a.action = 'shift.no_return'
                                 AND a.created_at > (SELECT MAX(u.created_at) FROM public.tracking_updates u WHERE u.trip_id = t.id))
               AND NOT EXISTS (SELECT 1 FROM public.activity_logs a WHERE a.entity_id = t.id AND a.action = 'shift.error' AND a.created_at > now() - interval '15 minutes')
             ORDER BY t.actual_arrival"
        );
        $stmt->execute([':d' => $date]);
        foreach ($stmt->fetchAll(PDO::FETCH_COLUMN) as $tripId) {
            if ($this->outOfTime()) {
                break;
            }
            $this->shifts->afterTripCompleted($actor, (string) $tripId);
        }
    }

    /* ------------------------------------------------------------------
       Live progress
       ------------------------------------------------------------------ */

    private function advanceDay(AuthContext $actor, string $date, DateTimeImmutable $now): void
    {
        $stmt = $this->db->prepare(
            "SELECT t.id, t.trip_code, t.route_id, t.scheduled_departure, t.status
             FROM public.trips t
             JOIN public.daily_dispatches d ON d.id = t.daily_dispatch_id
             WHERE d.operating_date = :d
               AND d.remarks LIKE :marker
               AND t.status NOT IN ('completed', 'cancelled')
               AND t.scheduled_departure <= :now
             ORDER BY t.scheduled_departure"
        );
        $stmt->execute([':d' => $date, ':marker' => self::REMARKS . '%', ':now' => $now->format(DATE_ATOM)]);
        $assignments = $this->assignmentsByTerminal();

        foreach ($stmt->fetchAll(PDO::FETCH_ASSOC) as $trip) {
            if ($this->outOfTime()) {
                break;
            }
            try {
                $this->advanceTrip($actor, $trip, $now, $assignments);
            } catch (Throwable $e) {
                if ($this->db->inTransaction()) {
                    $this->db->rollBack();
                }
                error_log('[daily-schedule] trip ' . $trip['trip_code'] . ': ' . $e->getMessage());
            }
        }
    }

    /**
     * Event k of a trip with N stops: k=0 departs stop 1; for stop s>=2, arrival is 2s-3 and
     * departure is 2s-2 (the last stop only has an arrival). Total events: 2N-2.
     */
    private function advanceTrip(AuthContext $actor, array $trip, DateTimeImmutable $now, array $assignments): void
    {
        $route = $this->route((string) $trip['route_id']);
        if ($route === null) {
            return;
        }
        $stops = $route['stops'];
        $n = count($stops);
        $totalEvents = 2 * $n - 2;
        $tz = $this->tz();

        // Deterministic "personality" of this trip: same numbers on every tick.
        mt_srand(crc32((string) $trip['id']));
        $leaveLate = mt_rand(0, 6);
        $travel = [];
        $dwell = [];
        for ($s = 2; $s <= $n; $s++) {
            $travel[$s] = max(5, $route['minutes'][$s - 2] + mt_rand(-3, 6));
            $dwell[$s] = mt_rand(3, 8);
        }
        $willBeDelayed = mt_rand(1, 5) === 1 && $n >= 4;
        $delayAfterSeq = max(2, intdiv($n, 2));
        $delayMinutes = mt_rand(3, 5) * 5;
        $delayReason = self::DELAY_REASONS[mt_rand(0, count(self::DELAY_REASONS) - 1)];

        // Where the trip is now (real check-ins included).
        $logged = $this->trackingUpdates->listByTripId((string) $trip['id']);
        $furthest = -1;
        $cursor = null;
        $originDeparture = null;
        foreach ($logged as $u) {
            $seq = (int) $u['sequence_order'];
            $k = $seq === 1 ? 0 : ($u['event_type'] === 'arrival' ? 2 * $seq - 3 : 2 * $seq - 2);
            if ($seq === 1 && $u['event_type'] === 'departure') {
                $originDeparture = new DateTimeImmutable((string) $u['event_time'], $tz);
            }
            if ($k > $furthest) {
                $furthest = $k;
                $cursor = new DateTimeImmutable((string) $u['event_time'], $tz);
            }
        }
        if ($furthest >= $totalEvents - 1) {
            return;
        }

        $delay = $this->tripDelay((string) $trip['id']);
        $reportDelayAt = null;
        $inserted = [];
        for ($k = $furthest + 1; $k < $totalEvents; $k++) {
            if ($k === 0) {
                $seq = 1;
                $type = 'departure';
                $planned = (new DateTimeImmutable((string) $trip['scheduled_departure'], $tz))
                    ->add(new DateInterval("PT{$leaveLate}M"));
            } elseif ($k % 2 === 1) {
                $seq = intdiv($k + 3, 2);
                $type = 'arrival';
                $mins = $travel[$seq];
                if ($delay !== null && $delay['after_seq'] === $seq - 1) {
                    $mins += $delay['minutes'];
                }
                $planned = $cursor->add(new DateInterval("PT{$mins}M"));

                // A delay happens on the road after leaving the chosen stop (reported below,
                // once this trip's progress is saved).
                if ($willBeDelayed && $delay === null && $seq - 1 === $delayAfterSeq && $planned > $now) {
                    $reportDelayAt = (string) $stops[$seq - 2]['terminal_id'];
                }
            } else {
                $seq = intdiv($k + 2, 2);
                $type = 'departure';
                $planned = $cursor->add(new DateInterval('PT' . $dwell[$seq] . 'M'));
            }

            if ($planned > $now) {
                break;
            }

            $stop = $stops[$seq - 1];
            $this->db->prepare(
                'INSERT INTO public.tracking_updates (trip_id, terminal_id, event_type, event_time, is_delayed_submission, recorded_by)
                 VALUES (:trip, :terminal, :type, CAST(:time AS TIMESTAMPTZ), false, :by)
                 ON CONFLICT (trip_id, terminal_id, event_type) DO NOTHING'
            )->execute([
                ':trip' => $trip['id'],
                ':terminal' => $stop['terminal_id'],
                ':type' => $type,
                ':time' => $planned->format(DATE_ATOM),
                ':by' => $assignments[(string) $stop['terminal_id']] ?? $actor->id,
            ]);
            $inserted[] = [$seq, $type, $planned, (string) $stop['terminal_id']];
            if ($k === 0) {
                $originDeparture = $planned;
            }
            $cursor = $planned;

            // The bus made up the delay by the next stop: close the report.
            if ($type === 'arrival' && $delay !== null && $delay['after_seq'] === $seq - 1 && $delay['active']) {
                $this->delayService->resolveDelay($actor, $delay['id'], null);
                $delay['active'] = false;
            }
        }

        $events = $inserted;
        if ($events === []) {
            if ($reportDelayAt !== null) {
                $this->delayService->reportDelay($actor, (string) $trip['id'], $reportDelayAt, $delayMinutes, $delayReason, null);
            }
            return;
        }

        [$lastSeq, $lastType, $lastTime, $lastTerminal] = $events[count($events) - 1];
        $status = match (true) {
            $lastSeq === 1 => 'departed',
            $lastType === 'arrival' && $lastSeq === $n => 'completed',
            $lastType === 'arrival' => 'arrived',
            default => 'in_transit',
        };
        $activeDelays = $this->db->prepare("SELECT COUNT(*) FROM public.delay_reports WHERE trip_id = :t AND status = 'active'");
        $activeDelays->execute([':t' => $trip['id']]);
        if ($status !== 'completed' && (int) $activeDelays->fetchColumn() > 0) {
            $status = 'delayed';
        }

        $this->trips->resetTrackingProgress(
            (string) $trip['id'],
            $status,
            $lastTerminal,
            $originDeparture?->format(DATE_ATOM),
            $status === 'completed' ? $lastTime->format(DATE_ATOM) : null
        );

        $names = array_map(
            static fn(array $e): string => ($e[1] === 'arrival' ? 'arrived ' : 'left ') . $stops[$e[0] - 1]['terminal_name'] . ' ' . $e[2]->format('g:i A'),
            $events
        );
        $this->trackingSubject->notify(new TrackingEvent(
            eventType: TrackingEvent::TYPE_TRACKING_RECORDED,
            tripId: (string) $trip['id'],
            tripCode: (string) $trip['trip_code'],
            summary: sprintf('Trip %s %s.', $trip['trip_code'], implode(', ', $names)),
            actorUserId: $assignments[$lastTerminal] ?? $actor->id,
            ipAddress: null,
            entityType: 'trip',
            entityId: (string) $trip['id'],
            oldValues: ['trip_status' => $trip['status']],
            newValues: ['trip_status' => $status]
        ));

        // Trip out finished: the same bus and driver are set up for the trip back.
        if ($status === 'completed') {
            $this->shifts->afterTripCompleted($actor, (string) $trip['id']);
        }

        if ($reportDelayAt !== null && $status !== 'completed') {
            $this->delayService->reportDelay($actor, (string) $trip['id'], $reportDelayAt, $delayMinutes, $delayReason, null);
        }
    }

    /** @return array{id: string, after_seq: int, minutes: int, active: bool}|null */
    private function tripDelay(string $tripId): ?array
    {
        $stmt = $this->db->prepare(
            'SELECT d.id, d.estimated_delay_minutes, d.status, rt.sequence_order
             FROM public.delay_reports d
             JOIN public.trips t ON t.id = d.trip_id
             LEFT JOIN public.route_terminals rt ON rt.route_id = t.route_id AND rt.terminal_id = d.terminal_id
             WHERE d.trip_id = :t
             ORDER BY d.reported_at
             LIMIT 1'
        );
        $stmt->execute([':t' => $tripId]);
        $row = $stmt->fetch(PDO::FETCH_ASSOC);
        if (!$row || $row['sequence_order'] === null) {
            return null;
        }

        return [
            'id' => (string) $row['id'],
            'after_seq' => (int) $row['sequence_order'],
            'minutes' => (int) ($row['estimated_delay_minutes'] ?? 0),
            'active' => $row['status'] === 'active',
        ];
    }

    /* ------------------------------------------------------------------
       Helpers
       ------------------------------------------------------------------ */

    /**
     * First-run switch-over: removes the trips already on the date. Each trip is handled on its
     * own; one that the database will not let go of (e.g. append-only correction history) is
     * cancelled instead, so it no longer holds its bus.
     */
    private function clearDate(AuthContext $actor, string $date, bool $all = false): array
    {
        $stmt = $this->db->prepare($all
            ? "SELECT t.id FROM public.trips t JOIN public.daily_dispatches d ON d.id = t.daily_dispatch_id
               WHERE d.operating_date = :d AND :m <> ''
                 AND NOT (t.status = 'cancelled' AND EXISTS (SELECT 1 FROM public.tracking_update_revisions v
                          JOIN public.tracking_updates u ON u.id = v.tracking_update_id WHERE u.trip_id = t.id))"
            : "SELECT t.id FROM public.trips t JOIN public.daily_dispatches d ON d.id = t.daily_dispatch_id
               WHERE d.operating_date = :d AND t.status <> 'cancelled' AND (d.remarks IS NULL OR d.remarks NOT LIKE :m)"
        );
        $stmt->execute([':d' => $date, ':m' => self::REMARKS . '%']);
        $tripIds = array_map('strval', $stmt->fetchAll(PDO::FETCH_COLUMN));

        $removed = 0;
        $cancelled = 0;
        foreach ($tripIds as $id) {
            try {
                Database::transaction(function () use ($id): void {
                    foreach ([
                        'DELETE FROM public.tracking_correction_requests WHERE tracking_update_id IN (SELECT id FROM public.tracking_updates WHERE trip_id = :t)',
                        'DELETE FROM public.tracking_updates WHERE trip_id = :t',
                        'DELETE FROM public.delay_reports WHERE trip_id = :t',
                        'DELETE FROM public.trips WHERE id = :t',
                    ] as $sql) {
                        $this->db->prepare($sql)->execute([':t' => $id]);
                    }
                });
                $removed++;
            } catch (Throwable) {
                if ($this->db->inTransaction()) {
                    $this->db->rollBack();
                }
                Database::transaction(function () use ($actor, $id): void {
                    $this->db->prepare(
                        "UPDATE public.trips SET status = 'cancelled', cancellation_reason = 'Replaced by the regular daily schedule.',
                             cancelled_by = :u, cancelled_at = NOW() WHERE id = :t"
                    )->execute([':u' => $actor->id, ':t' => $id]);
                    $this->db->prepare('DELETE FROM public.public_tracking_feed WHERE trip_id = :t')->execute([':t' => $id]);
                });
                $cancelled++;
            }
        }

        // Free the buses: remove the day's hand-made dispatches (or cancel those that still hold trips).
        $disp = $this->db->prepare($all
            ? "SELECT id FROM public.daily_dispatches WHERE operating_date = :d AND status <> 'cancelled' AND :m <> ''"
            : "SELECT id FROM public.daily_dispatches WHERE operating_date = :d AND status <> 'cancelled' AND (remarks IS NULL OR remarks NOT LIKE :m)"
        );
        $disp->execute([':d' => $date, ':m' => self::REMARKS . '%']);
        foreach ($disp->fetchAll(PDO::FETCH_COLUMN) as $dispatchId) {
            try {
                Database::transaction(function () use ($dispatchId): void {
                    $this->db->prepare('DELETE FROM public.daily_dispatches WHERE id = :id')->execute([':id' => $dispatchId]);
                });
            } catch (Throwable) {
                if ($this->db->inTransaction()) {
                    $this->db->rollBack();
                }
                $this->db->prepare("UPDATE public.daily_dispatches SET status = 'cancelled' WHERE id = :id")->execute([':id' => $dispatchId]);
            }
        }

        if ($all) {
            return ['removed' => $removed, 'cancelled' => $cancelled];
        }
        $this->activityLogs->record(
            $actor->id,
            'daily_schedule.replaced_day',
            'daily_schedule',
            $this->dayUuid($date),
            sprintf('Switched %s to the regular daily schedule: removed %d earlier trip(s), cancelled %d.', $date, $removed, $cancelled),
            ['trip_ids' => $tripIds],
            null,
            null
        );
        return ['removed' => $removed, 'cancelled' => $cancelled];
    }

    /** Fills in travel times that an admin has not configured yet (configured values are kept). */
    private function fillMissingSegmentTimes(): void
    {
        $rows = $this->db->query(
            'SELECT rs.id, f.code AS from_code, t.code AS to_code
             FROM public.route_segments rs
             JOIN public.terminals f ON f.id = rs.from_terminal_id
             JOIN public.terminals t ON t.id = rs.to_terminal_id
             WHERE rs.estimated_duration_minutes IS NULL'
        )->fetchAll(PDO::FETCH_ASSOC);
        $upd = $this->db->prepare('UPDATE public.route_segments SET estimated_duration_minutes = :m WHERE id = :id AND estimated_duration_minutes IS NULL');
        foreach ($rows as $r) {
            $upd->execute([':m' => $this->segmentEstimate((string) $r['from_code'], (string) $r['to_code']), ':id' => $r['id']]);
        }
        $this->routeCache = [];
    }

    private function segmentEstimate(string $fromCode, string $toCode): int
    {
        $a = self::KM_FROM_MATI[strtoupper($fromCode)] ?? null;
        $b = self::KM_FROM_MATI[strtoupper($toCode)] ?? null;
        if ($a === null || $b === null || $a === $b) {
            return self::FALLBACK_SEGMENT_MINUTES;
        }
        return max(10, (int) (round(abs($b - $a) * self::MINUTES_PER_KM / 5) * 5));
    }

    /** @return array{stops: list<array>, minutes: list<int>}|null */
    private function route(string $routeId): ?array
    {
        if (array_key_exists($routeId, $this->routeCache)) {
            return $this->routeCache[$routeId];
        }
        $route = $this->routes->findById($routeId, true);
        if ($route === null) {
            return $this->routeCache[$routeId] = null;
        }
        $stops = array_values($route['stops']);
        $minutes = [];
        for ($i = 1; $i < count($stops); $i++) {
            $configured = null;
            foreach ($route['segments'] as $seg) {
                if ($seg['from_terminal_id'] === $stops[$i - 1]['terminal_id'] && $seg['to_terminal_id'] === $stops[$i]['terminal_id']) {
                    $configured = $seg['estimated_duration_minutes'] ?? null;
                }
            }
            $minutes[] = $configured !== null
                ? (int) $configured
                : $this->segmentEstimate((string) ($stops[$i - 1]['terminal_code'] ?? ''), (string) ($stops[$i]['terminal_code'] ?? ''));
        }

        return $this->routeCache[$routeId] = ['stops' => $stops, 'minutes' => $minutes];
    }

    /** @return list<array{bus_id: string, driver_id: string}> */
    private function busDriverPairs(string $date): array
    {
        $buses = $this->db->prepare(
            "SELECT b.id, d.remarks, d.default_driver_id, d.id AS dispatch_id
             FROM public.buses b
             LEFT JOIN public.daily_dispatches d ON d.bus_id = b.id AND d.operating_date = :d AND d.status <> 'cancelled'
             WHERE b.is_active = true AND b.status = 'active'
             ORDER BY b.bus_number"
        );
        $buses->execute([':d' => $date]);
        $drivers = $this->db->query('SELECT id FROM public.drivers WHERE is_active = true ORDER BY full_name')->fetchAll(PDO::FETCH_COLUMN);

        $used = [];
        $pairs = [];
        foreach ($buses->fetchAll(PDO::FETCH_ASSOC) as $b) {
            // Buses an admin dispatched by hand stay with the admin's plan.
            if ($b['dispatch_id'] !== null && !str_starts_with((string) $b['remarks'], self::REMARKS)) {
                if ($b['default_driver_id'] !== null) {
                    $used[] = (string) $b['default_driver_id'];
                }
                continue;
            }
            $driver = $b['default_driver_id'] !== null && !in_array((string) $b['default_driver_id'], $used, true)
                ? (string) $b['default_driver_id']
                : null;
            if ($driver === null) {
                foreach ($drivers as $candidate) {
                    if (!in_array((string) $candidate, $used, true)) {
                        $driver = (string) $candidate;
                        break;
                    }
                }
            }
            if ($driver === null) {
                break;
            }
            $used[] = $driver;
            $pairs[] = ['bus_id' => (string) $b['id'], 'driver_id' => $driver];
        }

        return $pairs;
    }

    private function dispatchFor(AuthContext $actor, array $pair, string $date): string
    {
        $stmt = $this->db->prepare(
            "SELECT id FROM public.daily_dispatches
             WHERE bus_id = :b AND operating_date = :d AND status <> 'cancelled' AND remarks LIKE :m LIMIT 1"
        );
        $stmt->execute([':b' => $pair['bus_id'], ':d' => $date, ':m' => self::REMARKS . '%']);
        $id = $stmt->fetchColumn();
        if (is_string($id) && $id !== '') {
            return $id;
        }
        $dispatch = $this->dispatchService->create($actor, [
            'bus_id' => $pair['bus_id'],
            'operating_date' => $date,
            'default_driver_id' => $pair['driver_id'],
            'remarks' => self::REMARKS,
        ], null);

        return (string) $dispatch['id'];
    }

    /** @return array<string, string> terminal_id => timekeeper user_id */
    private function assignmentsByTerminal(): array
    {
        $map = [];
        try {
            $rows = $this->db->query('SELECT terminal_id, user_id FROM public.timekeeper_assignments WHERE is_active = true')
                ->fetchAll(PDO::FETCH_ASSOC);
            foreach ($rows as $r) {
                $map[(string) $r['terminal_id']] = (string) $r['user_id'];
            }
        } catch (Throwable) {
        }
        return $map;
    }

    private function systemActor(): ?AuthContext
    {
        $row = $this->db->query(
            "SELECT id, full_name, username, email FROM public.users WHERE role = 'admin' AND is_active = true ORDER BY created_at LIMIT 1"
        )->fetch(PDO::FETCH_ASSOC);
        if (!$row) {
            return null;
        }
        return new AuthContext((string) $row['id'], (string) $row['full_name'], (string) $row['username'], (string) $row['email'], 'admin', true, false, null, null);
    }

    private function dayUuid(string $date): string
    {
        $h = md5('routify-daily-schedule:' . $date);
        return sprintf('%s-%s-%s-%s-%s', substr($h, 0, 8), substr($h, 8, 4), substr($h, 12, 4), substr($h, 16, 4), substr($h, 20, 12));
    }

    private function tz(): DateTimeZone
    {
        return new DateTimeZone(date_default_timezone_get() ?: 'Asia/Manila');
    }
}
