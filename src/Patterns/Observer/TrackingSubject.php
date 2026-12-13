<?php

declare(strict_types=1);

namespace App\Patterns\Observer;

/**
 * Behavioral Observer Pattern Subject managing and notifying tracking observers.
 */
final class TrackingSubject
{
    /** @var array<string, TrackingObserverInterface> */
    private array $observers = [];

    public function attach(TrackingObserverInterface $observer): void
    {
        $this->observers[$observer->getName()] = $observer;
    }

    public function detach(TrackingObserverInterface $observer): void
    {
        unset($this->observers[$observer->getName()]);
    }

    /**
     * @return list<string>
     */
    public function getAttachedObserverNames(): array
    {
        return array_keys($this->observers);
    }

    public function notify(TrackingEvent $event): void
    {
        foreach ($this->observers as $observer) {
            $observer->update($event);
        }
    }
}
