<?php

declare(strict_types=1);

namespace App\Patterns\State;

/**
 * Trip has an active delay report. Operational checkpoint events resume normal progression,
 * or resolving all active delays restores the derived operational state.
 */
final class DelayedState extends AbstractTripState
{
    public function getName(): string
    {
        return 'delayed';
    }

    public function canRecordOriginDeparture(TripStateContext $context): bool
    {
        return true;
    }

    public function canRecordCheckpointArrival(TripStateContext $context): bool
    {
        return true;
    }

    public function canRecordIntermediateDeparture(TripStateContext $context): bool
    {
        return true;
    }

    public function canResolveDelay(TripStateContext $context): bool
    {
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

    public function onIntermediateDeparture(TripStateContext $context): TripStateInterface
    {
        return new InTransitState();
    }

    public function onDelayReported(TripStateContext $context): TripStateInterface
    {
        // Additional delay report keeps the trip in delayed state
        return $this;
    }

    public function onDelayResolved(TripStateContext $context, string $resumeStatus): TripStateInterface
    {
        $resolved = TripStateFactory::fromStatus($resumeStatus);
        if ($resolved->isTerminal() || $resolved->getName() === 'delayed') {
            return new ScheduledState();
        }

        return $resolved;
    }
}
