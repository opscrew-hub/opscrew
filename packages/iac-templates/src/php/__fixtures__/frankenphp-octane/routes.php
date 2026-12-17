<?php

// The frankenphp-octane smoke test's routes (T8305), added to examples/laravel-app. /opscrew/info
// reports what the worker runs with. /opscrew/sleep sleeps for ?s= seconds in full, counting each
// time a signal cut its sleep short, and records when it started, by the container's clock, in
// /tmp/opscrew-sleep-start: the test reads it to know a request is in flight before it stops the
// container, and the start times of requests sent at once tell how many workers serve them.

use Illuminate\Support\Facades\Route;

Route::get('/opscrew/info', fn () => response()->json([
    'uid' => posix_getuid(),
    'sapi' => PHP_SAPI,
    // Octane's worker, which only its worker script loads, serves the request.
    'worker' => class_exists(\Laravel\Octane\Worker::class, false),
    'octane' => getenv('LARAVEL_OCTANE'),
    'memory_limit' => ini_get('memory_limit'),
    'max_execution_time' => ini_get('max_execution_time'),
    'opcache' => function_exists('opcache_get_status') && (opcache_get_status(false)['opcache_enabled'] ?? false),
    'pcntl' => extension_loaded('pcntl'),
    'posix' => extension_loaded('posix'),
    'redis' => extension_loaded('redis'),
]));

Route::get('/opscrew/sleep', function () {
    $seconds = max(1, min(60, (int) request()->query('s', '1')));
    $start = microtime(true);
    file_put_contents('/tmp/opscrew-sleep-start', sprintf('%.6F', $start));
    $interrupted = 0;
    while (($left = $seconds - (microtime(true) - $start)) > 0) {
        $whole = (int) floor($left);
        if (time_nanosleep($whole, (int) (($left - $whole) * 1e9)) !== true) {
            $interrupted++;
        }
    }

    return response()->json([
        'started' => $start,
        'elapsed' => round(microtime(true) - $start, 2),
        'interrupted' => $interrupted,
    ]);
});
