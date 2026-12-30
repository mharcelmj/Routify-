<?php

declare(strict_types=1);

namespace App\Core;

/**
 * Input validation helper collecting field-level errors and throwing 422 on failure.
 */
final class Validator
{
    /** @var array<string, list<string>> */
    private array $errors = [];

    public function addError(string $field, string $message): void
    {
        $this->errors[$field][] = $message;
    }

    public function hasErrors(): bool
    {
        return $this->errors !== [];
    }

    /**
     * @return array<string, list<string>>
     */
    public function getErrors(): array
    {
        return $this->errors;
    }

    public function throwIfFailed(string $message = 'Validation failed.'): void
    {
        if ($this->hasErrors()) {
            throw HttpException::unprocessable($message, ['fields' => $this->errors]);
        }
    }

    /**
     * @param array<string, mixed> $data
     */
    public function requiredString(array $data, string $field, int $minLen = 1, int $maxLen = 255): string
    {
        $raw = $data[$field] ?? null;
        if (!is_string($raw)) {
            $this->addError($field, "The {$field} field is required and must be a string.");
            return '';
        }

        $value = trim($raw);
        $len = mb_strlen($value);
        if ($len < $minLen) {
            $this->addError($field, "The {$field} field must be at least {$minLen} character(s).");
        } elseif ($len > $maxLen) {
            $this->addError($field, "The {$field} field must not exceed {$maxLen} characters.");
        }

        return $value;
    }

    /**
     * @param array<string, mixed> $data
     */
    public function optionalString(array $data, string $field, int $maxLen = 500): ?string
    {
        if (!array_key_exists($field, $data) || $data[$field] === null) {
            return null;
        }

        if (!is_string($data[$field])) {
            $this->addError($field, "The {$field} field must be a string or null.");
            return null;
        }

        $value = trim($data[$field]);
        if ($value === '') {
            return null;
        }

        if (mb_strlen($value) > $maxLen) {
            $this->addError($field, "The {$field} field must not exceed {$maxLen} characters.");
        }

        return $value;
    }

    /**
     * @param array<string, mixed> $data
     */
    public function requiredEmail(array $data, string $field): string
    {
        $value = strtolower($this->requiredString($data, $field, 5, 255));
        if (
            $value !== ''
            && (filter_var($value, FILTER_VALIDATE_EMAIL) === false || !str_contains(substr($value, (int) strrpos($value, '@') + 1), '.'))
        ) {
            $this->addError($field, "The {$field} field must be a valid email address (e.g., staff@gmail.com).");
        }

        return $value;
    }

    /**
     * Validates a real person's full name (letters, spaces, periods, hyphens, apostrophes; no digits).
     *
     * @param array<string, mixed> $data
     */
    public function requiredPersonName(array $data, string $field, int $minLen = 2, int $maxLen = 150): string
    {
        $value = preg_replace('/\s+/', ' ', $this->requiredString($data, $field, $minLen, $maxLen)) ?? '';
        if ($value !== '') {
            $letterCount = preg_match_all('/\p{L}/u', $value);
            if ($letterCount < 2 || preg_match('/^[\p{L}][\p{L}\s\'.-]{1,149}$/u', $value) !== 1) {
                $this->addError(
                    $field,
                    'Full name must contain letters only (e.g., Juan Dela Cruz). Numbers and invalid symbols are not allowed.'
                );
            }
        }

        return $value;
    }

    /**
     * Validates a bus fleet number (e.g., 001, 101, DM-101, B-05).
     *
     * @param array<string, mixed> $data
     */
    public function requiredBusNumber(array $data, string $field): string
    {
        $value = strtoupper($this->requiredString($data, $field, 1, 20));
        if ($value !== '' && preg_match('/^(?:[A-Z]{1,4}-)?\d{1,5}[A-Z]?$/', $value) !== 1) {
            $this->addError(
                $field,
                'Bus number must be digits or a short prefix + digits (e.g., 001, 101, or DM-101).'
            );
        }

        return $value;
    }

    /**
     * Validates a Philippine LTO plate number (e.g., LAB 1234, LAD-4501, ABC 123, AB 1234).
     *
     * @param array<string, mixed> $data
     */
    public function requiredPlateNumber(array $data, string $field): string
    {
        $raw = strtoupper($this->requiredString($data, $field, 5, 12));
        $value = preg_replace('/\s+/', ' ', $raw) ?? $raw;
        if ($value !== '' && preg_match('/^[A-Z]{2,3}[\s-]\d{3,4}$/', $value) !== 1) {
            $this->addError(
                $field,
                'Plate number must follow Philippine LTO format: 2–3 letters, a space or hyphen, and 3–4 digits (e.g., LAB 1234 or LAD-4501).'
            );
        }

        return $value;
    }

    /**
     * Validates a Philippine LTO driver's license number (X00-00-000000, e.g., L02-18-004512).
     *
     * @param array<string, mixed> $data
     */
    public function requiredLicenseNumber(array $data, string $field): string
    {
        $value = strtoupper($this->requiredString($data, $field, 13, 13));
        if ($value !== '' && preg_match('/^[A-Z]\d{2}-\d{2}-\d{6}$/', $value) !== 1) {
            $this->addError(
                $field,
                'License number must follow Philippine LTO format: X00-00-000000 (e.g., L02-18-004512).'
            );
        }

        return $value;
    }

    /**
     * Validates an optional Philippine mobile number (09XXXXXXXXX or +639XXXXXXXXX).
     *
     * @param array<string, mixed> $data
     */
    public function optionalPhilippineMobile(array $data, string $field): ?string
    {
        $raw = $this->optionalString($data, $field, 20);
        if ($raw === null) {
            return null;
        }

        $normalized = preg_replace('/[\s-]+/', '', $raw) ?? $raw;
        if (preg_match('/^(?:09\d{9}|\+639\d{9})$/', $normalized) !== 1) {
            $this->addError(
                $field,
                'Contact number must be a valid Philippine mobile number: 09XXXXXXXXX or +639XXXXXXXXX (e.g., 09171234567).'
            );
            return $raw;
        }

        return $normalized;
    }

    /**
     * @param array<string, mixed> $data
     */
    public function requiredUsername(array $data, string $field): string
    {
        $value = $this->requiredString($data, $field, 3, 32);
        if ($value !== '' && preg_match('/^[a-zA-Z][a-zA-Z0-9._-]{2,31}$/', $value) !== 1) {
            $this->addError($field, "The {$field} field must start with a letter (3–32 chars) and contain only letters, numbers, dots, underscores, or hyphens (e.g., tk_mati).");
        }

        return $value;
    }

    /**
     * @param array<string, mixed> $data
     */
    public function requiredPassword(array $data, string $field, int $minLen = 8, int $maxLen = 128): string
    {
        $raw = $data[$field] ?? null;
        if (!is_string($raw) || $raw === '') {
            $this->addError($field, "The {$field} field is required.");
            return '';
        }

        if (str_contains($raw, "\0")) {
            $this->addError($field, "The {$field} field contains an unsupported character.");
            return '';
        }

        $len = strlen($raw);
        if ($len < $minLen) {
            $this->addError($field, "The {$field} field must be at least {$minLen} characters.");
        } elseif ($len > $maxLen) {
            $this->addError($field, "The {$field} field must not exceed {$maxLen} characters.");
        }

        return $raw;
    }

    /**
     * @param array<string, mixed> $data
     * @param list<string> $allowed
     */
    public function requiredEnum(array $data, string $field, array $allowed): string
    {
        $value = $this->requiredString($data, $field, 1, 64);
        if ($value !== '' && !in_array($value, $allowed, true)) {
            $this->addError($field, sprintf('The %s field must be one of: %s.', $field, implode(', ', $allowed)));
        }

        return $value;
    }

    /**
     * @param array<string, mixed> $data
     */
    public function requiredUuid(array $data, string $field): string
    {
        $raw = $data[$field] ?? null;
        if (!PgHelper::isUuid($raw)) {
            $this->addError($field, "The {$field} field must be a valid UUID.");
            return '';
        }

        return strtolower(trim((string) $raw));
    }

    /**
     * @param array<string, mixed> $data
     */
    public function optionalUuid(array $data, string $field): ?string
    {
        if (!array_key_exists($field, $data) || $data[$field] === null || $data[$field] === '') {
            return null;
        }

        if (!PgHelper::isUuid($data[$field])) {
            $this->addError($field, "The {$field} field must be a valid UUID or null.");
            return null;
        }

        return strtolower(trim((string) $data[$field]));
    }

    /**
     * @param array<string, mixed> $data
     */
    public function optionalPositiveInt(array $data, string $field, int $min = 1, int $max = 32767): ?int
    {
        if (!array_key_exists($field, $data) || $data[$field] === null || $data[$field] === '') {
            return null;
        }

        $raw = $data[$field];
        if (is_bool($raw) || filter_var($raw, FILTER_VALIDATE_INT) === false) {
            $this->addError($field, "The {$field} field must be an integer.");
            return null;
        }

        $value = (int) $raw;
        if ($value < $min || $value > $max) {
            $this->addError($field, "The {$field} field must be between {$min} and {$max}.");
            return null;
        }

        return $value;
    }

    /**
     * @param array<string, mixed> $data
     */
    public function optionalBool(array $data, string $field, bool $default = true): bool
    {
        if (!array_key_exists($field, $data) || $data[$field] === null) {
            return $default;
        }

        $raw = $data[$field];
        if (is_bool($raw)) {
            return $raw;
        }

        if ($raw === 1 || $raw === '1' || $raw === 'true') {
            return true;
        }

        if ($raw === 0 || $raw === '0' || $raw === 'false') {
            return false;
        }

        $this->addError($field, "The {$field} field must be a boolean.");
        return $default;
    }

    /**
     * @param array<string, mixed> $data
     */
    public function requiredBool(array $data, string $field): bool
    {
        if (!array_key_exists($field, $data) || $data[$field] === null) {
            $this->addError($field, "The {$field} field is required and must be a boolean.");
            return false;
        }

        return $this->optionalBool($data, $field, false);
    }

    /**
     * Validates a YYYY-MM-DD calendar date string.
     *
     * @param array<string, mixed> $data
     */
    public function requiredDate(array $data, string $field): string
    {
        $raw = $this->requiredString($data, $field, 10, 10);
        if ($raw === '') {
            return '';
        }

        $dt = \DateTimeImmutable::createFromFormat('!Y-m-d', $raw);
        $errors = \DateTimeImmutable::getLastErrors();
        $hasErrors = is_array($errors) && ($errors['warning_count'] > 0 || $errors['error_count'] > 0);

        if ($dt === false || $hasErrors || $dt->format('Y-m-d') !== $raw) {
            $this->addError($field, "The {$field} field must be a valid date in YYYY-MM-DD format.");
            return '';
        }

        return $raw;
    }

    /**
     * Validates a datetime/ISO-8601 timestamp and normalizes it to RFC3339 (DATE_ATOM).
     *
     * @param array<string, mixed> $data
     */
    public function requiredDateTime(array $data, string $field): string
    {
        $raw = $this->requiredString($data, $field, 10, 64);
        if ($raw === '') {
            return '';
        }

        return $this->parseDateTimeValue($raw, $field) ?? '';
    }

    /**
     * Validates an optional datetime/ISO-8601 timestamp and normalizes it to RFC3339 (DATE_ATOM).
     *
     * @param array<string, mixed> $data
     */
    public function optionalDateTime(array $data, string $field): ?string
    {
        if (!array_key_exists($field, $data) || $data[$field] === null || $data[$field] === '') {
            return null;
        }

        if (!is_string($data[$field])) {
            $this->addError($field, "The {$field} field must be a valid ISO-8601 timestamp string or null.");
            return null;
        }

        return $this->parseDateTimeValue(trim($data[$field]), $field);
    }

    private function parseDateTimeValue(string $raw, string $field): ?string
    {
        try {
            $tz = new \DateTimeZone(date_default_timezone_get() ?: 'Asia/Manila');
            $dt = new \DateTimeImmutable($raw, $tz);
            return $dt->format(DATE_ATOM);
        } catch (\Throwable) {
            $this->addError($field, "The {$field} field must be a valid ISO-8601 date/time timestamp.");
            return null;
        }
    }
}
