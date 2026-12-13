<?php

declare(strict_types=1);

namespace App\Core;

use ErrorException;
use PDOException;
use Throwable;

/**
 * Global exception and PHP error handler emitting safe JSON error payloads.
 */
final class ErrorHandler
{
    public static function register(): void
    {
        set_error_handler(static function (int $severity, string $message, string $file, int $line): bool {
            if (!(error_reporting() & $severity)) {
                return false;
            }
            throw new ErrorException($message, 0, $severity, $file, $line);
        });

        set_exception_handler([self::class, 'handleException']);
    }

    public static function handleException(Throwable $e): void
    {
        if ($e instanceof HttpException) {
            Response::error(
                $e->getStatusCode(),
                $e->getMessage(),
                $e->getErrorCode(),
                $e->getDetails()
            );
            return;
        }

        if ($e instanceof PDOException) {
            self::handlePdoException($e);
            return;
        }

        $debug = Env::bool('APP_DEBUG', false);
        $details = $debug ? [
            'exception' => $e::class,
            'message' => $e->getMessage(),
            'file' => $e->getFile(),
            'line' => $e->getLine(),
        ] : null;

        Response::error(
            500,
            $debug ? $e->getMessage() : 'An unexpected server error occurred.',
            'INTERNAL_SERVER_ERROR',
            $details
        );
    }

    private static function handlePdoException(PDOException $e): void
    {
        $sqlState = PgHelper::sqlState($e);
        $constraint = PgHelper::extractConstraintName($e);
        $debug = Env::bool('APP_DEBUG', false);

        switch ($sqlState) {
            case '23505': // unique_violation
                Response::error(
                    409,
                    self::mapUniqueConstraintMessage($constraint),
                    'DUPLICATE_RESOURCE',
                    $constraint !== null ? ['constraint' => $constraint] : null
                );
                return;

            case '23503': // foreign_key_violation
                Response::error(
                    409,
                    'Operation violates a related record reference or referenced record does not exist.',
                    'FOREIGN_KEY_VIOLATION',
                    $constraint !== null ? ['constraint' => $constraint] : null
                );
                return;

            case '23514': // check_violation
                Response::error(
                    422,
                    'Submitted data violates a database integrity constraint.',
                    'CHECK_VIOLATION',
                    $constraint !== null ? ['constraint' => $constraint] : null
                );
                return;

            case '22P02': // invalid_text_representation (e.g., invalid UUID)
                Response::error(
                    400,
                    'Invalid identifier or parameter format.',
                    'INVALID_INPUT_SYNTAX'
                );
                return;

            case 'P0001': // raise_exception from PostgreSQL trigger
                Response::error(
                    409,
                    PgHelper::extractRaisedMessage($e),
                    'BUSINESS_RULE_VIOLATION'
                );
                return;

            default:
                $details = $debug ? [
                    'sqlstate' => $sqlState,
                    'message' => $e->getMessage(),
                ] : null;
                Response::error(
                    500,
                    $debug ? ('Database error: ' . $e->getMessage()) : 'A database error occurred.',
                    'DATABASE_ERROR',
                    $details
                );
                return;
        }
    }

    private static function mapUniqueConstraintMessage(?string $constraint): string
    {
        return match ($constraint) {
            'uq_users_username_lower' => 'A user with this username already exists.',
            'uq_users_email_lower' => 'A user with this email address already exists.',
            'uq_terminals_code_lower' => 'A terminal with this code already exists.',
            'uq_terminals_name_lower' => 'A terminal with this name already exists.',
            'uq_active_timekeeper_per_terminal' => 'This terminal already has an active assigned timekeeper.',
            'uq_active_terminal_per_timekeeper' => 'This timekeeper is already actively assigned to another terminal.',
            'uq_buses_bus_number_lower' => 'A bus with this bus number already exists.',
            'uq_buses_plate_number_lower' => 'A bus with this plate number already exists.',
            'uq_drivers_license_lower' => 'A driver with this license number already exists.',
            'uq_routes_code_lower' => 'A route with this route code already exists.',
            'uq_active_dispatch_bus_date' => 'An active daily dispatch already exists for this bus on that operating date.',
            'uq_trips_code_lower' => 'A trip with this trip code already exists.',
            'uq_primary_driver_per_trip' => 'This trip already has a primary driver assigned.',
            default => 'A record with the same unique identifier already exists.',
        };
    }
}
