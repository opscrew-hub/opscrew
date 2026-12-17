<?php

// T8307's smoke test: the coroutine hooks of Swoole or OpenSwoole in the image, run with PHP's CLI
// as the app's user. Under HOOK_ALL, two coroutines each make an outgoing TLS request with curl,
// then two more with PHP's own streams, to a TLS server on loopback (its certificate made here and
// trusted by these requests alone) that answers each connection after a second. A pair that
// finishes in about a second, not two, ran side by side: curl through the native curl hook
// (curl_init gives PHP's own CurlHandle), streams through the TLS hook. It prints JSON.

$openswoole = extension_loaded('openswoole');
$dir = '/tmp/opscrew-hook-check';
@mkdir($dir, 0700);
$ca = "$dir/server.crt";

// A self-signed certificate for 127.0.0.1.
$cnf = "$dir/openssl.cnf";
file_put_contents($cnf, "[req]\ndistinguished_name=dn\nprompt=no\n[dn]\nCN=127.0.0.1\n[v3]\nsubjectAltName=IP:127.0.0.1\nbasicConstraints=critical,CA:true\n");
$args = [
    'config' => $cnf,
    'digest_alg' => 'sha256',
    'x509_extensions' => 'v3',
    'private_key_type' => OPENSSL_KEYTYPE_EC,
    'curve_name' => 'prime256v1',
];
$key = openssl_pkey_new($args);
$csr = openssl_csr_new(['commonName' => '127.0.0.1'], $key, $args);
openssl_x509_export_to_file(openssl_csr_sign($csr, null, $key, 1, $args), $ca);
openssl_pkey_export_to_file($key, "$dir/server.pk", null, $args);

// The server: one process per connection, each answering after a second.
$context = stream_context_create(['ssl' => ['local_cert' => $ca, 'local_pk' => "$dir/server.pk"]]);
$server = stream_socket_server('tls://127.0.0.1:0', $errno, $errstr, STREAM_SERVER_BIND | STREAM_SERVER_LISTEN, $context);
if ($server === false) {
    fwrite(STDERR, "The TLS server did not start: $errstr\n");
    exit(1);
}
$port = (int) substr(strrchr(stream_socket_get_name($server, false), ':'), 1);
$children = [];
for ($i = 0; $i < 4; $i++) {
    $pid = pcntl_fork();
    if ($pid === 0) {
        $connection = @stream_socket_accept($server, 30);
        if ($connection !== false) {
            while (($line = fgets($connection)) !== false && trim($line) !== '') {
            }
            sleep(1);
            fwrite($connection, "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok");
            fclose($connection);
        }
        exit(0);
    }
    $children[] = $pid;
}
fclose($server);

if ($openswoole) {
    OpenSwoole\Runtime::enableCoroutine(true, OpenSwoole\Runtime::HOOK_ALL);
    $flags = OpenSwoole\Runtime::getHookFlags();
    $run = [OpenSwoole\Coroutine::class, 'run'];
    $go = [OpenSwoole\Coroutine::class, 'create'];
} else {
    Swoole\Runtime::enableCoroutine(SWOOLE_HOOK_ALL);
    $flags = Swoole\Runtime::getHookFlags();
    $run = 'Swoole\Coroutine\run';
    $go = [Swoole\Coroutine::class, 'create'];
}

// Two coroutines making `$request` at once: how long the pair took, and what each got.
$pair = function (callable $request) use ($run, $go): array {
    $results = [];
    $start = microtime(true);
    $run(function () use ($go, $request, &$results) {
        for ($i = 0; $i < 2; $i++) {
            $go(function () use ($request, &$results, $i) {
                $results[$i] = $request();
            });
        }
    });
    ksort($results);

    return ['seconds' => round(microtime(true) - $start, 2), 'results' => $results];
};

$curl = $pair(function () use ($port, $ca) {
    $handle = curl_init("https://127.0.0.1:$port/");
    curl_setopt_array($handle, [CURLOPT_RETURNTRANSFER => true, CURLOPT_CAINFO => $ca, CURLOPT_TIMEOUT => 10]);
    $body = curl_exec($handle);

    return [
        'body' => $body,
        'status' => curl_getinfo($handle, CURLINFO_RESPONSE_CODE),
        'error' => curl_error($handle),
        'handle' => get_class($handle),
    ];
});

$stream = $pair(function () use ($port, $ca) {
    $context = stream_context_create(['ssl' => ['cafile' => $ca, 'peer_name' => '127.0.0.1']]);
    $body = @file_get_contents("https://127.0.0.1:$port/", false, $context);

    return ['body' => $body, 'error' => $body === false ? (error_get_last()['message'] ?? 'failed') : null];
});

// A server process whose request never came still waits on its accept.
foreach ($children as $pid) {
    posix_kill($pid, SIGTERM);
    pcntl_waitpid($pid, $status);
}

echo json_encode([
    'extension' => $openswoole ? 'openswoole' : 'swoole',
    'hookAll' => $flags === SWOOLE_HOOK_ALL,
    'nativeCurl' => ($flags & SWOOLE_HOOK_NATIVE_CURL) !== 0,
    'curl' => $curl,
    'stream' => $stream,
]), "\n";
