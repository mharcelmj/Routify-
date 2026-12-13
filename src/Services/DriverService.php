<?php

declare(strict_types=1);

namespace App\Services;

use App\Auth\AuthContext;
use App\Config\Database;
use App\Core\HttpException;
use App\Repositories\ActivityLogRepository;
use App\Repositories\DriverRepository;

/**
 * Business logic for Admin Driver Management.
 */
final class DriverService
{
    public function __construct(
        private readonly DriverRepository $drivers,
        private readonly ActivityLogRepository $activityLogs
    ) {
    }

    /**
     * @param array{is_active?: ?bool, search?: ?string} $filters
     * @return array{items: list<array<string, mixed>>, total: int}
     */
    public function list(array $filters, int $limit, int $offset): array
    {
        return $this->drivers->list($filters, $limit, $offset);
    }

    /**
     * @return array<string, mixed>
     */
    public function getById(string $id): array
    {
        $driver = $this->drivers->findById($id);
        if ($driver === null) {
            throw HttpException::notFound('Driver not found.');
        }

        return $driver;
    }

    /**
     * @param array{
     *     full_name: string,
     *     license_number: string,
     *     contact_number: ?string,
     *     is_active: bool
     * } $payload
     * @return array<string, mixed>
     */
    public function create(AuthContext $actor, array $payload, ?string $ipAddress): array
    {
        return Database::transaction(function () use ($actor, $payload, $ipAddress): array {
            $created = $this->drivers->create($payload);

            $this->activityLogs->record(
                $actor->id,
                'driver.created',
                'driver',
                $created['id'],
                sprintf('Created driver %s (License: %s).', $created['full_name'], $created['license_number']),
                null,
                $created,
                $ipAddress
            );

            return $created;
        });
    }

    /**
     * @param array{
     *     full_name: string,
     *     license_number: string,
     *     contact_number: ?string,
     *     is_active: bool
     * } $payload
     * @return array<string, mixed>
     */
    public function update(AuthContext $actor, string $id, array $payload, ?string $ipAddress): array
    {
        $existing = $this->getById($id);

        return Database::transaction(function () use ($actor, $id, $existing, $payload, $ipAddress): array {
            $updated = $this->drivers->update($id, $payload);
            if ($updated === null) {
                throw HttpException::notFound('Driver not found.');
            }

            $this->activityLogs->record(
                $actor->id,
                'driver.updated',
                'driver',
                $updated['id'],
                sprintf('Updated driver %s.', $updated['full_name']),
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
    public function updateStatus(AuthContext $actor, string $id, bool $isActive, ?string $ipAddress): array
    {
        $existing = $this->getById($id);

        return Database::transaction(function () use ($actor, $id, $existing, $isActive, $ipAddress): array {
            $updated = $this->drivers->updateActiveStatus($id, $isActive);
            if ($updated === null) {
                throw HttpException::notFound('Driver not found.');
            }

            $this->activityLogs->record(
                $actor->id,
                $isActive ? 'driver.activated' : 'driver.deactivated',
                'driver',
                $updated['id'],
                sprintf('%s driver %s.', $isActive ? 'Activated' : 'Deactivated', $updated['full_name']),
                ['is_active' => $existing['is_active']],
                ['is_active' => $updated['is_active']],
                $ipAddress
            );

            return $updated;
        });
    }
}
