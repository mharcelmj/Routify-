<?php

declare(strict_types=1);

namespace App\Services;

use App\Auth\AuthContext;
use App\Config\Database;
use App\Core\HttpException;
use App\Patterns\Observer\TrackingEvent;
use App\Patterns\Observer\TrackingSubject;
use App\Patterns\State\TripStateContext;
use App\Patterns\State\TripStateFactory;
use App\Repositories\ActivityLogRepository;
use App\Repositories\BusRepository;
use App\Repositories\DailyDispatchRepository;
use App\Repositories\DriverRepository;
use App\Repositories\PublicTrackingFeedRepository;
use App\Repositories\RouteRepository;
use App\Repositories\TripPersonnelRepository;
use App\Repositories\TripRepository;
use DateTimeImmutable;
use DateTimeZone;

/**
 * Business logic for Trip Scheduling, Round-Trip Bus Shifts (one round trip per bus per day), Driver Assignment,
 * Schedule Overlap Prevention, Trip Cancellation, and Public Tracking Feed Synchronization.
 */
final class TripService
{
    public const VALID_STATUSES = [
        'scheduled',
        'departed',
        'in_transit',
        'arrived',
        'completed',
        'delayed',
        'cancelled',
    ];

    public function __construct(
        private readonly TripRepository $trips,
        private readonly DailyDispatchRepository $dispatches,
        private readonly TripPersonnelRepository $personnel,
        private readonly BusRepository $buses,
        private readonly DriverRepository $drivers,
        private readonly RouteRepository $routes,
        private readonly PublicTrackingFeedRepository $publicFeed,
        private readonly EtaCalculator $etaCalculator,
        private readonly ActivityLogRepository $activityLogs,
        private readonly ?TrackingSubject $trackingSubject = null
    ) {
    }

    /**
     * @param array{
     *     operating_date?: ?string,
     *     date_from?: ?string,
     *     date_to?: ?string,
     *     daily_dispatch_id?: ?string,
     *     bus_id?: ?string,
     *     bus_type?: ?string,
     *     route_id?: ?string,
     *     status?: ?string,
     *     driver_id?: ?string,
     *     search?: ?string
     * } $filters
     * @return array{items: list<array<string, mixed>>, total: int}
     */
    public function list(array $filters, int $limit, int $offset): array
    {
        return $this->trips->list($filters, $limit, $offset);
    }

    /**
     * @return array<string, mixed>
     */
    public function getById(string $id): array
    {
        $trip = $this->trips->findById($id);
        if ($trip === null) {
            throw HttpException::notFound('Trip not found.');
        }

        $trip['personnel'] = $this->personnel->listByTripId($id);
        $feed = $this->publicFeed->findByTripId($id);
        $trip['eta_snapshot'] = $feed['eta_snapshot'] ?? [];

        return $trip;
    }

    /**
     * Schedules a directional trip under an existing daily_dispatch_id OR auto-resolves/creates
     * the bus's daily_dispatch for (bus_id, operating_date).
     *
     * @param array{
     *     daily_dispatch_id: ?string,
     *     bus_id: ?string,
     *     operating_date: ?string,
     *     route_id: string,
     *     trip_code: ?string,
     *     scheduled_departure: string,
     *     expected_arrival: ?string,
     *     primary_driver_id: ?string,
     *     relief_driver_ids: list<string>
     * } $payload
     * @return array<string, mixed>
     */
    public function create(AuthContext $actor, array $payload, ?string $ipAddress): array
    {
        $route = $this->routes->findById($payload['route_id'], true);
        if ($route === null) {
            throw HttpException::notFound('Route not found.');
        }

        if (!$route['is_active']) {
            throw HttpException::conflict(
                sprintf('Route %s (%s) is inactive and cannot be scheduled.', $route['route_code'], $route['name'])
            );
        }

        if (count($route['stops']) < 2) {
            throw HttpException::conflict(
                sprintf('Route %s does not have enough ordered checkpoints configured.', $route['route_code'])
            );
        }

        // Resolve expected_arrival: explicit admin value OR strictly from configured route segments (NULL if incomplete)
        $expectedArrival = $payload['expected_arrival'];
        if ($expectedArrival !== null) {
            $this->assertArrivalAfterDeparture($payload['scheduled_departure'], $expectedArrival);
        } else {
            $expectedArrival = $this->etaCalculator->calculateExpectedArrival(
                $payload['scheduled_departure'],
                $route['segments']
            );
        }

        return Database::transaction(function () use ($actor, $payload, $route, $expectedArrival, $ipAddress): array {
            $dispatch = $this->resolveOrCreateDispatch($actor, $payload, $ipAddress);
            $busId = (string) $dispatch['bus']['id'];
            $operatingDate = (string) $dispatch['operating_date'];

            $this->assertDepartureMatchesOperatingDate($payload['scheduled_departure'], $operatingDate);

            // Resolve primary driver (explicit or fallback to dispatch's default driver)
            $primaryDriverId = $payload['primary_driver_id'] ?? ($dispatch['default_driver']['id'] ?? null);
            if ($primaryDriverId === null) {
                throw HttpException::unprocessable(
                    'A primary_driver_id is required when the daily dispatch has no default driver.',
                    ['fields' => ['primary_driver_id' => ['Specify an active primary_driver_id or set a default driver on the dispatch.']]]
                );
            }

            $reliefDriverIds = array_values(array_unique($payload['relief_driver_ids']));
            $this->assertValidDrivers($primaryDriverId, $reliefDriverIds);

            $this->assertNotBeforeFirstDeparture($payload['scheduled_departure']);
            // One round trip per bus per day
            $this->assertShiftAllows($dispatch, $route, $payload['scheduled_departure']);

            // Overlap checks (bus + drivers)
            $this->assertOriginSpacing($route, $payload['scheduled_departure'], null);
            $this->assertNoBusConflict($busId, $payload['scheduled_departure'], $expectedArrival, null);
            $this->assertNoDriverConflicts(
                array_merge([$primaryDriverId], $reliefDriverIds),
                $payload['scheduled_departure'],
                $expectedArrival,
                null
            );

            $tripCode = $payload['trip_code'] !== null && trim($payload['trip_code']) !== ''
                ? strtoupper(trim($payload['trip_code']))
                : $this->trips->generateNextTripCode((string) $route['route_code'], $operatingDate);

            $created = $this->trips->create([
                'daily_dispatch_id' => $dispatch['id'],
                'route_id' => $route['id'],
                'trip_code' => $tripCode,
                'scheduled_departure' => $payload['scheduled_departure'],
                'expected_arrival' => $expectedArrival,
                'created_by' => $actor->id,
            ]);

            $this->personnel->replacePersonnel($created['id'], $primaryDriverId, $reliefDriverIds, $actor->id);

            $etaSnapshot = $this->etaCalculator->buildEtaSnapshot(
                $route['stops'],
                $route['segments'],
                $payload['scheduled_departure'],
                1
            );
            $this->publicFeed->syncTrip($created['id'], $etaSnapshot);

            $fullTrip = $this->getById($created['id']);

            $this->activityLogs->record(
                $actor->id,
                'trip.created',
                'trip',
                $fullTrip['id'],
                sprintf(
                    'Scheduled trip %s (Bus %s, Route %s, Departure %s).',
                    $fullTrip['trip_code'],
                    $fullTrip['bus']['bus_number'],
                    $fullTrip['route']['route_code'],
                    $fullTrip['scheduled_departure']
                ),
                null,
                [
                    'trip_code' => $fullTrip['trip_code'],
                    'daily_dispatch_id' => $fullTrip['daily_dispatch_id'],
                    'route_id' => $route['id'],
                    'scheduled_departure' => $fullTrip['scheduled_departure'],
                    'expected_arrival' => $fullTrip['expected_arrival'],
                    'primary_driver_id' => $primaryDriverId,
                    'relief_driver_ids' => $reliefDriverIds,
                ],
                $ipAddress
            );

            return $fullTrip;
        });
    }

    /**
     * Updates route, code, or schedule timestamps on a trip that is still in 'scheduled' state.
     *
     * @param array{
     *     route_id: string,
     *     trip_code: string,
     *     scheduled_departure: string,
     *     expected_arrival: ?string,
     *     expected_arrival_provided: bool
     * } $payload
     * @return array<string, mixed>
     */
    public function update(AuthContext $actor, string $id, array $payload, ?string $ipAddress): array
    {
        $existing = $this->getById($id);
        if ($existing['status'] !== 'scheduled') {
            throw HttpException::conflict(
                sprintf('Only scheduled trips can be edited. Current trip status is "%s".', $existing['status'])
            );
        }

        $route = $this->routes->findById($payload['route_id'], true);
        if ($route === null) {
            throw HttpException::notFound('Route not found.');
        }

        if (!$route['is_active']) {
            throw HttpException::conflict(
                sprintf('Route %s (%s) is inactive and cannot be assigned.', $route['route_code'], $route['name'])
            );
        }

        $this->assertDepartureMatchesOperatingDate($payload['scheduled_departure'], (string) $existing['operating_date']);

        $expectedArrival = $payload['expected_arrival'];
        if ($expectedArrival !== null) {
            $this->assertArrivalAfterDeparture($payload['scheduled_departure'], $expectedArrival);
        } elseif (!$payload['expected_arrival_provided']) {
            $expectedArrival = $this->etaCalculator->calculateExpectedArrival(
                $payload['scheduled_departure'],
                $route['segments']
            );
        }

        $busId = (string) $existing['bus']['id'];
        $this->assertNotBeforeFirstDeparture($payload['scheduled_departure']);
        $this->assertOriginSpacing($route, $payload['scheduled_departure'], $id);
        $this->assertNoBusConflict($busId, $payload['scheduled_departure'], $expectedArrival, $id);

        $assignedDriverIds = array_map(
            static fn(array $p): string => (string) $p['driver_id'],
            $existing['personnel']
        );
        $this->assertNoDriverConflicts($assignedDriverIds, $payload['scheduled_departure'], $expectedArrival, $id);

        return Database::transaction(function () use ($actor, $id, $existing, $route, $payload, $expectedArrival, $ipAddress): array {
            $this->trips->update($id, [
                'route_id' => $route['id'],
                'trip_code' => strtoupper(trim($payload['trip_code'])),
                'scheduled_departure' => $payload['scheduled_departure'],
                'expected_arrival' => $expectedArrival,
            ]);

            $etaSnapshot = $this->etaCalculator->buildEtaSnapshot(
                $route['stops'],
                $route['segments'],
                $payload['scheduled_departure'],
                1
            );
            $this->publicFeed->syncTrip($id, $etaSnapshot);

            $updated = $this->getById($id);

            $this->activityLogs->record(
                $actor->id,
                'trip.updated',
                'trip',
                $id,
                sprintf('Updated scheduled trip %s.', $updated['trip_code']),
                [
                    'trip_code' => $existing['trip_code'],
                    'route_id' => $existing['route']['id'],
                    'scheduled_departure' => $existing['scheduled_departure'],
                    'expected_arrival' => $existing['expected_arrival'],
                ],
                [
                    'trip_code' => $updated['trip_code'],
                    'route_id' => $updated['route']['id'],
                    'scheduled_departure' => $updated['scheduled_departure'],
                    'expected_arrival' => $updated['expected_arrival'],
                ],
                $ipAddress
            );

            return $updated;
        });
    }

    /**
     * Replaces primary and relief driver assignments on an open (non-completed, non-cancelled) trip.
     *
     * @param list<string> $reliefDriverIds
     * @return array<string, mixed>
     */
    public function updatePersonnel(
        AuthContext $actor,
        string $id,
        string $primaryDriverId,
        array $reliefDriverIds,
        ?string $ipAddress
    ): array {
        $existing = $this->getById($id);
        if (in_array($existing['status'], ['completed', 'cancelled'], true)) {
            throw HttpException::conflict(
                sprintf('Cannot modify drivers on a %s trip.', $existing['status'])
            );
        }

        $reliefDriverIds = array_values(array_unique($reliefDriverIds));
        $this->assertValidDrivers($primaryDriverId, $reliefDriverIds);

        $this->assertNoDriverConflicts(
            array_merge([$primaryDriverId], $reliefDriverIds),
            (string) $existing['scheduled_departure'],
            $existing['expected_arrival'],
            $id
        );

        return Database::transaction(function () use ($actor, $id, $existing, $primaryDriverId, $reliefDriverIds, $ipAddress): array {
            $this->personnel->replacePersonnel($id, $primaryDriverId, $reliefDriverIds, $actor->id);
            $updated = $this->getById($id);

            $this->activityLogs->record(
                $actor->id,
                'trip.personnel_updated',
                'trip',
                $id,
                sprintf('Updated driver assignments for trip %s.', $updated['trip_code']),
                ['personnel' => array_map(static fn(array $p): array => [
                    'driver_id' => $p['driver_id'],
                    'role' => $p['assignment_role'],
                ], $existing['personnel'])],
                ['personnel' => array_map(static fn(array $p): array => [
                    'driver_id' => $p['driver_id'],
                    'role' => $p['assignment_role'],
                ], $updated['personnel'])],
                $ipAddress
            );

            return $updated;
        });
    }

    /**
     * Cancels a trip (via State Pattern -> 'cancelled' with mandatory reason)
     * and notifies Observers to broadcast via public_tracking_feed & activity_logs.
     *
     * @return array<string, mixed>
     */
    public function cancel(AuthContext $actor, string $id, string $reason, ?string $ipAddress): array
    {
        $existing = $this->getById($id);

        $stateContext = new TripStateContext(
            $existing['id'],
            $existing['trip_code'],
            TripStateFactory::fromStatus((string) $existing['status'])
        );
        $previousStatus = $stateContext->getStateName();
        $stateContext->cancel();

        return Database::transaction(function () use ($actor, $id, $existing, $previousStatus, $reason, $ipAddress): array {
            $this->trips->cancel($id, $reason, $actor->id);

            if ($this->trackingSubject !== null) {
                $this->trackingSubject->notify(new TrackingEvent(
                    eventType: TrackingEvent::TYPE_TRIP_CANCELLED,
                    tripId: $id,
                    tripCode: (string) $existing['trip_code'],
                    summary: sprintf('Cancelled trip %s (Reason: %s).', $existing['trip_code'], $reason),
                    actorUserId: $actor->id,
                    ipAddress: $ipAddress,
                    entityType: 'trip',
                    entityId: $id,
                    oldValues: ['status' => $previousStatus],
                    newValues: ['status' => 'cancelled', 'cancellation_reason' => $reason]
                ));
            } else {
                $this->publicFeed->syncTrip($id, $existing['eta_snapshot']);
                $this->activityLogs->record(
                    $actor->id,
                    'trip.cancelled',
                    'trip',
                    $id,
                    sprintf('Cancelled trip %s (Reason: %s).', $existing['trip_code'], $reason),
                    ['status' => $previousStatus],
                    ['status' => 'cancelled', 'cancellation_reason' => $reason],
                    $ipAddress
                );
            }

            // Without the trip out the bus never reaches the far end: drop its planned trip back.
            foreach ($this->trips->listByDispatchId((string) $existing['daily_dispatch_id']) as $leg) {
                if ($leg['id'] !== $id
                    && $leg['status'] === 'scheduled'
                    && strtotime((string) $leg['scheduled_departure']) > strtotime((string) $existing['scheduled_departure'])
                    && $leg['route']['origin_terminal']['id'] === $existing['route']['destination_terminal']['id']) {
                    $this->cancel($actor, (string) $leg['id'], sprintf('Trip out %s was cancelled (%s).', $existing['trip_code'], $reason), $ipAddress);
                }
            }

            return $this->getById($id);
        });
    }

    /**
     * A bus whose dispatch was marked completed can still make another trip that day
     * (e.g. the return trip): the dispatch goes back to active.
     *
     * @return array<string, mixed>
     */
    private function reopenDispatch(AuthContext $actor, array $dispatch, ?string $ipAddress): array
    {
        $this->dispatches->updateStatus((string) $dispatch['id'], 'active');
        $this->activityLogs->record(
            $actor->id,
            'dispatch.reopened',
            'daily_dispatch',
            (string) $dispatch['id'],
            sprintf(
                'Reopened the completed dispatch of bus %s on %s for another trip.',
                $dispatch['bus']['bus_number'] ?? '',
                $dispatch['operating_date'] ?? ''
            ),
            ['status' => 'completed'],
            ['status' => 'active'],
            $ipAddress
        );

        return $this->dispatches->findById((string) $dispatch['id']) ?? $dispatch;
    }

    /**
     * @param array{
     *     daily_dispatch_id: ?string,
     *     bus_id: ?string,
     *     operating_date: ?string,
     *     primary_driver_id: ?string
     * } $payload
     * @return array<string, mixed>
     */
    private function resolveOrCreateDispatch(AuthContext $actor, array $payload, ?string $ipAddress): array
    {
        if ($payload['daily_dispatch_id'] !== null) {
            $dispatch = $this->dispatches->findById($payload['daily_dispatch_id']);
            if ($dispatch === null) {
                throw HttpException::notFound('Daily dispatch not found.');
            }
            if ($dispatch['status'] === 'completed') {
                // The bus finished its earlier trips; another trip the same day reopens the dispatch.
                return $this->reopenDispatch($actor, $dispatch, $ipAddress);
            }
            if ($dispatch['status'] !== 'active') {
                throw HttpException::conflict(
                    sprintf('Cannot schedule a trip under a %s daily dispatch.', $dispatch['status'])
                );
            }
            return $dispatch;
        }

        if ($payload['bus_id'] === null || $payload['operating_date'] === null) {
            throw HttpException::unprocessable(
                'Provide either daily_dispatch_id OR both bus_id and operating_date.',
                ['fields' => ['daily_dispatch_id' => ['Provide daily_dispatch_id, or supply bus_id and operating_date.']]]
            );
        }

        $bus = $this->buses->findById($payload['bus_id']);
        if ($bus === null) {
            throw HttpException::notFound('Bus not found.');
        }
        if (!$bus['is_active'] || $bus['status'] !== 'active') {
            throw HttpException::conflict(
                sprintf('Bus %s is currently %s and cannot be dispatched.', $bus['bus_number'], $bus['status'])
            );
        }

        $existing = $this->dispatches->findNonCancelledByBusAndDate($payload['bus_id'], $payload['operating_date']);
        if ($existing !== null) {
            if ($existing['status'] === 'completed') {
                return $this->reopenDispatch($actor, $existing, $ipAddress);
            }
            if ($existing['status'] !== 'active') {
                throw HttpException::conflict(
                    sprintf(
                        'Bus %s already has a %s daily dispatch on %s.',
                        $bus['bus_number'],
                        $existing['status'],
                        $payload['operating_date']
                    )
                );
            }
            return $existing;
        }

        $created = $this->dispatches->create([
            'bus_id' => $payload['bus_id'],
            'operating_date' => $payload['operating_date'],
            'default_driver_id' => $payload['primary_driver_id'],
            'status' => 'active',
            'remarks' => null,
            'created_by' => $actor->id,
        ]);

        $this->activityLogs->record(
            $actor->id,
            'dispatch.auto_created',
            'daily_dispatch',
            $created['id'],
            sprintf('Auto-created daily dispatch for bus %s on %s while scheduling a trip.', $bus['bus_number'], $payload['operating_date']),
            null,
            [
                'bus_id' => $payload['bus_id'],
                'operating_date' => $payload['operating_date'],
            ],
            $ipAddress
        );

        return $created;
    }

    /**
     * @param list<string> $reliefDriverIds
     */
    private function assertValidDrivers(string $primaryDriverId, array $reliefDriverIds): void
    {
        if (in_array($primaryDriverId, $reliefDriverIds, true)) {
            throw HttpException::unprocessable('Primary driver cannot also be listed as a relief driver.', [
                'fields' => ['relief_driver_ids' => ['Do not include the primary_driver_id in relief_driver_ids.']],
            ]);
        }

        $allIds = array_merge([$primaryDriverId], $reliefDriverIds);
        foreach ($allIds as $driverId) {
            $driver = $this->drivers->findById($driverId);
            if ($driver === null) {
                throw HttpException::notFound("Driver {$driverId} not found.");
            }
            if (!$driver['is_active']) {
                throw HttpException::conflict(
                    sprintf('Driver %s is inactive and cannot be assigned to a trip.', $driver['full_name'])
                );
            }
        }
    }

    private function assertArrivalAfterDeparture(string $scheduledDeparture, string $expectedArrival): void
    {
        $tz = new DateTimeZone(date_default_timezone_get() ?: 'Asia/Manila');
        $dep = new DateTimeImmutable($scheduledDeparture, $tz);
        $arr = new DateTimeImmutable($expectedArrival, $tz);

        if ($arr <= $dep) {
            throw HttpException::unprocessable('Expected arrival must be strictly later than scheduled departure.', [
                'fields' => ['expected_arrival' => ['Must be after scheduled_departure.']],
            ]);
        }
    }

    private function assertDepartureMatchesOperatingDate(string $scheduledDeparture, string $operatingDate): void
    {
        $tz = new DateTimeZone(date_default_timezone_get() ?: 'Asia/Manila');
        $depLocal = (new DateTimeImmutable($scheduledDeparture))->setTimezone($tz);

        if ($depLocal->format('Y-m-d') !== $operatingDate) {
            throw HttpException::unprocessable(
                sprintf(
                    'Scheduled departure date (%s) must match the daily dispatch operating_date (%s).',
                    $depLocal->format('Y-m-d'),
                    $operatingDate
                ),
                ['fields' => ['scheduled_departure' => ["Departure date must fall on operating_date {$operatingDate}."]]]
            );
        }
    }

    /** No bus leaves its first terminal before this time (local). */
    public const EARLIEST_DEPARTURE = '08:00';

    private function assertNotBeforeFirstDeparture(string $scheduledDeparture): void
    {
        $tz = new DateTimeZone(date_default_timezone_get() ?: 'Asia/Manila');
        $local = (new DateTimeImmutable($scheduledDeparture))->setTimezone($tz);
        if ($local->format('H:i') < self::EARLIEST_DEPARTURE) {
            $first = new DateTimeImmutable($local->format('Y-m-d') . ' ' . self::EARLIEST_DEPARTURE, $tz);
            throw HttpException::unprocessable(
                sprintf('Buses leave from %s at the earliest.', $first->format('g:i A')),
                ['fields' => ['scheduled_departure' => [sprintf('Pick %s or later.', $first->format('g:i A'))]]]
            );
        }
    }

    /** A bus's day is one round trip: the trip out and the trip back. */
    public const TRIPS_PER_SHIFT = 2;

    /**
     * A bus makes one round trip a day: its second trip must be the trip back (leaving from
     * where the first one ends, after it), and after that its shift is over.
     */
    private function assertShiftAllows(array $dispatch, array $route, string $scheduledDeparture): void
    {
        $legs = array_values(array_filter(
            $this->trips->listByDispatchId((string) $dispatch['id']),
            static fn(array $t): bool => $t['status'] !== 'cancelled'
        ));
        if ($legs === []) {
            return;
        }
        $bus = (string) ($dispatch['bus']['bus_number'] ?? '');
        if (count($legs) >= self::TRIPS_PER_SHIFT) {
            throw HttpException::conflict(
                sprintf('Bus %s already has its round trip today (%s and %s). Its shift ends after the trip back.', $bus, $legs[0]['trip_code'], $legs[1]['trip_code']),
                ['fields' => ['bus_id' => ['This bus already has its round trip today.']]]
            );
        }
        $first = $legs[0];
        $origin = (string) ($route['stops'][0]['terminal_id'] ?? '');
        $destination = (string) ($route['stops'][count($route['stops']) - 1]['terminal_id'] ?? '');
        $isTripBack = $origin === $first['route']['destination_terminal']['id']
            && $destination === $first['route']['origin_terminal']['id'];
        if (!$isTripBack) {
            throw HttpException::conflict(
                sprintf(
                    'Bus %s already goes %s → %s today (%s). Its only other trip today is the trip back, %s → %s.',
                    $bus,
                    $first['route']['origin_terminal']['name'],
                    $first['route']['destination_terminal']['name'],
                    $first['trip_code'],
                    $first['route']['destination_terminal']['name'],
                    $first['route']['origin_terminal']['name']
                ),
                ['fields' => ['route_id' => ['This bus can only make the trip back today.']]]
            );
        }
        if (strtotime($scheduledDeparture) <= strtotime((string) $first['scheduled_departure'])) {
            throw HttpException::conflict(
                sprintf('The trip back of bus %s must leave after its trip out (%s).', $bus, $first['trip_code']),
                ['fields' => ['scheduled_departure' => ['Must be after the bus\'s trip out.']]]
            );
        }
    }

    /** Minimum time between two departures from the same starting terminal. */
    public const MIN_DEPARTURE_GAP_MINUTES = 60;

    /**
     * Buses leaving the same starting terminal must be at least an hour apart.
     */
    private function assertOriginSpacing(array $route, string $scheduledDeparture, ?string $excludeTripId): void
    {
        $origin = $route['stops'][0]['terminal_id'] ?? null;
        if ($origin === null) {
            return;
        }
        $conflict = $this->trips->findOriginDepartureConflict(
            (string) $origin,
            $scheduledDeparture,
            self::MIN_DEPARTURE_GAP_MINUTES,
            $excludeTripId
        );
        if ($conflict === null) {
            return;
        }
        $tz = new DateTimeZone(date_default_timezone_get() ?: 'Asia/Manila');
        $other = (new DateTimeImmutable((string) $conflict['scheduled_departure']))->setTimezone($tz);
        throw HttpException::conflict(
            sprintf(
                'Trip %s already leaves %s at %s. Departures from the same terminal must be at least 1 hour apart; pick %s or later, or %s or earlier.',
                $conflict['trip_code'],
                $conflict['terminal_name'],
                $other->format('g:i A'),
                $other->modify('+1 hour')->format('g:i A'),
                $other->modify('-1 hour')->format('g:i A')
            ),
            ['fields' => ['scheduled_departure' => ['Must be at least 1 hour from other departures at this terminal.']], 'conflicting_trip_code' => $conflict['trip_code']]
        );
    }

    private function assertNoBusConflict(
        string $busId,
        string $scheduledDeparture,
        ?string $expectedArrival,
        ?string $excludeTripId
    ): void {
        $conflict = $this->trips->findBusScheduleConflict($busId, $scheduledDeparture, $expectedArrival, $excludeTripId);
        if ($conflict !== null) {
            throw HttpException::conflict(
                sprintf(
                    'Bus schedule conflict detected with trip %s (scheduled departure: %s).',
                    $conflict['trip_code'],
                    $conflict['scheduled_departure']
                ),
                ['conflicting_trip' => $conflict]
            );
        }
    }

    /**
     * @param list<string> $driverIds
     */
    private function assertNoDriverConflicts(
        array $driverIds,
        string $scheduledDeparture,
        ?string $expectedArrival,
        ?string $excludeTripId
    ): void {
        foreach ($driverIds as $driverId) {
            $conflict = $this->trips->findDriverScheduleConflict($driverId, $scheduledDeparture, $expectedArrival, $excludeTripId);
            if ($conflict !== null) {
                $driver = $this->drivers->findById($driverId);
                $driverLabel = $driver !== null ? $driver['full_name'] : $driverId;
                throw HttpException::conflict(
                    sprintf(
                        'Driver %s already has a conflicting schedule on trip %s (scheduled departure: %s).',
                        $driverLabel,
                        $conflict['trip_code'],
                        $conflict['scheduled_departure']
                    ),
                    ['conflicting_trip' => $conflict, 'driver_id' => $driverId]
                );
            }
        }
    }
}
