<?php

declare(strict_types=1);

/**
 * CLI script to bootstrap an Admin account in Supabase PostgreSQL.
 *
 * Usage (interactive):
 *   php scripts/create_admin.php
 *
 * Usage (non-interactive):
 *   php scripts/create_admin.php --full-name="System Administrator" --username=admin --email=admin@davaomati.local --password="StrongPassword123!"
 *
 * Optional flag:
 *   --reset-if-exists   Reset password and re-activate if the username/email already exists as an admin.
 */

if (PHP_SAPI !== 'cli') {
    http_response_code(403);
    echo "This script can only be executed from the command line.\n";
    exit(1);
}

require_once dirname(__DIR__) . '/src/Core/Autoloader.php';

use App\Config\Database;
use App\Core\Autoloader;
use App\Core\Env;
use App\Repositories\ActivityLogRepository;
use App\Repositories\UserRepository;

Autoloader::register(dirname(__DIR__) . '/src');
Env::load(dirname(__DIR__) . '/.env');

$options = getopt('', [
    'full-name::',
    'username::',
    'email::',
    'password::',
    'reset-if-exists',
]);

$prompt = static function (string $label, ?string $default = null): string {
    $suffix = $default !== null ? " [{$default}]" : '';
    fwrite(STDOUT, "{$label}{$suffix}: ");
    $line = fgets(STDIN);
    $value = $line !== false ? trim($line) : '';
    return $value !== '' ? $value : ($default ?? '');
};

$fullName = is_string($options['full-name'] ?? null) ? trim($options['full-name']) : $prompt('Full Name', 'System Administrator');
$username = is_string($options['username'] ?? null) ? trim($options['username']) : $prompt('Username', 'admin');
$email = is_string($options['email'] ?? null) ? strtolower(trim($options['email'])) : strtolower($prompt('Email', 'admin@davaomati.local'));
$password = is_string($options['password'] ?? null) ? $options['password'] : $prompt('Password (min 8 chars)');
$resetIfExists = array_key_exists('reset-if-exists', $options);

if ($fullName === '' || strlen($username) < 3 || preg_match('/^[a-zA-Z0-9._-]+$/', $username) !== 1) {
    fwrite(STDERR, "Error: Valid full name and username (min 3 chars, letters/numbers/._-) are required.\n");
    exit(1);
}

if (filter_var($email, FILTER_VALIDATE_EMAIL) === false) {
    fwrite(STDERR, "Error: A valid email address is required.\n");
    exit(1);
}

if (strlen($password) < 8) {
    fwrite(STDERR, "Error: Password must be at least 8 characters long.\n");
    exit(1);
}

try {
    $pdo = Database::getConnection();
    $userRepo = new UserRepository($pdo);
    $activityLogs = new ActivityLogRepository($pdo);

    $existing = $userRepo->findByLoginIdentifier($username) ?? $userRepo->findByLoginIdentifier($email);
    $hash = password_hash($password, PASSWORD_DEFAULT);

    if ($existing !== null) {
        if (!$resetIfExists) {
            fwrite(STDERR, "Error: User '{$existing['username']}' ({$existing['email']}) already exists. Pass --reset-if-exists to reset an existing admin.\n");
            exit(1);
        }

        if ($existing['role'] !== 'admin') {
            fwrite(STDERR, "Error: Existing account '{$existing['username']}' has role '{$existing['role']}', not 'admin'. Refusing to overwrite.\n");
            exit(1);
        }

        Database::transaction(static function () use ($userRepo, $activityLogs, $existing, $hash): void {
            $userRepo->updatePassword($existing['id'], $hash, false);
            $userRepo->updateActiveStatus($existing['id'], true);
            $activityLogs->record(
                $existing['id'],
                'admin.cli_password_reset',
                'user',
                $existing['id'],
                sprintf('Admin account %s password reset via CLI script.', $existing['username']),
                null,
                ['is_active' => true, 'must_change_password' => false],
                'cli'
            );
        });

        fwrite(STDOUT, "Admin account reset and activated successfully.\n");
        fwrite(STDOUT, "  ID:       {$existing['id']}\n");
        fwrite(STDOUT, "  Username: {$existing['username']}\n");
        fwrite(STDOUT, "  Email:    {$existing['email']}\n");
        exit(0);
    }

    $created = Database::transaction(static function () use ($userRepo, $activityLogs, $fullName, $username, $email, $hash): array {
        $admin = $userRepo->create([
            'full_name' => $fullName,
            'username' => $username,
            'email' => $email,
            'password_hash' => $hash,
            'role' => 'admin',
            'is_active' => true,
            'must_change_password' => false,
        ]);

        $activityLogs->record(
            $admin['id'],
            'admin.cli_created',
            'user',
            $admin['id'],
            sprintf('Admin account %s created via CLI script.', $admin['username']),
            null,
            [
                'username' => $admin['username'],
                'email' => $admin['email'],
                'role' => 'admin',
            ],
            'cli'
        );

        return $admin;
    });

    fwrite(STDOUT, "Admin account created successfully.\n");
    fwrite(STDOUT, "  ID:       {$created['id']}\n");
    fwrite(STDOUT, "  Name:     {$created['full_name']}\n");
    fwrite(STDOUT, "  Username: {$created['username']}\n");
    fwrite(STDOUT, "  Email:    {$created['email']}\n");
    exit(0);
} catch (Throwable $e) {
    fwrite(STDERR, 'Error: ' . $e->getMessage() . "\n");
    exit(1);
}
