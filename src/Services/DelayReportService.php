<?php

declare(strict_types=1);

namespace App\Services;

use App\Auth\AuthContext;
use App\Config\Database;
use App\Core\HttpException;
use App\Patterns\Observer\TrackingEvent;
use App\Patterns\Observer\TrackingSubject;
use App\Patterns\State\TripStateContext;
use App\Patterns\State\TripStateFactory;
use App\Repositories\DelayReportRepository;
use App\Repositories\RouteRepository;
use App\Repositories\TrackingUpdateRepository;
use App\Repositories\TripRepository;

/**
 * Business logic for reporting and resolving operational trip delays
 * using State transitions and Observer live ETA recalculation.
 */
final class DelayReportService
{
    public const VALID_STATUSES = ['active', 'resolved'];

    public function __construct(
        private readonly DelayReportRepository $delayReports,
        private readonly TripRepository $trips,
        private readonly RouteRepository $routes,
        private readonly TrackingUpdateRepository $trackingUpdates,
        private readonly TrackingSubject $trackingSubject
    ) {
    }

    /**
     * @param array{trip_id?: ?string, terminal_id?: ?string, status?: ?string} $filters
     * @return array{items: list<array<string, mixed>>, total: int}
     */
    public function list(AuthContext $actor, array $filters, int $limit, int $offset): array
    {
        if ($actor->isTimekeeper()) {
            $assignedId = $actor->getAssignedTerminalId();
            if ($assignedId === null) {
                return ['items' => [], 'total' => 0];
            }
            $filters['terminal_id'] = $assignedId;
        }

        return $this->delayReports->list($filters, $limit, $offset);
    }

    /**
     * Reports an active delay on a trip, transitions trip state to 'delayed',
     * and notifies Observers to recalculate upcoming ETAs and broadcast via Realtime.
     *
     * @return array<string, mixed>
     */
    public function reportDelay(
        AuthContext $actor,
        string $tripId,
        ?string $requestedTerminalId,
        ?int $estimatedDelayMinutes,
        string $reason,
        ?string $ipAddress
    ): array {
        $trip = $this->trips->findById($tripId);
        if ($trip === null) {
            throw HttpException::notFound('Trip not found.');
        }

        $terminalId = $requestedTerminalId;
        if ($actor->isTimekeeper()) {
            $assignedId = $actor->getAssignedTerminalId();
            if ($assignedId === null) {
                throw HttpException::forbidden('Timekeeper account has no active terminal assignment.');
            }
            if ($requestedTerminalId !== null && $requestedTerminalId !== $assignedId) {
                throw HttpException::forbidden('Timekeepers can only report delays for their own assigned terminal.');
            }
            $terminalId = $assignedId;
        }

        if ($terminalId !== null) {
            $stops = $this->routes->getStops((string) $trip['route']['id']);
            $onRoute = false;
            foreach ($stops as $stop) {
                if ($stop['terminal_id'] === $terminalId) {
                    $onRoute = true;
                    break;
                }
            }
            if (!$onRoute) {
                throw HttpException::unprocessable('Specified terminal does not belong to this trip route.', [
                    'fields' => ['terminal_id' => ['Terminal must belong to the trip route.']],
                ]);
            }
        }

        $stateContext = new TripStateContext(
            $trip['id'],
            $trip['trip_code'],
            TripStateFactory::fromStatus((string) $trip['status'])
        );

        $previousStatus = $stateContext->getStateName();
        $nextStatus = $stateContext->reportDelay();

        return Database::transaction(function () use (
            $actor,
            $trip,
            $terminalId,
            $estimatedDelayMinutes,
            $reason,
            $previousStatus,
            $nextStatus,
            $ipAddress
        ): array {
            $report = $this->delayReports->create([
                'trip_id' => $trip['id'],
                'terminal_id' => $terminalId,
                'reported_by' => $actor->id,
                'estimated_delay_minutes' => $estimatedDelayMinutes,
                'reason' => $reason,
            ]);

            $this->trips->updateStatusOnly($trip['id'], $nextStatus);

            $this->trackingSubject->notify(new TrackingEvent(
                eventType: TrackingEvent::TYPE_DELAY_REPORTED,
                tripId: $trip['id'],
                tripCode: $trip['trip_code'],
                summary: sprintf(
                    'Reported delay%s for trip %s: %s',
                    $estimatedDelayMinutes !== null ? " (~{$estimatedDelayMinutes} min)" : '',
                    $trip['trip_code'],
                    $reason
                ),
                actorUserId: $actor->id,
                ipAddress: $ipAddress,
                entityType: 'delay_report',
                entityId: (string) $report['id'],
                oldValues: ['trip_status' => $previousStatus],
                newValues: [
                    'trip_status' => $nextStatus,
                    'estimated_delay_minutes' => $estimatedDelayMinutes,
                    'reason' => $reason,
                    'terminal_id' => $terminalId,
                ]
            ));

            return [
                'delay_report' => $report,
                'trip_status' => $nextStatus,
            ];
        });
    }

    /**
     * Resolves an active delay report and, if no other active delays remain,
     * restores the trip's operational state via the State Pattern.
     *
     * @return array<string, mixed>
     */
    public function resolveDelay(AuthContext $actor, string $delayId, ?string $ipAddress): array
    {
        $report = $this->delayReports->findById($delayId);
        if ($report === null) {
            throw HttpException::notFound('Delay report not found.');
        }

        if ($report['status'] !== 'active') {
            throw HttpException::conflict('This delay report is already resolved.');
        }

        if ($actor->isTimekeeper()) {
            $assignedId = $actor->getAssignedTerminalId();
            $reportTerminalId = $report['terminal']['id'] ?? null;
            if ($assignedId === null || $reportTerminalId !== $assignedId) {
                throw HttpException::forbidden('Timekeepers can only resolve delay reports associated with their assigned terminal.');
            }
        }

        $tripId = (string) $report['trip']['id'];
        $trip = $this->trips->findById($tripId);
        if ($trip === null) {
            throw HttpException::notFound('Associated trip not found.');
        }

        return Database::transaction(function () use ($actor, $delayId, $trip, $ipAddress): array {
            $resolvedReport = $this->delayReports->resolve($delayId, $actor->id);
            if ($resolvedReport === null) {
                throw HttpException::conflict('Delay report was already resolved.');
            }

            $previousStatus = (string) $trip['status'];
            $nextStatus = $previousStatus;

            $remainingActive = $this->delayReports->countActiveForTrip($trip['id']);
            if ($remainingActive === 0 && $previousStatus === 'delayed') {
                $resumeStatus = $this->deriveOperationalStatusFromUpdates($trip['id']);
                $stateContext = new TripStateContext(
                    $trip['id'],
                    $trip['trip_code'],
                    TripStateFactory::fromStatus($previousStatus)
                );
                $nextStatus = $stateContext->resolveDelay($resumeStatus);
                $this->trips->updateStatusOnly($trip['id'], $nextStatus);
            }

            $this->trackingSubject->notify(new TrackingEvent(
                eventType: TrackingEvent::TYPE_DELAY_RESOLVED,
                tripId: $trip['id'],
                tripCode: $trip['trip_code'],
                summary: sprintf(
                    'Resolved delay report for trip %s (%s -> %s).',
                    $trip['trip_code'],
                    $previousStatus,
                    $nextStatus
                ),
                actorUserId: $actor->id,
                ipAddress: $ipAddress,
                entityType: 'delay_report',
                entityId: $delayId,
                oldValues: ['trip_status' => $previousStatus, 'delay_status' => 'active'],
                newValues: ['trip_status' => $nextStatus, 'delay_status' => 'resolved']
            ));

            return [
                'delay_report' => $resolvedReport,
                'trip_status' => $nextStatus,
                'remaining_active_delays' => $remainingActive,
            ];
        });
    }

    /**
     * Derives what operational state a delayed trip should resume into based on its furthest checkpoint update.
     */
    private function deriveOperationalStatusFromUpdates(string $tripId): string
    {
        $furthest = $this->trackingUpdates->findFurthestForTrip($tripId);
        if ($furthest === null) {
            return 'scheduled';
        }

        $seq = (int) $furthest['sequence_order'];
        $eventType = (string) $furthest['event_type'];

        if ($seq === 1 && $eventType === 'departure') {
            return 'departed';
        }

        if ($eventType === 'departure') {
            return 'in_transit';
        }

        return 'arrived';
    }
}
