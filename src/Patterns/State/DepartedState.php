<?php

declare(strict_types=1);

namespace App\Patterns\State;

/**
 * Trip has departed from its origin terminal (#1) and is heading toward downstream checkpoints.
 */
final class DepartedState extends AbstractTripState
{
    public function getName(): string
    {
        return 'departed';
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
