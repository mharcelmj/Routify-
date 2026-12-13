<?php

declare(strict_types=1);

namespace App\Auth;

use App\Core\HttpException;

/**
 * Immutable representation of the currently authenticated Admin or Timekeeper.
 */
final class AuthContext
{
    private static ?self $current = null;

    /**
     * @param array{id: string, code: string, name: string, location: ?string}|null $assignedTerminal
     */
    public function __construct(
        public readonly string $id,
        public readonly string $fullName,
        public readonly string $username,
        public readonly string $email,
        public readonly string $role,
        public readonly bool $isActive,
        public readonly bool $mustChangePassword,
        public readonly ?string $lastLoginAt,
        public readonly ?array $assignedTerminal = null
    ) {
    }

    public static function setCurrent(?self $context): void
    {
        self::$current = $context;
    }

    public static function current(): ?self
    {
        return self::$current;
    }

    public static function requireCurrent(): self
    {
        if (self::$current === null) {
            throw HttpException::unauthorized('Authentication required.');
        }

        return self::$current;
    }

    public static function clear(): void
    {
        self::$current = null;
    }

    public function isAdmin(): bool
    {
        return $this->role === 'admin';
    }

    public function isTimekeeper(): bool
    {
        return $this->role === 'timekeeper';
    }

    public function getAssignedTerminalId(): ?string
    {
        return $this->assignedTerminal['id'] ?? null;
    }

    /**
     * @return array<string, mixed>
     */
    public function toArray(): array
    {
        return [
            'id' => $this->id,
            'full_name' => $this->fullName,
            'username' => $this->username,
            'email' => $this->email,
            'role' => $this->role,
            'is_active' => $this->isActive,
            'must_change_password' => $this->mustChangePassword,
            'last_login_at' => $this->lastLoginAt,
            'assigned_terminal' => $this->assignedTerminal,
        ];
    }
}
