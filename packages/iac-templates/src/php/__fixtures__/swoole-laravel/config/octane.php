<?php

// T8307's smoke test: Octane's own config/octane.php (from the pinned laravel/octane, which reads
// the state file's path from OCTANE_STATE_FILE), with its request time limit turned off (0).
// OpsCrew's state file sets the request timeout over it: with the limit off, Swoole cut the
// requests in flight on SIGTERM (T8303b spike).

$config = require dirname(__DIR__).'/vendor/laravel/octane/config/octane.php';

$config['max_execution_time'] = 0;

return $config;
