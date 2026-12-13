<?php

declare(strict_types=1);

namespace App\Repositories;

use App\Core\PgHelper;
use PDO;

/**
 * Data access layer for public.drivers.
 */
final class DriverRepository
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
            $where[] = 'is_active = :is_active';
            $params[':is_active'] = PgHelper::boolParam($filters['is_active']);
        }

        if (!empty($filters['search'])) {
            $where[] = "CONCAT_WS(' ', full_name, license_number, contact_number) ILIKE :search ESCAPE '\\'";
            $params[':search'] = '%' . PgHelper::escapeLike($filters['search']) . '%';
        }

        $whereSql = implode(' AND ', $where);

        $countStmt = $this->db->prepare("SELECT COUNT(*) FROM public.drivers WHERE {$whereSql}");
        $countStmt->execute($params);
        $total = (int) $countStmt->fetchColumn();

        $sql = <<<SQL
            SELECT
                id,
                full_name,
                license_number,
                contact_number,
                is_active,
                created_at,
                updated_at
            FROM public.drivers
            WHERE {$whereSql}
            ORDER BY is_active DESC, LOWER(full_name) ASC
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
                full_name,
                license_number,
                contact_number,
                is_active,
                created_at,
                updated_at
            FROM public.drivers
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
     *     full_name: string,
     *     license_number: string,
     *     contact_number: ?string,
     *     is_active: bool
     * } $data
     * @return array<string, mixed>
     */
    public function create(array $data): array
    {
        $sql = <<<'SQL'
            INSERT INTO public.drivers (full_name, license_number, contact_number, is_active)
            VALUES (:full_name, :license_number, :contact_number, :is_active)
            RETURNING id
        SQL;

        $stmt = $this->db->prepare($sql);
        $stmt->execute([
            ':full_name' => $data['full_name'],
            ':license_number' => $data['license_number'],
            ':contact_number' => $data['contact_number'],
            ':is_active' => PgHelper::boolParam($data['is_active']),
        ]);

        return $this->findById((string) $stmt->fetchColumn()) ?? [];
    }

    /**
     * @param array{
     *     full_name: string,
     *     license_number: string,
     *     contact_number: ?string,
     *     is_active: bool
     * } $data
     * @return array<string, mixed>|null
     */
    public function update(string $id, array $data): ?array
    {
        $sql = <<<'SQL'
            UPDATE public.drivers
            SET full_name = :full_name,
                license_number = :license_number,
                contact_number = :contact_number,
                is_active = :is_active
            WHERE id = :id
            RETURNING id
        SQL;

        $stmt = $this->db->prepare($sql);
        $stmt->execute([
            ':id' => $id,
            ':full_name' => $data['full_name'],
            ':license_number' => $data['license_number'],
            ':contact_number' => $data['contact_number'],
            ':is_active' => PgHelper::boolParam($data['is_active']),
        ]);

        if ($stmt->fetchColumn() === false) {
            return null;
        }

        return $this->findById($id);
    }

    /**
     * @return array<string, mixed>|null
     */
    public function updateActiveStatus(string $id, bool $isActive): ?array
    {
        $stmt = $this->db->prepare('UPDATE public.drivers SET is_active = :is_active WHERE id = :id RETURNING id');
        $stmt->execute([
            ':id' => $id,
            ':is_active' => PgHelper::boolParam($isActive),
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
            'full_name' => (string) $row['full_name'],
            'license_number' => (string) $row['license_number'],
            'contact_number' => $row['contact_number'] !== null ? (string) $row['contact_number'] : null,
            'is_active' => PgHelper::toBool($row['is_active']),
            'created_at' => (string) $row['created_at'],
            'updated_at' => (string) $row['updated_at'],
        ];
    }
}
