<?php

declare(strict_types=1);

namespace App\Services;

use App\Patterns\Facade\CommuterTrackingFacade;
use App\Patterns\Facade\CommuterTrackingFacadeInterface;
use App\Repositories\AnnouncementRepository;
use App\Repositories\PublicTrackingFeedRepository;
use App\Repositories\RouteRepository;

/**
 * Read-only Public / Commuter Tracking Service delegating through CommuterTrackingFacade.
 */
final class PublicTrackingService implements CommuterTrackingFacadeInterface
{
    private readonly CommuterTrackingFacadeInterface $facade;

    public function __construct(
        PublicTrackingFeedRepository $publicFeed,
        RouteRepository $routes,
        AnnouncementRepository $announcements
    ) {
        $this->facade = new CommuterTrackingFacade($publicFeed, $routes, $announcements);
    }

    public function getPublicConfig(): array
    {
        return $this->facade->getPublicConfig();
    }

    public function getPublicRoutes(): array
    {
        return $this->facade->getPublicRoutes();
    }

    public function listLiveTrips(array $filters, int $limit, int $offset): array
    {
        return $this->facade->listLiveTrips($filters, $limit, $offset);
    }

    public function getTripDetails(string $identifier): array
    {
        return $this->facade->getTripDetails($identifier);
    }
}
