<?php

declare(strict_types=1);

namespace App\Repositories;

use App\Core\PgHelper;
use PDO;

/**
 * Data access layer for public.tracking_updates (checkpoint Arrival / Departure logs).
 */
final class TrackingUpdateRepository
{
    public function __construct(private readonly PDO $db)
    {
    }

    /**
     * Lists all tracking updates for a trip in route-checkpoint order.
     *
     * @return list<array<string, mixed>>
     */
    public function listByTripId(string $tripId): array
    {
        $sql = <<<'SQL'
            SELECT
                tu.id,
                tu.trip_id,
                tr.trip_code,
                tu.terminal_id,
                term.code AS terminal_code,
                term.name AS terminal_name,
                rt.sequence_order,
                tu.event_type,
                tu.event_time,
                tu.recorded_at,
                tu.is_delayed_submission,
                tu.delay_reason,
                tu.recorded_by,
                u.full_name AS recorded_by_name,
                u.username AS recorded_by_username,
                tu.has_been_corrected,
                tu.created_at,
                tu.updated_at
            FROM public.tracking_updates tu
            JOIN public.trips tr ON tr.id = tu.trip_id
            JOIN public.terminals term ON term.id = tu.terminal_id
            LEFT JOIN public.route_terminals rt
                ON rt.route_id = tr.route_id AND rt.terminal_id = tu.terminal_id
            JOIN public.users u ON u.id = tu.recorded_by
            WHERE tu.trip_id = :trip_id
            ORDER BY
                COALESCE(rt.sequence_order, 0) ASC,
                CASE tu.event_type WHEN 'arrival' THEN 1 ELSE 2 END ASC,
                tu.event_time ASC
        SQL;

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
    public function findById(string $id): ?array
    {
        $sql = <<<'SQL'
            SELECT
                tu.id,
                tu.trip_id,
                tr.trip_code,
                tu.terminal_id,
                term.code AS terminal_code,
                term.name AS terminal_name,
                rt.sequence_order,
                tu.event_type,
                tu.event_time,
                tu.recorded_at,
                tu.is_delayed_submission,
                tu.delay_reason,
                tu.recorded_by,
                u.full_name AS recorded_by_name,
                u.username AS recorded_by_username,
                tu.has_been_corrected,
                tu.created_at,
                tu.updated_at
            FROM public.tracking_updates tu
            JOIN public.trips tr ON tr.id = tu.trip_id
            JOIN public.terminals term ON term.id = tu.terminal_id
            LEFT JOIN public.route_terminals rt
                ON rt.route_id = tr.route_id AND rt.terminal_id = tu.terminal_id
            JOIN public.users u ON u.id = tu.recorded_by
            WHERE tu.id = :id
            LIMIT 1
        SQL;

        $stmt = $this->db->prepare($sql);
        $stmt->execute([':id' => $id]);
        $row = $stmt->fetch();

        return is_array($row) ? $this->hydrate($row) : null;
    }

    /**
     * @return array<string, mixed>|null
     */
    public function findByTripTerminalAndType(string $tripId, string $terminalId, string $eventType): ?array
    {
        $sql = <<<'SQL'
            SELECT id
            FROM public.tracking_updates
            WHERE trip_id = :trip_id
              AND terminal_id = :terminal_id
              AND event_type = :event_type
            LIMIT 1
        SQL;

        $stmt = $this->db->prepare($sql);
        $stmt->execute([
            ':trip_id' => $tripId,
            ':terminal_id' => $terminalId,
            ':event_type' => $eventType,
        ]);

        $id = $stmt->fetchColumn();
        return is_string($id) && $id !== '' ? $this->findById($id) : null;
    }

    /**
     * Returns the furthest-along checkpoint update recorded for a trip.
     *
     * @return array<string, mixed>|null
     */
    public function findFurthestForTrip(string $tripId): ?array
    {
        $sql = <<<'SQL'
            SELECT tu.id
            FROM public.tracking_updates tu
            JOIN public.trips tr ON tr.id = tu.trip_id
            LEFT JOIN public.route_terminals rt
                ON rt.route_id = tr.route_id AND rt.terminal_id = tu.terminal_id
            WHERE tu.trip_id = :trip_id
            ORDER BY
                COALESCE(rt.sequence_order, 0) DESC,
                CASE tu.event_type WHEN 'departure' THEN 2 ELSE 1 END DESC,
                tu.event_time DESC
            LIMIT 1
        SQL;

        $stmt = $this->db->prepare($sql);
        $stmt->execute([':trip_id' => $tripId]);
        $id = $stmt->fetchColumn();

        return is_string($id) && $id !== '' ? $this->findById($id) : null;
    }

    /**
     * @param array{
     *     trip_id: string,
     *     terminal_id: string,
     *     event_type: string,
     *     event_time: string,
     *     is_delayed_submission: bool,
     *     delay_reason: ?string,
     *     recorded_by: string
     * } $data
     * @return array<string, mixed>
     */
    public function create(array $data): array
    {
        $sql = <<<'SQL'
            INSERT INTO public.tracking_updates (
                trip_id,
                terminal_id,
                event_type,
                event_time,
                is_delayed_submission,
                delay_reason,
                recorded_by
            )
            VALUES (
                :trip_id,
                :terminal_id,
                :event_type,
                CAST(:event_time AS TIMESTAMPTZ),
                :is_delayed_submission,
                :delay_reason,
                :recorded_by
            )
            RETURNING id
        SQL;

        $stmt = $this->db->prepare($sql);
        $stmt->execute([
            ':trip_id' => $data['trip_id'],
            ':terminal_id' => $data['terminal_id'],
            ':event_type' => $data['event_type'],
            ':event_time' => $data['event_time'],
            ':is_delayed_submission' => PgHelper::boolParam($data['is_delayed_submission']),
            ':delay_reason' => $data['delay_reason'],
            ':recorded_by' => $data['recorded_by'],
        ]);

        return $this->findById((string) $stmt->fetchColumn()) ?? [];
    }

    /**
     * Applies an audited correction to an existing tracking update.
     *
     * @param array{
     *     event_time: string,
     *     is_delayed_submission: bool,
     *     delay_reason: ?string
     * } $data
     * @return array<string, mixed>|null
     */
    public function applyCorrection(string $id, array $data): ?array
    {
        $sql = <<<'SQL'
            UPDATE public.tracking_updates
            SET event_time = CAST(:event_time AS TIMESTAMPTZ),
                is_delayed_submission = :is_delayed_submission,
                delay_reason = :delay_reason,
                has_been_corrected = true
            WHERE id = :id
            RETURNING id
        SQL;

        $stmt = $this->db->prepare($sql);
        $stmt->execute([
            ':id' => $id,
            ':event_time' => $data['event_time'],
            ':is_delayed_submission' => PgHelper::boolParam($data['is_delayed_submission']),
            ':delay_reason' => $data['delay_reason'],
        ]);

        if ($stmt->fetchColumn() === false) {
            return null;
        }

        return $this->findById($id);
    }

    /**
     * Lists trips passing through a specific terminal on an operating_date,
     * enriched with this terminal's sequence order and recorded arrival/departure.
     *
     * @return list<array<string, mixed>>
     */
    public function listTerminalQueue(string $terminalId, string $operatingDate, ?string $statusFilter = null): array
    {
        $where = [
            'rt.terminal_id = :terminal_id',
            'dd.operating_date = :operating_date',
        ];
        $params = [
            ':terminal_id' => $terminalId,
            ':operating_date' => $operatingDate,
        ];

        if ($statusFilter !== null && $statusFilter !== '') {
            $where[] = 't.status = :status';
            $params[':status'] = $statusFilter;
        }

        $whereSql = implode(' AND ', $where);

        $sql = <<<SQL
            SELECT
                t.id AS trip_id,
                t.trip_code,
                dd.operating_date,
                t.status,
                t.scheduled_departure,
                t.expected_arrival,
                t.actual_departure,
                t.actual_arrival,
                b.id AS bus_id,
                b.bus_number,
                b.plate_number,
                b.bus_type,
                r.id AS route_id,
                r.route_code,
                r.name AS route_name,
                r.direction AS route_direction,
                rt.sequence_order,
                (SELECT MAX(rt2.sequence_order) FROM public.route_terminals rt2 WHERE rt2.route_id = t.route_id) AS max_sequence_order,
                lt.name AS latest_terminal_name,
                arr.id AS arrival_update_id,
                arr.event_time AS arrival_event_time,
                arr.recorded_at AS arrival_recorded_at,
                arr.is_delayed_submission AS arrival_is_delayed,
                arr.has_been_corrected AS arrival_corrected,
                dep.id AS departure_update_id,
                dep.event_time AS departure_event_time,
                dep.recorded_at AS departure_recorded_at,
                dep.is_delayed_submission AS departure_is_delayed,
                dep.has_been_corrected AS departure_corrected,
                (SELECT COUNT(*) FROM public.delay_reports dr WHERE dr.trip_id = t.id AND dr.status = 'active') AS active_delay_count,
                prev_t.name AS previous_terminal_name,
                (
                    SELECT MAX(o.actual_arrival)
                    FROM public.trips o
                    WHERE o.daily_dispatch_id = t.daily_dispatch_id
                      AND o.id <> t.id
                      AND o.status = 'completed'
                      AND o.scheduled_departure < t.scheduled_departure
                ) AS bus_arrived_at,
                (
                    SELECT 1 + COUNT(*)
                    FROM public.trips o
                    WHERE o.daily_dispatch_id = t.daily_dispatch_id
                      AND o.id <> t.id
                      AND o.status <> 'cancelled'
                      AND o.scheduled_departure < t.scheduled_departure
                ) AS shift_leg,
                (
                    SELECT pu.event_time
                    FROM public.tracking_updates pu
                    WHERE pu.trip_id = t.id
                      AND pu.terminal_id = prev_rt.terminal_id
                      AND pu.event_type = 'departure'
                    LIMIT 1
                ) AS previous_departure_time
            FROM public.trips t
            JOIN public.daily_dispatches dd ON dd.id = t.daily_dispatch_id
            JOIN public.buses b ON b.id = dd.bus_id
            JOIN public.routes r ON r.id = t.route_id
            JOIN public.route_terminals rt ON rt.route_id = t.route_id
            LEFT JOIN public.terminals lt ON lt.id = t.latest_terminal_id
            LEFT JOIN public.route_terminals prev_rt
                ON prev_rt.route_id = t.route_id AND prev_rt.sequence_order = rt.sequence_order - 1
            LEFT JOIN public.terminals prev_t ON prev_t.id = prev_rt.terminal_id
            LEFT JOIN public.tracking_updates arr
                ON arr.trip_id = t.id AND arr.terminal_id = rt.terminal_id AND arr.event_type = 'arrival'
            LEFT JOIN public.tracking_updates dep
                ON dep.trip_id = t.id AND dep.terminal_id = rt.terminal_id AND dep.event_type = 'departure'
            WHERE {$whereSql}
            ORDER BY t.scheduled_departure ASC
        SQL;

        $stmt = $this->db->prepare($sql);
        $stmt->execute($params);

        $items = [];
        while ($row = $stmt->fetch()) {
            if (!is_array($row)) {
                continue;
            }

            $seq = (int) $row['sequence_order'];
            $maxSeq = (int) $row['max_sequence_order'];
            $isOrigin = $seq === 1;
            $isDestination = $seq === $maxSeq;
            $hasArrival = $row['arrival_update_id'] !== null;
            $hasDeparture = $row['departure_update_id'] !== null;
            $isTerminalState = in_array((string) $row['status'], ['completed', 'cancelled'], true);
            // The bus must have left the previous checkpoint before it can arrive here.
            $previousDeparted = $isOrigin || $row['previous_departure_time'] !== null;

            $allowedActions = [];
            if (!$isTerminalState) {
                if (!$isOrigin && !$hasArrival && $previousDeparted) {
                    $allowedActions[] = 'arrival';
                }
                if (!$isDestination && !$hasDeparture && ($isOrigin || $hasArrival)) {
                    $allowedActions[] = 'departure';
                }
                $allowedActions[] = 'delay_report';
            }

            $items[] = [
                'trip_id' => (string) $row['trip_id'],
                'trip_code' => (string) $row['trip_code'],
                'operating_date' => (string) $row['operating_date'],
                'status' => (string) $row['status'],
                'scheduled_departure' => (string) $row['scheduled_departure'],
                'expected_arrival' => $row['expected_arrival'] !== null ? (string) $row['expected_arrival'] : null,
                'actual_departure' => $row['actual_departure'] !== null ? (string) $row['actual_departure'] : null,
                'actual_arrival' => $row['actual_arrival'] !== null ? (string) $row['actual_arrival'] : null,
                'bus' => [
                    'id' => (string) $row['bus_id'],
                    'bus_number' => (string) $row['bus_number'],
                    'plate_number' => (string) $row['plate_number'],
                    'bus_type' => (string) $row['bus_type'],
                ],
                'route' => [
                    'id' => (string) $row['route_id'],
                    'route_code' => (string) $row['route_code'],
                    'name' => (string) $row['route_name'],
                    'direction' => (string) $row['route_direction'],
                ],
                'checkpoint' => [
                    'sequence_order' => $seq,
                    'max_sequence_order' => $maxSeq,
                    'is_origin' => $isOrigin,
                    'is_destination' => $isDestination,
                ],
                'latest_terminal_name' => $row['latest_terminal_name'] !== null ? (string) $row['latest_terminal_name'] : null,
                'recorded_arrival' => $hasArrival ? [
                    'id' => (string) $row['arrival_update_id'],
                    'event_time' => (string) $row['arrival_event_time'],
                    'recorded_at' => (string) $row['arrival_recorded_at'],
                    'is_delayed_submission' => PgHelper::toBool($row['arrival_is_delayed']),
                    'has_been_corrected' => PgHelper::toBool($row['arrival_corrected']),
                ] : null,
                'recorded_departure' => $hasDeparture ? [
                    'id' => (string) $row['departure_update_id'],
                    'event_time' => (string) $row['departure_event_time'],
                    'recorded_at' => (string) $row['departure_recorded_at'],
                    'is_delayed_submission' => PgHelper::toBool($row['departure_is_delayed']),
                    'has_been_corrected' => PgHelper::toBool($row['departure_corrected']),
                ] : null,
                'active_delay_count' => (int) ($row['active_delay_count'] ?? 0),
                'previous_checkpoint' => $isOrigin ? null : [
                    'terminal_name' => $row['previous_terminal_name'] !== null ? (string) $row['previous_terminal_name'] : null,
                    'departed' => $previousDeparted,
                    'departure_time' => $row['previous_departure_time'] !== null ? (string) $row['previous_departure_time'] : null,
                ],
                'allowed_actions' => $allowedActions,
                // Trip back: when the bus came in on its earlier trip (it is already at this terminal
                // and may leave right away).
                'bus_arrived_at' => $isOrigin && $row['bus_arrived_at'] !== null ? (string) $row['bus_arrived_at'] : null,
                // 1 = the bus's trip out, 2 = its trip back (last trip of the day; one round trip per bus).
                'shift_leg' => min(2, (int) ($row['shift_leg'] ?? 1)),
            ];
        }

        return $items;
    }

    /**
     * Lists delayed tracking submissions for Admin oversight.
     *
     * @param array{terminal_id?: ?string, operating_date?: ?string} $filters
     * @return array{items: list<array<string, mixed>>, total: int}
     */
    public function listDelayedSubmissions(array $filters, int $limit, int $offset): array
    {
        $where = ['tu.is_delayed_submission = true'];
        $params = [];

        if (!empty($filters['terminal_id'])) {
            $where[] = 'tu.terminal_id = :terminal_id';
            $params[':terminal_id'] = $filters['terminal_id'];
        }

        if (!empty($filters['operating_date'])) {
            $where[] = 'dd.operating_date = :operating_date';
            $params[':operating_date'] = $filters['operating_date'];
        }

        $whereSql = implode(' AND ', $where);

        $countSql = <<<SQL
            SELECT COUNT(*)
            FROM public.tracking_updates tu
            JOIN public.trips tr ON tr.id = tu.trip_id
            JOIN public.daily_dispatches dd ON dd.id = tr.daily_dispatch_id
            WHERE {$whereSql}
        SQL;

        $countStmt = $this->db->prepare($countSql);
        $countStmt->execute($params);
        $total = (int) $countStmt->fetchColumn();

        $sql = <<<SQL
            SELECT
                tu.id,
                tu.trip_id,
                tr.trip_code,
                tu.terminal_id,
                term.code AS terminal_code,
                term.name AS terminal_name,
                rt.sequence_order,
                tu.event_type,
                tu.event_time,
                tu.recorded_at,
                tu.is_delayed_submission,
                tu.delay_reason,
                tu.recorded_by,
                u.full_name AS recorded_by_name,
                u.username AS recorded_by_username,
                tu.has_been_corrected,
                tu.created_at,
                tu.updated_at
            FROM public.tracking_updates tu
            JOIN public.trips tr ON tr.id = tu.trip_id
            JOIN public.daily_dispatches dd ON dd.id = tr.daily_dispatch_id
            JOIN public.terminals term ON term.id = tu.terminal_id
            LEFT JOIN public.route_terminals rt
                ON rt.route_id = tr.route_id AND rt.terminal_id = tu.terminal_id
            JOIN public.users u ON u.id = tu.recorded_by
            WHERE {$whereSql}
            ORDER BY tu.recorded_at DESC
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
     * @param array<string, mixed> $row
     * @return array<string, mixed>
     */
    /**
     * Number of correction requests / revisions that reference a tracking update.
     * Such updates have an audit history and are not removed by an undo.
     */
    public function countHistory(string $id): int
    {
        $sql = <<<'SQL'
            SELECT
                (SELECT COUNT(*) FROM public.tracking_correction_requests WHERE tracking_update_id = :id1)
              + (SELECT COUNT(*) FROM public.tracking_update_revisions WHERE tracking_update_id = :id2)
        SQL;
        $stmt = $this->db->prepare($sql);
        $stmt->execute([':id1' => $id, ':id2' => $id]);

        return (int) $stmt->fetchColumn();
    }

    public function delete(string $id): bool
    {
        $stmt = $this->db->prepare('DELETE FROM public.tracking_updates WHERE id = :id RETURNING id');
        $stmt->execute([':id' => $id]);

        return $stmt->fetchColumn() !== false;
    }

    private function hydrate(array $row): array
    {
        return [
            'id' => (string) $row['id'],
            'trip_id' => (string) $row['trip_id'],
            'trip_code' => (string) $row['trip_code'],
            'terminal_id' => (string) $row['terminal_id'],
            'terminal_code' => (string) $row['terminal_code'],
            'terminal_name' => (string) $row['terminal_name'],
            'sequence_order' => $row['sequence_order'] !== null ? (int) $row['sequence_order'] : 0,
            'event_type' => (string) $row['event_type'],
            'event_time' => (string) $row['event_time'],
            'recorded_at' => (string) $row['recorded_at'],
            'is_delayed_submission' => PgHelper::toBool($row['is_delayed_submission']),
            'delay_reason' => $row['delay_reason'] !== null ? (string) $row['delay_reason'] : null,
            'recorded_by' => [
                'id' => (string) $row['recorded_by'],
                'full_name' => (string) $row['recorded_by_name'],
                'username' => (string) $row['recorded_by_username'],
            ],
            'has_been_corrected' => PgHelper::toBool($row['has_been_corrected']),
            'created_at' => (string) $row['created_at'],
            'updated_at' => (string) $row['updated_at'],
        ];
    }
}
