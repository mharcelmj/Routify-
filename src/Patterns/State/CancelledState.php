<?php

declare(strict_types=1);

namespace App\Patterns\State;

/**
 * Terminal state: trip was cancelled with a mandatory cancellation reason.
 */
final class CancelledState extends AbstractTripState
{
    public function getName(): string
    {
        return 'cancelled';
    }

    public function isTerminal(): bool
    {
        return true;
    }
}
