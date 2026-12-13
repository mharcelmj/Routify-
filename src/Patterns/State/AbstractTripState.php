<?php

declare(strict_types=1);

namespace App\Patterns\State;

use App\Core\HttpException;

/**
 * Base trip state providing strict default rejections for disallowed transitions.
 */
abstract class AbstractTripState implements TripStateInterface
{
    public function isTerminal(): bool
    {
        return false;
    }

    public function canRecordOriginDeparture(TripStateContext $context): bool
    {
        return false;
    }

    public function canRecordCheckpointArrival(TripStateContext $context): bool
    {
        return false;
    }

    public function canRecordIntermediateDeparture(TripStateContext $context): bool
    {
        return false;
    }

    public function canReportDelay(TripStateContext $context): bool
    {
        return !$this->isTerminal();
    }

    public function canResolveDelay(TripStateContext $context): bool
    {
        return false;
    }

    public function canCancel(TripStateContext $context): bool
    {
        return !$this->isTerminal();
    }

    public function onOriginDeparture(TripStateContext $context): TripStateInterface
    {
        throw HttpException::conflict(
            sprintf('Cannot record origin departure while trip %s is in "%s" state.', $context->tripCode, $this->getName()),
            ['current_state' => $this->getName()]
        );
    }

    public function onCheckpointArrival(TripStateContext $context, bool $isFinalDestination): TripStateInterface
    {
        throw HttpException::conflict(
            sprintf('Cannot record checkpoint arrival while trip %s is in "%s" state.', $context->tripCode, $this->getName()),
            ['current_state' => $this->getName()]
        );
    }

    public function onIntermediateDeparture(TripStateContext $context): TripStateInterface
    {
        throw HttpException::conflict(
            sprintf('Cannot record intermediate departure while trip %s is in "%s" state.', $context->tripCode, $this->getName()),
            ['current_state' => $this->getName()]
        );
    }

    public function onDelayReported(TripStateContext $context): TripStateInterface
    {
        if ($this->isTerminal()) {
            throw HttpException::conflict(
                sprintf('Cannot report a delay for a %s trip (%s).', $this->getName(), $context->tripCode),
                ['current_state' => $this->getName()]
            );
        }

        return new DelayedState();
    }

    public function onDelayResolved(TripStateContext $context, string $resumeStatus): TripStateInterface
    {
        throw HttpException::conflict(
            sprintf('Trip %s is not currently in "delayed" state (current: "%s").', $context->tripCode, $this->getName()),
            ['current_state' => $this->getName()]
        );
    }

    public function onCancel(TripStateContext $context): TripStateInterface
    {
        if ($this->isTerminal()) {
            throw HttpException::conflict(
                sprintf('Cannot cancel trip %s because it is already "%s".', $context->tripCode, $this->getName()),
                ['current_state' => $this->getName()]
            );
        }

        return new CancelledState();
    }
}
