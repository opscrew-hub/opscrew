<?php
// WordPress installed with Composer into public/wordpress, its content in public/ (WordPlate's
// layout, vinkla/wordplate, MIT), every setting read from the container's environment.
foreach (
    [
        'DB_NAME', 'DB_USER', 'DB_PASSWORD', 'DB_HOST',
        'AUTH_KEY', 'SECURE_AUTH_KEY', 'LOGGED_IN_KEY', 'NONCE_KEY',
        'AUTH_SALT', 'SECURE_AUTH_SALT', 'LOGGED_IN_SALT', 'NONCE_SALT',
    ] as $name
) {
    define($name, (string) getenv($name));
}
define('DB_CHARSET', 'utf8mb4');
define('DB_COLLATE', '');

define('WP_HOME', (string) getenv('WP_HOME'));
define('WP_SITEURL', (string) getenv('WP_SITEURL'));
define('WP_CONTENT_DIR', __DIR__);
define('WP_CONTENT_URL', WP_HOME);
define('WP_DEFAULT_THEME', 'opscrew');

define('DISALLOW_FILE_MODS', true);
define('DISABLE_WP_CRON', getenv('DISABLE_WP_CRON') === 'true');

$table_prefix = 'wp_';

if (!defined('ABSPATH')) {
    define('ABSPATH', __DIR__ . '/wordpress/');
}

require_once ABSPATH . 'wp-settings.php';
