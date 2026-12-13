<?php

declare(strict_types=1);

namespace App\Controllers;

use App\Auth\AuthContext;
use App\Core\HttpException;
use App\Core\PgHelper;
use App\Core\Request;
use App\Core\Response;
use App\Core\Validator;
use App\Services\DailyDispatchService;

/**
 * Admin REST endpoints for Daily Bus Dispatches (operating-day containers).
 */
final class DailyDispatchController
{
    public function __construct(private readonly DailyDispatchService $dispatchService)
    {
    }

    public function index(Request $request): void
    {
        $pagination = PgHelper::pagination($request);

        $status = $request->query('status');
        if ($status !== null && $status !== '' && !in_array($status, DailyDispatchService::VALID_STATUSES, true)) {
            throw HttpException::badRequest('Invalid status filter. Allowed: active, completed, cancelled.');
        }

        $busId = $request->query('bus_id');
        if ($busId !== null && $busId !== '') {
            $busId = PgHelper::requireUuid($busId, 'bus_id');
        } else {
            $busId = null;
        }

        $filters = [
            'operating_date' => $this->optionalDateQuery($request->query('operating_date'), 'operating_date'),
            'date_from' => $this->optionalDateQuery($request->query('date_from'), 'date_from'),
            'date_to' => $this->optionalDateQuery($request->query('date_to'), 'date_to'),
            'bus_id' => $busId,
            'status' => $status !== '' ? $status : null,
            'search' => $request->query('search'),
        ];

        $result = $this->dispatchService->list($filters, $pagination['per_page'], $pagination['offset']);

        Response::ok(
            $result['items'],
            'Daily dispatches retrieved.',
            PgHelper::paginationMeta($pagination['page'], $pagination['per_page'], $result['total'])
        );
    }

    public function show(Request $request): void
    {
        $id = PgHelper::requireUuid($request->param('id'), 'dispatch ID');
        Response::ok($this->dispatchService->getById($id), 'Daily dispatch retrieved.');
    }

    public function store(Request $request): void
    {
        $actor = AuthContext::requireCurrent();
        $body = $request->getBody();

        $v = new Validator();
        $busId = $v->requiredUuid($body, 'bus_id');
        $operatingDate = $v->requiredDate($body, 'operating_date');
        $defaultDriverId = $v->optionalUuid($body, 'default_driver_id');
        $remarks = $v->optionalString($body, 'remarks', 1000);
        $v->throwIfFailed();

        $dispatch = $this->dispatchService->create($actor, [
            'bus_id' => $busId,
            'operating_date' => $operatingDate,
            'default_driver_id' => $defaultDriverId,
            'remarks' => $remarks,
        ], $request->getIpAddress());

        Response::created($dispatch, 'Daily dispatch created successfully.');
    }

    public function update(Request $request): void
    {
        $actor = AuthContext::requireCurrent();
        $id = PgHelper::requireUuid($request->param('id'), 'dispatch ID');
        $body = $request->getBody();

        $v = new Validator();
        $defaultDriverId = $v->optionalUuid($body, 'default_driver_id');
        $remarks = $v->optionalString($body, 'remarks', 1000);
        $v->throwIfFailed();

        $dispatch = $this->dispatchService->update($actor, $id, [
            'default_driver_id' => $defaultDriverId,
            'remarks' => $remarks,
        ], $request->getIpAddress());

        Response::ok($dispatch, 'Daily dispatch updated successfully.');
    }

    public function updateStatus(Request $request): void
    {
        $actor = AuthContext::requireCurrent();
        $id = PgHelper::requireUuid($request->param('id'), 'dispatch ID');
        $body = $request->getBody();

        $v = new Validator();
        $status = $v->requiredEnum($body, 'status', DailyDispatchService::VALID_STATUSES);
        $v->throwIfFailed();

        $dispatch = $this->dispatchService->updateStatus($actor, $id, $status, $request->getIpAddress());
        Response::ok($dispatch, 'Daily dispatch status updated successfully.');
    }

    private function optionalDateQuery(?string $value, string $name): ?string
    {
        if ($value === null || trim($value) === '') {
            return null;
        }

        $trimmed = trim($value);
        $dt = \DateTimeImmutable::createFromFormat('!Y-m-d', $trimmed);
        if ($dt === false || $dt->format('Y-m-d') !== $trimmed) {
            throw HttpException::badRequest("Invalid {$name} query parameter. Expected YYYY-MM-DD.");
        }

        return $trimmed;
    }
}
