<?php
// What OpsCrew's WordPress smoke test (feature 083) reads from inside WordPress: who runs it, the
// site's address and HTTPS, the settings OpsCrew hardens, whether each secret matches the
// container's environment (never a value), and whether the uploads folder is writable.
require __DIR__ . '/wordpress/wp-load.php';

$from_env = [];
foreach (
    [
        'DB_NAME', 'DB_USER', 'DB_PASSWORD', 'DB_HOST',
        'AUTH_KEY', 'SECURE_AUTH_KEY', 'LOGGED_IN_KEY', 'NONCE_KEY',
        'AUTH_SALT', 'SECURE_AUTH_SALT', 'LOGGED_IN_SALT', 'NONCE_SALT',
    ] as $name
) {
    $from_env[$name] = constant($name) !== '' && constant($name) === getenv($name);
}
$uploads = wp_upload_dir();

header('Content-Type: application/json');
echo json_encode([
    'uid' => posix_geteuid(),
    'home' => home_url(),
    'siteurl' => site_url(),
    'https' => is_ssl(),
    'force_ssl_admin' => force_ssl_admin(),
    'file_mods' => wp_is_file_mod_allowed('opscrew_check'),
    'cron_disabled' => DISABLE_WP_CRON,
    'from_env' => $from_env,
    'uploads' => $uploads['basedir'],
    'uploads_writable' => wp_is_writable($uploads['basedir']),
]), "\n";
