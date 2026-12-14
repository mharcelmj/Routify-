<?php

declare(strict_types=1);

namespace App\Controllers;

use App\Auth\AuthContext;
use App\Core\HttpException;
use App\Core\PgHelper;
use App\Core\Request;
use App\Core\Response;
use App\Core\Validator;
use App\Services\TrackingService;
use App\Services\TripService;

/**
 * REST endpoints for Timekeeper & Admin checkpoint tracking operations.
 */
final class TrackingController
{
    public function __construct(private readonly TrackingService $trackingService)
    {
    }

    public function queue(Request $request): void
    {
        $actor = AuthContext::requireCurrent();

        $terminalId = $request->query('terminal_id');
        if ($terminalId !== null && $terminalId !== '') {
            $terminalId = PgHelper::requireUuid($terminalId, 'terminal_id');
        } else {
            $terminalId = null;
        }

        $operatingDate = $this->optionalDateQuery($request->query('operating_date'), 'operating_date');

        $status = $request->query('status');
        if ($status !== null && $status !== '' && !in_array($status, TripService::VALID_STATUSES, true)) {
            throw HttpException::badRequest(
                'Invalid status filter. Allowed: ' . implode(', ', TripService::VALID_STATUSES) . '.'
            );
        }

        $queue = $this->trackingService->getTerminalQueue(
            $actor,
            $terminalId,
            $operatingDate,
            $status !== '' ? $status : null
        );

        Response::ok($queue, 'Terminal tracking queue retrieved.');
    }

    public function timeline(Request $request): void
    {
        $tripId = PgHelper::requireUuid($request->param('tripId'), 'trip ID');
        $timeline = $this->trackingService->getTripTimeline($tripId);

        Response::ok($timeline, 'Trip tracking timeline retrieved.');
    }

    public function recordUpdate(Request $request): void
    {
        $actor = AuthContext::requireCurrent();
        $tripId = PgHelper::requireUuid($request->param('tripId'), 'trip ID');
        $body = $request->getBody();

        $v = new Validator();
        $terminalId = $v->optionalUuid($body, 'terminal_id');
        $eventType = $v->requiredEnum($body, 'event_type', TrackingService::VALID_EVENT_TYPES);
        $eventTime = $v->optionalDateTime($body, 'event_time');
        $isDelayedSubmission = $v->optionalBool($body, 'is_delayed_submission', false);
        $delayReason = $v->optionalString($body, 'delay_reason', 500);
        $v->throwIfFailed();

        $result = $this->trackingService->recordUpdate($actor, [
            'trip_id' => $tripId,
            'terminal_id' => $terminalId,
            'event_type' => $eventType,
            'event_time' => $eventTime,
            'is_delayed_submission' => $isDelayedSubmission,
            'delay_reason' => $delayReason,
        ], $request->getIpAddress());

        Response::created($result, 'Checkpoint tracking update recorded successfully.');
    }

    public function undoUpdate(Request $request): void
    {
        $actor = AuthContext::requireCurrent();
        $updateId = PgHelper::requireUuid($request->param('updateId'), 'tracking update ID');
        $body = $request->getBody();

        $v = new Validator();
        $reason = $v->requiredString($body, 'reason', 3, 500);
        $v->throwIfFailed();

        $result = $this->trackingService->undoUpdate($actor, $updateId, $reason, $request->getIpAddress());
        Response::ok($result, 'Checkpoint event undone.');
    }

    public function listDelayedSubmissions(Request $request): void
    {
        $pagination = PgHelper::pagination($request);

        $terminalId = $request->query('terminal_id');
        if ($terminalId !== null && $terminalId !== '') {
            $terminalId = PgHelper::requireUuid($terminalId, 'terminal_id');
        } else {
            $terminalId = null;
        }

        $filters = [
            'terminal_id' => $terminalId,
            'operating_date' => $this->optionalDateQuery($request->query('operating_date'), 'operating_date'),
        ];

        $result = $this->trackingService->listDelayedSubmissions($filters, $pagination['per_page'], $pagination['offset']);

        Response::ok(
            $result['items'],
            'Delayed tracking submissions retrieved.',
            PgHelper::paginationMeta($pagination['page'], $pagination['per_page'], $result['total'])
        );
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
