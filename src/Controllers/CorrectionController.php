<?php

declare(strict_types=1);

namespace App\Controllers;

use App\Auth\AuthContext;
use App\Core\HttpException;
use App\Core\PgHelper;
use App\Core\Request;
use App\Core\Response;
use App\Core\Validator;
use App\Services\CorrectionService;

/**
 * REST endpoints for Tracking Correction Requests and Append-Only Revisions.
 */
final class CorrectionController
{
    public function __construct(private readonly CorrectionService $correctionService)
    {
    }

    public function listRequests(Request $request): void
    {
        $actor = AuthContext::requireCurrent();
        $pagination = PgHelper::pagination($request);

        $status = $request->query('status');
        if ($status !== null && $status !== '' && !in_array($status, CorrectionService::VALID_STATUSES, true)) {
            throw HttpException::badRequest('Invalid status filter. Allowed: pending, approved, rejected.');
        }

        $tripId = $request->query('trip_id');
        $terminalId = $request->query('terminal_id');

        $filters = [
            'status' => $status !== '' ? $status : null,
            'trip_id' => ($tripId !== null && $tripId !== '') ? PgHelper::requireUuid($tripId, 'trip_id') : null,
            'terminal_id' => ($terminalId !== null && $terminalId !== '') ? PgHelper::requireUuid($terminalId, 'terminal_id') : null,
        ];

        $result = $this->correctionService->listRequests($actor, $filters, $pagination['per_page'], $pagination['offset']);

        Response::ok(
            $result['items'],
            'Correction requests retrieved.',
            PgHelper::paginationMeta($pagination['page'], $pagination['per_page'], $result['total'])
        );
    }

    public function submitRequest(Request $request): void
    {
        $actor = AuthContext::requireCurrent();
        $updateId = PgHelper::requireUuid($request->param('updateId'), 'tracking update ID');
        $body = $request->getBody();

        $v = new Validator();
        $requestedEventTime = $v->requiredDateTime($body, 'requested_event_time');
        $reason = $v->requiredString($body, 'reason', 3, 500);
        $v->throwIfFailed();

        $created = $this->correctionService->submitRequest(
            $actor,
            $updateId,
            $requestedEventTime,
            $reason,
            $request->getIpAddress()
        );

        Response::created($created, 'Correction request submitted for admin review.');
    }

    public function approveRequest(Request $request): void
    {
        $actor = AuthContext::requireCurrent();
        $requestId = PgHelper::requireUuid($request->param('id'), 'correction request ID');
        $body = $request->getBody();

        $v = new Validator();
        $reviewNotes = $v->optionalString($body, 'review_notes', 500);
        $overrideEventTime = $v->optionalDateTime($body, 'corrected_event_time');
        $overrideIsDelayed = array_key_exists('corrected_is_delayed_submission', $body) && $body['corrected_is_delayed_submission'] !== null
            ? $v->optionalBool($body, 'corrected_is_delayed_submission', false)
            : null;
        $overrideDelayReason = $v->optionalString($body, 'corrected_delay_reason', 500);
        $v->throwIfFailed();

        $result = $this->correctionService->approveRequest(
            $actor,
            $requestId,
            $reviewNotes,
            $overrideEventTime,
            $overrideIsDelayed,
            $overrideDelayReason,
            $request->getIpAddress()
        );

        Response::ok($result, 'Correction request approved and revision recorded.');
    }

    public function rejectRequest(Request $request): void
    {
        $actor = AuthContext::requireCurrent();
        $requestId = PgHelper::requireUuid($request->param('id'), 'correction request ID');
        $body = $request->getBody();

        $v = new Validator();
        $reviewNotes = $v->requiredString($body, 'review_notes', 3, 500);
        $v->throwIfFailed();

        $result = $this->correctionService->rejectRequest($actor, $requestId, $reviewNotes, $request->getIpAddress());
        Response::ok($result, 'Correction request rejected.');
    }

    public function directAdminCorrection(Request $request): void
    {
        $actor = AuthContext::requireCurrent();
        $updateId = PgHelper::requireUuid($request->param('updateId'), 'tracking update ID');
        $body = $request->getBody();

        $v = new Validator();
        $correctedEventTime = $v->requiredDateTime($body, 'corrected_event_time');
        $reasonField = array_key_exists('correction_reason', $body) ? 'correction_reason' : 'reason';
        $correctionReason = $v->requiredString($body, $reasonField, 3, 500);
        $isDelayed = array_key_exists('is_delayed_submission', $body) && $body['is_delayed_submission'] !== null
            ? $v->optionalBool($body, 'is_delayed_submission', false)
            : null;
        $delayReason = $v->optionalString($body, 'delay_reason', 500);
        $v->throwIfFailed();

        $result = $this->correctionService->directAdminCorrection(
            $actor,
            $updateId,
            $correctedEventTime,
            $correctionReason,
            $isDelayed,
            $delayReason,
            $request->getIpAddress()
        );

        Response::ok($result, 'Tracking update corrected and revision recorded.');
    }

    public function listRevisions(Request $request): void
    {
        $actor = AuthContext::requireCurrent();
        $updateId = PgHelper::requireUuid($request->param('updateId'), 'tracking update ID');

        $revisions = $this->correctionService->listRevisions($actor, $updateId);
        Response::ok($revisions, 'Tracking update revision history retrieved.');
    }
}
