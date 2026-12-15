<?php

declare(strict_types=1);

namespace App\Services;

use App\Auth\AuthContext;
use App\Core\TimeRules;
use App\Repositories\ActivityLogRepository;
use App\Repositories\PublicTrackingFeedRepository;
use App\Repositories\RouteRepository;
use App\Repositories\TripRepository;
use DateInterval;
use DateTimeImmutable;
use DateTimeZone;
use PDO;
use Throwable;

/**
 * A bus's working day (its "shift") is one round trip: one trip out, one trip back.
 *
 * When the first trip of the day is completed, the same bus and driver are set up for the
 * trip back automatically. The bus is ready TURNAROUND_MINUTES after it arrived (or after its
 * estimated arrival, if it came in early). If another bus already leaves that terminal within
 * the hour, the return waits for the next free spot, and later departures that would now be
 * too close are moved back so departures stay at least an hour apart.
 *
 * When the trip back is completed, the bus's shift is over for the day.
 *
 * The turnaround and the hour spacing apply only with TIME_RULES on (see TimeRules); with them
 * off, the trip back is set for the moment the bus arrived and it can leave right away.
 */
final class ShiftService
{
    /** Rest and loading time at the far terminal before the trip back. */
    public const TURNAROUND_MINUTES = 90;

    public function __construct(
        private readonly PDO $db,
        private readonly TripRepository $trips,
        private readonly RouteRepository $routes,
        private readonly TripService $tripService,
        private readonly PublicTrackingFeedRepository $publicFeed,
        private readonly EtaCalculator $etaCalculator,
        private readonly ActivityLogRepository $activityLogs
    ) {
    }

    /**
     * Called right after a trip reaches its final stop. Never throws: a problem is written
     * to the audit log so the tracking update itself always succeeds.
     */
    public function afterTripCompleted(AuthContext $actor, string $tripId): void
    {
        try {
            $this->handleCompletion($actor, $tripId);
        } catch (Throwable $e) {
            error_log('[shift] ' . $e->getMessage());
            try {
                $this->activityLogs->record($actor->id, 'shift.error', 'trip', $tripId, 'Could not set up the trip back: ' . mb_substr($e->getMessage(), 0, 400), null, null, null);
            } catch (Throwable) {
            }
        }
    }

    /**
     * Makes sure every bus that finished its trip out at $terminalId on $date has its trip back,
     * right now (called when the timekeeper's list loads).
     *
     * @return list<string> one line per bus whose trip back could not be set up, with the reason
     */
    public function ensureTripBacksAt(AuthContext $actor, string $terminalId, string $date): array
    {
        $stmt = $this->db->prepare(
            "SELECT t.id, t.trip_code, b.bus_number
             FROM public.trips t
             JOIN public.daily_dispatches d ON d.id = t.daily_dispatch_id
             JOIN public.buses b ON b.id = d.bus_id
             WHERE d.operating_date = :d
               AND t.status = 'completed'
               AND (SELECT rt.terminal_id FROM public.route_terminals rt WHERE rt.route_id = t.route_id
                    ORDER BY rt.sequence_order DESC LIMIT 1) = CAST(:terminal AS UUID)
               AND NOT EXISTS (
                   SELECT 1 FROM public.trips o
                   WHERE o.daily_dispatch_id = t.daily_dispatch_id AND o.id <> t.id AND o.status <> 'cancelled'
                     AND o.scheduled_departure > t.scheduled_departure
               )
               AND NOT EXISTS (
                   SELECT 1 FROM public.trips o
                   WHERE o.daily_dispatch_id = t.daily_dispatch_id AND o.id <> t.id AND o.status <> 'cancelled'
                     AND o.scheduled_departure < t.scheduled_departure
               )"
        );
        $stmt->execute([':d' => $date, ':terminal' => $terminalId]);
        $problems = [];
        foreach ($stmt->fetchAll(PDO::FETCH_ASSOC) as $row) {
            try {
                $this->handleCompletion($actor, (string) $row['id']);
            } catch (Throwable $e) {
                $problems[] = sprintf('Bus %s (%s): %s', $row['bus_number'], $row['trip_code'], $e->getMessage());
                error_log('[shift] ' . $e->getMessage());
            }
        }
        return $problems;
    }

    private function handleCompletion(AuthContext $actor, string $tripId): void
    {
        $trip = $this->trips->findById($tripId);
        if ($trip === null || $trip['status'] !== 'completed') {
            return;
        }
        $legs = $this->legs((string) $trip['daily_dispatch_id']);
        $position = array_search($tripId, array_column($legs, 'id'), true);
        $bus = (string) $trip['bus']['bus_number'];

        if ($position !== 0) {
            // The trip back is done: the bus's shift is over for today.
            $this->activityLogs->record(
                $actor->id,
                'shift.ended',
                'trip',
                $tripId,
                sprintf('Bus %s finished its round trip with %s. Its shift has ended for %s.', $bus, $trip['trip_code'], $trip['operating_date']),
                null,
                ['bus_id' => $trip['bus']['id'], 'operating_date' => $trip['operating_date']],
                null
            );
            return;
        }

        $reverse = $this->reverseRoute($trip['route']);
        if ($reverse === null) {
            throw new \RuntimeException(sprintf(
                'No active route goes %s → %s, so the bus has no trip back. Activate or add that route.',
                $trip['route']['destination_terminal']['name'],
                $trip['route']['origin_terminal']['name']
            ));
        }

        $tz = $this->tz();
        $arrived = new DateTimeImmutable((string) $trip['actual_arrival'], $tz);
        $estimated = $trip['expected_arrival'] !== null ? new DateTimeImmutable((string) $trip['expected_arrival'], $tz) : $arrived;
        $rules = TimeRules::enabled();
        // With the time rules off the bus can head back the moment it arrives.
        $ready = $rules
            ? max($arrived, $estimated)->add(new DateInterval('PT' . self::TURNAROUND_MINUTES . 'M'))
            : $arrived;
        $origin = (string) $trip['route']['destination_terminal']['id'];
        $date = (string) $trip['operating_date'];

        $next = $legs[1] ?? null;
        if ($next !== null) {
            // The trip back is already planned (automatic timetable): keep it unless the bus
            // came in too late for it.
            if (!$rules || $next['status'] !== 'scheduled' || $next['route']['id'] !== $reverse['id']) {
                return;
            }
            $planned = new DateTimeImmutable((string) $next['scheduled_departure'], $tz);
            if ($planned >= $ready) {
                return;
            }
            $slot = $this->queueSlot($origin, $date, $ready, (string) $next['id']);
            if ($slot->format('Y-m-d') !== $date) {
                return;
            }
            $this->makeRoomAfter($actor, $origin, $date, $slot, (string) $next['id']);
            $this->retime($actor, $next, $slot, sprintf(
                'Bus %s reached %s at %s, so its trip back %s now leaves at %s (%d min turnaround).',
                $bus,
                $trip['route']['destination_terminal']['name'],
                $arrived->setTimezone($tz)->format('g:i A'),
                $next['trip_code'],
                $slot->format('g:i A'),
                self::TURNAROUND_MINUTES
            ));
            return;
        }

        $slot = $rules ? $this->queueSlot($origin, $date, $ready, null) : $ready;
        if ($slot->format('Y-m-d') !== $date) {
            // Late in the day: still give the bus its trip back (the timekeeper can send it off
            // as soon as it is there), at its ready time or the last minute of the day.
            $slot = $ready->format('Y-m-d') === $date ? $ready : new DateTimeImmutable($date . ' 23:59', $tz);
        } elseif ($rules) {
            $this->makeRoomAfter($actor, $origin, $date, $slot, null);
        }
        $created = $this->createTripBack($actor, $trip, (string) $reverse['id'], $slot);
        $this->activityLogs->record(
            $actor->id,
            'shift.return_scheduled',
            'trip',
            (string) $created['id'],
            sprintf(
                'Bus %s completed %s; its trip back %s (driver %s) leaves %s at %s.',
                $bus,
                $trip['trip_code'],
                $created['trip_code'],
                $created['primary_driver']['full_name'] ?? 'unassigned',
                $trip['route']['destination_terminal']['name'],
                $slot->format('g:i A')
            ),
            null,
            ['scheduled_departure' => $slot->format(DATE_ATOM)],
            null
        );
    }

    /**
     * Creates the trip back with the trip out's driver; if that driver cannot take it (inactive
     * or booked elsewhere), the bus's default driver for the day takes it instead.
     *
     * @return array<string, mixed>
     */
    private function createTripBack(AuthContext $actor, array $tripOut, string $reverseRouteId, DateTimeImmutable $slot): array
    {
        $candidates = array_values(array_unique(array_filter([
            $tripOut['primary_driver']['id'] ?? null,
            $this->defaultDriverId((string) $tripOut['daily_dispatch_id']),
        ])));
        if ($candidates === []) {
            $candidates = [null];
        }
        $firstError = null;
        foreach ($candidates as $driverId) {
            try {
                return $this->tripService->create($actor, [
                    'daily_dispatch_id' => (string) $tripOut['daily_dispatch_id'],
                    'bus_id' => null,
                    'operating_date' => null,
                    'route_id' => $reverseRouteId,
                    'trip_code' => null,
                    'scheduled_departure' => $slot->format(DATE_ATOM),
                    'expected_arrival' => null,
                    'primary_driver_id' => $driverId,
                    'relief_driver_ids' => [],
                ], null, true);
            } catch (Throwable $e) {
                $firstError ??= $e;
            }
        }
        throw $firstError;
    }

    private function defaultDriverId(string $dispatchId): ?string
    {
        $stmt = $this->db->prepare('SELECT default_driver_id FROM public.daily_dispatches WHERE id = CAST(:id AS UUID)');
        $stmt->execute([':id' => $dispatchId]);
        $id = $stmt->fetchColumn();
        return is_string($id) && $id !== '' ? $id : null;
    }

    /**
     * Earliest time at or after $ready when the bus can leave $origin: departures that cannot
     * move (already left, or earlier in the queue) keep their place, an hour apart.
     */
    private function queueSlot(string $origin, string $date, DateTimeImmutable $ready, ?string $excludeTripId): DateTimeImmutable
    {
        $gap = TripService::MIN_DEPARTURE_GAP_MINUTES * 60;
        $t = $ready;
        $departures = $this->departuresFrom($origin, $date, $excludeTripId);
        for ($guard = 0; $guard < 100; $guard++) {
            $moved = false;
            foreach ($departures as $d) {
                $blocks = !$d['movable'] || $d['time'] <= $t;
                if ($blocks && abs($t->getTimestamp() - $d['time']->getTimestamp()) < $gap) {
                    $t = $d['time']->add(new DateInterval('PT' . TripService::MIN_DEPARTURE_GAP_MINUTES . 'M'));
                    $moved = true;
                }
            }
            if (!$moved) {
                break;
            }
        }
        return $t;
    }

    /** Moves later, not-yet-departed trips from $origin back so they leave at least an hour after $slot. */
    private function makeRoomAfter(AuthContext $actor, string $origin, string $date, DateTimeImmutable $slot, ?string $excludeTripId): void
    {
        $gapMinutes = TripService::MIN_DEPARTURE_GAP_MINUTES;
        $previous = $slot;
        foreach ($this->departuresFrom($origin, $date, $excludeTripId) as $d) {
            if ($d['time'] < $slot) {
                continue;
            }
            if (!$d['movable']) {
                $previous = max($previous, $d['time']);
                continue;
            }
            $earliest = $previous->add(new DateInterval("PT{$gapMinutes}M"));
            if ($d['time'] >= $earliest) {
                break;
            }
            if ($earliest->format('Y-m-d') !== $date) {
                break;
            }
            $trip = $this->trips->findById($d['id']);
            if ($trip === null) {
                continue;
            }
            $this->retime($actor, $trip, $earliest, sprintf(
                'Trip %s moved from %s to %s to stay an hour apart from the bus leaving before it.',
                $trip['trip_code'],
                $d['time']->format('g:i A'),
                $earliest->format('g:i A')
            ));
            $previous = $earliest;
        }
    }

    /** Sets a new departure time on a trip that has not left yet, keeping its travel time. */
    private function retime(AuthContext $actor, array $trip, DateTimeImmutable $departure, string $summary): void
    {
        $tz = $this->tz();
        $oldDeparture = new DateTimeImmutable((string) $trip['scheduled_departure'], $tz);
        $route = $this->routes->findById((string) $trip['route']['id'], true);
        // Keep the trip's planned travel time; only the clock moves.
        if ($trip['expected_arrival'] !== null) {
            $shift = $departure->getTimestamp() - $oldDeparture->getTimestamp();
            $arrival = (new DateTimeImmutable((string) $trip['expected_arrival'], $tz))->modify(($shift >= 0 ? '+' : '') . $shift . ' seconds')->format(DATE_ATOM);
        } else {
            $arrival = $route !== null ? $this->etaCalculator->calculateExpectedArrival($departure->format(DATE_ATOM), $route['segments']) : null;
        }

        $this->db->prepare(
            'UPDATE public.trips SET scheduled_departure = CAST(:dep AS TIMESTAMPTZ), expected_arrival = CAST(:arr AS TIMESTAMPTZ)
             WHERE id = :id AND status = \'scheduled\''
        )->execute([':dep' => $departure->format(DATE_ATOM), ':arr' => $arrival, ':id' => $trip['id']]);

        if ($route !== null) {
            $this->publicFeed->syncTrip((string) $trip['id'], $this->etaCalculator->buildEtaSnapshot($route['stops'], $route['segments'], $departure->format(DATE_ATOM), 1));
        }
        $this->activityLogs->record(
            $actor->id,
            'trip.auto_retimed',
            'trip',
            (string) $trip['id'],
            $summary,
            ['scheduled_departure' => $trip['scheduled_departure'], 'expected_arrival' => $trip['expected_arrival']],
            ['scheduled_departure' => $departure->format(DATE_ATOM), 'expected_arrival' => $arrival],
            null
        );
    }

    /** @return list<array{id: string, time: DateTimeImmutable, movable: bool}> */
    private function departuresFrom(string $origin, string $date, ?string $excludeTripId): array
    {
        $stmt = $this->db->prepare(
            "SELECT t.id, t.status, t.scheduled_departure, t.actual_departure
             FROM public.trips t
             JOIN public.route_terminals rt ON rt.route_id = t.route_id AND rt.sequence_order = 1
             JOIN public.daily_dispatches d ON d.id = t.daily_dispatch_id
             WHERE rt.terminal_id = CAST(:origin AS UUID) AND d.operating_date = :d AND t.status <> 'cancelled'
             ORDER BY t.scheduled_departure"
        );
        $stmt->execute([':origin' => $origin, ':d' => $date]);
        $tz = $this->tz();
        $out = [];
        foreach ($stmt->fetchAll(PDO::FETCH_ASSOC) as $r) {
            if ($excludeTripId !== null && (string) $r['id'] === $excludeTripId) {
                continue;
            }
            $out[] = [
                'id' => (string) $r['id'],
                'time' => new DateTimeImmutable((string) $r['scheduled_departure'], $tz),
                'movable' => $r['status'] === 'scheduled' && $r['actual_departure'] === null,
            ];
        }
        return $out;
    }

    /** @return list<array<string, mixed>> the bus's non-cancelled trips that day, in order */
    private function legs(string $dispatchId): array
    {
        return array_values(array_filter(
            $this->trips->listByDispatchId($dispatchId),
            static fn(array $t): bool => $t['status'] !== 'cancelled'
        ));
    }

    /** The active route that runs the other way (destination back to origin). */
    private function reverseRoute(array $route): ?array
    {
        $stmt = $this->db->prepare(
            "SELECT r.id FROM public.routes r
             JOIN public.route_terminals a ON a.route_id = r.id AND a.sequence_order = 1
             JOIN public.route_terminals b ON b.route_id = r.id
                  AND b.sequence_order = (SELECT MAX(sequence_order) FROM public.route_terminals WHERE route_id = r.id)
             WHERE r.is_active = true AND a.terminal_id = CAST(:o AS UUID) AND b.terminal_id = CAST(:d AS UUID)
             LIMIT 1"
        );
        $stmt->execute([':o' => $route['destination_terminal']['id'], ':d' => $route['origin_terminal']['id']]);
        $id = $stmt->fetchColumn();
        return is_string($id) ? ['id' => $id] : null;
    }

    private function tz(): DateTimeZone
    {
        return new DateTimeZone(date_default_timezone_get() ?: 'Asia/Manila');
    }
}
