<?php

declare(strict_types=1);

namespace App\Services;

use App\Auth\AuthContext;
use App\Config\Database;
use App\Core\HttpException;
use App\Repositories\ActivityLogRepository;
use App\Repositories\BusRepository;
use App\Repositories\DailyDispatchRepository;
use App\Repositories\DriverRepository;
use App\Repositories\TripRepository;

/**
 * Business logic for Daily Bus Dispatches (bus operating-day containers).
 */
final class DailyDispatchService
{
    public const VALID_STATUSES = ['active', 'completed', 'cancelled'];

    public function __construct(
        private readonly DailyDispatchRepository $dispatches,
        private readonly TripRepository $trips,
        private readonly BusRepository $buses,
        private readonly DriverRepository $drivers,
        private readonly ActivityLogRepository $activityLogs
    ) {
    }

    /**
     * @param array{
     *     operating_date?: ?string,
     *     date_from?: ?string,
     *     date_to?: ?string,
     *     bus_id?: ?string,
     *     status?: ?string,
     *     search?: ?string
     * } $filters
     * @return array{items: list<array<string, mixed>>, total: int}
     */
    public function list(array $filters, int $limit, int $offset): array
    {
        return $this->dispatches->list($filters, $limit, $offset);
    }

    /**
     * Returns a daily dispatch along with all scheduled/executed child trips for that operating day.
     *
     * @return array<string, mixed>
     */
    public function getById(string $id): array
    {
        $dispatch = $this->dispatches->findById($id);
        if ($dispatch === null) {
            throw HttpException::notFound('Daily dispatch not found.');
        }

        $dispatch['trips'] = $this->trips->listByDispatchId($id);

        return $dispatch;
    }

    /**
     * Creates a new daily operating dispatch for an active bus on a specific operating_date.
     *
     * @param array{
     *     bus_id: string,
     *     operating_date: string,
     *     default_driver_id: ?string,
     *     remarks: ?string
     * } $payload
     * @return array<string, mixed>
     */
    public function create(AuthContext $actor, array $payload, ?string $ipAddress): array
    {
        $bus = $this->buses->findById($payload['bus_id']);
        if ($bus === null) {
            throw HttpException::notFound('Bus not found.');
        }

        if (!$bus['is_active'] || $bus['status'] !== 'active') {
            throw HttpException::conflict(
                sprintf('Bus %s is currently %s and cannot be dispatched.', $bus['bus_number'], $bus['status'])
            );
        }

        if ($payload['default_driver_id'] !== null) {
            $driver = $this->drivers->findById($payload['default_driver_id']);
            if ($driver === null) {
                throw HttpException::notFound('Default driver not found.');
            }
            if (!$driver['is_active']) {
                throw HttpException::conflict(
                    sprintf('Driver %s is inactive and cannot be assigned as default driver.', $driver['full_name'])
                );
            }
        }

        $existing = $this->dispatches->findNonCancelledByBusAndDate($payload['bus_id'], $payload['operating_date']);
        if ($existing !== null) {
            throw HttpException::conflict(
                sprintf(
                    'Bus %s already has a %s daily dispatch on %s.',
                    $bus['bus_number'],
                    $existing['status'],
                    $payload['operating_date']
                ),
                ['existing_dispatch_id' => $existing['id']]
            );
        }

        return Database::transaction(function () use ($actor, $payload, $bus, $ipAddress): array {
            $created = $this->dispatches->create([
                'bus_id' => $payload['bus_id'],
                'operating_date' => $payload['operating_date'],
                'default_driver_id' => $payload['default_driver_id'],
                'status' => 'active',
                'remarks' => $payload['remarks'],
                'created_by' => $actor->id,
            ]);

            $this->activityLogs->record(
                $actor->id,
                'dispatch.created',
                'daily_dispatch',
                $created['id'],
                sprintf('Created daily dispatch for bus %s on %s.', $bus['bus_number'], $payload['operating_date']),
                null,
                [
                    'bus_id' => $payload['bus_id'],
                    'bus_number' => $bus['bus_number'],
                    'operating_date' => $payload['operating_date'],
                    'default_driver_id' => $payload['default_driver_id'],
                ],
                $ipAddress
            );

            $created['trips'] = [];
            return $created;
        });
    }

    /**
     * Updates editable fields (default_driver_id, remarks) on an active daily dispatch.
     *
     * @param array{
     *     default_driver_id: ?string,
     *     remarks: ?string
     * } $payload
     * @return array<string, mixed>
     */
    public function update(AuthContext $actor, string $id, array $payload, ?string $ipAddress): array
    {
        $existing = $this->dispatches->findById($id);
        if ($existing === null) {
            throw HttpException::notFound('Daily dispatch not found.');
        }

        if ($existing['status'] !== 'active') {
            throw HttpException::conflict(
                sprintf('Cannot modify a %s daily dispatch.', $existing['status'])
            );
        }

        if ($payload['default_driver_id'] !== null) {
            $driver = $this->drivers->findById($payload['default_driver_id']);
            if ($driver === null) {
                throw HttpException::notFound('Default driver not found.');
            }
            if (!$driver['is_active']) {
                throw HttpException::conflict(
                    sprintf('Driver %s is inactive and cannot be assigned as default driver.', $driver['full_name'])
                );
            }
        }

        return Database::transaction(function () use ($actor, $id, $existing, $payload, $ipAddress): array {
            $updated = $this->dispatches->update($id, $payload);
            if ($updated === null) {
                throw HttpException::notFound('Daily dispatch not found.');
            }

            $this->activityLogs->record(
                $actor->id,
                'dispatch.updated',
                'daily_dispatch',
                $id,
                sprintf('Updated daily dispatch for bus %s on %s.', $updated['bus']['bus_number'], $updated['operating_date']),
                [
                    'default_driver_id' => $existing['default_driver']['id'] ?? null,
                    'remarks' => $existing['remarks'],
                ],
                [
                    'default_driver_id' => $updated['default_driver']['id'] ?? null,
                    'remarks' => $updated['remarks'],
                ],
                $ipAddress
            );

            $updated['trips'] = $this->trips->listByDispatchId($id);
            return $updated;
        });
    }

    /**
     * Transitions a daily dispatch status (active / completed / cancelled) with trip-safety checks.
     *
     * @return array<string, mixed>
     */
    public function updateStatus(AuthContext $actor, string $id, string $status, ?string $ipAddress): array
    {
        $existing = $this->dispatches->findById($id);
        if ($existing === null) {
            throw HttpException::notFound('Daily dispatch not found.');
        }

        if ($existing['status'] === $status) {
            return $this->getById($id);
        }

        if ($status === 'completed') {
            $openTrips = $this->trips->countOpenTripsInDispatch($id);
            if ($openTrips > 0) {
                throw HttpException::conflict(
                    sprintf('Cannot mark dispatch completed while %d trip(s) are still open. Complete or cancel them first.', $openTrips)
                );
            }
        } elseif ($status === 'cancelled') {
            $startedTrips = $this->trips->countStartedOrCompletedTripsInDispatch($id);
            if ($startedTrips > 0) {
                throw HttpException::conflict(
                    sprintf('Cannot cancel dispatch because %d trip(s) have already started or completed.', $startedTrips)
                );
            }

            $openTrips = $this->trips->countOpenTripsInDispatch($id);
            if ($openTrips > 0) {
                throw HttpException::conflict(
                    sprintf('Cancel the %d scheduled trip(s) under this dispatch before cancelling the dispatch.', $openTrips)
                );
            }
        }

        return Database::transaction(function () use ($actor, $id, $existing, $status, $ipAddress): array {
            $updated = $this->dispatches->updateStatus($id, $status);
            if ($updated === null) {
                throw HttpException::notFound('Daily dispatch not found.');
            }

            $this->activityLogs->record(
                $actor->id,
                'dispatch.status_updated',
                'daily_dispatch',
                $id,
                sprintf(
                    'Changed daily dispatch status for bus %s (%s) from %s to %s.',
                    $updated['bus']['bus_number'],
                    $updated['operating_date'],
                    $existing['status'],
                    $status
                ),
                ['status' => $existing['status']],
                ['status' => $status],
                $ipAddress
            );

            $updated['trips'] = $this->trips->listByDispatchId($id);
            return $updated;
        });
    }
}
