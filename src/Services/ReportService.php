<?php

declare(strict_types=1);

namespace App\Services;

use App\Core\HttpException;
use App\Repositories\ActivityLogRepository;
use App\Repositories\ReportRepository;
use DateTimeImmutable;

/**
 * Business logic for Admin Dashboard KPIs, Operational Reports, and Audit Logs.
 */
final class ReportService
{
    private const MAX_REPORT_RANGE_DAYS = 90;

    public function __construct(
        private readonly ReportRepository $reports,
        private readonly ActivityLogRepository $activityLogs
    ) {
    }

    /**
     * @return array<string, mixed>
     */
    public function getDashboardSummary(?string $operatingDate): array
    {
        $date = $operatingDate ?? date('Y-m-d');
        $summary = $this->reports->getDashboardSummary($date);
        $recentLogs = $this->activityLogs->list([], 10, 0);
        $summary['recent_activity'] = $recentLogs['items'];

        return $summary;
    }

    /**
     * @return array<string, mixed>
     */
    public function getDailyOperationsReport(
        ?string $dateFrom,
        ?string $dateTo,
        ?string $routeId,
        ?string $busType
    ): array {
        [$from, $to] = $this->resolveDateRange($dateFrom, $dateTo);
        return $this->reports->getDailyOperationsReport($from, $to, $routeId, $busType);
    }

    /**
     * @return array<string, mixed>
     */
    public function getDelayAnalysisReport(
        ?string $dateFrom,
        ?string $dateTo,
        ?string $routeId
    ): array {
        [$from, $to] = $this->resolveDateRange($dateFrom, $dateTo);
        return $this->reports->getDelayAnalysisReport($from, $to, $routeId);
    }

    /**
     * @return array<string, mixed>
     */
    public function getTerminalActivityReport(?string $operatingDate): array
    {
        $date = $operatingDate ?? date('Y-m-d');
        $terminals = $this->reports->getTerminalActivityReport($date);

        return [
            'operating_date' => $date,
            'terminal_count' => count($terminals),
            'terminals' => $terminals,
        ];
    }

    /**
     * @param array{entity_type?: ?string, entity_id?: ?string, actor_user_id?: ?string, action?: ?string} $filters
     * @return array{items: list<array<string, mixed>>, total: int}
     */
    public function listActivityLogs(array $filters, int $limit, int $offset): array
    {
        return $this->activityLogs->list($filters, $limit, $offset);
    }

    /**
     * @return array{0: string, 1: string}
     */
    private function resolveDateRange(?string $dateFrom, ?string $dateTo): array
    {
        $to = $dateTo ?? date('Y-m-d');
        $from = $dateFrom ?? (new DateTimeImmutable($to))->modify('-6 days')->format('Y-m-d');

        $fromDt = new DateTimeImmutable($from);
        $toDt = new DateTimeImmutable($to);

        if ($fromDt > $toDt) {
            throw HttpException::badRequest('date_from cannot be later than date_to.');
        }

        $diffDays = (int) $fromDt->diff($toDt)->days;
        if ($diffDays > self::MAX_REPORT_RANGE_DAYS) {
            throw HttpException::badRequest(
                sprintf('Report date range cannot exceed %d days.', self::MAX_REPORT_RANGE_DAYS)
            );
        }

        return [$from, $to];
    }
}
