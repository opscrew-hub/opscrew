<?php

// T8303b drain-gate spike: the routes the harness adds to examples/laravel-app. /spike/slow is
// the request held across `docker stop`: it sleeps for ?s= seconds in full, counting each time a
// signal cut its sleep short, so its body shows both how long it ran and whether the worker was
// signalled mid-request. It records when it started, by the container's clock (the Docker daemon's
// too), in /tmp/opscrew-spike-slow-start, which the harness reads before it sends the stop, so a
// request cut later is known to have begun before the signal. /spike/fast is the probe for new
// connections. The RoadRunner smoke test (T8308) uses them too, with a request past RoadRunner's
// 60 s pool default, and /spike/info for the PHP settings a worker runs with.

use Illuminate\Support\Facades\Route;

Route::get('/spike/slow', function () {
    $seconds = max(1, min(120, (int) request()->query('s', '8')));
    $start = microtime(true);
    file_put_contents('/tmp/opscrew-spike-slow-start', sprintf('%.6F', $start));
    $interrupted = 0;
    while (($left = $seconds - (microtime(true) - $start)) > 0) {
        $whole = (int) floor($left);
        if (time_nanosleep($whole, (int) (($left - $whole) * 1e9)) !== true) {
            $interrupted++;
        }
    }

    return response()->json([
        'ok' => true,
        'pid' => getmypid(),
        'started' => $start,
        'elapsed' => round(microtime(true) - $start, 2),
        'interrupted' => $interrupted,
    ]);
});

Route::get('/spike/fast', fn () => response()->json(['ok' => true, 'pid' => getmypid()]));

Route::get('/spike/info', fn () => response()->json([
    'uid' => posix_getuid(),
    'memory_limit' => ini_get('memory_limit'),
    'opcache_cli' => ini_get('opcache.enable_cli') === '1' && opcache_get_status(false) !== false,
    'opcache_mb' => ini_get('opcache.memory_consumption'),
    'pcntl' => extension_loaded('pcntl'),
]));
