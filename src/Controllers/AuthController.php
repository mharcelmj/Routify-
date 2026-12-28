<?php

declare(strict_types=1);

namespace App\Controllers;

use App\Auth\AuthContext;
use App\Auth\RememberedUserCookie;
use App\Auth\SessionManager;
use App\Core\Request;
use App\Core\Response;
use App\Core\Validator;
use App\Services\AuthService;

/**
 * REST endpoints for Admin & Timekeeper authentication and session lifecycle.
 */
final class AuthController
{
    public function __construct(private readonly AuthService $authService)
    {
    }

    public function login(Request $request): void
    {
        $body = $request->getBody();
        $v = new Validator();

        // Accept either "identifier" or "username" or "email" for Postman/frontend ergonomics
        $identifierField = array_key_exists('identifier', $body)
            ? 'identifier'
            : (array_key_exists('username', $body) ? 'username' : 'email');

        $identifier = $v->requiredString($body, $identifierField, 3, 255);
        $password = $v->requiredPassword($body, 'password', 1, 128);
        $remember = $v->optionalBool($body, 'remember', false);
        $v->throwIfFailed();

        $result = $this->authService->login($identifier, $password, $request->getIpAddress());

        // Cookie preference: keep (or drop) the username for the next visit to the sign-in page.
        if ($remember) {
            RememberedUserCookie::remember((string) $result['user']['username']);
        } else {
            RememberedUserCookie::forget();
        }

        Response::ok($result, 'Signed in successfully.');
    }

    public function googleLogin(Request $request): void
    {
        $body = $request->getBody();
        $v = new Validator();
        $credential = $v->requiredString($body, 'credential', 20, 8192);
        $remember = $v->optionalBool($body, 'remember', true);
        $v->throwIfFailed();

        $result = $this->authService->loginWithGoogle($credential, $request->getIpAddress());

        if ($remember) {
            RememberedUserCookie::remember((string) $result['user']['username']);
        } else {
            RememberedUserCookie::forget();
        }

        Response::ok($result, 'Signed in with Google successfully.');
    }

    public function register(Request $request): void
    {
        $body = $request->getBody();
        $v = new Validator();

        $fullName = $v->requiredPersonName($body, 'full_name', 2, 150);
        $username = $v->requiredUsername($body, 'username');
        $email = $v->requiredEmail($body, 'email');
        $password = $v->requiredPassword($body, 'password', 8, 128);
        $confirmPassword = $body['confirm_password'] ?? null;
        if (!is_string($confirmPassword) || !hash_equals($password, $confirmPassword)) {
            $v->addError('confirm_password', 'Passwords do not match.');
        }
        $requestedTerminalId = $v->optionalUuid($body, 'requested_terminal_id');
        $v->throwIfFailed();

        $account = $this->authService->registerTimekeeper([
            'full_name' => $fullName,
            'username' => $username,
            'email' => $email,
            'password' => $password,
            'requested_terminal_id' => $requestedTerminalId,
        ], $request->getIpAddress());

        Response::created(
            $account,
            'Timekeeper account created! Your registration is now pending administrator approval before you can sign in.'
        );
    }

    public function googleRegister(Request $request): void
    {
        $body = $request->getBody();
        $v = new Validator();
        $credential = $v->requiredString($body, 'credential', 20, 8192);
        $requestedTerminalId = $v->optionalUuid($body, 'requested_terminal_id');
        $v->throwIfFailed();

        $account = $this->authService->registerTimekeeperWithGoogle(
            $credential,
            $requestedTerminalId,
            $request->getIpAddress()
        );

        Response::created(
            $account,
            'Google timekeeper account registered! Please wait for administrator approval before signing in.'
        );
    }

    public function logout(Request $request): void
    {
        $this->authService->logout($request->getIpAddress());
        Response::ok(null, 'Signed out successfully.');
    }

    public function me(Request $request): void
    {
        $user = AuthContext::requireCurrent();

        Response::ok([
            'user' => $user->toArray(),
            'csrf_token' => SessionManager::getCsrfToken(),
            'session' => SessionManager::getSessionMeta(),
            'time_rules' => \App\Core\TimeRules::enabled(),
        ], 'Authenticated session active.');
    }

    public function csrf(Request $request): void
    {
        Response::ok([
            'csrf_token' => SessionManager::getCsrfToken(),
            'authenticated' => SessionManager::isAuthenticated(),
            'remembered_username' => RememberedUserCookie::read(),
        ], 'CSRF token issued.');
    }

    public function changePassword(Request $request): void
    {
        $actor = AuthContext::requireCurrent();
        $body = $request->getBody();
        $v = new Validator();

        $currentPassword = $v->requiredPassword($body, 'current_password', 1, 128);
        $newPassword = $v->requiredPassword($body, 'new_password', 8, 128);
        $confirmPassword = $body['confirm_password'] ?? null;

        if ($confirmPassword !== null && (!is_string($confirmPassword) || !hash_equals($newPassword, $confirmPassword))) {
            $v->addError('confirm_password', 'The confirm_password field must match new_password.');
        }

        $v->throwIfFailed();

        $result = $this->authService->changePassword(
            $actor,
            $currentPassword,
            $newPassword,
            $request->getIpAddress()
        );

        Response::ok($result, 'Password updated successfully.');
    }
}
