<?php

// T8303b drain-gate spike: Octane's own config/octane.php (from the pinned laravel/octane), with
// the Swoole options the plan's `adapt` patch adds. `max_wait_time` is set only when
// OCTANE_SWOOLE_MAX_WAIT_TIME is, so the harness can also measure Swoole's own default, and
// OCTANE_SWOOLE_RELOAD_ASYNC=false turns `reload_async` off. Swoole logs to stderr: its default log
// file, storage/logs/swoole_http.log, is on the read-only image.

$config = require dirname(__DIR__).'/vendor/laravel/octane/config/octane.php';

// Octane's request time limit (30 s in its config), which the harness raises for its 40 s request
// and turns off (0) for one Swoole case: under Swoole it is a watchdog timer in the master.
$config['max_execution_time'] = (int) env('OCTANE_MAX_EXECUTION_TIME', $config['max_execution_time']);

$maxWait = env('OCTANE_SWOOLE_MAX_WAIT_TIME');

$config['swoole']['options'] = array_merge(
    ['log_file' => '/dev/stderr', 'reload_async' => (bool) env('OCTANE_SWOOLE_RELOAD_ASYNC', true)],
    $maxWait === null ? [] : ['max_wait_time' => (int) $maxWait],
);

return $config;
