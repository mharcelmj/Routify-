<?php

declare(strict_types=1);

namespace App\Controllers;

use App\Auth\AuthContext;
use App\Core\HttpException;
use App\Core\PgHelper;
use App\Core\Request;
use App\Core\Response;
use App\Core\Validator;
use App\Services\BusService;

/**
 * Admin REST endpoints for Bus Management.
 */
final class BusController
{
    public function __construct(private readonly BusService $busService)
    {
    }

    public function index(Request $request): void
    {
        $pagination = PgHelper::pagination($request);

        $busType = $request->query('bus_type');
        if ($busType !== null && $busType !== '' && !in_array($busType, BusService::VALID_TYPES, true)) {
            throw HttpException::badRequest('Invalid bus_type filter. Allowed: ac, non_ac.');
        }

        $status = $request->query('status');
        if ($status !== null && $status !== '' && !in_array($status, BusService::VALID_STATUSES, true)) {
            throw HttpException::badRequest('Invalid status filter. Allowed: active, maintenance, inactive.');
        }

        $filters = [
            'bus_type' => $busType !== '' ? $busType : null,
            'status' => $status !== '' ? $status : null,
            'is_active' => PgHelper::parseOptionalBoolQuery($request->query('is_active')),
            'search' => $request->query('search'),
        ];

        $result = $this->busService->list($filters, $pagination['per_page'], $pagination['offset']);

        Response::ok(
            $result['items'],
            'Buses retrieved.',
            PgHelper::paginationMeta($pagination['page'], $pagination['per_page'], $result['total'])
        );
    }

    public function show(Request $request): void
    {
        $id = PgHelper::requireUuid($request->param('id'), 'bus ID');
        Response::ok($this->busService->getById($id), 'Bus retrieved.');
    }

    public function store(Request $request): void
    {
        $actor = AuthContext::requireCurrent();
        $payload = $this->validateBusPayload($request->getBody());
        $bus = $this->busService->create($actor, $payload, $request->getIpAddress());

        Response::created($bus, 'Bus created successfully.');
    }

    public function update(Request $request): void
    {
        $actor = AuthContext::requireCurrent();
        $id = PgHelper::requireUuid($request->param('id'), 'bus ID');
        $payload = $this->validateBusPayload($request->getBody());
        $bus = $this->busService->update($actor, $id, $payload, $request->getIpAddress());

        Response::ok($bus, 'Bus updated successfully.');
    }

    public function updateStatus(Request $request): void
    {
        $actor = AuthContext::requireCurrent();
        $id = PgHelper::requireUuid($request->param('id'), 'bus ID');
        $body = $request->getBody();

        $v = new Validator();
        $status = $v->requiredEnum($body, 'status', BusService::VALID_STATUSES);
        $isActive = array_key_exists('is_active', $body) && $body['is_active'] !== null
            ? $v->optionalBool($body, 'is_active', $status === 'active')
            : null;
        $v->throwIfFailed();

        $bus = $this->busService->updateStatus($actor, $id, $status, $isActive, $request->getIpAddress());
        Response::ok($bus, 'Bus status updated successfully.');
    }

    /**
     * @param array<string, mixed> $body
     * @return array{
     *     bus_number: string,
     *     plate_number: string,
     *     bus_type: string,
     *     seat_capacity: ?int,
     *     status: string,
     *     is_active: bool,
     *     notes: ?string
     * }
     */
    public function destroy(Request $request): void
    {
        $actor = AuthContext::requireCurrent();
        $id = PgHelper::requireUuid($request->param('id'), 'bus ID');
        $this->busService->delete($actor, $id, $request->getIpAddress());

        Response::ok(null, 'Bus deleted.');
    }

    private function validateBusPayload(array $body): array
    {
        $v = new Validator();
        $busNumber = $v->requiredString($body, 'bus_number', 1, 50);
        $plateNumber = strtoupper($v->requiredString($body, 'plate_number', 1, 50));
        $busType = $v->requiredEnum($body, 'bus_type', BusService::VALID_TYPES);
        $seatCapacity = $v->optionalPositiveInt($body, 'seat_capacity', 1, 150);

        $status = array_key_exists('status', $body) && $body['status'] !== null && $body['status'] !== ''
            ? $v->requiredEnum($body, 'status', BusService::VALID_STATUSES)
            : 'active';

        $isActive = $v->optionalBool($body, 'is_active', $status === 'active');
        $notes = $v->optionalString($body, 'notes', 1000);
        $v->throwIfFailed();

        return [
            'bus_number' => $busNumber,
            'plate_number' => $plateNumber,
            'bus_type' => $busType,
            'seat_capacity' => $seatCapacity,
            'status' => $status,
            'is_active' => $isActive,
            'notes' => $notes,
        ];
    }
}
