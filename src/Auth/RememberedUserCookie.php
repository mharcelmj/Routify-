<?php

declare(strict_types=1);

namespace App\Auth;

/**
 * "Remember my username" preference for the staff sign-in page.
 *
 * Stores only the username (never a password or session id) in a PHP cookie
 * for 30 days, so a timekeeper at a terminal does not have to retype it.
 * The cookie is HttpOnly: the browser sends it back and PHP reads it in
 * GET /v1/auth/csrf, which hands the value to the login page.
 */
final class RememberedUserCookie
{
    public const NAME = 'routify_remember_user';
    private const LIFETIME_DAYS = 30;

    public static function remember(string $username): void
    {
        self::write($username, time() + self::LIFETIME_DAYS * 86400);
    }

    public static function forget(): void
    {
        if (isset($_COOKIE[self::NAME])) {
            self::write('', time() - 3600);
            unset($_COOKIE[self::NAME]);
        }
    }

    /** The remembered username, or null when none (or a tampered value) is stored. */
    public static function read(): ?string
    {
        $value = $_COOKIE[self::NAME] ?? null;
        if (!is_string($value) || !self::isValidUsername($value)) {
            return null;
        }

        return $value;
    }

    private static function isValidUsername(string $value): bool
    {
        return preg_match('/^[A-Za-z0-9._@-]{3,255}$/', $value) === 1;
    }

    private static function write(string $value, int $expires): void
    {
        if (PHP_SAPI === 'cli' || headers_sent()) {
            return;
        }
        if ($value !== '' && !self::isValidUsername($value)) {
            return;
        }

        $https = (!empty($_SERVER['HTTPS']) && strtolower((string) $_SERVER['HTTPS']) !== 'off')
            || (int) ($_SERVER['SERVER_PORT'] ?? 0) === 443
            || strtolower((string) ($_SERVER['HTTP_X_FORWARDED_PROTO'] ?? '')) === 'https';

        setcookie(self::NAME, $value, [
            'expires' => $expires,
            'path' => '/',
            'secure' => $https,
            'httponly' => true,
            'samesite' => 'Lax',
        ]);
    }
}
