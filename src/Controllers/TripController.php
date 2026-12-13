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
use App\Services\TripService;

/**
 * Admin REST endpoints for Trip Scheduling, Personnel Assignment, and Trip Cancellation.
 */
final class TripController
{
    public function __construct(private readonly TripService $tripService)
    {
    }

    public function index(Request $request): void
    {
        $pagination = PgHelper::pagination($request);

        $status = $request->query('status');
        if ($status !== null && $status !== '' && !in_array($status, TripService::VALID_STATUSES, true)) {
            throw HttpException::badRequest(
                'Invalid status filter. Allowed: ' . implode(', ', TripService::VALID_STATUSES) . '.'
            );
        }

        $busType = $request->query('bus_type');
        if ($busType !== null && $busType !== '' && !in_array($busType, BusService::VALID_TYPES, true)) {
            throw HttpException::badRequest('Invalid bus_type filter. Allowed: ac, non_ac.');
        }

        $filters = [
            'operating_date' => $this->optionalDateQuery($request->query('operating_date'), 'operating_date'),
            'date_from' => $this->optionalDateQuery($request->query('date_from'), 'date_from'),
            'date_to' => $this->optionalDateQuery($request->query('date_to'), 'date_to'),
            'daily_dispatch_id' => $this->optionalUuidQuery($request->query('daily_dispatch_id'), 'daily_dispatch_id'),
            'bus_id' => $this->optionalUuidQuery($request->query('bus_id'), 'bus_id'),
            'bus_type' => $busType !== '' ? $busType : null,
            'route_id' => $this->optionalUuidQuery($request->query('route_id'), 'route_id'),
            'status' => $status !== '' ? $status : null,
            'driver_id' => $this->optionalUuidQuery($request->query('driver_id'), 'driver_id'),
            'search' => $request->query('search'),
        ];

        $result = $this->tripService->list($filters, $pagination['per_page'], $pagination['offset']);

        Response::ok(
            $result['items'],
            'Trips retrieved.',
            PgHelper::paginationMeta($pagination['page'], $pagination['per_page'], $result['total'])
        );
    }

    public function show(Request $request): void
    {
        $id = PgHelper::requireUuid($request->param('id'), 'trip ID');
        Response::ok($this->tripService->getById($id), 'Trip details retrieved.');
    }

    public function store(Request $request): void
    {
        $actor = AuthContext::requireCurrent();
        $body = $request->getBody();

        $v = new Validator();
        $dailyDispatchId = $v->optionalUuid($body, 'daily_dispatch_id');
        $busId = $v->optionalUuid($body, 'bus_id');

        $operatingDate = null;
        if (array_key_exists('operating_date', $body) && $body['operating_date'] !== null && $body['operating_date'] !== '') {
            $operatingDate = $v->requiredDate($body, 'operating_date');
        }

        if ($dailyDispatchId === null && ($busId === null || $operatingDate === null)) {
            $v->addError('daily_dispatch_id', 'Provide daily_dispatch_id, OR provide both bus_id and operating_date.');
        }

        $routeId = $v->requiredUuid($body, 'route_id');
        $tripCode = $v->optionalString($body, 'trip_code', 50);
        if ($tripCode !== null && preg_match('/^[A-Za-z0-9_-]+$/', $tripCode) !== 1) {
            $v->addError('trip_code', 'The trip_code may only contain letters, numbers, hyphens, and underscores.');
        }

        $scheduledDeparture = $v->requiredDateTime($body, 'scheduled_departure');
        $expectedArrival = $v->optionalDateTime($body, 'expected_arrival');
        $primaryDriverId = $v->optionalUuid($body, 'primary_driver_id');
        $reliefDriverIds = $this->parseReliefDriverIds($body, $v);

        $v->throwIfFailed();

        $trip = $this->tripService->create($actor, [
            'daily_dispatch_id' => $dailyDispatchId,
            'bus_id' => $busId,
            'operating_date' => $operatingDate,
            'route_id' => $routeId,
            'trip_code' => $tripCode,
            'scheduled_departure' => $scheduledDeparture,
            'expected_arrival' => $expectedArrival,
            'primary_driver_id' => $primaryDriverId,
            'relief_driver_ids' => $reliefDriverIds,
        ], $request->getIpAddress());

        Response::created($trip, 'Trip scheduled successfully.');
    }

    public function update(Request $request): void
    {
        $actor = AuthContext::requireCurrent();
        $id = PgHelper::requireUuid($request->param('id'), 'trip ID');
        $body = $request->getBody();

        $v = new Validator();
        $routeId = $v->requiredUuid($body, 'route_id');
        $tripCode = $v->requiredString($body, 'trip_code', 3, 50);
        if ($tripCode !== '' && preg_match('/^[A-Za-z0-9_-]+$/', $tripCode) !== 1) {
            $v->addError('trip_code', 'The trip_code may only contain letters, numbers, hyphens, and underscores.');
        }

        $scheduledDeparture = $v->requiredDateTime($body, 'scheduled_departure');
        $expectedArrivalProvided = array_key_exists('expected_arrival', $body);
        $expectedArrival = $v->optionalDateTime($body, 'expected_arrival');
        $v->throwIfFailed();

        $trip = $this->tripService->update($actor, $id, [
            'route_id' => $routeId,
            'trip_code' => $tripCode,
            'scheduled_departure' => $scheduledDeparture,
            'expected_arrival' => $expectedArrival,
            'expected_arrival_provided' => $expectedArrivalProvided,
        ], $request->getIpAddress());

        Response::ok($trip, 'Trip updated successfully.');
    }

    public function updatePersonnel(Request $request): void
    {
        $actor = AuthContext::requireCurrent();
        $id = PgHelper::requireUuid($request->param('id'), 'trip ID');
        $body = $request->getBody();

        $v = new Validator();
        $primaryDriverId = $v->requiredUuid($body, 'primary_driver_id');
        $reliefDriverIds = $this->parseReliefDriverIds($body, $v);
        $v->throwIfFailed();

        $trip = $this->tripService->updatePersonnel(
            $actor,
            $id,
            $primaryDriverId,
            $reliefDriverIds,
            $request->getIpAddress()
        );

        Response::ok($trip, 'Trip personnel updated successfully.');
    }

    public function cancel(Request $request): void
    {
        $actor = AuthContext::requireCurrent();
        $id = PgHelper::requireUuid($request->param('id'), 'trip ID');
        $body = $request->getBody();

        $v = new Validator();
        $reasonField = array_key_exists('cancellation_reason', $body) ? 'cancellation_reason' : 'reason';
        $reason = $v->requiredString($body, $reasonField, 3, 500);
        $v->throwIfFailed();

        $trip = $this->tripService->cancel($actor, $id, $reason, $request->getIpAddress());
        Response::ok($trip, 'Trip cancelled successfully.');
    }

    /**
     * @param array<string, mixed> $body
     * @return list<string>
     */
    private function parseReliefDriverIds(array $body, Validator $v): array
    {
        if (!array_key_exists('relief_driver_ids', $body) || $body['relief_driver_ids'] === null) {
            return [];
        }

        if (!is_array($body['relief_driver_ids'])) {
            $v->addError('relief_driver_ids', 'The relief_driver_ids field must be an array of driver UUIDs.');
            return [];
        }

        $ids = [];
        foreach (array_values($body['relief_driver_ids']) as $idx => $raw) {
            if (!PgHelper::isUuid($raw)) {
                $v->addError("relief_driver_ids.{$idx}", 'Each relief driver ID must be a valid UUID.');
                continue;
            }
            $ids[] = strtolower(trim((string) $raw));
        }

        return $ids;
    }

    private function optionalUuidQuery(?string $value, string $name): ?string
    {
        if ($value === null || trim($value) === '') {
            return null;
        }

        return PgHelper::requireUuid($value, $name);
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
