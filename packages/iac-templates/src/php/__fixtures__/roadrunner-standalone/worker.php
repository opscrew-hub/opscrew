<?php

// OpsCrew's standalone RoadRunner fixture (feature 083): a PSR-7 worker with no framework.
// /info reports the PHP settings the worker runs with; /slow?s= sleeps that many seconds, for the
// drain on SIGTERM.

declare(strict_types=1);

use Laminas\Diactoros\Response\JsonResponse;
use Laminas\Diactoros\ServerRequestFactory;
use Laminas\Diactoros\StreamFactory;
use Laminas\Diactoros\UploadedFileFactory;
use Spiral\RoadRunner\Http\PSR7Worker;
use Spiral\RoadRunner\Worker;

require __DIR__.'/vendor/autoload.php';

$worker = new PSR7Worker(
    Worker::create(),
    new ServerRequestFactory(),
    new StreamFactory(),
    new UploadedFileFactory(),
);

while (true) {
    try {
        $request = $worker->waitRequest();
        if ($request === null) {
            break;
        }
    } catch (Throwable $e) {
        $worker->respond(new JsonResponse(['error' => 'bad request'], 400));
        continue;
    }
    $path = $request->getUri()->getPath();
    if ($path === '/slow') {
        $seconds = max(1, min(120, (int) ($request->getQueryParams()['s'] ?? '5')));
        $start = microtime(true);
        while (($left = $seconds - (microtime(true) - $start)) > 0) {
            $whole = (int) floor($left);
            time_nanosleep($whole, (int) (($left - $whole) * 1e9));
        }
        $worker->respond(new JsonResponse(['elapsed' => round(microtime(true) - $start, 2)]));
        continue;
    }
    $worker->respond(new JsonResponse([
        'uid' => posix_getuid(),
        'memory_limit' => ini_get('memory_limit'),
        'opcache_cli' => ini_get('opcache.enable_cli') === '1' && opcache_get_status(false) !== false,
        'opcache_mb' => ini_get('opcache.memory_consumption'),
        'pcntl' => extension_loaded('pcntl'),
        'path' => $path,
    ]));
}
