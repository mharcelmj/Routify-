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
        $value = strtolower($this->requiredString($data, $field, 4, 255));
        if ($value !== '' && filter_var($value, FILTER_VALIDATE_EMAIL) === false) {
            $this->addError($field, "The {$field} field must be a valid email address.");
        }

        return $value;
    }

    /**
     * @param array<string, mixed> $data
     */
    public function requiredUsername(array $data, string $field): string
    {
        $value = $this->requiredString($data, $field, 3, 64);
        if ($value !== '' && preg_match('/^[a-zA-Z0-9._-]+$/', $value) !== 1) {
            $this->addError($field, "The {$field} field may only contain letters, numbers, dots, underscores, and hyphens.");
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
