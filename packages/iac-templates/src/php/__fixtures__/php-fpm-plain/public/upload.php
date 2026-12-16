<?php
// A form upload: what PHP received of the file named "upload".
header('Content-Type: application/json');
$file = $_FILES['upload'] ?? null;
echo json_encode(['size' => $file['size'] ?? null, 'error' => $file['error'] ?? null]), "\n";
