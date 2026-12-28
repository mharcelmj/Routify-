<?php

declare(strict_types=1);

namespace App\Services;

use App\Auth\AuthContext;
use App\Auth\GoogleTokenVerifier;
use App\Auth\SessionManager;
use App\Core\HttpException;
use App\Repositories\ActivityLogRepository;
use App\Repositories\TerminalRepository;
use App\Repositories\UserRepository;

/**
 * Handles Admin & Timekeeper authentication, self-registration with admin approval,
 * session resolution, and password updates.
 */
final class AuthService
{
    /** Pre-computed bcrypt hash used to equalize timing when a username is not found. */
    private const DUMMY_HASH = '$2y$10$92IXUNpkjO0rOQ5byMi.Ye4oKoEa3Ro9llC/.og/at2.uheWG/igi';

    /** Brute-force protection: this many wrong passwords locks the account for LOCKOUT_MINUTES. */
    public const MAX_FAILED_LOGINS = 5;
    public const LOCKOUT_MINUTES = 15;

    public function __construct(
        private readonly UserRepository $users,
        private readonly ActivityLogRepository $activityLogs,
        private readonly ?TerminalRepository $terminals = null
    ) {
    }

    /**
     * Authenticates an Admin or Timekeeper via username or email + password.
     *
     * @return array{user: array<string, mixed>, csrf_token: string, session: array<string, int>}
     */
    public function login(string $identifier, string $password, ?string $ipAddress): array
    {
        $user = $this->users->findByLoginIdentifier($identifier);

        if ($user === null) {
            password_verify($password, self::DUMMY_HASH);
            throw HttpException::unauthorized('Invalid username/email or password.', 'INVALID_CREDENTIALS');
        }

        $failed = $this->activityLogs->countRecentFailedLogins((string) $user['id'], self::LOCKOUT_MINUTES);
        if ($failed >= self::MAX_FAILED_LOGINS) {
            throw HttpException::tooManyRequests(
                sprintf(
                    'Too many wrong passwords. This account is locked for %d minutes; try again later or ask an administrator to reset the password.',
                    self::LOCKOUT_MINUTES
                ),
                'ACCOUNT_LOCKED'
            );
        }

        $hash = (string) ($user['password_hash'] ?? '');
        if (!password_verify($password, $hash)) {
            $this->activityLogs->record(
                $user['id'],
                'auth.login_failed',
                'user',
                $user['id'],
                sprintf('Failed login attempt for user %s.', $user['username']),
                null,
                ['identifier' => $identifier],
                $ipAddress
            );
            throw HttpException::unauthorized('Invalid username/email or password.', 'INVALID_CREDENTIALS');
        }

        $this->assertUserCanSignIn($user);

        // Rehash password transparently if PHP's default cost/algorithm changed
        if (password_needs_rehash($hash, PASSWORD_DEFAULT)) {
            $this->users->updatePassword(
                $user['id'],
                password_hash($password, PASSWORD_DEFAULT),
                (bool) $user['must_change_password']
            );
        }

        SessionManager::login($user['id'], $user['role']);
        $this->users->touchLastLogin($user['id']);

        $freshUser = $this->users->findById($user['id']);
        if ($freshUser === null) {
            SessionManager::destroy();
            throw HttpException::unauthorized('Unable to load authenticated user.');
        }

        $context = $this->buildAuthContext($freshUser);
        AuthContext::setCurrent($context);

        $this->activityLogs->record(
            $context->id,
            'auth.login',
            'user',
            $context->id,
            sprintf('%s (%s) signed in.', $context->username, $context->role),
            null,
            ['role' => $context->role],
            $ipAddress
        );

        return [
            'user' => $context->toArray(),
            'csrf_token' => SessionManager::getCsrfToken(),
            'session' => SessionManager::getSessionMeta(),
        ];
    }

    /**
     * Authenticates an authorized Admin or Timekeeper via a verified Google Sign-In ID token.
     * Unregistered Google accounts are strictly rejected (zero self-registration).
     *
     * @return array{user: array<string, mixed>, csrf_token: string, session: array<string, int>}
     */
    public function loginWithGoogle(string $credential, ?string $ipAddress): array
    {
        $google = GoogleTokenVerifier::verify($credential);
        $user = $this->users->findByEmail($google['email']);

        if ($user === null) {
            $this->activityLogs->record(
                null,
                'auth.google_login_denied',
                'user',
                null,
                sprintf('Blocked unregistered Google sign-in attempt for %s.', $google['email']),
                null,
                ['email' => $google['email']],
                $ipAddress
            );

            throw HttpException::forbidden(
                sprintf(
                    'The Google account (%s) is not registered yet. If you are a terminal timekeeper, switch to the Create account tab to sign up with Google and wait for administrator approval.',
                    $google['email']
                ),
                'GOOGLE_ACCOUNT_NOT_AUTHORIZED'
            );
        }

        $this->assertUserCanSignIn($user);

        SessionManager::login($user['id'], $user['role']);
        $this->users->touchLastLogin($user['id']);

        $freshUser = $this->users->findById($user['id']);
        if ($freshUser === null) {
            SessionManager::destroy();
            throw HttpException::unauthorized('Unable to load authenticated user.');
        }

        $context = $this->buildAuthContext($freshUser);
        AuthContext::setCurrent($context);

        $this->activityLogs->record(
            $context->id,
            'auth.google_login',
            'user',
            $context->id,
            sprintf('%s (%s) signed in with Google (%s).', $context->username, $context->role, $google['email']),
            null,
            ['role' => $context->role, 'provider' => 'google'],
            $ipAddress
        );

        return [
            'user' => $context->toArray(),
            'csrf_token' => SessionManager::getCsrfToken(),
            'session' => SessionManager::getSessionMeta(),
        ];
    }

    public function logout(?string $ipAddress): void
    {
        $userId = SessionManager::getUserId();
        $role = SessionManager::getUserRole();

        if ($userId !== null) {
            $this->activityLogs->record(
                $userId,
                'auth.logout',
                'user',
                $userId,
                sprintf('User signed out (%s).', $role ?? 'unknown'),
                null,
                null,
                $ipAddress
            );
        }

        AuthContext::clear();
        SessionManager::destroy();
    }

    /**
     * Resolves and validates the current session user against the database.
     */
    public function resolveAuthenticatedUser(): AuthContext
    {
        $userId = SessionManager::getUserId();
        if ($userId === null) {
            throw HttpException::unauthorized('Authentication required. Please sign in.');
        }

        $user = $this->users->findById($userId);
        if (
            $user === null
            || !$user['is_active']
            || ($user['approval_status'] ?? 'approved') !== 'approved'
        ) {
            AuthContext::clear();
            SessionManager::destroy();
            throw HttpException::unauthorized('Session is no longer valid. Please sign in again.');
        }

        $context = $this->buildAuthContext($user);
        AuthContext::setCurrent($context);

        return $context;
    }

    /**
     * Allows the authenticated user to change their own password.
     *
     * @return array{user: array<string, mixed>, csrf_token: string}
     */
    public function changePassword(
        AuthContext $actor,
        string $currentPassword,
        string $newPassword,
        ?string $ipAddress
    ): array {
        $record = $this->users->findById($actor->id, true);
        if ($record === null) {
            throw HttpException::unauthorized('Account not found.');
        }

        $currentHash = (string) ($record['password_hash'] ?? '');
        if (!password_verify($currentPassword, $currentHash)) {
            throw HttpException::unprocessable('Current password is incorrect.', [
                'fields' => ['current_password' => ['Current password does not match our records.']],
            ]);
        }

        if (hash_equals($currentPassword, $newPassword)) {
            throw HttpException::unprocessable('New password must be different from your current password.', [
                'fields' => ['new_password' => ['New password must differ from the current password.']],
            ]);
        }

        $newHash = password_hash($newPassword, PASSWORD_DEFAULT);
        $this->users->updatePassword($actor->id, $newHash, false);

        SessionManager::regenerateOnPrivilegeChange();

        $fresh = $this->users->findById($actor->id);
        $updatedContext = $fresh !== null ? $this->buildAuthContext($fresh) : $actor;
        AuthContext::setCurrent($updatedContext);

        $this->activityLogs->record(
            $actor->id,
            'auth.password_changed',
            'user',
            $actor->id,
            sprintf('User %s changed their password.', $actor->username),
            null,
            ['must_change_password' => false],
            $ipAddress
        );

        return [
            'user' => $updatedContext->toArray(),
            'csrf_token' => SessionManager::getCsrfToken(),
        ];
    }

    /**
     * Self-registration for a prospective Timekeeper (standard username/email/password).
     * Account is ALWAYS created with role='timekeeper', approval_status='pending', is_active=false.
     * No session is started until an administrator approves the account.
     *
     * @param array{
     *     full_name: string,
     *     username: string,
     *     email: string,
     *     password: string,
     *     requested_terminal_id: ?string
     * } $payload
     * @return array<string, mixed>
     */
    public function registerTimekeeper(array $payload, ?string $ipAddress): array
    {
        if ($this->users->usernameExists($payload['username'])) {
            throw HttpException::conflict(
                'That username is already taken. Please choose another username.',
                'USERNAME_TAKEN'
            );
        }

        if ($this->users->emailExists($payload['email'])) {
            throw HttpException::conflict(
                'An account with this email already exists. Try signing in or wait for administrator approval.',
                'EMAIL_TAKEN'
            );
        }

        $requestedTerminalId = $this->validateRequestedTerminal($payload['requested_terminal_id']);

        $created = $this->users->create([
            'full_name' => $payload['full_name'],
            'username' => $payload['username'],
            'email' => $payload['email'],
            'password_hash' => password_hash($payload['password'], PASSWORD_DEFAULT),
            'role' => 'timekeeper',
            'is_active' => false,
            'approval_status' => 'pending',
            'requested_terminal_id' => $requestedTerminalId,
            'must_change_password' => false,
        ]);

        $this->activityLogs->record(
            null,
            'auth.timekeeper_registered',
            'user',
            $created['id'] ?? null,
            sprintf(
                'New timekeeper registration submitted by %s (@%s) — awaiting admin approval.',
                $created['full_name'] ?? $payload['full_name'],
                $created['username'] ?? $payload['username']
            ),
            null,
            [
                'username' => $created['username'] ?? $payload['username'],
                'email' => $created['email'] ?? $payload['email'],
                'requested_terminal_id' => $requestedTerminalId,
                'approval_status' => 'pending',
                'provider' => 'password',
            ],
            $ipAddress
        );

        return [
            'id' => $created['id'] ?? null,
            'full_name' => $created['full_name'] ?? $payload['full_name'],
            'username' => $created['username'] ?? $payload['username'],
            'email' => $created['email'] ?? $payload['email'],
            'approval_status' => 'pending',
            'requested_terminal' => $created['requested_terminal'] ?? null,
        ];
    }

    /**
     * Self-registration for a prospective Timekeeper via verified Google Sign-Up token.
     * Account is ALWAYS created with role='timekeeper', approval_status='pending', is_active=false.
     *
     * @return array<string, mixed>
     */
    public function registerTimekeeperWithGoogle(
        string $credential,
        ?string $requestedTerminalId,
        ?string $ipAddress
    ): array {
        $google = GoogleTokenVerifier::verify($credential);
        $existing = $this->users->findByEmail($google['email']);

        if ($existing !== null) {
            $status = (string) ($existing['approval_status'] ?? 'approved');
            if ($status === 'pending') {
                throw HttpException::conflict(
                    sprintf(
                        'Your Google account (%s) already has a pending timekeeper request waiting for administrator approval.',
                        $google['email']
                    ),
                    'ACCOUNT_PENDING_APPROVAL'
                );
            }
            if ($status === 'rejected') {
                throw HttpException::forbidden(
                    sprintf(
                        'The registration request for %s was declined by an administrator. Please contact your supervisor.',
                        $google['email']
                    ),
                    'ACCOUNT_REJECTED'
                );
            }
            throw HttpException::conflict(
                sprintf(
                    'The Google account (%s) is already registered. Please switch to the Sign in tab.',
                    $google['email']
                ),
                'EMAIL_TAKEN'
            );
        }

        $validTerminalId = $this->validateRequestedTerminal($requestedTerminalId);
        $fullName = $this->sanitizeGoogleFullName($google['name'], $google['email']);
        $username = $this->generateUniqueUsername($google['email']);
        $randomPasswordHash = password_hash(bin2hex(random_bytes(32)), PASSWORD_DEFAULT);

        $created = $this->users->create([
            'full_name' => $fullName,
            'username' => $username,
            'email' => $google['email'],
            'password_hash' => $randomPasswordHash,
            'role' => 'timekeeper',
            'is_active' => false,
            'approval_status' => 'pending',
            'requested_terminal_id' => $validTerminalId,
            'must_change_password' => false,
        ]);

        $this->activityLogs->record(
            null,
            'auth.google_timekeeper_registered',
            'user',
            $created['id'] ?? null,
            sprintf(
                'New timekeeper Google sign-up submitted by %s (%s) — awaiting admin approval.',
                $created['full_name'] ?? $fullName,
                $google['email']
            ),
            null,
            [
                'username' => $created['username'] ?? $username,
                'email' => $google['email'],
                'requested_terminal_id' => $validTerminalId,
                'approval_status' => 'pending',
                'provider' => 'google',
            ],
            $ipAddress
        );

        return [
            'id' => $created['id'] ?? null,
            'full_name' => $created['full_name'] ?? $fullName,
            'username' => $created['username'] ?? $username,
            'email' => $created['email'] ?? $google['email'],
            'approval_status' => 'pending',
            'requested_terminal' => $created['requested_terminal'] ?? null,
        ];
    }

    /**
     * @param array<string, mixed> $user
     */
    private function assertUserCanSignIn(array $user): void
    {
        $approvalStatus = (string) ($user['approval_status'] ?? 'approved');

        if ($approvalStatus === 'pending') {
            throw HttpException::forbidden(
                'Your timekeeper account is still pending administrator approval. Please wait for the admin to approve your account before signing in.',
                'ACCOUNT_PENDING_APPROVAL'
            );
        }

        if ($approvalStatus === 'rejected') {
            throw HttpException::forbidden(
                'Your timekeeper registration request was declined by an administrator. Please contact your supervisor.',
                'ACCOUNT_REJECTED'
            );
        }

        if (!$user['is_active']) {
            throw HttpException::forbidden(
                'Your account is currently deactivated. Please contact an administrator.',
                'ACCOUNT_INACTIVE'
            );
        }
    }

    private function validateRequestedTerminal(?string $terminalId): ?string
    {
        if ($terminalId === null || $terminalId === '' || $this->terminals === null) {
            return null;
        }

        $terminal = $this->terminals->findById($terminalId);
        if ($terminal === null || !$terminal['is_active']) {
            throw HttpException::unprocessable('Please choose an active terminal from the list.', [
                'fields' => ['requested_terminal_id' => ['Selected terminal is not available.']],
            ]);
        }

        return $terminalId;
    }

    private function sanitizeGoogleFullName(string $googleName, string $email): string
    {
        $clean = preg_replace('/[^\p{L}\s\'.-]/u', '', trim($googleName)) ?? '';
        $clean = preg_replace('/\s+/', ' ', trim($clean)) ?? '';
        if (mb_strlen($clean) >= 2) {
            return mb_substr($clean, 0, 150);
        }

        $local = explode('@', $email)[0] ?? 'Timekeeper';
        $fallback = preg_replace('/[^A-Za-z]+/', ' ', $local) ?? 'Timekeeper';
        $fallback = ucwords(trim($fallback));
        return mb_strlen($fallback) >= 2 ? mb_substr($fallback, 0, 150) : 'Timekeeper Staff';
    }

    private function generateUniqueUsername(string $email): string
    {
        $local = strtolower(explode('@', $email)[0] ?? 'tk');
        $base = preg_replace('/[^a-z0-9._-]/', '', $local) ?? '';
        if ($base === '' || !preg_match('/^[a-z]/', $base)) {
            $base = 'tk_' . $base;
        }
        $base = substr($base, 0, 24);
        if (strlen($base) < 3) {
            $base = str_pad($base, 3, '0');
        }

        $candidate = $base;
        $suffix = 1;
        while ($this->users->usernameExists($candidate)) {
            $candidate = substr($base, 0, 28) . $suffix;
            $suffix++;
        }

        return $candidate;
    }

    /**
     * @param array<string, mixed> $row
     */
    private function buildAuthContext(array $row): AuthContext
    {
        $assigned = null;
        if (is_array($row['assigned_terminal'])) {
            $assigned = [
                'id' => (string) $row['assigned_terminal']['id'],
                'code' => (string) $row['assigned_terminal']['code'],
                'name' => (string) $row['assigned_terminal']['name'],
                'location' => $row['assigned_terminal']['location'] !== null
                    ? (string) $row['assigned_terminal']['location']
                    : null,
            ];
        }

        return new AuthContext(
            id: (string) $row['id'],
            fullName: (string) $row['full_name'],
            username: (string) $row['username'],
            email: (string) $row['email'],
            role: (string) $row['role'],
            isActive: (bool) $row['is_active'],
            mustChangePassword: (bool) $row['must_change_password'],
            lastLoginAt: $row['last_login_at'] !== null ? (string) $row['last_login_at'] : null,
            assignedTerminal: $assigned
        );
    }
}
