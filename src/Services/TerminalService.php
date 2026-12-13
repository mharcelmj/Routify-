<?php

declare(strict_types=1);

namespace App\Services;

use App\Auth\AuthContext;
use App\Config\Database;
use App\Core\HttpException;
use App\Repositories\ActivityLogRepository;
use App\Repositories\TerminalRepository;

/**
 * Business logic for Admin Terminal / Checkpoint Management.
 */
final class TerminalService
{
    public function __construct(
        private readonly TerminalRepository $terminals,
        private readonly ActivityLogRepository $activityLogs
    ) {
    }

    /**
     * @param array{is_active?: ?bool, has_timekeeper?: ?bool, search?: ?string} $filters
     * @return array{items: list<array<string, mixed>>, total: int}
     */
    public function list(array $filters, int $limit, int $offset): array
    {
        return $this->terminals->list($filters, $limit, $offset);
    }

    /**
     * @return array<string, mixed>
     */
    public function getById(string $id): array
    {
        $terminal = $this->terminals->findById($id);
        if ($terminal === null) {
            throw HttpException::notFound('Terminal not found.');
        }

        return $terminal;
    }

    /**
     * @param array{
     *     code: string,
     *     name: string,
     *     location: ?string,
     *     description: ?string,
     *     is_active: bool
     * } $payload
     * @return array<string, mixed>
     */
    public function create(AuthContext $actor, array $payload, ?string $ipAddress): array
    {
        return Database::transaction(function () use ($actor, $payload, $ipAddress): array {
            $created = $this->terminals->create($payload);

            $this->activityLogs->record(
                $actor->id,
                'terminal.created',
                'terminal',
                $created['id'],
                sprintf('Created terminal %s (%s).', $created['name'], $created['code']),
                null,
                $created,
                $ipAddress
            );

            return $created;
        });
    }

    /**
     * @param array{
     *     code: string,
     *     name: string,
     *     location: ?string,
     *     description: ?string,
     *     is_active: bool
     * } $payload
     * @return array<string, mixed>
     */
    public function update(AuthContext $actor, string $id, array $payload, ?string $ipAddress): array
    {
        $existing = $this->getById($id);

        if (!$payload['is_active'] && $existing['assigned_timekeeper'] !== null) {
            throw HttpException::conflict(
                sprintf(
                    'Cannot deactivate terminal %s while timekeeper %s is actively assigned to it. Unassign or reassign the timekeeper first.',
                    $existing['name'],
                    $existing['assigned_timekeeper']['full_name']
                )
            );
        }

        return Database::transaction(function () use ($actor, $id, $existing, $payload, $ipAddress): array {
            $updated = $this->terminals->update($id, $payload);
            if ($updated === null) {
                throw HttpException::notFound('Terminal not found.');
            }

            $this->activityLogs->record(
                $actor->id,
                'terminal.updated',
                'terminal',
                $updated['id'],
                sprintf('Updated terminal %s (%s).', $updated['name'], $updated['code']),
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

        if (!$isActive && $existing['assigned_timekeeper'] !== null) {
            throw HttpException::conflict(
                sprintf(
                    'Cannot deactivate terminal %s while timekeeper %s is actively assigned to it. Unassign or reassign the timekeeper first.',
                    $existing['name'],
                    $existing['assigned_timekeeper']['full_name']
                )
            );
        }

        return Database::transaction(function () use ($actor, $id, $existing, $isActive, $ipAddress): array {
            $updated = $this->terminals->updateActiveStatus($id, $isActive);
            if ($updated === null) {
                throw HttpException::notFound('Terminal not found.');
            }

            $this->activityLogs->record(
                $actor->id,
                $isActive ? 'terminal.activated' : 'terminal.deactivated',
                'terminal',
                $updated['id'],
                sprintf('%s terminal %s (%s).', $isActive ? 'Activated' : 'Deactivated', $updated['name'], $updated['code']),
                ['is_active' => $existing['is_active']],
                ['is_active' => $updated['is_active']],
                $ipAddress
            );

            return $updated;
        });
    }
}
