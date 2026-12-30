<?php

declare(strict_types=1);

namespace App\Controllers;

use App\Auth\AuthContext;
use App\Core\PgHelper;
use App\Core\Request;
use App\Core\Response;
use App\Core\Validator;
use App\Services\TimekeeperService;

/**
 * Admin REST endpoints for Timekeeper Accounts, 1-to-1 Terminal Assignments, and Password Resets.
 */
final class TimekeeperController
{
    public function __construct(private readonly TimekeeperService $timekeeperService)
    {
    }

    public function index(Request $request): void
    {
        $pagination = PgHelper::pagination($request);

        $terminalId = $request->query('terminal_id');
        if ($terminalId !== null && $terminalId !== '') {
            $terminalId = PgHelper::requireUuid($terminalId, 'terminal_id');
        } else {
            $terminalId = null;
        }

        $filters = [
            'is_active' => PgHelper::parseOptionalBoolQuery($request->query('is_active')),
            'approval_status' => $request->query('approval_status'),
            'assigned' => PgHelper::parseOptionalBoolQuery($request->query('assigned')),
            'terminal_id' => $terminalId,
            'search' => $request->query('search'),
        ];

        $result = $this->timekeeperService->list($filters, $pagination['per_page'], $pagination['offset']);

        Response::ok(
            $result['items'],
            'Timekeepers retrieved.',
            PgHelper::paginationMeta($pagination['page'], $pagination['per_page'], $result['total'])
        );
    }

    public function listAssignments(Request $request): void
    {
        $pagination = PgHelper::pagination($request, 50, 100);
        $isActiveParam = $request->query('is_active');
        $isActive = $isActiveParam !== null
            ? PgHelper::parseOptionalBoolQuery($isActiveParam)
            : true;

        $result = $this->timekeeperService->listAssignments($isActive, $pagination['per_page'], $pagination['offset']);

        Response::ok(
            $result['items'],
            'Timekeeper assignments retrieved.',
            PgHelper::paginationMeta($pagination['page'], $pagination['per_page'], $result['total'])
        );
    }

    public function show(Request $request): void
    {
        $id = PgHelper::requireUuid($request->param('id'), 'timekeeper ID');
        Response::ok($this->timekeeperService->getById($id), 'Timekeeper details retrieved.');
    }

    public function store(Request $request): void
    {
        $actor = AuthContext::requireCurrent();
        $body = $request->getBody();

        $v = new Validator();
        $fullName = $v->requiredPersonName($body, 'full_name', 2, 150);
        $username = $v->requiredUsername($body, 'username');
        $email = $v->requiredEmail($body, 'email');
        $password = $v->requiredPassword($body, 'password', 8, 128);
        $isActive = $v->optionalBool($body, 'is_active', true);
        $mustChangePassword = $v->optionalBool($body, 'must_change_password', true);
        $terminalId = $v->optionalUuid($body, 'terminal_id');
        $v->throwIfFailed();

        $timekeeper = $this->timekeeperService->create($actor, [
            'full_name' => $fullName,
            'username' => $username,
            'email' => $email,
            'password' => $password,
            'is_active' => $isActive,
            'must_change_password' => $mustChangePassword,
            'terminal_id' => $terminalId,
        ], $request->getIpAddress());

        Response::created($timekeeper, 'Timekeeper created successfully.');
    }

    public function update(Request $request): void
    {
        $actor = AuthContext::requireCurrent();
        $id = PgHelper::requireUuid($request->param('id'), 'timekeeper ID');
        $body = $request->getBody();

        $v = new Validator();
        $fullName = $v->requiredPersonName($body, 'full_name', 2, 150);
        $username = $v->requiredUsername($body, 'username');
        $email = $v->requiredEmail($body, 'email');
        // Omitted means "leave as is", never "activate"
        $isActive = array_key_exists('is_active', $body) ? $v->requiredBool($body, 'is_active') : null;
        $v->throwIfFailed();

        $timekeeper = $this->timekeeperService->update($actor, $id, [
            'full_name' => $fullName,
            'username' => $username,
            'email' => $email,
            'is_active' => $isActive,
        ], $request->getIpAddress());

        Response::ok($timekeeper, 'Timekeeper updated successfully.');
    }

    public function updateStatus(Request $request): void
    {
        $actor = AuthContext::requireCurrent();
        $id = PgHelper::requireUuid($request->param('id'), 'timekeeper ID');
        $body = $request->getBody();

        $v = new Validator();
        $isActive = $v->requiredBool($body, 'is_active');
        $v->throwIfFailed();

        $timekeeper = $this->timekeeperService->updateStatus($actor, $id, $isActive, $request->getIpAddress());
        Response::ok($timekeeper, 'Timekeeper status updated successfully.');
    }

    public function approve(Request $request): void
    {
        $actor = AuthContext::requireCurrent();
        $id = PgHelper::requireUuid($request->param('id'), 'timekeeper ID');
        $body = $request->getBody();

        $v = new Validator();
        $terminalId = $v->optionalUuid($body, 'terminal_id');
        $v->throwIfFailed();

        $timekeeper = $this->timekeeperService->approve($actor, $id, $terminalId, $request->getIpAddress());
        Response::ok($timekeeper, 'Timekeeper account approved successfully.');
    }

    public function reject(Request $request): void
    {
        $actor = AuthContext::requireCurrent();
        $id = PgHelper::requireUuid($request->param('id'), 'timekeeper ID');

        $timekeeper = $this->timekeeperService->reject($actor, $id, $request->getIpAddress());
        Response::ok($timekeeper, 'Timekeeper registration declined.');
    }

    public function assignTerminal(Request $request): void
    {
        $actor = AuthContext::requireCurrent();
        $id = PgHelper::requireUuid($request->param('id'), 'timekeeper ID');
        $body = $request->getBody();

        $v = new Validator();
        $terminalId = $v->requiredUuid($body, 'terminal_id');
        $v->throwIfFailed();

        $timekeeper = $this->timekeeperService->assignTerminal($actor, $id, $terminalId, $request->getIpAddress());
        Response::ok($timekeeper, 'Timekeeper assigned to terminal successfully.');
    }

    public function unassignTerminal(Request $request): void
    {
        $actor = AuthContext::requireCurrent();
        $id = PgHelper::requireUuid($request->param('id'), 'timekeeper ID');

        $timekeeper = $this->timekeeperService->unassignTerminal($actor, $id, $request->getIpAddress());
        Response::ok($timekeeper, 'Timekeeper unassigned from terminal successfully.');
    }

    public function resetPassword(Request $request): void
    {
        $actor = AuthContext::requireCurrent();
        $id = PgHelper::requireUuid($request->param('id'), 'timekeeper ID');
        $body = $request->getBody();

        $v = new Validator();
        $newPassword = $v->requiredPassword($body, 'new_password', 8, 128);
        $mustChangePassword = $v->optionalBool($body, 'must_change_password', true);
        $v->throwIfFailed();

        $timekeeper = $this->timekeeperService->resetPassword(
            $actor,
            $id,
            $newPassword,
            $mustChangePassword,
            $request->getIpAddress()
        );

        Response::ok($timekeeper, 'Timekeeper password reset successfully.');
    }
}
