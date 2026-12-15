<?php

declare(strict_types=1);

namespace App\Controllers;

use App\Core\HttpException;
use App\Core\PgHelper;
use App\Core\Request;
use App\Core\Response;
use App\Patterns\Facade\CommuterTrackingFacadeInterface;
use App\Services\BusService;
use App\Services\TripService;

/**
 * Read-only Public / Commuter REST endpoints (NO login required).
 * Uses the Structural Facade Pattern (CommuterTrackingFacadeInterface) to access
 * unified public feed, route, announcement, and Realtime/MapTiler config data.
 */
final class PublicTrackingController
{
    public function __construct(private readonly CommuterTrackingFacadeInterface $publicTracking)
    {
    }

    public function config(Request $request): void
    {
        Response::ok($this->publicTracking->getPublicConfig(), 'Public tracking configuration retrieved.');
    }

    public function routes(Request $request): void
    {
        Response::ok($this->publicTracking->getPublicRoutes(), 'Public routes and checkpoints retrieved.');
    }

    public function trips(Request $request): void
    {
        $pagination = PgHelper::pagination($request, 50, 100);

        $busType = $request->query('bus_type');
        if ($busType !== null && $busType !== '' && !in_array($busType, BusService::VALID_TYPES, true)) {
            throw HttpException::badRequest('Invalid bus_type filter. Allowed: ac, non_ac.');
        }

        $status = $request->query('status');
        if ($status !== null && $status !== '' && !in_array($status, TripService::VALID_STATUSES, true)) {
            throw HttpException::badRequest(
                'Invalid status filter. Allowed: ' . implode(', ', TripService::VALID_STATUSES) . '.'
            );
        }

        $operatingDate = $this->optionalDateQuery($request->query('operating_date'), 'operating_date');

        $filters = [
            'operating_date' => $operatingDate,
            'route_code' => $request->query('route_code'),
            'bus_type' => $busType !== '' ? $busType : null,
            'status' => $status !== '' ? $status : null,
            'search' => $request->query('search'),
        ];

        $result = $this->publicTracking->listLiveTrips($filters, $pagination['per_page'], $pagination['offset']);
        $meta = PgHelper::paginationMeta($pagination['page'], $pagination['per_page'], $result['total']);
        $meta['operating_date'] = $result['operating_date'];

        Response::ok($result['items'], 'Live public trips retrieved.', $meta);
    }

    public function showTrip(Request $request): void
    {
        $identifier = trim((string) ($request->param('identifier') ?? ''));
        if ($identifier === '') {
            throw HttpException::badRequest('Trip code or trip ID is required.');
        }

        Response::ok($this->publicTracking->getTripDetails($identifier), 'Public trip tracking details retrieved.');
    }

    private function optionalDateQuery(?string $value, string $name): ?string
    {
        if ($value === null || trim($value) === '') {
            return null;
        }

        $trimmed = trim($value);
        if (strtolower($trimmed) === 'all') {
            return null;
        }

        $dt = \DateTimeImmutable::createFromFormat('!Y-m-d', $trimmed);
        if ($dt === false || $dt->format('Y-m-d') !== $trimmed) {
            throw HttpException::badRequest("Invalid {$name} query parameter. Expected YYYY-MM-DD.");
        }

        return $trimmed;
    }
}
