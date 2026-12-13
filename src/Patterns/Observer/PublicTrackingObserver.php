<?php

declare(strict_types=1);

namespace App\Patterns\Observer;

use App\Repositories\DelayReportRepository;
use App\Repositories\PublicTrackingFeedRepository;
use App\Repositories\RouteRepository;
use App\Repositories\TrackingUpdateRepository;
use App\Repositories\TripRepository;
use App\Services\EtaCalculator;

/**
 * Concrete Observer responsible for recalculating checkpoint ETAs and updating
 * public.public_tracking_feed so Supabase Realtime pushes live updates to commuters
 * and signals the Admin dashboard to refresh privileged data.
 */
final class PublicTrackingObserver implements TrackingObserverInterface
{
    public function __construct(
        private readonly TripRepository $trips,
        private readonly RouteRepository $routes,
        private readonly TrackingUpdateRepository $trackingUpdates,
        private readonly DelayReportRepository $delayReports,
        private readonly PublicTrackingFeedRepository $publicFeed,
        private readonly EtaCalculator $etaCalculator
    ) {
    }

    public function getName(): string
    {
        return 'public_tracking_observer';
    }

    public function update(TrackingEvent $event): void
    {
        $trip = $this->trips->findById($event->tripId);
        if ($trip === null) {
            return;
        }

        $routeId = (string) $trip['route']['id'];
        $stops = $this->routes->getStops($routeId);
        $segments = $this->routes->getSegments($routeId);
        $updates = $this->trackingUpdates->listByTripId($event->tripId);

        $recordedByTerminal = [];
        $anchorTime = (string) $trip['scheduled_departure'];
        $anchorSequence = 1;
        $highestSequence = 0;

        foreach ($updates as $u) {
            $tid = (string) $u['terminal_id'];
            $seq = (int) $u['sequence_order'];
            $type = (string) $u['event_type'];
            $eventTime = (string) $u['event_time'];

            $recordedByTerminal[$tid][$type] = $eventTime;

            // Anchor ETA calculation at the furthest checkpoint reached along the route
            if ($seq > $highestSequence || ($seq === $highestSequence && $type === 'departure')) {
                $highestSequence = $seq;
                $anchorSequence = $seq;
                $anchorTime = $eventTime;
            }
        }

        $activeDelayMinutes = in_array($trip['status'], ['completed', 'cancelled'], true)
            ? 0
            : $this->delayReports->getActiveDelayMinutesForTrip($event->tripId);

        $etaSnapshot = $this->etaCalculator->buildEtaSnapshot(
            $stops,
            $segments,
            $anchorTime,
            $anchorSequence,
            $recordedByTerminal,
            $activeDelayMinutes
        );

        $this->publicFeed->syncTrip($event->tripId, $etaSnapshot);
    }
}
