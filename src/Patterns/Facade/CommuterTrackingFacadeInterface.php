<?php

declare(strict_types=1);

namespace App\Patterns\Facade;

/**
 * Structural Facade Pattern — Simplified read-only public interface shielding commuter
 * endpoints from the underlying feed, route, announcement, and environment subsystems.
 */
interface CommuterTrackingFacadeInterface
{
    /**
     * @return array<string, mixed>
     */
    public function getPublicConfig(): array;

    /**
     * @return list<array<string, mixed>>
     */
    public function getPublicRoutes(): array;

    /**
     * @param array{
     *     operating_date?: ?string,
     *     route_code?: ?string,
     *     bus_type?: ?string,
     *     status?: ?string,
     *     search?: ?string
     * } $filters
     * @return array{items: list<array<string, mixed>>, total: int, operating_date: ?string}
     */
    public function listLiveTrips(array $filters, int $limit, int $offset): array;

    /**
     * @return array<string, mixed>
     */
    public function getTripDetails(string $identifier): array;
}
