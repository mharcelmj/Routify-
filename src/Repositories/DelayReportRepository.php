<?php

declare(strict_types=1);

namespace App\Repositories;

use PDO;

/**
 * Data access layer for public.delay_reports.
 */
final class DelayReportRepository
{
    public function __construct(private readonly PDO $db)
    {
    }

    /**
     * @param array{
     *     trip_id: string,
     *     terminal_id: ?string,
     *     reported_by: string,
     *     estimated_delay_minutes: ?int,
     *     reason: string
     * } $data
     * @return array<string, mixed>
     */
    public function create(array $data): array
    {
        $sql = <<<'SQL'
            INSERT INTO public.delay_reports (
                trip_id,
                terminal_id,
                reported_by,
                estimated_delay_minutes,
                reason,
                status
            )
            VALUES (
                :trip_id,
                :terminal_id,
                :reported_by,
                :estimated_delay_minutes,
                :reason,
                'active'
            )
            RETURNING id
        SQL;

        $stmt = $this->db->prepare($sql);
        $stmt->bindValue(':trip_id', $data['trip_id']);
        $stmt->bindValue(':terminal_id', $data['terminal_id']);
        $stmt->bindValue(':reported_by', $data['reported_by']);
        if ($data['estimated_delay_minutes'] === null) {
            $stmt->bindValue(':estimated_delay_minutes', null, PDO::PARAM_NULL);
        } else {
            $stmt->bindValue(':estimated_delay_minutes', $data['estimated_delay_minutes'], PDO::PARAM_INT);
        }
        $stmt->bindValue(':reason', $data['reason']);
        $stmt->execute();

        return $this->findById((string) $stmt->fetchColumn()) ?? [];
    }

    /**
     * @return array<string, mixed>|null
     */
    public function findById(string $id): ?array
    {
        $sql = $this->baseSelectSql() . ' WHERE dr.id = :id LIMIT 1';
        $stmt = $this->db->prepare($sql);
        $stmt->execute([':id' => $id]);
        $row = $stmt->fetch();

        return is_array($row) ? $this->hydrate($row) : null;
    }

    /**
     * @param array{
     *     trip_id?: ?string,
     *     terminal_id?: ?string,
     *     status?: ?string
     * } $filters
     * @return array{items: list<array<string, mixed>>, total: int}
     */
    public function list(array $filters, int $limit, int $offset): array
    {
        $where = ['1=1'];
        $params = [];

        if (!empty($filters['trip_id'])) {
            $where[] = 'dr.trip_id = :trip_id';
            $params[':trip_id'] = $filters['trip_id'];
        }

        if (!empty($filters['terminal_id'])) {
            $where[] = 'dr.terminal_id = :terminal_id';
            $params[':terminal_id'] = $filters['terminal_id'];
        }

        if (!empty($filters['status'])) {
            $where[] = 'dr.status = :status';
            $params[':status'] = $filters['status'];
        }

        $whereSql = implode(' AND ', $where);

        $countStmt = $this->db->prepare("SELECT COUNT(*) FROM public.delay_reports dr WHERE {$whereSql}");
        $countStmt->execute($params);
        $total = (int) $countStmt->fetchColumn();

        $sql = $this->baseSelectSql() . <<<SQL
            WHERE {$whereSql}
            ORDER BY
                CASE dr.status WHEN 'active' THEN 1 ELSE 2 END ASC,
                dr.reported_at DESC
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
     * @return list<array<string, mixed>>
     */
    public function listByTripId(string $tripId): array
    {
        $sql = $this->baseSelectSql() . ' WHERE dr.trip_id = :trip_id ORDER BY dr.reported_at DESC';
        $stmt = $this->db->prepare($sql);
        $stmt->execute([':trip_id' => $tripId]);

        $items = [];
        while ($row = $stmt->fetch()) {
            if (is_array($row)) {
                $items[] = $this->hydrate($row);
            }
        }

        return $items;
    }

    /**
     * @return array<string, mixed>|null
     */
    public function resolve(string $id, string $resolvedBy): ?array
    {
        $sql = <<<'SQL'
            UPDATE public.delay_reports
            SET status = 'resolved',
                resolved_at = NOW(),
                resolved_by = :resolved_by
            WHERE id = :id AND status = 'active'
            RETURNING id
        SQL;

        $stmt = $this->db->prepare($sql);
        $stmt->execute([
            ':id' => $id,
            ':resolved_by' => $resolvedBy,
        ]);

        if ($stmt->fetchColumn() === false) {
            return null;
        }

        return $this->findById($id);
    }

    public function resolveAllActiveForTrip(string $tripId, string $resolvedBy): int
    {
        $sql = <<<'SQL'
            UPDATE public.delay_reports
            SET status = 'resolved',
                resolved_at = NOW(),
                resolved_by = :resolved_by
            WHERE trip_id = :trip_id AND status = 'active'
        SQL;

        $stmt = $this->db->prepare($sql);
        $stmt->execute([
            ':trip_id' => $tripId,
            ':resolved_by' => $resolvedBy,
        ]);

        return $stmt->rowCount();
    }

    public function countActiveForTrip(string $tripId): int
    {
        $stmt = $this->db->prepare("SELECT COUNT(*) FROM public.delay_reports WHERE trip_id = :trip_id AND status = 'active'");
        $stmt->execute([':trip_id' => $tripId]);

        return (int) $stmt->fetchColumn();
    }

    public function getActiveDelayMinutesForTrip(string $tripId): int
    {
        $stmt = $this->db->prepare(
            "SELECT COALESCE(MAX(estimated_delay_minutes), 0) FROM public.delay_reports WHERE trip_id = :trip_id AND status = 'active'"
        );
        $stmt->execute([':trip_id' => $tripId]);

        return (int) $stmt->fetchColumn();
    }

    private function baseSelectSql(): string
    {
        return <<<'SQL'
            SELECT
                dr.id,
                dr.trip_id,
                tr.trip_code,
                tr.status AS trip_status,
                dr.terminal_id,
                term.code AS terminal_code,
                term.name AS terminal_name,
                dr.reported_by,
                rep_u.full_name AS reported_by_name,
                rep_u.username AS reported_by_username,
                dr.estimated_delay_minutes,
                dr.reason,
                dr.status,
                dr.reported_at,
                dr.resolved_at,
                dr.resolved_by,
                res_u.full_name AS resolved_by_name,
                dr.created_at,
                dr.updated_at
            FROM public.delay_reports dr
            JOIN public.trips tr ON tr.id = dr.trip_id
            LEFT JOIN public.terminals term ON term.id = dr.terminal_id
            JOIN public.users rep_u ON rep_u.id = dr.reported_by
            LEFT JOIN public.users res_u ON res_u.id = dr.resolved_by
        SQL;
    }

    /**
     * @param array<string, mixed> $row
     * @return array<string, mixed>
     */
    private function hydrate(array $row): array
    {
        return [
            'id' => (string) $row['id'],
            'trip' => [
                'id' => (string) $row['trip_id'],
                'trip_code' => (string) $row['trip_code'],
                'status' => (string) $row['trip_status'],
            ],
            'terminal' => $row['terminal_id'] !== null ? [
                'id' => (string) $row['terminal_id'],
                'code' => (string) $row['terminal_code'],
                'name' => (string) $row['terminal_name'],
            ] : null,
            'estimated_delay_minutes' => $row['estimated_delay_minutes'] !== null
                ? (int) $row['estimated_delay_minutes']
                : null,
            'reason' => (string) $row['reason'],
            'status' => (string) $row['status'],
            'reported_by' => [
                'id' => (string) $row['reported_by'],
                'full_name' => (string) $row['reported_by_name'],
                'username' => (string) $row['reported_by_username'],
            ],
            'reported_at' => (string) $row['reported_at'],
            'resolved_by' => $row['resolved_by'] !== null ? [
                'id' => (string) $row['resolved_by'],
                'full_name' => (string) ($row['resolved_by_name'] ?? ''),
            ] : null,
            'resolved_at' => $row['resolved_at'] !== null ? (string) $row['resolved_at'] : null,
            'created_at' => (string) $row['created_at'],
            'updated_at' => (string) $row['updated_at'],
        ];
    }
}
