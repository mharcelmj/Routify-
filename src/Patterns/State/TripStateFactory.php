<?php

declare(strict_types=1);

namespace App\Patterns\State;

use InvalidArgumentException;

/**
 * Factory mapping persisted trip status strings to concrete TripStateInterface instances.
 */
final class TripStateFactory
{
    public static function fromStatus(string $status): TripStateInterface
    {
        return match ($status) {
            'scheduled' => new ScheduledState(),
            'departed' => new DepartedState(),
            'in_transit' => new InTransitState(),
            'arrived' => new ArrivedState(),
            'completed' => new CompletedState(),
            'delayed' => new DelayedState(),
            'cancelled' => new CancelledState(),
            default => throw new InvalidArgumentException("Unsupported trip state: '{$status}'."),
        };
    }
}
