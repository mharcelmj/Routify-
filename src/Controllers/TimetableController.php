<?php

declare(strict_types=1);

namespace App\Controllers;

use App\Auth\AuthContext;
use App\Core\PgHelper;
use App\Core\Request;
use App\Core\Response;
use App\Core\Validator;
use App\Services\TimetableService;

/**
 * Admin REST endpoints for the default timetable (the departures every day starts from).
 */
final class TimetableController
{
    public function __construct(private readonly TimetableService $timetable)
    {
    }

    public function index(Request $request): void
    {
        Response::ok($this->timetable->list(), 'Default timetable retrieved.');
    }

    public function rebuild(Request $request): void
    {
        $result = $this->timetable->rebuild(AuthContext::requireCurrent());
        Response::ok($result, 'Default timetable rebuilt from the available buses.');
    }

    public function newDay(Request $request): void
    {
        $startNow = (new Validator())->optionalBool($request->getBody(), 'start_now', false);
        Response::ok($this->timetable->startNewDay(AuthContext::requireCurrent(), $startNow), 'Today was started over from the default timetable.');
    }

    public function store(Request $request): void
    {
        $actor = AuthContext::requireCurrent();
        $slot = $this->timetable->create($actor, $this->payload($request->getBody()), $request->getIpAddress());
        Response::created($slot, 'Departure added to the default timetable.');
    }

    public function update(Request $request): void
    {
        $actor = AuthContext::requireCurrent();
        $id = PgHelper::requireUuid($request->param('id'), 'timetable departure ID');
        $slot = $this->timetable->update($actor, $id, $this->payload($request->getBody()), $request->getIpAddress());
        Response::ok($slot, 'Default timetable updated.');
    }

    public function destroy(Request $request): void
    {
        $actor = AuthContext::requireCurrent();
        $id = PgHelper::requireUuid($request->param('id'), 'timetable departure ID');
        $this->timetable->delete($actor, $id, $request->getIpAddress());
        Response::ok(null, 'Departure removed from the default timetable.');
    }

    /** @return array{route_id: string, departure_time: string, bus_id: string, driver_id: string, is_active: bool} */
    private function payload(array $body): array
    {
        $v = new Validator();
        $routeId = $v->requiredUuid($body, 'route_id');
        $busId = $v->requiredUuid($body, 'bus_id');
        $driverId = $v->requiredUuid($body, 'driver_id');
        $time = trim((string) ($body['departure_time'] ?? ''));
        if (!preg_match('/^([01]\d|2[0-3]):[0-5]\d$/', $time)) {
            $v->addError('departure_time', 'The departure_time field must be a time of day like 05:00 or 17:30.');
        }
        $active = $v->optionalBool($body, 'is_active', true);
        $v->throwIfFailed();

        return ['route_id' => $routeId, 'departure_time' => $time, 'bus_id' => $busId, 'driver_id' => $driverId, 'is_active' => $active];
    }
}
