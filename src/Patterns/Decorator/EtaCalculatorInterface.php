<?php

declare(strict_types=1);

namespace App\Patterns\Decorator;

/**
 * Structural Decorator Pattern — Component interface for checkpoint ETA calculators.
 */
interface EtaCalculatorInterface
{
    /**
     * Computes expected final arrival from scheduled_departure ONLY if every route segment
     * has a positive configured estimated_duration_minutes. Returns null otherwise.
     *
     * @param list<array<string, mixed>> $segments Ordered route_segments rows.
     */
    public function calculateExpectedArrival(string $scheduledDeparture, array $segments): ?string;

    /**
     * Builds the ordered checkpoint ETA snapshot stored in public_tracking_feed.eta_snapshot.
     *
     * @param list<array<string, mixed>> $stops Ordered route_terminals rows (sequence_order ASC).
     * @param list<array<string, mixed>> $segments Ordered route_segments rows (segment_order ASC).
     * @param string $anchorTime Reference timestamp (scheduled_departure or latest checkpoint event_time).
     * @param int $anchorSequenceOrder Sequence order of the anchor stop (1 for origin).
     * @param array<string, array{arrival?: ?string, departure?: ?string}> $recordedByTerminal Map of terminal_id => recorded times.
     * @param int $extraDelayMinutes Optional delay offset for direct callers; decorators may apply additional shifts.
     * @return list<array<string, mixed>>
     */
    public function buildEtaSnapshot(
        array $stops,
        array $segments,
        string $anchorTime,
        int $anchorSequenceOrder = 1,
        array $recordedByTerminal = [],
        int $extraDelayMinutes = 0
    ): array;
}
