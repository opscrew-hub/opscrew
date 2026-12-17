<?php

// T8303b drain-gate spike: writes the state file `octane:start --server=swoole` would write
// (laravel/octane 2.28.0, StartSwooleCommand::writeServerStateFile and defaultServerOptions), for
// 0.0.0.0:8080, OpsCrew's sized workers, no task workers and 500 requests per worker. With no task
// workers it turns Octane's tick off: the tick runs as a task every second, and without a task
// worker Swoole warns on each one.

require '/app/vendor/autoload.php';

$app = require '/app/bootstrap/app.php';
$app->make(Illuminate\Contracts\Console\Kernel::class)->bootstrap();

$workers = (int) getenv('OPSCREW_PHP_WORKERS');
$maxRequests = 500;

(new Laravel\Octane\Swoole\ServerStateFile($argv[1]))->writeState([
    'appName' => config('app.name', 'Laravel'),
    'host' => '0.0.0.0',
    'port' => 8080,
    'workers' => $workers,
    'taskWorkers' => 0,
    'maxRequests' => $maxRequests,
    'publicPath' => public_path(),
    'storagePath' => storage_path(),
    'defaultServerOptions' => [
        'enable_coroutine' => false,
        'daemonize' => false,
        'log_file' => storage_path('logs/swoole_http.log'),
        'log_level' => SWOOLE_LOG_ERROR,
        'max_request' => $maxRequests,
        'package_max_length' => 10 * 1024 * 1024,
        'reactor_num' => $workers,
        'send_yield' => true,
        'socket_buffer_size' => 10 * 1024 * 1024,
        'task_max_request' => $maxRequests,
        'task_worker_num' => 0,
        'worker_num' => $workers,
    ],
    'octaneConfig' => [...config('octane'), 'tick' => false],
    'taskSecret' => Laravel\Octane\Swoole\TaskPayload::generateSecret(),
]);
