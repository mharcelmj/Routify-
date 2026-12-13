<?php

declare(strict_types=1);

namespace App\Core;

/**
 * Minimal REST router supporting path parameters (e.g. /v1/admin/buses/{id})
 * and route-level / group-level middleware pipelines.
 */
final class Router
{
    /**
     * @var list<array{
     *     method: string,
     *     pattern: string,
     *     regex: string,
     *     paramNames: list<string>,
     *     handler: callable,
     *     middlewares: list<callable>
     * }>
     */
    private array $routes = [];

    private string $groupPrefix = '';

    /** @var list<callable> */
    private array $groupMiddlewares = [];

    /**
     * @param list<callable> $middlewares
     */
    public function group(string $prefix, array $middlewares, callable $callback): void
    {
        $prevPrefix = $this->groupPrefix;
        $prevMiddlewares = $this->groupMiddlewares;

        $this->groupPrefix = rtrim($prevPrefix, '/') . '/' . ltrim($prefix, '/');
        $this->groupPrefix = rtrim($this->groupPrefix, '/');
        $this->groupMiddlewares = array_merge($prevMiddlewares, $middlewares);

        try {
            $callback($this);
        } finally {
            $this->groupPrefix = $prevPrefix;
            $this->groupMiddlewares = $prevMiddlewares;
        }
    }

    /**
     * @param list<callable> $middlewares
     */
    public function add(string $method, string $path, callable $handler, array $middlewares = []): void
    {
        $fullPath = $this->groupPrefix . '/' . ltrim($path, '/');
        $normalized = '/' . trim($fullPath, '/');
        if ($normalized !== '/') {
            $normalized = rtrim($normalized, '/');
        }

        $paramNames = [];
        $regex = preg_replace_callback('/\{([a-zA-Z_][a-zA-Z0-9_]*)\}/', static function (array $matches) use (&$paramNames): string {
            $paramNames[] = $matches[1];
            return '([^/]+)';
        }, $normalized);

        $this->routes[] = [
            'method' => strtoupper($method),
            'pattern' => $normalized,
            'regex' => '#^' . $regex . '$#',
            'paramNames' => $paramNames,
            'handler' => $handler,
            'middlewares' => array_merge($this->groupMiddlewares, $middlewares),
        ];
    }

    /** @param list<callable> $middlewares */
    public function get(string $path, callable $handler, array $middlewares = []): void
    {
        $this->add('GET', $path, $handler, $middlewares);
    }

    /** @param list<callable> $middlewares */
    public function post(string $path, callable $handler, array $middlewares = []): void
    {
        $this->add('POST', $path, $handler, $middlewares);
    }

    /** @param list<callable> $middlewares */
    public function put(string $path, callable $handler, array $middlewares = []): void
    {
        $this->add('PUT', $path, $handler, $middlewares);
    }

    /** @param list<callable> $middlewares */
    public function patch(string $path, callable $handler, array $middlewares = []): void
    {
        $this->add('PATCH', $path, $handler, $middlewares);
    }

    /** @param list<callable> $middlewares */
    public function delete(string $path, callable $handler, array $middlewares = []): void
    {
        $this->add('DELETE', $path, $handler, $middlewares);
    }

    public function dispatch(Request $request): void
    {
        $method = $request->getMethod();
        $path = $request->getPath();
        $allowedMethods = [];

        foreach ($this->routes as $route) {
            if (preg_match($route['regex'], $path, $matches) !== 1) {
                continue;
            }

            if ($route['method'] !== $method) {
                $allowedMethods[] = $route['method'];
                continue;
            }

            array_shift($matches);
            $params = [];
            foreach ($route['paramNames'] as $idx => $name) {
                $params[$name] = urldecode($matches[$idx] ?? '');
            }
            $request->setRouteParams($params);

            $coreHandler = static function (Request $req) use ($route): void {
                ($route['handler'])($req);
            };

            $pipeline = array_reduce(
                array_reverse($route['middlewares']),
                static fn(callable $next, callable $mw): callable => static function (Request $req) use ($mw, $next): void {
                    $mw($req, $next);
                },
                $coreHandler
            );

            $pipeline($request);
            return;
        }

        if ($allowedMethods !== []) {
            $unique = array_values(array_unique($allowedMethods));
            if (!headers_sent()) {
                header('Allow: ' . implode(', ', $unique));
            }
            throw HttpException::methodNotAllowed(
                sprintf('Method %s is not allowed for %s.', $method, $path)
            );
        }

        throw HttpException::notFound(sprintf('Route %s %s not found.', $method, $path));
    }
}
