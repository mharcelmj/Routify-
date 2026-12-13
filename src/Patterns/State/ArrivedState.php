<?php

declare(strict_types=1);

namespace App\Patterns\State;

/**
 * Trip has arrived at an intermediate checkpoint (#2..#10) and is awaiting departure
 * (or a downstream checkpoint arrival if intermediate departure was missed).
 */
final class ArrivedState extends AbstractTripState
{
    public function getName(): string
    {
        return 'arrived';
    }

    public function canRecordCheckpointArrival(TripStateContext $context): bool
    {
        return true;
    }

    public function canRecordIntermediateDeparture(TripStateContext $context): bool
    {
        return true;
    }

    public function onCheckpointArrival(TripStateContext $context, bool $isFinalDestination): TripStateInterface
    {
        return $isFinalDestination ? new CompletedState() : new ArrivedState();
    }

    public function onIntermediateDeparture(TripStateContext $context): TripStateInterface
    {
        return new InTransitState();
    }
}
