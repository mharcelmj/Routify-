<?php

declare(strict_types=1);

namespace App\Patterns\State;

/**
 * Behavioral State Pattern interface governing legal trip lifecycle transitions.
 */
interface TripStateInterface
{
    public function getName(): string;

    public function isTerminal(): bool;

    public function canRecordOriginDeparture(TripStateContext $context): bool;

    public function canRecordCheckpointArrival(TripStateContext $context): bool;

    public function canRecordIntermediateDeparture(TripStateContext $context): bool;

    public function canReportDelay(TripStateContext $context): bool;

    public function canResolveDelay(TripStateContext $context): bool;

    public function canCancel(TripStateContext $context): bool;

    public function onOriginDeparture(TripStateContext $context): self;

    public function onCheckpointArrival(TripStateContext $context, bool $isFinalDestination): self;

    public function onIntermediateDeparture(TripStateContext $context): self;

    public function onDelayReported(TripStateContext $context): self;

    public function onDelayResolved(TripStateContext $context, string $resumeStatus): self;

    public function onCancel(TripStateContext $context): self;
}
