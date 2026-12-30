<?php

declare(strict_types=1);

namespace App\Repositories;

use App\Core\PgHelper;
use PDO;

/**
 * Append-only audit logging repository backed by public.activity_logs.
 */
final class ActivityLogRepository
{
    public function __construct(private readonly PDO $db)
    {
    }

    /**
     * @param array<string, mixed>|null $oldValues
     * @param array<string, mixed>|null $newValues
     */
    public function record(
        ?string $actorUserId,
        string $action,
        string $entityType,
        ?string $entityId,
        string $summary,
        ?array $oldValues = null,
        ?array $newValues = null,
        ?string $ipAddress = null
    ): void {
        $sql = <<<'SQL'
            INSERT INTO public.activity_logs (
                actor_user_id,
                action,
                entity_type,
                entity_id,
                summary,
                old_values,
                new_values,
                ip_address
            )
            VALUES (
                :actor_user_id,
                :action,
                :entity_type,
                :entity_id,
                :summary,
                CAST(:old_values AS JSONB),
                CAST(:new_values AS JSONB),
                :ip_address
            )
        SQL;

        $stmt = $this->db->prepare($sql);
        $stmt->execute([
            ':actor_user_id' => $actorUserId,
            ':action' => $action,
            ':entity_type' => $entityType,
            ':entity_id' => $entityId,
            ':summary' => $summary,
            ':old_values' => PgHelper::toJsonb($oldValues),
            ':new_values' => PgHelper::toJsonb($newValues),
            ':ip_address' => $ipAddress,
        ]);
    }

    /**
     * Lists audit log entries with optional filters.
     *
     * @param array{
     *     entity_type?: ?string,
     *     entity_id?: ?string,
     *     actor_user_id?: ?string,
     *     action?: ?string
     * } $filters
     * @return array{items: list<array<string, mixed>>, total: int}
     */
    /**
     * Counts failed sign-ins for a user in the last $minutes minutes that happened
     * after their most recent successful sign-in or password reset.
     */
    public function countRecentFailedLogins(string $userId, int $minutes): int
    {
        $sql = <<<'SQL'
            SELECT COUNT(*)
            FROM public.activity_logs f
            WHERE f.entity_type = 'user'
              AND f.entity_id = CAST(:user_id AS UUID)
              AND f.action = 'auth.login_failed'
              AND f.created_at > NOW() - (CAST(:minutes AS INTEGER) * INTERVAL '1 minute')
              AND f.created_at > COALESCE((
                    SELECT MAX(s.created_at)
                    FROM public.activity_logs s
                    WHERE s.entity_type = 'user'
                      AND s.entity_id = CAST(:user_id2 AS UUID)
                      AND s.action IN ('auth.login', 'timekeeper.password_reset')
                  ), '-infinity'::timestamptz)
        SQL;

        $stmt = $this->db->prepare($sql);
        $stmt->execute([':user_id' => $userId, ':user_id2' => $userId, ':minutes' => $minutes]);

        return (int) $stmt->fetchColumn();
    }

    /** Counts timekeeper sign-ups (password or Google) from one address in the last $minutes minutes. */
    public function countRecentSignups(string $ipAddress, int $minutes): int
    {
        $stmt = $this->db->prepare(
            "SELECT COUNT(*)
             FROM public.activity_logs
             WHERE action IN ('auth.timekeeper_registered', 'auth.google_timekeeper_registered')
               AND ip_address = :ip
               AND created_at > NOW() - (CAST(:minutes AS INTEGER) * INTERVAL '1 minute')"
        );
        $stmt->execute([':ip' => $ipAddress, ':minutes' => $minutes]);

        return (int) $stmt->fetchColumn();
    }

    public function list(array $filters, int $limit, int $offset): array
    {
        $where = ['1=1'];
        $params = [];

        if (!empty($filters['entity_type'])) {
            $where[] = 'al.entity_type = :entity_type';
            $params[':entity_type'] = $filters['entity_type'];
        }

        if (!empty($filters['entity_id'])) {
            $where[] = 'al.entity_id = :entity_id';
            $params[':entity_id'] = $filters['entity_id'];
        }

        if (!empty($filters['actor_user_id'])) {
            $where[] = 'al.actor_user_id = :actor_user_id';
            $params[':actor_user_id'] = $filters['actor_user_id'];
        }

        if (!empty($filters['action'])) {
            $where[] = "al.action ILIKE :action ESCAPE '\\'";
            $params[':action'] = '%' . PgHelper::escapeLike($filters['action']) . '%';
        }

        $whereSql = implode(' AND ', $where);

        $countStmt = $this->db->prepare("SELECT COUNT(*) FROM public.activity_logs al WHERE {$whereSql}");
        $countStmt->execute($params);
        $total = (int) $countStmt->fetchColumn();

        $sql = <<<SQL
            SELECT
                al.id,
                al.actor_user_id,
                u.full_name AS actor_full_name,
                u.username AS actor_username,
                u.role AS actor_role,
                al.action,
                al.entity_type,
                al.entity_id,
                al.summary,
                al.old_values,
                al.new_values,
                al.ip_address,
                al.created_at
            FROM public.activity_logs al
            LEFT JOIN public.users u ON u.id = al.actor_user_id
            WHERE {$whereSql}
            ORDER BY al.created_at DESC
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
                $items[] = [
                    'id' => (string) $row['id'],
                    'actor' => $row['actor_user_id'] !== null ? [
                        'id' => (string) $row['actor_user_id'],
                        'full_name' => (string) ($row['actor_full_name'] ?? ''),
                        'username' => (string) ($row['actor_username'] ?? ''),
                        'role' => (string) ($row['actor_role'] ?? ''),
                    ] : null,
                    'action' => (string) $row['action'],
                    'entity_type' => (string) $row['entity_type'],
                    'entity_id' => $row['entity_id'] !== null ? (string) $row['entity_id'] : null,
                    'summary' => (string) $row['summary'],
                    'old_values' => PgHelper::fromJsonb($row['old_values']),
                    'new_values' => PgHelper::fromJsonb($row['new_values']),
                    'ip_address' => $row['ip_address'] !== null ? (string) $row['ip_address'] : null,
                    'created_at' => (string) $row['created_at'],
                ];
            }
        }

        return [
            'items' => $items,
            'total' => $total,
        ];
    }
}
