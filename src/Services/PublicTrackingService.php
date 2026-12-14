<?php

declare(strict_types=1);

namespace App\Services;

use App\Core\Env;
use App\Core\HttpException;
use App\Core\PgHelper;
use App\Repositories\AnnouncementRepository;
use App\Repositories\PublicTrackingFeedRepository;
use App\Repositories\RouteRepository;

/**
 * Read-only Public / Commuter Tracking Service.
 * Strictly returns public-safe data (zero driver PII, zero timekeeper accounts, zero service_role secrets).
 */
final class PublicTrackingService
{
    public function __construct(
        private readonly PublicTrackingFeedRepository $publicFeed,
        private readonly RouteRepository $routes,
        private readonly AnnouncementRepository $announcements
    ) {
    }

    /**
     * Exposes only safe public configuration for browser clients (Realtime + map tiles).
     * The MapTiler key is a browser key by design: restrict it to your site's domain
     * in the MapTiler dashboard (Allowed HTTP Origins).
     *
     * @return array<string, mixed>
     */
    public function getPublicConfig(): array
    {
        return [
            'app_name' => Env::get('APP_NAME', 'Davao-Mati Bus Tracking System'),
            'timezone' => Env::get('APP_TIMEZONE', 'Asia/Manila'),
            'supabase_url' => Env::get('SUPABASE_URL', ''),
            'supabase_publishable_key' => Env::get('SUPABASE_PUBLISHABLE_KEY', ''),
            'realtime_table' => 'public_tracking_feed',
            'realtime_schema' => 'public',
            'maptiler_api_key' => Env::get('MAPTILER_API_KEY', ''),
            'maptiler_map_style' => Env::get('MAPTILER_MAP_STYLE', 'streets-v2'),
        ];
    }

    /**
     * Returns active routes with their ordered public checkpoints.
     *
     * @return list<array<string, mixed>>
     */
    public function getPublicRoutes(): array
    {
        $list = $this->routes->list(['is_active' => true], 50, 0);
        $result = [];

        foreach ($list['items'] as $route) {
            $stops = $this->routes->getStops((string) $route['id']);
            $result[] = [
                'route_code' => $route['route_code'],
                'name' => $route['name'],
                'direction' => $route['direction'],
                'origin_terminal' => $route['origin_terminal']['name'],
                'destination_terminal' => $route['destination_terminal']['name'],
                'stop_count' => $route['stop_count'],
                'stops' => array_map(static fn(array $s): array => [
                    'sequence_order' => $s['sequence_order'],
                    'code' => $s['terminal_code'],
                    'name' => $s['terminal_name'],
                    'location' => $s['terminal_location'],
                ], $stops),
            ];
        }

        return $result;
    }

    /**
     * Queries public_tracking_feed for commuters (defaults operating_date to today unless searching).
     *
     * @param array{
     *     operating_date?: ?string,
     *     route_code?: ?string,
     *     bus_type?: ?string,
     *     status?: ?string,
     *     search?: ?string
     * } $filters
     * @return array{items: list<array<string, mixed>>, total: int, operating_date: ?string}
     */
    public function listLiveTrips(array $filters, int $limit, int $offset): array
    {
        // Default to today's operating date when no date and no explicit search query is provided
        if (empty($filters['operating_date']) && empty($filters['search'])) {
            $filters['operating_date'] = date('Y-m-d');
        }

        $result = $this->publicFeed->listPublicFeed($filters, $limit, $offset);

        return [
            'items' => $result['items'],
            'total' => $result['total'],
            'operating_date' => $filters['operating_date'] ?? null,
        ];
    }

    /**
     * Returns detailed public tracking progress for a single trip by UUID or trip_code.
     *
     * @return array<string, mixed>
     */
    public function getTripDetails(string $identifier): array
    {
        $trip = PgHelper::isUuid($identifier)
            ? $this->publicFeed->findByTripId(strtolower(trim($identifier)))
            : $this->publicFeed->findByTripCode($identifier);

        if ($trip === null) {
            throw HttpException::notFound('Trip not found in the public tracking feed.');
        }

        $tripId = (string) $trip['trip_id'];
        $routeCode = (string) $trip['route_code'];

        $trip['active_delays'] = $this->publicFeed->listPublicActiveDelaysForTrip($tripId);
        $trip['cancellation_reason'] = $trip['trip_status'] === 'cancelled'
            ? $this->publicFeed->getPublicCancellationReason($tripId)
            : null;
        $trip['announcements'] = $this->announcements->listPublishedForTripOrRoute($tripId, $routeCode);

        return $trip;
    }
}
