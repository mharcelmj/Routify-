<?php

declare(strict_types=1);

namespace App\Patterns\State;

/**
 * Trip has departed an intermediate checkpoint (#2..#10) and is en route to the next stop.
 */
final class InTransitState extends AbstractTripState
{
    public function getName(): string
    {
        return 'in_transit';
    }

    public function canRecordCheckpointArrival(TripStateContext $context): bool
    {
        return true;
    }

    public function onCheckpointArrival(TripStateContext $context, bool $isFinalDestination): TripStateInterface
    {
        return $isFinalDestination ? new CompletedState() : new ArrivedState();
    }
}
