<?php

declare(strict_types=1);

namespace App\Controllers;

use App\Auth\AuthContext;
use App\Core\PgHelper;
use App\Core\Request;
use App\Core\Response;
use App\Core\Validator;
use App\Services\DriverService;

/**
 * Admin REST endpoints for Driver Management.
 */
final class DriverController
{
    public function __construct(private readonly DriverService $driverService)
    {
    }

    public function index(Request $request): void
    {
        $pagination = PgHelper::pagination($request);
        $filters = [
            'is_active' => PgHelper::parseOptionalBoolQuery($request->query('is_active')),
            'search' => $request->query('search'),
        ];

        $result = $this->driverService->list($filters, $pagination['per_page'], $pagination['offset']);

        Response::ok(
            $result['items'],
            'Drivers retrieved.',
            PgHelper::paginationMeta($pagination['page'], $pagination['per_page'], $result['total'])
        );
    }

    public function show(Request $request): void
    {
        $id = PgHelper::requireUuid($request->param('id'), 'driver ID');
        Response::ok($this->driverService->getById($id), 'Driver retrieved.');
    }

    public function store(Request $request): void
    {
        $actor = AuthContext::requireCurrent();
        $payload = $this->validateDriverPayload($request->getBody());
        $driver = $this->driverService->create($actor, $payload, $request->getIpAddress());

        Response::created($driver, 'Driver created successfully.');
    }

    public function update(Request $request): void
    {
        $actor = AuthContext::requireCurrent();
        $id = PgHelper::requireUuid($request->param('id'), 'driver ID');
        $payload = $this->validateDriverPayload($request->getBody());
        $driver = $this->driverService->update($actor, $id, $payload, $request->getIpAddress());

        Response::ok($driver, 'Driver updated successfully.');
    }

    public function updateStatus(Request $request): void
    {
        $actor = AuthContext::requireCurrent();
        $id = PgHelper::requireUuid($request->param('id'), 'driver ID');
        $body = $request->getBody();

        $v = new Validator();
        $isActive = $v->requiredBool($body, 'is_active');
        $v->throwIfFailed();

        $driver = $this->driverService->updateStatus($actor, $id, $isActive, $request->getIpAddress());
        Response::ok($driver, 'Driver status updated successfully.');
    }

    /**
     * @param array<string, mixed> $body
     * @return array{
     *     full_name: string,
     *     license_number: string,
     *     contact_number: ?string,
     *     is_active: bool
     * }
     */
    private function validateDriverPayload(array $body): array
    {
        $v = new Validator();
        $fullName = $v->requiredString($body, 'full_name', 2, 150);
        $licenseNumber = strtoupper($v->requiredString($body, 'license_number', 3, 60));
        $contactNumber = $v->optionalString($body, 'contact_number', 30);
        $isActive = $v->optionalBool($body, 'is_active', true);
        $v->throwIfFailed();

        return [
            'full_name' => $fullName,
            'license_number' => $licenseNumber,
            'contact_number' => $contactNumber,
            'is_active' => $isActive,
        ];
    }
}
