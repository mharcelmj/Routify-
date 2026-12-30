<?php

declare(strict_types=1);

namespace App\Services;

use App\Auth\AuthContext;
use App\Config\Database;
use App\Core\HttpException;
use App\Repositories\ActivityLogRepository;
use App\Repositories\TerminalRepository;
use App\Repositories\TimekeeperAssignmentRepository;
use App\Repositories\UserRepository;

/**
 * Business logic for Admin Timekeeper Account Management, strict 1-to-1 Terminal Assignment,
 * and Administrative Password Resets.
 */
final class TimekeeperService
{
    public function __construct(
        private readonly UserRepository $users,
        private readonly TerminalRepository $terminals,
        private readonly TimekeeperAssignmentRepository $assignments,
        private readonly ActivityLogRepository $activityLogs
    ) {
    }

    /**
     * @param array{is_active?: ?bool, assigned?: ?bool, terminal_id?: ?string, search?: ?string} $filters
     * @return array{items: list<array<string, mixed>>, total: int}
     */
    public function list(array $filters, int $limit, int $offset): array
    {
        return $this->users->listTimekeepers($filters, $limit, $offset);
    }

    /**
     * @return array{items: list<array<string, mixed>>, total: int}
     */
    public function listAssignments(?bool $isActive, int $limit, int $offset): array
    {
        return $this->assignments->list($isActive, $limit, $offset);
    }

    /**
     * @return array<string, mixed>
     */
    public function getById(string $id): array
    {
        $user = $this->requireTimekeeperUser($id);
        $user['assignment_history'] = $this->assignments->listHistoryByUserId($id);

        return $user;
    }

    /**
     * Creates a new Timekeeper user and optionally assigns them to an available active terminal.
     *
     * @param array{
     *     full_name: string,
     *     username: string,
     *     email: string,
     *     password: string,
     *     is_active: bool,
     *     must_change_password: bool,
     *     terminal_id: ?string
     * } $payload
     * @return array<string, mixed>
     */
    public function create(AuthContext $actor, array $payload, ?string $ipAddress): array
    {
        if ($payload['terminal_id'] !== null) {
            if (!$payload['is_active']) {
                throw HttpException::unprocessable('Cannot assign an inactive timekeeper account to a terminal.');
            }
            $this->assertTerminalAvailableForAssignment($payload['terminal_id'], null);
        }

        $passwordHash = password_hash($payload['password'], PASSWORD_DEFAULT);

        return Database::transaction(function () use ($actor, $payload, $passwordHash, $ipAddress): array {
            $created = $this->users->create([
                'full_name' => $payload['full_name'],
                'username' => $payload['username'],
                'email' => $payload['email'],
                'password_hash' => $passwordHash,
                'role' => 'timekeeper',
                'is_active' => $payload['is_active'],
                'must_change_password' => $payload['must_change_password'],
            ]);

            if ($payload['terminal_id'] !== null) {
                $this->assignments->createActive($created['id'], $payload['terminal_id'], $actor->id);
            }

            $fresh = $this->getById($created['id']);

            $this->activityLogs->record(
                $actor->id,
                'timekeeper.created',
                'user',
                $fresh['id'],
                sprintf(
                    'Created timekeeper %s (%s)%s.',
                    $fresh['full_name'],
                    $fresh['username'],
                    $fresh['assigned_terminal'] !== null
                        ? ' assigned to ' . $fresh['assigned_terminal']['name']
                        : ''
                ),
                null,
                [
                    'full_name' => $fresh['full_name'],
                    'username' => $fresh['username'],
                    'email' => $fresh['email'],
                    'is_active' => $fresh['is_active'],
                    'assigned_terminal_id' => $fresh['assigned_terminal']['id'] ?? null,
                ],
                $ipAddress
            );

            return $fresh;
        });
    }

    /**
     * Updates timekeeper account details. Deactivating automatically closes any active terminal assignment.
     *
     * @param array{
     *     full_name: string,
     *     username: string,
     *     email: string,
     *     is_active: ?bool
     * } $payload
     * @return array<string, mixed>
     */
    public function update(AuthContext $actor, string $id, array $payload, ?string $ipAddress): array
    {
        $existing = $this->requireTimekeeperUser($id);
        $payload['is_active'] ??= $existing['is_active'];
        if ($payload['is_active'] && $existing['approval_status'] !== 'approved') {
            throw HttpException::conflict('Approve this timekeeper registration first before activating the account.');
        }

        return Database::transaction(function () use ($actor, $id, $existing, $payload, $ipAddress): array {
            $unassignedCount = 0;
            if (!$payload['is_active'] && $existing['assigned_terminal'] !== null) {
                $unassignedCount = $this->assignments->deactivateActiveForUser($id);
            }

            $this->users->update($id, $payload);
            $updated = $this->getById($id);

            $this->activityLogs->record(
                $actor->id,
                'timekeeper.updated',
                'user',
                $id,
                sprintf(
                    'Updated timekeeper %s (%s)%s.',
                    $updated['full_name'],
                    $updated['username'],
                    $unassignedCount > 0 ? ' and released active terminal assignment' : ''
                ),
                [
                    'full_name' => $existing['full_name'],
                    'username' => $existing['username'],
                    'email' => $existing['email'],
                    'is_active' => $existing['is_active'],
                    'assigned_terminal_id' => $existing['assigned_terminal']['id'] ?? null,
                ],
                [
                    'full_name' => $updated['full_name'],
                    'username' => $updated['username'],
                    'email' => $updated['email'],
                    'is_active' => $updated['is_active'],
                    'assigned_terminal_id' => $updated['assigned_terminal']['id'] ?? null,
                ],
                $ipAddress
            );

            return $updated;
        });
    }

    /**
     * Activates or deactivates a timekeeper. Deactivating frees their assigned terminal.
     *
     * @return array<string, mixed>
     */
    public function updateStatus(AuthContext $actor, string $id, bool $isActive, ?string $ipAddress): array
    {
        $existing = $this->requireTimekeeperUser($id);
        if (($existing['approval_status'] ?? 'approved') !== 'approved') {
            throw HttpException::conflict('Approve this timekeeper registration first before changing active status.');
        }

        return Database::transaction(function () use ($actor, $id, $existing, $isActive, $ipAddress): array {
            $releasedTerminal = null;
            if (!$isActive && $existing['assigned_terminal'] !== null) {
                $releasedTerminal = $existing['assigned_terminal']['name'];
                $this->assignments->deactivateActiveForUser($id);
            }

            $this->users->updateActiveStatus($id, $isActive);
            $updated = $this->getById($id);

            $this->activityLogs->record(
                $actor->id,
                $isActive ? 'timekeeper.activated' : 'timekeeper.deactivated',
                'user',
                $id,
                sprintf(
                    '%s timekeeper %s%s.',
                    $isActive ? 'Activated' : 'Deactivated',
                    $updated['username'],
                    $releasedTerminal !== null ? " (unassigned from {$releasedTerminal})" : ''
                ),
                ['is_active' => $existing['is_active'], 'assigned_terminal' => $existing['assigned_terminal']],
                ['is_active' => $updated['is_active'], 'assigned_terminal' => $updated['assigned_terminal']],
                $ipAddress
            );

            return $updated;
        });
    }

    /**
     * Approves a pending (or previously declined) self-registered timekeeper account,
     * activates it, and optionally assigns them to an available terminal in one transaction.
     *
     * @return array<string, mixed>
     */
    public function approve(
        AuthContext $actor,
        string $userId,
        ?string $terminalId,
        ?string $ipAddress
    ): array {
        $existing = $this->requireTimekeeperUser($userId);

        if (($existing['approval_status'] ?? 'approved') === 'approved') {
            throw HttpException::conflict(
                $existing['is_active']
                    ? 'This timekeeper account is already approved and active.'
                    : 'This timekeeper account is already approved. Activate it instead.'
            );
        }

        if ($terminalId !== null) {
            $this->assertTerminalAvailableForAssignment($terminalId, $userId);
        }

        return Database::transaction(function () use ($actor, $userId, $existing, $terminalId, $ipAddress): array {
            $this->users->updateApprovalStatus($userId, 'approved', true, $actor->id);

            if ($terminalId !== null) {
                $currentAssignment = $this->assignments->findActiveByUserId($userId);
                if ($currentAssignment !== null && $currentAssignment['terminal_id'] !== $terminalId) {
                    $this->assignments->deactivateActiveForUser($userId);
                }
                if ($currentAssignment === null || $currentAssignment['terminal_id'] !== $terminalId) {
                    $this->assignments->createActive($userId, $terminalId, $actor->id);
                }
            }

            $updated = $this->getById($userId);

            $this->activityLogs->record(
                $actor->id,
                'timekeeper.approved',
                'user',
                $userId,
                sprintf(
                    'Approved timekeeper registration for %s (@%s)%s.',
                    $updated['full_name'],
                    $updated['username'],
                    $updated['assigned_terminal'] !== null
                        ? ' and assigned to ' . $updated['assigned_terminal']['name']
                        : ''
                ),
                [
                    'approval_status' => $existing['approval_status'] ?? 'pending',
                    'is_active' => $existing['is_active'],
                ],
                [
                    'approval_status' => 'approved',
                    'is_active' => true,
                    'assigned_terminal_id' => $updated['assigned_terminal']['id'] ?? null,
                ],
                $ipAddress
            );

            return $updated;
        });
    }

    /**
     * Declines a pending timekeeper registration request so the user cannot sign in.
     *
     * @return array<string, mixed>
     */
    public function reject(AuthContext $actor, string $userId, ?string $ipAddress): array
    {
        $existing = $this->requireTimekeeperUser($userId);

        if (($existing['approval_status'] ?? 'approved') !== 'pending') {
            throw HttpException::conflict('Only pending timekeeper registration requests can be declined.');
        }

        return Database::transaction(function () use ($actor, $userId, $existing, $ipAddress): array {
            if ($existing['assigned_terminal'] !== null) {
                $this->assignments->deactivateActiveForUser($userId);
            }

            $this->users->updateApprovalStatus($userId, 'rejected', false, $actor->id);
            $updated = $this->getById($userId);

            $this->activityLogs->record(
                $actor->id,
                'timekeeper.rejected',
                'user',
                $userId,
                sprintf(
                    'Declined timekeeper registration for %s (@%s).',
                    $updated['full_name'],
                    $updated['username']
                ),
                [
                    'approval_status' => $existing['approval_status'] ?? 'pending',
                    'is_active' => $existing['is_active'],
                ],
                [
                    'approval_status' => 'rejected',
                    'is_active' => false,
                ],
                $ipAddress
            );

            return $updated;
        });
    }

    /**
     * Assigns or reassigns a timekeeper to a terminal under strict 1-to-1 active assignment rules.
     *
     * @return array<string, mixed>
     */
    public function assignTerminal(AuthContext $actor, string $userId, string $terminalId, ?string $ipAddress): array
    {
        $user = $this->requireTimekeeperUser($userId);

        if (($user['approval_status'] ?? 'approved') !== 'approved') {
            throw HttpException::conflict('Cannot assign a terminal until this timekeeper account is approved.');
        }

        if (!$user['is_active']) {
            throw HttpException::conflict('Cannot assign a terminal to an inactive timekeeper account. Activate the account first.');
        }

        $terminal = $this->assertTerminalAvailableForAssignment($terminalId, $userId);
        $currentAssignment = $this->assignments->findActiveByUserId($userId);

        // Idempotent if already assigned to the same terminal
        if ($currentAssignment !== null && $currentAssignment['terminal_id'] === $terminalId) {
            return $this->getById($userId);
        }

        return Database::transaction(function () use ($actor, $userId, $user, $terminalId, $terminal, $currentAssignment, $ipAddress): array {
            if ($currentAssignment !== null) {
                $this->assignments->deactivateActiveForUser($userId);
            }

            $this->assignments->createActive($userId, $terminalId, $actor->id);
            $updated = $this->getById($userId);

            $this->activityLogs->record(
                $actor->id,
                $currentAssignment !== null ? 'timekeeper.reassigned' : 'timekeeper.assigned',
                'timekeeper_assignment',
                $updated['assigned_terminal']['assignment_id'] ?? null,
                sprintf(
                    '%s timekeeper %s to terminal %s (%s).',
                    $currentAssignment !== null ? 'Reassigned' : 'Assigned',
                    $user['username'],
                    $terminal['name'],
                    $terminal['code']
                ),
                $currentAssignment !== null ? [
                    'terminal_id' => $currentAssignment['terminal_id'],
                    'terminal_name' => $currentAssignment['terminal_name'],
                ] : null,
                [
                    'user_id' => $userId,
                    'terminal_id' => $terminalId,
                    'terminal_name' => $terminal['name'],
                ],
                $ipAddress
            );

            return $updated;
        });
    }

    /**
     * Unassigns a timekeeper from their currently active terminal.
     *
     * @return array<string, mixed>
     */
    public function unassignTerminal(AuthContext $actor, string $userId, ?string $ipAddress): array
    {
        $user = $this->requireTimekeeperUser($userId);
        $currentAssignment = $this->assignments->findActiveByUserId($userId);

        if ($currentAssignment === null) {
            throw HttpException::conflict('This timekeeper does not currently have an active terminal assignment.');
        }

        return Database::transaction(function () use ($actor, $userId, $user, $currentAssignment, $ipAddress): array {
            $this->assignments->deactivateActiveForUser($userId);
            $updated = $this->getById($userId);

            $this->activityLogs->record(
                $actor->id,
                'timekeeper.unassigned',
                'timekeeper_assignment',
                $currentAssignment['id'],
                sprintf(
                    'Unassigned timekeeper %s from terminal %s (%s).',
                    $user['username'],
                    $currentAssignment['terminal_name'],
                    $currentAssignment['terminal_code']
                ),
                [
                    'terminal_id' => $currentAssignment['terminal_id'],
                    'terminal_name' => $currentAssignment['terminal_name'],
                ],
                null,
                $ipAddress
            );

            return $updated;
        });
    }

    /**
     * Admin password reset for a timekeeper account.
     *
     * @return array<string, mixed>
     */
    public function resetPassword(
        AuthContext $actor,
        string $userId,
        string $newPassword,
        bool $mustChangePassword,
        ?string $ipAddress
    ): array {
        $user = $this->requireTimekeeperUser($userId);
        $hash = password_hash($newPassword, PASSWORD_DEFAULT);

        return Database::transaction(function () use ($actor, $userId, $user, $hash, $mustChangePassword, $ipAddress): array {
            $this->users->resetPasswordByAdmin($userId, $hash, $mustChangePassword);
            $updated = $this->getById($userId);

            $this->activityLogs->record(
                $actor->id,
                'timekeeper.password_reset',
                'user',
                $userId,
                sprintf('Admin %s reset password for timekeeper %s.', $actor->username, $user['username']),
                null,
                ['must_change_password' => $mustChangePassword],
                $ipAddress
            );

            return $updated;
        });
    }

    /**
     * @return array<string, mixed>
     */
    private function requireTimekeeperUser(string $id): array
    {
        $user = $this->users->findById($id);
        if ($user === null || $user['role'] !== 'timekeeper') {
            throw HttpException::notFound('Timekeeper account not found.');
        }

        return $user;
    }

    /**
     * Ensures the target terminal exists, is active, and is not actively assigned to another timekeeper.
     *
     * @return array<string, mixed>
     */
    private function assertTerminalAvailableForAssignment(string $terminalId, ?string $allowedUserId): array
    {
        $terminal = $this->terminals->findById($terminalId);
        if ($terminal === null) {
            throw HttpException::notFound('Target terminal not found.');
        }

        if (!$terminal['is_active']) {
            throw HttpException::conflict(
                sprintf('Cannot assign timekeeper to inactive terminal %s (%s).', $terminal['name'], $terminal['code'])
            );
        }

        $occupant = $this->assignments->findActiveByTerminalId($terminalId);
        if ($occupant !== null && $occupant['user_id'] !== $allowedUserId) {
            throw HttpException::conflict(
                sprintf(
                    'Terminal %s (%s) is already assigned to timekeeper %s (%s). Unassign them first to maintain 1-to-1 assignment.',
                    $terminal['name'],
                    $terminal['code'],
                    $occupant['user_full_name'],
                    $occupant['user_username']
                )
            );
        }

        return $terminal;
    }
}
