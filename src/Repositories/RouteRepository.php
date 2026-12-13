<?php

declare(strict_types=1);

namespace App\Repositories;

use App\Core\PgHelper;
use PDO;

/**
 * Data access layer for public.routes, public.route_terminals, and public.route_segments.
 */
final class RouteRepository
{
    public function __construct(private readonly PDO $db)
    {
    }

    /**
     * @param array{is_active?: ?bool, search?: ?string} $filters
     * @return array{items: list<array<string, mixed>>, total: int}
     */
    public function list(array $filters, int $limit, int $offset): array
    {
        $where = ['1=1'];
        $params = [];

        if (isset($filters['is_active']) && is_bool($filters['is_active'])) {
            $where[] = 'r.is_active = :is_active';
            $params[':is_active'] = PgHelper::boolParam($filters['is_active']);
        }

        if (!empty($filters['search'])) {
            $where[] = "CONCAT_WS(' ', r.route_code, r.name, r.direction) ILIKE :search ESCAPE '\\'";
            $params[':search'] = '%' . PgHelper::escapeLike($filters['search']) . '%';
        }

        $whereSql = implode(' AND ', $where);

        $countStmt = $this->db->prepare("SELECT COUNT(*) FROM public.routes r WHERE {$whereSql}");
        $countStmt->execute($params);
        $total = (int) $countStmt->fetchColumn();

        $sql = <<<SQL
            SELECT
                r.id,
                r.route_code,
                r.name,
                r.direction,
                r.origin_terminal_id,
                ot.code AS origin_code,
                ot.name AS origin_name,
                r.destination_terminal_id,
                dt.code AS destination_code,
                dt.name AS destination_name,
                r.is_active,
                r.created_at,
                r.updated_at,
                (SELECT COUNT(*) FROM public.route_terminals rt WHERE rt.route_id = r.id) AS stop_count,
                (SELECT COUNT(*) FROM public.route_segments rs WHERE rs.route_id = r.id) AS segment_count,
                (SELECT COUNT(*) FROM public.route_segments rs WHERE rs.route_id = r.id AND rs.estimated_duration_minutes IS NOT NULL) AS configured_segment_count,
                (SELECT SUM(rs.estimated_duration_minutes) FROM public.route_segments rs WHERE rs.route_id = r.id) AS configured_duration_sum
            FROM public.routes r
            JOIN public.terminals ot ON ot.id = r.origin_terminal_id
            JOIN public.terminals dt ON dt.id = r.destination_terminal_id
            WHERE {$whereSql}
            ORDER BY r.is_active DESC, LOWER(r.route_code) ASC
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
                $items[] = $this->hydrateRouteSummary($row);
            }
        }

        return ['items' => $items, 'total' => $total];
    }

    /**
     * Finds a route by UUID including ordered stops and ordered segments.
     *
     * @return array<string, mixed>|null
     */
    public function findById(string $id, bool $withDetails = true): ?array
    {
        $sql = <<<'SQL'
            SELECT
                r.id,
                r.route_code,
                r.name,
                r.direction,
                r.origin_terminal_id,
                ot.code AS origin_code,
                ot.name AS origin_name,
                r.destination_terminal_id,
                dt.code AS destination_code,
                dt.name AS destination_name,
                r.is_active,
                r.created_at,
                r.updated_at,
                (SELECT COUNT(*) FROM public.route_terminals rt WHERE rt.route_id = r.id) AS stop_count,
                (SELECT COUNT(*) FROM public.route_segments rs WHERE rs.route_id = r.id) AS segment_count,
                (SELECT COUNT(*) FROM public.route_segments rs WHERE rs.route_id = r.id AND rs.estimated_duration_minutes IS NOT NULL) AS configured_segment_count,
                (SELECT SUM(rs.estimated_duration_minutes) FROM public.route_segments rs WHERE rs.route_id = r.id) AS configured_duration_sum
            FROM public.routes r
            JOIN public.terminals ot ON ot.id = r.origin_terminal_id
            JOIN public.terminals dt ON dt.id = r.destination_terminal_id
            WHERE r.id = :id
            LIMIT 1
        SQL;

        $stmt = $this->db->prepare($sql);
        $stmt->execute([':id' => $id]);
        $row = $stmt->fetch();

        if (!is_array($row)) {
            return null;
        }

        $route = $this->hydrateRouteSummary($row);
        if ($withDetails) {
            $route['stops'] = $this->getStops($id);
            $route['segments'] = $this->getSegments($id);
        }

        return $route;
    }

    /**
     * @return list<array<string, mixed>>
     */
    public function getStops(string $routeId): array
    {
        $sql = <<<'SQL'
            SELECT
                rt.id,
                rt.route_id,
                rt.terminal_id,
                rt.sequence_order,
                t.code AS terminal_code,
                t.name AS terminal_name,
                t.location AS terminal_location,
                t.is_active AS terminal_is_active
            FROM public.route_terminals rt
            JOIN public.terminals t ON t.id = rt.terminal_id
            WHERE rt.route_id = :route_id
            ORDER BY rt.sequence_order ASC
        SQL;

        $stmt = $this->db->prepare($sql);
        $stmt->execute([':route_id' => $routeId]);

        $stops = [];
        while ($row = $stmt->fetch()) {
            if (is_array($row)) {
                $stops[] = [
                    'id' => (string) $row['id'],
                    'sequence_order' => (int) $row['sequence_order'],
                    'terminal_id' => (string) $row['terminal_id'],
                    'terminal_code' => (string) $row['terminal_code'],
                    'terminal_name' => (string) $row['terminal_name'],
                    'terminal_location' => $row['terminal_location'] !== null ? (string) $row['terminal_location'] : null,
                    'terminal_is_active' => PgHelper::toBool($row['terminal_is_active']),
                ];
            }
        }

        return $stops;
    }

    /**
     * @return list<array<string, mixed>>
     */
    public function getSegments(string $routeId): array
    {
        $sql = <<<'SQL'
            SELECT
                rs.id,
                rs.route_id,
                rs.segment_order,
                rs.from_terminal_id,
                ft.code AS from_terminal_code,
                ft.name AS from_terminal_name,
                rs.to_terminal_id,
                tt.code AS to_terminal_code,
                tt.name AS to_terminal_name,
                rs.estimated_duration_minutes,
                rs.updated_at
            FROM public.route_segments rs
            JOIN public.terminals ft ON ft.id = rs.from_terminal_id
            JOIN public.terminals tt ON tt.id = rs.to_terminal_id
            WHERE rs.route_id = :route_id
            ORDER BY rs.segment_order ASC
        SQL;

        $stmt = $this->db->prepare($sql);
        $stmt->execute([':route_id' => $routeId]);

        $segments = [];
        while ($row = $stmt->fetch()) {
            if (is_array($row)) {
                $segments[] = [
                    'id' => (string) $row['id'],
                    'segment_order' => (int) $row['segment_order'],
                    'from_terminal_id' => (string) $row['from_terminal_id'],
                    'from_terminal_code' => (string) $row['from_terminal_code'],
                    'from_terminal_name' => (string) $row['from_terminal_name'],
                    'to_terminal_id' => (string) $row['to_terminal_id'],
                    'to_terminal_code' => (string) $row['to_terminal_code'],
                    'to_terminal_name' => (string) $row['to_terminal_name'],
                    'estimated_duration_minutes' => $row['estimated_duration_minutes'] !== null
                        ? (int) $row['estimated_duration_minutes']
                        : null,
                    'updated_at' => (string) $row['updated_at'],
                ];
            }
        }

        return $segments;
    }

    /**
     * @param array{
     *     route_code: string,
     *     name: string,
     *     direction: string,
     *     origin_terminal_id: string,
     *     destination_terminal_id: string,
     *     is_active: bool
     * } $data
     */
    public function insertRoute(array $data): string
    {
        $sql = <<<'SQL'
            INSERT INTO public.routes (
                route_code,
                name,
                direction,
                origin_terminal_id,
                destination_terminal_id,
                is_active
            )
            VALUES (
                :route_code,
                :name,
                :direction,
                :origin_terminal_id,
                :destination_terminal_id,
                :is_active
            )
            RETURNING id
        SQL;

        $stmt = $this->db->prepare($sql);
        $stmt->execute([
            ':route_code' => strtoupper($data['route_code']),
            ':name' => $data['name'],
            ':direction' => $data['direction'],
            ':origin_terminal_id' => $data['origin_terminal_id'],
            ':destination_terminal_id' => $data['destination_terminal_id'],
            ':is_active' => PgHelper::boolParam($data['is_active']),
        ]);

        return (string) $stmt->fetchColumn();
    }

    /**
     * @param array{
     *     route_code: string,
     *     name: string,
     *     direction: string,
     *     origin_terminal_id: string,
     *     destination_terminal_id: string,
     *     is_active: bool
     * } $data
     */
    public function updateRoute(string $id, array $data): bool
    {
        $sql = <<<'SQL'
            UPDATE public.routes
            SET route_code = :route_code,
                name = :name,
                direction = :direction,
                origin_terminal_id = :origin_terminal_id,
                destination_terminal_id = :destination_terminal_id,
                is_active = :is_active
            WHERE id = :id
        SQL;

        $stmt = $this->db->prepare($sql);
        $stmt->execute([
            ':id' => $id,
            ':route_code' => strtoupper($data['route_code']),
            ':name' => $data['name'],
            ':direction' => $data['direction'],
            ':origin_terminal_id' => $data['origin_terminal_id'],
            ':destination_terminal_id' => $data['destination_terminal_id'],
            ':is_active' => PgHelper::boolParam($data['is_active']),
        ]);

        return $stmt->rowCount() > 0;
    }

    public function updateEndpoints(string $id, string $originTerminalId, string $destinationTerminalId): void
    {
        $sql = <<<'SQL'
            UPDATE public.routes
            SET origin_terminal_id = :origin_terminal_id,
                destination_terminal_id = :destination_terminal_id
            WHERE id = :id
        SQL;

        $stmt = $this->db->prepare($sql);
        $stmt->execute([
            ':id' => $id,
            ':origin_terminal_id' => $originTerminalId,
            ':destination_terminal_id' => $destinationTerminalId,
        ]);
    }

    public function updateActiveStatus(string $id, bool $isActive): bool
    {
        $stmt = $this->db->prepare('UPDATE public.routes SET is_active = :is_active WHERE id = :id');
        $stmt->execute([
            ':id' => $id,
            ':is_active' => PgHelper::boolParam($isActive),
        ]);

        return $stmt->rowCount() > 0;
    }

    /**
     * Replaces all ordered stops and adjacent segments for a route inside a transaction.
     *
     * @param list<string> $orderedTerminalIds
     * @param list<?int> $segmentDurations
     */
    public function replaceStopsAndSegments(string $routeId, array $orderedTerminalIds, array $segmentDurations): void
    {
        $this->db->prepare('DELETE FROM public.route_segments WHERE route_id = :route_id')
            ->execute([':route_id' => $routeId]);
        $this->db->prepare('DELETE FROM public.route_terminals WHERE route_id = :route_id')
            ->execute([':route_id' => $routeId]);

        $stopStmt = $this->db->prepare(
            'INSERT INTO public.route_terminals (route_id, terminal_id, sequence_order) VALUES (:route_id, :terminal_id, :sequence_order)'
        );

        foreach ($orderedTerminalIds as $index => $terminalId) {
            $stopStmt->execute([
                ':route_id' => $routeId,
                ':terminal_id' => $terminalId,
                ':sequence_order' => $index + 1,
            ]);
        }

        $segStmt = $this->db->prepare(
            'INSERT INTO public.route_segments (route_id, from_terminal_id, to_terminal_id, segment_order, estimated_duration_minutes)
             VALUES (:route_id, :from_terminal_id, :to_terminal_id, :segment_order, :estimated_duration_minutes)'
        );

        $count = count($orderedTerminalIds);
        for ($i = 0; $i < $count - 1; $i++) {
            $duration = $segmentDurations[$i] ?? null;
            $segStmt->bindValue(':route_id', $routeId);
            $segStmt->bindValue(':from_terminal_id', $orderedTerminalIds[$i]);
            $segStmt->bindValue(':to_terminal_id', $orderedTerminalIds[$i + 1]);
            $segStmt->bindValue(':segment_order', $i + 1, PDO::PARAM_INT);
            if ($duration === null) {
                $segStmt->bindValue(':estimated_duration_minutes', null, PDO::PARAM_NULL);
            } else {
                $segStmt->bindValue(':estimated_duration_minutes', $duration, PDO::PARAM_INT);
            }
            $segStmt->execute();
        }
    }

    public function updateSegmentDuration(string $routeId, string $segmentId, ?int $durationMinutes): bool
    {
        $sql = <<<'SQL'
            UPDATE public.route_segments
            SET estimated_duration_minutes = :duration
            WHERE id = :segment_id AND route_id = :route_id
        SQL;

        $stmt = $this->db->prepare($sql);
        $stmt->bindValue(':segment_id', $segmentId);
        $stmt->bindValue(':route_id', $routeId);
        if ($durationMinutes === null) {
            $stmt->bindValue(':duration', null, PDO::PARAM_NULL);
        } else {
            $stmt->bindValue(':duration', $durationMinutes, PDO::PARAM_INT);
        }
        $stmt->execute();

        return $stmt->rowCount() > 0;
    }

    public function updateSegmentDurationByOrder(string $routeId, int $segmentOrder, ?int $durationMinutes): bool
    {
        $sql = <<<'SQL'
            UPDATE public.route_segments
            SET estimated_duration_minutes = :duration
            WHERE route_id = :route_id AND segment_order = :segment_order
        SQL;

        $stmt = $this->db->prepare($sql);
        $stmt->bindValue(':route_id', $routeId);
        $stmt->bindValue(':segment_order', $segmentOrder, PDO::PARAM_INT);
        if ($durationMinutes === null) {
            $stmt->bindValue(':duration', null, PDO::PARAM_NULL);
        } else {
            $stmt->bindValue(':duration', $durationMinutes, PDO::PARAM_INT);
        }
        $stmt->execute();

        return $stmt->rowCount() > 0;
    }

    /**
     * @param array<string, mixed> $row
     * @return array<string, mixed>
     */
    private function hydrateRouteSummary(array $row): array
    {
        $segmentCount = (int) $row['segment_count'];
        $configuredCount = (int) $row['configured_segment_count'];
        $allConfigured = $segmentCount > 0 && $configuredCount === $segmentCount;

        return [
            'id' => (string) $row['id'],
            'route_code' => (string) $row['route_code'],
            'name' => (string) $row['name'],
            'direction' => (string) $row['direction'],
            'origin_terminal' => [
                'id' => (string) $row['origin_terminal_id'],
                'code' => (string) $row['origin_code'],
                'name' => (string) $row['origin_name'],
            ],
            'destination_terminal' => [
                'id' => (string) $row['destination_terminal_id'],
                'code' => (string) $row['destination_code'],
                'name' => (string) $row['destination_name'],
            ],
            'stop_count' => (int) $row['stop_count'],
            'segment_count' => $segmentCount,
            'configured_segment_count' => $configuredCount,
            'all_durations_configured' => $allConfigured,
            'total_estimated_duration_minutes' => $allConfigured && $row['configured_duration_sum'] !== null
                ? (int) $row['configured_duration_sum']
                : null,
            'is_active' => PgHelper::toBool($row['is_active']),
            'created_at' => (string) $row['created_at'],
            'updated_at' => (string) $row['updated_at'],
        ];
    }
}
