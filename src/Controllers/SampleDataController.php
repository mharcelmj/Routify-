<?php

declare(strict_types=1);

namespace App\Controllers;

use App\Auth\AuthContext;
use App\Core\HttpException;
use App\Core\Request;
use App\Core\Response;
use App\Core\Validator;
use App\Services\SampleDataService;

/**
 * Admin-only endpoints that create or remove a realistic sample operating day.
 */
final class SampleDataController
{
    public function __construct(private readonly SampleDataService $service)
    {
    }

    public function generate(Request $request): void
    {
        $actor = AuthContext::requireCurrent();
        $body = $request->getBody();

        $v = new Validator();
        $routeId = $v->requiredUuid($body, 'route_id');
        $v->throwIfFailed();
        $date = $this->requireDate($body['operating_date'] ?? null);

        $result = $this->service->generateForRoute($actor, $date, $routeId, $request->getIpAddress());
        Response::created($result, sprintf('Generated %d sample trip(s) for %s.', $result['created_trips'], $result['route_code']));
    }

    public function remove(Request $request): void
    {
        $actor = AuthContext::requireCurrent();
        $date = $this->requireDate($request->query('operating_date'));

        $result = $this->service->removeForDate($actor, $date, $request->getIpAddress());
        Response::ok($result, sprintf('Removed %d sample trip(s).', $result['removed_trips']));
    }

    private function requireDate(mixed $value): string
    {
        $trimmed = is_string($value) ? trim($value) : '';
        $dt = \DateTimeImmutable::createFromFormat('!Y-m-d', $trimmed);
        if ($dt === false || $dt->format('Y-m-d') !== $trimmed) {
            throw HttpException::unprocessable('A valid operating_date (YYYY-MM-DD) is required.', [
                'fields' => ['operating_date' => ['Use the format YYYY-MM-DD.']],
            ]);
        }

        return $trimmed;
    }
}
