<?php

declare(strict_types=1);

/**
 * Server-side authentication, role, and URL guard for Routify.
 *
 * - Protects /admin.html and /timekeeper.html so unauthorized visitors NEVER receive a single byte
 *   of dashboard HTML.
 * - Keeps already-signed-in staff on their own dashboard if they change the URL to /login.html,
 *   another role's console, or any invalid/tampered path.
 * - Keeps logged-out users on login.html or index.html if they tamper with the URL.
 */

use App\Auth\AuthContext;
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

// Never cache guarded responses so the browser Back button after Logout cannot reveal old screens
header('Cache-Control: no-store, no-cache, must-revalidate, max-age=0');
header('Pragma: no-cache');
header('Expires: 0');
header('X-Content-Type-Options: nosniff');
header('X-Frame-Options: SAMEORIGIN');
header('Referrer-Policy: strict-origin-when-cross-origin');
header('Cross-Origin-Opener-Policy: same-origin-allow-popups');

$baseDir = rtrim(str_replace('\\', '/', dirname((string) ($_SERVER['SCRIPT_NAME'] ?? '/'))), '/');
$redirectTo = static function (string $target) use ($baseDir): never {
    $location = ($baseDir === '' ? '' : $baseDir) . '/' . ltrim($target, '/');
    header('Location: ' . $location, true, 302);
    exit;
};

/**
 * Resolves the active authenticated user from session + Supabase, or returns null if unauthenticated.
 */
$resolveUser = static function (): ?AuthContext {
    if (!SessionManager::isAuthenticated()) {
        return null;
    }

    try {
        $pdo = Database::getConnection();
        $authService = new AuthService(
            new UserRepository($pdo),
            new ActivityLogRepository($pdo)
        );
        return $authService->resolveAuthenticatedUser();
    } catch (Throwable) {
        return null;
    }
};

$dashboardForRole = static function (?string $role): string {
    if ($role === 'admin') {
        return 'admin.html';
    }
    if ($role === 'timekeeper') {
        return 'timekeeper.html';
    }
    return 'login.html?denied=1';
};

$page = strtolower(trim((string) ($_GET['page'] ?? 'fallback')));

// 0. Guarded Public Commuter Page (/ and /index.html):
//    If signed in as Admin or Timekeeper, stay strictly locked on their dashboard until Logout.
if ($page === 'public') {
    $user = $resolveUser();
    if ($user !== null) {
        $redirectTo($dashboardForRole($user->role));
    }

    $indexFile = $projectRoot . '/public/index.html';
    if (!is_file($indexFile)) {
        $redirectTo('login.html');
    }

    header('Content-Type: text/html; charset=UTF-8');
    readfile($indexFile);
    exit;
}

// 1. Guarded Login Page: if already signed in, stay on their dashboard instead of showing login
if ($page === 'login') {
    $user = $resolveUser();
    if ($user !== null) {
        $redirectTo($dashboardForRole($user->role));
    }

    $loginFile = $projectRoot . '/public/login.html';
    if (!is_file($loginFile)) {
        $redirectTo('index.html');
    }

    header('Content-Type: text/html; charset=UTF-8');
    readfile($loginFile);
    exit;
}

// 2. Protected Staff Consoles (Admin & Timekeeper)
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

if (isset($protectedPages[$page])) {
    $target = $protectedPages[$page];
    $user = $resolveUser();

    if ($user === null) {
        $redirectTo('login.html?denied=1');
    }

    if ($user->role !== $target['role']) {
        $redirectTo($dashboardForRole($user->role));
    }

    if (!is_file($target['file'])) {
        $redirectTo('login.html?denied=1');
    }

    header('Content-Type: text/html; charset=UTF-8');
    readfile($target['file']);
    exit;
}

// 3. Fallback for ANY unknown or tampered URL: keep user on their current allowed page
$user = $resolveUser();
if ($user !== null) {
    $redirectTo($dashboardForRole($user->role));
}

$referer = (string) ($_SERVER['HTTP_REFERER'] ?? '');
$requestUri = strtolower((string) ($_SERVER['REQUEST_URI'] ?? ''));
if (
    str_contains(strtolower($referer), 'login')
    || preg_match('/(admin|timekeeper|staff|dashboard|page-guard)/', $requestUri) === 1
) {
    $redirectTo('login.html?denied=1');
}

$redirectTo('index.html');
