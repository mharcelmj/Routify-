<?php

declare(strict_types=1);

namespace App\Services;

use App\Auth\AuthContext;
use App\Config\Database;
use App\Core\HttpException;
use App\Patterns\Observer\TrackingEvent;
use App\Patterns\Observer\TrackingSubject;
use App\Repositories\ActivityLogRepository;
use App\Repositories\RouteRepository;
use App\Repositories\TripRepository;
use DateInterval;
use DateTimeImmutable;
use DateTimeZone;
use PDO;
use Throwable;

/**
 * Generates a realistic sample operating day (for demos and testing) and removes it again.
 *
 * Everything is created through the normal services/tables: dispatches, trips (with planned
 * arrivals and feed snapshots), checkpoint events and an occasional delay report. Departures
 * from the origin leave one hour apart. Checkpoint events are only created up to the current
 * time, so the day looks "live": earlier trips are completed, some are on the road, later ones
 * are still waiting to depart.
 *
 * Sample dispatches are marked with SAMPLE_MARKER in their remarks; removal only touches those.
 */
final class SampleDataService
{
    public const SAMPLE_MARKER = '[Sample data]';

    private const FIRST_DEPARTURE = '05:00';
    private const LAST_DEPARTURE = '17:00';
    private const INTERVAL_MINUTES = 60;
    private const TURNAROUND_MINUTES = 30;
    private const FALLBACK_SEGMENT_MINUTES = 20;

    private const DELAY_REASONS = [
        'Heavy traffic at the town proper',
        'Road works, one lane open',
        'Passenger loading took longer than usual',
        'Minor engine check at the terminal',
        'Heavy rain, slow traffic along the highway',
    ];

    public function __construct(
        private readonly PDO $db,
        private readonly RouteRepository $routes,
        private readonly TripRepository $trips,
        private readonly DailyDispatchService $dispatchService,
        private readonly TripService $tripService,
        private readonly DelayReportService $delayService,
        private readonly TrackingSubject $trackingSubject,
        private readonly ActivityLogRepository $activityLogs
    ) {
    }

    /**
     * Creates hourly sample trips for one route on one operating date.
     *
     * @return array{route_code: string, created_trips: int, skipped_slots: int, skip_reason: ?string, operating_date: string}
     */
    public function generateForRoute(AuthContext $actor, string $operatingDate, string $routeId, ?string $ipAddress): array
    {
        @set_time_limit(240);

        $route = $this->routes->findById($routeId, true);
        if ($route === null) {
            throw HttpException::notFound('Route not found.');
        }
        if (!$route['is_active'] || count($route['stops']) < 2) {
            throw HttpException::conflict(sprintf('Route %s is not active or has no checkpoints.', $route['route_code']));
        }

        $tz = new DateTimeZone('Asia/Manila');
        $now = new DateTimeImmutable('now', $tz);
        $segmentMinutes = $this->segmentMinutes($route);
        $totalMinutes = array_sum($segmentMinutes) + 6 * max(0, count($route['stops']) - 2);

        $pairs = $this->availableBusDriverPairs($operatingDate);
        if ($pairs === []) {
            throw HttpException::conflict('No active bus with an active driver is free on this date. Add buses and drivers first.');
        }

        $existingTrips = $this->tripsOnDate($operatingDate);
        $assignments = $this->assignmentsByTerminal();

        // Deterministic randomness per date + route, so re-running gives a similar day.
        mt_srand(crc32($operatingDate . $route['route_code']));

        $created = 0;
        $skipped = 0;
        $skipReason = null;
        $delayAdded = false;

        $slot = new DateTimeImmutable("{$operatingDate} " . self::FIRST_DEPARTURE, $tz);
        $last = new DateTimeImmutable("{$operatingDate} " . self::LAST_DEPARTURE, $tz);

        for (; $slot <= $last; $slot = $slot->add(new DateInterval('PT' . self::INTERVAL_MINUTES . 'M'))) {
            $plannedArrival = $slot->add(new DateInterval("PT{$totalMinutes}M"));

            $pair = $this->pickFreePair($pairs, $existingTrips, $slot, $plannedArrival);
            if ($pair === null) {
                $skipped++;
                $skipReason ??= 'No bus and driver were free at that hour.';
                continue;
            }

            try {
                Database::transaction(function () use (
                    $actor, $operatingDate, $route, $pair, $slot, $plannedArrival, $now, $segmentMinutes,
                    $assignments, &$existingTrips, &$delayAdded, $ipAddress
                ): void {
                    $dispatchId = $this->sampleDispatchFor($actor, $pair, $operatingDate, $ipAddress);

                    $trip = $this->tripService->create($actor, [
                        'daily_dispatch_id' => $dispatchId,
                        'bus_id' => null,
                        'operating_date' => null,
                        'route_id' => (string) $route['id'],
                        'trip_code' => null,
                        'scheduled_departure' => $slot->format(DATE_ATOM),
                        // Explicit planned arrival so overlap checks also work on routes
                        // whose segment times are not configured yet.
                        'expected_arrival' => $plannedArrival->format(DATE_ATOM),
                        'primary_driver_id' => $pair['driver_id'],
                        'relief_driver_ids' => [],
                    ], $ipAddress);

                    $existingTrips[] = [
                        'bus_id' => $pair['bus_id'],
                        'driver_id' => $pair['driver_id'],
                        'start' => $slot,
                        'end' => $plannedArrival,
                    ];

                    $progress = $this->simulateProgress($actor, $trip, $route, $segmentMinutes, $slot, $now, $assignments);

                    // One realistic delay on a bus that is currently on the road.
                    if (!$delayAdded && $progress['status'] !== 'completed' && $progress['last_terminal_id'] !== null) {
                        $this->delayService->reportDelay(
                            $actor,
                            (string) $trip['id'],
                            $progress['last_terminal_id'],
                            mt_rand(3, 5) * 5,
                            self::DELAY_REASONS[mt_rand(0, count(self::DELAY_REASONS) - 1)],
                            $ipAddress
                        );
                        $delayAdded = true;
                    }
                });
                $created++;
            } catch (HttpException $e) {
                // A conflicting real trip or driver schedule: leave that slot empty.
                $skipped++;
                $skipReason ??= $e->getMessage();
            }
        }

        $this->activityLogs->record(
            $actor->id,
            'sample_data.generated',
            'route',
            (string) $route['id'],
            sprintf('Generated %d sample trip(s) on %s for %s.', $created, $operatingDate, $route['route_code']),
            null,
            ['operating_date' => $operatingDate, 'created_trips' => $created, 'skipped_slots' => $skipped],
            $ipAddress
        );

        return [
            'route_code' => (string) $route['route_code'],
            'created_trips' => $created,
            'skipped_slots' => $skipped,
            'skip_reason' => $skipReason,
            'operating_date' => $operatingDate,
        ];
    }

    /**
     * Removes every sample dispatch on a date together with its trips and their tracking data.
     *
     * @return array{removed_trips: int, removed_dispatches: int, operating_date: string}
     */
    public function removeForDate(AuthContext $actor, string $operatingDate, ?string $ipAddress): array
    {
        return Database::transaction(function () use ($actor, $operatingDate, $ipAddress): array {
            $stmt = $this->db->prepare(
                'SELECT id FROM public.daily_dispatches WHERE operating_date = :d AND remarks LIKE :marker'
            );
            $stmt->execute([':d' => $operatingDate, ':marker' => self::SAMPLE_MARKER . '%']);
            $dispatchIds = $stmt->fetchAll(PDO::FETCH_COLUMN);

            if ($dispatchIds === []) {
                return ['removed_trips' => 0, 'removed_dispatches' => 0, 'operating_date' => $operatingDate];
            }

            $in = implode(',', array_fill(0, count($dispatchIds), '?'));
            $tripStmt = $this->db->prepare("SELECT id FROM public.trips WHERE daily_dispatch_id IN ({$in})");
            $tripStmt->execute($dispatchIds);
            $tripIds = $tripStmt->fetchAll(PDO::FETCH_COLUMN);

            if ($tripIds !== []) {
                $tin = implode(',', array_fill(0, count($tripIds), '?'));
                $updateSub = "SELECT id FROM public.tracking_updates WHERE trip_id IN ({$tin})";
                foreach ([
                    "DELETE FROM public.tracking_update_revisions WHERE tracking_update_id IN ({$updateSub})",
                    "DELETE FROM public.tracking_correction_requests WHERE tracking_update_id IN ({$updateSub})",
                    "DELETE FROM public.tracking_updates WHERE trip_id IN ({$tin})",
                    "DELETE FROM public.delay_reports WHERE trip_id IN ({$tin})",
                    "DELETE FROM public.trips WHERE id IN ({$tin})",
                ] as $sql) {
                    $this->db->prepare($sql)->execute($tripIds);
                }
            }

            $this->db->prepare("DELETE FROM public.daily_dispatches WHERE id IN ({$in})")->execute($dispatchIds);

            $this->activityLogs->record(
                $actor->id,
                'sample_data.removed',
                'daily_dispatch',
                null,
                sprintf('Removed %d sample trip(s) and %d sample dispatch(es) on %s.', count($tripIds), count($dispatchIds), $operatingDate),
                ['operating_date' => $operatingDate, 'trip_ids' => $tripIds],
                null,
                $ipAddress
            );

            return [
                'removed_trips' => count($tripIds),
                'removed_dispatches' => count($dispatchIds),
                'operating_date' => $operatingDate,
            ];
        });
    }

    /**
     * Logs checkpoint events for a trip up to "now", then updates progress and the public feed once.
     *
     * @return array{status: string, last_terminal_id: ?string}
     */
    private function simulateProgress(
        AuthContext $actor,
        array $trip,
        array $route,
        array $segmentMinutes,
        DateTimeImmutable $departure,
        DateTimeImmutable $now,
        array $assignments
    ): array {
        $stops = $route['stops'];
        $maxSeq = count($stops);
        $events = [];

        $cursor = $departure->add(new DateInterval('PT' . mt_rand(0, 6) . 'M'));
        if ($cursor > $now) {
            return ['status' => 'scheduled', 'last_terminal_id' => null];
        }
        $events[] = [$stops[0], 'departure', $cursor];

        for ($i = 1; $i < $maxSeq; $i++) {
            $travel = max(5, $segmentMinutes[$i - 1] + mt_rand(-2, 6));
            $arrival = $cursor->add(new DateInterval("PT{$travel}M"));
            if ($arrival > $now) {
                break;
            }
            $events[] = [$stops[$i], 'arrival', $arrival];
            if ($i === $maxSeq - 1) {
                $cursor = $arrival;
                break;
            }
            $leave = $arrival->add(new DateInterval('PT' . mt_rand(3, 8) . 'M'));
            if ($leave > $now) {
                break;
            }
            $events[] = [$stops[$i], 'departure', $leave];
            $cursor = $leave;
        }

        $insert = $this->db->prepare(
            'INSERT INTO public.tracking_updates (trip_id, terminal_id, event_type, event_time, is_delayed_submission, recorded_by)
             VALUES (:trip_id, :terminal_id, :event_type, CAST(:event_time AS TIMESTAMPTZ), false, :recorded_by)'
        );
        foreach ($events as [$stop, $type, $time]) {
            $insert->execute([
                ':trip_id' => $trip['id'],
                ':terminal_id' => $stop['terminal_id'],
                ':event_type' => $type,
                ':event_time' => $time->format(DATE_ATOM),
                // Recorded by the terminal's timekeeper when one is assigned.
                ':recorded_by' => $assignments[(string) $stop['terminal_id']] ?? $actor->id,
            ]);
        }

        [$lastStop, $lastType, $lastTime] = $events[count($events) - 1];
        $lastSeq = (int) $lastStop['sequence_order'];
        $status = match (true) {
            $lastSeq === 1 => 'departed',
            $lastType === 'arrival' && $lastSeq === $maxSeq => 'completed',
            $lastType === 'arrival' => 'arrived',
            default => 'in_transit',
        };

        $this->trips->resetTrackingProgress(
            (string) $trip['id'],
            $status,
            (string) $lastStop['terminal_id'],
            $events[0][2]->format(DATE_ATOM),
            $status === 'completed' ? $lastTime->format(DATE_ATOM) : null
        );

        // One notification rebuilds ETAs + the public feed (Realtime) and writes one audit entry.
        $this->trackingSubject->notify(new TrackingEvent(
            eventType: TrackingEvent::TYPE_TRACKING_RECORDED,
            tripId: (string) $trip['id'],
            tripCode: (string) $trip['trip_code'],
            summary: sprintf('Sample data: logged %d checkpoint event(s) for trip %s (now %s).', count($events), $trip['trip_code'], $status),
            actorUserId: $actor->id,
            ipAddress: null,
            entityType: 'trip',
            entityId: (string) $trip['id'],
            oldValues: ['trip_status' => 'scheduled'],
            newValues: ['trip_status' => $status, 'sample_data' => true]
        ));

        return ['status' => $status, 'last_terminal_id' => $status === 'completed' ? null : (string) $lastStop['terminal_id']];
    }

    /**
     * Minutes per segment: configured value, else the reverse route's matching segment, else a fallback.
     *
     * @return list<int>
     */
    private function segmentMinutes(array $route): array
    {
        $reverse = [];
        $stmt = $this->db->prepare(
            'SELECT rs.from_terminal_id, rs.to_terminal_id, rs.estimated_duration_minutes
             FROM public.route_segments rs
             JOIN public.routes r ON r.id = rs.route_id
             WHERE r.origin_terminal_id = :dest AND r.destination_terminal_id = :origin
               AND rs.estimated_duration_minutes IS NOT NULL'
        );
        $stmt->execute([
            ':dest' => $route['destination_terminal']['id'] ?? $route['destination_terminal_id'] ?? null,
            ':origin' => $route['origin_terminal']['id'] ?? $route['origin_terminal_id'] ?? null,
        ]);
        foreach ($stmt->fetchAll(PDO::FETCH_ASSOC) as $row) {
            $reverse[$row['to_terminal_id'] . '>' . $row['from_terminal_id']] = (int) $row['estimated_duration_minutes'];
        }

        $minutes = [];
        foreach ($route['segments'] as $seg) {
            $configured = $seg['estimated_duration_minutes'] ?? null;
            $minutes[] = $configured !== null
                ? (int) $configured
                : ($reverse[$seg['from_terminal_id'] . '>' . $seg['to_terminal_id']] ?? self::FALLBACK_SEGMENT_MINUTES);
        }

        return $minutes;
    }

    /**
     * Active buses paired with active drivers. Buses that already have a real (non-sample)
     * dispatch on the date are left alone.
     *
     * @return list<array{bus_id: string, driver_id: string, dispatch_id: ?string}>
     */
    private function availableBusDriverPairs(string $operatingDate): array
    {
        $buses = $this->db->prepare(
            "SELECT b.id, d.id AS dispatch_id, d.remarks, d.default_driver_id
             FROM public.buses b
             LEFT JOIN public.daily_dispatches d
               ON d.bus_id = b.id AND d.operating_date = :d AND d.status <> 'cancelled'
             WHERE b.is_active = true AND b.status = 'active'
             ORDER BY b.bus_number"
        );
        $buses->execute([':d' => $operatingDate]);
        $busRows = array_values(array_filter(
            $buses->fetchAll(PDO::FETCH_ASSOC),
            static fn(array $r): bool => $r['dispatch_id'] === null || str_starts_with((string) $r['remarks'], self::SAMPLE_MARKER)
        ));

        $drivers = $this->db->query('SELECT id FROM public.drivers WHERE is_active = true ORDER BY full_name')->fetchAll(PDO::FETCH_COLUMN);

        $usedDrivers = [];
        $pairs = [];
        foreach ($busRows as $row) {
            $driverId = $row['default_driver_id'];
            if ($driverId === null || in_array($driverId, $usedDrivers, true)) {
                $driverId = null;
                foreach ($drivers as $candidate) {
                    if (!in_array($candidate, $usedDrivers, true)) {
                        $driverId = $candidate;
                        break;
                    }
                }
            }
            if ($driverId === null) {
                break;
            }
            $usedDrivers[] = $driverId;
            $pairs[] = ['bus_id' => (string) $row['id'], 'driver_id' => (string) $driverId, 'dispatch_id' => $row['dispatch_id']];
        }

        return $pairs;
    }

    /**
     * @return list<array{bus_id: string, driver_id: ?string, start: DateTimeImmutable, end: DateTimeImmutable}>
     */
    private function tripsOnDate(string $operatingDate): array
    {
        $stmt = $this->db->prepare(
            "SELECT d.bus_id, tp.driver_id, t.scheduled_departure, t.expected_arrival
             FROM public.trips t
             JOIN public.daily_dispatches d ON d.id = t.daily_dispatch_id
             LEFT JOIN public.trip_personnel tp ON tp.trip_id = t.id AND tp.assignment_role = 'primary_driver'
             WHERE d.operating_date = :d AND t.status <> 'cancelled'"
        );
        $stmt->execute([':d' => $operatingDate]);
        $tz = new DateTimeZone('Asia/Manila');
        $rows = [];
        foreach ($stmt->fetchAll(PDO::FETCH_ASSOC) as $r) {
            $start = new DateTimeImmutable((string) $r['scheduled_departure'], $tz);
            $rows[] = [
                'bus_id' => (string) $r['bus_id'],
                'driver_id' => $r['driver_id'] !== null ? (string) $r['driver_id'] : null,
                'start' => $start,
                'end' => $r['expected_arrival'] !== null ? new DateTimeImmutable((string) $r['expected_arrival'], $tz) : $start->add(new DateInterval('PT4H')),
            ];
        }

        return $rows;
    }

    private function pickFreePair(array $pairs, array $existingTrips, DateTimeImmutable $start, DateTimeImmutable $end): ?array
    {
        $gap = new DateInterval('PT' . self::TURNAROUND_MINUTES . 'M');
        foreach ($pairs as $pair) {
            $busy = false;
            foreach ($existingTrips as $t) {
                $sameResource = $t['bus_id'] === $pair['bus_id'] || ($t['driver_id'] !== null && $t['driver_id'] === $pair['driver_id']);
                if ($sameResource && $start < $t['end']->add($gap) && $t['start'] < $end->add($gap)) {
                    $busy = true;
                    break;
                }
            }
            if (!$busy) {
                return $pair;
            }
        }

        return null;
    }

    private function sampleDispatchFor(AuthContext $actor, array $pair, string $operatingDate, ?string $ipAddress): string
    {
        $stmt = $this->db->prepare(
            "SELECT id FROM public.daily_dispatches
             WHERE bus_id = :bus AND operating_date = :d AND status <> 'cancelled' AND remarks LIKE :marker
             LIMIT 1"
        );
        $stmt->execute([':bus' => $pair['bus_id'], ':d' => $operatingDate, ':marker' => self::SAMPLE_MARKER . '%']);
        $id = $stmt->fetchColumn();
        if (is_string($id) && $id !== '') {
            return $id;
        }

        $dispatch = $this->dispatchService->create($actor, [
            'bus_id' => $pair['bus_id'],
            'operating_date' => $operatingDate,
            'default_driver_id' => $pair['driver_id'],
            'remarks' => self::SAMPLE_MARKER . ' Generated for demo/testing. Remove from Dispatches & Trips.',
        ], $ipAddress);

        return (string) $dispatch['id'];
    }

    /**
     * @return array<string, string> terminal_id => timekeeper user_id
     */
    private function assignmentsByTerminal(): array
    {
        $map = [];
        try {
            $rows = $this->db->query(
                'SELECT terminal_id, user_id FROM public.timekeeper_assignments WHERE is_active = true'
            )->fetchAll(PDO::FETCH_ASSOC);
            foreach ($rows as $r) {
                $map[(string) $r['terminal_id']] = (string) $r['user_id'];
            }
        } catch (Throwable) {
            // Fall back to the admin as recorder.
        }

        return $map;
    }
}
