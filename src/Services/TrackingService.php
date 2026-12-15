<?php

declare(strict_types=1);

namespace App\Services;

use App\Auth\AuthContext;
use App\Config\Database;
use App\Core\HttpException;
use App\Core\TimeRules;
use App\Patterns\Observer\TrackingEvent;
use App\Patterns\Observer\TrackingSubject;
use App\Patterns\State\TripStateContext;
use App\Patterns\State\TripStateFactory;
use App\Repositories\DelayReportRepository;
use App\Repositories\PublicTrackingFeedRepository;
use App\Repositories\RouteRepository;
use App\Repositories\TerminalRepository;
use App\Repositories\TrackingUpdateRepository;
use App\Repositories\TripRepository;
use DateTimeImmutable;
use DateTimeZone;

/**
 * Core Checkpoint Tracking Engine enforcing route checkpoint sequence rules,
 * strict Timekeeper 1-to-1 terminal scoping, delayed submissions, State transitions,
 * and Observer notifications.
 */
final class TrackingService
{
    public const VALID_EVENT_TYPES = ['arrival', 'departure'];

    /** Allowed forward clock skew (5 minutes) for event_time submissions. */
    private const MAX_FUTURE_SKEW_SECONDS = 300;

    /** A bus may be logged leaving its first terminal at most this many minutes before its scheduled time. */
    public const EARLY_DEPARTURE_MINUTES = 15;
    /** How long after logging a timekeeper may still undo their own event. */
    public const UNDO_WINDOW_MINUTES = 30;

    public function __construct(
        private readonly TripRepository $trips,
        private readonly RouteRepository $routes,
        private readonly TerminalRepository $terminals,
        private readonly TrackingUpdateRepository $trackingUpdates,
        private readonly DelayReportRepository $delayReports,
        private readonly PublicTrackingFeedRepository $publicFeed,
        private readonly TrackingSubject $trackingSubject,
        private readonly ?ShiftService $shifts = null
    ) {
    }

    /**
     * Returns the terminal queue of trips passing through a terminal on a given operating_date.
     * Timekeepers are strictly scoped to their own actively assigned terminal.
     *
     * @return array<string, mixed>
     */
    public function getTerminalQueue(
        AuthContext $actor,
        ?string $requestedTerminalId,
        ?string $operatingDate,
        ?string $statusFilter
    ): array {
        $terminalId = $this->resolveAuthorizedTerminalId($actor, $requestedTerminalId);
        $terminal = $this->terminals->findById($terminalId);
        if ($terminal === null) {
            throw HttpException::notFound('Terminal not found.');
        }

        $date = $operatingDate ?? date('Y-m-d');
        // Buses that finished their trip out here get their trip back right away.
        $tripBackIssues = $this->shifts !== null ? $this->shifts->ensureTripBacksAt($actor, $terminalId, $date) : [];
        $trips = $this->trackingUpdates->listTerminalQueue($terminalId, $date, $statusFilter);

        return [
            'terminal' => [
                'id' => $terminal['id'],
                'code' => $terminal['code'],
                'name' => $terminal['name'],
                'location' => $terminal['location'],
            ],
            'operating_date' => $date,
            'trip_count' => count($trips),
            'trips' => $trips,
            'trip_back_issues' => $tripBackIssues,
            'time_rules' => TimeRules::enabled(),
        ];
    }

    /**
     * Returns the complete checkpoint timeline, updates, active/resolved delays, and ETA snapshot for a trip.
     *
     * @return array<string, mixed>
     */
    public function getTripTimeline(string $tripId): array
    {
        $trip = $this->trips->findById($tripId);
        if ($trip === null) {
            throw HttpException::notFound('Trip not found.');
        }

        $routeId = (string) $trip['route']['id'];
        $stops = $this->routes->getStops($routeId);
        $updates = $this->trackingUpdates->listByTripId($tripId);
        $delays = $this->delayReports->listByTripId($tripId);
        $feed = $this->publicFeed->findByTripId($tripId);

        $updatesByTerminal = [];
        foreach ($updates as $u) {
            $updatesByTerminal[$u['terminal_id']][$u['event_type']] = $u;
        }

        $etaByTerminal = [];
        if ($feed !== null && is_array($feed['eta_snapshot'])) {
            foreach ($feed['eta_snapshot'] as $entry) {
                if (isset($entry['terminal_id'])) {
                    $etaByTerminal[(string) $entry['terminal_id']] = $entry;
                }
            }
        }

        $maxSeq = count($stops);
        $checkpoints = [];
        foreach ($stops as $stop) {
            $tid = (string) $stop['terminal_id'];
            $seq = (int) $stop['sequence_order'];
            $etaEntry = $etaByTerminal[$tid] ?? null;

            $checkpoints[] = [
                'sequence_order' => $seq,
                'is_origin' => $seq === 1,
                'is_destination' => $seq === $maxSeq,
                'terminal_id' => $tid,
                'terminal_code' => $stop['terminal_code'],
                'terminal_name' => $stop['terminal_name'],
                'terminal_location' => $stop['terminal_location'],
                'arrival' => $updatesByTerminal[$tid]['arrival'] ?? null,
                'departure' => $updatesByTerminal[$tid]['departure'] ?? null,
                'eta_status' => $etaEntry['status'] ?? 'upcoming',
                'estimated_arrival' => $etaEntry['estimated_arrival'] ?? null,
            ];
        }

        return [
            'trip' => $trip,
            'checkpoints' => $checkpoints,
            'tracking_updates' => $updates,
            'delay_reports' => $delays,
            'eta_snapshot' => $feed['eta_snapshot'] ?? [],
        ];
    }

    /**
     * Records a checkpoint Arrival or Departure event (including delayed submissions)
     * using the State Pattern for trip lifecycle transitions and Observer Pattern for live propagation.
     *
     * @param array{
     *     trip_id: string,
     *     terminal_id: ?string,
     *     event_type: string,
     *     event_time: ?string,
     *     is_delayed_submission: bool,
     *     delay_reason: ?string
     * } $payload
     * @return array<string, mixed>
     */
    public function recordUpdate(AuthContext $actor, array $payload, ?string $ipAddress): array
    {
        $terminalId = $this->resolveAuthorizedTerminalId($actor, $payload['terminal_id']);

        $trip = $this->trips->findById($payload['trip_id']);
        if ($trip === null) {
            throw HttpException::notFound('Trip not found.');
        }

        $stateContext = new TripStateContext(
            $trip['id'],
            $trip['trip_code'],
            TripStateFactory::fromStatus((string) $trip['status'])
        );

        if ($stateContext->getState()->isTerminal()) {
            throw HttpException::conflict(
                sprintf('Cannot record normal tracking updates for a %s trip (%s).', $trip['status'], $trip['trip_code'])
            );
        }

        $routeId = (string) $trip['route']['id'];
        $stops = $this->routes->getStops($routeId);
        $stopInfo = null;
        $maxSeq = 0;

        foreach ($stops as $stop) {
            $seq = (int) $stop['sequence_order'];
            if ($seq > $maxSeq) {
                $maxSeq = $seq;
            }
            if ($stop['terminal_id'] === $terminalId) {
                $stopInfo = $stop;
            }
        }

        if ($stopInfo === null) {
            throw HttpException::unprocessable(
                'This terminal does not belong to the route of the specified trip.',
                ['fields' => ['terminal_id' => ['Terminal is not a checkpoint on this trip route.']]]
            );
        }

        $seq = (int) $stopInfo['sequence_order'];
        $isOrigin = $seq === 1;
        $isDestination = $seq === $maxSeq;
        $eventType = $payload['event_type'];

        // Locked checkpoint event rules:
        // #1 Origin starts with Departure (no Arrival)
        // #2..#10 Intermediate require Arrival before Departure
        // #11 Destination ends with Arrival -> Completed (no Departure)
        if ($isOrigin && $eventType === 'arrival') {
            throw HttpException::unprocessable(
                sprintf('Origin terminal %s starts with a Departure event; Arrival is not recorded at origin.', $stopInfo['terminal_name']),
                ['fields' => ['event_type' => ['Use "departure" at the origin checkpoint.']]]
            );
        }

        if ($isDestination && $eventType === 'departure') {
            throw HttpException::unprocessable(
                sprintf('Final destination terminal %s ends with Arrival; Departure is not allowed at destination.', $stopInfo['terminal_name']),
                ['fields' => ['event_type' => ['Use "arrival" at the final destination checkpoint.']]]
            );
        }

        // Duplicate check
        $existingSame = $this->trackingUpdates->findByTripTerminalAndType($trip['id'], $terminalId, $eventType);
        if ($existingSame !== null) {
            throw HttpException::conflict(
                sprintf(
                    'A %s update has already been recorded for trip %s at %s. Submit a correction request to modify it.',
                    $eventType,
                    $trip['trip_code'],
                    $stopInfo['terminal_name']
                ),
                ['existing_update_id' => $existingSame['id']]
            );
        }

        // Checkpoint order: a timekeeper can only log an arrival once the bus has been logged
        // leaving the previous checkpoint. Administrators may still backfill out of order.
        if ($actor->isTimekeeper() && !$isOrigin && $eventType === 'arrival') {
            $previousStop = null;
            foreach ($stops as $stop) {
                if ((int) $stop['sequence_order'] === $seq - 1) {
                    $previousStop = $stop;
                    break;
                }
            }
            if (
                $previousStop !== null
                && $this->trackingUpdates->findByTripTerminalAndType($trip['id'], (string) $previousStop['terminal_id'], 'departure') === null
            ) {
                throw HttpException::conflict(sprintf(
                    'Trip %s has not been logged leaving %s yet, so it cannot arrive at %s. Wait for the %s timekeeper to log the departure.',
                    $trip['trip_code'],
                    $previousStop['terminal_name'],
                    $stopInfo['terminal_name'],
                    $previousStop['terminal_name']
                ));
            }
        }

        // Resolve event_time (default NOW() for live submissions; required for delayed submissions)
        $tz = new DateTimeZone(date_default_timezone_get() ?: 'Asia/Manila');
        $now = new DateTimeImmutable('now', $tz);

        if ($payload['is_delayed_submission']) {
            if ($payload['event_time'] === null) {
                throw HttpException::unprocessable('Delayed submissions must specify the actual event_time.', [
                    'fields' => ['event_time' => ['The event_time field is required when is_delayed_submission is true.']],
                ]);
            }
            if ($payload['delay_reason'] === null || trim($payload['delay_reason']) === '') {
                throw HttpException::unprocessable('Delayed submissions must provide a delay_reason.', [
                    'fields' => ['delay_reason' => ['The delay_reason field is required when is_delayed_submission is true.']],
                ]);
            }
        }

        $eventTimeStr = $payload['event_time'] ?? $now->format(DATE_ATOM);
        $eventDt = new DateTimeImmutable($eventTimeStr, $tz);

        if ($eventDt->getTimestamp() > ($now->getTimestamp() + self::MAX_FUTURE_SKEW_SECONDS)) {
            throw HttpException::unprocessable('Event timestamp cannot be in the future.', [
                'fields' => ['event_time' => ['event_time cannot be more than 5 minutes in the future.']],
            ]);
        }

        // Origin departure: not more than EARLY_DEPARTURE_MINUTES before the scheduled time, so a bus
        // cannot leave in another trip's slot (departures from a terminal are 1 hour apart).
        // Leaving late is allowed; the delay shows from actual vs scheduled departure.
        // A trip back may leave as soon as the bus has come in on its trip out.
        if ($isOrigin && $eventType === 'departure' && TimeRules::enabled() && !$this->busAlreadyHere($trip)) {
            $scheduledDt = new DateTimeImmutable((string) $trip['scheduled_departure'], $tz);
            $earliest = $scheduledDt->modify(sprintf('-%d minutes', self::EARLY_DEPARTURE_MINUTES));
            if ($eventDt < $earliest) {
                throw HttpException::conflict(sprintf(
                    'Trip %s is scheduled to leave %s at %s. Its departure can be logged from %s (%d minutes before), not earlier.',
                    $trip['trip_code'],
                    $stopInfo['terminal_name'],
                    $scheduledDt->setTimezone($tz)->format('g:i A'),
                    $earliest->setTimezone($tz)->format('g:i A'),
                    self::EARLY_DEPARTURE_MINUTES
                ), ['earliest_departure' => $earliest->format(DATE_ATOM)]);
            }
        }

        // Intermediate departure requires prior arrival at the same terminal and event_time >= arrival.event_time
        if (!$isOrigin && $eventType === 'departure') {
            $arrivalRecord = $this->trackingUpdates->findByTripTerminalAndType($trip['id'], $terminalId, 'arrival');
            if ($arrivalRecord === null) {
                throw HttpException::conflict(
                    sprintf('Arrival must be recorded before Departure at intermediate terminal %s.', $stopInfo['terminal_name'])
                );
            }

            $arrivalDt = new DateTimeImmutable((string) $arrivalRecord['event_time'], $tz);
            if ($eventDt < $arrivalDt) {
                throw HttpException::unprocessable(
                    'Departure event_time cannot be earlier than the recorded Arrival event_time at this terminal.',
                    ['fields' => ['event_time' => ['Departure time must be equal to or later than arrival time.']]]
                );
            }
        }

        // Determine if this update advances the trip's frontier or backfills an earlier missed checkpoint
        $furthest = $this->trackingUpdates->findFurthestForTrip($trip['id']);
        $furthestSeq = $furthest !== null ? (int) $furthest['sequence_order'] : 0;
        $isBackfill = $furthest !== null && $seq < $furthestSeq;

        $previousStatus = (string) $trip['status'];
        $nextStatus = $previousStatus;

        if (!$isBackfill) {
            if ($isOrigin && $eventType === 'departure') {
                $nextStatus = $stateContext->recordOriginDeparture();
            } elseif ($eventType === 'arrival') {
                $nextStatus = $stateContext->recordCheckpointArrival($isDestination);
            } else {
                $nextStatus = $stateContext->recordIntermediateDeparture();
            }
        }

        $result = Database::transaction(function () use (
            $actor,
            $trip,
            $terminalId,
            $stopInfo,
            $eventType,
            $eventTimeStr,
            $payload,
            $isOrigin,
            $isDestination,
            $isBackfill,
            $previousStatus,
            $nextStatus,
            $ipAddress
        ): array {
            $createdUpdate = $this->trackingUpdates->create([
                'trip_id' => $trip['id'],
                'terminal_id' => $terminalId,
                'event_type' => $eventType,
                'event_time' => $eventTimeStr,
                'is_delayed_submission' => $payload['is_delayed_submission'],
                'delay_reason' => $payload['is_delayed_submission'] ? $payload['delay_reason'] : null,
                'recorded_by' => $actor->id,
            ]);

            $actualDeparture = ($isOrigin && $eventType === 'departure') ? $eventTimeStr : null;
            $actualArrival = ($isDestination && $eventType === 'arrival') ? $eventTimeStr : null;

            if (!$isBackfill) {
                $this->trips->updateTrackingProgress(
                    $trip['id'],
                    $nextStatus,
                    $terminalId,
                    $actualDeparture,
                    $actualArrival
                );

                // Auto-resolve any still-active delay reports once the bus completes its trip at destination
                if ($nextStatus === 'completed') {
                    $this->delayReports->resolveAllActiveForTrip($trip['id'], $actor->id);
                }
            } elseif ($actualDeparture !== null) {
                // Backfilled origin departure still populates trips.actual_departure
                $this->trips->setActualDeparture($trip['id'], $actualDeparture);
            }

            // Broadcast event via Observer Pattern (PublicTrackingObserver + AdminDashboardObserver)
            $summary = sprintf(
                'Recorded %s%s for trip %s at %s (%s -> %s).',
                $payload['is_delayed_submission'] ? 'delayed ' : '',
                $eventType,
                $trip['trip_code'],
                $stopInfo['terminal_name'],
                $previousStatus,
                $nextStatus
            );

            $this->trackingSubject->notify(new TrackingEvent(
                eventType: TrackingEvent::TYPE_TRACKING_RECORDED,
                tripId: $trip['id'],
                tripCode: $trip['trip_code'],
                summary: $summary,
                actorUserId: $actor->id,
                ipAddress: $ipAddress,
                entityType: 'tracking_update',
                entityId: $createdUpdate['id'],
                oldValues: ['trip_status' => $previousStatus],
                newValues: [
                    'trip_status' => $nextStatus,
                    'terminal_id' => $terminalId,
                    'terminal_name' => $stopInfo['terminal_name'],
                    'event_type' => $eventType,
                    'event_time' => $eventTimeStr,
                    'is_delayed_submission' => $payload['is_delayed_submission'],
                    'is_backfill' => $isBackfill,
                ]
            ));

            return [
                'tracking_update' => $createdUpdate,
                'trip_status' => $nextStatus,
                'previous_status' => $previousStatus,
                'is_backfill' => $isBackfill,
                'timeline' => $this->getTripTimeline($trip['id']),
            ];
        });

        // Trip out finished: set the same bus and driver up for the trip back.
        if (!$isBackfill && $nextStatus === 'completed' && $this->shifts !== null) {
            $this->shifts->afterTripCompleted($actor, (string) $trip['id']);
        }

        return $result;
    }

    /** True when this is the bus's trip back and its trip out has already arrived (the bus is here). */
    private function busAlreadyHere(array $trip): bool
    {
        foreach ($this->trips->listByDispatchId((string) $trip['daily_dispatch_id']) as $leg) {
            if ($leg['id'] !== $trip['id']
                && $leg['status'] === 'completed'
                && strtotime((string) $leg['scheduled_departure']) < strtotime((string) $trip['scheduled_departure'])) {
                return true;
            }
        }
        return false;
    }

    /**
     * Undoes (removes) a checkpoint event that was logged by mistake.
     *
     * Only the trip's latest event can be undone, so the checkpoint chain stays consistent
     * (undo the departure first, then the arrival). Timekeepers may undo events at their own
     * terminal within UNDO_WINDOW_MINUTES of logging them; administrators may undo any latest event.
     * Events with correction history keep their audit trail and must be fixed through a correction.
     * The trip steps back to the previous checkpoint and ETAs are rebuilt via the observers.
     *
     * @return array<string, mixed>
     */
    public function undoUpdate(AuthContext $actor, string $updateId, string $reason, ?string $ipAddress): array
    {
        $update = $this->trackingUpdates->findById($updateId);
        if ($update === null) {
            throw HttpException::notFound('Tracking update not found.');
        }

        $trip = $this->trips->findById((string) $update['trip_id']);
        if ($trip === null) {
            throw HttpException::notFound('Trip not found.');
        }

        if ((string) $trip['status'] === 'cancelled') {
            throw HttpException::conflict('This trip was cancelled; its checkpoint events can no longer be changed.');
        }

        if ($actor->isTimekeeper()) {
            if ($actor->getAssignedTerminalId() !== (string) $update['terminal_id']) {
                throw HttpException::forbidden('You can only undo events logged at your own terminal.');
            }

            $tz = new DateTimeZone(date_default_timezone_get() ?: 'Asia/Manila');
            $recordedAt = new DateTimeImmutable((string) $update['recorded_at'], $tz);
            $ageMinutes = ((new DateTimeImmutable('now', $tz))->getTimestamp() - $recordedAt->getTimestamp()) / 60;
            if ($ageMinutes > self::UNDO_WINDOW_MINUTES) {
                throw HttpException::conflict(sprintf(
                    'Events can only be undone within %d minutes of logging. Ask an administrator, or send a correction request instead.',
                    self::UNDO_WINDOW_MINUTES
                ));
            }
        }

        $furthest = $this->trackingUpdates->findFurthestForTrip((string) $trip['id']);
        if ($furthest === null || $furthest['id'] !== $update['id']) {
            throw HttpException::conflict(sprintf(
                'Only the latest event of trip %s can be undone. The bus has already been logged further along the route%s.',
                $trip['trip_code'],
                $furthest !== null ? sprintf(' (%s %s)', $furthest['event_type'], $furthest['terminal_name']) : ''
            ));
        }

        if ($this->trackingUpdates->countHistory($updateId) > 0) {
            throw HttpException::conflict(
                'This event has correction history, so it cannot be undone. Use a correction to change its time instead.'
            );
        }

        $stops = $this->routes->getStops((string) $trip['route']['id']);
        $maxSeq = 0;
        foreach ($stops as $stop) {
            $maxSeq = max($maxSeq, (int) $stop['sequence_order']);
        }

        $previousStatus = (string) $trip['status'];

        return Database::transaction(function () use ($actor, $update, $trip, $reason, $maxSeq, $previousStatus, $ipAddress): array {
            if (!$this->trackingUpdates->delete((string) $update['id'])) {
                throw HttpException::notFound('Tracking update not found.');
            }

            // Re-derive progress from what remains.
            $remaining = $this->trackingUpdates->listByTripId((string) $trip['id']);
            $latest = null;
            $originDeparture = null;
            foreach ($remaining as $u) {
                $seq = (int) $u['sequence_order'];
                if ($seq === 1 && $u['event_type'] === 'departure') {
                    $originDeparture = (string) $u['event_time'];
                }
                if (
                    $latest === null
                    || $seq > (int) $latest['sequence_order']
                    || ($seq === (int) $latest['sequence_order'] && $u['event_type'] === 'departure')
                ) {
                    $latest = $u;
                }
            }

            $hasActiveDelay = $this->delayReports->countActiveForTrip((string) $trip['id']) > 0;
            if ($latest === null) {
                $nextStatus = 'scheduled';
            } elseif ((int) $latest['sequence_order'] === 1) {
                $nextStatus = 'departed';
            } elseif ($latest['event_type'] === 'arrival') {
                $nextStatus = (int) $latest['sequence_order'] === $maxSeq ? 'completed' : 'arrived';
            } else {
                $nextStatus = 'in_transit';
            }
            if ($hasActiveDelay && $nextStatus !== 'completed') {
                $nextStatus = 'delayed';
            }

            $this->trips->resetTrackingProgress(
                (string) $trip['id'],
                $nextStatus,
                $latest !== null ? (string) $latest['terminal_id'] : null,
                $originDeparture,
                null
            );

            $this->trackingSubject->notify(new TrackingEvent(
                eventType: TrackingEvent::TYPE_TRACKING_UNDONE,
                tripId: (string) $trip['id'],
                tripCode: (string) $trip['trip_code'],
                summary: sprintf(
                    'Undid %s at %s for trip %s (%s -> %s). Reason: %s',
                    $update['event_type'],
                    $update['terminal_name'],
                    $trip['trip_code'],
                    $previousStatus,
                    $nextStatus,
                    $reason
                ),
                actorUserId: $actor->id,
                ipAddress: $ipAddress,
                entityType: 'tracking_update',
                entityId: (string) $update['id'],
                oldValues: [
                    'trip_status' => $previousStatus,
                    'event_type' => $update['event_type'],
                    'event_time' => $update['event_time'],
                    'terminal_name' => $update['terminal_name'],
                    'recorded_by' => $update['recorded_by']['full_name'] ?? null,
                ],
                newValues: ['trip_status' => $nextStatus, 'reason' => $reason]
            ));

            return [
                'undone_update_id' => (string) $update['id'],
                'trip_status' => $nextStatus,
                'previous_status' => $previousStatus,
                'timeline' => $this->getTripTimeline((string) $trip['id']),
            ];
        });
    }

    /**
     * Admin view of delayed tracking submissions.
     *
     * @param array{terminal_id?: ?string, operating_date?: ?string} $filters
     * @return array{items: list<array<string, mixed>>, total: int}
     */
    public function listDelayedSubmissions(array $filters, int $limit, int $offset): array
    {
        return $this->trackingUpdates->listDelayedSubmissions($filters, $limit, $offset);
    }

    /**
     * Enforces strict 1-to-1 terminal authorization for Timekeepers while allowing Admin terminal selection.
     */
    private function resolveAuthorizedTerminalId(AuthContext $actor, ?string $requestedTerminalId): string
    {
        if ($actor->isTimekeeper()) {
            $assignedId = $actor->getAssignedTerminalId();
            if ($assignedId === null) {
                throw HttpException::forbidden(
                    'Your timekeeper account is not currently assigned to any terminal. Contact an administrator.'
                );
            }

            if ($requestedTerminalId !== null && $requestedTerminalId !== $assignedId) {
                throw HttpException::forbidden(
                    'Timekeepers may only view or record tracking updates for their own assigned terminal.'
                );
            }

            return $assignedId;
        }

        if ($requestedTerminalId === null) {
            throw HttpException::unprocessable('A terminal_id is required when performing this action as an administrator.', [
                'fields' => ['terminal_id' => ['Provide a valid terminal_id UUID.']],
            ]);
        }

        return $requestedTerminalId;
    }
}
