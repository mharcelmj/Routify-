<?php

declare(strict_types=1);

namespace App\Patterns\State;

/**
 * Trip is scheduled and awaiting origin departure (or downstream arrival if origin was missed).
 */
final class ScheduledState extends AbstractTripState
{
    public function getName(): string
    {
        return 'scheduled';
    }

    public function canRecordOriginDeparture(TripStateContext $context): bool
    {
        return true;
    }

    public function canRecordCheckpointArrival(TripStateContext $context): bool
    {
        // Downstream checkpoints can still log Arrival even if origin Departure was missed
        return true;
    }

    public function onOriginDeparture(TripStateContext $context): TripStateInterface
    {
        return new DepartedState();
    }

    public function onCheckpointArrival(TripStateContext $context, bool $isFinalDestination): TripStateInterface
    {
        return $isFinalDestination ? new CompletedState() : new ArrivedState();
    }
}
