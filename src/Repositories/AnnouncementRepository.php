<?php

declare(strict_types=1);

namespace App\Repositories;

use App\Core\PgHelper;
use PDO;

/**
 * Data access layer for public.announcements (Admin drafts/published/archived & Commuter public feed).
 */
final class AnnouncementRepository
{
    public function __construct(private readonly PDO $db)
    {
    }

    /**
     * Admin list with full filters and internal creator metadata.
     *
     * @param array{
     *     status?: ?string,
     *     category?: ?string,
     *     route_id?: ?string,
     *     trip_id?: ?string,
     *     search?: ?string
     * } $filters
     * @return array{items: list<array<string, mixed>>, total: int}
     */
    public function listAdmin(array $filters, int $limit, int $offset): array
    {
        $where = ['1=1'];
        $params = [];

        if (!empty($filters['status'])) {
            $where[] = 'a.status = :status';
            $params[':status'] = $filters['status'];
        }

        if (!empty($filters['category'])) {
            $where[] = 'a.category = :category';
            $params[':category'] = $filters['category'];
        }

        if (!empty($filters['route_id'])) {
            $where[] = 'a.route_id = :route_id';
            $params[':route_id'] = $filters['route_id'];
        }

        if (!empty($filters['trip_id'])) {
            $where[] = 'a.trip_id = :trip_id';
            $params[':trip_id'] = $filters['trip_id'];
        }

        if (!empty($filters['search'])) {
            $where[] = "CONCAT_WS(' ', a.title, a.content, r.route_code, tr.trip_code) ILIKE :search ESCAPE '\\'";
            $params[':search'] = '%' . PgHelper::escapeLike($filters['search']) . '%';
        }

        $whereSql = implode(' AND ', $where);

        $countSql = <<<SQL
            SELECT COUNT(*)
            FROM public.announcements a
            LEFT JOIN public.routes r ON r.id = a.route_id
            LEFT JOIN public.trips tr ON tr.id = a.trip_id
            WHERE {$whereSql}
        SQL;

        $countStmt = $this->db->prepare($countSql);
        $countStmt->execute($params);
        $total = (int) $countStmt->fetchColumn();

        $sql = $this->baseSelectSql() . <<<SQL
            WHERE {$whereSql}
            ORDER BY
                CASE a.status WHEN 'published' THEN 1 WHEN 'draft' THEN 2 ELSE 3 END ASC,
                COALESCE(a.published_at, a.created_at) DESC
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
                $items[] = $this->hydrateAdmin($row);
            }
        }

        return ['items' => $items, 'total' => $total];
    }

    /**
     * Public commuter view: strictly published, non-expired announcements with no internal staff PII.
     *
     * @param array{category?: ?string, route_code?: ?string, trip_id?: ?string} $filters
     * @return array{items: list<array<string, mixed>>, total: int}
     */
    public function listPublishedPublic(array $filters, int $limit, int $offset): array
    {
        $where = [
            "a.status = 'published'",
            '(a.expires_at IS NULL OR a.expires_at > NOW())',
        ];
        $params = [];

        if (!empty($filters['category'])) {
            $where[] = 'a.category = :category';
            $params[':category'] = $filters['category'];
        }

        if (!empty($filters['route_code'])) {
            $where[] = 'LOWER(r.route_code) = LOWER(:route_code)';
            $params[':route_code'] = $filters['route_code'];
        }

        if (!empty($filters['trip_id'])) {
            $where[] = 'a.trip_id = :trip_id';
            $params[':trip_id'] = $filters['trip_id'];
        }

        $whereSql = implode(' AND ', $where);

        $countSql = <<<SQL
            SELECT COUNT(*)
            FROM public.announcements a
            LEFT JOIN public.routes r ON r.id = a.route_id
            WHERE {$whereSql}
        SQL;

        $countStmt = $this->db->prepare($countSql);
        $countStmt->execute($params);
        $total = (int) $countStmt->fetchColumn();

        $sql = <<<SQL
            SELECT
                a.id,
                a.title,
                a.content,
                a.category,
                a.published_at,
                a.expires_at,
                r.route_code,
                r.name AS route_name,
                tr.trip_code
            FROM public.announcements a
            LEFT JOIN public.routes r ON r.id = a.route_id
            LEFT JOIN public.trips tr ON tr.id = a.trip_id
            WHERE {$whereSql}
            ORDER BY COALESCE(a.published_at, a.created_at) DESC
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
                    'title' => (string) $row['title'],
                    'content' => (string) $row['content'],
                    'category' => (string) $row['category'],
                    'route_code' => $row['route_code'] !== null ? (string) $row['route_code'] : null,
                    'route_name' => $row['route_name'] !== null ? (string) $row['route_name'] : null,
                    'trip_code' => $row['trip_code'] !== null ? (string) $row['trip_code'] : null,
                    'published_at' => $row['published_at'] !== null ? (string) $row['published_at'] : null,
                    'expires_at' => $row['expires_at'] !== null ? (string) $row['expires_at'] : null,
                ];
            }
        }

        return ['items' => $items, 'total' => $total];
    }

    /**
     * Lists published public announcements relevant to a specific trip or its route.
     *
     * @return list<array<string, mixed>>
     */
    public function listPublishedForTripOrRoute(string $tripId, string $routeCode): array
    {
        $sql = <<<'SQL'
            SELECT
                a.id,
                a.title,
                a.content,
                a.category,
                a.published_at,
                a.expires_at,
                r.route_code,
                r.name AS route_name,
                tr.trip_code
            FROM public.announcements a
            LEFT JOIN public.routes r ON r.id = a.route_id
            LEFT JOIN public.trips tr ON tr.id = a.trip_id
            WHERE a.status = 'published'
              AND (a.expires_at IS NULL OR a.expires_at > NOW())
              AND (a.trip_id = :trip_id OR LOWER(r.route_code) = LOWER(:route_code))
            ORDER BY COALESCE(a.published_at, a.created_at) DESC
            LIMIT 10
        SQL;

        $stmt = $this->db->prepare($sql);
        $stmt->execute([
            ':trip_id' => $tripId,
            ':route_code' => $routeCode,
        ]);

        $items = [];
        while ($row = $stmt->fetch()) {
            if (is_array($row)) {
                $items[] = [
                    'id' => (string) $row['id'],
                    'title' => (string) $row['title'],
                    'content' => (string) $row['content'],
                    'category' => (string) $row['category'],
                    'route_code' => $row['route_code'] !== null ? (string) $row['route_code'] : null,
                    'trip_code' => $row['trip_code'] !== null ? (string) $row['trip_code'] : null,
                    'published_at' => $row['published_at'] !== null ? (string) $row['published_at'] : null,
                    'expires_at' => $row['expires_at'] !== null ? (string) $row['expires_at'] : null,
                ];
            }
        }

        return $items;
    }

    /**
     * @return array<string, mixed>|null
     */
    public function findById(string $id): ?array
    {
        $sql = $this->baseSelectSql() . ' WHERE a.id = :id LIMIT 1';
        $stmt = $this->db->prepare($sql);
        $stmt->execute([':id' => $id]);
        $row = $stmt->fetch();

        return is_array($row) ? $this->hydrateAdmin($row) : null;
    }

    /**
     * @param array{
     *     title: string,
     *     content: string,
     *     category: string,
     *     status: string,
     *     route_id: ?string,
     *     trip_id: ?string,
     *     expires_at: ?string,
     *     created_by: string
     * } $data
     * @return array<string, mixed>
     */
    public function create(array $data): array
    {
        $isPublished = $data['status'] === 'published';

        $sql = <<<'SQL'
            INSERT INTO public.announcements (
                title,
                content,
                category,
                status,
                route_id,
                trip_id,
                published_at,
                expires_at,
                created_by
            )
            VALUES (
                :title,
                :content,
                :category,
                :status,
                :route_id,
                :trip_id,
                CASE WHEN :is_published THEN NOW() ELSE NULL END,
                CAST(:expires_at AS TIMESTAMPTZ),
                :created_by
            )
            RETURNING id
        SQL;

        $stmt = $this->db->prepare($sql);
        $stmt->execute([
            ':title' => $data['title'],
            ':content' => $data['content'],
            ':category' => $data['category'],
            ':status' => $data['status'],
            ':route_id' => $data['route_id'],
            ':trip_id' => $data['trip_id'],
            ':is_published' => PgHelper::boolParam($isPublished),
            ':expires_at' => $data['expires_at'],
            ':created_by' => $data['created_by'],
        ]);

        return $this->findById((string) $stmt->fetchColumn()) ?? [];
    }

    /**
     * @param array{
     *     title: string,
     *     content: string,
     *     category: string,
     *     status: string,
     *     route_id: ?string,
     *     trip_id: ?string,
     *     expires_at: ?string,
     *     updated_by: string
     * } $data
     * @return array<string, mixed>|null
     */
    public function update(string $id, array $data): ?array
    {
        $isPublishing = $data['status'] === 'published';

        $sql = <<<'SQL'
            UPDATE public.announcements
            SET title = :title,
                content = :content,
                category = :category,
                status = :status,
                route_id = :route_id,
                trip_id = :trip_id,
                published_at = CASE
                    WHEN :is_publishing AND published_at IS NULL THEN NOW()
                    ELSE published_at
                END,
                expires_at = CAST(:expires_at AS TIMESTAMPTZ),
                updated_by = :updated_by
            WHERE id = :id
            RETURNING id
        SQL;

        $stmt = $this->db->prepare($sql);
        $stmt->execute([
            ':id' => $id,
            ':title' => $data['title'],
            ':content' => $data['content'],
            ':category' => $data['category'],
            ':status' => $data['status'],
            ':route_id' => $data['route_id'],
            ':trip_id' => $data['trip_id'],
            ':is_publishing' => PgHelper::boolParam($isPublishing),
            ':expires_at' => $data['expires_at'],
            ':updated_by' => $data['updated_by'],
        ]);

        if ($stmt->fetchColumn() === false) {
            return null;
        }

        return $this->findById($id);
    }

    /**
     * @return array<string, mixed>|null
     */
    public function updateStatus(string $id, string $status, string $updatedBy): ?array
    {
        $isPublishing = $status === 'published';

        $sql = <<<'SQL'
            UPDATE public.announcements
            SET status = :status,
                published_at = CASE
                    WHEN :is_publishing AND published_at IS NULL THEN NOW()
                    ELSE published_at
                END,
                updated_by = :updated_by
            WHERE id = :id
            RETURNING id
        SQL;

        $stmt = $this->db->prepare($sql);
        $stmt->execute([
            ':id' => $id,
            ':status' => $status,
            ':is_publishing' => PgHelper::boolParam($isPublishing),
            ':updated_by' => $updatedBy,
        ]);

        if ($stmt->fetchColumn() === false) {
            return null;
        }

        return $this->findById($id);
    }

    public function delete(string $id): bool
    {
        $stmt = $this->db->prepare('DELETE FROM public.announcements WHERE id = :id');
        $stmt->execute([':id' => $id]);

        return $stmt->rowCount() > 0;
    }

    private function baseSelectSql(): string
    {
        return <<<'SQL'
            SELECT
                a.id,
                a.title,
                a.content,
                a.category,
                a.status,
                a.route_id,
                r.route_code,
                r.name AS route_name,
                a.trip_id,
                tr.trip_code,
                a.published_at,
                a.expires_at,
                a.created_by,
                cu.full_name AS created_by_name,
                a.updated_by,
                uu.full_name AS updated_by_name,
                a.created_at,
                a.updated_at
            FROM public.announcements a
            LEFT JOIN public.routes r ON r.id = a.route_id
            LEFT JOIN public.trips tr ON tr.id = a.trip_id
            JOIN public.users cu ON cu.id = a.created_by
            LEFT JOIN public.users uu ON uu.id = a.updated_by
        SQL;
    }

    /**
     * @param array<string, mixed> $row
     * @return array<string, mixed>
     */
    private function hydrateAdmin(array $row): array
    {
        return [
            'id' => (string) $row['id'],
            'title' => (string) $row['title'],
            'content' => (string) $row['content'],
            'category' => (string) $row['category'],
            'status' => (string) $row['status'],
            'route' => $row['route_id'] !== null ? [
                'id' => (string) $row['route_id'],
                'route_code' => (string) ($row['route_code'] ?? ''),
                'name' => (string) ($row['route_name'] ?? ''),
            ] : null,
            'trip' => $row['trip_id'] !== null ? [
                'id' => (string) $row['trip_id'],
                'trip_code' => (string) ($row['trip_code'] ?? ''),
            ] : null,
            'published_at' => $row['published_at'] !== null ? (string) $row['published_at'] : null,
            'expires_at' => $row['expires_at'] !== null ? (string) $row['expires_at'] : null,
            'created_by' => [
                'id' => (string) $row['created_by'],
                'full_name' => (string) $row['created_by_name'],
            ],
            'updated_by' => $row['updated_by'] !== null ? [
                'id' => (string) $row['updated_by'],
                'full_name' => (string) ($row['updated_by_name'] ?? ''),
            ] : null,
            'created_at' => (string) $row['created_at'],
            'updated_at' => (string) $row['updated_at'],
        ];
    }
}
