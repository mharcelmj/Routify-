<?php

declare(strict_types=1);

namespace App\Repositories;

use App\Core\PgHelper;
use PDO;

/**
 * Aggregated SQL reporting and Admin Dashboard KPI queries.
 */
final class ReportRepository
{
    public function __construct(private readonly PDO $db)
    {
    }

    /**
     * Returns comprehensive Admin Dashboard KPIs for a given operating date.
     *
     * @return array<string, mixed>
     */
    public function getDashboardSummary(string $operatingDate): array
    {
        $fleetSql = <<<'SQL'
            SELECT
                (SELECT COUNT(*) FROM public.buses) AS total_buses,
                (SELECT COUNT(*) FROM public.buses WHERE is_active = true AND status = 'active') AS active_buses,
                (SELECT COUNT(*) FROM public.buses WHERE status = 'maintenance') AS maintenance_buses,
                (SELECT COUNT(*) FROM public.drivers WHERE is_active = true) AS active_drivers,
                (SELECT COUNT(*) FROM public.terminals WHERE is_active = true) AS active_terminals,
                (SELECT COUNT(*) FROM public.timekeeper_assignments WHERE is_active = true) AS assigned_terminals,
                (SELECT COUNT(*) FROM public.users WHERE role = 'timekeeper' AND is_active = true) AS active_timekeepers,
                (SELECT COUNT(*) FROM public.routes WHERE is_active = true) AS active_routes
        SQL;
        $fleet = $this->db->query($fleetSql)->fetch() ?: [];

        $dispatchStmt = $this->db->prepare(
            "SELECT
                COUNT(*) AS total_dispatches,
                COUNT(*) FILTER (WHERE status = 'active') AS active_dispatches,
                COUNT(*) FILTER (WHERE status = 'completed') AS completed_dispatches,
                COUNT(*) FILTER (WHERE status = 'cancelled') AS cancelled_dispatches
             FROM public.daily_dispatches
             WHERE operating_date = :operating_date"
        );
        $dispatchStmt->execute([':operating_date' => $operatingDate]);
        $dispatches = $dispatchStmt->fetch() ?: [];

        $tripsStmt = $this->db->prepare(
            "SELECT
                COUNT(*) AS total_trips,
                COUNT(*) FILTER (WHERE t.status = 'scheduled') AS scheduled,
                COUNT(*) FILTER (WHERE t.status = 'departed') AS departed,
                COUNT(*) FILTER (WHERE t.status = 'in_transit') AS in_transit,
                COUNT(*) FILTER (WHERE t.status = 'arrived') AS arrived,
                COUNT(*) FILTER (WHERE t.status = 'delayed') AS delayed,
                COUNT(*) FILTER (WHERE t.status = 'completed') AS completed,
                COUNT(*) FILTER (WHERE t.status = 'cancelled') AS cancelled
             FROM public.trips t
             JOIN public.daily_dispatches dd ON dd.id = t.daily_dispatch_id
             WHERE dd.operating_date = :operating_date"
        );
        $tripsStmt->execute([':operating_date' => $operatingDate]);
        $trips = $tripsStmt->fetch() ?: [];

        $alertsStmt = $this->db->prepare(
            "SELECT
                (SELECT COUNT(*) FROM public.delay_reports WHERE status = 'active') AS active_delay_reports,
                (SELECT COUNT(*) FROM public.tracking_correction_requests WHERE status = 'pending') AS pending_correction_requests,
                (SELECT COUNT(*)
                 FROM public.tracking_updates tu
                 JOIN public.trips tr ON tr.id = tu.trip_id
                 JOIN public.daily_dispatches dd ON dd.id = tr.daily_dispatch_id
                 WHERE dd.operating_date = :operating_date AND tu.is_delayed_submission = true) AS delayed_submissions_today,
                (SELECT COUNT(*)
                 FROM public.announcements
                 WHERE status = 'published' AND (expires_at IS NULL OR expires_at > NOW())) AS active_announcements,
                (SELECT COUNT(*)
                 FROM public.users
                 WHERE role = 'timekeeper' AND approval_status = 'pending') AS pending_timekeeper_approvals"
        );
        $alertsStmt->execute([':operating_date' => $operatingDate]);
        $alerts = $alertsStmt->fetch() ?: [];

        $activeTerminals = (int) ($fleet['active_terminals'] ?? 0);
        $assignedTerminals = (int) ($fleet['assigned_terminals'] ?? 0);

        return [
            'operating_date' => $operatingDate,
            'fleet_and_network' => [
                'total_buses' => (int) ($fleet['total_buses'] ?? 0),
                'active_buses' => (int) ($fleet['active_buses'] ?? 0),
                'maintenance_buses' => (int) ($fleet['maintenance_buses'] ?? 0),
                'active_drivers' => (int) ($fleet['active_drivers'] ?? 0),
                'active_routes' => (int) ($fleet['active_routes'] ?? 0),
                'active_terminals' => $activeTerminals,
                'assigned_terminals' => $assignedTerminals,
                'unassigned_terminals' => max(0, $activeTerminals - $assignedTerminals),
                'active_timekeepers' => (int) ($fleet['active_timekeepers'] ?? 0),
            ],
            'dispatches' => [
                'total' => (int) ($dispatches['total_dispatches'] ?? 0),
                'active' => (int) ($dispatches['active_dispatches'] ?? 0),
                'completed' => (int) ($dispatches['completed_dispatches'] ?? 0),
                'cancelled' => (int) ($dispatches['cancelled_dispatches'] ?? 0),
            ],
            'trips_by_status' => [
                'total' => (int) ($trips['total_trips'] ?? 0),
                'scheduled' => (int) ($trips['scheduled'] ?? 0),
                'departed' => (int) ($trips['departed'] ?? 0),
                'in_transit' => (int) ($trips['in_transit'] ?? 0),
                'arrived' => (int) ($trips['arrived'] ?? 0),
                'delayed' => (int) ($trips['delayed'] ?? 0),
                'completed' => (int) ($trips['completed'] ?? 0),
                'cancelled' => (int) ($trips['cancelled'] ?? 0),
            ],
            'alerts' => [
                'active_delay_reports' => (int) ($alerts['active_delay_reports'] ?? 0),
                'pending_correction_requests' => (int) ($alerts['pending_correction_requests'] ?? 0),
                'delayed_submissions_today' => (int) ($alerts['delayed_submissions_today'] ?? 0),
                'active_announcements' => (int) ($alerts['active_announcements'] ?? 0),
                'pending_timekeeper_approvals' => (int) ($alerts['pending_timekeeper_approvals'] ?? 0),
            ],
        ];
    }

    /**
     * Date-range operational performance report broken down overall, by route, by bus type, and by day.
     *
     * @return array<string, mixed>
     */
    public function getDailyOperationsReport(
        string $dateFrom,
        string $dateTo,
        ?string $routeId,
        ?string $busType
    ): array {
        $where = ['dd.operating_date BETWEEN :date_from AND :date_to'];
        $params = [
            ':date_from' => $dateFrom,
            ':date_to' => $dateTo,
        ];

        if ($routeId !== null) {
            $where[] = 't.route_id = :route_id';
            $params[':route_id'] = $routeId;
        }

        if ($busType !== null) {
            $where[] = 'b.bus_type = :bus_type';
            $params[':bus_type'] = $busType;
        }

        $whereSql = implode(' AND ', $where);

        $summarySql = <<<SQL
            SELECT
                COUNT(DISTINCT dd.id) AS total_dispatches,
                COUNT(t.id) AS total_trips,
                COUNT(t.id) FILTER (WHERE t.status = 'completed') AS completed_trips,
                COUNT(t.id) FILTER (WHERE t.status = 'cancelled') AS cancelled_trips,
                COUNT(t.id) FILTER (WHERE t.status = 'delayed') AS currently_delayed_trips,
                COUNT(t.id) FILTER (WHERE t.status IN ('scheduled', 'departed', 'in_transit', 'arrived')) AS in_progress_trips,
                COUNT(DISTINCT t.id) FILTER (
                    WHERE EXISTS (SELECT 1 FROM public.delay_reports dr WHERE dr.trip_id = t.id)
                ) AS trips_with_delays
            FROM public.trips t
            JOIN public.daily_dispatches dd ON dd.id = t.daily_dispatch_id
            JOIN public.buses b ON b.id = dd.bus_id
            WHERE {$whereSql}
        SQL;

        $summaryStmt = $this->db->prepare($summarySql);
        $summaryStmt->execute($params);
        $sum = $summaryStmt->fetch() ?: [];

        $totalTrips = (int) ($sum['total_trips'] ?? 0);
        $completedTrips = (int) ($sum['completed_trips'] ?? 0);
        $completionRate = $totalTrips > 0 ? round(($completedTrips / $totalTrips) * 100, 1) : 0.0;

        // By route breakdown
        $byRouteSql = <<<SQL
            SELECT
                r.route_code,
                r.name AS route_name,
                COUNT(t.id) AS total_trips,
                COUNT(t.id) FILTER (WHERE t.status = 'completed') AS completed,
                COUNT(t.id) FILTER (WHERE t.status = 'cancelled') AS cancelled,
                COUNT(t.id) FILTER (WHERE t.status = 'delayed') AS delayed
            FROM public.trips t
            JOIN public.daily_dispatches dd ON dd.id = t.daily_dispatch_id
            JOIN public.buses b ON b.id = dd.bus_id
            JOIN public.routes r ON r.id = t.route_id
            WHERE {$whereSql}
            GROUP BY r.route_code, r.name
            ORDER BY r.route_code ASC
        SQL;
        $byRouteStmt = $this->db->prepare($byRouteSql);
        $byRouteStmt->execute($params);
        $byRoute = [];
        while ($row = $byRouteStmt->fetch()) {
            if (is_array($row)) {
                $byRoute[] = [
                    'route_code' => (string) $row['route_code'],
                    'route_name' => (string) $row['route_name'],
                    'total_trips' => (int) $row['total_trips'],
                    'completed' => (int) $row['completed'],
                    'cancelled' => (int) $row['cancelled'],
                    'delayed' => (int) $row['delayed'],
                ];
            }
        }

        // By bus type breakdown
        $byBusTypeSql = <<<SQL
            SELECT
                b.bus_type,
                COUNT(t.id) AS total_trips,
                COUNT(t.id) FILTER (WHERE t.status = 'completed') AS completed,
                COUNT(t.id) FILTER (WHERE t.status = 'cancelled') AS cancelled
            FROM public.trips t
            JOIN public.daily_dispatches dd ON dd.id = t.daily_dispatch_id
            JOIN public.buses b ON b.id = dd.bus_id
            WHERE {$whereSql}
            GROUP BY b.bus_type
            ORDER BY b.bus_type ASC
        SQL;
        $byBusTypeStmt = $this->db->prepare($byBusTypeSql);
        $byBusTypeStmt->execute($params);
        $byBusType = [];
        while ($row = $byBusTypeStmt->fetch()) {
            if (is_array($row)) {
                $byBusType[] = [
                    'bus_type' => (string) $row['bus_type'],
                    'total_trips' => (int) $row['total_trips'],
                    'completed' => (int) $row['completed'],
                    'cancelled' => (int) $row['cancelled'],
                ];
            }
        }

        // Daily series
        $byDaySql = <<<SQL
            SELECT
                dd.operating_date,
                COUNT(t.id) AS total_trips,
                COUNT(t.id) FILTER (WHERE t.status = 'completed') AS completed,
                COUNT(t.id) FILTER (WHERE t.status = 'cancelled') AS cancelled,
                COUNT(t.id) FILTER (WHERE t.status = 'delayed') AS delayed
            FROM public.trips t
            JOIN public.daily_dispatches dd ON dd.id = t.daily_dispatch_id
            JOIN public.buses b ON b.id = dd.bus_id
            WHERE {$whereSql}
            GROUP BY dd.operating_date
            ORDER BY dd.operating_date ASC
        SQL;
        $byDayStmt = $this->db->prepare($byDaySql);
        $byDayStmt->execute($params);
        $byDay = [];
        while ($row = $byDayStmt->fetch()) {
            if (is_array($row)) {
                $byDay[] = [
                    'operating_date' => (string) $row['operating_date'],
                    'total_trips' => (int) $row['total_trips'],
                    'completed' => (int) $row['completed'],
                    'cancelled' => (int) $row['cancelled'],
                    'delayed' => (int) $row['delayed'],
                ];
            }
        }

        return [
            'period' => ['date_from' => $dateFrom, 'date_to' => $dateTo],
            'summary' => [
                'total_dispatches' => (int) ($sum['total_dispatches'] ?? 0),
                'total_trips' => $totalTrips,
                'completed_trips' => $completedTrips,
                'cancelled_trips' => (int) ($sum['cancelled_trips'] ?? 0),
                'in_progress_trips' => (int) ($sum['in_progress_trips'] ?? 0),
                'currently_delayed_trips' => (int) ($sum['currently_delayed_trips'] ?? 0),
                'trips_with_delays' => (int) ($sum['trips_with_delays'] ?? 0),
                'completion_rate_percent' => $completionRate,
            ],
            'by_route' => $byRoute,
            'by_bus_type' => $byBusType,
            'by_day' => $byDay,
        ];
    }

    /**
     * Delay report & delayed-submission compliance analytics over a date range.
     *
     * @return array<string, mixed>
     */
    public function getDelayAnalysisReport(string $dateFrom, string $dateTo, ?string $routeId): array
    {
        $where = ['dd.operating_date BETWEEN :date_from AND :date_to'];
        $params = [
            ':date_from' => $dateFrom,
            ':date_to' => $dateTo,
        ];

        if ($routeId !== null) {
            $where[] = 't.route_id = :route_id';
            $params[':route_id'] = $routeId;
        }

        $whereSql = implode(' AND ', $where);

        $delaySql = <<<SQL
            SELECT
                COUNT(dr.id) AS total_delay_reports,
                COUNT(dr.id) FILTER (WHERE dr.status = 'active') AS active_delay_reports,
                COUNT(dr.id) FILTER (WHERE dr.status = 'resolved') AS resolved_delay_reports,
                ROUND(AVG(dr.estimated_delay_minutes)::numeric, 1) AS avg_estimated_delay_minutes,
                MAX(dr.estimated_delay_minutes) AS max_estimated_delay_minutes
            FROM public.delay_reports dr
            JOIN public.trips t ON t.id = dr.trip_id
            JOIN public.daily_dispatches dd ON dd.id = t.daily_dispatch_id
            WHERE {$whereSql}
        SQL;
        $delayStmt = $this->db->prepare($delaySql);
        $delayStmt->execute($params);
        $delaySummary = $delayStmt->fetch() ?: [];

        $byTerminalSql = <<<SQL
            SELECT
                COALESCE(term.code, 'UNSPECIFIED') AS terminal_code,
                COALESCE(term.name, 'Unspecified') AS terminal_name,
                COUNT(dr.id) AS delay_count,
                ROUND(AVG(dr.estimated_delay_minutes)::numeric, 1) AS avg_delay_minutes
            FROM public.delay_reports dr
            JOIN public.trips t ON t.id = dr.trip_id
            JOIN public.daily_dispatches dd ON dd.id = t.daily_dispatch_id
            LEFT JOIN public.terminals term ON term.id = dr.terminal_id
            WHERE {$whereSql}
            GROUP BY term.code, term.name
            ORDER BY delay_count DESC, terminal_name ASC
        SQL;
        $byTerminalStmt = $this->db->prepare($byTerminalSql);
        $byTerminalStmt->execute($params);
        $delaysByTerminal = [];
        while ($row = $byTerminalStmt->fetch()) {
            if (is_array($row)) {
                $delaysByTerminal[] = [
                    'terminal_code' => (string) $row['terminal_code'],
                    'terminal_name' => (string) $row['terminal_name'],
                    'delay_count' => (int) $row['delay_count'],
                    'avg_delay_minutes' => $row['avg_delay_minutes'] !== null ? (float) $row['avg_delay_minutes'] : null,
                ];
            }
        }

        $delayedSubSql = <<<SQL
            SELECT
                term.code AS terminal_code,
                term.name AS terminal_name,
                COUNT(tu.id) AS delayed_submission_count
            FROM public.tracking_updates tu
            JOIN public.trips t ON t.id = tu.trip_id
            JOIN public.daily_dispatches dd ON dd.id = t.daily_dispatch_id
            JOIN public.terminals term ON term.id = tu.terminal_id
            WHERE {$whereSql}
              AND tu.is_delayed_submission = true
            GROUP BY term.code, term.name
            ORDER BY delayed_submission_count DESC, term.name ASC
        SQL;
        $delayedSubStmt = $this->db->prepare($delayedSubSql);
        $delayedSubStmt->execute($params);
        $delayedSubmissionsByTerminal = [];
        while ($row = $delayedSubStmt->fetch()) {
            if (is_array($row)) {
                $delayedSubmissionsByTerminal[] = [
                    'terminal_code' => (string) $row['terminal_code'],
                    'terminal_name' => (string) $row['terminal_name'],
                    'delayed_submission_count' => (int) $row['delayed_submission_count'],
                ];
            }
        }

        return [
            'period' => ['date_from' => $dateFrom, 'date_to' => $dateTo],
            'delay_reports' => [
                'total' => (int) ($delaySummary['total_delay_reports'] ?? 0),
                'active' => (int) ($delaySummary['active_delay_reports'] ?? 0),
                'resolved' => (int) ($delaySummary['resolved_delay_reports'] ?? 0),
                'avg_estimated_delay_minutes' => $delaySummary['avg_estimated_delay_minutes'] !== null
                    ? (float) $delaySummary['avg_estimated_delay_minutes']
                    : null,
                'max_estimated_delay_minutes' => $delaySummary['max_estimated_delay_minutes'] !== null
                    ? (int) $delaySummary['max_estimated_delay_minutes']
                    : null,
            ],
            'delays_by_terminal' => $delaysByTerminal,
            'delayed_submissions_by_terminal' => $delayedSubmissionsByTerminal,
        ];
    }

    /**
     * Per-checkpoint operational activity & 1-to-1 timekeeper staffing status for an operating date.
     *
     * @return list<array<string, mixed>>
     */
    public function getTerminalActivityReport(string $operatingDate): array
    {
        $sql = <<<'SQL'
            WITH day_updates AS (
                SELECT
                    tu.terminal_id,
                    COUNT(*) FILTER (WHERE tu.event_type = 'arrival') AS arrivals_logged,
                    COUNT(*) FILTER (WHERE tu.event_type = 'departure') AS departures_logged,
                    COUNT(*) FILTER (WHERE tu.is_delayed_submission = true) AS delayed_submissions,
                    COUNT(*) FILTER (WHERE tu.has_been_corrected = true) AS corrected_updates
                FROM public.tracking_updates tu
                JOIN public.trips t ON t.id = tu.trip_id
                JOIN public.daily_dispatches dd ON dd.id = t.daily_dispatch_id
                WHERE dd.operating_date = :op_date_updates
                GROUP BY tu.terminal_id
            ),
            day_delays AS (
                SELECT
                    dr.terminal_id,
                    COUNT(*) FILTER (WHERE dr.status = 'active') AS active_delays,
                    COUNT(*) AS total_delays
                FROM public.delay_reports dr
                JOIN public.trips t ON t.id = dr.trip_id
                JOIN public.daily_dispatches dd ON dd.id = t.daily_dispatch_id
                WHERE dd.operating_date = :op_date_delays
                GROUP BY dr.terminal_id
            )
            SELECT
                term.id,
                term.code,
                term.name,
                term.location,
                term.is_active,
                u.id AS timekeeper_id,
                u.full_name AS timekeeper_name,
                u.username AS timekeeper_username,
                COALESCE(du.arrivals_logged, 0) AS arrivals_logged,
                COALESCE(du.departures_logged, 0) AS departures_logged,
                COALESCE(du.delayed_submissions, 0) AS delayed_submissions,
                COALESCE(du.corrected_updates, 0) AS corrected_updates,
                COALESCE(dl.active_delays, 0) AS active_delays,
                COALESCE(dl.total_delays, 0) AS total_delays
            FROM public.terminals term
            LEFT JOIN public.timekeeper_assignments ta
                ON ta.terminal_id = term.id AND ta.is_active = true
            LEFT JOIN public.users u
                ON u.id = ta.user_id
            LEFT JOIN day_updates du ON du.terminal_id = term.id
            LEFT JOIN day_delays dl ON dl.terminal_id = term.id
            WHERE term.is_active = true
            ORDER BY LOWER(term.name) ASC
        SQL;

        $stmt = $this->db->prepare($sql);
        $stmt->execute([
            ':op_date_updates' => $operatingDate,
            ':op_date_delays' => $operatingDate,
        ]);

        $items = [];
        while ($row = $stmt->fetch()) {
            if (is_array($row)) {
                $items[] = [
                    'terminal_id' => (string) $row['id'],
                    'code' => (string) $row['code'],
                    'name' => (string) $row['name'],
                    'location' => $row['location'] !== null ? (string) $row['location'] : null,
                    'assigned_timekeeper' => $row['timekeeper_id'] !== null ? [
                        'id' => (string) $row['timekeeper_id'],
                        'full_name' => (string) $row['timekeeper_name'],
                        'username' => (string) $row['timekeeper_username'],
                    ] : null,
                    'arrivals_logged' => (int) $row['arrivals_logged'],
                    'departures_logged' => (int) $row['departures_logged'],
                    'delayed_submissions' => (int) $row['delayed_submissions'],
                    'corrected_updates' => (int) $row['corrected_updates'],
                    'active_delays' => (int) $row['active_delays'],
                    'total_delays' => (int) $row['total_delays'],
                ];
            }
        }

        return $items;
    }
}
