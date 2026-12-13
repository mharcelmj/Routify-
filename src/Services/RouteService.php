<?php

declare(strict_types=1);

namespace App\Services;

use App\Auth\AuthContext;
use App\Config\Database;
use App\Core\HttpException;
use App\Repositories\ActivityLogRepository;
use App\Repositories\RouteRepository;
use App\Repositories\TerminalRepository;

/**
 * Business logic for Admin Route, Ordered Checkpoints, and Segment ETA Duration Management.
 */
final class RouteService
{
    public function __construct(
        private readonly RouteRepository $routes,
        private readonly TerminalRepository $terminals,
        private readonly ActivityLogRepository $activityLogs
    ) {
    }

    /**
     * @param array{is_active?: ?bool, search?: ?string} $filters
     * @return array{items: list<array<string, mixed>>, total: int}
     */
    public function list(array $filters, int $limit, int $offset): array
    {
        return $this->routes->list($filters, $limit, $offset);
    }

    /**
     * @return array<string, mixed>
     */
    public function getById(string $id): array
    {
        $route = $this->routes->findById($id, true);
        if ($route === null) {
            throw HttpException::notFound('Route not found.');
        }

        return $route;
    }

    /**
     * Creates a route together with its ordered checkpoints and adjacent segments.
     * Unspecified segment durations remain NULL (never invented).
     *
     * @param array{
     *     route_code: string,
     *     name: string,
     *     direction: string,
     *     is_active: bool,
     *     terminal_ids: list<string>,
     *     segment_durations: list<?int>
     * } $payload
     * @return array<string, mixed>
     */
    public function create(AuthContext $actor, array $payload, ?string $ipAddress): array
    {
        $terminalIds = $payload['terminal_ids'];
        $this->assertValidOrderedTerminals($terminalIds);

        $originId = $terminalIds[0];
        $destinationId = $terminalIds[count($terminalIds) - 1];

        return Database::transaction(function () use ($actor, $payload, $terminalIds, $originId, $destinationId, $ipAddress): array {
            $routeId = $this->routes->insertRoute([
                'route_code' => $payload['route_code'],
                'name' => $payload['name'],
                'direction' => $payload['direction'],
                'origin_terminal_id' => $originId,
                'destination_terminal_id' => $destinationId,
                'is_active' => $payload['is_active'],
            ]);

            $this->routes->replaceStopsAndSegments($routeId, $terminalIds, $payload['segment_durations']);

            $created = $this->getById($routeId);

            $this->activityLogs->record(
                $actor->id,
                'route.created',
                'route',
                $routeId,
                sprintf('Created route %s (%s) with %d checkpoints.', $created['route_code'], $created['name'], count($terminalIds)),
                null,
                [
                    'route_code' => $created['route_code'],
                    'name' => $created['name'],
                    'direction' => $created['direction'],
                    'stop_count' => count($terminalIds),
                ],
                $ipAddress
            );

            return $created;
        });
    }

    /**
     * Updates route metadata and optionally replaces ordered checkpoints/segments.
     *
     * @param array{
     *     route_code: string,
     *     name: string,
     *     direction: string,
     *     is_active: bool,
     *     terminal_ids: ?list<string>,
     *     segment_durations: ?list<?int>
     * } $payload
     * @return array<string, mixed>
     */
    public function update(AuthContext $actor, string $id, array $payload, ?string $ipAddress): array
    {
        $existing = $this->getById($id);

        $originId = $existing['origin_terminal']['id'];
        $destinationId = $existing['destination_terminal']['id'];

        if ($payload['terminal_ids'] !== null) {
            $this->assertValidOrderedTerminals($payload['terminal_ids']);
            $originId = $payload['terminal_ids'][0];
            $destinationId = $payload['terminal_ids'][count($payload['terminal_ids']) - 1];
        }

        return Database::transaction(function () use ($actor, $id, $existing, $payload, $originId, $destinationId, $ipAddress): array {
            $this->routes->updateRoute($id, [
                'route_code' => $payload['route_code'],
                'name' => $payload['name'],
                'direction' => $payload['direction'],
                'origin_terminal_id' => $originId,
                'destination_terminal_id' => $destinationId,
                'is_active' => $payload['is_active'],
            ]);

            if ($payload['terminal_ids'] !== null) {
                $durations = $payload['segment_durations'] ?? $this->carryForwardSegmentDurations(
                    $existing['segments'],
                    $payload['terminal_ids']
                );
                $this->routes->replaceStopsAndSegments($id, $payload['terminal_ids'], $durations);
            }

            $updated = $this->getById($id);

            $this->activityLogs->record(
                $actor->id,
                'route.updated',
                'route',
                $id,
                sprintf('Updated route %s (%s).', $updated['route_code'], $updated['name']),
                [
                    'route_code' => $existing['route_code'],
                    'name' => $existing['name'],
                    'direction' => $existing['direction'],
                    'is_active' => $existing['is_active'],
                    'stop_count' => $existing['stop_count'],
                ],
                [
                    'route_code' => $updated['route_code'],
                    'name' => $updated['name'],
                    'direction' => $updated['direction'],
                    'is_active' => $updated['is_active'],
                    'stop_count' => $updated['stop_count'],
                ],
                $ipAddress
            );

            return $updated;
        });
    }

    /**
     * Replaces the ordered checkpoints of a route and rebuilds its adjacent segments.
     *
     * @param list<string> $terminalIds
     * @param list<?int>|null $segmentDurations
     * @return array<string, mixed>
     */
    public function replaceStops(
        AuthContext $actor,
        string $id,
        array $terminalIds,
        ?array $segmentDurations,
        ?string $ipAddress
    ): array {
        $existing = $this->getById($id);
        $this->assertValidOrderedTerminals($terminalIds);

        $resolvedDurations = $segmentDurations ?? $this->carryForwardSegmentDurations(
            $existing['segments'],
            $terminalIds
        );

        return Database::transaction(function () use ($actor, $id, $existing, $terminalIds, $resolvedDurations, $ipAddress): array {
            $originId = $terminalIds[0];
            $destinationId = $terminalIds[count($terminalIds) - 1];

            $this->routes->updateEndpoints($id, $originId, $destinationId);
            $this->routes->replaceStopsAndSegments($id, $terminalIds, $resolvedDurations);

            $updated = $this->getById($id);

            $this->activityLogs->record(
                $actor->id,
                'route.stops_updated',
                'route',
                $id,
                sprintf('Updated checkpoint sequence for route %s (%d stops).', $updated['route_code'], count($terminalIds)),
                ['stops' => array_map(static fn(array $s): string => $s['terminal_code'], $existing['stops'])],
                ['stops' => array_map(static fn(array $s): string => $s['terminal_code'], $updated['stops'])],
                $ipAddress
            );

            return $updated;
        });
    }

    /**
     * Bulk-updates estimated_duration_minutes (nullable positive int) on route segments.
     *
     * @param list<array{segment_id?: ?string, segment_order?: ?int, estimated_duration_minutes: ?int}> $updates
     * @return array<string, mixed>
     */
    public function updateSegments(AuthContext $actor, string $id, array $updates, ?string $ipAddress): array
    {
        $existing = $this->getById($id);

        return Database::transaction(function () use ($actor, $id, $existing, $updates, $ipAddress): array {
            foreach ($updates as $item) {
                $matched = false;
                if (!empty($item['segment_id'])) {
                    $matched = $this->routes->updateSegmentDuration(
                        $id,
                        (string) $item['segment_id'],
                        $item['estimated_duration_minutes']
                    );
                } elseif (isset($item['segment_order'])) {
                    $matched = $this->routes->updateSegmentDurationByOrder(
                        $id,
                        (int) $item['segment_order'],
                        $item['estimated_duration_minutes']
                    );
                }

                if (!$matched) {
                    throw HttpException::notFound('One or more specified route segments do not belong to this route.');
                }
            }

            $updated = $this->getById($id);

            $this->activityLogs->record(
                $actor->id,
                'route.segments_updated',
                'route',
                $id,
                sprintf('Updated segment travel durations for route %s.', $updated['route_code']),
                ['segments' => array_map(static fn(array $s): array => [
                    'order' => $s['segment_order'],
                    'minutes' => $s['estimated_duration_minutes'],
                ], $existing['segments'])],
                ['segments' => array_map(static fn(array $s): array => [
                    'order' => $s['segment_order'],
                    'minutes' => $s['estimated_duration_minutes'],
                ], $updated['segments'])],
                $ipAddress
            );

            return $updated;
        });
    }

    /**
     * Updates estimated_duration_minutes for a single route segment.
     *
     * @return array<string, mixed>
     */
    public function updateSingleSegment(
        AuthContext $actor,
        string $routeId,
        string $segmentId,
        ?int $durationMinutes,
        ?string $ipAddress
    ): array {
        $existing = $this->getById($routeId);

        $oldSegment = null;
        foreach ($existing['segments'] as $seg) {
            if ($seg['id'] === $segmentId) {
                $oldSegment = $seg;
                break;
            }
        }

        if ($oldSegment === null) {
            throw HttpException::notFound('Route segment not found for this route.');
        }

        return Database::transaction(function () use ($actor, $routeId, $segmentId, $existing, $oldSegment, $durationMinutes, $ipAddress): array {
            $this->routes->updateSegmentDuration($routeId, $segmentId, $durationMinutes);
            $updated = $this->getById($routeId);

            $this->activityLogs->record(
                $actor->id,
                'route.segment_duration_updated',
                'route',
                $routeId,
                sprintf(
                    'Set duration for %s -> %s on route %s to %s.',
                    $oldSegment['from_terminal_name'],
                    $oldSegment['to_terminal_name'],
                    $existing['route_code'],
                    $durationMinutes !== null ? "{$durationMinutes} min" : 'NULL'
                ),
                ['segment_id' => $segmentId, 'estimated_duration_minutes' => $oldSegment['estimated_duration_minutes']],
                ['segment_id' => $segmentId, 'estimated_duration_minutes' => $durationMinutes],
                $ipAddress
            );

            return $updated;
        });
    }

    /**
     * @return array<string, mixed>
     */
    public function updateStatus(AuthContext $actor, string $id, bool $isActive, ?string $ipAddress): array
    {
        $existing = $this->getById($id);

        return Database::transaction(function () use ($actor, $id, $existing, $isActive, $ipAddress): array {
            $this->routes->updateActiveStatus($id, $isActive);
            $updated = $this->getById($id);

            $this->activityLogs->record(
                $actor->id,
                $isActive ? 'route.activated' : 'route.deactivated',
                'route',
                $id,
                sprintf('%s route %s (%s).', $isActive ? 'Activated' : 'Deactivated', $updated['route_code'], $updated['name']),
                ['is_active' => $existing['is_active']],
                ['is_active' => $updated['is_active']],
                $ipAddress
            );

            return $updated;
        });
    }

    /**
     * Validates that all provided terminal IDs exist, are active, have at least 2 stops, and contain no duplicates.
     *
     * @param list<string> $terminalIds
     */
    private function assertValidOrderedTerminals(array $terminalIds): void
    {
        if (count($terminalIds) < 2) {
            throw HttpException::unprocessable('A route must contain at least 2 ordered checkpoints.', [
                'fields' => ['terminal_ids' => ['Provide at least 2 distinct terminal IDs.']],
            ]);
        }

        if (count(array_unique($terminalIds)) !== count($terminalIds)) {
            throw HttpException::unprocessable('Route checkpoints cannot contain duplicate terminals.', [
                'fields' => ['terminal_ids' => ['Each checkpoint terminal may appear only once per route.']],
            ]);
        }

        $found = $this->terminals->findByIds($terminalIds);
        $missing = [];
        $inactive = [];

        foreach ($terminalIds as $tid) {
            if (!isset($found[$tid])) {
                $missing[] = $tid;
            } elseif (!$found[$tid]['is_active']) {
                $inactive[] = $found[$tid]['name'];
            }
        }

        if ($missing !== []) {
            throw HttpException::unprocessable('One or more checkpoint terminal IDs do not exist.', [
                'fields' => ['terminal_ids' => ['Unknown terminal IDs: ' . implode(', ', $missing)]],
            ]);
        }

        if ($inactive !== []) {
            throw HttpException::unprocessable('All checkpoint terminals in a route must be active.', [
                'fields' => ['terminal_ids' => ['Inactive terminals: ' . implode(', ', $inactive)]],
            ]);
        }
    }

    /**
     * Preserves previously configured durations for unchanged adjacent terminal pairs.
     * New pairs default to NULL (never invented).
     *
     * @param list<array<string, mixed>> $existingSegments
     * @param list<string> $newTerminalIds
     * @return list<?int>
     */
    private function carryForwardSegmentDurations(array $existingSegments, array $newTerminalIds): array
    {
        $existingMap = [];
        foreach ($existingSegments as $seg) {
            $pairKey = $seg['from_terminal_id'] . '->' . $seg['to_terminal_id'];
            $existingMap[$pairKey] = $seg['estimated_duration_minutes'];
        }

        $durations = [];
        $count = count($newTerminalIds);
        for ($i = 0; $i < $count - 1; $i++) {
            $pairKey = $newTerminalIds[$i] . '->' . $newTerminalIds[$i + 1];
            $durations[] = $existingMap[$pairKey] ?? null;
        }

        return $durations;
    }
}
