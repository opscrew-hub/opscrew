#!/bin/sh
# T8303b drain-gate spike: Octane's Swoole server without `octane:start`. Octane's
# bin/swoole-server reads every setting from the state file, which `octane:start` writes before it
# starts the server, so swoole-state.php writes it first; then the server replaces this shell.
set -eu
export APP_BASE_PATH=/app LARAVEL_OCTANE=1
php /opscrew/swoole-state.php "$OCTANE_STATE_FILE"
exec php /app/vendor/laravel/octane/bin/swoole-server "$OCTANE_STATE_FILE"
