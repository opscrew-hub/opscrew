<?php
// Outside the web root: PHP includes it, nginx never serves it.
function opscrew_info(): array
{
    return [
        'uid' => posix_getuid(),
        'remote_addr' => $_SERVER['REMOTE_ADDR'] ?? null,
        'https' => $_SERVER['HTTPS'] ?? null,
        'memory_limit' => ini_get('memory_limit'),
        'max_execution_time' => ini_get('max_execution_time'),
        'display_errors' => ini_get('display_errors'),
        'opcache' => function_exists('opcache_get_status') && (bool) ini_get('opcache.enable'),
        'pdo_mysql' => extension_loaded('pdo_mysql'),
        'redis' => extension_loaded('redis'),
    ];
}
