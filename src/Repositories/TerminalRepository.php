<?php

declare(strict_types=1);

namespace App\Repositories;

use App\Core\PgHelper;
use PDO;

/**
 * Data access layer for public.terminals (Route Checkpoints).
 */
final class TerminalRepository
{
    public function __construct(private readonly PDO $db)
    {
    }

    /**
     * @param array{is_active?: ?bool, has_timekeeper?: ?bool, search?: ?string} $filters
     * @return array{items: list<array<string, mixed>>, total: int}
     */
    public function list(array $filters, int $limit, int $offset): array
    {
        $where = ['1=1'];
        $params = [];

        if (isset($filters['is_active']) && is_bool($filters['is_active'])) {
            $where[] = 't.is_active = :is_active';
            $params[':is_active'] = PgHelper::boolParam($filters['is_active']);
        }

        if (isset($filters['has_timekeeper']) && is_bool($filters['has_timekeeper'])) {
            $where[] = $filters['has_timekeeper'] ? 'ta.id IS NOT NULL' : 'ta.id IS NULL';
        }

        if (!empty($filters['search'])) {
            $where[] = "CONCAT_WS(' ', t.code, t.name, t.location) ILIKE :search ESCAPE '\\'";
            $params[':search'] = '%' . PgHelper::escapeLike($filters['search']) . '%';
        }

        $whereSql = implode(' AND ', $where);

        $countSql = <<<SQL
            SELECT COUNT(*)
            FROM public.terminals t
            LEFT JOIN public.timekeeper_assignments ta
                ON ta.terminal_id = t.id AND ta.is_active = true
            WHERE {$whereSql}
        SQL;

        $countStmt = $this->db->prepare($countSql);
        $countStmt->execute($params);
        $total = (int) $countStmt->fetchColumn();

        $sql = <<<SQL
            SELECT
                t.id,
                t.code,
                t.name,
                t.location,
                t.description,
                t.is_active,
                t.created_at,
                t.updated_at,
                ta.id AS assignment_id,
                ta.assigned_at,
                u.id AS timekeeper_id,
                u.full_name AS timekeeper_full_name,
                u.username AS timekeeper_username,
                u.email AS timekeeper_email
            FROM public.terminals t
            LEFT JOIN public.timekeeper_assignments ta
                ON ta.terminal_id = t.id AND ta.is_active = true
            LEFT JOIN public.users u
                ON u.id = ta.user_id
            WHERE {$whereSql}
            ORDER BY t.is_active DESC, LOWER(t.name) ASC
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
                t.id,
                t.code,
                t.name,
                t.location,
                t.description,
                t.is_active,
                t.created_at,
                t.updated_at,
                ta.id AS assignment_id,
                ta.assigned_at,
                u.id AS timekeeper_id,
                u.full_name AS timekeeper_full_name,
                u.username AS timekeeper_username,
                u.email AS timekeeper_email
            FROM public.terminals t
            LEFT JOIN public.timekeeper_assignments ta
                ON ta.terminal_id = t.id AND ta.is_active = true
            LEFT JOIN public.users u
                ON u.id = ta.user_id
            WHERE t.id = :id
            LIMIT 1
        SQL;

        $stmt = $this->db->prepare($sql);
        $stmt->execute([':id' => $id]);
        $row = $stmt->fetch();

        return is_array($row) ? $this->hydrate($row) : null;
    }

    /**
     * Returns terminal rows keyed by UUID for batch validation.
     *
     * @param list<string> $ids
     * @return array<string, array<string, mixed>>
     */
    public function findByIds(array $ids): array
    {
        if ($ids === []) {
            return [];
        }

        $placeholders = [];
        $params = [];
        foreach (array_values($ids) as $idx => $id) {
            $key = ':id_' . $idx;
            $placeholders[] = $key;
            $params[$key] = $id;
        }

        $inClause = implode(', ', $placeholders);
        $sql = <<<SQL
            SELECT id, code, name, location, description, is_active, created_at, updated_at
            FROM public.terminals
            WHERE id IN ({$inClause})
        SQL;

        $stmt = $this->db->prepare($sql);
        $stmt->execute($params);

        $map = [];
        while ($row = $stmt->fetch()) {
            if (is_array($row)) {
                $hydrated = $this->hydrate($row);
                $map[$hydrated['id']] = $hydrated;
            }
        }

        return $map;
    }

    /**
     * @param array{
     *     code: string,
     *     name: string,
     *     location: ?string,
     *     description: ?string,
     *     is_active: bool
     * } $data
     * @return array<string, mixed>
     */
    public function create(array $data): array
    {
        $sql = <<<'SQL'
            INSERT INTO public.terminals (code, name, location, description, is_active)
            VALUES (:code, :name, :location, :description, :is_active)
            RETURNING id
        SQL;

        $stmt = $this->db->prepare($sql);
        $stmt->execute([
            ':code' => strtoupper($data['code']),
            ':name' => $data['name'],
            ':location' => $data['location'],
            ':description' => $data['description'],
            ':is_active' => PgHelper::boolParam($data['is_active']),
        ]);

        return $this->findById((string) $stmt->fetchColumn()) ?? [];
    }

    /**
     * @param array{
     *     code: string,
     *     name: string,
     *     location: ?string,
     *     description: ?string,
     *     is_active: bool
     * } $data
     * @return array<string, mixed>|null
     */
    public function update(string $id, array $data): ?array
    {
        $sql = <<<'SQL'
            UPDATE public.terminals
            SET code = :code,
                name = :name,
                location = :location,
                description = :description,
                is_active = :is_active
            WHERE id = :id
            RETURNING id
        SQL;

        $stmt = $this->db->prepare($sql);
        $stmt->execute([
            ':id' => $id,
            ':code' => strtoupper($data['code']),
            ':name' => $data['name'],
            ':location' => $data['location'],
            ':description' => $data['description'],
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
        $stmt = $this->db->prepare('UPDATE public.terminals SET is_active = :is_active WHERE id = :id RETURNING id');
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
        $assignedTimekeeper = null;
        if (!empty($row['timekeeper_id'])) {
            $assignedTimekeeper = [
                'assignment_id' => (string) $row['assignment_id'],
                'id' => (string) $row['timekeeper_id'],
                'full_name' => (string) $row['timekeeper_full_name'],
                'username' => (string) $row['timekeeper_username'],
                'email' => (string) $row['timekeeper_email'],
                'assigned_at' => $row['assigned_at'] !== null ? (string) $row['assigned_at'] : null,
            ];
        }

        return [
            'id' => (string) $row['id'],
            'code' => (string) $row['code'],
            'name' => (string) $row['name'],
            'location' => $row['location'] !== null ? (string) $row['location'] : null,
            'description' => $row['description'] !== null ? (string) $row['description'] : null,
            'is_active' => PgHelper::toBool($row['is_active']),
            'assigned_timekeeper' => $assignedTimekeeper,
            'created_at' => (string) $row['created_at'],
            'updated_at' => (string) $row['updated_at'],
        ];
    }
}
