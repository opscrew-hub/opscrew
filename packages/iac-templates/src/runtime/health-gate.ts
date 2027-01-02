// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell and Compose literals, not JS templates.
/**
 * Health-check gate for kept-server web autoscaling behind a provider's load balancer
 * (Feature 112, FR-11202, ADR 0042 amendment of 2026-12-27, plan.md D2 & D3).
 *
 * The gate runs as a second HTTP listener inside each web server's existing `app-proxy`
 * (`kamal-proxy`) container on unprivileged port `8081`, published on the server's provider-private
 * IP at host port `18091` (never `0.0.0.0`, and restricted to the load balancer by Hetzner's
 * `DOCKER-USER` rule or DigitalOcean's cloud firewall).
 *
 * While `.controllers/gate/out` is absent ("in"), it forwards GET/HEAD health checks to local
 * `kamal-proxy` (`127.0.0.1:80`) so the app's own health endpoint decides. While
 * `.controllers/gate/out` exists ("out"), it immediately answers `503 Service Unavailable` so the
 * provider's balancer drains the copy while `:18090` keeps serving open requests.
 *
 * A balancer that can check only the port its visitors use (126, D2) gets the same answer on that
 * port: a second service in the same kamal-proxy sends one path, `BALANCER_CHECK_PATH`, to a
 * listener that only the container itself reaches ({@link trafficCheckPerlScript}).
 */
import { CLOUD_PROVIDER_DECLARATIONS } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { BALANCER_CHECK_PATH, type DeployPlan } from "@opscrew/plan-schema";
import { IMAGES } from "../pins";
import { composeLiteral, shellQuote } from "./services";

/** Strict validation pattern for health check paths embedded in gate scripts and systemd units. */
export const HEALTH_GATE_PATH_RE = /^\/[A-Za-z0-9._~/-]*$/;

/** Validates a health-check path before embedding it in the gate listener or systemd units. */
export function validateHealthGatePath(healthPath: string): string {
  if (!HEALTH_GATE_PATH_RE.test(healthPath)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Health check path "${healthPath}" contains unsupported characters; only leading "/" and [A-Za-z0-9._~/-] are allowed.`,
    );
  }
  return healthPath;
}

/**
 * Host port on each web server's provider-private IP where the health-check gate listens
 * (distinct from `APP_COPY_PROXY_PORT` 18090, `TUNNEL_ORIGIN_PORT` 18080, and `CADDY_METRICS_PORT`
 * 9180). Only the provider's load balancer may reach this port.
 */
export const APP_COPY_HEALTH_GATE_PORT = 18091;

/** Unprivileged container port inside `app-proxy` bound by the health-check gate listener. */
export const APP_COPY_HEALTH_GATE_CONTAINER_PORT = 8081;

/**
 * Unhealthy-check retry count configured in every provider's load balancer Terraform module
 * (Hetzner `health_check.retries = 3`, DigitalOcean `healthcheck.unhealthy_threshold = 3`).
 * Shared with the autoscaler's drain wait (plan.md D3: `interval * retries + drainSeconds`).
 */
export const LB_HEALTH_CHECK_RETRIES = 3;

/**
 * Directory relative to `/srv/apps/<app>` bind-mounted read-only into `app-proxy` for the gate
 * marker (`chmod 755`, owned by deploy user). Narrower than `.controllers` so `app-proxy` can
 * never see keys, recipes, state files, or logs.
 */
export const HEALTH_GATE_DIR_REL = ".controllers/gate";

/** On/off marker file relative to `/srv/apps/<app>`: present -> 503 (out), absent -> pass-through (in). */
export const HEALTH_GATE_OUT_FILE_REL = `${HEALTH_GATE_DIR_REL}/out`;

/** Read-only mount path of {@link HEALTH_GATE_DIR_REL} inside `app-proxy`. */
export const HEALTH_GATE_CONTAINER_DIR = "/run/opscrew-gate";

/** Path of the on/off marker checked by the gate listener inside `app-proxy`. */
export const HEALTH_GATE_CONTAINER_OUT_FILE = `${HEALTH_GATE_CONTAINER_DIR}/out`;

/**
 * Memory limit (MB) for `app-proxy` when the health gate listener runs beside `kamal-proxy` and
 * the log filter (`32` MB stays unchanged for plans without the gate, SC-11203).
 */
export const HEALTH_GATE_MEMORY_MB = 48;

/**
 * True when `plan` combines a provider's managed load balancer with kept-server web autoscaling
 * (Feature 112) or multi-server crash-loop rollback (Feature 115 D5). Plans without either render
 * byte-identical files (SC-11203).
 */
export function usesProviderBalancerGate(plan: Pick<DeployPlan, "scaling">): boolean {
  if (plan.scaling?.loadBalancer?.kind !== "provider") return false;
  if (plan.scaling.autoscale !== undefined && plan.scaling.autoscale.poolMode !== "on-demand") {
    return true;
  }
  return plan.scaling.crashLoopRollback !== undefined;
}

/**
 * Where the provider's balancer of `plan` asks whether a server may take requests, when it isn't the
 * app's health path itself: on the gate's `own` port, only with a controller that opens and closes
 * the gate; or on a path of the `traffic` port (126, D2), always, since such a balancer can't name
 * the app's hostname in its check.
 */
export function balancerCheck(
  plan: Pick<DeployPlan, "scaling" | "target">,
): "own" | "traffic" | undefined {
  if (plan.scaling?.loadBalancer?.kind !== "provider") return undefined;
  const declared = CLOUD_PROVIDER_DECLARATIONS.find(({ id }) => id === plan.target.provider);
  if (declared?.loadBalancer?.checkPort === "traffic") return "traffic";
  return usesProviderBalancerGate(plan) ? "own" : undefined;
}

/** kamal-proxy's service for {@link BALANCER_CHECK_PATH}; each app has a kamal-proxy of its own. */
export const BALANCER_CHECK_SERVICE = "opscrew-balancer-check";

/** What kamal-proxy itself asks the listener before it sends the path there; no request gets here. */
const LISTENER_READY_PATH = "/up";

/**
 * The words that register {@link BALANCER_CHECK_PATH} in the app's kamal-proxy. Without a hostname:
 * kamal-proxy looks at the services of one hostname only, so a path bound to the app's would take
 * every other request of that hostname away from the app. The checks name the server's address or
 * nothing, and no service has that hostname.
 */
export const BALANCER_CHECK_DEPLOY = [
  `deploy ${BALANCER_CHECK_SERVICE}`,
  `--target 127.0.0.1:${APP_COPY_HEALTH_GATE_CONTAINER_PORT}`,
  `--path-prefix ${BALANCER_CHECK_PATH}`,
  "--strip-path-prefix=false",
  `--health-check-path ${LISTENER_READY_PATH}`,
  "--deploy-timeout 10s --drain-timeout 1s --target-timeout 10s",
].join(" ");

/** Writes all of `$d` to `$fh`. */
const PERL_WRITE = [
  "sub w {",
  "  my ($fh, $d) = @_;",
  "  my $o = 0;",
  "  while ($o < length($d)) {",
  "    my $n = syswrite($fh, $d, length($d) - $o, $o);",
  "    last unless defined($n) && $n > 0;",
  "    $o += $n;",
  "  }",
  "}",
];

/**
 * The listener behind {@link BALANCER_CHECK_PATH} (126, D2), on the container's own address only. It
 * answers 200 when the gate is open and the app's health path answers 2xx through kamal-proxy, and
 * the same 503 for everything else: a closed gate, an app that isn't healthy or isn't there yet, and
 * any other request. Visitors share the port, so a request that came through a proxy (kamal-proxy
 * adds the sender's address to those already in `X-Forwarded-For`) gets the 503 before the gate or
 * the app is asked: it learns nothing and keeps the app from no work. The app is asked as for a
 * visitor of the balancer, over HTTPS: one that sends plain HTTP there would never count as healthy.
 */
export function trafficCheckPerlScript(options: {
  healthPath: string;
  /** The hostname the app's own health check is asked with. */
  host: string;
  upstreamPort?: number;
  outFile?: string;
}): string {
  const healthPath = validateHealthGatePath(options.healthPath);
  if (!/^[A-Za-z0-9.-]+$/.test(options.host)) {
    throw new OpsCrewError("INVALID_INPUT", `"${options.host}" is not a hostname.`);
  }
  const answer = (status: string, body: string) =>
    `"HTTP/1.1 ${status}\\r\\nContent-Type: text/plain\\r\\nContent-Length: ${body.length + 1}\\r\\nCache-Control: no-store\\r\\nConnection: close\\r\\n\\r\\n${body}\\n"`;
  return [
    "use strict;",
    "use warnings;",
    "use IO::Socket::INET;",
    "$SIG{PIPE} = 'IGNORE';",
    `my $out = '${options.outFile ?? HEALTH_GATE_CONTAINER_OUT_FILE}';`,
    ...PERL_WRITE,
    "sub healthy {",
    `  my $up = IO::Socket::INET->new(PeerAddr => '127.0.0.1', PeerPort => ${options.upstreamPort ?? 80}, Proto => 'tcp', Timeout => 3) or return 0;`,
    `  w($up, "GET ${healthPath} HTTP/1.1\\r\\nHost: ${options.host}\\r\\nX-Forwarded-Proto: https\\r\\nConnection: close\\r\\n\\r\\n");`,
    "  my $head = '';",
    "  while (length($head) < 12) {",
    "    my $n = sysread($up, my $chunk, 4096);",
    "    last unless defined($n) && $n > 0;",
    "    $head .= $chunk;",
    "  }",
    "  close $up;",
    "  return $head =~ /^HTTP\\/1\\.[01] 2\\d\\d/ ? 1 : 0;",
    "}",
    `my $srv = IO::Socket::INET->new(LocalAddr => '127.0.0.1', LocalPort => ${APP_COPY_HEALTH_GATE_CONTAINER_PORT}, Proto => 'tcp', Listen => 64, ReuseAddr => 1) or die "gate bind failed: $!\\n";`,
    "while (1) {",
    "  my $c = $srv->accept;",
    "  if (!defined $c) {",
    "    select(undef, undef, undef, 0.1);",
    "    next;",
    "  }",
    "  eval {",
    '    local $SIG{ALRM} = sub { die "timeout\\n" };',
    "    alarm(5);",
    "    my $req = '';",
    "    while (length($req) < 65536) {",
    "      my $n = sysread($c, my $chunk, 4096);",
    "      last unless defined($n) && $n > 0;",
    "      $req .= $chunk;",
    '      last if index($req, "\\r\\n\\r\\n") >= 0;',
    "    }",
    "    my $ok = 0;",
    `    if ($req =~ /^GET ${perlPattern(LISTENER_READY_PATH)} HTTP/) {`,
    "      $ok = 1;",
    `    } elsif ($req =~ /^(?:GET|HEAD) ${perlPattern(BALANCER_CHECK_PATH)} HTTP/ && $req !~ /^X-Forwarded-For:[^\\r\\n]*,/im && !-e $out) {`,
    "      $ok = eval { healthy() } ? 1 : 0;",
    "    }",
    `    w($c, $ok ? ${answer("200 OK", "ok")} : ${answer("503 Service Unavailable", "no")});`,
    "    alarm(0);",
    "  };",
    "  alarm(0);",
    "  close $c;",
    "}",
  ].join("\n");
}

/** `path` in a Perl pattern between slashes. */
const perlPattern = (path: string) => path.replaceAll(/[^A-Za-z0-9]/g, (char) => `\\${char}`);

/**
 * Minimal Perl HTTP health-gate listener using only Ubuntu Noble `perl-base` (`IO::Socket::INET`),
 * shipped inside `basecamp/kamal-proxy`. Never mixes buffered I/O with `sysread`, bounds every
 * connection to 5 seconds, checks {@link HEALTH_GATE_CONTAINER_OUT_FILE} on every request, and
 * proxies GET/HEAD requests to local `kamal-proxy` (`127.0.0.1:80`) with `Connection: close`, as the
 * HTTPS requests visitors send: an app that sends plain HTTP to HTTPS would answer a redirect, which
 * a balancer counts as a failed check.
 */
export function healthGatePerlScript(
  options: {
    healthPath?: string;
    listenPort?: number;
    /** Where the app answers: kamal-proxy beside the listener unless a container is named. */
    upstreamHost?: string;
    upstreamPort?: number;
    outFile?: string;
    listenAddr?: string;
  } = {},
): string {
  const healthPath = validateHealthGatePath(options.healthPath ?? "/health");
  const listenPort = options.listenPort ?? APP_COPY_HEALTH_GATE_CONTAINER_PORT;
  const upstreamHost = options.upstreamHost ?? "127.0.0.1";
  const upstreamPort = options.upstreamPort ?? 80;
  const outFile = options.outFile ?? HEALTH_GATE_CONTAINER_OUT_FILE;
  const listenAddr = options.listenAddr ?? "0.0.0.0";
  return [
    "use strict;",
    "use warnings;",
    "use IO::Socket::INET;",
    "$SIG{PIPE} = 'IGNORE';",
    `my $out = '${outFile}';`,
    `my $hp = '${healthPath}';`,
    ...PERL_WRITE,
    `my $srv = IO::Socket::INET->new(LocalAddr => '${listenAddr}', LocalPort => ${listenPort}, Proto => 'tcp', Listen => 16, ReuseAddr => 1) or die "gate bind failed: $!\\n";`,
    "while (1) {",
    "  my $c = $srv->accept;",
    "  if (!defined $c) {",
    "    select(undef, undef, undef, 0.1);",
    "    next;",
    "  }",
    "  eval {",
    "    $c->timeout(5);",
    '    local $SIG{ALRM} = sub { die "timeout\\n" };',
    "    alarm(5);",
    "    my $req = '';",
    "    while (length($req) < 8192) {",
    "      my $n = sysread($c, my $chunk, 4096);",
    "      last unless defined($n) && $n > 0;",
    "      $req .= $chunk;",
    '      last if index($req, "\\r\\n\\r\\n") >= 0;',
    "    }",
    "    if (-e $out) {",
    '      w($c, "HTTP/1.1 503 Service Unavailable\\r\\nContent-Type: text/plain\\r\\nContent-Length: 4\\r\\nConnection: close\\r\\n\\r\\nout\\n");',
    "    } elsif ($req =~ /^((GET|HEAD)\\s+(\\/\\S*)\\s+HTTP\\/1\\.[01])\\r\\n(.*?)\\r\\n\\r\\n/s) {",
    "      my ($rl, $target, $hdrs) = ($1, $3, $4);",
    "      if ($target ne $hp) {",
    '        w($c, "HTTP/1.1 404 Not Found\\r\\nContent-Length: 0\\r\\nConnection: close\\r\\n\\r\\n");',
    "      } else {",
    "        my $host = '';",
    "        for my $line (split /\\r\\n/, $hdrs) {",
    '          if ($line =~ /^Host:\\s*([^\\r\\n]+)$/i) { $host = "Host: $1\\r\\n"; last; }',
    "        }",
    `        my $up = IO::Socket::INET->new(PeerAddr => '${upstreamHost}', PeerPort => ${upstreamPort}, Proto => 'tcp', Timeout => 3);`,
    "        if (!$up) {",
    '          w($c, "HTTP/1.1 503 Service Unavailable\\r\\nContent-Type: text/plain\\r\\nContent-Length: 12\\r\\nConnection: close\\r\\n\\r\\nunavailable\\n");',
    "        } else {",
    '          w($up, "$rl\\r\\n${host}X-Forwarded-Proto: https\\r\\nConnection: close\\r\\n\\r\\n");',
    "          my $buf;",
    "          while (my $n = sysread($up, $buf, 8192)) {",
    "            last unless $n > 0;",
    "            w($c, $buf);",
    "          }",
    "          close $up;",
    "        }",
    "      }",
    "    } else {",
    '      w($c, "HTTP/1.1 400 Bad Request\\r\\nContent-Length: 0\\r\\nConnection: close\\r\\n\\r\\n");',
    "    }",
    "    alarm(0);",
    "  };",
    "  alarm(0);",
    "  close $c;",
    "}",
  ].join("\n");
}

const KAMAL_PROXY_LOG_FILTER = 's/"query":"[^"].*$/"query":"<opscrew:query>"}/';

/**
 * `app-proxy` Compose base with the health-check gate listener started beside the query-masking
 * log filter before `exec kamal-proxy run > "$fifo"` (keeping `kamal-proxy` as PID 1 so graceful
 * draining on SIGTERM stays intact). A lightweight subshell restart loop restarts the gate
 * listener if it ever exits unexpectedly.
 */
export function kamalProxyWithGateBase(listener = healthGatePerlScript()): {
  image: string;
  restart: "unless-stopped";
  entrypoint: string[];
} {
  const script = [
    "fifo=/tmp/opscrew-kamal-proxy.log",
    'rm -f "$fifo" && mkfifo -m 600 "$fifo" || exit 1',
    `LC_ALL=C stdbuf -oL sed -E ${shellQuote(KAMAL_PROXY_LOG_FILTER)} < "$fifo" &`,
    `(while true; do perl -e ${shellQuote(listener)}; sleep 1; done) &`,
    'exec kamal-proxy run > "$fifo"',
  ].join("\n");
  return {
    image: IMAGES.kamalProxy.ref,
    restart: "unless-stopped",
    entrypoint: ["/bin/sh", "-c", composeLiteral(script)],
  };
}
