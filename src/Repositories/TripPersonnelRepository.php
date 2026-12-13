<?php

declare(strict_types=1);

namespace App\Repositories;

use PDO;

/**
 * Data access layer for public.trip_personnel (primary and relief drivers; no conductor role).
 */
final class TripPersonnelRepository
{
    public function __construct(private readonly PDO $db)
    {
    }

    /**
     * @return list<array<string, mixed>>
     */
    public function listByTripId(string $tripId): array
    {
        $sql = <<<'SQL'
            SELECT
                tp.id,
                tp.trip_id,
                tp.driver_id,
                d.full_name AS driver_full_name,
                d.license_number AS driver_license_number,
                d.contact_number AS driver_contact_number,
                tp.assignment_role,
                tp.assigned_by,
                u.full_name AS assigned_by_name,
                tp.created_at,
                tp.updated_at
            FROM public.trip_personnel tp
            JOIN public.drivers d ON d.id = tp.driver_id
            LEFT JOIN public.users u ON u.id = tp.assigned_by
            WHERE tp.trip_id = :trip_id
            ORDER BY
                CASE tp.assignment_role WHEN 'primary_driver' THEN 1 ELSE 2 END ASC,
                LOWER(d.full_name) ASC
        SQL;

        $stmt = $this->db->prepare($sql);
        $stmt->execute([':trip_id' => $tripId]);

        $items = [];
        while ($row = $stmt->fetch()) {
            if (is_array($row)) {
                $items[] = [
                    'id' => (string) $row['id'],
                    'driver_id' => (string) $row['driver_id'],
                    'full_name' => (string) $row['driver_full_name'],
                    'license_number' => (string) $row['driver_license_number'],
                    'contact_number' => $row['driver_contact_number'] !== null ? (string) $row['driver_contact_number'] : null,
                    'assignment_role' => (string) $row['assignment_role'],
                    'assigned_by' => $row['assigned_by'] !== null ? [
                        'id' => (string) $row['assigned_by'],
                        'full_name' => (string) ($row['assigned_by_name'] ?? ''),
                    ] : null,
                    'created_at' => (string) $row['created_at'],
                ];
            }
        }

        return $items;
    }

    /**
     * Replaces all driver assignments on a trip inside an active transaction.
     *
     * @param list<string> $reliefDriverIds
     */
    public function replacePersonnel(
        string $tripId,
        string $primaryDriverId,
        array $reliefDriverIds,
        string $assignedBy
    ): void {
        $this->db->prepare('DELETE FROM public.trip_personnel WHERE trip_id = :trip_id')
            ->execute([':trip_id' => $tripId]);

        $insertSql = <<<'SQL'
            INSERT INTO public.trip_personnel (trip_id, driver_id, assignment_role, assigned_by)
            VALUES (:trip_id, :driver_id, :assignment_role, :assigned_by)
        SQL;

        $stmt = $this->db->prepare($insertSql);
        $stmt->execute([
            ':trip_id' => $tripId,
            ':driver_id' => $primaryDriverId,
            ':assignment_role' => 'primary_driver',
            ':assigned_by' => $assignedBy,
        ]);

        foreach ($reliefDriverIds as $reliefId) {
            $stmt->execute([
                ':trip_id' => $tripId,
                ':driver_id' => $reliefId,
                ':assignment_role' => 'relief_driver',
                ':assigned_by' => $assignedBy,
            ]);
        }
    }
}
