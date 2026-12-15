<?php

declare(strict_types=1);

namespace App\Patterns\Decorator;

/**
 * Structural Decorator Pattern — Base Decorator delegating to a wrapped EtaCalculatorInterface.
 */
abstract class AbstractEtaDecorator implements EtaCalculatorInterface
{
    public function __construct(protected readonly EtaCalculatorInterface $wrapped)
    {
    }

    public function calculateExpectedArrival(string $scheduledDeparture, array $segments): ?string
    {
        return $this->wrapped->calculateExpectedArrival($scheduledDeparture, $segments);
    }

    public function buildEtaSnapshot(
        array $stops,
        array $segments,
        string $anchorTime,
        int $anchorSequenceOrder = 1,
        array $recordedByTerminal = [],
        int $extraDelayMinutes = 0
    ): array {
        return $this->wrapped->buildEtaSnapshot(
            $stops,
            $segments,
            $anchorTime,
            $anchorSequenceOrder,
            $recordedByTerminal,
            $extraDelayMinutes
        );
    }
}
