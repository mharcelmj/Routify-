<?php

declare(strict_types=1);

namespace App\Core;

use RuntimeException;
use Throwable;

/**
 * Structured HTTP exception mapped to JSON error responses by ErrorHandler.
 */
final class HttpException extends RuntimeException
{
    private int $statusCode;
    private string $errorCode;
    /** @var array<string, mixed>|null */
    private ?array $details;

    /**
     * @param array<string, mixed>|null $details
     */
    public function __construct(
        int $statusCode,
        string $message,
        string $errorCode = 'HTTP_ERROR',
        ?array $details = null,
        ?Throwable $previous = null
    ) {
        parent::__construct($message, $statusCode, $previous);
        $this->statusCode = $statusCode;
        $this->errorCode = $errorCode;
        $this->details = $details;
    }

    public function getStatusCode(): int
    {
        return $this->statusCode;
    }

    public function getErrorCode(): string
    {
        return $this->errorCode;
    }

    /**
     * @return array<string, mixed>|null
     */
    public function getDetails(): ?array
    {
        return $this->details;
    }

    /** @param array<string, mixed>|null $details */
    public static function badRequest(string $message, ?array $details = null, string $code = 'BAD_REQUEST'): self
    {
        return new self(400, $message, $code, $details);
    }

    public static function unauthorized(string $message = 'Authentication required.', string $code = 'UNAUTHORIZED'): self
    {
        return new self(401, $message, $code);
    }

    public static function forbidden(string $message = 'You do not have permission to perform this action.', string $code = 'FORBIDDEN'): self
    {
        return new self(403, $message, $code);
    }

    public static function notFound(string $message = 'Requested resource was not found.', string $code = 'NOT_FOUND'): self
    {
        return new self(404, $message, $code);
    }

    public static function methodNotAllowed(string $message = 'HTTP method not allowed.', string $code = 'METHOD_NOT_ALLOWED'): self
    {
        return new self(405, $message, $code);
    }

    /** @param array<string, mixed>|null $details */
    public static function conflict(string $message, ?array $details = null, string $code = 'CONFLICT'): self
    {
        return new self(409, $message, $code, $details);
    }

    /** @param array<string, mixed>|null $details */
    public static function unprocessable(string $message = 'Validation failed.', ?array $details = null, string $code = 'VALIDATION_ERROR'): self
    {
        return new self(422, $message, $code, $details);
    }

    public static function tooManyRequests(string $message, string $code = 'TOO_MANY_REQUESTS'): self
    {
        return new self(429, $message, $code);
    }

    public static function internal(string $message = 'An internal server error occurred.', ?Throwable $previous = null): self
    {
        return new self(500, $message, 'INTERNAL_SERVER_ERROR', null, $previous);
    }
}
