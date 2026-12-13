<?php

declare(strict_types=1);

namespace App\Patterns\State;

/**
 * State Pattern Context encapsulating a trip's active lifecycle state and delegation.
 */
final class TripStateContext
{
    private TripStateInterface $state;
    private string $previousStateName;

    public function __construct(
        public readonly string $tripId,
        public readonly string $tripCode,
        TripStateInterface $initialState
    ) {
        $this->state = $initialState;
        $this->previousStateName = $initialState->getName();
    }

    public function getState(): TripStateInterface
    {
        return $this->state;
    }

    public function getStateName(): string
    {
        return $this->state->getName();
    }

    public function getPreviousStateName(): string
    {
        return $this->previousStateName;
    }

    public function recordOriginDeparture(): string
    {
        $this->transitionTo($this->state->onOriginDeparture($this));
        return $this->state->getName();
    }

    public function recordCheckpointArrival(bool $isFinalDestination): string
    {
        $this->transitionTo($this->state->onCheckpointArrival($this, $isFinalDestination));
        return $this->state->getName();
    }

    public function recordIntermediateDeparture(): string
    {
        $this->transitionTo($this->state->onIntermediateDeparture($this));
        return $this->state->getName();
    }

    public function reportDelay(): string
    {
        $this->transitionTo($this->state->onDelayReported($this));
        return $this->state->getName();
    }

    public function resolveDelay(string $resumeStatus): string
    {
        $this->transitionTo($this->state->onDelayResolved($this, $resumeStatus));
        return $this->state->getName();
    }

    public function cancel(): string
    {
        $this->transitionTo($this->state->onCancel($this));
        return $this->state->getName();
    }

    private function transitionTo(TripStateInterface $nextState): void
    {
        $this->previousStateName = $this->state->getName();
        $this->state = $nextState;
    }
}
