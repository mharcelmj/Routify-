<?php

declare(strict_types=1);

namespace App\Services;

use App\Auth\AuthContext;
use App\Config\Database;
use App\Core\HttpException;
use App\Repositories\ActivityLogRepository;
use App\Repositories\BusRepository;

/**
 * Business logic for Admin Bus Fleet Management.
 */
final class BusService
{
    public const VALID_TYPES = ['ac', 'non_ac'];
    public const VALID_STATUSES = ['active', 'maintenance', 'inactive'];

    public function __construct(
        private readonly BusRepository $buses,
        private readonly ActivityLogRepository $activityLogs
    ) {
    }

    /**
     * @param array{bus_type?: ?string, status?: ?string, is_active?: ?bool, search?: ?string} $filters
     * @return array{items: list<array<string, mixed>>, total: int}
     */
    public function list(array $filters, int $limit, int $offset): array
    {
        return $this->buses->list($filters, $limit, $offset);
    }

    /**
     * @return array<string, mixed>
     */
    public function getById(string $id): array
    {
        $bus = $this->buses->findById($id);
        if ($bus === null) {
            throw HttpException::notFound('Bus not found.');
        }

        return $bus;
    }

    /**
     * Permanently deletes a bus that has never been dispatched.
     * Buses with dispatch history are kept so past trips, reports and audit logs stay intact;
     * those should be retired (status "inactive") instead.
     */
    public function delete(AuthContext $actor, string $id, ?string $ipAddress): void
    {
        $existing = $this->getById($id);

        $dispatchCount = $this->buses->countDispatches($id);
        if ($dispatchCount > 0) {
            throw HttpException::conflict(
                sprintf(
                    'Bus %s has %d dispatch record(s) and cannot be deleted without losing trip history. Set its status to Inactive (retired) instead.',
                    $existing['bus_number'],
                    $dispatchCount
                ),
                ['dispatch_count' => $dispatchCount]
            );
        }

        Database::transaction(function () use ($actor, $id, $existing, $ipAddress): void {
            if (!$this->buses->delete($id)) {
                throw HttpException::notFound('Bus not found.');
            }

            $this->activityLogs->record(
                $actor->id,
                'bus.deleted',
                'bus',
                $id,
                sprintf('Deleted bus %s (%s).', $existing['bus_number'], $existing['plate_number']),
                $existing,
                null,
                $ipAddress
            );
        });
    }

    /**
     * @param array{
     *     bus_number: string,
     *     plate_number: string,
     *     bus_type: string,
     *     seat_capacity: ?int,
     *     status: string,
     *     is_active: bool,
     *     notes: ?string
     * } $payload
     * @return array<string, mixed>
     */
    public function create(AuthContext $actor, array $payload, ?string $ipAddress): array
    {
        $normalized = $this->normalizeStatusConsistency($payload);

        return Database::transaction(function () use ($actor, $normalized, $ipAddress): array {
            $created = $this->buses->create($normalized);

            $this->activityLogs->record(
                $actor->id,
                'bus.created',
                'bus',
                $created['id'],
                sprintf('Created bus %s (%s, %s).', $created['bus_number'], $created['plate_number'], strtoupper($created['bus_type'])),
                null,
                $created,
                $ipAddress
            );

            return $created;
        });
    }

    /**
     * @param array{
     *     bus_number: string,
     *     plate_number: string,
     *     bus_type: string,
     *     seat_capacity: ?int,
     *     status: string,
     *     is_active: bool,
     *     notes: ?string
     * } $payload
     * @return array<string, mixed>
     */
    public function update(AuthContext $actor, string $id, array $payload, ?string $ipAddress): array
    {
        $existing = $this->getById($id);
        $normalized = $this->normalizeStatusConsistency($payload);

        return Database::transaction(function () use ($actor, $id, $existing, $normalized, $ipAddress): array {
            $updated = $this->buses->update($id, $normalized);
            if ($updated === null) {
                throw HttpException::notFound('Bus not found.');
            }

            $this->activityLogs->record(
                $actor->id,
                'bus.updated',
                'bus',
                $updated['id'],
                sprintf('Updated bus %s (%s).', $updated['bus_number'], $updated['plate_number']),
                $existing,
                $updated,
                $ipAddress
            );

            return $updated;
        });
    }

    /**
     * @return array<string, mixed>
     */
    public function updateStatus(AuthContext $actor, string $id, string $status, ?bool $isActive, ?string $ipAddress): array
    {
        $existing = $this->getById($id);
        $resolvedActive = match ($status) {
            'active' => true,
            'inactive' => false,
            default => $isActive ?? false,
        };

        return Database::transaction(function () use ($actor, $id, $existing, $status, $resolvedActive, $ipAddress): array {
            $updated = $this->buses->updateStatus($id, $status, $resolvedActive);
            if ($updated === null) {
                throw HttpException::notFound('Bus not found.');
            }

            $this->activityLogs->record(
                $actor->id,
                'bus.status_updated',
                'bus',
                $updated['id'],
                sprintf('Changed bus %s status to %s.', $updated['bus_number'], $status),
                ['status' => $existing['status'], 'is_active' => $existing['is_active']],
                ['status' => $updated['status'], 'is_active' => $updated['is_active']],
                $ipAddress
            );

            return $updated;
        });
    }

    /**
     * @param array{
     *     bus_number: string,
     *     plate_number: string,
     *     bus_type: string,
     *     seat_capacity: ?int,
     *     status: string,
     *     is_active: bool,
     *     notes: ?string
     * } $payload
     * @return array{
     *     bus_number: string,
     *     plate_number: string,
     *     bus_type: string,
     *     seat_capacity: ?int,
     *     status: string,
     *     is_active: bool,
     *     notes: ?string
     * }
     */
    private function normalizeStatusConsistency(array $payload): array
    {
        if ($payload['status'] === 'inactive') {
            $payload['is_active'] = false;
        } elseif ($payload['status'] === 'active') {
            $payload['is_active'] = true;
        }

        return $payload;
    }
}
