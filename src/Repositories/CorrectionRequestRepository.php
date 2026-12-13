<?php

declare(strict_types=1);

namespace App\Repositories;

use App\Core\PgHelper;
use PDO;

/**
 * Data access layer for public.tracking_correction_requests and append-only public.tracking_update_revisions.
 */
final class CorrectionRequestRepository
{
    public function __construct(private readonly PDO $db)
    {
    }

    /**
     * @param array{
     *     tracking_update_id: string,
     *     requested_event_time: string,
     *     reason: string,
     *     requested_by: string
     * } $data
     * @return array<string, mixed>
     */
    public function createRequest(array $data): array
    {
        $sql = <<<'SQL'
            INSERT INTO public.tracking_correction_requests (
                tracking_update_id,
                requested_event_time,
                reason,
                status,
                requested_by
            )
            VALUES (
                :tracking_update_id,
                CAST(:requested_event_time AS TIMESTAMPTZ),
                :reason,
                'pending',
                :requested_by
            )
            RETURNING id
        SQL;

        $stmt = $this->db->prepare($sql);
        $stmt->execute([
            ':tracking_update_id' => $data['tracking_update_id'],
            ':requested_event_time' => $data['requested_event_time'],
            ':reason' => $data['reason'],
            ':requested_by' => $data['requested_by'],
        ]);

        return $this->findRequestById((string) $stmt->fetchColumn()) ?? [];
    }

    public function hasPendingForTrackingUpdate(string $trackingUpdateId): bool
    {
        $stmt = $this->db->prepare(
            "SELECT EXISTS (SELECT 1 FROM public.tracking_correction_requests WHERE tracking_update_id = :id AND status = 'pending')"
        );
        $stmt->execute([':id' => $trackingUpdateId]);

        return PgHelper::toBool($stmt->fetchColumn());
    }

    /**
     * @return array<string, mixed>|null
     */
    public function findRequestById(string $id): ?array
    {
        $sql = $this->baseRequestSelectSql() . ' WHERE cr.id = :id LIMIT 1';
        $stmt = $this->db->prepare($sql);
        $stmt->execute([':id' => $id]);
        $row = $stmt->fetch();

        return is_array($row) ? $this->hydrateRequest($row) : null;
    }

    /**
     * @param array{
     *     status?: ?string,
     *     trip_id?: ?string,
     *     terminal_id?: ?string,
     *     requested_by?: ?string
     * } $filters
     * @return array{items: list<array<string, mixed>>, total: int}
     */
    public function listRequests(array $filters, int $limit, int $offset): array
    {
        $where = ['1=1'];
        $params = [];

        if (!empty($filters['status'])) {
            $where[] = 'cr.status = :status';
            $params[':status'] = $filters['status'];
        }

        if (!empty($filters['trip_id'])) {
            $where[] = 'tu.trip_id = :trip_id';
            $params[':trip_id'] = $filters['trip_id'];
        }

        if (!empty($filters['terminal_id'])) {
            $where[] = 'tu.terminal_id = :terminal_id';
            $params[':terminal_id'] = $filters['terminal_id'];
        }

        if (!empty($filters['requested_by'])) {
            $where[] = 'cr.requested_by = :requested_by';
            $params[':requested_by'] = $filters['requested_by'];
        }

        $whereSql = implode(' AND ', $where);

        $countSql = <<<SQL
            SELECT COUNT(*)
            FROM public.tracking_correction_requests cr
            JOIN public.tracking_updates tu ON tu.id = cr.tracking_update_id
            WHERE {$whereSql}
        SQL;

        $countStmt = $this->db->prepare($countSql);
        $countStmt->execute($params);
        $total = (int) $countStmt->fetchColumn();

        $sql = $this->baseRequestSelectSql() . <<<SQL
            WHERE {$whereSql}
            ORDER BY
                CASE cr.status WHEN 'pending' THEN 1 ELSE 2 END ASC,
                cr.created_at DESC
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
                $items[] = $this->hydrateRequest($row);
            }
        }

        return ['items' => $items, 'total' => $total];
    }

    /**
     * Marks a correction request as approved or rejected.
     *
     * @return array<string, mixed>|null
     */
    public function markReviewed(string $id, string $status, string $reviewedBy, ?string $reviewNotes): ?array
    {
        $sql = <<<'SQL'
            UPDATE public.tracking_correction_requests
            SET status = :status,
                reviewed_by = :reviewed_by,
                review_notes = :review_notes,
                reviewed_at = NOW()
            WHERE id = :id
            RETURNING id
        SQL;

        $stmt = $this->db->prepare($sql);
        $stmt->execute([
            ':id' => $id,
            ':status' => $status,
            ':reviewed_by' => $reviewedBy,
            ':review_notes' => $reviewNotes,
        ]);

        if ($stmt->fetchColumn() === false) {
            return null;
        }

        return $this->findRequestById($id);
    }

    /**
     * Appends an immutable revision record into public.tracking_update_revisions.
     *
     * @param array{
     *     tracking_update_id: string,
     *     correction_request_id: ?string,
     *     original_event_type: string,
     *     original_event_time: string,
     *     original_is_delayed_submission: bool,
     *     original_delay_reason: ?string,
     *     corrected_event_type: string,
     *     corrected_event_time: string,
     *     corrected_is_delayed_submission: bool,
     *     corrected_delay_reason: ?string,
     *     correction_reason: string,
     *     corrected_by: string
     * } $data
     * @return array<string, mixed>
     */
    public function appendRevision(array $data): array
    {
        $seqStmt = $this->db->prepare(
            'SELECT COALESCE(MAX(revision_number), 0) + 1 FROM public.tracking_update_revisions WHERE tracking_update_id = :update_id'
        );
        $seqStmt->execute([':update_id' => $data['tracking_update_id']]);
        $nextRevision = (int) $seqStmt->fetchColumn();

        $sql = <<<'SQL'
            INSERT INTO public.tracking_update_revisions (
                tracking_update_id,
                correction_request_id,
                revision_number,
                original_event_type,
                original_event_time,
                original_is_delayed_submission,
                original_delay_reason,
                corrected_event_type,
                corrected_event_time,
                corrected_is_delayed_submission,
                corrected_delay_reason,
                correction_reason,
                corrected_by
            )
            VALUES (
                :tracking_update_id,
                :correction_request_id,
                :revision_number,
                :original_event_type,
                CAST(:original_event_time AS TIMESTAMPTZ),
                :original_is_delayed_submission,
                :original_delay_reason,
                :corrected_event_type,
                CAST(:corrected_event_time AS TIMESTAMPTZ),
                :corrected_is_delayed_submission,
                :corrected_delay_reason,
                :correction_reason,
                :corrected_by
            )
            RETURNING id, revision_number, corrected_at
        SQL;

        $stmt = $this->db->prepare($sql);
        $stmt->execute([
            ':tracking_update_id' => $data['tracking_update_id'],
            ':correction_request_id' => $data['correction_request_id'],
            ':revision_number' => $nextRevision,
            ':original_event_type' => $data['original_event_type'],
            ':original_event_time' => $data['original_event_time'],
            ':original_is_delayed_submission' => PgHelper::boolParam($data['original_is_delayed_submission']),
            ':original_delay_reason' => $data['original_delay_reason'],
            ':corrected_event_type' => $data['corrected_event_type'],
            ':corrected_event_time' => $data['corrected_event_time'],
            ':corrected_is_delayed_submission' => PgHelper::boolParam($data['corrected_is_delayed_submission']),
            ':corrected_delay_reason' => $data['corrected_delay_reason'],
            ':correction_reason' => $data['correction_reason'],
            ':corrected_by' => $data['corrected_by'],
        ]);

        $inserted = $stmt->fetch();
        return [
            'id' => (string) ($inserted['id'] ?? ''),
            'revision_number' => (int) ($inserted['revision_number'] ?? $nextRevision),
            'corrected_at' => (string) ($inserted['corrected_at'] ?? ''),
        ];
    }

    /**
     * Lists append-only revision history for a specific tracking update.
     *
     * @return list<array<string, mixed>>
     */
    public function listRevisionsByTrackingUpdateId(string $trackingUpdateId): array
    {
        $sql = <<<'SQL'
            SELECT
                rev.id,
                rev.tracking_update_id,
                rev.correction_request_id,
                rev.revision_number,
                rev.original_event_type,
                rev.original_event_time,
                rev.original_is_delayed_submission,
                rev.original_delay_reason,
                rev.corrected_event_type,
                rev.corrected_event_time,
                rev.corrected_is_delayed_submission,
                rev.corrected_delay_reason,
                rev.correction_reason,
                rev.corrected_by,
                u.full_name AS corrected_by_name,
                u.username AS corrected_by_username,
                rev.corrected_at
            FROM public.tracking_update_revisions rev
            JOIN public.users u ON u.id = rev.corrected_by
            WHERE rev.tracking_update_id = :tracking_update_id
            ORDER BY rev.revision_number ASC
        SQL;

        $stmt = $this->db->prepare($sql);
        $stmt->execute([':tracking_update_id' => $trackingUpdateId]);

        $items = [];
        while ($row = $stmt->fetch()) {
            if (is_array($row)) {
                $items[] = [
                    'id' => (string) $row['id'],
                    'tracking_update_id' => (string) $row['tracking_update_id'],
                    'correction_request_id' => $row['correction_request_id'] !== null ? (string) $row['correction_request_id'] : null,
                    'revision_number' => (int) $row['revision_number'],
                    'original' => [
                        'event_type' => (string) $row['original_event_type'],
                        'event_time' => (string) $row['original_event_time'],
                        'is_delayed_submission' => PgHelper::toBool($row['original_is_delayed_submission']),
                        'delay_reason' => $row['original_delay_reason'] !== null ? (string) $row['original_delay_reason'] : null,
                    ],
                    'corrected' => [
                        'event_type' => (string) $row['corrected_event_type'],
                        'event_time' => (string) $row['corrected_event_time'],
                        'is_delayed_submission' => PgHelper::toBool($row['corrected_is_delayed_submission']),
                        'delay_reason' => $row['corrected_delay_reason'] !== null ? (string) $row['corrected_delay_reason'] : null,
                    ],
                    'correction_reason' => (string) $row['correction_reason'],
                    'corrected_by' => [
                        'id' => (string) $row['corrected_by'],
                        'full_name' => (string) $row['corrected_by_name'],
                        'username' => (string) $row['corrected_by_username'],
                    ],
                    'corrected_at' => (string) $row['corrected_at'],
                ];
            }
        }

        return $items;
    }

    private function baseRequestSelectSql(): string
    {
        return <<<'SQL'
            SELECT
                cr.id,
                cr.tracking_update_id,
                cr.requested_event_time,
                cr.reason,
                cr.status,
                cr.requested_by,
                req_u.full_name AS requested_by_name,
                req_u.username AS requested_by_username,
                cr.reviewed_by,
                rev_u.full_name AS reviewed_by_name,
                cr.review_notes,
                cr.reviewed_at,
                cr.created_at,
                cr.updated_at,
                tu.trip_id,
                tr.trip_code,
                tu.terminal_id,
                term.code AS terminal_code,
                term.name AS terminal_name,
                tu.event_type,
                tu.event_time AS current_event_time
            FROM public.tracking_correction_requests cr
            JOIN public.tracking_updates tu ON tu.id = cr.tracking_update_id
            JOIN public.trips tr ON tr.id = tu.trip_id
            JOIN public.terminals term ON term.id = tu.terminal_id
            JOIN public.users req_u ON req_u.id = cr.requested_by
            LEFT JOIN public.users rev_u ON rev_u.id = cr.reviewed_by
        SQL;
    }

    /**
     * @param array<string, mixed> $row
     * @return array<string, mixed>
     */
    private function hydrateRequest(array $row): array
    {
        return [
            'id' => (string) $row['id'],
            'tracking_update_id' => (string) $row['tracking_update_id'],
            'trip' => [
                'id' => (string) $row['trip_id'],
                'trip_code' => (string) $row['trip_code'],
            ],
            'terminal' => [
                'id' => (string) $row['terminal_id'],
                'code' => (string) $row['terminal_code'],
                'name' => (string) $row['terminal_name'],
            ],
            'event_type' => (string) $row['event_type'],
            'current_event_time' => (string) $row['current_event_time'],
            'requested_event_time' => (string) $row['requested_event_time'],
            'reason' => (string) $row['reason'],
            'status' => (string) $row['status'],
            'requested_by' => [
                'id' => (string) $row['requested_by'],
                'full_name' => (string) $row['requested_by_name'],
                'username' => (string) $row['requested_by_username'],
            ],
            'reviewed_by' => $row['reviewed_by'] !== null ? [
                'id' => (string) $row['reviewed_by'],
                'full_name' => (string) ($row['reviewed_by_name'] ?? ''),
            ] : null,
            'review_notes' => $row['review_notes'] !== null ? (string) $row['review_notes'] : null,
            'reviewed_at' => $row['reviewed_at'] !== null ? (string) $row['reviewed_at'] : null,
            'created_at' => (string) $row['created_at'],
            'updated_at' => (string) $row['updated_at'],
        ];
    }
}
