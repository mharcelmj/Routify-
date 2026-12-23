<?php

declare(strict_types=1);

/**
 * Server-side authentication & role guard for protected staff pages (admin.html, timekeeper.html).
 *
 * Ensures unauthenticated visitors or users with the wrong role NEVER receive a single byte of
 * Admin or Timekeeper HTML — even if they type /admin.html directly or disable JavaScript.
 */

use App\Auth\SessionManager;
use App\Config\Database;
use App\Core\Autoloader;
use App\Core\Env;
use App\Repositories\ActivityLogRepository;
use App\Repositories\UserRepository;
use App\Services\AuthService;

$projectRoot = dirname(__DIR__);

// Never leak internal PHP warnings or server file paths in protected page responses
ini_set('display_errors', '0');

require_once $projectRoot . '/src/Core/Autoloader.php';
Autoloader::register($projectRoot . '/src');
Env::load($projectRoot . '/.env');
date_default_timezone_set(Env::get('APP_TIMEZONE', 'Asia/Manila') ?? 'Asia/Manila');

// Never cache protected pages so the browser Back button after Logout cannot reveal old screens
header('Cache-Control: no-store, no-cache, must-revalidate, max-age=0');
header('Pragma: no-cache');
header('Expires: 0');
header('X-Content-Type-Options: nosniff');
header('X-Frame-Options: SAMEORIGIN');
header('Referrer-Policy: strict-origin-when-cross-origin');

$baseDir = rtrim(str_replace('\\', '/', dirname((string) ($_SERVER['SCRIPT_NAME'] ?? '/'))), '/');
$redirectTo = static function (string $target) use ($baseDir): never {
    $location = ($baseDir === '' ? '' : $baseDir) . '/' . ltrim($target, '/');
    header('Location: ' . $location, true, 302);
    exit;
};

$page = strtolower(trim((string) ($_GET['page'] ?? '')));
$protectedPages = [
    'admin' => [
        'role' => 'admin',
        'file' => $projectRoot . '/views/admin.html',
    ],
    'timekeeper' => [
        'role' => 'timekeeper',
        'file' => $projectRoot . '/views/timekeeper.html',
    ],
];

if (!isset($protectedPages[$page])) {
    http_response_code(404);
    header('Content-Type: text/plain; charset=UTF-8');
    echo 'Not Found';
    exit;
}

$target = $protectedPages[$page];

// Fast check: if there is no active authenticated PHP session, redirect immediately
if (!SessionManager::isAuthenticated()) {
    $redirectTo('login.html?denied=1');
}

// Verify session user still exists, is active, and check their authoritative role in Supabase
try {
    $pdo = Database::getConnection();
    $authService = new AuthService(
        new UserRepository($pdo),
        new ActivityLogRepository($pdo)
    );
    $user = $authService->resolveAuthenticatedUser();
} catch (Throwable $e) {
    $redirectTo('login.html?denied=1');
}

// Enforce strict role separation between Admin and Timekeeper consoles
if ($user->role !== $target['role']) {
    if ($user->role === 'admin') {
        $redirectTo('admin.html');
    }
    if ($user->role === 'timekeeper') {
        $redirectTo('timekeeper.html');
    }
    $redirectTo('login.html?denied=1');
}

if (!is_file($target['file'])) {
    http_response_code(500);
    header('Content-Type: text/plain; charset=UTF-8');
    echo 'Protected view template is missing.';
    exit;
}

header('Content-Type: text/html; charset=UTF-8');
readfile($target['file']);
exit;
