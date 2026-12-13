<?php

declare(strict_types=1);

namespace App\Core;

/**
 * Standardized JSON HTTP response emitter.
 */
final class Response
{
    /**
     * @param array<string, mixed>|null $meta
     */
    public static function ok(mixed $data = null, string $message = 'OK', ?array $meta = null): void
    {
        self::json([
            'success' => true,
            'message' => $message,
            'data' => $data,
            'meta' => $meta,
        ], 200);
    }

    /**
     * @param array<string, mixed>|null $meta
     */
    public static function created(mixed $data = null, string $message = 'Resource created.', ?array $meta = null): void
    {
        self::json([
            'success' => true,
            'message' => $message,
            'data' => $data,
            'meta' => $meta,
        ], 201);
    }

    public static function noContent(): void
    {
        http_response_code(204);
    }

    /**
     * @param array<string, mixed>|null $details
     */
    public static function error(
        int $statusCode,
        string $message,
        string $errorCode = 'ERROR',
        ?array $details = null
    ): void {
        $errorPayload = [
            'code' => $errorCode,
            'message' => $message,
        ];

        if ($details !== null && $details !== []) {
            $errorPayload['details'] = $details;
        }

        self::json([
            'success' => false,
            'error' => $errorPayload,
        ], $statusCode);
    }

    /**
     * @param array<string, mixed> $payload
     */
    public static function json(array $payload, int $statusCode = 200): void
    {
        if (!headers_sent()) {
            http_response_code($statusCode);
            header('Content-Type: application/json; charset=utf-8');
            header('X-Content-Type-Options: nosniff');
            header('Cache-Control: no-store, no-cache, must-revalidate, max-age=0');
        }

        echo json_encode(
            $payload,
            JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE
        );
    }
}
