<?php
// What the php-fpm smoke test checks from inside PHP: who runs it, what nginx told it, and its settings.
require __DIR__ . '/../src/info.php';

header('Content-Type: application/json');
echo json_encode(opscrew_info()), "\n";
