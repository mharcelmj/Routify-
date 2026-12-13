<?php

declare(strict_types=1);

namespace App\Repositories;

use App\Core\PgHelper;
use PDO;

/**
 * Data access layer for public.timekeeper_assignments (strict 1-to-1 active assignment).
 */
final class TimekeeperAssignmentRepository
{
    public function __construct(private readonly PDO $db)
    {
    }

    /**
     * @return array<string, mixed>|null
     */
    public function findActiveByUserId(string $userId): ?array
    {
        $sql = <<<'SQL'
            SELECT
                ta.id,
                ta.user_id,
                u.full_name AS user_full_name,
                u.username AS user_username,
                ta.terminal_id,
                t.code AS terminal_code,
                t.name AS terminal_name,
                t.location AS terminal_location,
                ta.assigned_at,
                ta.unassigned_at,
                ta.is_active,
                ta.assigned_by,
                ab.full_name AS assigned_by_name
            FROM public.timekeeper_assignments ta
            JOIN public.users u ON u.id = ta.user_id
            JOIN public.terminals t ON t.id = ta.terminal_id
            LEFT JOIN public.users ab ON ab.id = ta.assigned_by
            WHERE ta.user_id = :user_id AND ta.is_active = true
            LIMIT 1
        SQL;

        $stmt = $this->db->prepare($sql);
        $stmt->execute([':user_id' => $userId]);
        $row = $stmt->fetch();

        return is_array($row) ? $this->hydrate($row) : null;
    }

    /**
     * @return array<string, mixed>|null
     */
    public function findActiveByTerminalId(string $terminalId): ?array
    {
        $sql = <<<'SQL'
            SELECT
                ta.id,
                ta.user_id,
                u.full_name AS user_full_name,
                u.username AS user_username,
                ta.terminal_id,
                t.code AS terminal_code,
                t.name AS terminal_name,
                t.location AS terminal_location,
                ta.assigned_at,
                ta.unassigned_at,
                ta.is_active,
                ta.assigned_by,
                ab.full_name AS assigned_by_name
            FROM public.timekeeper_assignments ta
            JOIN public.users u ON u.id = ta.user_id
            JOIN public.terminals t ON t.id = ta.terminal_id
            LEFT JOIN public.users ab ON ab.id = ta.assigned_by
            WHERE ta.terminal_id = :terminal_id AND ta.is_active = true
            LIMIT 1
        SQL;

        $stmt = $this->db->prepare($sql);
        $stmt->execute([':terminal_id' => $terminalId]);
        $row = $stmt->fetch();

        return is_array($row) ? $this->hydrate($row) : null;
    }

    /**
     * @return list<array<string, mixed>>
     */
    public function listHistoryByUserId(string $userId, int $limit = 20): array
    {
        $sql = <<<'SQL'
            SELECT
                ta.id,
                ta.user_id,
                u.full_name AS user_full_name,
                u.username AS user_username,
                ta.terminal_id,
                t.code AS terminal_code,
                t.name AS terminal_name,
                t.location AS terminal_location,
                ta.assigned_at,
                ta.unassigned_at,
                ta.is_active,
                ta.assigned_by,
                ab.full_name AS assigned_by_name
            FROM public.timekeeper_assignments ta
            JOIN public.users u ON u.id = ta.user_id
            JOIN public.terminals t ON t.id = ta.terminal_id
            LEFT JOIN public.users ab ON ab.id = ta.assigned_by
            WHERE ta.user_id = :user_id
            ORDER BY ta.is_active DESC, ta.assigned_at DESC
            LIMIT :limit
        SQL;

        $stmt = $this->db->prepare($sql);
        $stmt->bindValue(':user_id', $userId);
        $stmt->bindValue(':limit', $limit, PDO::PARAM_INT);
        $stmt->execute();

        $items = [];
        while ($row = $stmt->fetch()) {
            if (is_array($row)) {
                $items[] = $this->hydrate($row);
            }
        }

        return $items;
    }

    /**
     * Lists assignments (active only by default, or all).
     *
     * @return array{items: list<array<string, mixed>>, total: int}
     */
    public function list(?bool $isActive, int $limit, int $offset): array
    {
        $where = ['1=1'];
        $params = [];

        if ($isActive !== null) {
            $where[] = 'ta.is_active = :is_active';
            $params[':is_active'] = PgHelper::boolParam($isActive);
        }

        $whereSql = implode(' AND ', $where);

        $countStmt = $this->db->prepare("SELECT COUNT(*) FROM public.timekeeper_assignments ta WHERE {$whereSql}");
        $countStmt->execute($params);
        $total = (int) $countStmt->fetchColumn();

        $sql = <<<SQL
            SELECT
                ta.id,
                ta.user_id,
                u.full_name AS user_full_name,
                u.username AS user_username,
                ta.terminal_id,
                t.code AS terminal_code,
                t.name AS terminal_name,
                t.location AS terminal_location,
                ta.assigned_at,
                ta.unassigned_at,
                ta.is_active,
                ta.assigned_by,
                ab.full_name AS assigned_by_name
            FROM public.timekeeper_assignments ta
            JOIN public.users u ON u.id = ta.user_id
            JOIN public.terminals t ON t.id = ta.terminal_id
            LEFT JOIN public.users ab ON ab.id = ta.assigned_by
            WHERE {$whereSql}
            ORDER BY ta.is_active DESC, LOWER(t.name) ASC, ta.assigned_at DESC
            LIMIT :limit OFFSET :offset
        SQL;

        $stmt = $this->db->prepare($sql);
        foreach ($params as $key => $value) {
            $stmt->bindValue($key, $value);
        }
        $stmt->bindValue(':limit', $limit, PDO::PARAM_INT);
        $stmt->bindValue(':offset', $offset, PDO::PARAM_INT);
        $stmt->execute();

        $items = [];
        while ($row = $stmt->fetch()) {
            if (is_array($row)) {
                $items[] = $this->hydrate($row);
            }
        }

        return ['items' => $items, 'total' => $total];
    }

    /**
     * Deactivates any active assignment for the given user.
     */
    public function deactivateActiveForUser(string $userId): int
    {
        $sql = <<<'SQL'
            UPDATE public.timekeeper_assignments
            SET is_active = false,
                unassigned_at = NOW()
            WHERE user_id = :user_id AND is_active = true
        SQL;

        $stmt = $this->db->prepare($sql);
        $stmt->execute([':user_id' => $userId]);

        return $stmt->rowCount();
    }

    /**
     * Inserts a new active 1-to-1 timekeeper-terminal assignment.
     *
     * @return array<string, mixed>
     */
    public function createActive(string $userId, string $terminalId, string $assignedBy): array
    {
        $sql = <<<'SQL'
            INSERT INTO public.timekeeper_assignments (user_id, terminal_id, is_active, assigned_by)
            VALUES (:user_id, :terminal_id, true, :assigned_by)
        SQL;

        $stmt = $this->db->prepare($sql);
        $stmt->execute([
            ':user_id' => $userId,
            ':terminal_id' => $terminalId,
            ':assigned_by' => $assignedBy,
        ]);

        return $this->findActiveByUserId($userId) ?? [];
    }

    /**
     * @param array<string, mixed> $row
     * @return array<string, mixed>
     */
    private function hydrate(array $row): array
    {
        return [
            'id' => (string) $row['id'],
            'user_id' => (string) $row['user_id'],
            'user_full_name' => (string) $row['user_full_name'],
            'user_username' => (string) $row['user_username'],
            'terminal_id' => (string) $row['terminal_id'],
            'terminal_code' => (string) $row['terminal_code'],
            'terminal_name' => (string) $row['terminal_name'],
            'terminal_location' => $row['terminal_location'] !== null ? (string) $row['terminal_location'] : null,
            'assigned_at' => (string) $row['assigned_at'],
            'unassigned_at' => $row['unassigned_at'] !== null ? (string) $row['unassigned_at'] : null,
            'is_active' => PgHelper::toBool($row['is_active']),
            'assigned_by' => $row['assigned_by'] !== null ? [
                'id' => (string) $row['assigned_by'],
                'full_name' => (string) ($row['assigned_by_name'] ?? ''),
            ] : null,
        ];
    }
}
