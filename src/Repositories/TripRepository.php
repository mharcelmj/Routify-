<?php

declare(strict_types=1);

namespace App\Repositories;

use App\Core\PgHelper;
use PDO;

/**
 * Data access layer for public.trips (Individual directional legs under a daily_dispatch).
 */
final class TripRepository
{
    public function __construct(private readonly PDO $db)
    {
    }

    /**
     * @param array{
     *     operating_date?: ?string,
     *     date_from?: ?string,
     *     date_to?: ?string,
     *     daily_dispatch_id?: ?string,
     *     bus_id?: ?string,
     *     bus_type?: ?string,
     *     route_id?: ?string,
     *     status?: ?string,
     *     driver_id?: ?string,
     *     search?: ?string
     * } $filters
     * @return array{items: list<array<string, mixed>>, total: int}
     */
    public function list(array $filters, int $limit, int $offset): array
    {
        $where = ['1=1'];
        $params = [];

        if (!empty($filters['operating_date'])) {
            $where[] = 'dd.operating_date = :operating_date';
            $params[':operating_date'] = $filters['operating_date'];
        }

        if (!empty($filters['date_from'])) {
            $where[] = 'dd.operating_date >= :date_from';
            $params[':date_from'] = $filters['date_from'];
        }

        if (!empty($filters['date_to'])) {
            $where[] = 'dd.operating_date <= :date_to';
            $params[':date_to'] = $filters['date_to'];
        }

        if (!empty($filters['daily_dispatch_id'])) {
            $where[] = 't.daily_dispatch_id = :daily_dispatch_id';
            $params[':daily_dispatch_id'] = $filters['daily_dispatch_id'];
        }

        if (!empty($filters['bus_id'])) {
            $where[] = 'dd.bus_id = :bus_id';
            $params[':bus_id'] = $filters['bus_id'];
        }

        if (!empty($filters['bus_type'])) {
            $where[] = 'b.bus_type = :bus_type';
            $params[':bus_type'] = $filters['bus_type'];
        }

        if (!empty($filters['route_id'])) {
            $where[] = 't.route_id = :route_id';
            $params[':route_id'] = $filters['route_id'];
        }

        if (!empty($filters['status'])) {
            $where[] = 't.status = :status';
            $params[':status'] = $filters['status'];
        }

        if (!empty($filters['driver_id'])) {
            $where[] = 'EXISTS (SELECT 1 FROM public.trip_personnel tp WHERE tp.trip_id = t.id AND tp.driver_id = :driver_id)';
            $params[':driver_id'] = $filters['driver_id'];
        }

        if (!empty($filters['search'])) {
            $where[] = "CONCAT_WS(' ', t.trip_code, b.bus_number, b.plate_number, r.route_code, r.name) ILIKE :search ESCAPE '\\'";
            $params[':search'] = '%' . PgHelper::escapeLike($filters['search']) . '%';
        }

        $whereSql = implode(' AND ', $where);

        $countSql = <<<SQL
            SELECT COUNT(*)
            FROM public.trips t
            JOIN public.daily_dispatches dd ON dd.id = t.daily_dispatch_id
            JOIN public.buses b ON b.id = dd.bus_id
            JOIN public.routes r ON r.id = t.route_id
            WHERE {$whereSql}
        SQL;

        $countStmt = $this->db->prepare($countSql);
        $countStmt->execute($params);
        $total = (int) $countStmt->fetchColumn();

        $sql = $this->baseSelectSql() . <<<SQL
            WHERE {$whereSql}
            ORDER BY dd.operating_date DESC, t.scheduled_departure ASC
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
    public function listByDispatchId(string $dispatchId): array
    {
        $sql = $this->baseSelectSql() . <<<'SQL'
            WHERE t.daily_dispatch_id = :daily_dispatch_id
            ORDER BY t.scheduled_departure ASC
        SQL;

        $stmt = $this->db->prepare($sql);
        $stmt->execute([':daily_dispatch_id' => $dispatchId]);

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
        $sql = $this->baseSelectSql() . ' WHERE t.id = :id LIMIT 1';
        $stmt = $this->db->prepare($sql);
        $stmt->execute([':id' => $id]);
        $row = $stmt->fetch();

        return is_array($row) ? $this->hydrate($row) : null;
    }

    /**
     * A non-cancelled trip leaving the same starting terminal less than $minGapMinutes
     * before or after the given departure.
     *
     * @return array{trip_code: string, scheduled_departure: string, terminal_name: string}|null
     */
    public function findOriginDepartureConflict(
        string $originTerminalId,
        string $scheduledDeparture,
        int $minGapMinutes,
        ?string $excludeTripId = null
    ): ?array {
        $sql = <<<'SQL'
            SELECT t.trip_code, t.scheduled_departure, term.name AS terminal_name
            FROM public.trips t
            JOIN public.route_terminals rt ON rt.route_id = t.route_id AND rt.sequence_order = 1
            JOIN public.terminals term ON term.id = rt.terminal_id
            WHERE rt.terminal_id = CAST(:origin AS UUID)
              AND t.status <> 'cancelled'
              AND (CAST(:exclude_id AS UUID) IS NULL OR t.id <> CAST(:exclude_id AS UUID))
              AND ABS(EXTRACT(EPOCH FROM (t.scheduled_departure - CAST(:dep AS TIMESTAMPTZ)))) < CAST(:gap AS INTEGER) * 60
            ORDER BY ABS(EXTRACT(EPOCH FROM (t.scheduled_departure - CAST(:dep AS TIMESTAMPTZ))))
            LIMIT 1
        SQL;

        $stmt = $this->db->prepare($sql);
        $stmt->execute([
            ':origin' => $originTerminalId,
            ':exclude_id' => $excludeTripId,
            ':dep' => $scheduledDeparture,
            ':gap' => $minGapMinutes,
        ]);
        $row = $stmt->fetch(PDO::FETCH_ASSOC);

        return $row ?: null;
    }

    /**
     * Checks for conflicting non-cancelled, non-completed trips on the same bus.
     *
     * @return array{id: string, trip_code: string, scheduled_departure: string, expected_arrival: ?string}|null
     */
    public function findBusScheduleConflict(
        string $busId,
        string $scheduledDeparture,
        ?string $expectedArrival,
        ?string $excludeTripId = null
    ): ?array {
        $sql = <<<'SQL'
            WITH params AS (
                SELECT
                    CAST(:bus_id AS UUID) AS bus_id,
                    CAST(:exclude_id AS UUID) AS exclude_id,
                    CAST(:sched_dep AS TIMESTAMPTZ) AS sched_dep,
                    CAST(:exp_arr AS TIMESTAMPTZ) AS exp_arr
            )
            SELECT
                t.id,
                t.trip_code,
                t.scheduled_departure,
                t.expected_arrival
            FROM public.trips t
            JOIN public.daily_dispatches dd ON dd.id = t.daily_dispatch_id
            CROSS JOIN params p
            WHERE dd.bus_id = p.bus_id
              AND t.status NOT IN ('cancelled', 'completed')
              AND (p.exclude_id IS NULL OR t.id <> p.exclude_id)
              AND (
                  t.scheduled_departure = p.sched_dep
                  OR (
                      p.exp_arr IS NOT NULL
                      AND t.expected_arrival IS NOT NULL
                      AND p.sched_dep < t.expected_arrival
                      AND t.scheduled_departure < p.exp_arr
                  )
              )
            LIMIT 1
        SQL;

        $stmt = $this->db->prepare($sql);
        $stmt->execute([
            ':bus_id' => $busId,
            ':exclude_id' => $excludeTripId,
            ':sched_dep' => $scheduledDeparture,
            ':exp_arr' => $expectedArrival,
        ]);

        $row = $stmt->fetch();
        if (!is_array($row)) {
            return null;
        }

        return [
            'id' => (string) $row['id'],
            'trip_code' => (string) $row['trip_code'],
            'scheduled_departure' => (string) $row['scheduled_departure'],
            'expected_arrival' => $row['expected_arrival'] !== null ? (string) $row['expected_arrival'] : null,
        ];
    }

    /**
     * Checks whether a driver is already assigned to an overlapping open trip.
     *
     * @return array{id: string, trip_code: string, scheduled_departure: string, expected_arrival: ?string}|null
     */
    public function findDriverScheduleConflict(
        string $driverId,
        string $scheduledDeparture,
        ?string $expectedArrival,
        ?string $excludeTripId = null
    ): ?array {
        $sql = <<<'SQL'
            WITH params AS (
                SELECT
                    CAST(:driver_id AS UUID) AS driver_id,
                    CAST(:exclude_id AS UUID) AS exclude_id,
                    CAST(:sched_dep AS TIMESTAMPTZ) AS sched_dep,
                    CAST(:exp_arr AS TIMESTAMPTZ) AS exp_arr
            )
            SELECT
                t.id,
                t.trip_code,
                t.scheduled_departure,
                t.expected_arrival
            FROM public.trips t
            JOIN public.trip_personnel tp ON tp.trip_id = t.id
            CROSS JOIN params p
            WHERE tp.driver_id = p.driver_id
              AND t.status NOT IN ('cancelled', 'completed')
              AND (p.exclude_id IS NULL OR t.id <> p.exclude_id)
              AND (
                  t.scheduled_departure = p.sched_dep
                  OR (
                      p.exp_arr IS NOT NULL
                      AND t.expected_arrival IS NOT NULL
                      AND p.sched_dep < t.expected_arrival
                      AND t.scheduled_departure < p.exp_arr
                  )
              )
            LIMIT 1
        SQL;

        $stmt = $this->db->prepare($sql);
        $stmt->execute([
            ':driver_id' => $driverId,
            ':exclude_id' => $excludeTripId,
            ':sched_dep' => $scheduledDeparture,
            ':exp_arr' => $expectedArrival,
        ]);

        $row = $stmt->fetch();
        if (!is_array($row)) {
            return null;
        }

        return [
            'id' => (string) $row['id'],
            'trip_code' => (string) $row['trip_code'],
            'scheduled_departure' => (string) $row['scheduled_departure'],
            'expected_arrival' => $row['expected_arrival'] !== null ? (string) $row['expected_arrival'] : null,
        ];
    }

    /**
     * Generates a clean sequential trip code (e.g., MD-20261213-001 or DM-20261213-001).
     */
    public function generateNextTripCode(string $routeCode, string $operatingDate): string
    {
        $prefix = match (strtoupper($routeCode)) {
            'MATI-DAVAO' => 'MD',
            'DAVAO-MATI' => 'DM',
            default => strtoupper(substr(preg_replace('/[^A-Za-z0-9]/', '', $routeCode) ?: 'TR', 0, 4)),
        };

        $datePart = str_replace('-', '', $operatingDate);
        $likePattern = "{$prefix}-{$datePart}-%";

        $stmt = $this->db->prepare(
            'SELECT trip_code FROM public.trips WHERE UPPER(trip_code) LIKE :pattern ORDER BY trip_code DESC LIMIT 1'
        );
        $stmt->execute([':pattern' => strtoupper($likePattern)]);
        $latest = $stmt->fetchColumn();

        $nextSeq = 1;
        if (is_string($latest) && preg_match('/-(\d+)$/', $latest, $m) === 1) {
            $nextSeq = ((int) $m[1]) + 1;
        }

        return sprintf('%s-%s-%03d', $prefix, $datePart, $nextSeq);
    }

    /**
     * @param array{
     *     daily_dispatch_id: string,
     *     route_id: string,
     *     trip_code: string,
     *     scheduled_departure: string,
     *     expected_arrival: ?string,
     *     created_by: string
     * } $data
     * @return array<string, mixed>
     */
    public function create(array $data): array
    {
        $sql = <<<'SQL'
            INSERT INTO public.trips (
                daily_dispatch_id,
                route_id,
                trip_code,
                scheduled_departure,
                expected_arrival,
                status,
                created_by
            )
            VALUES (
                :daily_dispatch_id,
                :route_id,
                :trip_code,
                :scheduled_departure,
                :expected_arrival,
                'scheduled',
                :created_by
            )
            RETURNING id
        SQL;

        $stmt = $this->db->prepare($sql);
        $stmt->execute([
            ':daily_dispatch_id' => $data['daily_dispatch_id'],
            ':route_id' => $data['route_id'],
            ':trip_code' => strtoupper($data['trip_code']),
            ':scheduled_departure' => $data['scheduled_departure'],
            ':expected_arrival' => $data['expected_arrival'],
            ':created_by' => $data['created_by'],
        ]);

        return $this->findById((string) $stmt->fetchColumn()) ?? [];
    }

    /**
     * Updates a scheduled trip's code, route, or schedule timestamps.
     *
     * @param array{
     *     route_id: string,
     *     trip_code: string,
     *     scheduled_departure: string,
     *     expected_arrival: ?string
     * } $data
     * @return array<string, mixed>|null
     */
    public function update(string $id, array $data): ?array
    {
        $sql = <<<'SQL'
            UPDATE public.trips
            SET route_id = :route_id,
                trip_code = :trip_code,
                scheduled_departure = :scheduled_departure,
                expected_arrival = :expected_arrival
            WHERE id = :id
            RETURNING id
        SQL;

        $stmt = $this->db->prepare($sql);
        $stmt->execute([
            ':id' => $id,
            ':route_id' => $data['route_id'],
            ':trip_code' => strtoupper($data['trip_code']),
            ':scheduled_departure' => $data['scheduled_departure'],
            ':expected_arrival' => $data['expected_arrival'],
        ]);

        if ($stmt->fetchColumn() === false) {
            return null;
        }

        return $this->findById($id);
    }

    /**
     * Cancels a trip with mandatory reason and actor audit fields.
     *
     * @return array<string, mixed>|null
     */
    public function cancel(string $id, string $reason, string $cancelledBy): ?array
    {
        $sql = <<<'SQL'
            UPDATE public.trips
            SET status = 'cancelled',
                cancellation_reason = :reason,
                cancelled_by = :cancelled_by,
                cancelled_at = NOW()
            WHERE id = :id
            RETURNING id
        SQL;

        $stmt = $this->db->prepare($sql);
        $stmt->execute([
            ':id' => $id,
            ':reason' => $reason,
            ':cancelled_by' => $cancelledBy,
        ]);

        if ($stmt->fetchColumn() === false) {
            return null;
        }

        return $this->findById($id);
    }

    /**
     * Updates trip operational status, latest checkpoint terminal, and optional actual departure/arrival.
     */
    public function updateTrackingProgress(
        string $id,
        string $status,
        ?string $latestTerminalId,
        ?string $actualDeparture = null,
        ?string $actualArrival = null
    ): void {
        $sql = <<<'SQL'
            UPDATE public.trips
            SET status = :status,
                latest_terminal_id = COALESCE(CAST(:latest_terminal_id AS UUID), latest_terminal_id),
                actual_departure = COALESCE(CAST(:actual_departure AS TIMESTAMPTZ), actual_departure),
                actual_arrival = COALESCE(CAST(:actual_arrival AS TIMESTAMPTZ), actual_arrival)
            WHERE id = :id
        SQL;

        $stmt = $this->db->prepare($sql);
        $stmt->execute([
            ':id' => $id,
            ':status' => $status,
            ':latest_terminal_id' => $latestTerminalId,
            ':actual_departure' => $actualDeparture,
            ':actual_arrival' => $actualArrival,
        ]);
    }

    /**
     * Sets the tracking progress exactly (no COALESCE), used when an event is undone
     * and the trip must step back to its previous checkpoint.
     */
    public function resetTrackingProgress(
        string $id,
        string $status,
        ?string $latestTerminalId,
        ?string $actualDeparture,
        ?string $actualArrival
    ): void {
        $sql = <<<'SQL'
            UPDATE public.trips
            SET status = :status,
                latest_terminal_id = CAST(:latest_terminal_id AS UUID),
                actual_departure = CAST(:actual_departure AS TIMESTAMPTZ),
                actual_arrival = CAST(:actual_arrival AS TIMESTAMPTZ)
            WHERE id = :id
        SQL;

        $stmt = $this->db->prepare($sql);
        $stmt->execute([
            ':id' => $id,
            ':status' => $status,
            ':latest_terminal_id' => $latestTerminalId,
            ':actual_departure' => $actualDeparture,
            ':actual_arrival' => $actualArrival,
        ]);
    }

    /**
     * Updates only the trip's status (used for delay reporting / resolution).
     */
    public function updateStatusOnly(string $id, string $status): void
    {
        $stmt = $this->db->prepare('UPDATE public.trips SET status = :status WHERE id = :id');
        $stmt->execute([
            ':id' => $id,
            ':status' => $status,
        ]);
    }

    public function setActualDeparture(string $id, string $eventTime): void
    {
        $stmt = $this->db->prepare('UPDATE public.trips SET actual_departure = CAST(:event_time AS TIMESTAMPTZ) WHERE id = :id');
        $stmt->execute([
            ':id' => $id,
            ':event_time' => $eventTime,
        ]);
    }

    public function setActualArrival(string $id, string $eventTime): void
    {
        $stmt = $this->db->prepare('UPDATE public.trips SET actual_arrival = CAST(:event_time AS TIMESTAMPTZ) WHERE id = :id');
        $stmt->execute([
            ':id' => $id,
            ':event_time' => $eventTime,
        ]);
    }

    public function countOpenTripsInDispatch(string $dispatchId): int
    {
        $stmt = $this->db->prepare(
            "SELECT COUNT(*) FROM public.trips WHERE daily_dispatch_id = :dispatch_id AND status NOT IN ('completed', 'cancelled')"
        );
        $stmt->execute([':dispatch_id' => $dispatchId]);

        return (int) $stmt->fetchColumn();
    }

    public function countStartedOrCompletedTripsInDispatch(string $dispatchId): int
    {
        $stmt = $this->db->prepare(
            "SELECT COUNT(*) FROM public.trips WHERE daily_dispatch_id = :dispatch_id AND status IN ('departed', 'in_transit', 'arrived', 'delayed', 'completed')"
        );
        $stmt->execute([':dispatch_id' => $dispatchId]);

        return (int) $stmt->fetchColumn();
    }

    private function baseSelectSql(): string
    {
        return <<<'SQL'
            SELECT
                t.id,
                t.daily_dispatch_id,
                dd.operating_date,
                dd.status AS dispatch_status,
                dd.bus_id,
                b.bus_number,
                b.plate_number,
                b.bus_type,
                b.seat_capacity,
                t.route_id,
                r.route_code,
                r.name AS route_name,
                r.direction AS route_direction,
                ot.id AS origin_terminal_id,
                ot.code AS origin_terminal_code,
                ot.name AS origin_terminal_name,
                dt.id AS destination_terminal_id,
                dt.code AS destination_terminal_code,
                dt.name AS destination_terminal_name,
                t.trip_code,
                t.scheduled_departure,
                t.expected_arrival,
                t.actual_departure,
                t.actual_arrival,
                t.status,
                t.latest_terminal_id,
                lt.code AS latest_terminal_code,
                lt.name AS latest_terminal_name,
                t.cancellation_reason,
                t.cancelled_by,
                cu.full_name AS cancelled_by_name,
                t.cancelled_at,
                t.created_by,
                cru.full_name AS created_by_name,
                t.created_at,
                t.updated_at,
                pd.id AS primary_driver_id,
                pd.full_name AS primary_driver_name,
                pd.license_number AS primary_driver_license,
                (SELECT COUNT(*) FROM public.tracking_updates tu WHERE tu.trip_id = t.id) AS tracking_update_count
            FROM public.trips t
            JOIN public.daily_dispatches dd ON dd.id = t.daily_dispatch_id
            JOIN public.buses b ON b.id = dd.bus_id
            JOIN public.routes r ON r.id = t.route_id
            JOIN public.terminals ot ON ot.id = r.origin_terminal_id
            JOIN public.terminals dt ON dt.id = r.destination_terminal_id
            LEFT JOIN public.terminals lt ON lt.id = t.latest_terminal_id
            LEFT JOIN public.users cu ON cu.id = t.cancelled_by
            LEFT JOIN public.users cru ON cru.id = t.created_by
            LEFT JOIN public.trip_personnel ptp ON ptp.trip_id = t.id AND ptp.assignment_role = 'primary_driver'
            LEFT JOIN public.drivers pd ON pd.id = ptp.driver_id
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
            'trip_code' => (string) $row['trip_code'],
            'daily_dispatch_id' => (string) $row['daily_dispatch_id'],
            'operating_date' => (string) $row['operating_date'],
            'dispatch_status' => (string) $row['dispatch_status'],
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
                'seat_capacity' => $row['seat_capacity'] !== null ? (int) $row['seat_capacity'] : null,
            ],
            'route' => [
                'id' => (string) $row['route_id'],
                'route_code' => (string) $row['route_code'],
                'name' => (string) $row['route_name'],
                'direction' => (string) $row['route_direction'],
                'origin_terminal' => [
                    'id' => (string) $row['origin_terminal_id'],
                    'code' => (string) $row['origin_terminal_code'],
                    'name' => (string) $row['origin_terminal_name'],
                ],
                'destination_terminal' => [
                    'id' => (string) $row['destination_terminal_id'],
                    'code' => (string) $row['destination_terminal_code'],
                    'name' => (string) $row['destination_terminal_name'],
                ],
            ],
            'primary_driver' => $row['primary_driver_id'] !== null ? [
                'id' => (string) $row['primary_driver_id'],
                'full_name' => (string) ($row['primary_driver_name'] ?? ''),
                'license_number' => (string) ($row['primary_driver_license'] ?? ''),
            ] : null,
            'latest_terminal' => $row['latest_terminal_id'] !== null ? [
                'id' => (string) $row['latest_terminal_id'],
                'code' => (string) ($row['latest_terminal_code'] ?? ''),
                'name' => (string) ($row['latest_terminal_name'] ?? ''),
            ] : null,
            'tracking_update_count' => (int) ($row['tracking_update_count'] ?? 0),
            'cancellation' => $row['status'] === 'cancelled' ? [
                'reason' => $row['cancellation_reason'] !== null ? (string) $row['cancellation_reason'] : null,
                'cancelled_by' => $row['cancelled_by'] !== null ? [
                    'id' => (string) $row['cancelled_by'],
                    'full_name' => (string) ($row['cancelled_by_name'] ?? ''),
                ] : null,
                'cancelled_at' => $row['cancelled_at'] !== null ? (string) $row['cancelled_at'] : null,
            ] : null,
            'created_by' => [
                'id' => (string) $row['created_by'],
                'full_name' => (string) ($row['created_by_name'] ?? ''),
            ],
            'created_at' => (string) $row['created_at'],
            'updated_at' => (string) $row['updated_at'],
        ];
    }
}
