<?php

declare(strict_types=1);

namespace App\Services;

use App\Patterns\Decorator\BaseSegmentEtaCalculator;
use App\Patterns\Decorator\DelayAdjustedEtaDecorator;
use App\Patterns\Decorator\EtaCalculatorInterface;

/**
 * Application ETA calculator service backed by the Structural Decorator Pattern
 * (BaseSegmentEtaCalculator wrapped dynamically by DelayAdjustedEtaDecorator).
 */
final class EtaCalculator implements EtaCalculatorInterface
{
    private readonly EtaCalculatorInterface $baseCalculator;

    public function __construct(?EtaCalculatorInterface $baseCalculator = null)
    {
        $this->baseCalculator = $baseCalculator ?? new BaseSegmentEtaCalculator();
    }

    public function calculateExpectedArrival(string $scheduledDeparture, array $segments): ?string
    {
        return $this->baseCalculator->calculateExpectedArrival($scheduledDeparture, $segments);
    }

    public function buildEtaSnapshot(
        array $stops,
        array $segments,
        string $anchorTime,
        int $anchorSequenceOrder = 1,
        array $recordedByTerminal = [],
        int $extraDelayMinutes = 0
    ): array {
        $calculator = $extraDelayMinutes > 0
            ? new DelayAdjustedEtaDecorator($this->baseCalculator, $extraDelayMinutes)
            : $this->baseCalculator;

        return $calculator->buildEtaSnapshot(
            $stops,
            $segments,
            $anchorTime,
            $anchorSequenceOrder,
            $recordedByTerminal,
            0
        );
    }
}
