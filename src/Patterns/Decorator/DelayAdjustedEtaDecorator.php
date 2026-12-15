<?php

declare(strict_types=1);

namespace App\Patterns\Decorator;

use DateInterval;
use DateTimeImmutable;
use DateTimeZone;

/**
 * Structural Decorator Pattern — Concrete Decorator.
 * Dynamically layers active reported delay minutes onto baseline checkpoint ETAs
 * without modifying BaseSegmentEtaCalculator.
 */
final class DelayAdjustedEtaDecorator extends AbstractEtaDecorator
{
    private readonly int $delayMinutes;

    public function __construct(EtaCalculatorInterface $wrapped, int $delayMinutes)
    {
        parent::__construct($wrapped);
        $this->delayMinutes = max(0, $delayMinutes);
    }

    public function getDelayMinutes(): int
    {
        return $this->delayMinutes;
    }

    public function calculateExpectedArrival(string $scheduledDeparture, array $segments): ?string
    {
        $baseArrival = $this->wrapped->calculateExpectedArrival($scheduledDeparture, $segments);
        if ($baseArrival === null || $this->delayMinutes <= 0) {
            return $baseArrival;
        }

        $tz = new DateTimeZone(date_default_timezone_get() ?: 'Asia/Manila');
        $dt = new DateTimeImmutable($baseArrival, $tz);

        return $dt->add(new DateInterval("PT{$this->delayMinutes}M"))->format(DATE_ATOM);
    }

    public function buildEtaSnapshot(
        array $stops,
        array $segments,
        string $anchorTime,
        int $anchorSequenceOrder = 1,
        array $recordedByTerminal = [],
        int $extraDelayMinutes = 0
    ): array {
        $snapshot = $this->wrapped->buildEtaSnapshot(
            $stops,
            $segments,
            $anchorTime,
            $anchorSequenceOrder,
            $recordedByTerminal,
            $extraDelayMinutes
        );

        if ($this->delayMinutes <= 0) {
            return $snapshot;
        }

        $tz = new DateTimeZone(date_default_timezone_get() ?: 'Asia/Manila');
        $interval = new DateInterval("PT{$this->delayMinutes}M");

        foreach ($snapshot as &$entry) {
            if (($entry['status'] ?? '') === 'upcoming' && is_string($entry['estimated_arrival'] ?? null)) {
                $etaDt = new DateTimeImmutable($entry['estimated_arrival'], $tz);
                $entry['estimated_arrival'] = $etaDt->add($interval)->format(DATE_ATOM);
                if (is_int($entry['estimated_minutes_from_anchor'] ?? null)) {
                    $entry['estimated_minutes_from_anchor'] += $this->delayMinutes;
                }
                $entry['delay_applied_minutes'] = $this->delayMinutes;
            }
        }
        unset($entry);

        return $snapshot;
    }
}
