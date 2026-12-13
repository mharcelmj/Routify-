<?php

declare(strict_types=1);

namespace App\Patterns\Observer;

use App\Repositories\ActivityLogRepository;

/**
 * Concrete Observer responsible for keeping the Admin operational audit stream
 * synchronized in public.activity_logs whenever tracking, delay, correction, or cancellation events occur.
 */
final class AdminDashboardObserver implements TrackingObserverInterface
{
    public function __construct(private readonly ActivityLogRepository $activityLogs)
    {
    }

    public function getName(): string
    {
        return 'admin_dashboard_observer';
    }

    public function update(TrackingEvent $event): void
    {
        $this->activityLogs->record(
            $event->actorUserId,
            $event->eventType,
            $event->entityType,
            $event->entityId ?? $event->tripId,
            $event->summary,
            $event->oldValues,
            $event->newValues,
            $event->ipAddress
        );
    }
}
