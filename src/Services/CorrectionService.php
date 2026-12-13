<?php

declare(strict_types=1);

namespace App\Services;

use App\Auth\AuthContext;
use App\Config\Database;
use App\Core\HttpException;
use App\Patterns\Observer\TrackingEvent;
use App\Patterns\Observer\TrackingSubject;
use App\Repositories\ActivityLogRepository;
use App\Repositories\CorrectionRequestRepository;
use App\Repositories\RouteRepository;
use App\Repositories\TrackingUpdateRepository;
use App\Repositories\TripRepository;
use DateTimeImmutable;
use DateTimeZone;

/**
 * Business logic for Tracking Correction Requests and Append-Only Revision Audits.
 */
final class CorrectionService
{
    public const VALID_STATUSES = ['pending', 'approved', 'rejected'];

    public function __construct(
        private readonly CorrectionRequestRepository $corrections,
        private readonly TrackingUpdateRepository $trackingUpdates,
        private readonly TripRepository $trips,
        private readonly RouteRepository $routes,
        private readonly TrackingSubject $trackingSubject,
        private readonly ActivityLogRepository $activityLogs
    ) {
    }

    /**
     * Submits a correction request for an existing tracking update.
     * Timekeepers may only request corrections for updates at their assigned terminal.
     *
     * @return array<string, mixed>
     */
    public function submitRequest(
        AuthContext $actor,
        string $trackingUpdateId,
        string $requestedEventTime,
        string $reason,
        ?string $ipAddress
    ): array {
        $update = $this->trackingUpdates->findById($trackingUpdateId);
        if ($update === null) {
            throw HttpException::notFound('Tracking update not found.');
        }

        if ($actor->isTimekeeper()) {
            $assignedTerminalId = $actor->getAssignedTerminalId();
            if ($assignedTerminalId === null || $update['terminal_id'] !== $assignedTerminalId) {
                throw HttpException::forbidden(
                    'Timekeepers can only submit correction requests for tracking updates at their assigned terminal.'
                );
            }
        }

        if ($this->corrections->hasPendingForTrackingUpdate($trackingUpdateId)) {
            throw HttpException::conflict(
                'A pending correction request already exists for this tracking update. Wait for admin review.'
            );
        }

        $this->assertChronologyWithPairedEvent($update, $requestedEventTime);

        return Database::transaction(function () use ($actor, $update, $trackingUpdateId, $requestedEventTime, $reason, $ipAddress): array {
            $request = $this->corrections->createRequest([
                'tracking_update_id' => $trackingUpdateId,
                'requested_event_time' => $requestedEventTime,
                'reason' => $reason,
                'requested_by' => $actor->id,
            ]);

            $this->activityLogs->record(
                $actor->id,
                'tracking.correction_requested',
                'tracking_correction_request',
                $request['id'],
                sprintf(
                    'Requested timestamp correction for %s at %s on trip %s.',
                    $update['event_type'],
                    $update['terminal_name'],
                    $update['trip_code']
                ),
                ['event_time' => $update['event_time']],
                ['requested_event_time' => $requestedEventTime, 'reason' => $reason],
                $ipAddress
            );

            return $request;
        });
    }

    /**
     * Lists correction requests (Admin sees all; Timekeeper sees only their assigned terminal's requests).
     *
     * @param array{status?: ?string, trip_id?: ?string, terminal_id?: ?string} $filters
     * @return array{items: list<array<string, mixed>>, total: int}
     */
    public function listRequests(AuthContext $actor, array $filters, int $limit, int $offset): array
    {
        if ($actor->isTimekeeper()) {
            $assignedId = $actor->getAssignedTerminalId();
            if ($assignedId === null) {
                return ['items' => [], 'total' => 0];
            }
            $filters['terminal_id'] = $assignedId;
        }

        return $this->corrections->listRequests($filters, $limit, $offset);
    }

    /**
     * Admin approves a pending correction request, appends an immutable revision,
     * updates the tracking_updates row, and notifies Observers.
     *
     * @return array<string, mixed>
     */
    public function approveRequest(
        AuthContext $actor,
        string $requestId,
        ?string $reviewNotes,
        ?string $overrideEventTime,
        ?bool $overrideIsDelayed,
        ?string $overrideDelayReason,
        ?string $ipAddress
    ): array {
        $req = $this->corrections->findRequestById($requestId);
        if ($req === null) {
            throw HttpException::notFound('Correction request not found.');
        }

        if ($req['status'] !== 'pending') {
            throw HttpException::conflict(
                sprintf('Correction request has already been %s.', $req['status'])
            );
        }

        $update = $this->trackingUpdates->findById((string) $req['tracking_update_id']);
        if ($update === null) {
            throw HttpException::notFound('Referenced tracking update not found.');
        }

        $correctedTime = $overrideEventTime ?? (string) $req['requested_event_time'];
        $correctedIsDelayed = $overrideIsDelayed ?? (bool) $update['is_delayed_submission'];
        $correctedDelayReason = $correctedIsDelayed
            ? ($overrideDelayReason ?? $update['delay_reason'] ?? $req['reason'])
            : null;

        $this->assertChronologyWithPairedEvent($update, $correctedTime);

        return Database::transaction(function () use (
            $actor,
            $req,
            $update,
            $reviewNotes,
            $correctedTime,
            $correctedIsDelayed,
            $correctedDelayReason,
            $ipAddress
        ): array {
            $revision = $this->corrections->appendRevision([
                'tracking_update_id' => $update['id'],
                'correction_request_id' => $req['id'],
                'original_event_type' => $update['event_type'],
                'original_event_time' => $update['event_time'],
                'original_is_delayed_submission' => (bool) $update['is_delayed_submission'],
                'original_delay_reason' => $update['delay_reason'],
                'corrected_event_type' => $update['event_type'],
                'corrected_event_time' => $correctedTime,
                'corrected_is_delayed_submission' => $correctedIsDelayed,
                'corrected_delay_reason' => $correctedDelayReason,
                'correction_reason' => $reviewNotes !== null && trim($reviewNotes) !== ''
                    ? trim($reviewNotes)
                    : (string) $req['reason'],
                'corrected_by' => $actor->id,
            ]);

            $updatedTracking = $this->trackingUpdates->applyCorrection($update['id'], [
                'event_time' => $correctedTime,
                'is_delayed_submission' => $correctedIsDelayed,
                'delay_reason' => $correctedDelayReason,
            ]);

            $this->syncTripEndpointTimestampsIfNeeded($update, $correctedTime);

            $reviewedReq = $this->corrections->markReviewed($req['id'], 'approved', $actor->id, $reviewNotes);

            $this->trackingSubject->notify(new TrackingEvent(
                eventType: TrackingEvent::TYPE_TRACKING_CORRECTED,
                tripId: (string) $update['trip_id'],
                tripCode: (string) $update['trip_code'],
                summary: sprintf(
                    'Approved correction (rev #%d) for %s at %s on trip %s.',
                    $revision['revision_number'],
                    $update['event_type'],
                    $update['terminal_name'],
                    $update['trip_code']
                ),
                actorUserId: $actor->id,
                ipAddress: $ipAddress,
                entityType: 'tracking_update',
                entityId: (string) $update['id'],
                oldValues: ['event_time' => $update['event_time']],
                newValues: [
                    'event_time' => $correctedTime,
                    'revision_number' => $revision['revision_number'],
                    'correction_request_id' => $req['id'],
                ]
            ));

            return [
                'correction_request' => $reviewedReq,
                'tracking_update' => $updatedTracking,
                'revision' => $revision,
            ];
        });
    }

    /**
     * Admin rejects a pending correction request with mandatory review notes.
     *
     * @return array<string, mixed>
     */
    public function rejectRequest(AuthContext $actor, string $requestId, string $reviewNotes, ?string $ipAddress): array
    {
        $req = $this->corrections->findRequestById($requestId);
        if ($req === null) {
            throw HttpException::notFound('Correction request not found.');
        }

        if ($req['status'] !== 'pending') {
            throw HttpException::conflict(
                sprintf('Correction request has already been %s.', $req['status'])
            );
        }

        return Database::transaction(function () use ($actor, $req, $reviewNotes, $ipAddress): array {
            $reviewed = $this->corrections->markReviewed($req['id'], 'rejected', $actor->id, $reviewNotes);

            $this->activityLogs->record(
                $actor->id,
                'tracking.correction_rejected',
                'tracking_correction_request',
                $req['id'],
                sprintf(
                    'Rejected correction request for %s at %s on trip %s.',
                    $req['event_type'],
                    $req['terminal']['name'],
                    $req['trip']['trip_code']
                ),
                ['status' => 'pending'],
                ['status' => 'rejected', 'review_notes' => $reviewNotes],
                $ipAddress
            );

            return $reviewed ?? [];
        });
    }

    /**
     * Admin direct audited correction on a tracking update (still appends an immutable revision).
     *
     * @return array<string, mixed>
     */
    public function directAdminCorrection(
        AuthContext $actor,
        string $trackingUpdateId,
        string $correctedEventTime,
        string $correctionReason,
        ?bool $isDelayedSubmission,
        ?string $delayReason,
        ?string $ipAddress
    ): array {
        $update = $this->trackingUpdates->findById($trackingUpdateId);
        if ($update === null) {
            throw HttpException::notFound('Tracking update not found.');
        }

        $this->assertChronologyWithPairedEvent($update, $correctedEventTime);

        $resolvedDelayed = $isDelayedSubmission ?? (bool) $update['is_delayed_submission'];
        $resolvedDelayReason = $resolvedDelayed
            ? ($delayReason ?? $update['delay_reason'] ?? $correctionReason)
            : null;

        return Database::transaction(function () use (
            $actor,
            $update,
            $correctedEventTime,
            $correctionReason,
            $resolvedDelayed,
            $resolvedDelayReason,
            $ipAddress
        ): array {
            $revision = $this->corrections->appendRevision([
                'tracking_update_id' => $update['id'],
                'correction_request_id' => null,
                'original_event_type' => $update['event_type'],
                'original_event_time' => $update['event_time'],
                'original_is_delayed_submission' => (bool) $update['is_delayed_submission'],
                'original_delay_reason' => $update['delay_reason'],
                'corrected_event_type' => $update['event_type'],
                'corrected_event_time' => $correctedEventTime,
                'corrected_is_delayed_submission' => $resolvedDelayed,
                'corrected_delay_reason' => $resolvedDelayReason,
                'correction_reason' => $correctionReason,
                'corrected_by' => $actor->id,
            ]);

            $updatedTracking = $this->trackingUpdates->applyCorrection($update['id'], [
                'event_time' => $correctedEventTime,
                'is_delayed_submission' => $resolvedDelayed,
                'delay_reason' => $resolvedDelayReason,
            ]);

            $this->syncTripEndpointTimestampsIfNeeded($update, $correctedEventTime);

            $this->trackingSubject->notify(new TrackingEvent(
                eventType: TrackingEvent::TYPE_TRACKING_CORRECTED,
                tripId: (string) $update['trip_id'],
                tripCode: (string) $update['trip_code'],
                summary: sprintf(
                    'Admin applied direct correction (rev #%d) for %s at %s on trip %s.',
                    $revision['revision_number'],
                    $update['event_type'],
                    $update['terminal_name'],
                    $update['trip_code']
                ),
                actorUserId: $actor->id,
                ipAddress: $ipAddress,
                entityType: 'tracking_update',
                entityId: (string) $update['id'],
                oldValues: ['event_time' => $update['event_time']],
                newValues: [
                    'event_time' => $correctedEventTime,
                    'revision_number' => $revision['revision_number'],
                    'correction_reason' => $correctionReason,
                ]
            ));

            return [
                'tracking_update' => $updatedTracking,
                'revision' => $revision,
            ];
        });
    }

    /**
     * Lists append-only revision history for a tracking update.
     *
     * @return list<array<string, mixed>>
     */
    public function listRevisions(AuthContext $actor, string $trackingUpdateId): array
    {
        $update = $this->trackingUpdates->findById($trackingUpdateId);
        if ($update === null) {
            throw HttpException::notFound('Tracking update not found.');
        }

        if ($actor->isTimekeeper() && $actor->getAssignedTerminalId() !== $update['terminal_id']) {
            throw HttpException::forbidden('Timekeepers can only view revision history for their assigned terminal.');
        }

        return $this->corrections->listRevisionsByTrackingUpdateId($trackingUpdateId);
    }

    /**
     * Ensures Arrival <= Departure when both exist at the same checkpoint.
     *
     * @param array<string, mixed> $update
     */
    private function assertChronologyWithPairedEvent(array $update, string $candidateTime): void
    {
        $tz = new DateTimeZone(date_default_timezone_get() ?: 'Asia/Manila');
        $candidateDt = new DateTimeImmutable($candidateTime, $tz);

        if ($update['event_type'] === 'arrival') {
            $dep = $this->trackingUpdates->findByTripTerminalAndType(
                (string) $update['trip_id'],
                (string) $update['terminal_id'],
                'departure'
            );
            if ($dep !== null && $candidateDt > new DateTimeImmutable((string) $dep['event_time'], $tz)) {
                throw HttpException::unprocessable(
                    'Corrected arrival time cannot be later than the recorded departure time at this terminal.',
                    ['fields' => ['event_time' => ['Must be earlier than or equal to departure event_time.']]]
                );
            }
        } else {
            $arr = $this->trackingUpdates->findByTripTerminalAndType(
                (string) $update['trip_id'],
                (string) $update['terminal_id'],
                'arrival'
            );
            if ($arr !== null && $candidateDt < new DateTimeImmutable((string) $arr['event_time'], $tz)) {
                throw HttpException::unprocessable(
                    'Corrected departure time cannot be earlier than the recorded arrival time at this terminal.',
                    ['fields' => ['event_time' => ['Must be later than or equal to arrival event_time.']]]
                );
            }
        }
    }

    /**
     * Keeps trips.actual_departure / trips.actual_arrival aligned if an endpoint timestamp is corrected.
     *
     * @param array<string, mixed> $update
     */
    private function syncTripEndpointTimestampsIfNeeded(array $update, string $correctedTime): void
    {
        $trip = $this->trips->findById((string) $update['trip_id']);
        if ($trip === null) {
            return;
        }

        $stops = $this->routes->getStops((string) $trip['route']['id']);
        $maxSeq = count($stops);
        $seq = (int) $update['sequence_order'];

        if ($seq === 1 && $update['event_type'] === 'departure') {
            $this->trips->setActualDeparture($trip['id'], $correctedTime);
        } elseif ($seq === $maxSeq && $update['event_type'] === 'arrival') {
            $this->trips->setActualArrival($trip['id'], $correctedTime);
        }
    }
}
