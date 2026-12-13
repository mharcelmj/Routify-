<?php

declare(strict_types=1);

namespace App\Middleware;

use App\Auth\AuthContext;
use App\Auth\SessionManager;
use App\Core\HttpException;
use App\Core\Request;
use App\Services\AuthService;

/**
 * Authentication, role-based access control, and CSRF middleware factories.
 */
final class AuthMiddleware
{
    private const STATE_CHANGING_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE'];

    public static function requireAuth(AuthService $authService): callable
    {
        return static function (Request $request, callable $next) use ($authService): void {
            $authService->resolveAuthenticatedUser();
            $next($request);
        };
    }

    public static function requireRole(string ...$allowedRoles): callable
    {
        return static function (Request $request, callable $next) use ($allowedRoles): void {
            $user = AuthContext::requireCurrent();
            if (!in_array($user->role, $allowedRoles, true)) {
                throw HttpException::forbidden(
                    sprintf('This endpoint requires one of the following roles: %s.', implode(', ', $allowedRoles))
                );
            }

            $next($request);
        };
    }

    public static function requireCsrf(): callable
    {
        return static function (Request $request, callable $next): void {
            if (in_array($request->getMethod(), self::STATE_CHANGING_METHODS, true)) {
                $token = $request->header('X-CSRF-Token');
                if (!SessionManager::verifyCsrfToken($token)) {
                    throw HttpException::forbidden(
                        'Invalid or missing CSRF token. Include the X-CSRF-Token header.',
                        'INVALID_CSRF_TOKEN'
                    );
                }
            }

            $next($request);
        };
    }
}
