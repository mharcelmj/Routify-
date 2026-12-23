<?php

declare(strict_types=1);

namespace App\Controllers;

use App\Auth\AuthContext;
use App\Core\HttpException;
use App\Core\PgHelper;
use App\Core\Request;
use App\Core\Response;
use App\Core\Validator;
use App\Services\RouteService;

/**
 * Admin REST endpoints for Route, Ordered Checkpoints, and Segment ETA Duration Management.
 */
final class RouteController
{
    public function __construct(private readonly RouteService $routeService)
    {
    }

    public function index(Request $request): void
    {
        $pagination = PgHelper::pagination($request, 25, 100);
        $filters = [
            'is_active' => PgHelper::parseOptionalBoolQuery($request->query('is_active')),
            'search' => $request->query('search'),
        ];

        $result = $this->routeService->list($filters, $pagination['per_page'], $pagination['offset']);

        Response::ok(
            $result['items'],
            'Routes retrieved.',
            PgHelper::paginationMeta($pagination['page'], $pagination['per_page'], $result['total'])
        );
    }

    public function show(Request $request): void
    {
        $id = PgHelper::requireUuid($request->param('id'), 'route ID');
        Response::ok($this->routeService->getById($id), 'Route details retrieved.');
    }

    public function store(Request $request): void
    {
        $actor = AuthContext::requireCurrent();
        $body = $request->getBody();

        $v = new Validator();
        $routeCode = strtoupper($v->requiredString($body, 'route_code', 3, 50));
        if ($routeCode !== '' && preg_match('/^[A-Z][A-Z0-9-]{2,49}$/', $routeCode) !== 1) {
            $v->addError('route_code', 'Route code must start with a letter and use uppercase letters, numbers, or hyphens (e.g., MATI-DAVAO).');
        }
        $name = $v->requiredString($body, 'name', 2, 150);
        $direction = $v->requiredString($body, 'direction', 2, 150);
        $isActive = $v->optionalBool($body, 'is_active', true);

        [$terminalIds, $segmentDurations] = $this->parseStopsAndDurations($body, $v, true);
        $v->throwIfFailed();

        $route = $this->routeService->create($actor, [
            'route_code' => $routeCode,
            'name' => $name,
            'direction' => $direction,
            'is_active' => $isActive,
            'terminal_ids' => $terminalIds ?? [],
            'segment_durations' => $segmentDurations ?? [],
        ], $request->getIpAddress());

        Response::created($route, 'Route created successfully.');
    }

    public function update(Request $request): void
    {
        $actor = AuthContext::requireCurrent();
        $id = PgHelper::requireUuid($request->param('id'), 'route ID');
        $body = $request->getBody();

        $v = new Validator();
        $routeCode = strtoupper($v->requiredString($body, 'route_code', 3, 50));
        if ($routeCode !== '' && preg_match('/^[A-Z][A-Z0-9-]{2,49}$/', $routeCode) !== 1) {
            $v->addError('route_code', 'Route code must start with a letter and use uppercase letters, numbers, or hyphens (e.g., MATI-DAVAO).');
        }
        $name = $v->requiredString($body, 'name', 2, 150);
        $direction = $v->requiredString($body, 'direction', 2, 150);
        $isActive = $v->optionalBool($body, 'is_active', true);

        [$terminalIds, $segmentDurations] = $this->parseStopsAndDurations($body, $v, false);
        $v->throwIfFailed();

        $route = $this->routeService->update($actor, $id, [
            'route_code' => $routeCode,
            'name' => $name,
            'direction' => $direction,
            'is_active' => $isActive,
            'terminal_ids' => $terminalIds,
            'segment_durations' => $segmentDurations,
        ], $request->getIpAddress());

        Response::ok($route, 'Route updated successfully.');
    }

    public function replaceStops(Request $request): void
    {
        $actor = AuthContext::requireCurrent();
        $id = PgHelper::requireUuid($request->param('id'), 'route ID');
        $body = $request->getBody();

        $v = new Validator();
        [$terminalIds, $segmentDurations] = $this->parseStopsAndDurations($body, $v, true);
        $v->throwIfFailed();

        $route = $this->routeService->replaceStops(
            $actor,
            $id,
            $terminalIds ?? [],
            $segmentDurations,
            $request->getIpAddress()
        );

        Response::ok($route, 'Route checkpoints updated successfully.');
    }

    public function updateSegments(Request $request): void
    {
        $actor = AuthContext::requireCurrent();
        $id = PgHelper::requireUuid($request->param('id'), 'route ID');
        $body = $request->getBody();

        $rawSegments = $body['segments'] ?? null;
        if (!is_array($rawSegments) || $rawSegments === []) {
            throw HttpException::unprocessable('The segments field must be a non-empty array.', [
                'fields' => ['segments' => ['Provide at least one segment duration update.']],
            ]);
        }

        $v = new Validator();
        $updates = [];

        foreach (array_values($rawSegments) as $idx => $item) {
            if (!is_array($item)) {
                $v->addError("segments.{$idx}", 'Each segment entry must be an object.');
                continue;
            }

            $segmentId = null;
            $segmentOrder = null;

            if (isset($item['segment_id']) && $item['segment_id'] !== '') {
                if (!PgHelper::isUuid($item['segment_id'])) {
                    $v->addError("segments.{$idx}.segment_id", 'Invalid segment_id UUID.');
                    continue;
                }
                $segmentId = strtolower(trim((string) $item['segment_id']));
            } elseif (isset($item['id']) && $item['id'] !== '') {
                if (!PgHelper::isUuid($item['id'])) {
                    $v->addError("segments.{$idx}.id", 'Invalid segment ID UUID.');
                    continue;
                }
                $segmentId = strtolower(trim((string) $item['id']));
            } elseif (isset($item['segment_order']) && filter_var($item['segment_order'], FILTER_VALIDATE_INT) !== false) {
                $segmentOrder = (int) $item['segment_order'];
            } else {
                $v->addError("segments.{$idx}", 'Provide either segment_id or segment_order.');
                continue;
            }

            if (!array_key_exists('estimated_duration_minutes', $item)) {
                $v->addError("segments.{$idx}.estimated_duration_minutes", 'The estimated_duration_minutes field is required (positive integer or null).');
                continue;
            }

            $duration = $this->validateNullableDuration(
                $item['estimated_duration_minutes'],
                "segments.{$idx}.estimated_duration_minutes",
                $v
            );

            $updates[] = [
                'segment_id' => $segmentId,
                'segment_order' => $segmentOrder,
                'estimated_duration_minutes' => $duration,
            ];
        }

        $v->throwIfFailed();

        $route = $this->routeService->updateSegments($actor, $id, $updates, $request->getIpAddress());
        Response::ok($route, 'Route segment durations updated successfully.');
    }

    public function updateSingleSegment(Request $request): void
    {
        $actor = AuthContext::requireCurrent();
        $routeId = PgHelper::requireUuid($request->param('id'), 'route ID');
        $segmentId = PgHelper::requireUuid($request->param('segmentId'), 'segment ID');
        $body = $request->getBody();

        $v = new Validator();
        if (!array_key_exists('estimated_duration_minutes', $body)) {
            $v->addError('estimated_duration_minutes', 'The estimated_duration_minutes field is required (positive integer or null).');
            $v->throwIfFailed();
        }

        $duration = $this->validateNullableDuration(
            $body['estimated_duration_minutes'],
            'estimated_duration_minutes',
            $v
        );
        $v->throwIfFailed();

        $route = $this->routeService->updateSingleSegment(
            $actor,
            $routeId,
            $segmentId,
            $duration,
            $request->getIpAddress()
        );

        Response::ok($route, 'Segment travel duration updated successfully.');
    }

    public function updateStatus(Request $request): void
    {
        $actor = AuthContext::requireCurrent();
        $id = PgHelper::requireUuid($request->param('id'), 'route ID');
        $body = $request->getBody();

        $v = new Validator();
        $isActive = $v->requiredBool($body, 'is_active');
        $v->throwIfFailed();

        $route = $this->routeService->updateStatus($actor, $id, $isActive, $request->getIpAddress());
        Response::ok($route, 'Route status updated successfully.');
    }

    /**
     * Parses either `terminal_ids: [uuid, ...]` or `stops: [{ terminal_id: uuid }, ...]`
     * plus optional `segment_durations: [int|null, ...]`.
     *
     * @param array<string, mixed> $body
     * @return array{0: ?list<string>, 1: ?list<?int>}
     */
    private function parseStopsAndDurations(array $body, Validator $v, bool $required): array
    {
        $hasTerminalIds = array_key_exists('terminal_ids', $body);
        $hasStops = array_key_exists('stops', $body);

        if (!$hasTerminalIds && !$hasStops) {
            if ($required) {
                $v->addError('terminal_ids', 'Provide an ordered array of at least 2 checkpoint terminal_ids (or stops).');
            }
            return [null, null];
        }

        $rawList = $hasTerminalIds ? $body['terminal_ids'] : $body['stops'];
        $fieldName = $hasTerminalIds ? 'terminal_ids' : 'stops';

        if (!is_array($rawList) || count($rawList) < 2) {
            $v->addError($fieldName, 'Provide an ordered array of at least 2 distinct terminals.');
            return [null, null];
        }

        $terminalIds = [];
        foreach (array_values($rawList) as $idx => $entry) {
            $tid = is_array($entry) ? ($entry['terminal_id'] ?? null) : $entry;
            if (!PgHelper::isUuid($tid)) {
                $v->addError("{$fieldName}.{$idx}", 'Each stop must specify a valid terminal UUID.');
                continue;
            }
            $terminalIds[] = strtolower(trim((string) $tid));
        }

        $segmentDurations = null;
        if (array_key_exists('segment_durations', $body) && $body['segment_durations'] !== null) {
            $rawDurations = $body['segment_durations'];
            $expectedCount = max(0, count($terminalIds) - 1);

            if (!is_array($rawDurations) || count($rawDurations) !== $expectedCount) {
                $v->addError(
                    'segment_durations',
                    sprintf('segment_durations must contain exactly %d items (one per adjacent checkpoint pair).', $expectedCount)
                );
            } else {
                $segmentDurations = [];
                foreach (array_values($rawDurations) as $idx => $val) {
                    $segmentDurations[] = $this->validateNullableDuration($val, "segment_durations.{$idx}", $v);
                }
            }
        }

        return [$terminalIds, $segmentDurations];
    }

    private function validateNullableDuration(mixed $raw, string $field, Validator $v): ?int
    {
        if ($raw === null || $raw === '') {
            return null;
        }

        if (is_bool($raw) || filter_var($raw, FILTER_VALIDATE_INT) === false) {
            $v->addError($field, 'Duration must be a positive integer (in minutes) or null.');
            return null;
        }

        $minutes = (int) $raw;
        if ($minutes < 1 || $minutes > 1440) {
            $v->addError($field, 'Duration must be between 1 and 1440 minutes (or null).');
            return null;
        }

        return $minutes;
    }
}
