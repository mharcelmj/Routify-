<?php

declare(strict_types=1);

namespace App\Repositories;

use App\Core\PgHelper;
use PDO;

/**
 * Maintains the denormalized public.public_tracking_feed projection table
 * (the ONLY table exposed to Supabase Realtime and public read-only commuters).
 */
final class PublicTrackingFeedRepository
{
    /**
     * Read-only lookup of the bus plate number for a feed row. Plate numbers are printed on
     * the bus itself, so they are public-safe and let passengers identify their bus.
     * The feed table (and therefore Realtime payloads) is unchanged; clients keep the plate
     * from the REST response when merging Realtime rows.
     */
    private const PLATE_NUMBER_SQL = '(SELECT b.plate_number FROM public.trips t'
        . ' JOIN public.daily_dispatches dd ON dd.id = t.daily_dispatch_id'
        . ' JOIN public.buses b ON b.id = dd.bus_id'
        . ' WHERE t.id = f.trip_id) AS plate_number';

    /**
     * Which leg of the bus's round trip this is: 1 = the trip out from its starting terminal,
     * 2 = the trip back (its last trip of the day). Cancelled legs are not counted.
     */
    private const SHIFT_LEG_SQL = '(SELECT 1 + COUNT(*) FROM public.trips me'
        . ' JOIN public.trips o ON o.daily_dispatch_id = me.daily_dispatch_id AND o.id <> me.id'
        . " AND o.status <> 'cancelled' AND o.scheduled_departure < me.scheduled_departure"
        . ' WHERE me.id = f.trip_id) AS shift_leg';

    public function __construct(private readonly PDO $db)
    {
    }

    /**
     * Upserts the public_tracking_feed row for a trip from authoritative relational state.
     *
     * @param list<array<string, mixed>> $etaSnapshot
     */
    public function syncTrip(string $tripId, array $etaSnapshot = []): void
    {
        $sql = <<<'SQL'
            WITH latest_update AS (
                SELECT
                    tu.trip_id,
                    tu.terminal_id,
                    t_term.name AS terminal_name,
                    rt.sequence_order,
                    tu.event_type,
                    tu.event_time,
                    tu.recorded_at,
                    tu.is_delayed_submission
                FROM public.tracking_updates tu
                JOIN public.trips tr ON tr.id = tu.trip_id
                JOIN public.terminals t_term ON t_term.id = tu.terminal_id
                LEFT JOIN public.route_terminals rt
                    ON rt.route_id = tr.route_id AND rt.terminal_id = tu.terminal_id
                WHERE tu.trip_id = :trip_id_latest
                ORDER BY
                    COALESCE(rt.sequence_order, 0) DESC,
                    CASE tu.event_type WHEN 'departure' THEN 2 ELSE 1 END DESC,
                    tu.event_time DESC
                LIMIT 1
            )
            INSERT INTO public.public_tracking_feed (
                trip_id,
                trip_code,
                operating_date,
                bus_number,
                bus_type,
                route_code,
                route_name,
                direction,
                scheduled_departure,
                expected_arrival,
                trip_status,
                latest_terminal_name,
                latest_sequence_order,
                latest_event_type,
                latest_event_time,
                latest_recorded_at,
                is_delayed_submission,
                eta_snapshot
            )
            SELECT
                tr.id,
                tr.trip_code,
                dd.operating_date,
                b.bus_number,
                b.bus_type,
                r.route_code,
                r.name,
                r.direction,
                tr.scheduled_departure,
                tr.expected_arrival,
                tr.status,
                lu.terminal_name,
                lu.sequence_order,
                lu.event_type,
                lu.event_time,
                lu.recorded_at,
                COALESCE(lu.is_delayed_submission, false),
                CAST(:eta_snapshot AS JSONB)
            FROM public.trips tr
            JOIN public.daily_dispatches dd ON dd.id = tr.daily_dispatch_id
            JOIN public.buses b ON b.id = dd.bus_id
            JOIN public.routes r ON r.id = tr.route_id
            LEFT JOIN latest_update lu ON lu.trip_id = tr.id
            WHERE tr.id = :trip_id_main
            ON CONFLICT (trip_id) DO UPDATE SET
                trip_code = EXCLUDED.trip_code,
                operating_date = EXCLUDED.operating_date,
                bus_number = EXCLUDED.bus_number,
                bus_type = EXCLUDED.bus_type,
                route_code = EXCLUDED.route_code,
                route_name = EXCLUDED.route_name,
                direction = EXCLUDED.direction,
                scheduled_departure = EXCLUDED.scheduled_departure,
                expected_arrival = EXCLUDED.expected_arrival,
                trip_status = EXCLUDED.trip_status,
                latest_terminal_name = EXCLUDED.latest_terminal_name,
                latest_sequence_order = EXCLUDED.latest_sequence_order,
                latest_event_type = EXCLUDED.latest_event_type,
                latest_event_time = EXCLUDED.latest_event_time,
                latest_recorded_at = EXCLUDED.latest_recorded_at,
                is_delayed_submission = EXCLUDED.is_delayed_submission,
                eta_snapshot = EXCLUDED.eta_snapshot
        SQL;

        $stmt = $this->db->prepare($sql);
        $stmt->execute([
            ':trip_id_latest' => $tripId,
            ':trip_id_main' => $tripId,
            ':eta_snapshot' => PgHelper::toJsonb($etaSnapshot) ?? '[]',
        ]);
    }

    /**
     * @return array<string, mixed>|null
     */
    public function findByTripId(string $tripId): ?array
    {
        $stmt = $this->db->prepare(
            'SELECT f.*, ' . self::PLATE_NUMBER_SQL . ', ' . self::SHIFT_LEG_SQL . ' FROM public.public_tracking_feed f WHERE f.trip_id = :trip_id LIMIT 1'
        );
        $stmt->execute([':trip_id' => $tripId]);
        $row = $stmt->fetch();

        if (!is_array($row)) {
            return null;
        }

        return [
            'trip_id' => (string) $row['trip_id'],
            'trip_code' => (string) $row['trip_code'],
            'operating_date' => (string) $row['operating_date'],
            'bus_number' => (string) $row['bus_number'],
            'plate_number' => isset($row['plate_number']) ? (string) $row['plate_number'] : null,
            'shift_leg' => isset($row['shift_leg']) ? min(2, (int) $row['shift_leg']) : 1,
            'bus_type' => (string) $row['bus_type'],
            'route_code' => (string) $row['route_code'],
            'route_name' => (string) $row['route_name'],
            'direction' => (string) $row['direction'],
            'scheduled_departure' => (string) $row['scheduled_departure'],
            'expected_arrival' => $row['expected_arrival'] !== null ? (string) $row['expected_arrival'] : null,
            'trip_status' => (string) $row['trip_status'],
            'latest_terminal_name' => $row['latest_terminal_name'] !== null ? (string) $row['latest_terminal_name'] : null,
            'latest_sequence_order' => $row['latest_sequence_order'] !== null ? (int) $row['latest_sequence_order'] : null,
            'latest_event_type' => $row['latest_event_type'] !== null ? (string) $row['latest_event_type'] : null,
            'latest_event_time' => $row['latest_event_time'] !== null ? (string) $row['latest_event_time'] : null,
            'latest_recorded_at' => $row['latest_recorded_at'] !== null ? (string) $row['latest_recorded_at'] : null,
            'is_delayed_submission' => PgHelper::toBool($row['is_delayed_submission']),
            'eta_snapshot' => PgHelper::fromJsonb($row['eta_snapshot']) ?? [],
            'updated_at' => (string) $row['updated_at'],
        ];
    }

    /**
     * Exact case-insensitive lookup by human-readable trip_code for commuter tracking.
     *
     * @return array<string, mixed>|null
     */
    public function findByTripCode(string $tripCode): ?array
    {
        $stmt = $this->db->prepare(
            'SELECT f.*, ' . self::PLATE_NUMBER_SQL . ', ' . self::SHIFT_LEG_SQL
            . ' FROM public.public_tracking_feed f WHERE LOWER(TRIM(f.trip_code)) = LOWER(TRIM(:trip_code)) LIMIT 1'
        );
        $stmt->execute([':trip_code' => $tripCode]);
        $row = $stmt->fetch();

        return is_array($row) ? $this->hydratePublicRow($row) : null;
    }

    /**
     * Queries public_tracking_feed with commuter-safe filters.
     *
     * @param array{
     *     operating_date?: ?string,
     *     route_code?: ?string,
     *     bus_type?: ?string,
     *     status?: ?string,
     *     search?: ?string
     * } $filters
     * @return array{items: list<array<string, mixed>>, total: int}
     */
    public function listPublicFeed(array $filters, int $limit, int $offset): array
    {
        $where = ['1=1'];
        $params = [];

        if (!empty($filters['operating_date'])) {
            $where[] = 'operating_date = :operating_date';
            $params[':operating_date'] = $filters['operating_date'];
        }

        if (!empty($filters['route_code'])) {
            $where[] = 'LOWER(route_code) = LOWER(:route_code)';
            $params[':route_code'] = $filters['route_code'];
        }

        if (!empty($filters['bus_type'])) {
            $where[] = 'bus_type = :bus_type';
            $params[':bus_type'] = $filters['bus_type'];
        }

        if (!empty($filters['status'])) {
            $where[] = 'trip_status = :status';
            $params[':status'] = $filters['status'];
        }

        if (!empty($filters['search'])) {
            $where[] = "CONCAT_WS(' ', trip_code, bus_number, route_code, route_name, latest_terminal_name) ILIKE :search ESCAPE '\\'";
            $params[':search'] = '%' . PgHelper::escapeLike($filters['search']) . '%';
        }

        $whereSql = implode(' AND ', $where);

        $countStmt = $this->db->prepare("SELECT COUNT(*) FROM public.public_tracking_feed WHERE {$whereSql}");
        $countStmt->execute($params);
        $total = (int) $countStmt->fetchColumn();

        $plateSql = self::PLATE_NUMBER_SQL . ', ' . self::SHIFT_LEG_SQL;
        $sql = <<<SQL
            SELECT f.*, {$plateSql}
            FROM public.public_tracking_feed f
            WHERE {$whereSql}
            ORDER BY
                CASE trip_status
                    WHEN 'delayed' THEN 1
                    WHEN 'in_transit' THEN 2
                    WHEN 'departed' THEN 3
                    WHEN 'arrived' THEN 4
                    WHEN 'scheduled' THEN 5
                    WHEN 'completed' THEN 6
                    ELSE 7
                END ASC,
                scheduled_departure ASC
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
                $items[] = $this->hydratePublicRow($row);
            }
        }

        return ['items' => $items, 'total' => $total];
    }

    /**
     * Returns active delay advisories for a trip with NO staff PII (commuter-safe).
     *
     * @return list<array<string, mixed>>
     */
    public function listPublicActiveDelaysForTrip(string $tripId): array
    {
        $sql = <<<'SQL'
            SELECT
                dr.estimated_delay_minutes,
                dr.reason,
                dr.reported_at,
                term.name AS terminal_name
            FROM public.delay_reports dr
            LEFT JOIN public.terminals term ON term.id = dr.terminal_id
            WHERE dr.trip_id = :trip_id
              AND dr.status = 'active'
            ORDER BY dr.reported_at DESC
        SQL;

        $stmt = $this->db->prepare($sql);
        $stmt->execute([':trip_id' => $tripId]);

        $items = [];
        while ($row = $stmt->fetch()) {
            if (is_array($row)) {
                $items[] = [
                    'terminal_name' => $row['terminal_name'] !== null ? (string) $row['terminal_name'] : null,
                    'estimated_delay_minutes' => $row['estimated_delay_minutes'] !== null
                        ? (int) $row['estimated_delay_minutes']
                        : null,
                    'reason' => (string) $row['reason'],
                    'reported_at' => (string) $row['reported_at'],
                ];
            }
        }

        return $items;
    }

    /**
     * Returns public cancellation reason (without internal actor details) if trip is cancelled.
     */
    public function getPublicCancellationReason(string $tripId): ?string
    {
        $stmt = $this->db->prepare(
            "SELECT cancellation_reason FROM public.trips WHERE id = :trip_id AND status = 'cancelled' LIMIT 1"
        );
        $stmt->execute([':trip_id' => $tripId]);
        $val = $stmt->fetchColumn();

        return is_string($val) && $val !== '' ? $val : null;
    }

    /**
     * @param array<string, mixed> $row
     * @return array<string, mixed>
     */
    private function hydratePublicRow(array $row): array
    {
        return [
            'trip_id' => (string) $row['trip_id'],
            'trip_code' => (string) $row['trip_code'],
            'operating_date' => (string) $row['operating_date'],
            'bus_number' => (string) $row['bus_number'],
            'plate_number' => isset($row['plate_number']) ? (string) $row['plate_number'] : null,
            'shift_leg' => isset($row['shift_leg']) ? min(2, (int) $row['shift_leg']) : 1,
            'bus_type' => (string) $row['bus_type'],
            'route_code' => (string) $row['route_code'],
            'route_name' => (string) $row['route_name'],
            'direction' => (string) $row['direction'],
            'scheduled_departure' => (string) $row['scheduled_departure'],
            'expected_arrival' => $row['expected_arrival'] !== null ? (string) $row['expected_arrival'] : null,
            'trip_status' => (string) $row['trip_status'],
            'latest_terminal_name' => $row['latest_terminal_name'] !== null ? (string) $row['latest_terminal_name'] : null,
            'latest_sequence_order' => $row['latest_sequence_order'] !== null ? (int) $row['latest_sequence_order'] : null,
            'latest_event_type' => $row['latest_event_type'] !== null ? (string) $row['latest_event_type'] : null,
            'latest_event_time' => $row['latest_event_time'] !== null ? (string) $row['latest_event_time'] : null,
            'latest_recorded_at' => $row['latest_recorded_at'] !== null ? (string) $row['latest_recorded_at'] : null,
            'is_delayed_submission' => PgHelper::toBool($row['is_delayed_submission']),
            'eta_snapshot' => PgHelper::fromJsonb($row['eta_snapshot']) ?? [],
            'updated_at' => (string) $row['updated_at'],
        ];
    }
}
