<?php

declare(strict_types=1);

namespace App\Core;

use PDOException;

/**
 * Utility helpers for PostgreSQL / PDO pgsql interoperability.
 */
final class PgHelper
{
    private const UUID_REGEX = '/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i';

    public static function isUuid(mixed $value): bool
    {
        return is_string($value) && preg_match(self::UUID_REGEX, trim($value)) === 1;
    }

    public static function requireUuid(mixed $value, string $label = 'ID'): string
    {
        if (!self::isUuid($value)) {
            throw HttpException::badRequest("Invalid {$label} format. Expected a valid UUID.");
        }

        return strtolower(trim((string) $value));
    }

    /**
     * Normalizes PostgreSQL boolean values (bool, 't'/'f', 'true'/'false', 1/0).
     */
    public static function toBool(mixed $value): bool
    {
        if (is_bool($value)) {
            return $value;
        }

        if (is_int($value)) {
            return $value === 1;
        }

        if (is_string($value)) {
            return in_array(strtolower(trim($value)), ['t', 'true', '1', 'yes', 'on'], true);
        }

        return false;
    }

    /**
     * Converts a PHP boolean to a PostgreSQL literal string safe for PDO parameter binding.
     */
    public static function boolParam(bool $value): string
    {
        return $value ? 'true' : 'false';
    }

    /**
     * Parses an optional query string boolean filter ('true'/'false'/'1'/'0').
     */
    public static function parseOptionalBoolQuery(?string $value): ?bool
    {
        if ($value === null || trim($value) === '') {
            return null;
        }

        return match (strtolower(trim($value))) {
            '1', 'true', 'yes' => true,
            '0', 'false', 'no' => false,
            default => throw HttpException::badRequest("Invalid boolean query value: '{$value}'."),
        };
    }

    /**
     * Encodes an associative array for PostgreSQL JSONB columns.
     *
     * @param array<string|int, mixed>|null $data
     */
    public static function toJsonb(?array $data): ?string
    {
        if ($data === null) {
            return null;
        }

        $encoded = json_encode($data, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
        return $encoded === false ? '{}' : $encoded;
    }

    /**
     * Decodes a PostgreSQL JSONB column value into a PHP array.
     *
     * @return array<string|int, mixed>|null
     */
    public static function fromJsonb(mixed $value): ?array
    {
        if ($value === null) {
            return null;
        }

        if (is_array($value)) {
            return $value;
        }

        if (is_string($value) && $value !== '') {
            $decoded = json_decode($value, true);
            return is_array($decoded) ? $decoded : null;
        }

        return null;
    }

    /**
     * Escapes LIKE/ILIKE wildcard characters using backslash escape.
     */
    public static function escapeLike(string $term): string
    {
        return str_replace(['\\', '%', '_'], ['\\\\', '\\%', '\\_'], $term);
    }

    /**
     * Extracts normalized pagination parameters from a Request.
     *
     * @return array{page: int, per_page: int, offset: int}
     */
    public static function pagination(Request $request, int $defaultPerPage = 25, int $maxPerPage = 100): array
    {
        $page = max(1, (int) ($request->query('page') ?? 1));
        $perPage = (int) ($request->query('per_page') ?? $defaultPerPage);
        $perPage = max(1, min($maxPerPage, $perPage));

        return [
            'page' => $page,
            'per_page' => $perPage,
            'offset' => ($page - 1) * $perPage,
        ];
    }

    /**
     * Builds standardized pagination metadata.
     *
     * @return array{page: int, per_page: int, total: int, total_pages: int}
     */
    public static function paginationMeta(int $page, int $perPage, int $total): array
    {
        return [
            'page' => $page,
            'per_page' => $perPage,
            'total' => $total,
            'total_pages' => $total === 0 ? 0 : (int) ceil($total / $perPage),
        ];
    }

    /**
     * Extracts PostgreSQL SQLSTATE code from PDOException.
     */
    public static function sqlState(PDOException $e): string
    {
        if (isset($e->errorInfo[0]) && is_string($e->errorInfo[0])) {
            return $e->errorInfo[0];
        }

        return (string) $e->getCode();
    }

    /**
     * Extracts the PostgreSQL constraint name (if present) from a PDOException message.
     */
    public static function extractConstraintName(PDOException $e): ?string
    {
        if (preg_match('/constraint "([^"]+)"/', $e->getMessage(), $matches) === 1) {
            return $matches[1];
        }

        return null;
    }

    /**
     * Extracts a clean human-readable message from a PostgreSQL RAISE EXCEPTION (P0001).
     */
    public static function extractRaisedMessage(PDOException $e): string
    {
        $msg = $e->getMessage();
        if (preg_match('/ERROR:\s*(.+?)(?:\n|CONTEXT:|$)/s', $msg, $matches) === 1) {
            return trim($matches[1]);
        }

        return 'Database validation rule rejected this operation.';
    }
}
