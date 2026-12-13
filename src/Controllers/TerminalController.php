<?php

declare(strict_types=1);

namespace App\Controllers;

use App\Auth\AuthContext;
use App\Core\PgHelper;
use App\Core\Request;
use App\Core\Response;
use App\Core\Validator;
use App\Services\TerminalService;

/**
 * Admin REST endpoints for Terminal / Checkpoint Management.
 */
final class TerminalController
{
    public function __construct(private readonly TerminalService $terminalService)
    {
    }

    public function index(Request $request): void
    {
        $pagination = PgHelper::pagination($request, 50, 100);
        $filters = [
            'is_active' => PgHelper::parseOptionalBoolQuery($request->query('is_active')),
            'has_timekeeper' => PgHelper::parseOptionalBoolQuery($request->query('has_timekeeper')),
            'search' => $request->query('search'),
        ];

        $result = $this->terminalService->list($filters, $pagination['per_page'], $pagination['offset']);

        Response::ok(
            $result['items'],
            'Terminals retrieved.',
            PgHelper::paginationMeta($pagination['page'], $pagination['per_page'], $result['total'])
        );
    }

    public function show(Request $request): void
    {
        $id = PgHelper::requireUuid($request->param('id'), 'terminal ID');
        Response::ok($this->terminalService->getById($id), 'Terminal retrieved.');
    }

    public function store(Request $request): void
    {
        $actor = AuthContext::requireCurrent();
        $payload = $this->validateTerminalPayload($request->getBody());
        $terminal = $this->terminalService->create($actor, $payload, $request->getIpAddress());

        Response::created($terminal, 'Terminal created successfully.');
    }

    public function update(Request $request): void
    {
        $actor = AuthContext::requireCurrent();
        $id = PgHelper::requireUuid($request->param('id'), 'terminal ID');
        $payload = $this->validateTerminalPayload($request->getBody());
        $terminal = $this->terminalService->update($actor, $id, $payload, $request->getIpAddress());

        Response::ok($terminal, 'Terminal updated successfully.');
    }

    public function updateStatus(Request $request): void
    {
        $actor = AuthContext::requireCurrent();
        $id = PgHelper::requireUuid($request->param('id'), 'terminal ID');
        $body = $request->getBody();

        $v = new Validator();
        $isActive = $v->requiredBool($body, 'is_active');
        $v->throwIfFailed();

        $terminal = $this->terminalService->updateStatus($actor, $id, $isActive, $request->getIpAddress());
        Response::ok($terminal, 'Terminal status updated successfully.');
    }

    /**
     * @param array<string, mixed> $body
     * @return array{
     *     code: string,
     *     name: string,
     *     location: ?string,
     *     description: ?string,
     *     is_active: bool
     * }
     */
    private function validateTerminalPayload(array $body): array
    {
        $v = new Validator();
        $code = strtoupper($v->requiredString($body, 'code', 2, 32));
        if ($code !== '' && preg_match('/^[A-Z0-9_-]+$/', $code) !== 1) {
            $v->addError('code', 'The code field may only contain uppercase letters, numbers, underscores, and hyphens.');
        }

        $name = $v->requiredString($body, 'name', 2, 120);
        $location = $v->optionalString($body, 'location', 255);
        $description = $v->optionalString($body, 'description', 1000);
        $isActive = $v->optionalBool($body, 'is_active', true);
        $v->throwIfFailed();

        return [
            'code' => $code,
            'name' => $name,
            'location' => $location,
            'description' => $description,
            'is_active' => $isActive,
        ];
    }
}
