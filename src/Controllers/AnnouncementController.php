<?php

declare(strict_types=1);

namespace App\Controllers;

use App\Auth\AuthContext;
use App\Core\HttpException;
use App\Core\PgHelper;
use App\Core\Request;
use App\Core\Response;
use App\Core\Validator;
use App\Services\AnnouncementService;

/**
 * REST endpoints for Admin Announcement Management & Public Commuter Advisories.
 */
final class AnnouncementController
{
    public function __construct(private readonly AnnouncementService $announcementService)
    {
    }

    public function indexAdmin(Request $request): void
    {
        $pagination = PgHelper::pagination($request);

        $status = $request->query('status');
        if ($status !== null && $status !== '' && !in_array($status, AnnouncementService::VALID_STATUSES, true)) {
            throw HttpException::badRequest('Invalid status filter. Allowed: draft, published, archived.');
        }

        $category = $request->query('category');
        if ($category !== null && $category !== '' && !in_array($category, AnnouncementService::VALID_CATEGORIES, true)) {
            throw HttpException::badRequest(
                'Invalid category filter. Allowed: ' . implode(', ', AnnouncementService::VALID_CATEGORIES) . '.'
            );
        }

        $routeId = $request->query('route_id');
        $tripId = $request->query('trip_id');

        $filters = [
            'status' => $status !== '' ? $status : null,
            'category' => $category !== '' ? $category : null,
            'route_id' => ($routeId !== null && $routeId !== '') ? PgHelper::requireUuid($routeId, 'route_id') : null,
            'trip_id' => ($tripId !== null && $tripId !== '') ? PgHelper::requireUuid($tripId, 'trip_id') : null,
            'search' => $request->query('search'),
        ];

        $result = $this->announcementService->listAdmin($filters, $pagination['per_page'], $pagination['offset']);

        Response::ok(
            $result['items'],
            'Announcements retrieved.',
            PgHelper::paginationMeta($pagination['page'], $pagination['per_page'], $result['total'])
        );
    }

    public function indexPublic(Request $request): void
    {
        $pagination = PgHelper::pagination($request, 20, 50);

        $category = $request->query('category');
        if ($category !== null && $category !== '' && !in_array($category, AnnouncementService::VALID_CATEGORIES, true)) {
            throw HttpException::badRequest(
                'Invalid category filter. Allowed: ' . implode(', ', AnnouncementService::VALID_CATEGORIES) . '.'
            );
        }

        $tripId = $request->query('trip_id');

        $filters = [
            'category' => $category !== '' ? $category : null,
            'route_code' => $request->query('route_code'),
            'trip_id' => ($tripId !== null && $tripId !== '') ? PgHelper::requireUuid($tripId, 'trip_id') : null,
        ];

        $result = $this->announcementService->listPublic($filters, $pagination['per_page'], $pagination['offset']);

        Response::ok(
            $result['items'],
            'Published announcements retrieved.',
            PgHelper::paginationMeta($pagination['page'], $pagination['per_page'], $result['total'])
        );
    }

    public function show(Request $request): void
    {
        $id = PgHelper::requireUuid($request->param('id'), 'announcement ID');
        Response::ok($this->announcementService->getById($id), 'Announcement retrieved.');
    }

    public function store(Request $request): void
    {
        $actor = AuthContext::requireCurrent();
        $payload = $this->validatePayload($request->getBody());
        $created = $this->announcementService->create($actor, $payload, $request->getIpAddress());

        Response::created($created, 'Announcement created successfully.');
    }

    public function update(Request $request): void
    {
        $actor = AuthContext::requireCurrent();
        $id = PgHelper::requireUuid($request->param('id'), 'announcement ID');
        $payload = $this->validatePayload($request->getBody());
        $updated = $this->announcementService->update($actor, $id, $payload, $request->getIpAddress());

        Response::ok($updated, 'Announcement updated successfully.');
    }

    public function updateStatus(Request $request): void
    {
        $actor = AuthContext::requireCurrent();
        $id = PgHelper::requireUuid($request->param('id'), 'announcement ID');
        $body = $request->getBody();

        $v = new Validator();
        $status = $v->requiredEnum($body, 'status', AnnouncementService::VALID_STATUSES);
        $v->throwIfFailed();

        $updated = $this->announcementService->updateStatus($actor, $id, $status, $request->getIpAddress());
        Response::ok($updated, 'Announcement status updated successfully.');
    }

    public function destroy(Request $request): void
    {
        $actor = AuthContext::requireCurrent();
        $id = PgHelper::requireUuid($request->param('id'), 'announcement ID');

        $this->announcementService->delete($actor, $id, $request->getIpAddress());
        Response::ok(null, 'Announcement deleted successfully.');
    }

    /**
     * @param array<string, mixed> $body
     * @return array{
     *     title: string,
     *     content: string,
     *     category: string,
     *     status: string,
     *     route_id: ?string,
     *     trip_id: ?string,
     *     expires_at: ?string
     * }
     */
    private function validatePayload(array $body): array
    {
        $v = new Validator();
        $title = $v->requiredString($body, 'title', 3, 200);
        $content = $v->requiredString($body, 'content', 5, 4000);
        $category = $v->requiredEnum($body, 'category', AnnouncementService::VALID_CATEGORIES);

        $status = array_key_exists('status', $body) && $body['status'] !== null && $body['status'] !== ''
            ? $v->requiredEnum($body, 'status', AnnouncementService::VALID_STATUSES)
            : 'draft';

        $routeId = $v->optionalUuid($body, 'route_id');
        $tripId = $v->optionalUuid($body, 'trip_id');
        $expiresAt = $v->optionalDateTime($body, 'expires_at');
        $v->throwIfFailed();

        return [
            'title' => $title,
            'content' => $content,
            'category' => $category,
            'status' => $status,
            'route_id' => $routeId,
            'trip_id' => $tripId,
            'expires_at' => $expiresAt,
        ];
    }
}
