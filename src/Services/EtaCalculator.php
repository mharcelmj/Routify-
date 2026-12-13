<?php

declare(strict_types=1);

namespace App\Services;

use DateInterval;
use DateTimeImmutable;
use DateTimeZone;

/**
 * Computes checkpoint ETAs strictly from admin-configured route_segments.estimated_duration_minutes.
 * Never invents travel durations when any segment along the path has a NULL duration.
 */
final class EtaCalculator
{
    /**
     * Computes expected final arrival from scheduled_departure ONLY if every route segment
     * has a positive configured estimated_duration_minutes. Returns null otherwise.
     *
     * @param list<array<string, mixed>> $segments Ordered route_segments rows.
     */
    public function calculateExpectedArrival(string $scheduledDeparture, array $segments): ?string
    {
        if ($segments === []) {
            return null;
        }

        $totalMinutes = 0;
        foreach ($segments as $segment) {
            $duration = $segment['estimated_duration_minutes'] ?? null;
            if (!is_int($duration) || $duration <= 0) {
                return null;
            }
            $totalMinutes += $duration;
        }

        $tz = new DateTimeZone(date_default_timezone_get() ?: 'Asia/Manila');
        $start = new DateTimeImmutable($scheduledDeparture, $tz);

        return $start->add(new DateInterval("PT{$totalMinutes}M"))->format(DATE_ATOM);
    }

    /**
     * Builds the ordered checkpoint ETA snapshot stored in public_tracking_feed.eta_snapshot.
     *
     * @param list<array<string, mixed>> $stops Ordered route_terminals rows (sequence_order ASC).
     * @param list<array<string, mixed>> $segments Ordered route_segments rows (segment_order ASC).
     * @param string $anchorTime Reference timestamp (scheduled_departure before start, or latest checkpoint event_time).
     * @param int $anchorSequenceOrder Sequence order of the anchor stop (1 for origin).
     * @param array<string, array{arrival?: ?string, departure?: ?string}> $recordedByTerminal Map of terminal_id => recorded times.
     * @param int $extraDelayMinutes Optional active delay report minutes to add to upcoming ETAs.
     * @return list<array<string, mixed>>
     */
    public function buildEtaSnapshot(
        array $stops,
        array $segments,
        string $anchorTime,
        int $anchorSequenceOrder = 1,
        array $recordedByTerminal = [],
        int $extraDelayMinutes = 0
    ): array {
        if ($stops === []) {
            return [];
        }

        $tz = new DateTimeZone(date_default_timezone_get() ?: 'Asia/Manila');
        $anchorDt = new DateTimeImmutable($anchorTime, $tz);

        // Index segment duration by segment_order (segment_order N connects stop N -> stop N+1)
        $durationByOrder = [];
        foreach ($segments as $seg) {
            $order = (int) ($seg['segment_order'] ?? 0);
            $dur = $seg['estimated_duration_minutes'] ?? null;
            $durationByOrder[$order] = (is_int($dur) && $dur > 0) ? $dur : null;
        }

        $snapshot = [];
        $cumulativeMinutes = max(0, $extraDelayMinutes);
        $chainBroken = false;

        foreach ($stops as $stop) {
            $seq = (int) $stop['sequence_order'];
            $terminalId = (string) $stop['terminal_id'];
            $rec = $recordedByTerminal[$terminalId] ?? [];
            $actualArrival = $rec['arrival'] ?? null;
            $actualDeparture = $rec['departure'] ?? null;

            $status = 'upcoming';
            $estimatedArrival = null;
            $minutesFromAnchor = null;

            if ($actualDeparture !== null) {
                $status = 'departed';
            } elseif ($actualArrival !== null) {
                $status = 'arrived';
            } elseif ($seq < $anchorSequenceOrder) {
                // Earlier stop was missed/unlogged while bus already reached a downstream stop
                $status = 'skipped';
            } elseif ($seq === $anchorSequenceOrder) {
                $status = $recordedByTerminal === [] ? 'scheduled' : 'at_terminal';
                if ($recordedByTerminal === []) {
                    $estimatedArrival = $anchorDt->format(DATE_ATOM);
                    $minutesFromAnchor = 0;
                }
            } else {
                // Upcoming stop downstream of anchor: sum segment durations strictly without guessing
                $prevSegmentDuration = $durationByOrder[$seq - 1] ?? null;
                if ($prevSegmentDuration === null) {
                    $chainBroken = true;
                }

                if (!$chainBroken) {
                    $cumulativeMinutes += $prevSegmentDuration;
                    $estimatedArrival = $anchorDt
                        ->add(new DateInterval("PT{$cumulativeMinutes}M"))
                        ->format(DATE_ATOM);
                    $minutesFromAnchor = $cumulativeMinutes;
                }
            }

            $snapshot[] = [
                'sequence_order' => $seq,
                'terminal_id' => $terminalId,
                'terminal_code' => (string) $stop['terminal_code'],
                'terminal_name' => (string) $stop['terminal_name'],
                'status' => $status,
                'actual_arrival' => $actualArrival,
                'actual_departure' => $actualDeparture,
                'estimated_arrival' => $estimatedArrival,
                'estimated_minutes_from_anchor' => $minutesFromAnchor,
            ];
        }

        return $snapshot;
    }
}
