<?php

declare(strict_types=1);

namespace App\Repositories;

use App\Config\Database;
use App\Core\PgHelper;
use PDO;
use RuntimeException;

/**
 * Data access layer for public.users (Admin and Timekeeper accounts).
 */
final class UserRepository
{
    private static bool $schemaReady = false;

    public function __construct(private readonly PDO $db)
    {
    }

    /** Connection with the sign-up columns guaranteed to exist. */
    private function db(): PDO
    {
        $this->ensureSchema();
        return $this->db;
    }

    /**
     * Applies migrations 004 and 005 on first use if they were never run, so a missed
     * migration cannot lock every staff member out (same approach as TimetableRepository).
     */
    private function ensureSchema(): void
    {
        if (self::$schemaReady) {
            return;
        }

        $exists = $this->db->query(
            "SELECT EXISTS (
                SELECT 1 FROM pg_attribute
                WHERE attrelid = 'public.users'::regclass AND attname = 'email_unverified' AND NOT attisdropped
            )"
        )->fetchColumn();

        if (!PgHelper::toBool($exists)) {
            Database::transaction(function (): void {
                // Only one request applies the migrations; the others wait, then find nothing to do.
                $this->db->exec("SELECT pg_advisory_xact_lock(hashtext('routify.users_schema'))");
                foreach (['004_timekeeper_registration_approval.sql', '005_signup_email_verification.sql'] as $file) {
                    $sql = file_get_contents(dirname(__DIR__, 2) . '/database/migrations/' . $file);
                    if ($sql === false) {
                        throw new RuntimeException("Missing database migration: {$file}");
                    }
                    $this->db->exec($sql);
                }
            });
        }

        self::$schemaReady = true;
    }

    /**
     * Finds a user by UUID with active terminal assignment metadata.
     *
     * @return array<string, mixed>|null
     */
    public function findById(string $id, bool $includePasswordHash = false): ?array
    {
        $sql = <<<'SQL'
            SELECT
                u.id,
                u.full_name,
                u.username,
                u.email,
                u.password_hash,
                u.role,
                u.is_active,
                u.approval_status,
                u.email_unverified,
                u.requested_terminal_id,
                u.reviewed_by,
                u.reviewed_at,
                u.must_change_password,
                u.last_login_at,
                u.created_at,
                u.updated_at,
                ta.id AS assignment_id,
                ta.assigned_at AS terminal_assigned_at,
                t.id AS assigned_terminal_id,
                t.code AS assigned_terminal_code,
                t.name AS assigned_terminal_name,
                t.location AS assigned_terminal_location,
                rt.code AS requested_terminal_code,
                rt.name AS requested_terminal_name
            FROM public.users u
            LEFT JOIN public.timekeeper_assignments ta
                ON ta.user_id = u.id AND ta.is_active = true
            LEFT JOIN public.terminals t
                ON t.id = ta.terminal_id
            LEFT JOIN public.terminals rt
                ON rt.id = u.requested_terminal_id
            WHERE u.id = :id
            LIMIT 1
        SQL;

        $stmt = $this->db()->prepare($sql);
        $stmt->execute([':id' => $id]);
        $row = $stmt->fetch();

        if (!is_array($row)) {
            return null;
        }

        return $this->hydrateUser($row, $includePasswordHash);
    }

    /**
     * Finds a user by case-insensitive username or email (includes password_hash for login).
     *
     * @return array<string, mixed>|null
     */
    public function findByLoginIdentifier(string $identifier): ?array
    {
        $sql = <<<'SQL'
            SELECT
                u.id,
                u.full_name,
                u.username,
                u.email,
                u.password_hash,
                u.role,
                u.is_active,
                u.approval_status,
                u.email_unverified,
                u.requested_terminal_id,
                u.reviewed_by,
                u.reviewed_at,
                u.must_change_password,
                u.last_login_at,
                u.created_at,
                u.updated_at,
                ta.id AS assignment_id,
                ta.assigned_at AS terminal_assigned_at,
                t.id AS assigned_terminal_id,
                t.code AS assigned_terminal_code,
                t.name AS assigned_terminal_name,
                t.location AS assigned_terminal_location,
                rt.code AS requested_terminal_code,
                rt.name AS requested_terminal_name
            FROM public.users u
            LEFT JOIN public.timekeeper_assignments ta
                ON ta.user_id = u.id AND ta.is_active = true
            LEFT JOIN public.terminals t
                ON t.id = ta.terminal_id
            LEFT JOIN public.terminals rt
                ON rt.id = u.requested_terminal_id
            WHERE LOWER(TRIM(u.username)) = LOWER(TRIM(:identifier_u))
               OR LOWER(TRIM(u.email)) = LOWER(TRIM(:identifier_e))
            LIMIT 1
        SQL;

        $stmt = $this->db()->prepare($sql);
        $stmt->execute([
            ':identifier_u' => $identifier,
            ':identifier_e' => $identifier,
        ]);
        $row = $stmt->fetch();

        if (!is_array($row)) {
            return null;
        }

        return $this->hydrateUser($row, true);
    }

    /**
     * Finds a user strictly by case-insensitive email address (used for verified Google Sign-In).
     *
     * @return array<string, mixed>|null
     */
    public function findByEmail(string $email): ?array
    {
        $sql = <<<'SQL'
            SELECT
                u.id,
                u.full_name,
                u.username,
                u.email,
                u.password_hash,
                u.role,
                u.is_active,
                u.approval_status,
                u.email_unverified,
                u.requested_terminal_id,
                u.reviewed_by,
                u.reviewed_at,
                u.must_change_password,
                u.last_login_at,
                u.created_at,
                u.updated_at,
                ta.id AS assignment_id,
                ta.assigned_at AS terminal_assigned_at,
                t.id AS assigned_terminal_id,
                t.code AS assigned_terminal_code,
                t.name AS assigned_terminal_name,
                t.location AS assigned_terminal_location,
                rt.code AS requested_terminal_code,
                rt.name AS requested_terminal_name
            FROM public.users u
            LEFT JOIN public.timekeeper_assignments ta
                ON ta.user_id = u.id AND ta.is_active = true
            LEFT JOIN public.terminals t
                ON t.id = ta.terminal_id
            LEFT JOIN public.terminals rt
                ON rt.id = u.requested_terminal_id
            WHERE LOWER(TRIM(u.email)) = LOWER(TRIM(:email))
            LIMIT 1
        SQL;

        $stmt = $this->db()->prepare($sql);
        $stmt->execute([':email' => $email]);
        $row = $stmt->fetch();

        if (!is_array($row)) {
            return null;
        }

        return $this->hydrateUser($row, false);
    }

    public function usernameExists(string $username, ?string $exceptUserId = null): bool
    {
        $stmt = $this->db()->prepare(
            'SELECT 1 FROM public.users
             WHERE LOWER(TRIM(username)) = LOWER(TRIM(:username))
               AND id IS DISTINCT FROM CAST(:except_id AS UUID)
             LIMIT 1'
        );
        $stmt->execute([':username' => $username, ':except_id' => $exceptUserId]);
        return $stmt->fetchColumn() !== false;
    }

    /** Serializes self-registrations so the sign-up limits cannot be passed by parallel requests. */
    public function lockSignups(): void
    {
        $this->db()->exec("SELECT pg_advisory_xact_lock(hashtext('routify.signup'))");
    }

    public function countPendingTimekeepers(): int
    {
        return (int) $this->db()->query(
            "SELECT COUNT(*) FROM public.users WHERE role = 'timekeeper' AND approval_status = 'pending'"
        )->fetchColumn();
    }

    /**
     * Replaces an unproven sign-up (never approved, email never verified) with a new request for
     * the same email. The old password stops working. Returns null if the row no longer qualifies.
     *
     * @param array{
     *     full_name: string,
     *     username: string,
     *     password_hash: string,
     *     requested_terminal_id: ?string,
     *     email_unverified: bool
     * } $data
     * @return array<string, mixed>|null
     */
    public function replaceUnverifiedSignup(string $id, array $data): ?array
    {
        $sql = <<<'SQL'
            UPDATE public.users
            SET full_name = :full_name,
                username = :username,
                password_hash = :password_hash,
                requested_terminal_id = :requested_terminal_id,
                email_unverified = :email_unverified,
                approval_status = 'pending',
                is_active = false,
                must_change_password = false,
                reviewed_by = NULL,
                reviewed_at = NULL
            WHERE id = :id
              AND role = 'timekeeper'
              AND email_unverified = true
              AND approval_status IN ('pending', 'rejected')
            RETURNING id
        SQL;

        $stmt = $this->db()->prepare($sql);
        $stmt->execute([
            ':id' => $id,
            ':full_name' => $data['full_name'],
            ':username' => $data['username'],
            ':password_hash' => $data['password_hash'],
            ':requested_terminal_id' => $data['requested_terminal_id'],
            ':email_unverified' => PgHelper::boolParam($data['email_unverified']),
        ]);

        return $stmt->fetchColumn() === false ? null : $this->findById($id);
    }

    /** Google proved who owns the email: discard the password chosen before that and clear the flag. */
    public function claimVerifiedEmail(string $id, string $newPasswordHash): bool
    {
        $stmt = $this->db()->prepare(
            'UPDATE public.users
             SET password_hash = :password_hash, email_unverified = false, must_change_password = false
             WHERE id = :id AND email_unverified = true'
        );
        $stmt->execute([':id' => $id, ':password_hash' => $newPasswordHash]);

        return $stmt->rowCount() > 0;
    }

    /**
     * Creates a new user account (admin or timekeeper).
     *
     * @param array{
     *     full_name: string,
     *     username: string,
     *     email: string,
     *     password_hash: string,
     *     role: string,
     *     is_active?: bool,
     *     approval_status?: string,
     *     requested_terminal_id?: ?string,
     *     email_unverified?: bool,
     *     must_change_password?: bool
     * } $data
     * @return array<string, mixed>
     */
    public function create(array $data): array
    {
        $sql = <<<'SQL'
            INSERT INTO public.users (
                full_name,
                username,
                email,
                password_hash,
                role,
                is_active,
                approval_status,
                requested_terminal_id,
                email_unverified,
                must_change_password
            )
            VALUES (
                :full_name,
                :username,
                :email,
                :password_hash,
                :role,
                :is_active,
                :approval_status,
                :requested_terminal_id,
                :email_unverified,
                :must_change_password
            )
            RETURNING id
        SQL;

        $stmt = $this->db()->prepare($sql);
        $stmt->execute([
            ':full_name' => $data['full_name'],
            ':username' => $data['username'],
            ':email' => strtolower($data['email']),
            ':password_hash' => $data['password_hash'],
            ':role' => $data['role'],
            ':is_active' => PgHelper::boolParam($data['is_active'] ?? true),
            ':approval_status' => $data['approval_status'] ?? 'approved',
            ':requested_terminal_id' => $data['requested_terminal_id'] ?? null,
            ':email_unverified' => PgHelper::boolParam($data['email_unverified'] ?? false),
            ':must_change_password' => PgHelper::boolParam($data['must_change_password'] ?? false),
        ]);

        $id = (string) $stmt->fetchColumn();
        return $this->findById($id) ?? [];
    }

    /**
     * Updates profile fields of a user account.
     *
     * @param array{
     *     full_name: string,
     *     username: string,
     *     email: string,
     *     is_active: bool
     * } $data
     * @return array<string, mixed>|null
     */
    public function update(string $id, array $data): ?array
    {
        $sql = <<<'SQL'
            UPDATE public.users
            SET full_name = :full_name,
                username = :username,
                email = :email,
                is_active = :is_active
            WHERE id = :id
            RETURNING id
        SQL;

        $stmt = $this->db()->prepare($sql);
        $stmt->execute([
            ':id' => $id,
            ':full_name' => $data['full_name'],
            ':username' => $data['username'],
            ':email' => strtolower($data['email']),
            ':is_active' => PgHelper::boolParam($data['is_active']),
        ]);

        if ($stmt->fetchColumn() === false) {
            return null;
        }

        return $this->findById($id);
    }

    public function updateActiveStatus(string $id, bool $isActive): bool
    {
        $stmt = $this->db()->prepare('UPDATE public.users SET is_active = :is_active WHERE id = :id');
        $stmt->execute([
            ':id' => $id,
            ':is_active' => PgHelper::boolParam($isActive),
        ]);

        return $stmt->rowCount() > 0;
    }

    public function updateApprovalStatus(
        string $id,
        string $approvalStatus,
        bool $isActive,
        ?string $reviewedBy
    ): bool {
        $sql = <<<'SQL'
            UPDATE public.users
            SET approval_status = :approval_status,
                is_active = :is_active,
                reviewed_by = :reviewed_by,
                reviewed_at = NOW()
            WHERE id = :id
        SQL;

        $stmt = $this->db()->prepare($sql);
        $stmt->execute([
            ':id' => $id,
            ':approval_status' => $approvalStatus,
            ':is_active' => PgHelper::boolParam($isActive),
            ':reviewed_by' => $reviewedBy,
        ]);

        return $stmt->rowCount() > 0;
    }

    public function updatePassword(string $id, string $passwordHash, bool $mustChangePassword): bool
    {
        $sql = <<<'SQL'
            UPDATE public.users
            SET password_hash = :password_hash,
                must_change_password = :must_change_password
            WHERE id = :id
        SQL;

        $stmt = $this->db()->prepare($sql);
        $stmt->execute([
            ':id' => $id,
            ':password_hash' => $passwordHash,
            ':must_change_password' => PgHelper::boolParam($mustChangePassword),
        ]);

        return $stmt->rowCount() > 0;
    }

    /** Admin password reset: the sign-up password is gone, so the unverified-email warning no longer applies. */
    public function resetPasswordByAdmin(string $id, string $passwordHash, bool $mustChangePassword): void
    {
        $this->updatePassword($id, $passwordHash, $mustChangePassword);
        $stmt = $this->db()->prepare('UPDATE public.users SET email_unverified = false WHERE id = :id');
        $stmt->execute([':id' => $id]);
    }

    public function touchLastLogin(string $id): void
    {
        $stmt = $this->db()->prepare('UPDATE public.users SET last_login_at = NOW() WHERE id = :id');
        $stmt->execute([':id' => $id]);
    }

    /**
     * Lists timekeeper accounts with active terminal assignment metadata.
     *
     * @param array{
     *     is_active?: ?bool,
     *     assigned?: ?bool,
     *     terminal_id?: ?string,
     *     search?: ?string
     * } $filters
     * @return array{items: list<array<string, mixed>>, total: int}
     */
    public function listTimekeepers(array $filters, int $limit, int $offset): array
    {
        $where = ["u.role = 'timekeeper'"];
        $params = [];

        if (isset($filters['is_active']) && is_bool($filters['is_active'])) {
            $where[] = 'u.is_active = :is_active';
            $params[':is_active'] = PgHelper::boolParam($filters['is_active']);
        }

        if (!empty($filters['approval_status']) && in_array($filters['approval_status'], ['pending', 'approved', 'rejected'], true)) {
            $where[] = 'u.approval_status = :approval_status';
            $params[':approval_status'] = $filters['approval_status'];
        }

        if (isset($filters['assigned']) && is_bool($filters['assigned'])) {
            $where[] = $filters['assigned'] ? 'ta.id IS NOT NULL' : 'ta.id IS NULL';
        }

        if (!empty($filters['terminal_id'])) {
            $where[] = 'ta.terminal_id = :terminal_id';
            $params[':terminal_id'] = $filters['terminal_id'];
        }

        if (!empty($filters['search'])) {
            $where[] = "CONCAT_WS(' ', u.full_name, u.username, u.email, t.name, rt.name) ILIKE :search ESCAPE '\\'";
            $params[':search'] = '%' . PgHelper::escapeLike($filters['search']) . '%';
        }

        $whereSql = implode(' AND ', $where);

        $countSql = <<<SQL
            SELECT COUNT(*)
            FROM public.users u
            LEFT JOIN public.timekeeper_assignments ta
                ON ta.user_id = u.id AND ta.is_active = true
            LEFT JOIN public.terminals t
                ON t.id = ta.terminal_id
            LEFT JOIN public.terminals rt
                ON rt.id = u.requested_terminal_id
            WHERE {$whereSql}
        SQL;

        $countStmt = $this->db()->prepare($countSql);
        $countStmt->execute($params);
        $total = (int) $countStmt->fetchColumn();

        $listSql = <<<SQL
            SELECT
                u.id,
                u.full_name,
                u.username,
                u.email,
                u.role,
                u.is_active,
                u.approval_status,
                u.email_unverified,
                u.requested_terminal_id,
                u.reviewed_by,
                u.reviewed_at,
                u.must_change_password,
                u.last_login_at,
                u.created_at,
                u.updated_at,
                ta.id AS assignment_id,
                ta.assigned_at AS terminal_assigned_at,
                t.id AS assigned_terminal_id,
                t.code AS assigned_terminal_code,
                t.name AS assigned_terminal_name,
                t.location AS assigned_terminal_location,
                rt.code AS requested_terminal_code,
                rt.name AS requested_terminal_name
            FROM public.users u
            LEFT JOIN public.timekeeper_assignments ta
                ON ta.user_id = u.id AND ta.is_active = true
            LEFT JOIN public.terminals t
                ON t.id = ta.terminal_id
            LEFT JOIN public.terminals rt
                ON rt.id = u.requested_terminal_id
            WHERE {$whereSql}
            ORDER BY
                CASE u.approval_status WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END ASC,
                u.is_active DESC,
                u.created_at DESC
            LIMIT :limit OFFSET :offset
        SQL;

        $listStmt = $this->db()->prepare($listSql);
        foreach ($params as $key => $value) {
            $listStmt->bindValue($key, $value);
        }
        $listStmt->bindValue(':limit', $limit, PDO::PARAM_INT);
        $listStmt->bindValue(':offset', $offset, PDO::PARAM_INT);
        $listStmt->execute();

        $items = [];
        while ($row = $listStmt->fetch()) {
            if (is_array($row)) {
                $items[] = $this->hydrateUser($row, false);
            }
        }

        return [
            'items' => $items,
            'total' => $total,
        ];
    }

    /**
     * @param array<string, mixed> $row
     * @return array<string, mixed>
     */
    private function hydrateUser(array $row, bool $includePasswordHash): array
    {
        $assignedTerminal = null;
        if (!empty($row['assigned_terminal_id'])) {
            $assignedTerminal = [
                'assignment_id' => (string) $row['assignment_id'],
                'id' => (string) $row['assigned_terminal_id'],
                'code' => (string) $row['assigned_terminal_code'],
                'name' => (string) $row['assigned_terminal_name'],
                'location' => $row['assigned_terminal_location'] !== null ? (string) $row['assigned_terminal_location'] : null,
                'assigned_at' => $row['terminal_assigned_at'] !== null ? (string) $row['terminal_assigned_at'] : null,
            ];
        }

        $requestedTerminal = null;
        if (!empty($row['requested_terminal_id']) && !empty($row['requested_terminal_name'])) {
            $requestedTerminal = [
                'id' => (string) $row['requested_terminal_id'],
                'code' => (string) ($row['requested_terminal_code'] ?? ''),
                'name' => (string) $row['requested_terminal_name'],
            ];
        }

        $user = [
            'id' => (string) $row['id'],
            'full_name' => (string) $row['full_name'],
            'username' => (string) $row['username'],
            'email' => (string) $row['email'],
            'role' => (string) $row['role'],
            'is_active' => PgHelper::toBool($row['is_active']),
            'approval_status' => (string) ($row['approval_status'] ?? 'approved'),
            'email_unverified' => PgHelper::toBool($row['email_unverified'] ?? false),
            'requested_terminal' => $requestedTerminal,
            'reviewed_by' => isset($row['reviewed_by']) && $row['reviewed_by'] !== null ? (string) $row['reviewed_by'] : null,
            'reviewed_at' => isset($row['reviewed_at']) && $row['reviewed_at'] !== null ? (string) $row['reviewed_at'] : null,
            'must_change_password' => PgHelper::toBool($row['must_change_password']),
            'last_login_at' => $row['last_login_at'] !== null ? (string) $row['last_login_at'] : null,
            'created_at' => (string) $row['created_at'],
            'updated_at' => (string) $row['updated_at'],
            'assigned_terminal' => $assignedTerminal,
        ];

        if ($includePasswordHash && isset($row['password_hash'])) {
            $user['password_hash'] = (string) $row['password_hash'];
        }

        return $user;
    }
}
