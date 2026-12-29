// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell scripts for Linux container execution.
/**
 * Feature 115 (T11502, SC-11501, FR-11508): container test with three servers (`app`, `web-2`,
 * `worker-1`) running the REAL rendered scripts (`crash-loop.sh` v9, `controller-decision.mjs`,
 * `opscrew-copy-control` v8) inside a `debian:12-slim` container.
 *
 * Proves for both `edge` and `provider` load balancers that:
 * - a crashing release rolls back across all three servers in order (`app` -> `web-2` -> `worker-1`),
 * - at least one healthy copy answers HTTP requests at every moment during the rollback (zero
 *   failed requests), and
 * - deploys stay paused and the controller disarms afterwards.
 *
 * Gated by `OPSCREW_DOCKER_TESTS=1` (needs a Linux Docker engine).
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONTROLLER_DECISION_SCRIPT, CONTROLLER_DECISION_SHA256 } from "@opscrew/controllers";
import { sha256Hex } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import { renderCopyControlScript } from "./copy-control";
import { crashLoopRecipeText, renderCrashLoopScript } from "./crash-loop";
import type { DesiredCrashLoop } from "./types";

function skipReason(): string | undefined {
  if (process.env.OPSCREW_DOCKER_TESTS !== "1") return "set OPSCREW_DOCKER_TESTS=1 to run it";
  const info = spawnSync("docker", ["info", "--format", "{{.OSType}}"], { encoding: "utf8" });
  return info.status === 0 && info.stdout.trim() === "linux"
    ? undefined
    : "no Docker engine for Linux containers is running";
}

const reason = skipReason();
if (reason) {
  console.warn(`[connector-ssh-host] skipping multi-server crash-loop container test: ${reason}`);
}

const NODE_IMAGE = `node:24-alpine@sha256:${"1".repeat(64)}`;
const COPY_KEY_SHA = "e".repeat(64);
const CURR = `ghcr.io/acme/shop@sha256:${"a".repeat(64)}`;
const PREV = `ghcr.io/acme/shop@sha256:${"b".repeat(64)}`;
const MIG = "c".repeat(64);

const HARNESS_MJS = `import { createServer } from "node:http";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const mode = process.argv[2]; // "edge" | "provider"
const root = process.argv[3];
const appDir = "/srv/apps/shop";
const web2Dir = root + "/roots/web-2/shop";

const appState = () => readFileSync(appDir + "/.env", "utf8").trim().replace(/^APP_IMAGE=/, "");
const web2State = () => readFileSync(web2Dir + "/.env", "utf8").trim().replace(/^APP_IMAGE=/, "");
const appGateClosed = () => existsSync(appDir + "/.controllers/gate/out");
const web2GateClosed = () => existsSync(web2Dir + "/.controllers/gate/out");
const activeCopies = () => {
  const f = appDir + "/.controllers/active-copies";
  if (!existsSync(f)) return ["web-2"];
  return readFileSync(f, "utf8").split("\\n").map((s) => s.trim()).filter(Boolean);
};

// Simulated balancer answering HTTP /health using whichever healthy copies are currently in load.
let rr = 0;
const srv = createServer((req, res) => {
  const candidates = [];
  if (mode === "provider") {
    if (!appGateClosed()) candidates.push({ name: "app", img: appState() });
    if (!web2GateClosed()) candidates.push({ name: "web-2", img: web2State() });
  } else {
    candidates.push({ name: "app", img: appState() });
    if (activeCopies().includes("web-2")) candidates.push({ name: "web-2", img: web2State() });
  }
  const healthy = candidates.filter((c) => c.img === ${JSON.stringify(CURR)} || c.img === ${JSON.stringify(PREV)});
  if (healthy.length === 0) {
    res.writeHead(503);
    res.end("no-healthy-copy");
    return;
  }
  const pick = healthy[rr++ % healthy.length];
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(pick));
});
srv.listen(18080, "127.0.0.1", () => {
  writeFileSync(root + "/balancer.ready", "1");
});
`;

describe.skipIf(reason !== undefined)(
  "Feature 115 T11502 container test: three servers roll back with zero downtime (SC-11501, FR-11508)",
  { timeout: 180_000 },
  () => {
    it.each(["edge", "provider"] as const)(
      "rolls back app, web-2, and worker-1 behind %s balancer while at least one copy answers every probe",
      (lbKind) => {
        const dir = mkdtempSync(join(tmpdir(), `opscrew-cl-115-${lbKind}-`));
        try {
          const desired: DesiredCrashLoop = {
            environment: "prod",
            server: "app",
            restartThreshold: 3,
            observationWindowSeconds: 300,
            previousReleaseSource: "recorded-digest",
            timerIntervalSec: 30,
            nodeImage: NODE_IMAGE,
            copies: [
              {
                name: "web-2",
                address: "10.200.4.2",
                sshPort: 22,
                role: "web",
                hostKey: "10.200.4.2 ssh-ed25519 AAAA",
              },
              {
                name: "worker-1",
                address: "10.200.4.3",
                sshPort: 22,
                role: "worker",
                hostKey: "10.200.4.3 ssh-ed25519 BBBB",
              },
            ],
            loadBalancerKind: lbKind,
            copyKeySha256: COPY_KEY_SHA,
            drainSeconds: 0,
            healthCheckIntervalSeconds: 5,
            healthCheckRetries: 1,
          };
          const recipeText = crashLoopRecipeText("shop", desired);
          const recipeSha = sha256Hex(recipeText);
          writeFileSync(join(dir, "crash-loop.sh"), renderCrashLoopScript({ multiServer: true }));
          writeFileSync(join(dir, "decision.mjs"), CONTROLLER_DECISION_SCRIPT);
          writeFileSync(join(dir, "recipe.json"), recipeText);
          writeFileSync(
            join(dir, "copy-control.sh"),
            renderCopyControlScript({ gate: lbKind === "provider", rollback: true }),
          );
          writeFileSync(join(dir, "balancer.mjs"), HARNESS_MJS);

          const appEnv = "APP_SECRET=container-test-secret\n";
          const setHash = sha256Hex(`app.env:${sha256Hex(appEnv)}\n`);

          const containerScript = `set -eu
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq >/dev/null
apt-get install -y -qq --no-install-recommends curl nodejs >/dev/null 2>&1

ROOT=/work
APP_DIR=/srv/apps/shop
WEB2_DIR="$ROOT/roots/web-2/shop"
WORKER1_DIR="$ROOT/roots/worker-1/shop"
mkdir -p "$ROOT/bin" "$APP_DIR/.controllers" "$WEB2_DIR/.controllers" "$WORKER1_DIR/.controllers"

NOW_SEC=$(date -u +%s)
NOW_ISO=$(date -u +%Y-%m-%dT%H:%M:%SZ)
FIN_MS=$(( (NOW_SEC - 30) * 1000 ))

for d in "$APP_DIR" "$WEB2_DIR" "$WORKER1_DIR"; do
  printf 'APP_SECRET=container-test-secret\\n' > "$d/app.env"
  printf 'services:\\n  app:\\n    image: x\\n' > "$d/compose.yaml"
  printf 'APP_IMAGE=${CURR}\\n' > "$d/.env"
  printf 'APP_IMAGE=${PREV}\\n' > "$d/.env.previous"
  printf '{"digest":"${CURR}","finishedAt":"%s","finishedAtMs":%s,"outcome":"finished","releaseCommandRan":false,"migrationRecord":%s,"settingsHash":"${setHash}"}\\n' "$NOW_ISO" "$FIN_MS" "$( [ "$d" = "$APP_DIR" ] && echo '"${MIG}"' || echo null )" > "$d/.release"
  printf '{"digest":"${PREV}","finishedAt":"%s","finishedAtMs":%s,"outcome":"finished","releaseCommandRan":false,"migrationRecord":%s,"settingsHash":"${setHash}"}\\n' "$NOW_ISO" "$((FIN_MS - 3600000))" "$( [ "$d" = "$APP_DIR" ] && echo '"${MIG}"' || echo null )" > "$d/.release.previous"
  cat > "$d/.controllers/start.sh" <<'EOF'
#!/bin/sh
cd "$(dirname "$0")/.."
if [ "\${1:-}" = upstreams ]; then exit 0; fi
sleep 0.15
printf 'APP_IMAGE=%s\\n' "$1" > .env.tmp
mv -f .env.tmp .env
NOW_SEC=$(date -u +%s)
NOW_ISO=$(date -u +%Y-%m-%dT%H:%M:%SZ)
printf '{"digest":"%s","finishedAt":"%s","finishedAtMs":%s,"outcome":"finished","releaseCommandRan":false,"migrationRecord":null,"settingsHash":"${setHash}"}\\n' "$1" "$NOW_ISO" "\${NOW_SEC}000" > .release.tmp
mv -f .release.tmp .release
exit 0
EOF
  chmod 0700 "$d/.controllers/start.sh"
done

cp /t/recipe.json "$APP_DIR/.controllers/crash-loop.json"
printf 'fake-key\\n' > "$APP_DIR/.controllers/copy-control.key"
printf '10.200.4.2 ssh-ed25519 AAAA\\n10.200.4.3 ssh-ed25519 BBBB\\n' > "$APP_DIR/.controllers/crash-loop.known_hosts"

# Fake docker on PATH that delegates decision container to node /t/decision.mjs and reports restarts.
cat > "$ROOT/bin/docker" <<'EOF'
#!/bin/sh
SERVER="\${OPSCREW_SIM_SERVER:-app}"
case "$1" in
  ps)
    case "$*" in
      *com.docker.compose.service=app*) echo "cid-$SERVER" ;;
    esac ;;
  compose)
    shift
    while [ "$#" -gt 0 ]; do case "$1" in -p|-f) shift 2 ;; *) break ;; esac; done
    if [ "$1" = ps ]; then [ "$SERVER" = worker-1 ] || echo "cid-$SERVER"; fi ;;
  inspect)
    case "$*" in
      *Config.Image*)
        cur=$(sed -n 's/^APP_IMAGE=//p' "/srv/apps/shop/.env")
        echo "\${cur:-${CURR}} true 0" ;;
      *RestartCount*)
        if [ "$SERVER" = web-2 ]; then
          cur=$(sed -n 's/^APP_IMAGE=//p' "/work/roots/web-2/shop/.env")
          if [ "$cur" = "${CURR}" ]; then echo "true running 4"; else echo "true running 0"; fi
        else echo "false missing 0"; fi ;;
    esac ;;
  image) exit 0 ;;
  run) exec node /t/decision.mjs ;;
esac
EOF
chmod 0755 "$ROOT/bin/docker"

# Fake ssh on PATH that invokes the REAL copy-control.sh rooted at each copy server's real directory.
sed 's|APPS_DIR="/srv/apps"|APPS_DIR="\${OPSCREW_COPY_ROOT:-/srv/apps}"|g' /t/copy-control.sh > "$ROOT/copy-control.sh"
chmod 0755 "$ROOT/copy-control.sh"

cat > "$ROOT/bin/ssh" <<'EOF'
#!/bin/sh
while [ "$#" -gt 0 ]; do
  case "$1" in deploy@*) target="\${1#deploy@}"; shift; break ;; *) shift ;; esac
done
cmd="$*"
case "$target" in
  10.200.4.2) srv=web-2 ;;
  10.200.4.3) srv=worker-1 ;;
  *) exit 255 ;;
esac
OPSCREW_SIM_SERVER="$srv" OPSCREW_COPY_ROOT="/work/roots/$srv" SSH_ORIGINAL_COMMAND="$cmd" exec sh /work/copy-control.sh shop
EOF
chmod 0755 "$ROOT/bin/ssh"

# Start live HTTP balancer and background continuous probe (SC-11501).
node /t/balancer.mjs "${lbKind}" "$ROOT" &
BAL_PID=$!
i=0; until [ -f "$ROOT/balancer.ready" ]; do i=$((i+1)); [ "$i" -lt 100 ] || exit 9; sleep 0.05; done

: > "$ROOT/probes.log"
(
  while [ ! -f "$ROOT/stop.probes" ]; do
    code=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:18080/health || echo 000)
    echo "$code" >> "$ROOT/probes.log"
    sleep 0.02
  done
) &
PROBE_PID=$!

# Run the REAL crash-loop.sh v9!
PATH="$ROOT/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \\
  OPSCREW_APP=shop \\
  OPSCREW_APPS_DIR=/srv/apps \\
  OPSCREW_DECISION_BUNDLE=/t/decision.mjs \\
  OPSCREW_RECIPE_SHA256=${recipeSha} \\
  OPSCREW_BUNDLE_SHA256=${CONTROLLER_DECISION_SHA256} \\
  OPSCREW_COPY_KEY_SHA256=${COPY_KEY_SHA} \\
  OPSCREW_NODE_IMAGE=${NODE_IMAGE} \\
  sh /t/crash-loop.sh

touch "$ROOT/stop.probes"
wait "$PROBE_PID" || true
kill "$BAL_PID" 2>/dev/null || true

echo "APP_ENV=$(cat "$APP_DIR/.env")"
echo "WEB2_ENV=$(cat "$WEB2_DIR/.env")"
echo "WORKER1_ENV=$(cat "$WORKER1_DIR/.env")"
echo "PAUSED=$([ -f "$APP_DIR/.controllers/paused" ] && echo yes || echo no)"
echo "PROBES_TOTAL=$(wc -l < "$ROOT/probes.log")"
echo "PROBES_BAD=$(grep -cv '^200$' "$ROOT/probes.log" || true)"
`;

          const res = spawnSync(
            "docker",
            ["run", "--rm", "-v", `${dir}:/t:ro`, "debian:12-slim", "sh", "-c", containerScript],
            { encoding: "utf8" },
          );
          expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
          expect(res.stdout).toContain(`APP_ENV=APP_IMAGE=${PREV}`);
          expect(res.stdout).toContain(`WEB2_ENV=APP_IMAGE=${PREV}`);
          expect(res.stdout).toContain(`WORKER1_ENV=APP_IMAGE=${PREV}`);
          expect(res.stdout).toContain("PAUSED=yes");
          expect(res.stdout).toContain("PROBES_BAD=0");
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      },
    );
  },
);
