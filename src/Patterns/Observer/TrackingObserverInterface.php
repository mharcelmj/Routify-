<?php

declare(strict_types=1);

namespace App\Patterns\Observer;

/**
 * Behavioral Observer Pattern interface for subscribers reacting to trip tracking events.
 */
interface TrackingObserverInterface
{
    public function getName(): string;

    public function update(TrackingEvent $event): void;
}
