<?php

declare(strict_types=1);

namespace App\Patterns\State;

/**
 * Terminal state: trip arrived at its final destination checkpoint (#11).
 */
final class CompletedState extends AbstractTripState
{
    public function getName(): string
    {
        return 'completed';
    }

    public function isTerminal(): bool
    {
        return true;
    }
}
