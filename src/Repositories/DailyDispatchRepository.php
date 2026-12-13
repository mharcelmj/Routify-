<?php

declare(strict_types=1);

namespace App\Repositories;

use App\Core\PgHelper;
use PDO;

/**
 * Data access layer for public.daily_dispatches (Bus Operating Day containers).
 */
final class DailyDispatchRepository
{
    public function __construct(private readonly PDO $db)
    {
    }

    /**
     * @param array{
     *     operating_date?: ?string,
     *     date_from?: ?string,
     *     date_to?: ?string,
     *     bus_id?: ?string,
     *     status?: ?string,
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

        if (!empty($filters['bus_id'])) {
            $where[] = 'dd.bus_id = :bus_id';
            $params[':bus_id'] = $filters['bus_id'];
        }

        if (!empty($filters['status'])) {
            $where[] = 'dd.status = :status';
            $params[':status'] = $filters['status'];
        }

        if (!empty($filters['search'])) {
            $where[] = "CONCAT_WS(' ', b.bus_number, b.plate_number, dr.full_name, dd.remarks) ILIKE :search ESCAPE '\\'";
            $params[':search'] = '%' . PgHelper::escapeLike($filters['search']) . '%';
        }

        $whereSql = implode(' AND ', $where);

        $countSql = <<<SQL
            SELECT COUNT(*)
            FROM public.daily_dispatches dd
            JOIN public.buses b ON b.id = dd.bus_id
            LEFT JOIN public.drivers dr ON dr.id = dd.default_driver_id
            WHERE {$whereSql}
        SQL;

        $countStmt = $this->db->prepare($countSql);
        $countStmt->execute($params);
        $total = (int) $countStmt->fetchColumn();

        $sql = <<<SQL
            SELECT
                dd.id,
                dd.bus_id,
                b.bus_number,
                b.plate_number,
                b.bus_type,
                b.status AS bus_status,
                dd.operating_date,
                dd.default_driver_id,
                dr.full_name AS default_driver_name,
                dr.license_number AS default_driver_license,
                dd.status,
                dd.remarks,
                dd.created_by,
                cb.full_name AS created_by_name,
                dd.created_at,
                dd.updated_at,
                (SELECT COUNT(*) FROM public.trips t WHERE t.daily_dispatch_id = dd.id) AS trip_count,
                (SELECT COUNT(*) FROM public.trips t WHERE t.daily_dispatch_id = dd.id AND t.status NOT IN ('completed', 'cancelled')) AS open_trip_count,
                (SELECT COUNT(*) FROM public.trips t WHERE t.daily_dispatch_id = dd.id AND t.status = 'completed') AS completed_trip_count,
                (SELECT COUNT(*) FROM public.trips t WHERE t.daily_dispatch_id = dd.id AND t.status = 'cancelled') AS cancelled_trip_count
            FROM public.daily_dispatches dd
            JOIN public.buses b ON b.id = dd.bus_id
            LEFT JOIN public.drivers dr ON dr.id = dd.default_driver_id
            LEFT JOIN public.users cb ON cb.id = dd.created_by
            WHERE {$whereSql}
            ORDER BY dd.operating_date DESC, LOWER(b.bus_number) ASC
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
     * @return array<string, mixed>|null
     */
    public function findById(string $id): ?array
    {
        $sql = <<<'SQL'
            SELECT
                dd.id,
                dd.bus_id,
                b.bus_number,
                b.plate_number,
                b.bus_type,
                b.status AS bus_status,
                dd.operating_date,
                dd.default_driver_id,
                dr.full_name AS default_driver_name,
                dr.license_number AS default_driver_license,
                dd.status,
                dd.remarks,
                dd.created_by,
                cb.full_name AS created_by_name,
                dd.created_at,
                dd.updated_at,
                (SELECT COUNT(*) FROM public.trips t WHERE t.daily_dispatch_id = dd.id) AS trip_count,
                (SELECT COUNT(*) FROM public.trips t WHERE t.daily_dispatch_id = dd.id AND t.status NOT IN ('completed', 'cancelled')) AS open_trip_count,
                (SELECT COUNT(*) FROM public.trips t WHERE t.daily_dispatch_id = dd.id AND t.status = 'completed') AS completed_trip_count,
                (SELECT COUNT(*) FROM public.trips t WHERE t.daily_dispatch_id = dd.id AND t.status = 'cancelled') AS cancelled_trip_count
            FROM public.daily_dispatches dd
            JOIN public.buses b ON b.id = dd.bus_id
            LEFT JOIN public.drivers dr ON dr.id = dd.default_driver_id
            LEFT JOIN public.users cb ON cb.id = dd.created_by
            WHERE dd.id = :id
            LIMIT 1
        SQL;

        $stmt = $this->db->prepare($sql);
        $stmt->execute([':id' => $id]);
        $row = $stmt->fetch();

        return is_array($row) ? $this->hydrate($row) : null;
    }

    /**
     * Finds the non-cancelled dispatch for a bus on a given operating date, if one exists.
     *
     * @return array<string, mixed>|null
     */
    public function findNonCancelledByBusAndDate(string $busId, string $operatingDate): ?array
    {
        $sql = <<<'SQL'
            SELECT id
            FROM public.daily_dispatches
            WHERE bus_id = :bus_id
              AND operating_date = :operating_date
              AND status <> 'cancelled'
            LIMIT 1
        SQL;

        $stmt = $this->db->prepare($sql);
        $stmt->execute([
            ':bus_id' => $busId,
            ':operating_date' => $operatingDate,
        ]);

        $id = $stmt->fetchColumn();
        return is_string($id) && $id !== '' ? $this->findById($id) : null;
    }

    /**
     * @param array{
     *     bus_id: string,
     *     operating_date: string,
     *     default_driver_id: ?string,
     *     status: string,
     *     remarks: ?string,
     *     created_by: string
     * } $data
     * @return array<string, mixed>
     */
    public function create(array $data): array
    {
        $sql = <<<'SQL'
            INSERT INTO public.daily_dispatches (
                bus_id,
                operating_date,
                default_driver_id,
                status,
                remarks,
                created_by
            )
            VALUES (
                :bus_id,
                :operating_date,
                :default_driver_id,
                :status,
                :remarks,
                :created_by
            )
            RETURNING id
        SQL;

        $stmt = $this->db->prepare($sql);
        $stmt->execute([
            ':bus_id' => $data['bus_id'],
            ':operating_date' => $data['operating_date'],
            ':default_driver_id' => $data['default_driver_id'],
            ':status' => $data['status'],
            ':remarks' => $data['remarks'],
            ':created_by' => $data['created_by'],
        ]);

        return $this->findById((string) $stmt->fetchColumn()) ?? [];
    }

    /**
     * @param array{
     *     default_driver_id: ?string,
     *     remarks: ?string
     * } $data
     * @return array<string, mixed>|null
     */
    public function update(string $id, array $data): ?array
    {
        $sql = <<<'SQL'
            UPDATE public.daily_dispatches
            SET default_driver_id = :default_driver_id,
                remarks = :remarks
            WHERE id = :id
            RETURNING id
        SQL;

        $stmt = $this->db->prepare($sql);
        $stmt->execute([
            ':id' => $id,
            ':default_driver_id' => $data['default_driver_id'],
            ':remarks' => $data['remarks'],
        ]);

        if ($stmt->fetchColumn() === false) {
            return null;
        }

        return $this->findById($id);
    }

    /**
     * @return array<string, mixed>|null
     */
    public function updateStatus(string $id, string $status): ?array
    {
        $stmt = $this->db->prepare('UPDATE public.daily_dispatches SET status = :status WHERE id = :id RETURNING id');
        $stmt->execute([
            ':id' => $id,
            ':status' => $status,
        ]);

        if ($stmt->fetchColumn() === false) {
            return null;
        }

        return $this->findById($id);
    }

    /**
     * @param array<string, mixed> $row
     * @return array<string, mixed>
     */
    private function hydrate(array $row): array
    {
        return [
            'id' => (string) $row['id'],
            'operating_date' => (string) $row['operating_date'],
            'status' => (string) $row['status'],
            'remarks' => $row['remarks'] !== null ? (string) $row['remarks'] : null,
            'bus' => [
                'id' => (string) $row['bus_id'],
                'bus_number' => (string) $row['bus_number'],
                'plate_number' => (string) $row['plate_number'],
                'bus_type' => (string) $row['bus_type'],
                'status' => (string) $row['bus_status'],
            ],
            'default_driver' => $row['default_driver_id'] !== null ? [
                'id' => (string) $row['default_driver_id'],
                'full_name' => (string) ($row['default_driver_name'] ?? ''),
                'license_number' => (string) ($row['default_driver_license'] ?? ''),
            ] : null,
            'trip_summary' => [
                'total' => (int) ($row['trip_count'] ?? 0),
                'open' => (int) ($row['open_trip_count'] ?? 0),
                'completed' => (int) ($row['completed_trip_count'] ?? 0),
                'cancelled' => (int) ($row['cancelled_trip_count'] ?? 0),
            ],
            'created_by' => [
                'id' => (string) $row['created_by'],
                'full_name' => (string) ($row['created_by_name'] ?? ''),
            ],
            'created_at' => (string) $row['created_at'],
            'updated_at' => (string) $row['updated_at'],
        ];
    }
}
