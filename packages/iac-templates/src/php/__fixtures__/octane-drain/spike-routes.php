<?php

// T8303b drain-gate spike: the routes the harness adds to examples/laravel-app. /spike/slow is
// the request held across `docker stop`: it sleeps for ?s= seconds in full, counting each time a
// signal cut its sleep short, so its body shows both how long it ran and whether the worker was
// signalled mid-request. /spike/fast is the probe for new connections.

use Illuminate\Support\Facades\Route;

Route::get('/spike/slow', function () {
    $seconds = max(1, min(60, (int) request()->query('s', '8')));
    $start = microtime(true);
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
        'elapsed' => round(microtime(true) - $start, 2),
        'interrupted' => $interrupted,
    ]);
});

Route::get('/spike/fast', fn () => response()->json(['ok' => true, 'pid' => getmypid()]));
