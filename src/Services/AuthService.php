<?php

declare(strict_types=1);

namespace App\Services;

use App\Auth\AuthContext;
use App\Auth\GoogleTokenVerifier;
use App\Auth\SessionManager;
use App\Core\HttpException;
use App\Repositories\ActivityLogRepository;
use App\Repositories\UserRepository;

/**
 * Handles Admin & Timekeeper authentication, session resolution, and password updates.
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
        private readonly ActivityLogRepository $activityLogs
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

        if (!$user['is_active']) {
            throw HttpException::forbidden(
                'Your account is currently deactivated. Please contact an administrator.',
                'ACCOUNT_INACTIVE'
            );
        }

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
                    'The Google account (%s) is not authorized for Routify staff access. Ask an administrator to link this email to your account.',
                    $google['email']
                ),
                'GOOGLE_ACCOUNT_NOT_AUTHORIZED'
            );
        }

        if (!$user['is_active']) {
            throw HttpException::forbidden(
                'Your account is currently deactivated. Please contact an administrator.',
                'ACCOUNT_INACTIVE'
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
        if ($user === null || !$user['is_active']) {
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
