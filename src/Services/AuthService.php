<?php

declare(strict_types=1);

namespace App\Services;

use App\Auth\AuthContext;
use App\Auth\GoogleTokenVerifier;
use App\Auth\SessionManager;
use App\Config\Database;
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

    /** Sign-up limits: per address per window, and how many requests may wait for an admin at once. */
    public const MAX_SIGNUPS_PER_ADDRESS = 10;
    public const SIGNUP_WINDOW_MINUTES = 60;
    public const MAX_PENDING_SIGNUPS = 50;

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

        $freshUser = $this->users->findById($user['id'], true);
        if ($freshUser === null) {
            SessionManager::destroy();
            throw HttpException::unauthorized('Unable to load authenticated user.');
        }

        SessionManager::bindCredential((string) $freshUser['password_hash']);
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
     * Unregistered Google accounts are rejected here; they sign up separately and wait for approval.
     * If the account was self-registered with a password under an unproven email, this sign-in proves
     * who owns the email, so that password (possibly a stranger's) and its sessions stop working.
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

        if ($user['email_unverified'] && $this->users->claimVerifiedEmail($user['id'], $this->randomPasswordHash())) {
            $this->activityLogs->record(
                $user['id'],
                'auth.email_verified',
                'user',
                $user['id'],
                sprintf('%s verified %s with Google; the sign-up password was removed.', $user['username'], $google['email']),
                null,
                ['email_unverified' => false],
                $ipAddress
            );
        }

        SessionManager::login($user['id'], $user['role']);
        $this->users->touchLastLogin($user['id']);

        $freshUser = $this->users->findById($user['id'], true);
        if ($freshUser === null) {
            SessionManager::destroy();
            throw HttpException::unauthorized('Unable to load authenticated user.');
        }

        SessionManager::bindCredential((string) $freshUser['password_hash']);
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

        $user = $this->users->findById($userId, true);
        if (
            $user === null
            || !$user['is_active']
            || ($user['approval_status'] ?? 'approved') !== 'approved'
            || !SessionManager::matchesCredential((string) $user['password_hash'])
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
        SessionManager::bindCredential($newHash);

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
     * Account is ALWAYS created with role='timekeeper', approval_status='pending', is_active=false,
     * and its email marked unverified. No session is started until an administrator approves it.
     *
     * A declined request whose email was never proven does not block that email: a new sign-up
     * replaces it and goes back to the administrator.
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
        $this->assertSignupsAllowed($ipAddress);
        $requestedTerminalId = $this->validateRequestedTerminal($payload['requested_terminal_id']);
        $passwordHash = password_hash($payload['password'], PASSWORD_DEFAULT);

        return Database::transaction(function () use ($payload, $requestedTerminalId, $passwordHash, $ipAddress): array {
            $this->users->lockSignups();
            $this->assertSignupsAllowed($ipAddress);

            $existing = $this->users->findByEmail($payload['email']);
            $replaceable = $existing !== null
                && $existing['email_unverified']
                && $existing['approval_status'] === 'rejected';

            if ($existing !== null && !$replaceable) {
                throw HttpException::conflict(
                    'An account with this email already exists. Try signing in or wait for administrator approval.',
                    code: 'EMAIL_TAKEN'
                );
            }

            if ($this->users->usernameExists($payload['username'], $existing['id'] ?? null)) {
                throw HttpException::conflict(
                    'That username is already taken. Please choose another username.',
                    code: 'USERNAME_TAKEN'
                );
            }

            return $this->saveSignup($existing, [
                'full_name' => $payload['full_name'],
                'username' => $payload['username'],
                'email' => $payload['email'],
                'password_hash' => $passwordHash,
                'requested_terminal_id' => $requestedTerminalId,
                'email_unverified' => true,
            ], $ipAddress);
        });
    }

    /**
     * Self-registration for a prospective Timekeeper via verified Google Sign-Up token.
     * Account is ALWAYS created with role='timekeeper', approval_status='pending', is_active=false.
     *
     * Google proves who owns the email, so this also takes over a pending or declined request that
     * someone else made with the same, unproven email.
     *
     * @return array<string, mixed>
     */
    public function registerTimekeeperWithGoogle(
        string $credential,
        ?string $requestedTerminalId,
        ?string $ipAddress
    ): array {
        $google = GoogleTokenVerifier::verify($credential);
        $this->assertSignupsAllowed($ipAddress, false);
        $validTerminalId = $this->validateRequestedTerminal($requestedTerminalId);
        $passwordHash = $this->randomPasswordHash();

        return Database::transaction(function () use ($google, $validTerminalId, $passwordHash, $ipAddress): array {
            $this->users->lockSignups();

            $existing = $this->users->findByEmail($google['email']);
            $status = $existing['approval_status'] ?? null;
            $replaceable = $existing !== null
                && $existing['email_unverified']
                && in_array($status, ['pending', 'rejected'], true);

            if ($existing !== null && !$replaceable) {
                $this->throwGoogleAccountExists((string) $status, $google['email']);
            }

            // Taking over a pending request adds nothing to the queue
            $this->assertSignupsAllowed($ipAddress, $status !== 'pending');

            return $this->saveSignup($existing, [
                'full_name' => $this->sanitizeGoogleFullName($google['name'], $google['email']),
                'username' => $this->generateUniqueUsername($google['email'], $existing['id'] ?? null),
                'email' => $google['email'],
                'password_hash' => $passwordHash,
                'requested_terminal_id' => $validTerminalId,
                'email_unverified' => false,
            ], $ipAddress);
        });
    }

    private function throwGoogleAccountExists(string $status, string $email): never
    {
        if ($status === 'pending') {
            throw HttpException::conflict(
                sprintf(
                    'Your Google account (%s) already has a pending timekeeper request waiting for administrator approval.',
                    $email
                ),
                code: 'ACCOUNT_PENDING_APPROVAL'
            );
        }

        if ($status === 'rejected') {
            throw HttpException::forbidden(
                sprintf(
                    'The registration request for %s was declined by an administrator. Please contact your supervisor.',
                    $email
                ),
                'ACCOUNT_REJECTED'
            );
        }

        throw HttpException::conflict(
            sprintf('The Google account (%s) is already registered. Please switch to the Sign in tab.', $email),
            code: 'EMAIL_TAKEN'
        );
    }

    /**
     * Stores a sign-up as a pending request (new, or replacing an unproven one) and logs it.
     *
     * @param array<string, mixed>|null $replaces
     * @param array{
     *     full_name: string,
     *     username: string,
     *     email: string,
     *     password_hash: string,
     *     requested_terminal_id: ?string,
     *     email_unverified: bool
     * } $data
     * @return array<string, mixed>
     */
    private function saveSignup(?array $replaces, array $data, ?string $ipAddress): array
    {
        if ($replaces !== null) {
            $saved = $this->users->replaceUnverifiedSignup($replaces['id'], $data);
            if ($saved === null) {
                throw HttpException::conflict('This registration was just updated. Please try again.');
            }
        } else {
            $saved = $this->users->create($data + [
                'role' => 'timekeeper',
                'is_active' => false,
                'approval_status' => 'pending',
                'must_change_password' => false,
            ]);
        }

        $viaGoogle = !$data['email_unverified'];
        $this->activityLogs->record(
            null,
            $viaGoogle ? 'auth.google_timekeeper_registered' : 'auth.timekeeper_registered',
            'user',
            $saved['id'],
            sprintf(
                'New timekeeper %s submitted by %s (@%s)%s — awaiting admin approval.',
                $viaGoogle ? 'Google sign-up' : 'registration',
                $saved['full_name'],
                $saved['username'],
                $replaces !== null ? ', replacing an earlier unverified request' : ''
            ),
            $replaces !== null ? [
                'full_name' => $replaces['full_name'],
                'username' => $replaces['username'],
                'approval_status' => $replaces['approval_status'],
            ] : null,
            [
                'username' => $saved['username'],
                'email' => $saved['email'],
                'requested_terminal_id' => $data['requested_terminal_id'],
                'approval_status' => 'pending',
                'provider' => $viaGoogle ? 'google' : 'password',
            ],
            $ipAddress
        );

        return [
            'id' => $saved['id'],
            'full_name' => $saved['full_name'],
            'username' => $saved['username'],
            'email' => $saved['email'],
            'approval_status' => 'pending',
            'requested_terminal' => $saved['requested_terminal'],
        ];
    }

    private function assertSignupsAllowed(?string $ipAddress, bool $checkQueue = true): void
    {
        if (
            $ipAddress !== null
            && $this->activityLogs->countRecentSignups($ipAddress, self::SIGNUP_WINDOW_MINUTES) >= self::MAX_SIGNUPS_PER_ADDRESS
        ) {
            throw HttpException::tooManyRequests(
                'Too many sign-ups from this network. Please try again later or ask an administrator to create your account.',
                'SIGNUP_RATE_LIMITED'
            );
        }

        if ($checkQueue && $this->users->countPendingTimekeepers() >= self::MAX_PENDING_SIGNUPS) {
            throw HttpException::tooManyRequests(
                'Too many registrations are already waiting for approval. Please ask an administrator to create your account.',
                'SIGNUP_QUEUE_FULL'
            );
        }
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

    private function randomPasswordHash(): string
    {
        return password_hash(bin2hex(random_bytes(32)), PASSWORD_DEFAULT);
    }

    private function generateUniqueUsername(string $email, ?string $exceptUserId = null): string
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
        while ($this->users->usernameExists($candidate, $exceptUserId)) {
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
