<?php

declare(strict_types=1);

namespace App\Controllers;

use App\Auth\AuthContext;
use App\Core\HttpException;
use App\Core\PgHelper;
use App\Core\Request;
use App\Core\Response;
use App\Core\Validator;
use App\Services\DelayReportService;

/**
 * REST endpoints for Reporting and Resolving Trip Delays.
 */
final class DelayReportController
{
    public function __construct(private readonly DelayReportService $delayService)
    {
    }

    public function index(Request $request): void
    {
        $actor = AuthContext::requireCurrent();
        $pagination = PgHelper::pagination($request);

        $status = $request->query('status');
        if ($status !== null && $status !== '' && !in_array($status, DelayReportService::VALID_STATUSES, true)) {
            throw HttpException::badRequest('Invalid status filter. Allowed: active, resolved.');
        }

        $tripId = $request->query('trip_id');
        $terminalId = $request->query('terminal_id');

        $filters = [
            'status' => $status !== '' ? $status : null,
            'trip_id' => ($tripId !== null && $tripId !== '') ? PgHelper::requireUuid($tripId, 'trip_id') : null,
            'terminal_id' => ($terminalId !== null && $terminalId !== '') ? PgHelper::requireUuid($terminalId, 'terminal_id') : null,
        ];

        $result = $this->delayService->list($actor, $filters, $pagination['per_page'], $pagination['offset']);

        Response::ok(
            $result['items'],
            'Delay reports retrieved.',
            PgHelper::paginationMeta($pagination['page'], $pagination['per_page'], $result['total'])
        );
    }

    public function store(Request $request): void
    {
        $actor = AuthContext::requireCurrent();
        $tripId = PgHelper::requireUuid($request->param('tripId'), 'trip ID');
        $body = $request->getBody();

        $v = new Validator();
        $terminalId = $v->optionalUuid($body, 'terminal_id');
        $estimatedDelayMinutes = $v->optionalPositiveInt($body, 'estimated_delay_minutes', 1, 1440);
        $reason = $v->requiredString($body, 'reason', 3, 500);
        $v->throwIfFailed();

        $result = $this->delayService->reportDelay(
            $actor,
            $tripId,
            $terminalId,
            $estimatedDelayMinutes,
            $reason,
            $request->getIpAddress()
        );

        Response::created($result, 'Trip delay reported successfully.');
    }

    public function resolve(Request $request): void
    {
        $actor = AuthContext::requireCurrent();
        $delayId = PgHelper::requireUuid($request->param('delayId'), 'delay report ID');

        $result = $this->delayService->resolveDelay($actor, $delayId, $request->getIpAddress());
        Response::ok($result, 'Delay report resolved successfully.');
    }
}
