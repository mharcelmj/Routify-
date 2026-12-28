<?php

declare(strict_types=1);

/**
 * API Front Controller
 * Davao-Mati Bus Tracking and Dispatch Management System
 */

$projectRoot = dirname(__DIR__, 2);

require_once $projectRoot . '/src/Core/Autoloader.php';

use App\Auth\SessionManager;
use App\Config\Database;
use App\Controllers\AnnouncementController;
use App\Controllers\AuthController;
use App\Controllers\BusController;
use App\Controllers\TimetableController;
use App\Controllers\CorrectionController;
use App\Controllers\DailyDispatchController;
use App\Controllers\DelayReportController;
use App\Controllers\DriverController;
use App\Controllers\PublicTrackingController;
use App\Controllers\ReportController;
use App\Controllers\RouteController;
use App\Controllers\TerminalController;
use App\Controllers\TimekeeperController;
use App\Controllers\TrackingController;
use App\Controllers\TripController;
use App\Core\Autoloader;
use App\Core\Env;
use App\Core\ErrorHandler;
use App\Core\Request;
use App\Core\Response;
use App\Core\Router;
use App\Middleware\AuthMiddleware;
use App\Patterns\Decorator\BaseSegmentEtaCalculator;
use App\Patterns\Facade\CommuterTrackingFacade;
use App\Patterns\Observer\AdminDashboardObserver;
use App\Patterns\Observer\PublicTrackingObserver;
use App\Patterns\Observer\TrackingSubject;
use App\Repositories\ActivityLogRepository;
use App\Repositories\AnnouncementRepository;
use App\Repositories\BusRepository;
use App\Repositories\TimetableRepository;
use App\Repositories\CorrectionRequestRepository;
use App\Repositories\DailyDispatchRepository;
use App\Repositories\DelayReportRepository;
use App\Repositories\DriverRepository;
use App\Repositories\PublicTrackingFeedRepository;
use App\Repositories\ReportRepository;
use App\Repositories\RouteRepository;
use App\Repositories\TerminalRepository;
use App\Repositories\TimekeeperAssignmentRepository;
use App\Repositories\TrackingUpdateRepository;
use App\Repositories\TripPersonnelRepository;
use App\Repositories\TripRepository;
use App\Repositories\UserRepository;
use App\Services\AnnouncementService;
use App\Services\AuthService;
use App\Services\DailyScheduleService;
use App\Services\BusService;
use App\Services\TimetableService;
use App\Services\CorrectionService;
use App\Services\DailyDispatchService;
use App\Services\DelayReportService;
use App\Services\DriverService;
use App\Services\EtaCalculator;
use App\Services\PublicTrackingService;
use App\Services\ReportService;
use App\Services\RouteService;
use App\Services\ShiftService;
use App\Services\TerminalService;
use App\Services\TimekeeperService;
use App\Services\TrackingService;
use App\Services\TripService;

Autoloader::register($projectRoot . '/src');
Env::load($projectRoot . '/.env');

date_default_timezone_set(Env::get('APP_TIMEZONE', 'Asia/Manila') ?? 'Asia/Manila');
ErrorHandler::register();

// ----------------------------------------------------------------------------
// CORS handling for local frontend / Postman testing
// ----------------------------------------------------------------------------
$origin = $_SERVER['HTTP_ORIGIN'] ?? '';
$allowedOriginsRaw = Env::get('CORS_ALLOWED_ORIGINS', 'http://localhost,http://127.0.0.1') ?? '';
$allowedOrigins = array_values(array_filter(array_map('trim', explode(',', $allowedOriginsRaw))));

if ($origin !== '' && in_array($origin, $allowedOrigins, true)) {
    header("Access-Control-Allow-Origin: {$origin}");
    header('Vary: Origin');
    header('Access-Control-Allow-Credentials: true');
    header('Access-Control-Allow-Headers: Content-Type, X-CSRF-Token, X-Requested-With');
    header('Access-Control-Allow-Methods: GET, POST, PUT, PATCH, DELETE, OPTIONS');
}

if (strtoupper($_SERVER['REQUEST_METHOD'] ?? 'GET') === 'OPTIONS') {
    Response::noContent();
    exit;
}

// ----------------------------------------------------------------------------
// Lightweight lazy service factory (avoids DB connection on pure health probes)
// ----------------------------------------------------------------------------
$services = [];
$get = static function (string $key) use (&$services): object {
    if (isset($services[$key])) {
        return $services[$key];
    }

    $pdo = Database::getConnection();

    $services['activity_logs'] ??= new ActivityLogRepository($pdo);
    $services['user_repo'] ??= new UserRepository($pdo);
    $services['bus_repo'] ??= new BusRepository($pdo);
    $services['driver_repo'] ??= new DriverRepository($pdo);
    $services['terminal_repo'] ??= new TerminalRepository($pdo);
    $services['route_repo'] ??= new RouteRepository($pdo);
    $services['tk_assignment_repo'] ??= new TimekeeperAssignmentRepository($pdo);
    $services['dispatch_repo'] ??= new DailyDispatchRepository($pdo);
    $services['trip_repo'] ??= new TripRepository($pdo);
    $services['trip_personnel_repo'] ??= new TripPersonnelRepository($pdo);
    $services['public_feed_repo'] ??= new PublicTrackingFeedRepository($pdo);
    $services['tracking_update_repo'] ??= new TrackingUpdateRepository($pdo);
    $services['correction_repo'] ??= new CorrectionRequestRepository($pdo);
    $services['delay_repo'] ??= new DelayReportRepository($pdo);
    $services['announcement_repo'] ??= new AnnouncementRepository($pdo);
    $services['report_repo'] ??= new ReportRepository($pdo);
    $services['timetable_repo'] ??= new TimetableRepository($pdo);

    $services['base_eta_calculator'] ??= new BaseSegmentEtaCalculator();
    $services['eta_calculator'] ??= new EtaCalculator($services['base_eta_calculator']);

    if (!isset($services['tracking_subject'])) {
        $subject = new TrackingSubject();
        $subject->attach(new PublicTrackingObserver(
            $services['trip_repo'],
            $services['route_repo'],
            $services['tracking_update_repo'],
            $services['delay_repo'],
            $services['public_feed_repo'],
            $services['base_eta_calculator']
        ));
        $subject->attach(new AdminDashboardObserver($services['activity_logs']));
        $services['tracking_subject'] = $subject;
    }

    $services['auth_service'] ??= new AuthService(
        $services['user_repo'],
        $services['activity_logs'],
        $services['terminal_repo']
    );
    $services['bus_service'] ??= new BusService($services['bus_repo'], $services['activity_logs']);
    $services['driver_service'] ??= new DriverService($services['driver_repo'], $services['activity_logs']);
    $services['terminal_service'] ??= new TerminalService($services['terminal_repo'], $services['activity_logs']);
    $services['route_service'] ??= new RouteService($services['route_repo'], $services['terminal_repo'], $services['activity_logs']);
    $services['timekeeper_service'] ??= new TimekeeperService(
        $services['user_repo'],
        $services['terminal_repo'],
        $services['tk_assignment_repo'],
        $services['activity_logs']
    );
    $services['dispatch_service'] ??= new DailyDispatchService(
        $services['dispatch_repo'],
        $services['trip_repo'],
        $services['bus_repo'],
        $services['driver_repo'],
        $services['activity_logs']
    );
    $services['trip_service'] ??= new TripService(
        $services['trip_repo'],
        $services['dispatch_repo'],
        $services['trip_personnel_repo'],
        $services['bus_repo'],
        $services['driver_repo'],
        $services['route_repo'],
        $services['public_feed_repo'],
        $services['eta_calculator'],
        $services['activity_logs'],
        $services['tracking_subject']
    );
    $services['shift_service'] ??= new ShiftService(
        $pdo,
        $services['trip_repo'],
        $services['route_repo'],
        $services['trip_service'],
        $services['public_feed_repo'],
        $services['eta_calculator'],
        $services['activity_logs']
    );
    $services['tracking_service'] ??= new TrackingService(
        $services['trip_repo'],
        $services['route_repo'],
        $services['terminal_repo'],
        $services['tracking_update_repo'],
        $services['delay_repo'],
        $services['public_feed_repo'],
        $services['tracking_subject'],
        $services['shift_service']
    );
    $services['correction_service'] ??= new CorrectionService(
        $services['correction_repo'],
        $services['tracking_update_repo'],
        $services['trip_repo'],
        $services['route_repo'],
        $services['tracking_subject'],
        $services['activity_logs']
    );
    $services['delay_service'] ??= new DelayReportService(
        $services['delay_repo'],
        $services['trip_repo'],
        $services['route_repo'],
        $services['tracking_update_repo'],
        $services['tracking_subject']
    );
    $services['announcement_service'] ??= new AnnouncementService(
        $services['announcement_repo'],
        $services['route_repo'],
        $services['trip_repo'],
        $services['activity_logs']
    );
    $services['commuter_facade'] ??= new CommuterTrackingFacade(
        $services['public_feed_repo'],
        $services['route_repo'],
        $services['announcement_repo']
    );
    $services['public_tracking_service'] ??= new PublicTrackingService(
        $services['public_feed_repo'],
        $services['route_repo'],
        $services['announcement_repo']
    );
    $services['report_service'] ??= new ReportService(
        $services['report_repo'],
        $services['activity_logs']
    );

    $services['daily_schedule'] ??= new DailyScheduleService(
        $pdo,
        $services['route_repo'],
        $services['trip_repo'],
        $services['tracking_update_repo'],
        $services['dispatch_service'],
        $services['trip_service'],
        $services['delay_service'],
        $services['tracking_subject'],
        $services['activity_logs'],
        $services['shift_service'],
        $services['timetable_repo']
    );
    $services['timetable_service'] ??= new TimetableService(
        $services['timetable_repo'],
        $services['bus_repo'],
        $services['driver_repo'],
        $services['route_repo'],
        $services['activity_logs'],
        $services['daily_schedule']
    );

    $services['auth_controller'] ??= new AuthController($services['auth_service']);
    $services['bus_controller'] ??= new BusController($services['bus_service']);
    $services['timetable_controller'] ??= new TimetableController($services['timetable_service']);
    $services['driver_controller'] ??= new DriverController($services['driver_service']);
    $services['terminal_controller'] ??= new TerminalController($services['terminal_service']);
    $services['route_controller'] ??= new RouteController($services['route_service']);
    $services['timekeeper_controller'] ??= new TimekeeperController($services['timekeeper_service']);
    $services['dispatch_controller'] ??= new DailyDispatchController($services['dispatch_service']);
    $services['trip_controller'] ??= new TripController($services['trip_service']);
    $services['tracking_controller'] ??= new TrackingController($services['tracking_service']);
    $services['correction_controller'] ??= new CorrectionController($services['correction_service']);
    $services['delay_controller'] ??= new DelayReportController($services['delay_service']);
    $services['announcement_controller'] ??= new AnnouncementController($services['announcement_service']);
    $services['public_tracking_controller'] ??= new PublicTrackingController($services['commuter_facade']);
    $services['report_controller'] ??= new ReportController($services['report_service']);

    return $services[$key];
};

// Lazy auth middleware wrapper
$requireAuth = static function (Request $req, callable $next) use ($get): void {
    /** @var AuthService $authService */
    $authService = $get('auth_service');
    AuthMiddleware::requireAuth($authService)($req, $next);
};
$requireAdmin = AuthMiddleware::requireRole('admin');
$requireStaff = AuthMiddleware::requireRole('admin', 'timekeeper');
$requireCsrf = AuthMiddleware::requireCsrf();

// ----------------------------------------------------------------------------
// Route Definitions
// ----------------------------------------------------------------------------
$router = new Router();

// Health check
$healthHandler = static function (Request $request): void {
    $data = [
        'service' => Env::get('APP_NAME', 'Davao-Mati Bus Tracking System'),
        'status' => 'ok',
        'php_version' => PHP_VERSION,
        'timezone' => date_default_timezone_get(),
        'timestamp' => date(DATE_ATOM),
    ];

    if ($request->query('db') === '1') {
        $pdo = Database::getConnection();
        $data['database'] = (string) $pdo->query('SELECT current_database()')->fetchColumn();
        $data['db_connected'] = true;
    }

    Response::ok($data, 'API is healthy.');
};

$router->get('/health', $healthHandler);
$router->get('/v1/health', $healthHandler);

// Phase 4: Authentication & Session routes
$router->group('/v1/auth', [], static function (Router $r) use ($get, $requireAuth, $requireCsrf): void {
    $r->post('/login', static function (Request $req) use ($get): void {
        /** @var AuthController $ctrl */
        $ctrl = $get('auth_controller');
        $ctrl->login($req);
    });

    $r->post('/google', static function (Request $req) use ($get): void {
        /** @var AuthController $ctrl */
        $ctrl = $get('auth_controller');
        $ctrl->googleLogin($req);
    });

    $r->post('/register', static function (Request $req) use ($get): void {
        /** @var AuthController $ctrl */
        $ctrl = $get('auth_controller');
        $ctrl->register($req);
    });

    $r->post('/google-register', static function (Request $req) use ($get): void {
        /** @var AuthController $ctrl */
        $ctrl = $get('auth_controller');
        $ctrl->googleRegister($req);
    });

    $r->get('/csrf', static function (Request $req) use ($get): void {
        SessionManager::start();
        /** @var AuthController $ctrl */
        $ctrl = $get('auth_controller');
        $ctrl->csrf($req);
    });

    $r->get('/me', static function (Request $req) use ($get): void {
        /** @var AuthController $ctrl */
        $ctrl = $get('auth_controller');
        $ctrl->me($req);
    }, [$requireAuth]);

    $r->post('/logout', static function (Request $req) use ($get): void {
        /** @var AuthController $ctrl */
        $ctrl = $get('auth_controller');
        $ctrl->logout($req);
    }, [$requireAuth, $requireCsrf]);

    $r->post('/change-password', static function (Request $req) use ($get): void {
        /** @var AuthController $ctrl */
        $ctrl = $get('auth_controller');
        $ctrl->changePassword($req);
    }, [$requireAuth, $requireCsrf]);
});

// Phase 5: Admin Management APIs (Admin-only + CSRF on state-changing requests)
$router->group('/v1/admin', [$requireAuth, $requireAdmin, $requireCsrf], static function (Router $r) use ($get): void {
    // Buses
    $r->get('/timetable', static fn(Request $req) => $get('timetable_controller')->index($req));
    $r->post('/timetable', static fn(Request $req) => $get('timetable_controller')->store($req));
    $r->post('/timetable/rebuild', static fn(Request $req) => $get('timetable_controller')->rebuild($req));
    $r->post('/timetable/new-day', static fn(Request $req) => $get('timetable_controller')->newDay($req));
    $r->put('/timetable/{id}', static fn(Request $req) => $get('timetable_controller')->update($req));
    $r->delete('/timetable/{id}', static fn(Request $req) => $get('timetable_controller')->destroy($req));
    $r->get('/buses', static fn(Request $req) => $get('bus_controller')->index($req));
    $r->post('/buses', static fn(Request $req) => $get('bus_controller')->store($req));
    $r->get('/buses/{id}', static fn(Request $req) => $get('bus_controller')->show($req));
    $r->put('/buses/{id}', static fn(Request $req) => $get('bus_controller')->update($req));
    $r->patch('/buses/{id}/status', static fn(Request $req) => $get('bus_controller')->updateStatus($req));
    $r->delete('/buses/{id}', static fn(Request $req) => $get('bus_controller')->destroy($req));

    // Drivers
    $r->get('/drivers', static fn(Request $req) => $get('driver_controller')->index($req));
    $r->post('/drivers', static fn(Request $req) => $get('driver_controller')->store($req));
    $r->get('/drivers/{id}', static fn(Request $req) => $get('driver_controller')->show($req));
    $r->put('/drivers/{id}', static fn(Request $req) => $get('driver_controller')->update($req));
    $r->patch('/drivers/{id}/status', static fn(Request $req) => $get('driver_controller')->updateStatus($req));

    // Terminals (Checkpoints)
    $r->get('/terminals', static fn(Request $req) => $get('terminal_controller')->index($req));
    $r->post('/terminals', static fn(Request $req) => $get('terminal_controller')->store($req));
    $r->get('/terminals/{id}', static fn(Request $req) => $get('terminal_controller')->show($req));
    $r->put('/terminals/{id}', static fn(Request $req) => $get('terminal_controller')->update($req));
    $r->patch('/terminals/{id}/status', static fn(Request $req) => $get('terminal_controller')->updateStatus($req));

    // Routes, Ordered Checkpoints & Segment ETA Durations
    $r->get('/routes', static fn(Request $req) => $get('route_controller')->index($req));
    $r->post('/routes', static fn(Request $req) => $get('route_controller')->store($req));
    $r->get('/routes/{id}', static fn(Request $req) => $get('route_controller')->show($req));
    $r->put('/routes/{id}', static fn(Request $req) => $get('route_controller')->update($req));
    $r->put('/routes/{id}/stops', static fn(Request $req) => $get('route_controller')->replaceStops($req));
    $r->put('/routes/{id}/segments', static fn(Request $req) => $get('route_controller')->updateSegments($req));
    $r->patch('/routes/{id}/segments/{segmentId}', static fn(Request $req) => $get('route_controller')->updateSingleSegment($req));
    $r->patch('/routes/{id}/status', static fn(Request $req) => $get('route_controller')->updateStatus($req));

    // Timekeepers & Strict 1-to-1 Terminal Assignments
    $r->get('/timekeepers', static fn(Request $req) => $get('timekeeper_controller')->index($req));
    $r->post('/timekeepers', static fn(Request $req) => $get('timekeeper_controller')->store($req));
    $r->get('/timekeepers/{id}', static fn(Request $req) => $get('timekeeper_controller')->show($req));
    $r->put('/timekeepers/{id}', static fn(Request $req) => $get('timekeeper_controller')->update($req));
    $r->patch('/timekeepers/{id}/status', static fn(Request $req) => $get('timekeeper_controller')->updateStatus($req));
    $r->post('/timekeepers/{id}/approve', static fn(Request $req) => $get('timekeeper_controller')->approve($req));
    $r->post('/timekeepers/{id}/reject', static fn(Request $req) => $get('timekeeper_controller')->reject($req));
    $r->put('/timekeepers/{id}/assignment', static fn(Request $req) => $get('timekeeper_controller')->assignTerminal($req));
    $r->delete('/timekeepers/{id}/assignment', static fn(Request $req) => $get('timekeeper_controller')->unassignTerminal($req));
    $r->post('/timekeepers/{id}/reset-password', static fn(Request $req) => $get('timekeeper_controller')->resetPassword($req));
    $r->get('/timekeeper-assignments', static fn(Request $req) => $get('timekeeper_controller')->listAssignments($req));

    // Phase 6: Daily Bus Dispatches (Operating Days)
    $r->get('/dispatches', static fn(Request $req) => $get('dispatch_controller')->index($req));
    $r->post('/dispatches', static fn(Request $req) => $get('dispatch_controller')->store($req));
    $r->get('/dispatches/{id}', static fn(Request $req) => $get('dispatch_controller')->show($req));
    $r->put('/dispatches/{id}', static fn(Request $req) => $get('dispatch_controller')->update($req));
    $r->patch('/dispatches/{id}/status', static fn(Request $req) => $get('dispatch_controller')->updateStatus($req));

    // Phase 6: Trips & Trip Driver Personnel
    $r->get('/trips', static fn(Request $req) => $get('trip_controller')->index($req));
    $r->post('/trips', static fn(Request $req) => $get('trip_controller')->store($req));
    $r->get('/trips/{id}', static fn(Request $req) => $get('trip_controller')->show($req));
    $r->put('/trips/{id}', static fn(Request $req) => $get('trip_controller')->update($req));
    $r->put('/trips/{id}/personnel', static fn(Request $req) => $get('trip_controller')->updatePersonnel($req));
    $r->post('/trips/{id}/cancel', static fn(Request $req) => $get('trip_controller')->cancel($req));

    // Phase 7: Admin Tracking Governance (Delayed Submissions, Correction Review, Direct Corrections, Delays)
    $r->get('/tracking/delayed-submissions', static fn(Request $req) => $get('tracking_controller')->listDelayedSubmissions($req));
    $r->post('/tracking/updates/{updateId}/correct', static fn(Request $req) => $get('correction_controller')->directAdminCorrection($req));
    $r->get('/correction-requests', static fn(Request $req) => $get('correction_controller')->listRequests($req));
    $r->post('/correction-requests/{id}/approve', static fn(Request $req) => $get('correction_controller')->approveRequest($req));
    $r->post('/correction-requests/{id}/reject', static fn(Request $req) => $get('correction_controller')->rejectRequest($req));
    $r->get('/delays', static fn(Request $req) => $get('delay_controller')->index($req));

    // Phase 8: Admin Announcements, Dashboard KPIs, Operational Reports & Audit Logs
    $r->get('/announcements', static fn(Request $req) => $get('announcement_controller')->indexAdmin($req));
    $r->post('/announcements', static fn(Request $req) => $get('announcement_controller')->store($req));
    $r->get('/announcements/{id}', static fn(Request $req) => $get('announcement_controller')->show($req));
    $r->put('/announcements/{id}', static fn(Request $req) => $get('announcement_controller')->update($req));
    $r->patch('/announcements/{id}/status', static fn(Request $req) => $get('announcement_controller')->updateStatus($req));
    $r->delete('/announcements/{id}', static fn(Request $req) => $get('announcement_controller')->destroy($req));

    $r->get('/dashboard', static fn(Request $req) => $get('report_controller')->dashboard($req));
    $r->get('/reports/daily-operations', static fn(Request $req) => $get('report_controller')->dailyOperations($req));
    $r->get('/reports/delays', static fn(Request $req) => $get('report_controller')->delayAnalysis($req));
    $r->get('/reports/terminals', static fn(Request $req) => $get('report_controller')->terminalActivity($req));
    $r->get('/activity-logs', static fn(Request $req) => $get('report_controller')->activityLogs($req));

});

// Phase 8: Public / Commuter Read-Only API (NO login required)
$router->group('/v1/public', [], static function (Router $r) use ($get): void {
    $r->get('/config', static fn(Request $req) => $get('public_tracking_controller')->config($req));
    $r->get('/routes', static fn(Request $req) => $get('public_tracking_controller')->routes($req));
    $r->get('/trips', static fn(Request $req) => $get('public_tracking_controller')->trips($req));
    $r->get('/trips/{identifier}', static fn(Request $req) => $get('public_tracking_controller')->showTrip($req));
    $r->get('/announcements', static fn(Request $req) => $get('announcement_controller')->indexPublic($req));
});

// Phase 7: Shared Staff Tracking Operations (Timekeeper + Admin, CSRF on writes)
$router->group('/v1/tracking', [$requireAuth, $requireStaff, $requireCsrf], static function (Router $r) use ($get): void {
    $r->get('/queue', static fn(Request $req) => $get('tracking_controller')->queue($req));
    $r->get('/trips/{tripId}', static fn(Request $req) => $get('tracking_controller')->timeline($req));
    $r->post('/trips/{tripId}/updates', static fn(Request $req) => $get('tracking_controller')->recordUpdate($req));
    $r->post('/updates/{updateId}/undo', static fn(Request $req) => $get('tracking_controller')->undoUpdate($req));
    $r->post('/updates/{updateId}/correction-requests', static fn(Request $req) => $get('correction_controller')->submitRequest($req));
    $r->get('/updates/{updateId}/revisions', static fn(Request $req) => $get('correction_controller')->listRevisions($req));
    $r->get('/correction-requests', static fn(Request $req) => $get('correction_controller')->listRequests($req));
    $r->get('/delays', static fn(Request $req) => $get('delay_controller')->index($req));
    $r->post('/trips/{tripId}/delays', static fn(Request $req) => $get('delay_controller')->store($req));
    $r->post('/delays/{delayId}/resolve', static fn(Request $req) => $get('delay_controller')->resolve($req));
});

// Dispatch incoming HTTP request
$request = Request::capture();

// Keep today's regular timetable filled and moving, and make sure every bus that finished
// its trip out has its trip back (throttled; never blocks the request on errors).
try {
    $get('daily_schedule')->tick();
} catch (\Throwable $e) {
    error_log('[daily-schedule] ' . $e->getMessage());
}

$router->dispatch($request);
