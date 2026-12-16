<?php

// T8307's smoke test: the routes it adds to examples/laravel-app. /smoke/info reports how the
// worker runs; /smoke/slow sleeps for ?s= seconds in full, counting each time a signal cut its
// sleep short, and records when it began in /tmp/opscrew-smoke-slow-start, so the test sends the
// stop only once the request runs.

use Illuminate\Support\Facades\Route;

Route::get('/smoke/info', fn () => response()->json([
    'uid' => posix_getuid(),
    'octane' => (bool) ($_SERVER['LARAVEL_OCTANE'] ?? getenv('LARAVEL_OCTANE')),
    'memory_limit' => ini_get('memory_limit'),
    'opcache' => (bool) ((function_exists('opcache_get_status') ? opcache_get_status(false) : [])['opcache_enabled'] ?? false),
    'validate_timestamps' => ini_get('opcache.validate_timestamps'),
    'extensions' => array_values(array_filter(
        ['swoole', 'openswoole', 'pcntl', 'posix'],
        fn (string $name) => extension_loaded($name),
    )),
]));

Route::get('/smoke/slow', function () {
    $seconds = max(1, min(60, (int) request()->query('s', '8')));
    $start = microtime(true);
    file_put_contents('/tmp/opscrew-smoke-slow-start', sprintf('%.6F', $start));
    $interrupted = 0;
    while (($left = $seconds - (microtime(true) - $start)) > 0) {
        $whole = (int) floor($left);
        if (time_nanosleep($whole, (int) (($left - $whole) * 1e9)) !== true) {
            $interrupted++;
        }
    }

    return response()->json([
        'elapsed' => round(microtime(true) - $start, 2),
        'interrupted' => $interrupted,
    ]);
});
