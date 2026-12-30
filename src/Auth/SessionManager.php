<?php

declare(strict_types=1);

namespace App\Auth;

use App\Core\Env;

/**
 * Hardened PHP session & CSRF token manager.
 * Enforces strict cookies, idle/absolute expiry, session ID regeneration,
 * and constant-time X-CSRF-Token validation.
 */
final class SessionManager
{
    private const KEY_USER_ID = 'auth_user_id';
    private const KEY_USER_ROLE = 'auth_user_role';
    private const KEY_CREATED_AT = 'auth_created_at';
    private const KEY_LAST_ACTIVITY = 'auth_last_activity';
    private const KEY_LAST_REGENERATED = 'auth_last_regenerated';
    private const KEY_CSRF_TOKEN = 'csrf_token';
    private const KEY_CREDENTIAL = 'auth_credential';

    public static function start(): void
    {
        if (session_status() === PHP_SESSION_ACTIVE) {
            self::enforceExpiryAndRotation();
            return;
        }

        if (PHP_SAPI === 'cli') {
            return;
        }

        $sessionName = Env::get('SESSION_NAME', 'DMBTS_SESSID') ?? 'DMBTS_SESSID';
        $cookieSecure = Env::bool('SESSION_COOKIE_SECURE', self::isHttpsRequest());
        $cookieSameSite = Env::get('SESSION_COOKIE_SAMESITE', 'Lax') ?? 'Lax';
        $cookiePath = Env::get('SESSION_COOKIE_PATH', '/') ?? '/';

        if (!in_array($cookieSameSite, ['Lax', 'Strict', 'None'], true)) {
            $cookieSameSite = 'Lax';
        }

        ini_set('session.use_strict_mode', '1');
        ini_set('session.use_only_cookies', '1');
        ini_set('session.use_trans_sid', '0');
        ini_set('session.cookie_httponly', '1');
        ini_set('session.gc_maxlifetime', (string) self::getAbsoluteLifetime());

        session_name($sessionName);
        session_set_cookie_params([
            'lifetime' => 0,
            'path' => $cookiePath,
            'domain' => '',
            'secure' => $cookieSecure,
            'httponly' => true,
            'samesite' => $cookieSameSite,
        ]);

        session_start();

        self::enforceExpiryAndRotation();
    }

    public static function login(string $userId, string $role): void
    {
        self::start();

        // Prevent session fixation
        session_regenerate_id(true);

        $now = time();
        $_SESSION = [
            self::KEY_USER_ID => $userId,
            self::KEY_USER_ROLE => $role,
            self::KEY_CREATED_AT => $now,
            self::KEY_LAST_ACTIVITY => $now,
            self::KEY_LAST_REGENERATED => $now,
            self::KEY_CSRF_TOKEN => self::generateToken(),
        ];
    }

    /** Remembers which password the account had, so replacing it ends the account's other sessions. */
    public static function bindCredential(string $passwordHash): void
    {
        self::start();
        $_SESSION[self::KEY_CREDENTIAL] = hash('sha256', $passwordHash);
    }

    public static function matchesCredential(string $passwordHash): bool
    {
        self::start();
        $bound = $_SESSION[self::KEY_CREDENTIAL] ?? null;

        // Sessions opened before this check existed carry no value; they expire on their own.
        return !is_string($bound) || hash_equals($bound, hash('sha256', $passwordHash));
    }

    public static function regenerateOnPrivilegeChange(): void
    {
        self::start();
        session_regenerate_id(true);
        $_SESSION[self::KEY_LAST_REGENERATED] = time();
        $_SESSION[self::KEY_CSRF_TOKEN] = self::generateToken();
    }

    public static function getUserId(): ?string
    {
        self::start();
        $id = $_SESSION[self::KEY_USER_ID] ?? null;
        return is_string($id) && $id !== '' ? $id : null;
    }

    public static function getUserRole(): ?string
    {
        self::start();
        $role = $_SESSION[self::KEY_USER_ROLE] ?? null;
        return is_string($role) && $role !== '' ? $role : null;
    }

    public static function isAuthenticated(): bool
    {
        return self::getUserId() !== null;
    }

    public static function getCsrfToken(): string
    {
        self::start();
        $token = $_SESSION[self::KEY_CSRF_TOKEN] ?? null;
        if (!is_string($token) || strlen($token) < 32) {
            $token = self::generateToken();
            $_SESSION[self::KEY_CSRF_TOKEN] = $token;
        }

        return $token;
    }

    public static function verifyCsrfToken(?string $providedToken): bool
    {
        self::start();
        $expected = $_SESSION[self::KEY_CSRF_TOKEN] ?? null;

        if (!is_string($expected) || $expected === '' || !is_string($providedToken) || $providedToken === '') {
            return false;
        }

        return hash_equals($expected, $providedToken);
    }

    /**
     * @return array{idle_expires_in: int, absolute_expires_in: int}
     */
    public static function getSessionMeta(): array
    {
        self::start();
        $now = time();
        $createdAt = (int) ($_SESSION[self::KEY_CREATED_AT] ?? $now);
        $lastActivity = (int) ($_SESSION[self::KEY_LAST_ACTIVITY] ?? $now);

        return [
            'idle_expires_in' => max(0, ($lastActivity + self::getIdleLifetime()) - $now),
            'absolute_expires_in' => max(0, ($createdAt + self::getAbsoluteLifetime()) - $now),
        ];
    }

    public static function destroy(): void
    {
        if (session_status() !== PHP_SESSION_ACTIVE && PHP_SAPI !== 'cli') {
            self::start();
        }

        $_SESSION = [];

        if (PHP_SAPI !== 'cli' && ini_get('session.use_cookies')) {
            $params = session_get_cookie_params();
            setcookie(
                session_name(),
                '',
                [
                    'expires' => time() - 42000,
                    'path' => $params['path'] ?? '/',
                    'domain' => $params['domain'] ?? '',
                    'secure' => (bool) ($params['secure'] ?? false),
                    'httponly' => (bool) ($params['httponly'] ?? true),
                    'samesite' => $params['samesite'] ?? 'Lax',
                ]
            );
        }

        if (session_status() === PHP_SESSION_ACTIVE) {
            session_destroy();
        }
    }

    private static function enforceExpiryAndRotation(): void
    {
        if (!isset($_SESSION[self::KEY_USER_ID])) {
            return;
        }

        $now = time();
        $createdAt = (int) ($_SESSION[self::KEY_CREATED_AT] ?? 0);
        $lastActivity = (int) ($_SESSION[self::KEY_LAST_ACTIVITY] ?? 0);
        $lastRegenerated = (int) ($_SESSION[self::KEY_LAST_REGENERATED] ?? 0);

        $idleExpired = ($now - $lastActivity) > self::getIdleLifetime();
        $absoluteExpired = ($now - $createdAt) > self::getAbsoluteLifetime();

        if ($idleExpired || $absoluteExpired) {
            $_SESSION = [];
            session_regenerate_id(true);
            return;
        }

        $_SESSION[self::KEY_LAST_ACTIVITY] = $now;

        if (($now - $lastRegenerated) >= self::getRegenerateInterval()) {
            session_regenerate_id(true);
            $_SESSION[self::KEY_LAST_REGENERATED] = $now;
        }
    }

    private static function getIdleLifetime(): int
    {
        return max(300, Env::int('SESSION_IDLE_LIFETIME', 1800));
    }

    private static function getAbsoluteLifetime(): int
    {
        return max(900, Env::int('SESSION_ABSOLUTE_LIFETIME', 28800));
    }

    private static function getRegenerateInterval(): int
    {
        return max(180, Env::int('SESSION_REGENERATE_INTERVAL', 900));
    }

    private static function generateToken(): string
    {
        return bin2hex(random_bytes(32));
    }

    private static function isHttpsRequest(): bool
    {
        if (!empty($_SERVER['HTTPS']) && strtolower((string) $_SERVER['HTTPS']) !== 'off') {
            return true;
        }

        return (int) ($_SERVER['SERVER_PORT'] ?? 0) === 443;
    }
}
