<?php

declare(strict_types=1);

namespace App\Services;

use App\Auth\AuthContext;
use App\Core\HttpException;
use App\Core\TimeRules;
use App\Repositories\ActivityLogRepository;
use App\Repositories\BusRepository;
use App\Repositories\DriverRepository;
use App\Repositories\RouteRepository;
use App\Repositories\TimetableRepository;

/**
 * The default timetable: the departures every operating day starts from.
 *
 * At the start of each day the automatic schedule creates that day's trips from the active
 * rows here. Changes an admin makes to a day's trips (Trips page) last only that day; the next
 * day starts from this timetable again. Changes made here apply from the next day that has not
 * been created yet (normally tomorrow).
 */
final class TimetableService
{
    public function __construct(
        private readonly TimetableRepository $slots,
        private readonly BusRepository $buses,
        private readonly DriverRepository $drivers,
        private readonly RouteRepository $routes,
        private readonly ActivityLogRepository $activityLogs,
        private readonly DailyScheduleService $schedule
    ) {
    }

    /** @return list<array<string, mixed>> */
    public function list(): array
    {
        $this->schedule->ensureTimetable();
        return $this->slots->listAll();
    }

    /** Replaces the timetable with the buses available now (5 per starting terminal, an hour apart). */
    public function rebuild(AuthContext $actor): array
    {
        return $this->schedule->rebuildTimetable($actor) + ['slots' => $this->slots->listAll()];
    }

    /** Starts today over from the timetable (demo): every bus back at its starting terminal. */
    public function startNewDay(AuthContext $actor, bool $startNow): array
    {
        return $this->schedule->startNewDay($actor, $startNow);
    }

    /** @param array{route_id: string, departure_time: string, bus_id: string, driver_id: string, is_active: bool} $data */
    public function create(AuthContext $actor, array $data, ?string $ip): array
    {
        $this->schedule->ensureTimetable();
        $this->validate($data, null);
        $id = $this->slots->create($data);
        $slot = $this->slots->findById($id);
        $this->activityLogs->record($actor->id, 'timetable.slot_created', 'timetable_slot', $id, $this->describe('Added to the default timetable', $slot), null, $data, $ip);
        return $slot;
    }

    /** @param array{route_id: string, departure_time: string, bus_id: string, driver_id: string, is_active: bool} $data */
    public function update(AuthContext $actor, string $id, array $data, ?string $ip): array
    {
        $before = $this->slots->findById($id);
        if ($before === null) {
            throw HttpException::notFound('Timetable departure not found.');
        }
        $this->validate($data, $id);
        $this->slots->update($id, $data);
        $slot = $this->slots->findById($id);
        $this->activityLogs->record($actor->id, 'timetable.slot_updated', 'timetable_slot', $id, $this->describe('Changed in the default timetable', $slot), $this->flat($before), $data, $ip);
        return $slot;
    }

    public function delete(AuthContext $actor, string $id, ?string $ip): void
    {
        $before = $this->slots->findById($id);
        if ($before === null) {
            throw HttpException::notFound('Timetable departure not found.');
        }
        $this->slots->delete($id);
        $this->activityLogs->record($actor->id, 'timetable.slot_deleted', 'timetable_slot', $id, $this->describe('Removed from the default timetable', $before), $this->flat($before), null, $ip);
    }

    /** @param array{route_id: string, departure_time: string, bus_id: string, driver_id: string, is_active: bool} $data */
    private function validate(array $data, ?string $selfId): void
    {
        $route = $this->routes->findById($data['route_id'], true);
        if ($route === null) {
            throw HttpException::notFound('Route not found.');
        }
        if (!$route['is_active'] || count($route['stops']) < 2) {
            throw HttpException::conflict(sprintf('Route %s is inactive or has no checkpoints, so it cannot be in the timetable.', $route['route_code']));
        }
        $bus = $this->buses->findById($data['bus_id']);
        if ($bus === null) {
            throw HttpException::notFound('Bus not found.');
        }
        $driver = $this->drivers->findById($data['driver_id']);
        if ($driver === null) {
            throw HttpException::notFound('Driver not found.');
        }
        if (!$data['is_active']) {
            return; // a paused departure does not take part in the daily schedule
        }

        $origin = (string) $route['stops'][0]['terminal_id'];
        $destination = (string) $route['stops'][count($route['stops']) - 1]['terminal_id'];
        $others = array_values(array_filter(
            $this->slots->listAll(true),
            static fn(array $s): bool => $s['id'] !== $selfId
        ));
        $time = $this->minutes($data['departure_time']);

        // One round trip per bus per day: a trip out and, at most, the trip back.
        $sameBus = array_values(array_filter($others, static fn(array $s): bool => $s['bus']['id'] === $data['bus_id']));
        if (count($sameBus) >= 2) {
            throw HttpException::conflict(sprintf('Bus %s already has its round trip in the timetable (%s and %s). A bus makes one round trip a day.', $bus['bus_number'], $sameBus[0]['departure_time'], $sameBus[1]['departure_time']));
        }
        if (count($sameBus) === 1) {
            $o = $sameBus[0];
            $isReverse = $o['route']['origin_terminal']['id'] === $destination && $o['route']['destination_terminal']['id'] === $origin;
            if (!$isReverse) {
                throw HttpException::conflict(sprintf(
                    'Bus %s already goes %s → %s at %s. Its only other departure can be the trip back, %s → %s.',
                    $bus['bus_number'],
                    $o['route']['origin_terminal']['name'],
                    $o['route']['destination_terminal']['name'],
                    $o['departure_time'],
                    $o['route']['destination_terminal']['name'],
                    $o['route']['origin_terminal']['name']
                ));
            }
            if ($this->minutes($o['departure_time']) === $time) {
                throw HttpException::conflict(sprintf('Bus %s already leaves at %s. Pick another time for its trip back.', $bus['bus_number'], $o['departure_time']));
            }
        }

        // A driver drives one bus.
        foreach ($others as $s) {
            if ($s['driver']['id'] === $data['driver_id'] && $s['bus']['id'] !== $data['bus_id']) {
                throw HttpException::conflict(sprintf('%s already drives Bus %s in the timetable (%s → %s at %s).', $driver['full_name'], $s['bus']['bus_number'], $s['route']['origin_terminal']['name'], $s['route']['destination_terminal']['name'], $s['departure_time']));
            }
        }

        if (TimeRules::enabled()) {
            foreach ($others as $s) {
                if ($s['route']['origin_terminal']['id'] === $origin && abs($this->minutes($s['departure_time']) - $time) < TripService::MIN_DEPARTURE_GAP_MINUTES) {
                    throw HttpException::conflict(sprintf('Bus %s already leaves %s at %s. Departures from the same terminal must be at least 1 hour apart.', $s['bus']['bus_number'], $s['route']['origin_terminal']['name'], $s['departure_time']));
                }
            }
        }
    }

    private function minutes(string $hhmm): int
    {
        [$h, $m] = array_map('intval', explode(':', $hhmm) + [0, 0]);
        return $h * 60 + $m;
    }

    private function describe(string $what, ?array $slot): string
    {
        if ($slot === null) {
            return $what . '.';
        }
        return sprintf(
            '%s: %s → %s at %s, Bus %s, %s.',
            $what,
            $slot['route']['origin_terminal']['name'],
            $slot['route']['destination_terminal']['name'],
            $slot['departure_time'],
            $slot['bus']['bus_number'],
            $slot['driver']['full_name']
        );
    }

    /** @return array<string, mixed> */
    private function flat(array $slot): array
    {
        return [
            'route_id' => $slot['route']['id'],
            'departure_time' => $slot['departure_time'],
            'bus_id' => $slot['bus']['id'],
            'driver_id' => $slot['driver']['id'],
            'is_active' => $slot['is_active'],
        ];
    }
}
