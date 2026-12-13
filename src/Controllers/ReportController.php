<?php

declare(strict_types=1);

namespace App\Controllers;

use App\Core\HttpException;
use App\Core\PgHelper;
use App\Core\Request;
use App\Core\Response;
use App\Services\BusService;
use App\Services\ReportService;

/**
 * Admin REST endpoints for Dashboard KPIs, Operational Reports, and Activity Logs.
 */
final class ReportController
{
    public function __construct(private readonly ReportService $reportService)
    {
    }

    public function dashboard(Request $request): void
    {
        $operatingDate = $this->optionalDateQuery($request->query('operating_date'), 'operating_date');
        Response::ok($this->reportService->getDashboardSummary($operatingDate), 'Admin dashboard summary retrieved.');
    }

    public function dailyOperations(Request $request): void
    {
        $dateFrom = $this->optionalDateQuery($request->query('date_from'), 'date_from');
        $dateTo = $this->optionalDateQuery($request->query('date_to'), 'date_to');

        $routeId = $request->query('route_id');
        $routeId = ($routeId !== null && $routeId !== '') ? PgHelper::requireUuid($routeId, 'route_id') : null;

        $busType = $request->query('bus_type');
        if ($busType !== null && $busType !== '' && !in_array($busType, BusService::VALID_TYPES, true)) {
            throw HttpException::badRequest('Invalid bus_type filter. Allowed: ac, non_ac.');
        }

        $report = $this->reportService->getDailyOperationsReport(
            $dateFrom,
            $dateTo,
            $routeId,
            $busType !== '' ? $busType : null
        );

        Response::ok($report, 'Daily operations report generated.');
    }

    public function delayAnalysis(Request $request): void
    {
        $dateFrom = $this->optionalDateQuery($request->query('date_from'), 'date_from');
        $dateTo = $this->optionalDateQuery($request->query('date_to'), 'date_to');

        $routeId = $request->query('route_id');
        $routeId = ($routeId !== null && $routeId !== '') ? PgHelper::requireUuid($routeId, 'route_id') : null;

        $report = $this->reportService->getDelayAnalysisReport($dateFrom, $dateTo, $routeId);
        Response::ok($report, 'Delay analysis report generated.');
    }

    public function terminalActivity(Request $request): void
    {
        $operatingDate = $this->optionalDateQuery($request->query('operating_date'), 'operating_date');
        Response::ok($this->reportService->getTerminalActivityReport($operatingDate), 'Terminal activity report generated.');
    }

    public function activityLogs(Request $request): void
    {
        $pagination = PgHelper::pagination($request, 30, 100);

        $entityId = $request->query('entity_id');
        $actorUserId = $request->query('actor_user_id');

        $filters = [
            'entity_type' => $request->query('entity_type'),
            'entity_id' => ($entityId !== null && $entityId !== '') ? PgHelper::requireUuid($entityId, 'entity_id') : null,
            'actor_user_id' => ($actorUserId !== null && $actorUserId !== '') ? PgHelper::requireUuid($actorUserId, 'actor_user_id') : null,
            'action' => $request->query('action'),
        ];

        $result = $this->reportService->listActivityLogs($filters, $pagination['per_page'], $pagination['offset']);

        Response::ok(
            $result['items'],
            'Activity logs retrieved.',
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
