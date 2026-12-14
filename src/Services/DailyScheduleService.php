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
use App\Repositories\TrackingUpdateRepository;
use App\Repositories\TripRepository;
use DateInterval;
use DateTimeImmutable;
use DateTimeZone;
use PDO;
use Throwable;

/**
 * Keeps the operating day filled with a realistic timetable, automatically.
 *
 * - Once per day (the first time anyone uses the site that day) every active route gets
 *   trips leaving its origin every hour from 05:00 to 17:00, each with a bus and a driver
 *   that are free at that time. Trips an admin scheduled by hand are left alone, and
 *   their buses/drivers are not double-booked.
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

    private const FIRST_DEPARTURE = '05:00';
    private const LAST_DEPARTURE = '17:00';
    private const INTERVAL_MINUTES = 60;
    private const TURNAROUND_MINUTES = 30;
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
        private readonly ActivityLogRepository $activityLogs
    ) {
    }

    public static function enabled(): bool
    {
        $v = strtolower(trim((string) (Env::get('AUTO_DAILY_SCHEDULE', 'true') ?? 'true')));
        return !in_array($v, ['0', 'false', 'off', 'no'], true);
    }

    /**
     * Called on API requests. Cheap when there is nothing to do; never throws.
     */
    public function tick(bool $force = false, ?DateTimeImmutable $at = null): void
    {
        if (!self::enabled()) {
            return;
        }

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
            foreach (['fillDay', 'advanceDay'] as $phase) {
                try {
                    $phase === 'fillDay' ? $this->fillDay($actor, $today) : $this->advanceDay($actor, $today, $now);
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
        if (!$switchedOver && $this->dayLogged(self::DONE_ACTION, $date) && $this->timetableTripCount($date) > 0) {
            return;
        }

        $routeIds = $this->db->query('SELECT id FROM public.routes WHERE is_active = true ORDER BY route_code')
            ->fetchAll(PDO::FETCH_COLUMN);
        if (!$this->scheduleDay($actor, $date, array_map('strval', $routeIds))) {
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
     * Fills every route's hourly slots in time order. A bus starts its next trip from the
     * terminal where its previous trip ended, after a turnaround break, so a bus that just
     * arrived in Mati leaves from Mati next.
     *
     * @param list<string> $routeIds
     * @return bool true when every slot was handled (false: ran out of time, continue next request)
     */
    private function scheduleDay(AuthContext $actor, string $date, array $routeIds): bool
    {
        $tz = $this->tz();
        $slots = [];
        foreach ($routeIds as $routeId) {
            $route = $this->route($routeId);
            if ($route === null || count($route['stops']) < 2) {
                continue;
            }
            $total = array_sum($route['minutes']) + self::STOP_DWELL_MINUTES * max(0, count($route['stops']) - 2);
            $slot = new DateTimeImmutable("{$date} " . self::FIRST_DEPARTURE, $tz);
            $last = new DateTimeImmutable("{$date} " . self::LAST_DEPARTURE, $tz);
            for (; $slot <= $last; $slot = $slot->add(new DateInterval('PT' . self::INTERVAL_MINUTES . 'M'))) {
                $slots[] = [
                    'route_id' => $routeId,
                    'from' => (string) $route['stops'][0]['terminal_id'],
                    'to' => (string) $route['stops'][count($route['stops']) - 1]['terminal_id'],
                    'start' => $slot,
                    'end' => $slot->add(new DateInterval("PT{$total}M")),
                ];
            }
        }
        usort($slots, static fn(array $a, array $b): int => [$a['start'], $a['route_id']] <=> [$b['start'], $b['route_id']]);

        $pairs = $this->busDriverPairs($date);
        if ($pairs === []) {
            $this->lastSlotError = 'Every active bus already has a dispatch on this date, or no active driver is free.';
        }
        $busy = $this->tripsOnDate($date);
        // Where each bus will be next, and from when (null = not used yet today).
        $state = [];
        foreach ($pairs as $p) {
            $state[$p['bus_id']] = null;
        }
        $gap = new DateInterval('PT' . self::TURNAROUND_MINUTES . 'M');

        foreach ($slots as $slot) {
            if ($this->outOfTime()) {
                return false;
            }
            if ($this->routeHasTripAt($slot['route_id'], $slot['start'])) {
                // Already scheduled (earlier request, or by an admin): remember where that bus ends up.
                $this->noteExistingTrip($state, $slot);
                continue;
            }
            $chosen = null;
            // Prefer a bus already waiting at this terminal, then a bus not used yet today.
            foreach ([true, false] as $wantWaiting) {
                foreach ($pairs as $pair) {
                    $at = $state[$pair['bus_id']];
                    $ok = $wantWaiting
                        ? ($at !== null && $at['terminal'] === $slot['from'] && $at['free'] <= $slot['start'])
                        : $at === null;
                    if ($ok && $this->pickFreePair([$pair], $busy, $slot['start'], $slot['end']) !== null) {
                        $chosen = $pair;
                        break 2;
                    }
                }
            }
            if ($chosen === null) {
                continue;
            }
            try {
                Database::transaction(function () use ($actor, $date, $slot, $chosen): void {
                    $dispatchId = $this->dispatchFor($actor, $chosen, $date);
                    $this->tripService->create($actor, [
                        'daily_dispatch_id' => $dispatchId,
                        'bus_id' => null,
                        'operating_date' => null,
                        'route_id' => $slot['route_id'],
                        'trip_code' => null,
                        'scheduled_departure' => $slot['start']->format(DATE_ATOM),
                        'expected_arrival' => $slot['end']->format(DATE_ATOM),
                        'primary_driver_id' => $chosen['driver_id'],
                        'relief_driver_ids' => [],
                    ], null);
                });
                $busy[] = ['bus_id' => $chosen['bus_id'], 'driver_id' => $chosen['driver_id'], 'start' => $slot['start'], 'end' => $slot['end']];
                $state[$chosen['bus_id']] = ['terminal' => $slot['to'], 'free' => $slot['end']->add($gap)];
            } catch (Throwable $e) {
                if ($this->db->inTransaction()) {
                    $this->db->rollBack();
                }
                $this->lastSlotError = 'Last error: ' . $e->getMessage();
                error_log('[daily-schedule] slot ' . $slot['start']->format('H:i') . ': ' . $e->getMessage());
            }
        }

        return true;
    }

    /** Records where the bus of an already-scheduled slot will be afterwards (for resumed runs). */
    private function noteExistingTrip(array &$state, array $slot): void
    {
        $stmt = $this->db->prepare(
            "SELECT d.bus_id FROM public.trips t JOIN public.daily_dispatches d ON d.id = t.daily_dispatch_id
             WHERE t.route_id = :r AND t.status <> 'cancelled'
               AND t.scheduled_departure BETWEEN CAST(:a AS TIMESTAMPTZ) AND CAST(:b AS TIMESTAMPTZ) LIMIT 1"
        );
        $stmt->execute([
            ':r' => $slot['route_id'],
            ':a' => $slot['start']->sub(new DateInterval('PT20M'))->format(DATE_ATOM),
            ':b' => $slot['start']->add(new DateInterval('PT20M'))->format(DATE_ATOM),
        ]);
        $busId = $stmt->fetchColumn();
        if (is_string($busId) && array_key_exists($busId, $state)) {
            $state[$busId] = [
                'terminal' => $slot['to'],
                'free' => $slot['end']->add(new DateInterval('PT' . self::TURNAROUND_MINUTES . 'M')),
            ];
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
    private function clearDate(AuthContext $actor, string $date): void
    {
        $stmt = $this->db->prepare(
            "SELECT t.id FROM public.trips t JOIN public.daily_dispatches d ON d.id = t.daily_dispatch_id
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
        $disp = $this->db->prepare(
            "SELECT id FROM public.daily_dispatches WHERE operating_date = :d AND status <> 'cancelled' AND (remarks IS NULL OR remarks NOT LIKE :m)"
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

    private function routeHasTripAt(string $routeId, DateTimeImmutable $slot): bool
    {
        $stmt = $this->db->prepare(
            "SELECT 1 FROM public.trips WHERE route_id = :r AND status <> 'cancelled'
               AND scheduled_departure BETWEEN CAST(:a AS TIMESTAMPTZ) AND CAST(:b AS TIMESTAMPTZ) LIMIT 1"
        );
        $stmt->execute([
            ':r' => $routeId,
            ':a' => $slot->sub(new DateInterval('PT20M'))->format(DATE_ATOM),
            ':b' => $slot->add(new DateInterval('PT20M'))->format(DATE_ATOM),
        ]);
        return (bool) $stmt->fetchColumn();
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

    private function pickFreePair(array $pairs, array $busy, DateTimeImmutable $start, DateTimeImmutable $end): ?array
    {
        $gap = new DateInterval('PT' . self::TURNAROUND_MINUTES . 'M');
        foreach ($pairs as $pair) {
            $free = true;
            foreach ($busy as $t) {
                $same = $t['bus_id'] === $pair['bus_id'] || ($t['driver_id'] !== null && $t['driver_id'] === $pair['driver_id']);
                if ($same && $start < $t['end']->add($gap) && $t['start'] < $end->add($gap)) {
                    $free = false;
                    break;
                }
            }
            if ($free) {
                return $pair;
            }
        }
        return null;
    }

    private function tripsOnDate(string $date): array
    {
        $stmt = $this->db->prepare(
            "SELECT d.bus_id, tp.driver_id, t.scheduled_departure, t.expected_arrival
             FROM public.trips t
             JOIN public.daily_dispatches d ON d.id = t.daily_dispatch_id
             LEFT JOIN public.trip_personnel tp ON tp.trip_id = t.id AND tp.assignment_role = 'primary_driver'
             WHERE d.operating_date = :d AND t.status <> 'cancelled'"
        );
        $stmt->execute([':d' => $date]);
        $tz = $this->tz();
        $rows = [];
        foreach ($stmt->fetchAll(PDO::FETCH_ASSOC) as $r) {
            $start = new DateTimeImmutable((string) $r['scheduled_departure'], $tz);
            $rows[] = [
                'bus_id' => (string) $r['bus_id'],
                'driver_id' => $r['driver_id'] !== null ? (string) $r['driver_id'] : null,
                'start' => $start,
                'end' => $r['expected_arrival'] !== null
                    ? new DateTimeImmutable((string) $r['expected_arrival'], $tz)
                    : $start->add(new DateInterval('PT5H')),
            ];
        }
        return $rows;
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
