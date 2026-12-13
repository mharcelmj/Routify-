<?php

declare(strict_types=1);

namespace App\Config;

use App\Core\Env;
use PDO;
use Throwable;

/**
 * PDO PostgreSQL connection manager for Supabase PostgreSQL.
 */
final class Database
{
    private static ?PDO $connection = null;

    public static function getConnection(): PDO
    {
        if (self::$connection instanceof PDO) {
            return self::$connection;
        }

        $host = Env::require('DB_HOST');
        $port = Env::get('DB_PORT', '5432');
        $name = Env::get('DB_NAME', 'postgres');
        $user = Env::require('DB_USER');
        $password = Env::require('DB_PASSWORD');
        $sslmode = Env::get('DB_SSLMODE', 'require');

        $dsn = sprintf(
            'pgsql:host=%s;port=%s;dbname=%s;sslmode=%s',
            $host,
            $port,
            $name,
            $sslmode
        );

        $pdo = new PDO($dsn, $user, $password, [
            PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
            PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
            PDO::ATTR_EMULATE_PREPARES => false,
            PDO::ATTR_STRINGIFY_FETCHES => false,
        ]);

        $timezone = Env::get('APP_TIMEZONE', 'Asia/Manila') ?? 'Asia/Manila';
        if (preg_match('/^[A-Za-z0-9_\/+\-]+$/', $timezone) === 1) {
            $pdo->exec("SET TIME ZONE '{$timezone}'");
        }

        self::$connection = $pdo;

        return self::$connection;
    }

    /**
     * Executes a callback inside a PostgreSQL transaction.
     * Supports nested calls transparently by reusing an active transaction.
     *
     * @template T
     * @param callable(PDO): T $callback
     * @return T
     */
    public static function transaction(callable $callback): mixed
    {
        $pdo = self::getConnection();
        $startedHere = !$pdo->inTransaction();

        if ($startedHere) {
            $pdo->beginTransaction();
        }

        try {
            $result = $callback($pdo);
            if ($startedHere && $pdo->inTransaction()) {
                $pdo->commit();
            }
            return $result;
        } catch (Throwable $e) {
            if ($startedHere && $pdo->inTransaction()) {
                $pdo->rollBack();
            }
            throw $e;
        }
    }

    public static function disconnect(): void
    {
        self::$connection = null;
    }
}
