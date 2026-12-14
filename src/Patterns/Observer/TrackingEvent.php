<?php

declare(strict_types=1);

namespace App\Patterns\Observer;

/**
 * Immutable domain event broadcast by TrackingSubject to attached observers.
 */
final class TrackingEvent
{
    public const TYPE_TRACKING_RECORDED = 'tracking.recorded';
    public const TYPE_TRACKING_CORRECTED = 'tracking.corrected';
    public const TYPE_TRACKING_UNDONE = 'tracking.undone';
    public const TYPE_DELAY_REPORTED = 'delay.reported';
    public const TYPE_DELAY_RESOLVED = 'delay.resolved';
    public const TYPE_TRIP_CANCELLED = 'trip.cancelled';

    /**
     * @param array<string, mixed>|null $oldValues
     * @param array<string, mixed>|null $newValues
     */
    public function __construct(
        public readonly string $eventType,
        public readonly string $tripId,
        public readonly string $tripCode,
        public readonly string $summary,
        public readonly ?string $actorUserId = null,
        public readonly ?string $ipAddress = null,
        public readonly string $entityType = 'trip',
        public readonly ?string $entityId = null,
        public readonly ?array $oldValues = null,
        public readonly ?array $newValues = null
    ) {
    }
}
