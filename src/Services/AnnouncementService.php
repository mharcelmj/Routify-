<?php

declare(strict_types=1);

namespace App\Services;

use App\Auth\AuthContext;
use App\Config\Database;
use App\Core\HttpException;
use App\Repositories\ActivityLogRepository;
use App\Repositories\AnnouncementRepository;
use App\Repositories\RouteRepository;
use App\Repositories\TripRepository;
use DateTimeImmutable;
use DateTimeZone;

/**
 * Business logic for Admin Announcements (draft / published / archived) & Commuter Service Advisories.
 */
final class AnnouncementService
{
    public const VALID_CATEGORIES = [
        'general_announcement',
        'delayed_trip',
        'cancelled_trip',
        'schedule_change',
        'route_change',
        'service_advisory',
    ];

    public const VALID_STATUSES = ['draft', 'published', 'archived'];

    public function __construct(
        private readonly AnnouncementRepository $announcements,
        private readonly RouteRepository $routes,
        private readonly TripRepository $trips,
        private readonly ActivityLogRepository $activityLogs
    ) {
    }

    /**
     * @param array{status?: ?string, category?: ?string, route_id?: ?string, trip_id?: ?string, search?: ?string} $filters
     * @return array{items: list<array<string, mixed>>, total: int}
     */
    public function listAdmin(array $filters, int $limit, int $offset): array
    {
        return $this->announcements->listAdmin($filters, $limit, $offset);
    }

    /**
     * @param array{category?: ?string, route_code?: ?string, trip_id?: ?string} $filters
     * @return array{items: list<array<string, mixed>>, total: int}
     */
    public function listPublic(array $filters, int $limit, int $offset): array
    {
        return $this->announcements->listPublishedPublic($filters, $limit, $offset);
    }

    /**
     * @return array<string, mixed>
     */
    public function getById(string $id): array
    {
        $item = $this->announcements->findById($id);
        if ($item === null) {
            throw HttpException::notFound('Announcement not found.');
        }

        return $item;
    }

    /**
     * @param array{
     *     title: string,
     *     content: string,
     *     category: string,
     *     status: string,
     *     route_id: ?string,
     *     trip_id: ?string,
     *     expires_at: ?string
     * } $payload
     * @return array<string, mixed>
     */
    public function create(AuthContext $actor, array $payload, ?string $ipAddress): array
    {
        $this->assertValidReferences($payload['route_id'], $payload['trip_id']);
        $this->assertValidExpiry($payload['expires_at']);

        return Database::transaction(function () use ($actor, $payload, $ipAddress): array {
            $created = $this->announcements->create([
                'title' => $payload['title'],
                'content' => $payload['content'],
                'category' => $payload['category'],
                'status' => $payload['status'],
                'route_id' => $payload['route_id'],
                'trip_id' => $payload['trip_id'],
                'expires_at' => $payload['expires_at'],
                'created_by' => $actor->id,
            ]);

            $this->activityLogs->record(
                $actor->id,
                'announcement.created',
                'announcement',
                $created['id'],
                sprintf('Created %s announcement "%s" (%s).', $created['status'], $created['title'], $created['category']),
                null,
                [
                    'title' => $created['title'],
                    'category' => $created['category'],
                    'status' => $created['status'],
                ],
                $ipAddress
            );

            return $created;
        });
    }

    /**
     * @param array{
     *     title: string,
     *     content: string,
     *     category: string,
     *     status: string,
     *     route_id: ?string,
     *     trip_id: ?string,
     *     expires_at: ?string
     * } $payload
     * @return array<string, mixed>
     */
    public function update(AuthContext $actor, string $id, array $payload, ?string $ipAddress): array
    {
        $existing = $this->getById($id);
        $this->assertValidReferences($payload['route_id'], $payload['trip_id']);
        $this->assertValidExpiry($payload['expires_at']);

        return Database::transaction(function () use ($actor, $id, $existing, $payload, $ipAddress): array {
            $updated = $this->announcements->update($id, [
                'title' => $payload['title'],
                'content' => $payload['content'],
                'category' => $payload['category'],
                'status' => $payload['status'],
                'route_id' => $payload['route_id'],
                'trip_id' => $payload['trip_id'],
                'expires_at' => $payload['expires_at'],
                'updated_by' => $actor->id,
            ]);

            if ($updated === null) {
                throw HttpException::notFound('Announcement not found.');
            }

            $this->activityLogs->record(
                $actor->id,
                'announcement.updated',
                'announcement',
                $id,
                sprintf('Updated announcement "%s".', $updated['title']),
                [
                    'title' => $existing['title'],
                    'category' => $existing['category'],
                    'status' => $existing['status'],
                ],
                [
                    'title' => $updated['title'],
                    'category' => $updated['category'],
                    'status' => $updated['status'],
                ],
                $ipAddress
            );

            return $updated;
        });
    }

    /**
     * @return array<string, mixed>
     */
    public function updateStatus(AuthContext $actor, string $id, string $status, ?string $ipAddress): array
    {
        $existing = $this->getById($id);

        return Database::transaction(function () use ($actor, $id, $existing, $status, $ipAddress): array {
            $updated = $this->announcements->updateStatus($id, $status, $actor->id);
            if ($updated === null) {
                throw HttpException::notFound('Announcement not found.');
            }

            $action = match ($status) {
                'published' => 'announcement.published',
                'archived' => 'announcement.archived',
                default => 'announcement.status_updated',
            };

            $this->activityLogs->record(
                $actor->id,
                $action,
                'announcement',
                $id,
                sprintf('Changed announcement "%s" status from %s to %s.', $updated['title'], $existing['status'], $status),
                ['status' => $existing['status']],
                ['status' => $status],
                $ipAddress
            );

            return $updated;
        });
    }

    public function delete(AuthContext $actor, string $id, ?string $ipAddress): void
    {
        $existing = $this->getById($id);

        if ($existing['status'] === 'published') {
            throw HttpException::conflict(
                'Cannot permanently delete a published announcement. Archive it first.'
            );
        }

        Database::transaction(function () use ($actor, $id, $existing, $ipAddress): void {
            $this->announcements->delete($id);

            $this->activityLogs->record(
                $actor->id,
                'announcement.deleted',
                'announcement',
                $id,
                sprintf('Deleted %s announcement "%s".', $existing['status'], $existing['title']),
                ['title' => $existing['title'], 'status' => $existing['status']],
                null,
                $ipAddress
            );
        });
    }

    private function assertValidReferences(?string $routeId, ?string $tripId): void
    {
        if ($routeId !== null && $this->routes->findById($routeId, false) === null) {
            throw HttpException::notFound('Referenced route not found.');
        }

        if ($tripId !== null && $this->trips->findById($tripId) === null) {
            throw HttpException::notFound('Referenced trip not found.');
        }
    }

    private function assertValidExpiry(?string $expiresAt): void
    {
        if ($expiresAt === null) {
            return;
        }

        $tz = new DateTimeZone(date_default_timezone_get() ?: 'Asia/Manila');
        $expDt = new DateTimeImmutable($expiresAt, $tz);
        $now = new DateTimeImmutable('now', $tz);

        if ($expDt <= $now) {
            throw HttpException::unprocessable('Announcement expires_at must be in the future.', [
                'fields' => ['expires_at' => ['Expiration timestamp must be later than the current time.']],
            ]);
        }
    }
}
