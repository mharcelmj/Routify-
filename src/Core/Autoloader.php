<?php

declare(strict_types=1);

namespace App\Core;

/**
 * Zero-dependency PSR-4 autoloader for the App\ namespace.
 */
final class Autoloader
{
    private const PREFIX = 'App\\';

    private static bool $registered = false;

    public static function register(string $baseDir): void
    {
        if (self::$registered) {
            return;
        }

        $normalizedBase = rtrim($baseDir, '/\\') . DIRECTORY_SEPARATOR;

        spl_autoload_register(static function (string $class) use ($normalizedBase): void {
            if (!str_starts_with($class, self::PREFIX)) {
                return;
            }

            $relativeClass = substr($class, strlen(self::PREFIX));
            $file = $normalizedBase . str_replace('\\', DIRECTORY_SEPARATOR, $relativeClass) . '.php';

            if (is_file($file)) {
                require_once $file;
            }
        });

        self::$registered = true;
    }
}
