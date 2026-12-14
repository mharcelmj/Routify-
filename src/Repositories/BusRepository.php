<?php

declare(strict_types=1);

namespace App\Repositories;

use App\Core\PgHelper;
use PDO;

/**
 * Data access layer for public.buses.
 */
final class BusRepository
{
    public function __construct(private readonly PDO $db)
    {
    }

    /**
     * @param array{
     *     bus_type?: ?string,
     *     status?: ?string,
     *     is_active?: ?bool,
     *     search?: ?string
     * } $filters
     * @return array{items: list<array<string, mixed>>, total: int}
     */
    public function list(array $filters, int $limit, int $offset): array
    {
        $where = ['1=1'];
        $params = [];

        if (!empty($filters['bus_type'])) {
            $where[] = 'bus_type = :bus_type';
            $params[':bus_type'] = $filters['bus_type'];
        }

        if (!empty($filters['status'])) {
            $where[] = 'status = :status';
            $params[':status'] = $filters['status'];
        }

        if (isset($filters['is_active']) && is_bool($filters['is_active'])) {
            $where[] = 'is_active = :is_active';
            $params[':is_active'] = PgHelper::boolParam($filters['is_active']);
        }

        if (!empty($filters['search'])) {
            $where[] = "CONCAT_WS(' ', bus_number, plate_number, notes) ILIKE :search ESCAPE '\\'";
            $params[':search'] = '%' . PgHelper::escapeLike($filters['search']) . '%';
        }

        $whereSql = implode(' AND ', $where);

        $countStmt = $this->db->prepare("SELECT COUNT(*) FROM public.buses WHERE {$whereSql}");
        $countStmt->execute($params);
        $total = (int) $countStmt->fetchColumn();

        $sql = <<<SQL
            SELECT
                id,
                bus_number,
                plate_number,
                bus_type,
                seat_capacity,
                status,
                is_active,
                notes,
                created_at,
                updated_at
            FROM public.buses
            WHERE {$whereSql}
            ORDER BY is_active DESC, LOWER(bus_number) ASC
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
                id,
                bus_number,
                plate_number,
                bus_type,
                seat_capacity,
                status,
                is_active,
                notes,
                created_at,
                updated_at
            FROM public.buses
            WHERE id = :id
            LIMIT 1
        SQL;

        $stmt = $this->db->prepare($sql);
        $stmt->execute([':id' => $id]);
        $row = $stmt->fetch();

        return is_array($row) ? $this->hydrate($row) : null;
    }

    /**
     * @param array{
     *     bus_number: string,
     *     plate_number: string,
     *     bus_type: string,
     *     seat_capacity: ?int,
     *     status: string,
     *     is_active: bool,
     *     notes: ?string
     * } $data
     * @return array<string, mixed>
     */
    public function create(array $data): array
    {
        $sql = <<<'SQL'
            INSERT INTO public.buses (
                bus_number,
                plate_number,
                bus_type,
                seat_capacity,
                status,
                is_active,
                notes
            )
            VALUES (
                :bus_number,
                :plate_number,
                :bus_type,
                :seat_capacity,
                :status,
                :is_active,
                :notes
            )
            RETURNING id
        SQL;

        $stmt = $this->db->prepare($sql);
        $stmt->execute([
            ':bus_number' => $data['bus_number'],
            ':plate_number' => $data['plate_number'],
            ':bus_type' => $data['bus_type'],
            ':seat_capacity' => $data['seat_capacity'],
            ':status' => $data['status'],
            ':is_active' => PgHelper::boolParam($data['is_active']),
            ':notes' => $data['notes'],
        ]);

        return $this->findById((string) $stmt->fetchColumn()) ?? [];
    }

    /**
     * @param array{
     *     bus_number: string,
     *     plate_number: string,
     *     bus_type: string,
     *     seat_capacity: ?int,
     *     status: string,
     *     is_active: bool,
     *     notes: ?string
     * } $data
     * @return array<string, mixed>|null
     */
    public function update(string $id, array $data): ?array
    {
        $sql = <<<'SQL'
            UPDATE public.buses
            SET bus_number = :bus_number,
                plate_number = :plate_number,
                bus_type = :bus_type,
                seat_capacity = :seat_capacity,
                status = :status,
                is_active = :is_active,
                notes = :notes
            WHERE id = :id
            RETURNING id
        SQL;

        $stmt = $this->db->prepare($sql);
        $stmt->execute([
            ':id' => $id,
            ':bus_number' => $data['bus_number'],
            ':plate_number' => $data['plate_number'],
            ':bus_type' => $data['bus_type'],
            ':seat_capacity' => $data['seat_capacity'],
            ':status' => $data['status'],
            ':is_active' => PgHelper::boolParam($data['is_active']),
            ':notes' => $data['notes'],
        ]);

        if ($stmt->fetchColumn() === false) {
            return null;
        }

        return $this->findById($id);
    }

    /**
     * @return array<string, mixed>|null
     */
    public function updateStatus(string $id, string $status, bool $isActive): ?array
    {
        $sql = <<<'SQL'
            UPDATE public.buses
            SET status = :status,
                is_active = :is_active
            WHERE id = :id
            RETURNING id
        SQL;

        $stmt = $this->db->prepare($sql);
        $stmt->execute([
            ':id' => $id,
            ':status' => $status,
            ':is_active' => PgHelper::boolParam($isActive),
        ]);

        if ($stmt->fetchColumn() === false) {
            return null;
        }

        return $this->findById($id);
    }

    /**
     * Number of daily dispatches that reference this bus (dispatch history blocks deletion).
     */
    public function countDispatches(string $id): int
    {
        $stmt = $this->db->prepare('SELECT COUNT(*) FROM public.daily_dispatches WHERE bus_id = :id');
        $stmt->execute([':id' => $id]);

        return (int) $stmt->fetchColumn();
    }

    public function delete(string $id): bool
    {
        $stmt = $this->db->prepare('DELETE FROM public.buses WHERE id = :id RETURNING id');
        $stmt->execute([':id' => $id]);

        return $stmt->fetchColumn() !== false;
    }

    /**
     * @param array<string, mixed> $row
     * @return array<string, mixed>
     */
    private function hydrate(array $row): array
    {
        return [
            'id' => (string) $row['id'],
            'bus_number' => (string) $row['bus_number'],
            'plate_number' => (string) $row['plate_number'],
            'bus_type' => (string) $row['bus_type'],
            'seat_capacity' => $row['seat_capacity'] !== null ? (int) $row['seat_capacity'] : null,
            'status' => (string) $row['status'],
            'is_active' => PgHelper::toBool($row['is_active']),
            'notes' => $row['notes'] !== null ? (string) $row['notes'] : null,
            'created_at' => (string) $row['created_at'],
            'updated_at' => (string) $row['updated_at'],
        ];
    }
}
