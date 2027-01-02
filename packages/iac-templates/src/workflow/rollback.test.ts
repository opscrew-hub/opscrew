// biome-ignore-all lint/suspicious/noTemplateCurlyInString: bash and GitHub Actions syntax, not JavaScript templates.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { generateP256, selfSignedClientCertificate } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse, parseAllDocuments } from "yaml";
import { testPlan, testServices } from "../__fixtures__/plans";
import { withServices } from "../catalog/__fixtures__/plans";
import { EDGE_VERSION, EDGE_VERSION_KEY, renderEdgeCompose } from "../edge";
import {
  type RuntimeContext,
  renderCaddyfile,
  renderCompose,
  renderEdgeSite,
  renderRuntimeFiles,
} from "../runtime";
import type { RenderContext } from "../types";
import { workflowWithScripts } from "./__fixtures__/deploy-scripts";
import { POSTGRES_COMPANION, withOwnDatabase } from "./__fixtures__/own-database";
import {
  inEnvironment,
  jobYaml,
  NIGHTLY,
  ofApp,
  withBuild,
  withMonitoring,
  withPlan,
  withProcesses,
  withSqlite,
} from "./__fixtures__/plans";
import { fakeBin } from "./__fixtures__/sh";
import { renderAzurePipeline } from "./azure-pipelines";
import { renderBitbucketPipeline } from "./bitbucket-pipelines";
import { renderGitLabPipeline } from "./gitlab";
import { rollbackCommands, type ServiceInitStep, switchCommands } from "./switch";

/*
 * Runs the generated "Start the new version" and "Roll back" scripts in bash against a fake server:
 * `ssh` runs the server script with `sh` locally, /srv mapped to $WORK/srv, `scp` logs its
 * arguments and copies the repository's files that exist, `flock` only logs, and `docker` is a fake
 * that keeps each Compose project's containers in a file and plays the shared edge's kamal-proxy,
 * which routes to a container unless its image, or the values it was created with, is in UNHEALTHY.
 */

const plan: DeployPlan = DeployPlanSchema.parse({
  schemaVersion: 1,
  createdAt: "2026-10-11T12:00:00.000Z",
  updatedAt: "2026-10-11T12:00:00.000Z",
  app: { name: "shop", port: 3000, healthPath: "/api/health", env: [] },
  target: {
    provider: "hetzner",
    mode: "vps-compose",
    location: "nbg1",
    serverType: "cx23",
    backups: true,
  },
  services: testServices({ postgres: true }),
  externalServices: [],
  cost: {
    monthly: { amount: 7.09, currency: "EUR" },
    breakdown: [{ item: "server", monthly: { amount: 7.09, currency: "EUR" } }],
    pricesIncludeVat: false,
    source: "static",
    asOf: "2026-06-15T00:00:00.000Z",
  },
  codeChanges: [],
  infra: {},
  dns: { provider: "none", proxied: false },
  cicd: { provider: "github-actions", registry: "ghcr", branch: "main" },
  security: {},
  // The switch alone: the snapshot before each release (on by default) has its own tests in
  // snapshots.test.ts, with a fake server that has the snapshot script.
  deploy: { snapshots: false },
});

const ctx: RenderContext = {
  opscrewVersion: "0.1.0",
  github: { owner: "acme", repo: "shop" },
  deploySshPublicKey: "ssh-ed25519 AAAA opscrew-deploy",
};

type Step = { id?: string; name?: string; run?: string };
function scripts(p: DeployPlan) {
  const steps: Step[] = parse(workflowWithScripts(p, ctx).content).jobs.deploy.steps;
  return {
    upload: steps.find((s) => s.name?.startsWith("Upload"))?.run ?? "",
    start: steps.find((s) => s.id === "start")?.run ?? "",
    rollback: steps.find((s) => s.name?.startsWith("Roll back"))?.run ?? "",
    rolledBack: steps.find((s) => s.name === "Say what the rollback went back to")?.run ?? "",
  };
}
/**
 * An app with Postgres, a Valkey cache, two workers (and a third turned off), cron jobs and a
 * release command.
 */
const components = withProcesses(
  withPlan(
    DeployPlanSchema.parse({ ...plan, services: testServices({ postgres: true, redis: true }) }),
    {
      releaseCommand: "npm run migrate",
    },
  ),
  {
    workers: [
      { name: "worker", command: "node worker.js", count: 2 },
      { name: "beat", command: "node beat.js" },
      { name: "mailer", command: "node mailer.js", enabled: false },
    ],
    cron: [NIGHTLY],
  },
);
const withWorkers = scripts(components);
const rolling = scripts(withBuild(plan, "buildpacks", { language: "go" }));
const recreate = scripts(
  withPlan(withBuild(plan, "railpack", { language: "rust" }), { deploy: { strategy: "recreate" } }),
);
const release = scripts(withPlan(plan, { releaseCommand: "python manage.py migrate --noinput" }));

const NEW = `ghcr.io/acme/shop@sha256:${"b".repeat(64)}`;
const OLD = `ghcr.io/acme/shop@sha256:${"a".repeat(64)}`;
const OLDER = `ghcr.io/acme/shop@sha256:${"9".repeat(64)}`;

const PRELUDE = [
  'export PATH="$(cd "$WORK/bin" && pwd):$PATH"',
  "ssh() {",
  "  local n",
  '  n=$(( $(cat "$WORK/ssh-count" 2>/dev/null || echo 0) + 1 ))',
  '  echo "$n" > "$WORK/ssh-count"',
  '  if [[ "$n" == "${SSH_FAIL_AT:-0}" ]]; then echo "ssh: connect to host failed" >&2; return 255; fi',
  '  while [[ "$1" != deploy@* ]]; do shift; done',
  "  shift",
  '  if [[ "$1" == sh && "$2" == -s ]]; then',
  "    shift 3",
  // The script reaches sh on its stdin, as over ssh: a command that reads stdin would eat it.
  '    local script; script="$(cat)"',
  '    printf "%s\\n" "${script//\\/srv\\//$WORK/srv/}" | sh -s -- "$@"',
  "  else",
  '    sh -c "${*//\\/srv\\//$WORK/srv/}"',
  "  fi",
  "}",
  "scp() {",
  '  echo "scp $*" >> "$WORK/scp.log"',
  '  local dest="${*: -1}"; dest="$WORK${dest#*:}"',
  '  local arg; for arg in "$@"; do if [[ "$arg" == opscrew/* && -e "$arg" ]]; then cp -r "$arg" "$dest"; fi; done',
  "}",
].join("\n");

/**
 * The fake `docker`: logs every call, and each Compose call as `<project> <arguments>` in
 * $WORK/projects.log (the project is the folder's name unless `-p` names one). An app project's
 * `compose` calls act on $WORK/containers-<project>; the workers and cron named in PROCESSES live
 * in $WORK/processes-<project>, one container each unless REPLICAS says otherwise (`worker=2`), as
 * `p<n> <service> <image> <status> <restarts>`; `compose up` recreates them only when their image
 * changed, as Compose does, and `compose stop` exits them until `compose start` or `up`. `compose up` fails with COMPOSE_UP_FAIL, for
 * the app only with APP_UP_FAIL, and for the workers and cron only with PROCESS_UP_FAIL. Any other `compose exec` in an app project is a setup step: it
 * fails when its words are a line of $WORK/failing. In the edge's project, `up` fails with
 * EDGE_UP_FAIL, Caddy's reload with CADDY_RELOAD_FAIL, nginx's from its NGINX_RELOAD_FAIL-th on,
 * and kamal-proxy's `deploy <service>` writes the target it routes to in $WORK/routes/<service>;
 * its `pause` and `resume` fail for a service without a route, and mark it paused in
 * $WORK/paused/<service>. The edge's one-off certbot containers act on $WORK/letsencrypt: `test`
 * looks for a file, `certbot` gets the certificate (fails with CERTBOT_FAIL, and the first time
 * with another certbot's lock with CERTBOT_LOCKED), `sh` runs its script there. `logs` prints a
 * `copy-line` naming the container on each stream. The first call with KILL_AT in it only ends the
 * script that made it, with the signal KILL_WITH (TERM by default). The first call with CLOSE_AT in
 * it ends the reader of the script's output ({@link runLost}), as a lost connection does; with
 * CLOSE_AT, `compose up`, `start` and `stop` also write what they do, and a write that fails ends
 * them: `up` and `start` before they start anything, `stop` once its containers stopped.
 */
const FAKE_DOCKER = [
  "#!/usr/bin/env bash",
  'echo "docker $*" >> "$WORK/docker.log"',
  'project="$(basename "$PWD")"',
  'if [[ "$1" == compose ]]; then',
  "  shift",
  '  while [[ "$1" == -p || "$1" == -f ]]; do',
  '    if [[ "$1" == -p ]]; then project="$2"; fi',
  "    shift 2",
  "  done",
  '  echo "$project $*" >> "$WORK/projects.log"',
  '  set -- compose "$@"',
  "fi",
  'state="$WORK/containers-$project"',
  'processes="$WORK/processes-$project"',
  'touch "$state" "$processes" "$WORK/failing"',
  // Ends the script that calls it, with the signal KILL_WITH, at the first call with KILL_AT in it.
  'if [[ -n "${KILL_AT:-}" && "$project $*" == *"$KILL_AT"* && ! -f "$WORK/killed" ]]; then touch "$WORK/killed"; kill -s "${KILL_WITH:-TERM}" "$PPID"; exit 0; fi',
  'if [[ -n "${CLOSE_AT:-}" && "$project $*" == *"$CLOSE_AT"* && -f "$WORK/reader" ]]; then',
  '  reader="$(cat "$WORK/reader")"; rm "$WORK/reader"; kill "$reader"',
  '  for _ in $(seq 100); do kill -0 "$reader" 2> /dev/null || break; /bin/sleep 0.05; done',
  "fi",
  'say() { [[ -z "${CLOSE_AT:-}" ]] || echo " Container $project" >&2 || exit 1; }',
  'case "$1 $2" in "compose up" | "compose start") say ;; esac',
  'image_now() { echo "${APP_IMAGE:-$(sed -n "s/^APP_IMAGE=//p" .env)}"; }',
  'next_id() { local n; n="$(cat "$WORK/next" 2>/dev/null || echo 1)"; echo $(( n + 1 )) > "$WORK/next"; echo "$n"; }',
  "start_one() {",
  '  local n; n="$(next_id)"',
  '  local image; image="$(image_now)"',
  '  local status=running; [[ " ${EXITED:-} " == *" $image "* ]] && status=exited',
  // The values it starts with: app.env's first line, as Compose reads the file when it creates it.
  '  local values; values="$(head -n 1 app.env 2> /dev/null | tr -d " ")"',
  '  echo "c$n $project-app-$n $image $status ${values:--}" >> "$state"',
  "}",
  "up_process() {",
  '  local image; image="$(image_now)"',
  '  if awk -v s="$1" -v i="$image" \'$2 == s && $3 == i { found = 1 } END { exit !found }\' "$processes"; then',
  '    awk -v s="$1" \'{ if ($2 == s) $4 = "running"; print }\' "$processes" > "$processes.tmp"',
  '    mv "$processes.tmp" "$processes"; return 0',
  "  fi",
  '  local count; count="$(echo " ${REPLICAS:-} " | sed -n "s/.* $1=\\([0-9]*\\) .*/\\1/p")"',
  '  { grep -v "^p[0-9]* $1 " "$processes" || true',
  '    for _ in $(seq "${count:-1}"); do echo "p$(next_id) $1 $image running 0"; done; } > "$processes.tmp"',
  '  mv "$processes.tmp" "$processes"',
  "}",
  'case "$1 $2" in',
  '  "login ghcr.io") cat > /dev/null; [[ -z "${DOCKER_LOGIN_FAIL:-}" ]] ;;',
  '  "network inspect") [[ -f "$WORK/network-$3" ]] ;;',
  '  "network create") touch "$WORK/network-$3" ;;',
  '  "compose up")',
  '    if [[ "$project" == opscrew-edge ]]; then [[ -z "${EDGE_UP_FAIL:-}" ]]; exit; fi',
  '    [[ -z "${COMPOSE_UP_FAIL:-}" ]] || exit 1',
  '    [[ -z "${APP_UP_FAIL:-}" || "${@: -1}" != app ]] || exit 1',
  '    if [[ "${@: -1}" != app ]]; then',
  '      for arg in "${@:3}"; do',
  '        [[ " ${PROCESSES:-} " != *" $arg "* ]] && continue',
  '        [[ -z "${PROCESS_UP_FAIL:-}" ]] || exit 1',
  '        up_process "$arg"',
  "      done",
  "      exit 0",
  "    fi",
  '    if [[ " $* " == *" --scale "* ]]; then',
  '      want="$(echo " $* " | sed -n "s/.* --scale app=\\([0-9]*\\) .*/\\1/p")"',
  '      while (( $(wc -l < "$state") < want )); do start_one; done',
  "    else",
  '      : > "$state"; start_one',
  "    fi ;;",
  '  "compose ps")',
  '    if [[ " ${PROCESSES:-} " == *" ${@: -1} "* ]]; then',
  '      if [[ " $* " == *" -aq "* ]]; then awk -v s="${@: -1}" \'$2 == s { print $1 }\' "$processes"',
  '      else awk -v s="${@: -1}" \'$2 == s && $4 == "running" { print $1 }\' "$processes"; fi',
  '    elif [[ " $* " == *" -aq "* ]]; then cut -d " " -f 1 "$state"',
  '    else awk \'$4 == "running" { print $1 }\' "$state"; fi ;;',
  '  "compose stop")',
  '    for arg in "${@:3}"; do',
  '      awk -v s="$arg" \'{ if ($2 == s) $4 = "exited"; print }\' "$processes" > "$processes.tmp"',
  '      mv "$processes.tmp" "$processes"',
  "    done",
  "    say ;;",
  // Without a service it starts them all, as Compose does.
  '  "compose start")',
  '    awk -v all="$#" -v s=" ${*:3} " \'{ if (all == 2 || index(s, " " $2 " ")) $4 = "running"; print }\' "$processes" > "$processes.tmp"',
  '    mv "$processes.tmp" "$processes" ;;',
  '  "compose run") cat > /dev/null',
  // The edge's one-off certbot containers: certbot's state is $WORK/letsencrypt.
  '    if [[ "$project" == opscrew-edge ]]; then',
  '      entry=""; name=""; prev=""; last="${@: -1}"',
  '      for arg in "$@"; do',
  '        if [[ "$prev" == --entrypoint ]]; then entry="$arg"; fi',
  '        if [[ "$prev" == --cert-name ]]; then name="$arg"; fi',
  '        prev="$arg"',
  "      done",
  '      case "$entry" in',
  '        test) [[ -f "$WORK/letsencrypt${last#/etc/letsencrypt}" ]] ;;',
  "        certbot)",
  '          if [[ -n "${CERTBOT_LOCKED:-}" && ! -f "$WORK/certbot-locked" ]]; then touch "$WORK/certbot-locked"; echo "Another instance of Certbot is already running." >&2; exit 1; fi',
  '          if [[ -n "${CERTBOT_FAIL:-}" ]]; then echo "Error: too many certificates (5) already issued for this exact set of identifiers in the last 168h0m0s" >&2; exit 1; fi',
  '          mkdir -p "$WORK/letsencrypt/live/$name" "$WORK/letsencrypt/renewal"',
  '          touch "$WORK/letsencrypt/live/$name/fullchain.pem"',
  '          if [[ ! -f "$WORK/letsencrypt/renewal/$name.conf" ]]; then printf "version = 5.8.0\\n[renewalparams]\\n" > "$WORK/letsencrypt/renewal/$name.conf"; fi ;;',
  '        sh) sh -c "${last//\\/etc\\/letsencrypt/$WORK/letsencrypt}" ;;',
  "      esac",
  "      exit",
  "    fi",
  '    echo "run image=${APP_IMAGE:-}" >> "$WORK/docker.log"',
  '    if [[ -n "${RELEASE_FAIL:-}" ]]; then echo "django.db.utils.OperationalError: no such table"; exit 3; fi ;;',
  '  "compose exec")',
  "    cat > /dev/null",
  '    if [[ "$project" != opscrew-edge && "$4" != app-proxy && "$4" != kamal-proxy ]]; then',
  '      if grep -qxF "${*:5}" "$WORK/failing"; then echo "setup output for ${*:5}"; exit 1; fi',
  "      exit 0",
  "    fi",
  '    if [[ "$4" == caddy ]]; then',
  '      if [[ -n "${CADDY_RELOAD_FAIL:-}" ]]; then echo "Error: ambiguous site definition: :80" >&2; exit 1; fi',
  "      exit 0",
  "    fi",
  // nginx's reloads are counted; from the NGINX_RELOAD_FAIL-th on, nginx -t refuses the site.
  '    if [[ "$4" == nginx ]]; then',
  '      n=$(( $(cat "$WORK/nginx-reloads" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$WORK/nginx-reloads"',
  '      if (( ${NGINX_RELOAD_FAIL:-0} > 0 && n >= ${NGINX_RELOAD_FAIL:-0} )); then echo "nginx: [emerg] cannot load certificate" >&2; exit 1; fi',
  "      exit 0",
  "    fi",
  // Legacy shared kamal-proxy cleanup after per-app switch never drops the app's own route.
  '    if [[ "$project" == opscrew-edge && "$6" == remove ]]; then exit 0; fi',
  // kamal-proxy list reports routes currently registered on this proxy (omit on UPGRADE_0212 for app-proxy).
  '    if [[ "$6" == list ]]; then',
  '      if [[ "$project" != opscrew-edge && -n "${UPGRADE_0212:-}" ]]; then exit 0; fi',
  '      if [[ -d "$WORK/routes" ]]; then ls "$WORK/routes" 2> /dev/null || true; fi',
  "      exit 0",
  "    fi",
  // kamal-proxy's pause and resume of a service it has (a route), which $WORK/paused/<service> marks.
  '    if [[ "$6" == pause || "$6" == resume ]]; then',
  '      if [[ ! -f "$WORK/routes/$7" ]]; then echo "Error: service not found" >&2; exit 1; fi',
  '      mkdir -p "$WORK/paused"',
  '      if [[ "$6" == pause ]]; then touch "$WORK/paused/$7"; else rm -f "$WORK/paused/$7"; fi',
  "      exit 0",
  "    fi",
  '    target=""; prev=""; for arg in "$@"; do [[ "$prev" == --target ]] && target="$arg"; prev="$arg"; done',
  '    image="$(cat "$WORK"/containers-* | awk -v n="${target%:*}" \'$2 == n { print $3 }\')"',
  '    status="$(cat "$WORK"/containers-* | awk -v n="${target%:*}" \'$2 == n { print $4 }\')"',
  '    values="$(cat "$WORK"/containers-* | awk -v n="${target%:*}" \'$2 == n { print $5 }\')"',
  '    if [[ "$status" != running || " ${UNHEALTHY:-} " == *" $image "* || ( -n "$values" && " ${UNHEALTHY:-} " == *" $values "* ) ]]; then',
  '      echo "Error: target failed to become healthy within configured timeout (60s)" >&2; exit 1',
  "    fi",
  '    mkdir -p "$WORK/routes"; echo "$target" > "$WORK/routes/$7" ;;',
  '  "inspect --format")',
  '    if [[ "${@: -1}" == p* ]]; then',
  '      cat "$WORK"/processes-* | awk -v id="${@: -1}" -v f="$3" \'$1 == id { print (f == "{{.RestartCount}}" ? $5 : $4 ":" $5) }\'',
  '    else cat "$WORK"/containers-* | awk -v id="${@: -1}" \'$1 == id { print "/" $2 }\' | grep .; fi ;;',
  // A container's last lines: one on stdout and one on stderr, which name it.
  '  "logs --timestamps")',
  '    echo "2026-10-31T10:00:00.000000000Z copy-line out of ${@: -1}"',
  '    echo "2026-10-31T10:00:01.000000000Z copy-line err of ${@: -1}" >&2 ;;',
  "  *)",
  '    if [[ "$1" == rm ]]; then grep -v "^${@: -1} " "$state" > "$state.tmp" || true; mv "$state.tmp" "$state"; fi ;;',
  "esac",
].join("\n");

/**
 * The fake `sleep`: returns at once; meanwhile the services in CRASH restart (`worker/2`: only the
 * second container of `worker`), and those in STOP exit.
 */
const FAKE_SLEEP = [
  "#!/usr/bin/env bash",
  'echo "sleep $*" >> "$WORK/docker.log"',
  'processes="$WORK/processes-$(basename "$PWD")"',
  'touch "$processes"',
  'awk -v crash=" ${CRASH:-} " -v stop=" ${STOP:-} " \'{',
  "  k[$2]++",
  '  if (index(crash, " " $2 " ") || index(crash, " " $2 "/" k[$2] " ")) $5 = $5 + 1',
  '  if (index(stop, " " $2 " ")) $4 = "exited"',
  "  print",
  '}\' "$processes" > "$processes.tmp" && mv "$processes.tmp" "$processes"',
].join("\n");

/** The fake `flock`: the server's lock around the shared edge, logged. */
const FAKE_FLOCK = ["#!/usr/bin/env bash", 'echo "flock $*" >> "$WORK/flock.log"'].join("\n");

let work = "";

function bashWorks(): boolean {
  const dir = mkdtempSync(join(tmpdir(), "opscrew-bash-")).replaceAll("\\", "/");
  try {
    const probe = spawnSync("bash", ["-c", 'cd "$WORK" && sh -c "echo ok"'], {
      env: { ...process.env, WORK: dir },
      encoding: "utf8",
    });
    return probe.status === 0 && probe.stdout.trim() === "ok";
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const hasBash = bashWorks();

/**
 * Runs a step's script on the runner, in the app's repository (`repos/<app>`, default `shop`), from
 * a file as GitHub Actions does: `bash -c` cuts a here-document over 8 KiB short (bash 5.2 on
 * MSYS), and the server script of an nginx deploy is longer.
 */
function run(script: string, env: Record<string, string | undefined> = {}, app = "shop") {
  const file = join(work, "step.sh");
  writeFileSync(file, `${PRELUDE}\n${script}`);
  const result = spawnSync("bash", [file], {
    cwd: join(work, "repos", app),
    env: {
      ...process.env,
      WORK: work,
      HOST: "203.0.113.10",
      IMAGE: NEW,
      GITHUB_ACTOR: "octocat",
      GITHUB_OUTPUT: `${work}/output`,
      GITHUB_STEP_SUMMARY: `${work}/summary`,
      RUNNER_TEMP: `${work}/tmp`,
      REGISTRY_TOKEN: "registry-token-placeholder",
      GITHUB_RUN_ID: "4242",
      GITHUB_RUN_ATTEMPT: "1",
      PROCESSES: "worker beat cron",
      // A push's, which the workflow gives every start and rollback step.
      MODE: "deploy",
      // The start step's and the upload's outcomes, which the workflow gives the rollback step.
      STARTED: "failure",
      UPLOAD: "success",
      ...env,
    },
    encoding: "utf8",
  });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

/**
 * Runs `script` as sshd does for a pipeline's `ssh … sh -s -- <image> deploy`, on `shell`, with its
 * output in a pipe whose reader the fake `docker` ends at its first call with CLOSE_AT in it. Returns
 * what was read until then.
 */
function runLost(shell: string, script: string, env: Record<string, string>): string {
  writeFileSync(join(work, "sent.sh"), `${script.replaceAll("/srv/", `${work}/srv/`)}\n`);
  const lines = [
    'export PATH="$WORK/bin:$PATH"',
    'rm -f "$WORK/said.pipe"; mkfifo "$WORK/said.pipe"',
    'cat "$WORK/said.pipe" > "$WORK/said" &',
    'echo "$!" > "$WORK/reader"',
    `${shell} -s -- "$IMAGE" deploy < "$WORK/sent.sh" > "$WORK/said.pipe" 2>&1`,
  ];
  spawnSync("bash", ["-c", lines.join("\n")], {
    cwd: work,
    env: { ...process.env, WORK: work, IMAGE: NEW, PROCESSES: "worker beat cron", ...env },
    encoding: "utf8",
    timeout: 60_000,
  });
  expect(existsSync(join(work, "reader")), "the reader ended").toBe(false);
  return file("said");
}

/** The servers' shells: Debian's and Ubuntu's, and Alpine's. GitHub has both; else those there are. */
const SERVER_SHELLS = ["dash", "busybox sh"].filter(
  (shell) =>
    process.env.GITHUB_ACTIONS !== undefined ||
    (process.platform === "linux" &&
      spawnSync("sh", ["-c", `${shell} -c true`], { stdio: "ignore" }).status === 0),
);

/** `p`'s files in opscrew/runtime as provision renders them, the edge's stamped `version`. */
function runtimeFiles(p: DeployPlan, version = EDGE_VERSION): Record<string, string> {
  const stamp = (text: string) =>
    text.replace(`\n${EDGE_VERSION_KEY}: ${EDGE_VERSION}\n`, `\n${EDGE_VERSION_KEY}: ${version}\n`);
  return Object.fromEntries(
    [renderCompose(p), ...renderRuntimeFiles(p), ...renderEdgeSite(p, ctx)].map((f) => [
      f.path.replace(/^opscrew\/runtime\//, ""),
      stamp(f.content),
    ]),
  );
}
function writeAll(dir: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
}
/** The app's repository with `p`'s runtime files, which the upload copies. */
const repo = (p: DeployPlan, version = EDGE_VERSION) =>
  writeAll(join(work, "repos", p.app.name, "opscrew", "runtime"), runtimeFiles(p, version));
/** `p`'s runtime files in its folder on the server, as the upload leaves them. */
const uploaded = (p: DeployPlan, version = EDGE_VERSION) =>
  writeAll(join(work, "srv", "apps", p.app.name), runtimeFiles(p, version));

const appFile = (name: string, app = "shop") => join(work, "srv", "apps", app, name);
const read = (name: string, app = "shop") =>
  existsSync(appFile(name, app)) ? readFileSync(appFile(name, app), "utf8").trim() : undefined;
const file = (name: string) =>
  existsSync(join(work, name)) ? readFileSync(join(work, name), "utf8").trim() : "";
/** `.env` files with the given images, and the app containers running `running`. */
const server = (files: Record<string, string>, running: readonly string[] = []) => {
  for (const [name, image] of Object.entries(files)) {
    writeFileSync(appFile(name), `APP_IMAGE=${image}\n`);
  }
  writeFileSync(
    join(work, "containers-shop"),
    running.map((image, i) => `c${90 + i} shop-app-${90 + i} ${image} running\n`).join(""),
  );
};
/** The images of the app's containers that exist. */
const containers = (app = "shop") =>
  file(`containers-${app}`)
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split(" ")[2]);
/** The values (app.env's first line, `-` for none) each of the app's containers was created with. */
const containerValues = (app = "shop") =>
  file(`containers-${app}`)
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split(" ")[4]);
/** The image of the container kamal-proxy sends the app's traffic to. */
const routed = (app = "shop") => {
  const name = file(`routes/${app}`).split(":")[0];
  return file(`containers-${app}`)
    .split("\n")
    .find((line) => line.split(" ")[1] === name)
    ?.split(" ")[2];
};
const resetCalls = () => {
  for (const log of ["ssh-count", "docker.log", "projects.log"]) {
    rmSync(join(work, log), { force: true });
  }
};
const dockerCalls = () => file("docker.log");
/** The image each worker and cron container runs, by service. */
const processImages = () =>
  Object.fromEntries(
    file("processes-shop")
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split(" ").slice(1, 3)),
  );
/** The status of each worker and cron container, by service. */
const processStatus = () =>
  Object.fromEntries(
    file("processes-shop")
      .split("\n")
      .filter(Boolean)
      .map((line) => [line.split(" ")[1], line.split(" ")[3]]),
  );
/** The workers and cron of an earlier deploy (`services`, default all three), running `image`. */
const runningProcesses = (image: string, services = ["worker", "beat", "cron"]) =>
  writeFileSync(
    join(work, "processes-shop"),
    services.map((s, i) => `p${80 + i} ${s} ${image} running 0\n`).join(""),
  );

// Each test runs bash several times; on Windows (Git Bash) under a parallel `pnpm check` that
// can take longer than the default 5 seconds.
/** A new fake server and runner in a new `work` folder; the previous one is removed. */
function setUp(): void {
  if (work !== "") rmSync(work, { recursive: true, force: true });
  work = mkdtempSync(join(tmpdir(), "opscrew-rollback-")).replaceAll("\\", "/");
  for (const dir of ["repos/shop", "srv/edge", "tmp"]) {
    mkdirSync(join(work, dir), { recursive: true });
  }
  fakeBin(work, { docker: FAKE_DOCKER, sleep: FAKE_SLEEP, flock: FAKE_FLOCK });
  // The server after an upload: the app's folder with its runtime files and the edge's.
  uploaded(plan);
}

/**
 * The start step without the server script's `$2`, as provision's first deploy and this
 * computer's `applyLocal` run the switch.
 */
function withoutMode(start: string): string {
  const script = start.replace(' -s -- "$IMAGE" "$MODE" <', ' -s -- "$IMAGE" <');
  expect(script).not.toBe(start);
  return script;
}

describe.skipIf(!hasBash)("deploy start and rollback scripts", { timeout: 300_000 }, () => {
  beforeEach(setUp);
  afterEach(() => {
    rmSync(work, { recursive: true, force: true });
    work = "";
  });

  describe("rolling", () => {
    it("starts a second copy, routes to it once healthy, then removes the old one", () => {
      server({ ".env": OLD, ".env.previous": OLDER }, [OLD]);
      const start = run(rolling.start);
      expect(start.status, start.output).toBe(0);
      expect(containers()).toEqual([NEW]);
      expect(routed()).toBe(NEW);
      expect(file("routes/shop")).toBe("shop-app-1:3000");
      expect(read(".env")).toBe(`APP_IMAGE=${NEW}`);
      expect(read(".env.previous")).toBe(`APP_IMAGE=${OLD}`);
      expect(file("output")).toBe(`previous=${OLD}`);
      const calls = dockerCalls();
      expect(calls).toContain(
        "docker compose up -d --no-deps --no-recreate --remove-orphans --scale app=2 app",
      );
      // The app is its own per-app kamal-proxy service named after it (no hostname before a domain).
      expect(file("projects.log")).toContain(
        "shop exec -T app-proxy kamal-proxy deploy shop --target shop-app-1:3000 --health-check-path /api/health --deploy-timeout 60s --drain-timeout 30s --target-timeout 300s",
      );
      // The old copy goes only after the switch, with a graceful stop.
      expect(calls.indexOf("kamal-proxy deploy")).toBeLessThan(calls.indexOf("docker stop c90"));
      expect(calls).toContain("docker rm c90");
      expect(calls).toContain("docker logout ghcr.io");
      // No pause: the old copy serves until the new one takes traffic. Only a rollback that
      // changes the database holds requests (snapshots.test.ts), so an app without one has no
      // pause in its scripts at all.
      expect(file("projects.log")).not.toMatch(/kamal-proxy (pause|resume)/);
      expect(rolling.start).toContain("trap 'docker logout ghcr.io > /dev/null 2>&1' EXIT");
      const plain = scripts(
        withBuild(DeployPlanSchema.parse({ ...plan, services: [] }), "buildpacks"),
      );
      for (const script of [plain.start, plain.rollback]) {
        expect(script).not.toMatch(/kamal-proxy (pause|resume)/);
        // Besides those of a closed app, which are set only while it is closed.
        expect(script.match(/^trap /gm) ?? []).toHaveLength(script === plain.start ? 1 : 0);
      }
    });

    it("removes every old copy, also one a broken run left behind", () => {
      server({ ".env": OLD }, [OLDER, OLD]);
      const start = run(rolling.start);
      expect(start.status, start.output).toBe(0);
      expect(dockerCalls()).toContain("--scale app=3 app");
      expect(containers()).toEqual([NEW]);
      expect(routed()).toBe(NEW);
      expect(dockerCalls()).toContain("docker stop c90");
      expect(dockerCalls()).toContain("docker stop c91");
    });

    it("removes a new copy that never becomes healthy; the old one keeps serving", () => {
      server({ ".env": OLD }, [OLD]);
      mkdirSync(join(work, "routes"));
      writeFileSync(join(work, "routes", "shop"), "shop-app-90:3000\n");
      const start = run(rolling.start, { UNHEALTHY: NEW });
      expect(start.status).toBe(1);
      expect(containers()).toEqual([OLD]);
      expect(routed()).toBe(OLD);
      expect(read(".env")).toBe(`APP_IMAGE=${OLD}`);
      expect(start.output).toContain(
        "::error::The new version did not pass its health check (GET /api/health on port 3000) within 60 seconds, so OpsCrew removed it. It received no traffic: the previous version keeps serving.",
      );
      expect(start.output).toContain(
        "It was built with Buildpacks (app.build.builder: buildpacks in opscrew/plan.yaml)",
      );
      expect(start.output).not.toContain("203.0.113.10");
      expect(dockerCalls()).toContain("docker rm -f c1");

      resetCalls();
      const rollback = run(rolling.rollback);
      expect(rollback.status).toBe(1);
      expect(rollback.output).toContain("before the new version took traffic");
      expect(dockerCalls()).toBe("");
    });

    it("switches back to the previous version when the new one fails the health check after the switch", () => {
      server({ ".env": OLD, ".env.previous": OLDER }, [OLD]);
      expect(run(rolling.start).status).toBe(0);

      resetCalls();
      const rollback = run(rolling.rollback);
      expect(rollback.status).toBe(1);
      expect(rollback.output).toContain("restored the previous version");
      expect(containers()).toEqual([OLD]);
      expect(routed()).toBe(OLD);
      expect(read(".env")).toBe(`APP_IMAGE=${OLD}`);
      expect(read(".env.previous")).toBeUndefined();
      expect(dockerCalls()).not.toContain("compose pull");
    });

    it("reports when the previous version does not come back either", () => {
      server({ ".env": OLD }, [OLD]);
      expect(run(rolling.start).status).toBe(0);
      resetCalls();
      const rollback = run(rolling.rollback, { UNHEALTHY: OLD });
      expect(rollback.status).toBe(1);
      expect(rollback.output).toContain(
        "The previous version did not pass its health check either",
      );
      expect(rollback.output).toContain("could not restore the previous version");
      expect(containers()).toEqual([NEW]);
      expect(routed()).toBe(NEW);
    });

    it("registers the first copy on the first deploy", () => {
      const start = run(rolling.start);
      expect(start.status, start.output).toBe(0);
      expect(containers()).toEqual([NEW]);
      expect(routed()).toBe(NEW);
      expect(dockerCalls()).toContain("--scale app=1 app");
      expect(file("output")).toBe("previous=");
      resetCalls();
      const rollback = run(rolling.rollback);
      expect(rollback.output).toContain("no earlier version");
      expect(read(".env")).toBe(`APP_IMAGE=${NEW}`);
    });

    it("starts the steady services only before the switch, never restarting them after it", () => {
      server({ ".env": OLD }, [OLD]);
      expect(run(rolling.start).status).toBe(0);
      const calls = dockerCalls().split("\n");
      const ups = calls.filter((c) => c.startsWith("docker compose up"));
      expect(ups).toEqual([
        "docker compose up -d --no-deps --wait db",
        "docker compose up -d --no-deps app-proxy",
        "docker compose up -d --no-deps --no-recreate --remove-orphans --scale app=2 app",
      ]);
    });
  });

  describe("while the app is closed for maintenance (107)", () => {
    const REFUSE = "shop exec -T app-proxy kamal-proxy stop shop --drain-timeout 30s";
    const NOTICE = "opscrew-closed: shop is closed for maintenance and stays closed";
    const close = () => {
      server({ ".env": OLD }, [OLD]);
      mkdirSync(join(work, "routes"));
      writeFileSync(join(work, "routes", "shop"), "shop-app-90:3000\n");
      writeFileSync(appFile(".maintenance"), "{}\n");
    };
    /** kamal-proxy refuses requests again and the web stops, after everything else the script did. */
    const expectStaysClosed = () => {
      const calls = file("projects.log").split("\n");
      const refused = calls.lastIndexOf(REFUSE);
      expect(refused).toBeGreaterThan(-1);
      expect(refused).toBeGreaterThan(
        calls.findLastIndex((call) => call.includes("kamal-proxy deploy shop")),
      );
      expect(calls.findLastIndex((call) => /^shop stop app( |$)/.test(call))).toBeGreaterThan(
        refused,
      );
      expect(file("projects.log")).not.toMatch(/kamal-proxy (pause|resume)/);
      expect(read(".maintenance")).toBe("{}");
    };

    it.each([
      ["rolling", rolling],
      ["recreate", recreate],
    ] as const)("a %s deploy checks the new version and stays closed", (_strategy, steps) => {
      close();
      const start = run(steps.start);
      expect(start.status, start.output).toBe(0);
      expect(start.output).toContain(NOTICE);
      expect(start.output).toContain("Open it with `opscrew maintenance off`.");
      expect(read(".env")).toBe(`APP_IMAGE=${NEW}`);
      expect(routed()).toBe(NEW);
      // The run leaves out its check from outside, which would get the page.
      expect(file("output")).toContain("closed=true");
      expect(file("summary")).toContain(NOTICE);
      expectStaysClosed();
    });

    it.each([
      ["rolling", rolling],
      ["recreate", recreate],
    ] as const)(
      "a %s deploy of an unhealthy version fails, and nothing opens",
      (_strategy, steps) => {
        close();
        const start = run(steps.start, { UNHEALTHY: NEW });
        expect(start.status).toBe(1);
        expect(start.output).toContain("::error::The new version did not pass its health check");
        expect(file("projects.log")).toMatch(/^shop stop app( |$)/m);
        expect(file("projects.log")).not.toMatch(/kamal-proxy (pause|resume)/);
        expect(read(".maintenance")).toBe("{}");
      },
    );

    it.each([
      ["rolling", rolling],
      ["recreate", recreate],
    ] as const)("a %s rollback goes back a version and stays closed", (_strategy, steps) => {
      close();
      expect(run(steps.start).status).toBe(0);
      resetCalls();
      const rollback = run(steps.rollback);
      expect(rollback.output).toContain("restored the previous version");
      expect(read(".env")).toBe(`APP_IMAGE=${OLD}`);
      expectStaysClosed();
    });

    it("creates the workers and cron on the new version, and starts none", () => {
      close();
      uploaded(components);
      const start = run(withWorkers.start);
      expect(start.status, start.output).toBe(0);
      const calls = file("projects.log").split("\n");
      expect(calls).toContain("shop up --no-start --no-deps worker beat cron");
      expect(calls.filter((call) => /^shop up -d .*\b(worker|beat|cron)\b/.test(call))).toEqual([]);
      expectStaysClosed();
    });
  });

  describe("recreate", () => {
    const PAUSE =
      "shop exec -T app-proxy kamal-proxy pause shop --drain-timeout 30s --max-pause 90s";
    const RESUME = "shop exec -T app-proxy kamal-proxy resume shop";
    const RESUME_TRAP =
      "if ! [ -f .maintenance ]; then docker compose exec -T app-proxy kamal-proxy resume shop < /dev/null > /dev/null 2>&1 || true; edge exec -T kamal-proxy kamal-proxy resume shop < /dev/null > /dev/null 2>&1 || true; fi";
    /** Then a closed app's web stops again, however the script ends. */
    const CLOSED_TRAP =
      "if [ -f .maintenance ]; then docker compose stop app > /dev/null 2>&1 || true; fi";
    /** Whether kamal-proxy holds the app's requests (the fake's mark). */
    const paused = () => existsSync(join(work, "paused", "shop"));
    /** The running version of the app, with its service on kamal-proxy. */
    const deployed = () => {
      server({ ".env": OLD }, [OLD]);
      mkdirSync(join(work, "routes"));
      writeFileSync(join(work, "routes", "shop"), "shop-app-90:3000\n");
    };
    const log = () => file("projects.log").split("\n");
    const at = (prefix: string) => log().findIndex((line) => line.startsWith(prefix));
    const lastAt = (prefix: string) => log().findLastIndex((line) => line.startsWith(prefix));

    it("replaces the container, then routes to it", () => {
      deployed();
      const start = run(recreate.start);
      expect(start.status, start.output).toBe(0);
      expect(containers()).toEqual([NEW]);
      expect(routed()).toBe(NEW);
      expect(dockerCalls()).toContain("docker compose up -d --no-deps --remove-orphans app");
      expect(dockerCalls()).not.toContain("--scale");
      expect(read(".env")).toBe(`APP_IMAGE=${NEW}`);
    });

    it("holds the app's requests on kamal-proxy while it replaces the container", () => {
      deployed();
      const start = run(recreate.start);
      expect(start.status, start.output).toBe(0);
      // Pause (drain, then hold), replace, deploy the new copy, resume.
      expect(at(PAUSE)).toBeGreaterThan(-1);
      expect(at(PAUSE)).toBeLessThan(at("shop up -d --no-deps --remove-orphans app"));
      expect(at("shop up -d --no-deps --remove-orphans app")).toBeLessThan(
        at("shop exec -T app-proxy kamal-proxy deploy shop "),
      );
      expect(at("shop exec -T app-proxy kamal-proxy deploy shop ")).toBeLessThan(at(RESUME));
      expect(paused()).toBe(false);
      // The EXIT trap resumes once more and keeps the registry logout.
      expect(recreate.start).toContain(
        `trap '${RESUME_TRAP}; ${CLOSED_TRAP}; docker logout ghcr.io > /dev/null 2>&1' EXIT`,
      );
      expect(dockerCalls().split("\n").slice(-2)).toEqual([
        expect.stringMatching(/ exec -T (app-proxy|kamal-proxy) kamal-proxy resume shop$/),
        "docker logout ghcr.io",
      ]);
    });

    it("lifts the pause when the new copy fails its health check", () => {
      deployed();
      const start = run(recreate.start, { UNHEALTHY: NEW });
      expect(start.status).toBe(1);
      expect(start.output).toContain("::error::The new version did not pass its health check");
      expect(paused()).toBe(false);
      expect(lastAt(RESUME)).toBeGreaterThan(at("shop exec -T app-proxy kamal-proxy deploy"));
      expect(dockerCalls()).toContain("docker logout ghcr.io");
    });

    it("lifts the pause when a command after it fails", () => {
      deployed();
      const start = run(recreate.start, { APP_UP_FAIL: "1" });
      expect(start.status).not.toBe(0);
      expect(at(PAUSE)).toBeGreaterThan(-1);
      expect(paused()).toBe(false);
      expect(lastAt(RESUME)).toBeGreaterThan(at(PAUSE));
      expect(dockerCalls()).toContain("docker logout ghcr.io");
    });

    it("keeps the running container and route intact when recreate's edge reload fails", () => {
      deployed();
      const start = run(recreate.start, { CADDY_RELOAD_FAIL: "1" });
      expect(start.status).not.toBe(0);
      expect(containers()).toEqual([OLD]);
      expect(routed()).toBe(OLD);
      expect(read(".env")).toBe(`APP_IMAGE=${OLD}`);
      expect(paused()).toBe(false);
    });

    it("defers install_edge until after kamal-proxy deploy during a 0.2.12 -> 0.2.13 recreate upgrade so requests are held, not 404'd", () => {
      deployed();
      const start = run(recreate.start, { UPGRADE_0212: "1" });
      expect(start.status, start.output).toBe(0);
      expect(at(PAUSE)).toBeLessThan(at("shop exec -T app-proxy kamal-proxy deploy shop "));
      expect(at("shop exec -T app-proxy kamal-proxy deploy shop ")).toBeLessThan(
        at("opscrew-edge exec -T caddy curl"),
      );
      expect(at("opscrew-edge exec -T caddy curl")).toBeLessThan(at(RESUME));
      expect(containers()).toEqual([NEW]);
      expect(routed()).toBe(NEW);
      expect(paused()).toBe(false);
    });

    it("deploys the first version although kamal-proxy has no service to pause yet", () => {
      const start = run(recreate.start);
      expect(start.status, start.output).toBe(0);
      expect(at(PAUSE)).toBeGreaterThan(-1);
      expect(containers()).toEqual([NEW]);
      expect(routed()).toBe(NEW);
      expect(paused()).toBe(false);
      expect(start.output).not.toContain("service not found");
    });

    it("holds requests during the rollback's own recreate, printing only its outcome", () => {
      deployed();
      expect(run(recreate.start).status).toBe(0);
      resetCalls();
      const rollback = run(recreate.rollback);
      // `restored` alone on stdout: the resume prints nothing there.
      expect(rollback.output).toContain("restored the previous version");
      expect(routed()).toBe(OLD);
      expect(at(PAUSE)).toBeLessThan(at("shop up -d --no-deps --remove-orphans app"));
      expect(at("shop exec -T app-proxy kamal-proxy deploy shop ")).toBeLessThan(at(RESUME));
      expect(paused()).toBe(false);
      expect(recreate.rollback).toContain(`trap '${RESUME_TRAP}; ${CLOSED_TRAP}' EXIT`);
    });

    it("lifts the pause when the rollback's previous version fails its health check too", () => {
      deployed();
      expect(run(recreate.start).status).toBe(0);
      resetCalls();
      const rollback = run(recreate.rollback, { UNHEALTHY: OLD });
      expect(rollback.output).toContain(
        "The previous version did not pass its health check either",
      );
      expect(rollback.output).toContain("could not restore the previous version");
      expect(paused()).toBe(false);
      expect(lastAt(RESUME)).toBeGreaterThan(at(PAUSE));
    });

    it("gives the health message and the builder hint when the new copy exits at once", () => {
      server({ ".env": OLD }, [OLD]);
      const start = run(recreate.start, { EXITED: NEW });
      expect(start.status).toBe(1);
      expect(start.output).toContain("::error::The new version did not pass its health check");
      expect(start.output).toContain("It was built with Railpack (app.build.builder: railpack");
      expect(containers()).toEqual([]);
    });

    it("restores the previous version when the new one never becomes healthy", () => {
      server({ ".env": OLD }, [OLD]);
      const start = run(recreate.start, { UNHEALTHY: NEW });
      expect(start.status).toBe(1);
      expect(start.output).toContain(
        "within 60 seconds, so OpsCrew removed it. The app is down until OpsCrew puts the previous version back. Its last lines are kept on the server: `opscrew logs --failed`. Check that",
      );
      expect(start.output).toContain("It was built with Railpack (app.build.builder: railpack");
      expect(containers()).toEqual([]);

      resetCalls();
      const rollback = run(recreate.rollback);
      expect(rollback.output).toContain("restored the previous version");
      expect(containers()).toEqual([OLD]);
      expect(routed()).toBe(OLD);
      expect(read(".env")).toBe(`APP_IMAGE=${OLD}`);
    });
  });

  describe("a rollout of new values (FR-7713): the rollback puts the previous app.env back", () => {
    const INFO = "LOG_LEVEL=info";
    const DEBUG = "LOG_LEVEL=debug";
    /** OLD serving with INFO, which an earlier deploy wrote; then this run's upload of DEBUG. */
    const deployedWithInfo = (steps: ReturnType<typeof scripts>) => {
      server({ ".env": OLD }, []);
      writeFileSync(appFile("app.env"), `${INFO}\n`);
      writeFileSync(join(work, "containers-shop"), `c90 shop-app-90 ${OLD} running ${INFO}\n`);
      mkdirSync(join(work, "routes"));
      writeFileSync(join(work, "routes", "shop"), "shop-app-90:3000\n");
      const upload = run(steps.upload, { OPSCREW_APP_ENV: DEBUG });
      expect(upload.status, upload.output).toBe(0);
      expect(read("app.env")).toBe(DEBUG);
    };
    /** The app serves OLD with the values it had, and app.env holds them again. */
    const backOnInfo = () => {
      expect(read("app.env")).toBe(INFO);
      expect(containers()).toEqual([OLD]);
      expect(containerValues()).toEqual([INFO]);
      expect(routed()).toBe(OLD);
    };

    it("rolling, the running image: a copy with the new values that fails its health check never takes traffic", () => {
      deployedWithInfo(rolling);
      const start = run(rolling.start, { IMAGE: OLD, UNHEALTHY: DEBUG });
      expect(start.status).toBe(1);
      expect(containerValues()).toEqual([INFO]);

      resetCalls();
      const rollback = run(rolling.rollback, { IMAGE: OLD });
      expect(rollback.output).toContain("before the new version took traffic");
      expect(rollback.output).not.toContain("no earlier version");
      backOnInfo();
    });

    it("recreate, the running image: the containers with the new values go, and the old values come back", () => {
      deployedWithInfo(recreate);
      const start = run(recreate.start, { IMAGE: OLD, UNHEALTHY: DEBUG });
      expect(start.status).toBe(1);
      expect(containers()).toEqual([]);

      resetCalls();
      const rollback = run(recreate.rollback, { IMAGE: OLD });
      expect(rollback.output).toContain("restored the previous version");
      expect(rollback.output).not.toContain("no earlier version");
      backOnInfo();
    });

    it("the running image, after the switch (the check from outside failed): the old values come back", () => {
      for (const scripts of [rolling, recreate]) {
        setUp();
        deployedWithInfo(scripts);
        const start = run(scripts.start, { IMAGE: OLD });
        expect(start.status, start.output).toBe(0);
        expect(containerValues()).toEqual([DEBUG]);

        resetCalls();
        const rollback = run(scripts.rollback, { IMAGE: OLD });
        expect(rollback.output).toContain("restored the previous version");
        backOnInfo();
      }
    });

    it("a full deploy that fails ends with the previous app.env", () => {
      for (const scripts of [rolling, recreate]) {
        setUp();
        deployedWithInfo(scripts);
        expect(run(scripts.start, { UNHEALTHY: NEW }).status).toBe(1);

        resetCalls();
        const rollback = run(scripts.rollback);
        expect(rollback.output).toMatch(
          /before the new version took traffic|restored the previous version/,
        );
        backOnInfo();
      }
    });

    it("GitLab's rollback pipeline (the start script in rollback mode) never restores a stale app.env.previous", () => {
      const gitlab = DeployPlanSchema.parse({
        ...plan,
        cicd: { ...plan.cicd, provider: "gitlab-ci", registry: "gitlab-registry" },
      });
      const docs = parseAllDocuments(renderGitLabPipeline(gitlab, ctx).content);
      const jobs = docs[docs.length - 1]?.toJS() as Record<string, { script?: string[] }>;
      const rollbackJob = (jobs.rollback?.script ?? []).join("\n");
      expect(rollbackJob).toContain('sh -s -- "$TARGET_IMAGE" rollback');

      const image = "registry.gitlab.com/acme/shop";
      const running = `${image}@sha256:${"a".repeat(64)}`;
      const target = `sha256:${"9".repeat(64)}`;
      server({ ".env": running }, [running]);
      // What an earlier GitHub Actions deploy of the server left: the values from before it.
      writeFileSync(appFile("app.env"), `${INFO}\n`);
      writeFileSync(appFile("app.env.previous"), "LOG_LEVEL=stale\n");
      const result = run(rollbackJob, {
        HOME: work,
        OPSCREW_HOST: "203.0.113.10",
        OPSCREW_SSH_PRIVATE_KEY: "key",
        OPSCREW_SSH_KNOWN_HOSTS: "known",
        OPSCREW_APP_ENV: DEBUG,
        CI_REGISTRY: "registry.gitlab.com",
        CI_REGISTRY_IMAGE: image,
        CI_REGISTRY_USER: "gitlab-ci-token",
        CI_JOB_TOKEN: "job-token-placeholder",
        OPSCREW_ROLLBACK_TO: target,
      });
      expect(result.status, result.output).toBe(0);
      expect(containers()).toEqual([`${image}@${target}`]);
      // The pipeline's own values; the upload replaced the stale copy with the running ones.
      expect(read("app.env")).toBe(DEBUG);
      expect(containerValues()).toEqual([DEBUG]);
      expect(read("app.env.previous")).toBe(INFO);
    });

    it("the running image with the same values has still nothing to go back to", () => {
      server({ ".env": OLD }, []);
      writeFileSync(appFile("app.env"), `${INFO}\n`);
      writeFileSync(join(work, "containers-shop"), `c90 shop-app-90 ${OLD} running ${INFO}\n`);
      expect(run(recreate.upload, { OPSCREW_APP_ENV: INFO }).status).toBe(0);
      expect(run(recreate.start, { IMAGE: OLD, UNHEALTHY: INFO }).status).toBe(1);

      resetCalls();
      const rollback = run(recreate.rollback, { IMAGE: OLD });
      expect(rollback.output).toContain("no earlier version");
      expect(read("app.env")).toBe(INFO);
    });

    /** What the last deploy, which finished, left beside its `.env`: the version before it, and the marker of its switch. */
    const earlierDeployFinished = () => {
      writeFileSync(appFile(".env.previous"), `APP_IMAGE=${OLDER}\n`);
      writeFileSync(appFile(".start.switched"), "");
    };
    /** The rollback after a start that never switched: nothing changed but app.env, which is INFO again. */
    const nothingWentBack = (rollback: { output: string }) => {
      expect(rollback.output).toContain("before the new version took traffic");
      expect(read(".env")).toBe(`APP_IMAGE=${OLD}`);
      // The same container, never created again.
      expect(file("containers-shop").split(" ")[0]).toBe("c90");
      backOnInfo();
    };

    it("a start step that never reached the server goes back to no version from before an earlier deploy", () => {
      earlierDeployFinished();
      deployedWithInfo(rolling);
      resetCalls();
      expect(run(rolling.start, { IMAGE: OLD, SSH_FAIL_AT: "1" }).status).not.toBe(0);

      resetCalls();
      nothingWentBack(run(rolling.rollback, { IMAGE: OLD }));
      expect(read(".env.previous")).toBe(`APP_IMAGE=${OLDER}`);
    });

    it("a start that stops before its switch never acts on an earlier deploy's marker", () => {
      // The registry login fails, or the start script refuses while deploys are paused: both after
      // the running version was saved, before the start script's own first change.
      for (const stop of ["registry login", "paused"] as const) {
        setUp();
        earlierDeployFinished();
        deployedWithInfo(recreate);
        if (stop === "paused") {
          mkdirSync(appFile(".controllers"));
          writeFileSync(appFile(".controllers/paused"), "{}\n");
        }
        resetCalls();
        const start = run(recreate.start, {
          IMAGE: OLD,
          ...(stop === "registry login" ? { DOCKER_LOGIN_FAIL: "1" } : {}),
        });
        expect(start.status).not.toBe(0);
        if (stop === "paused")
          expect(start.output).toContain("are paused after an automatic rollback");
        expect(read(".env.previous")).toBe(`APP_IMAGE=${OLD}`);

        resetCalls();
        nothingWentBack(run(recreate.rollback, { IMAGE: OLD }));
      }
    });

    it("the start script alone (as this computer's rollback runs it, with no write of app.env) never acts on an earlier run's marker", () => {
      server({ ".env": OLD }, [OLD]);
      writeFileSync(appFile(".start.switched"), "");
      mkdirSync(join(work, "routes"));
      writeFileSync(join(work, "routes", "shop"), "shop-app-90:3000\n");
      expect(run(rolling.start, { IMAGE: OLD, UNHEALTHY: OLD }).status).toBe(1);

      resetCalls();
      const rollback = run(rolling.rollback, { IMAGE: OLD });
      expect(rollback.output).toContain("before the new version took traffic");
      expect(routed()).toBe(OLD);
    });

    it("with monitoring, the masking file holds the values the app runs with again", () => {
      const monitored = scripts(withMonitoring(plan));
      const before = "GREETING=hello-from-before";
      const now = "GREETING=hello-from-the-new-run";
      for (const failed of ["before the switch", "after the switch"] as const) {
        setUp();
        server({ ".env": OLD }, []);
        writeFileSync(appFile("app.env"), `${before}\n`);
        writeFileSync(join(work, "containers-shop"), `c90 shop-app-90 ${OLD} running ${before}\n`);
        mkdirSync(join(work, "routes"));
        writeFileSync(join(work, "routes", "shop"), "shop-app-90:3000\n");
        const upload = run(monitored.upload, { OPSCREW_APP_ENV: now });
        expect(upload.status, upload.output).toBe(0);
        expect(read("mask.re")).toBe("(hello-from-the-new-run)");
        const start = run(monitored.start, {
          IMAGE: OLD,
          ...(failed === "before the switch" ? { UNHEALTHY: now } : {}),
        });
        expect(start.status, start.output).toBe(failed === "before the switch" ? 1 : 0);

        resetCalls();
        const rollback = run(monitored.rollback, { IMAGE: OLD });
        expect(rollback.output).toContain(
          failed === "before the switch"
            ? "before the new version took traffic"
            : "restored the previous version",
        );
        expect(read("app.env")).toBe(before);
        expect(read("mask.re")).toBe("(hello-from-before)");
      }
    });
  });

  it("leaves the running version alone when the server was never reached", () => {
    server({ ".env": OLD, ".env.previous": OLDER }, [OLD]);
    expect(run(rolling.start, { SSH_FAIL_AT: "1" }).status).not.toBe(0);

    resetCalls();
    const rollback = run(rolling.rollback);
    expect(rollback.status).toBe(1);
    expect(rollback.output).not.toContain("restored");
    expect(rollback.output).toContain("still runs the version it had");
    expect(read(".env")).toBe(`APP_IMAGE=${OLD}`);
    expect(dockerCalls()).toBe("");
  });

  it("leaves a later deploy's version alone when an earlier run's rollback runs again", () => {
    // A later deploy switched to OLD and left its marker; the rollback of NEW's run, run again,
    // must never take that deploy back.
    server({ ".env": OLD, ".env.previous": OLDER }, [OLD]);
    writeFileSync(appFile(".start.switched"), "");

    const rollback = run(rolling.rollback);
    expect(rollback.status).toBe(1);
    expect(rollback.output).toContain("still runs the version it had");
    expect(read(".env")).toBe(`APP_IMAGE=${OLD}`);
    expect(read(".env.previous")).toBe(`APP_IMAGE=${OLDER}`);
    expect(dockerCalls()).toBe("");
  });

  it("leaves the running version alone when the registry login fails", () => {
    server({ ".env": OLD, ".env.previous": OLDER }, [OLD]);
    expect(run(rolling.start, { DOCKER_LOGIN_FAIL: "1" }).status).not.toBe(0);
    expect(read(".env")).toBe(`APP_IMAGE=${OLD}`);
    expect(containers()).toEqual([OLD]);

    resetCalls();
    const rollback = run(rolling.rollback);
    expect(rollback.status).toBe(1);
    expect(rollback.output).not.toContain("restored");
    expect(dockerCalls()).toBe("");
  });

  it("leaves the running version alone when Compose fails to start the new one", () => {
    server({ ".env": OLD }, [OLD]);
    expect(run(rolling.start, { COMPOSE_UP_FAIL: "1" }).status).not.toBe(0);
    expect(dockerCalls()).toContain("docker logout ghcr.io");
    expect(containers()).toEqual([OLD]);

    resetCalls();
    const rollback = run(rolling.rollback);
    expect(rollback.output).toContain("still runs the version it had");
    expect(read(".env")).toBe(`APP_IMAGE=${OLD}`);
  });

  it("drops a stale saved version when there was nothing running", () => {
    server({ ".env.previous": OLDER });
    expect(run(rolling.start).status).toBe(0);
    expect(read(".env.previous")).toBeUndefined();
  });

  it("reports a running version that is not a digest as unknown", () => {
    writeFileSync(appFile(".env"), "APP_IMAGE=ghcr.io/acme/shop:latest\n");
    expect(run(rolling.start).status).toBe(0);
    expect(file("output")).toBe("previous=unknown");
  });

  it("reports an image built on this computer as no previous GHCR image, and still rolls back to it", () => {
    const local = "opscrew-local/shop:0123456789ab";
    server({ ".env": local }, [local]);
    const start = run(rolling.start);
    expect(start.status, start.output).toBe(0);
    expect(file("output")).toBe("previous=");
    expect(read(".env.previous")).toBe(`APP_IMAGE=${local}`);

    // The local image stays in this computer's Docker, so the rollback restores it.
    resetCalls();
    const rollback = run(rolling.rollback);
    expect(rollback.status).toBe(1);
    expect(rollback.output).toContain("restored the previous version");
    expect(read(".env")).toBe(`APP_IMAGE=${local}`);
    expect(containers()).toEqual([local]);
  });

  it("reports when the server cannot be reached for the rollback", () => {
    server({ ".env": NEW, ".env.previous": OLD }, [NEW]);
    const rollback = run(rolling.rollback, { SSH_FAIL_AT: "1" });
    expect(rollback.status).toBe(1);
    expect(rollback.output).toContain("could not restore");
    expect(read(".env")).toBe(`APP_IMAGE=${NEW}`);
  });

  it("runs the release command in the new image before switching to it", () => {
    server({ ".env": OLD }, [OLD]);
    const start = run(release.start);
    expect(start.status, start.output).toBe(0);
    expect(read(".env")).toBe(`APP_IMAGE=${NEW}`);
    expect(read(".env.previous")).toBe(`APP_IMAGE=${OLD}`);
    const calls = dockerCalls().split("\n");
    const at = (prefix: string) => calls.findIndex((line) => line.startsWith(prefix));
    expect(at("docker compose pull")).toBeGreaterThan(-1);
    expect(at("docker compose pull")).toBeLessThan(at("docker compose up -d --no-deps --wait"));
    expect(at("docker compose up -d --no-deps --wait")).toBeLessThan(at("docker compose run"));
    expect(at("docker compose run")).toBeLessThan(
      at("docker compose up -d --no-deps --no-recreate"),
    );
    expect(calls).toContain("docker compose run --rm --no-deps -T release");
    expect(calls).toContain(`run image=${NEW}`);
  });

  it("stops before the switch when the release command fails, keeping the running version", () => {
    server({ ".env": OLD, ".env.previous": OLDER }, [OLD]);
    const start = run(release.start, { RELEASE_FAIL: "1" });
    expect(start.status).not.toBe(0);
    // The release output can quote rows, so it stays on the server, never in the workflow log.
    expect(start.output).not.toContain("no such table");
    expect(read("release.log")).toContain("no such table");
    expect(start.output).toContain("::error::The release command");
    // What a migration that stopped partway means, and the two ways forward (FR-1912).
    expect(start.output).toContain(
      "/release.log (it can quote data from the database, so it is not printed here; opscrew/RUNBOOK.md has the SSH command). A migration that stopped partway may have applied some of its changes, and the previous version now runs with them: read release.log to see how far it got, then fix the migration and push again to deploy forward, or restore a backup taken before this deploy.",
    );
    expect(start.output).not.toContain("203.0.113.10");
    expect(read(".env")).toBe(`APP_IMAGE=${OLD}`);
    expect(dockerCalls()).not.toContain("--scale");
    expect(dockerCalls()).toContain("docker logout ghcr.io");

    resetCalls();
    const rollback = run(release.rollback);
    expect(rollback.status).toBe(1);
    expect(rollback.output).not.toContain("restored");
    expect(rollback.output).toContain("still runs the version it had");
    expect(read(".env")).toBe(`APP_IMAGE=${OLD}`);
    expect(dockerCalls()).toBe("");
  });

  describe("workers and cron", () => {
    it("deploys in order: services, release, web switch, workers and cron, then the worker check", () => {
      server({ ".env": OLD }, [OLD]);
      runningProcesses(OLD);
      const start = run(withWorkers.start);
      expect(start.status, start.output).toBe(0);
      const calls = dockerCalls().split("\n");
      const at = (prefix: string) => {
        const i = calls.findIndex((line) => line.includes(prefix));
        expect(i, prefix).toBeGreaterThan(-1);
        return i;
      };
      const order = [
        at("docker compose pull"),
        at("docker compose up -d --no-deps --wait db cache"),
        at("docker compose run --rm --no-deps -T release"),
        at("docker compose up -d --no-deps --no-recreate --remove-orphans --scale app=2 app"),
        at("exec -T app-proxy kamal-proxy deploy shop "),
        at("docker stop c90"),
        at("docker compose up -d --no-deps worker beat cron"),
        at("docker inspect --format {{.RestartCount}}"),
        at("sleep 30"),
        at("docker inspect --format {{.State.Status}}:{{.RestartCount}}"),
      ];
      expect(order).toEqual([...order].sort((a, b) => a - b));
      // The worker that is turned off is never started.
      expect(dockerCalls()).not.toContain("mailer");
      expect(processImages()).toEqual({ worker: NEW, beat: NEW, cron: NEW });
      expect(routed()).toBe(NEW);
    });

    it("puts the web and the workers back on the previous image when a worker keeps restarting", () => {
      server({ ".env": OLD }, [OLD]);
      runningProcesses(OLD);
      const start = run(withWorkers.start, { CRASH: "worker" });
      expect(start.status).toBe(1);
      // The fake ssh maps /srv to the test's folder.
      expect(start.output).toContain(
        "::error::The worker container did not keep running for 30 seconds after it started with the new version, so the deploy failed and OpsCrew puts the web and the workers back on the previous version, if there is one. Read its last lines, from before OpsCrew put the previous version back, with `opscrew logs --failed --service worker`, then fix its command (processes in opscrew/plan.yaml) or the app, and push again.\n",
      );
      // The restarted previous version's lines are not the failed worker's.
      expect(start.output).not.toContain("docker compose logs");
      expect(start.output).not.toContain("203.0.113.10");
      expect(processImages()).toEqual({ worker: NEW, beat: NEW, cron: NEW });

      resetCalls();
      const rollback = run(withWorkers.rollback);
      expect(rollback.status).toBe(1);
      expect(rollback.output).toContain("restored the previous version");
      expect(routed()).toBe(OLD);
      expect(containers()).toEqual([OLD]);
      expect(read(".env")).toBe(`APP_IMAGE=${OLD}`);
      expect(processImages()).toEqual({ worker: OLD, beat: OLD, cron: OLD });
      expect(dockerCalls()).toContain("docker compose up -d --no-deps worker beat cron");
      expect(dockerCalls()).not.toContain("compose stop");
    });

    it("stops the cron the previous version did not run when a deploy that adds it fails", () => {
      server({ ".env": OLD }, [OLD]);
      runningProcesses(OLD, ["worker", "beat"]);
      const start = run(withWorkers.start, { CRASH: "worker" });
      expect(start.status).toBe(1);
      // Recorded before the switch, from the containers that were running.
      expect(read(".processes.previous")).toBe("worker\nbeat");
      expect(processImages()).toEqual({ worker: NEW, beat: NEW, cron: NEW });

      resetCalls();
      const rollback = run(withWorkers.rollback);
      expect(rollback.status).toBe(1);
      expect(rollback.output).toContain("restored the previous version");
      expect(routed()).toBe(OLD);
      expect(processImages()).toEqual({ worker: OLD, beat: OLD, cron: NEW });
      // Nothing is left crash-looping: cron is stopped, never started on the old image.
      expect(processStatus()).toEqual({ worker: "running", beat: "running", cron: "exited" });
      expect(dockerCalls().split("\n")).toContain("docker compose up -d --no-deps worker beat");
      expect(dockerCalls().split("\n")).toContain("docker compose stop cron");
      expect(read(".processes.previous")).toBeUndefined();
    });

    it("says on a first deploy that a failed worker has no previous version to restore", () => {
      const start = run(withWorkers.start, { CRASH: "beat" });
      expect(start.status).toBe(1);
      expect(start.output).toContain(
        "so the deploy failed, and there is no previous version to restore (first deploy). Read its last lines with `opscrew logs --failed --service beat`",
      );

      resetCalls();
      const rollback = run(withWorkers.rollback);
      expect(rollback.status).toBe(1);
      expect(rollback.output).toContain("there is no earlier version to restore");
      expect(dockerCalls()).toBe("");
    });

    it("checks every container of a worker that runs two copies", () => {
      server({ ".env": OLD }, [OLD]);
      const start = run(withWorkers.start, { REPLICAS: "worker=2", CRASH: "worker/2" });
      expect(start.status).toBe(1);
      expect(start.output).toContain("::error::The worker container did not keep running");
      const workers = file("processes-shop")
        .split("\n")
        .filter((line) => line.split(" ")[1] === "worker")
        .map((line) => line.split(" ")[0]);
      expect(workers).toHaveLength(2);
      for (const id of workers) {
        expect(dockerCalls()).toContain(`docker inspect --format {{.RestartCount}} ${id}`);
        expect(dockerCalls()).toContain(
          `docker inspect --format {{.State.Status}}:{{.RestartCount}} ${id}`,
        );
      }
    });

    it("names a worker that exits", () => {
      server({ ".env": OLD }, [OLD]);
      const start = run(withWorkers.start, { STOP: "beat" });
      expect(start.status).toBe(1);
      expect(start.output).toContain("::error::The beat container did not keep running");
      expect(start.output).toContain("`opscrew logs --failed --service beat`");
    });

    it("never restarts the steady services, and never forces Compose to recreate anything", () => {
      server({ ".env": OLD }, [OLD]);
      runningProcesses(OLD);
      expect(run(withWorkers.start).status).toBe(0);
      const ups = dockerCalls()
        .split("\n")
        .filter((call) => call.startsWith("docker compose up"));
      expect(ups).toEqual([
        "docker compose up -d --no-deps --wait db cache",
        "docker compose up -d --no-deps app-proxy",
        "docker compose up -d --no-deps --no-recreate --remove-orphans --scale app=2 app",
        "docker compose up -d --no-deps worker beat cron",
      ]);
      const job = workflowWithScripts(components, ctx).content;
      for (const forced of ["--force-recreate", "--always-recreate-deps", "docker restart"]) {
        expect(job).not.toContain(forced);
      }
      expect(dockerCalls()).not.toMatch(/docker (stop|rm) p/);
    });

    it("keeps the workers that already run the image, as Compose does", () => {
      server({ ".env": NEW }, [NEW]);
      runningProcesses(NEW);
      expect(run(withWorkers.start).status).toBe(0);
      expect(
        file("processes-shop")
          .split("\n")
          .map((line) => line.split(" ")[0]),
      ).toEqual(["p80", "p81", "p82"]);
    });

    it("starts no worker check without workers or cron", () => {
      expect(rolling.start).not.toContain("sleep 30");
      expect(rolling.rollback).not.toContain("--no-deps worker");
    });

    it("replaces a SQLite app's web container instead of running two", () => {
      const sqlite = scripts(withSqlite(withBuild(plan, "generated-dockerfile")));
      expect(sqlite.start).toContain("docker compose up -d --no-deps --remove-orphans app\n");
      expect(sqlite.start).not.toContain("--scale");
    });
  });

  describe("app.single with workers and cron (#623)", () => {
    const singleWeb = (p: DeployPlan) =>
      DeployPlanSchema.parse({
        ...p,
        app: { ...p.app, single: true },
        deploy: { ...p.deploy, strategy: "recreate" },
      });
    const single = singleWeb(components);
    const steps = scripts(single);
    const STOP = "docker compose stop worker beat cron";
    const START_WEB = "docker compose up -d --no-deps --remove-orphans app";
    const DEPLOY_WEB = "exec -T app-proxy kamal-proxy deploy shop ";
    const START_JOBS = "docker compose up -d --no-deps worker beat cron";
    const RUNNING = { worker: "running", beat: "running", cron: "running" };
    const STOPPED = { worker: "exited", beat: "exited", cron: "exited" };
    const all = (image: string) => ({ worker: image, beat: image, cron: image });
    const MARKER = ".processes.stopped";

    /** The calls that begin or contain `prefixes`, each found after the one before. */
    const inOrder = (...prefixes: string[]) => {
      let from = 0;
      const calls = dockerCalls().split("\n");
      for (const prefix of prefixes) {
        const i = calls.findIndex((line, at) => at >= from && line.includes(prefix));
        expect(i, `${prefix} after line ${from} of\n${calls.join("\n")}`).toBeGreaterThan(-1);
        from = i + 1;
      }
    };
    const before = () => {
      uploaded(single);
      server({ ".env": OLD, ".env.previous": OLDER }, [OLD]);
      runningProcesses(OLD);
      // The app's proxy has its route, as after an earlier deploy.
      mkdirSync(join(work, "routes"), { recursive: true });
      writeFileSync(join(work, "routes/shop"), "shop-app-90:3000\n");
    };

    it("stops them after the release command and before the web, and starts them once it is healthy", () => {
      before();
      const start = run(steps.start);
      expect(start.status, start.output).toBe(0);
      inOrder(
        "run --rm --no-deps -T release",
        STOP,
        "kamal-proxy pause shop",
        START_WEB,
        DEPLOY_WEB,
        START_JOBS,
        "sleep 30",
      );
      expect(processImages()).toEqual(all(NEW));
      expect(processStatus()).toEqual(RUNNING);
      expect(read(MARKER)).toBeUndefined();
    });

    it("says before the stop how long it may take", () => {
      const text = "The workers and cron stop now. Each gets its usual time to finish a job";
      before();
      const cut = run(steps.start, { KILL_AT: STOP.replace("docker ", "") });
      expect(cut.output).toContain(`${text}, so this takes up to 30 seconds.`);
      const [worker, ...others] = single.processes.workers;
      const slow = DeployPlanSchema.parse({
        ...single,
        processes: {
          ...single.processes,
          workers: [{ ...worker, stopGraceSeconds: 600 }, ...others],
        },
      });
      expect(scripts(slow).start).toContain("so this takes up to 600 seconds.");
      expect(scripts(slow).rollback).toContain("so this takes up to 600 seconds.");
    });

    it("starts the app's companions before they stop, so one that fails leaves them running", () => {
      const own = withOwnDatabase(withBuild(single, "generated-dockerfile"), {
        volumes: [{ name: "search", dir: "search" }],
        companions: [
          {
            name: "search",
            image: POSTGRES_COMPANION,
            memoryMb: 64,
            volumes: [{ volume: "search", target: "/data" }],
          },
        ],
      });
      const { start, rollback } = scripts(own);
      const COMPANION = "--wait --wait-timeout 300 search";
      before();
      uploaded(own);
      const good = run(start);
      expect(good.status, good.output).toBe(0);
      inOrder("run --rm --no-deps -T release", COMPANION, STOP, START_WEB, START_JOBS);

      before();
      uploaded(own);
      resetCalls();
      expect(run(start, { KILL_AT: COMPANION }).status).not.toBe(0);
      expect(dockerCalls()).not.toContain(STOP);
      expect(processImages()).toEqual(all(OLD));
      expect(processStatus()).toEqual(RUNNING);

      before();
      uploaded(own);
      rmSync(join(work, "killed"), { force: true });
      expect(run(start, { UNHEALTHY: NEW }).status).toBe(1);
      const back = run(rollback);
      expect(back.output).toContain("restored the previous version");
      expect(routed()).toBe(OLD);
      expect(processImages()).toEqual(all(OLD));
      expect(processStatus()).toEqual(RUNNING);
      expect(read(MARKER)).toBeUndefined();
    });

    it("changes nothing for an app without app.single, or without workers and cron", () => {
      for (const p of [
        withPlan(components, { deploy: { strategy: "recreate" } }),
        singleWeb(plan),
      ]) {
        const other = scripts(p);
        for (const script of [other.start, other.rollback]) {
          expect(script).not.toContain(MARKER);
          expect(script).not.toContain("processes_back");
        }
      }
    });

    it("brings them back on the old version after the old web when the new web fails", () => {
      before();
      const start = run(steps.start, { UNHEALTHY: NEW });
      expect(start.status).toBe(1);
      expect(processStatus()).toEqual(STOPPED);
      resetCalls();
      const rollback = run(steps.rollback);
      expect(rollback.output).toContain("restored the previous version");
      inOrder(START_WEB, DEPLOY_WEB, START_JOBS);
      expect(routed()).toBe(OLD);
      expect(processImages()).toEqual(all(OLD));
      expect(read(MARKER)).toBeUndefined();
    });

    it("stops the new ones before the old web when one of them fails its check", () => {
      before();
      expect(run(steps.start, { CRASH: "worker" }).status).toBe(1);
      expect(processImages()).toEqual(all(NEW));
      resetCalls();
      expect(run(steps.rollback).output).toContain("restored the previous version");
      inOrder(STOP, START_WEB, DEPLOY_WEB, START_JOBS);
      expect(processImages()).toEqual(all(OLD));
      expect(processStatus()).toEqual(RUNNING);
      expect(read(MARKER)).toBeUndefined();
    });

    it("brings them back on the old version also when the old web fails too", () => {
      before();
      expect(run(steps.start, { UNHEALTHY: NEW }).status).toBe(1);
      const rollback = run(steps.rollback, { UNHEALTHY: OLD });
      expect(rollback.output).toContain("did not pass its health check either");
      expect(processImages()).toEqual(all(OLD));
      expect(processStatus()).toEqual(RUNNING);
    });

    for (const KILL_WITH of ["TERM", "HUP", "INT"]) {
      it(`starts the same containers again when ${KILL_WITH} ends the script before the switch`, () => {
        before();
        const start = run(steps.start, { KILL_AT: "kamal-proxy pause shop", KILL_WITH });
        expect(start.status).not.toBe(0);
        inOrder(STOP, "docker compose start worker beat cron");
        expect(read(".env")).toBe(`APP_IMAGE=${OLD}`);
        expect(file("processes-shop")).toMatch(/^p80 worker .* running 0\np81 .*\np82 /);
        expect(processStatus()).toEqual(RUNNING);
        expect(read(MARKER)).toBeUndefined();
      });
    }

    it("starts again only those that ran before", () => {
      before();
      runningProcesses(OLD, ["worker", "beat"]);
      writeFileSync(
        join(work, "processes-shop"),
        `${file("processes-shop")}\np99 cron ${OLD} exited 0\n`,
      );
      expect(run(steps.start, { KILL_AT: "kamal-proxy pause shop" }).status).not.toBe(0);
      expect(processStatus()).toEqual({ ...RUNNING, cron: "exited" });
    });

    it("starts them in the rollback step when the start script was cut off without a word", () => {
      before();
      const cut = { KILL_AT: "kamal-proxy pause shop", KILL_WITH: "KILL" };
      expect(run(steps.start, cut).status).not.toBe(0);
      expect(processStatus()).toEqual(STOPPED);
      expect(read(MARKER)).toBe("worker\nbeat\ncron");
      const rollback = run(steps.rollback);
      expect(rollback.output).toContain("still runs the version it had");
      expect(processImages()).toEqual(all(OLD));
      expect(processStatus()).toEqual(RUNNING);
      expect(read(MARKER)).toBeUndefined();
    });

    it("goes back to the old web first when it was cut off after the switch", () => {
      before();
      const cut = { KILL_AT: DEPLOY_WEB, KILL_WITH: "KILL" };
      expect(run(steps.start, cut).status).not.toBe(0);
      expect(read(".env")).toBe(`APP_IMAGE=${NEW}`);
      resetCalls();
      expect(run(steps.rollback).output).toContain("restored the previous version");
      inOrder(START_WEB, DEPLOY_WEB, START_JOBS);
      expect(processImages()).toEqual(all(OLD));
      expect(processStatus()).toEqual(RUNNING);
    });

    it("starts them first in the next deploy when nothing did, on the version the web runs", () => {
      before();
      const cut = { KILL_AT: DEPLOY_WEB, KILL_WITH: "KILL" };
      expect(run(steps.start, cut).status).not.toBe(0);
      resetCalls();
      const next = run(steps.start, { RELEASE_FAIL: "1", IMAGE: OLDER });
      expect(next.status).not.toBe(0);
      inOrder(START_JOBS, "docker compose pull");
      expect(processImages()).toEqual(all(NEW));
      expect(processStatus()).toEqual(RUNNING);
      expect(read(MARKER)).toBeUndefined();
    });

    it("starts them when there is no other version to go back to", () => {
      before();
      server({ ".env": NEW, ".env.previous": NEW }, [NEW]);
      runningProcesses(NEW);
      expect(run(steps.start, { UNHEALTHY: NEW }).status).toBe(1);
      expect(processStatus()).toEqual(STOPPED);
      expect(run(steps.rollback).output).toContain("no earlier version to restore");
      expect(processStatus()).toEqual(RUNNING);
    });

    it("starts them itself on a crash-loop rollback, which has no rollback step", () => {
      before();
      const env = { MODE: "rollback", OPSCREW_CONTROLLER_ROLLBACK: "1", UNHEALTHY: NEW };
      expect(run(steps.start, env).status).toBe(1);
      expect(processStatus()).toEqual(RUNNING);
      expect(read(MARKER)).toBeUndefined();
    });

    it("leaves them stopped while the app is closed for maintenance", () => {
      before();
      writeFileSync(appFile(".maintenance"), "{}\n");
      writeFileSync(join(work, "processes-shop"), `p80 worker ${OLD} exited 0\n`);
      writeFileSync(appFile(MARKER), "worker\n");
      expect(run(steps.start, { RELEASE_FAIL: "1" }).status).not.toBe(0);
      expect(run(steps.rollback).output).toContain("still runs the version it had");
      expect(processStatus()).toEqual({ worker: "exited" });
    });

    it("starts those of the web's version when a signal ends the rollback before its switch", () => {
      before();
      expect(run(steps.start, { CRASH: "worker" }).status).toBe(1);
      run(steps.rollback, { KILL_AT: "compose stop worker beat cron" });
      expect(read(".env")).toBe(`APP_IMAGE=${NEW}`);
      expect(processImages()).toEqual(all(NEW));
      expect(processStatus()).toEqual(RUNNING);
      expect(read(MARKER)).toBeUndefined();
    });

    it("starts the version .env names when a rollback was cut off after it wrote that", () => {
      before();
      expect(run(steps.start, { CRASH: "worker" }).status).toBe(1);
      run(steps.rollback, { KILL_AT: START_WEB.replace("docker ", ""), KILL_WITH: "KILL" });
      expect(read(".env")).toBe(`APP_IMAGE=${OLD}`);
      expect(processStatus()).toEqual(STOPPED);
      expect(run(steps.start, { RELEASE_FAIL: "1", IMAGE: OLDER }).status).not.toBe(0);
      expect(processImages()).toEqual(all(OLD));
      expect(processStatus()).toEqual(RUNNING);
    });

    it.each([
      ["the old web runs", {}],
      ["the old web fails too", { UNHEALTHY: OLD }],
    ])("says so and keeps the record when Docker can't start them and %s", (_what, web) => {
      before();
      expect(run(steps.start, { UNHEALTHY: NEW }).status).toBe(1);
      const rollback = run(steps.rollback, { ...web, PROCESS_UP_FAIL: "1" });
      expect(rollback.status).toBe(1);
      expect(rollback.output).toContain("did not start again. Run the deploy again");
      expect(rollback.output).not.toContain("restored the previous version");
      expect(processStatus()).toEqual(STOPPED);
      expect(read(MARKER)).toContain("worker\nbeat\ncron");
    });

    it("starts none of an app the user stopped after a deploy was cut off", () => {
      before();
      const cut = { KILL_AT: "kamal-proxy pause shop", KILL_WITH: "KILL" };
      expect(run(steps.start, cut).status).not.toBe(0);
      writeFileSync(join(work, "containers-shop"), `c90 shop-app-90 ${OLD} exited\n`);
      expect(run(steps.start, { RELEASE_FAIL: "1" }).status).not.toBe(0);
      expect(run(steps.rollback).output).toContain("still runs the version it had");
      expect(processStatus()).toEqual(STOPPED);
      expect(read(MARKER)).toBeUndefined();
    });

    it("puts back a worker the autoscaler started since the deploy", () => {
      const scaling = { workerAutoscale: { workers: [{ worker: "worker" }] } };
      const back = [
        'ssh "deploy@${HOST}" sh -s -- "$IMAGE" <<\'REMOTE\'',
        ...rollbackCommands({ ...single, scaling } as unknown as DeployPlan),
        "REMOTE",
      ].join("\n");
      for (const status of ["running", "exited"]) {
        before();
        server({ ".env": NEW, ".env.previous": OLD }, [NEW]);
        writeFileSync(appFile(".start.switched"), "");
        writeFileSync(appFile(".processes.previous"), "beat\ncron\n");
        writeFileSync(appFile(".processes.idle"), "worker\n");
        writeFileSync(
          join(work, "processes-shop"),
          `p80 worker ${NEW} ${status} 0\np81 beat ${NEW} running 0\np82 cron ${NEW} running 0\n`,
        );
        resetCalls();
        const rollback = run(back);
        expect(rollback.output).toContain("restored");
        const started = status === "running" ? START_JOBS : START_JOBS.replace(" worker", "");
        inOrder(STOP, START_WEB, started);
        expect(dockerCalls().includes("up --no-start --no-deps worker")).toBe(status === "exited");
      }
    });

    describe.each([
      ["GitLab", renderGitLabPipeline, { provider: "gitlab-ci", registry: "gitlab-registry" }],
      [
        "Bitbucket",
        renderBitbucketPipeline,
        { provider: "bitbucket-pipelines", registry: "bitbucket-packages" },
      ],
      [
        "Azure Pipelines",
        renderAzurePipeline,
        { provider: "azure-pipelines", registry: "acr", registryHost: "acmeshop.azurecr.io" },
      ],
    ] as const)("on %s, which runs rollbackCommands on failure (#659)", (_name, render, cicd) => {
      const rendered = render(
        DeployPlanSchema.parse({
          ...single,
          cicd: { ...single.cicd, workflowPath: undefined, ...cicd },
        }),
        cicd.registry === "acr" ? { ...ctx, github: { owner: "acme/Shop", repo: "Web" } } : ctx,
      ).content;
      /** The server script inside `marker` (`OPSCREW_SWITCH_EOF` or `OPSCREW_ROLLBACK_EOF`). */
      const sent = (node: unknown, marker: string): string | undefined => {
        if (typeof node === "string") {
          return new RegExp(`<<'${marker}'[^\\n]*\\n([\\s\\S]*?)\\n${marker}`).exec(node)?.[1];
        }
        if (node === null || typeof node !== "object") return undefined;
        for (const one of Object.values(node)) {
          const found = sent(one, marker);
          if (found !== undefined) return found;
        }
        return undefined;
      };
      const parsedDocs = parseAllDocuments(rendered).map((doc) => doc.toJS());
      const script = sent(parsedDocs, "OPSCREW_SWITCH_EOF");
      const rollbackScript = sent(parsedDocs, "OPSCREW_ROLLBACK_EOF");
      const start = `ssh "deploy@\${HOST}" sh -s -- "$IMAGE" deploy <<'REMOTE'\n${script}\nREMOTE`;
      const back = `ssh "deploy@\${HOST}" sh -s -- "$IMAGE" <<'REMOTE'\n${rollbackScript}\nREMOTE`;
      /** Seeds OLD as running and saves .env.previous, as the pipeline's savePreviousLine does. */
      const beforeDeploy = () => {
        before();
        writeFileSync(appFile(".env.previous"), `APP_IMAGE=${OLD}\n`);
      };

      it("brings the old web and workers back when the new web fails its health check", () => {
        expect(script).toContain("processes_back");
        expect(rollbackScript).toContain("processes_back");
        beforeDeploy();
        const failed = run(start, { UNHEALTHY: NEW });
        expect(failed.status).toBe(1);
        expect(containers()).toEqual([]);
        expect(failed.output).toContain(
          "The app is down until OpsCrew puts the previous version back.",
        );
        expect(read(MARKER)).toContain("#switched");

        resetCalls();
        const rolled = run(back);
        expect(rolled.status, rolled.output).toBe(0);
        expect(rolled.output).toContain("restored");
        expect(containers()).toEqual([OLD]);
        expect(routed()).toBe(OLD);
        expect(processImages()).toEqual(all(OLD));
        expect(processStatus()).toEqual(RUNNING);
        expect(read(MARKER)).toBeUndefined();
      });

      it("brings the old web and workers back when the job is cancelled while the new web starts", () => {
        beforeDeploy();
        const cut = run(start, { KILL_AT: DEPLOY_WEB });
        expect(cut.status).not.toBe(0);
        expect(containers()).toEqual([NEW]);
        expect(read(MARKER)).toContain("#switched");

        resetCalls();
        const rolled = run(back);
        expect(rolled.status, rolled.output).toBe(0);
        expect(rolled.output).toContain("restored");
        expect(containers()).toEqual([OLD]);
        expect(routed()).toBe(OLD);
        expect(processImages()).toEqual(all(OLD));
        expect(processStatus()).toEqual(RUNNING);
        expect(read(MARKER)).toBeUndefined();
      });

      describe.each(SERVER_SHELLS)("with the connection lost, on %s", (shell) => {
        it("starts the same containers again when it is lost while they stop", () => {
          beforeDeploy();
          runLost(shell, script as string, { CLOSE_AT: "compose stop worker beat cron" });
          expect(dockerCalls()).toContain("docker compose start worker beat cron");
          expect(read(".env")).toBe(`APP_IMAGE=${OLD}`);
          expect(containers()).toEqual([OLD]);
          expect(processImages()).toEqual(all(OLD));
          expect(processStatus()).toEqual(RUNNING);
          expect(read(MARKER)).toBeUndefined();
        });

        it.each([
          ["the new web starts", START_WEB, {}],
          ["the new web is checked", DEPLOY_WEB, {}],
          ["the new web fails its check", DEPLOY_WEB, { UNHEALTHY: NEW }],
        ])(
          "leaves the rollback script to bring the old web and workers back when lost while %s",
          (_what, at, env) => {
            beforeDeploy();
            const CLOSE_AT = at.replace("docker ", "");
            runLost(shell, script as string, { CLOSE_AT, ...env });
            expect(read(".env")).toBe(`APP_IMAGE=${NEW}`);
            expect(read(MARKER)).toContain("#switched");

            resetCalls();
            const rolled = run(back);
            expect(rolled.status, rolled.output).toBe(0);
            expect(rolled.output).toContain("restored");
            expect(containers()).toEqual([OLD]);
            expect(routed()).toBe(OLD);
            expect(processImages()).toEqual(all(OLD));
            expect(processStatus()).toEqual(RUNNING);
            expect(read(MARKER)).toBeUndefined();
          },
        );
      });

      it("brings the old web and workers back when a new worker fails, and says nothing when all runs", () => {
        beforeDeploy();
        const failed = run(start, { CRASH: "worker" });
        expect(failed.status).toBe(1);
        expect(failed.output).toContain("::error::The worker container did not keep running");
        expect(failed.output).toContain(
          "puts the web and the workers back on the previous version",
        );

        resetCalls();
        const rolled = run(back);
        expect(rolled.status, rolled.output).toBe(0);
        expect(rolled.output).toContain("restored");
        expect(containers()).toEqual([OLD]);
        expect(processImages()).toEqual(all(OLD));

        beforeDeploy();
        const good = run(start);
        expect(good.status, good.output).toBe(0);
        expect(good.output).not.toMatch(/did not finish|is down/);
        expect(processImages()).toEqual(all(NEW));
      });
    });

    it("starts none on a first deploy that is cut off", () => {
      uploaded(single);
      expect(run(steps.start, { KILL_AT: "kamal-proxy pause shop" }).status).not.toBe(0);
      expect(dockerCalls()).not.toContain("docker compose start");
    });
  });

  describe.each(SERVER_SHELLS)("a rollback whose connection is lost, on %s", (shell) => {
    const strategy = (name: "rolling" | "recreate") =>
      withPlan(components, { deploy: { strategy: name } });
    const plans: Record<string, DeployPlan> = {
      rolling: strategy("rolling"),
      recreate: strategy("recreate"),
      "app.single": DeployPlanSchema.parse({
        ...strategy("recreate"),
        app: { ...components.app, single: true },
      }),
    };
    /** The rollback after a deploy whose outside check failed: the new version runs everywhere. */
    const lose = (p: DeployPlan, env: Record<string, string>) => {
      uploaded(p);
      server({ ".env": NEW, ".env.previous": OLD }, [NEW]);
      writeFileSync(appFile(".start.switched"), "");
      writeFileSync(appFile(".start.outcome"), "finished\n");
      writeFileSync(appFile(".processes.previous"), "worker\nbeat\ncron\n");
      runningProcesses(NEW);
      mkdirSync(join(work, "routes"), { recursive: true });
      writeFileSync(join(work, "routes/shop"), "shop-app-90:3000\n");
      runLost(shell, rollbackCommands(p).join("\n"), env);
    };

    describe.each(Object.keys(plans))("%s", (name) => {
      it.each([
        ["before the switch back", "compose ps -aq app"],
        ["while the old web is checked", "kamal-proxy deploy shop"],
        ["while the old workers start", "worker beat cron"],
      ])("goes on to its end when it is lost %s", (_when, CLOSE_AT) => {
        lose(plans[name] as DeployPlan, { CLOSE_AT });
        expect(file("srv/apps/shop/.env")).toBe(`APP_IMAGE=${OLD}`);
        expect(containers()).toEqual([OLD]);
        expect(routed()).toBe(OLD);
        expect(processImages()).toEqual({ worker: OLD, beat: OLD, cron: OLD });
        expect(processStatus()).toEqual({ worker: "running", beat: "running", cron: "running" });
        expect(existsSync(appFile(".env.previous"))).toBe(false);
        expect(existsSync(join(work, "paused/shop"))).toBe(false);
      });
    });

    describe.each(["rolling", "recreate"])("a deploy with %s", (name) => {
      const deploy = (env: Record<string, string>) => {
        const p = plans[name] as DeployPlan;
        uploaded(p);
        server({ ".env": OLD }, [OLD]);
        runningProcesses(OLD);
        mkdirSync(join(work, "routes"), { recursive: true });
        writeFileSync(join(work, "routes/shop"), "shop-app-90:3000\n");
        return runLost(shell, switchCommands(p, []).join("\n"), env);
      };

      it("changes nothing when it is lost before the switch", () => {
        deploy({ CLOSE_AT: "compose pull" });
        expect(file("srv/apps/shop/.env")).toBe(`APP_IMAGE=${OLD}`);
        expect(containers()).toEqual([OLD]);
        expect(processImages()).toEqual({ worker: OLD, beat: OLD, cron: OLD });
        expect(existsSync(join(work, "paused/shop"))).toBe(false);
      });

      it.each([
        ["while the new web is checked", "kamal-proxy deploy shop"],
        ["while the new workers start", "worker beat cron"],
      ])("goes on to its end when it is lost %s", (_when, CLOSE_AT) => {
        expect(deploy({ CLOSE_AT })).toContain("The switch begins: from here on");
        expect(file("srv/apps/shop/.env")).toBe(`APP_IMAGE=${NEW}`);
        expect(containers()).toEqual([NEW]);
        expect(routed()).toBe(NEW);
        expect(processImages()).toEqual({ worker: NEW, beat: NEW, cron: NEW });
        expect(processStatus()).toEqual({ worker: "running", beat: "running", cron: "running" });
        expect(existsSync(join(work, "paused/shop"))).toBe(false);
      });

      it("removes the new web when it fails its check after the connection was lost", () => {
        deploy({ CLOSE_AT: "kamal-proxy deploy shop", UNHEALTHY: NEW });
        expect(containers()).toEqual(name === "rolling" ? [OLD] : []);
        expect(existsSync(join(work, "paused/shop"))).toBe(false);
      });
    });

    it("removes the old web's copy when it fails its check too, and keeps the running one", () => {
      lose(plans.rolling as DeployPlan, { CLOSE_AT: "kamal-proxy deploy shop", UNHEALTHY: OLD });
      expect(containers()).toEqual([NEW]);
      expect(routed()).toBe(NEW);
      expect(file("srv/apps/shop/.env")).toBe(`APP_IMAGE=${NEW}`);
    });
  });

  describe("the services' one-time setup", () => {
    const STEPS: ServiceInitStep[] = [
      {
        service: "garage",
        check: ["/garage", "layout", "show"],
        run: ["/garage", "layout", "apply", "--version", "1"],
      },
      {
        service: "garage",
        check: ["/garage", "bucket", "info", "uploads"],
        run: ["/garage", "bucket", "create", "uploads"],
      },
    ];
    const LAYOUT = "/garage layout apply --version 1";
    const BUCKET = "/garage bucket create uploads";
    const start = [
      'ssh "deploy@${HOST}" sh -s -- "$IMAGE" <<\'REMOTE\'',
      ...switchCommands(withPlan(plan, { releaseCommand: "npm run migrate" }), STEPS),
      "REMOTE",
    ].join("\n");
    const failing = (...commands: string[]) =>
      writeFileSync(join(work, "failing"), commands.map((c) => `${c}\n`).join(""));

    it("runs each step after the services start and before the release command, when its check fails", () => {
      server({ ".env": OLD }, [OLD]);
      failing("/garage layout show", "/garage bucket info uploads");
      const result = run(start);
      expect(result.status, result.output).toBe(0);
      const calls = dockerCalls().split("\n");
      const at = (text: string) => calls.findIndex((line) => line.endsWith(text));
      expect(at("docker compose up -d --no-deps --wait db")).toBeLessThan(
        at("/garage layout show"),
      );
      expect(at("/garage layout show")).toBeLessThan(at(LAYOUT));
      expect(at(LAYOUT)).toBeLessThan(at("/garage bucket info uploads"));
      expect(at("/garage bucket info uploads")).toBeLessThan(at(BUCKET));
      expect(at(BUCKET)).toBeLessThan(at("compose run --rm --no-deps -T release"));
      expect(calls).toContain(`docker compose exec -T garage ${LAYOUT}`);
    });

    it("skips the steps whose checks pass", () => {
      server({ ".env": OLD }, [OLD]);
      failing();
      const result = run(start);
      expect(result.status, result.output).toBe(0);
      expect(dockerCalls()).toContain("docker compose exec -T garage /garage layout show");
      expect(dockerCalls()).toContain("docker compose exec -T garage /garage bucket info uploads");
      expect(dockerCalls()).not.toContain(LAYOUT);
      expect(dockerCalls()).not.toContain(BUCKET);
    });

    it("stops before the release command when a step fails, keeping its output on the server", () => {
      server({ ".env": OLD }, [OLD]);
      failing("/garage layout show", LAYOUT);
      const result = run(start);
      expect(result.status).toBe(1);
      // The fake ssh maps /srv to the test's folder.
      expect(result.output).toContain(
        "::error::The one-time setup of the garage service failed, so the new version was not started and the previous version keeps serving. The step's output stays on the server in ",
      );
      expect(result.output).toContain(
        "/init.log (it can quote a key, so it is not printed here; opscrew/RUNBOOK.md has the SSH command): fix the cause and push again. The steps already done are skipped.",
      );
      // A step can print a key, so its output stays on the server.
      expect(result.output).not.toContain("setup output");
      expect(read("init.log")).toBe(`setup output for ${LAYOUT}`);
      expect(dockerCalls()).not.toContain("bucket");
      expect(dockerCalls()).not.toContain("compose run");
      expect(read(".env")).toBe(`APP_IMAGE=${OLD}`);
    });
  });

  describe("the upload", () => {
    const services = withProcesses(
      withServices([{ kind: "mysql", name: "main-db" }, { kind: "rabbitmq" }]),
      { cron: [NIGHTLY] },
    );

    it("copies the services' settings files, the crontab and the edge's files to the app's folder", () => {
      expect(run(scripts(services).upload).status).toBe(0);
      expect(file("scp.log")).toMatch(
        / opscrew\/runtime\/compose\.yaml opscrew\/runtime\/services opscrew\/runtime\/crontab opscrew\/runtime\/edge deploy@203\.0\.113\.10:\/srv\/apps\/shop\/\.upload\/$/,
      );
      expect(file("scp.log")).toMatch(/^scp -r /);
    });

    it("copies only compose.yaml and the edge's files when the plan has nothing else", () => {
      expect(run(rolling.upload).status).toBe(0);
      expect(file("scp.log")).toMatch(
        / opscrew\/runtime\/compose\.yaml opscrew\/runtime\/edge deploy@203\.0\.113\.10:\/srv\/apps\/shop\/\.upload\/$/,
      );
    });

    it("creates the app's folder on a server that has only /srv/apps, then fills it", () => {
      rmSync(join(work, "srv", "apps", "shop"), { recursive: true });
      repo(plan);
      const result = run(rolling.upload, { OPSCREW_APP_ENV: "LOG_LEVEL=info" });
      expect(result.status, result.output).toBe(0);
      expect(read("compose.yaml")).toBe(renderCompose(plan).content.trim());
      expect(read("edge/compose.yaml")).toBe(renderEdgeCompose(plan).content.trim());
      expect(read("edge/sites/shop.caddy")).toBe(renderCaddyfile(plan, ctx).content.trim());
      expect(read("app.env")).toBe("LOG_LEVEL=info");
      // Nothing reaches the edge's folder before the start step's lock.
      expect(readdirSync(join(work, "srv", "edge"))).toEqual([]);
    });

    it("keeps the app.env it replaces as app.env.previous, owner-only, for the rollback", () => {
      writeFileSync(appFile("app.env"), "LOG_LEVEL=info\n");
      chmodSync(appFile("app.env"), 0o600);
      const result = run(rolling.upload, { OPSCREW_APP_ENV: "LOG_LEVEL=debug" });
      expect(result.status, result.output).toBe(0);
      expect(read("app.env")).toBe("LOG_LEVEL=debug");
      expect(read("app.env.previous")).toBe("LOG_LEVEL=info");
      if (process.platform !== "win32") {
        expect(statSync(appFile("app.env.previous")).mode & 0o777).toBe(0o600);
      }
      expect(result.output).toBe("");
    });

    /** The rollback step's message once it put this run's values back before the start. */
    const PUT_BACK =
      "::error::The deploy stopped before the new version started; the servers keep the version and the values they had.";
    /** Both values the masking file holds once the values before are back: masking more is safe. */
    const BOTH_MASKED = "(hello-from-the-new-run|hello-from-before)";

    it("fails before or after the upload is in place, and the rollback step leaves app.env as it was byte for byte, masking both values (T7718, #789)", () => {
      const guarded = scripts(withMonitoring(withPlan(plan, { deploy: { snapshots: true } })));
      expect(guarded.upload).toContain("snapshot.sh");
      const values = "GREETING=hello-from-before\r\nLAST=no-newline-at-the-end";
      const mask = "(hello-from-before)";
      const now = "GREETING=hello-from-the-new-run";
      const arrange = () => {
        writeFileSync(appFile("app.env"), values);
        chmodSync(appFile("app.env"), 0o640);
        writeFileSync(appFile("mask.re"), mask);
      };
      arrange();
      const written = run(guarded.upload, { OPSCREW_APP_ENV: now });
      expect(written.status, written.output).toBe(0);
      expect(written.output).toBe("");
      expect(read("app.env")).toBe(now);
      expect(read("mask.re")).toBe("(hello-from-the-new-run)");
      // The values before stay kept for the rollback step, until the switch.
      expect(readFileSync(appFile(".values.before/app.env"), "utf8")).toBe(values);
      expect(readFileSync(appFile(".values.before/mask.re"), "utf8")).toBe(mask);
      const calls = Number(file("ssh-count"));

      // The last call puts the upload in place: without it, nothing changed.
      setUp();
      arrange();
      const failed = run(guarded.upload, {
        OPSCREW_APP_ENV: now,
        SSH_FAIL_AT: String(calls),
      });
      expect(failed.status).not.toBe(0);
      expect(failed.output).toContain("could not put the new version's files on the app's server");
      expect(readFileSync(appFile("app.env"), "utf8")).toBe(values);
      expect(readFileSync(appFile("mask.re"), "utf8")).toBe(mask);
      const unchanged = run(guarded.rollback, { STARTED: "skipped", UPLOAD: "failure" });
      expect(unchanged.output).toBe(`${PUT_BACK}\n`);
      expect(readFileSync(appFile("app.env"), "utf8")).toBe(values);
      expect(readFileSync(appFile("mask.re"), "utf8")).toBe(mask);

      // Cut off right after it: the step only kept them, and the rollback step, next, puts them back.
      setUp();
      arrange();
      expect(run(guarded.upload, { OPSCREW_APP_ENV: now }).status).toBe(0);
      expect(read("app.env")).toBe(now);
      expect(readFileSync(appFile(".values.before/app.env"), "utf8")).toBe(values);
      const back = run(guarded.rollback, { STARTED: "skipped", UPLOAD: "failure" });
      expect(back.status).toBe(1);
      expect(back.output).toBe(`${PUT_BACK}\n`);
      // app.env was written: the one it replaced is app.env.previous.
      expect(readFileSync(appFile("app.env.previous"), "utf8")).toBe(values);
      expect(readFileSync(appFile("app.env"), "utf8")).toBe(values);
      if (process.platform !== "win32") {
        expect(statSync(appFile("app.env")).mode & 0o777).toBe(0o640);
      }
      expect(readFileSync(appFile("mask.re"), "utf8")).toBe(BOTH_MASKED);
      expect(existsSync(appFile(".values.before"))).toBe(false);
    });

    it("keeps every value masked when a masking file still has the room taken for a longer one (#789)", () => {
      const guarded = scripts(withMonitoring(plan));
      const nothing = "[^\\s\\S]";
      for (const [kept, current, both] of [
        [
          "(second-old-value|first-old)(?:|||)",
          "(hello-from-the-new-run|third-new)(?:)",
          "(hello-from-the-new-run|second-old-value|first-old|third-new)",
        ],
        // A value's own characters are escaped, so they stay.
        ["(a-value\\(\\?:\\|\\))", `${nothing}(?:||)`, "(a-value\\(\\?:\\|\\))"],
        [`${nothing}(?:|)`, `${nothing}(?:)`, nothing],
      ] as const) {
        writeFileSync(appFile("app.env"), "GREETING=hello-from-before");
        writeFileSync(appFile("mask.re"), kept);
        const written = run(guarded.upload, { OPSCREW_APP_ENV: "GREETING=hello-from-the-new-run" });
        expect(written.status, written.output).toBe(0);
        writeFileSync(appFile("mask.re"), current);
        const back = run(guarded.rollback, { STARTED: "skipped", UPLOAD: "failure" });
        expect(back.output).toBe(`${PUT_BACK}\n`);
        expect(read("mask.re")).toBe(both);
      }
    });

    it("says nothing of another run's values when the disk filled up while this run kept them (#789)", () => {
      const guarded = scripts(withMonitoring(plan));
      writeFileSync(appFile("app.env"), "GREETING=hello");
      mkdirSync(appFile(".values.before"), { recursive: true });
      writeFileSync(appFile(".values.before/app.env"), "GREETI");
      for (const record of [undefined, ""]) {
        if (record !== undefined) writeFileSync(appFile(".values.before/run"), record);
        const back = run(guarded.rollback, { STARTED: "skipped", UPLOAD: "failure" });
        expect(back.status).toBe(1);
        expect(back.output).toBe("");
        expect(read("app.env")).toBe("GREETING=hello");
      }
    });

    it("puts back only the values its own run kept, when a step before the start failed (T7718)", () => {
      const guarded = scripts(withMonitoring(plan));
      const values = "GREETING=hello-from-before";
      const now = "GREETING=hello-from-the-new-run";
      writeFileSync(appFile("app.env"), values);
      writeFileSync(appFile("mask.re"), "(hello-from-before)");
      const written = run(guarded.upload, { OPSCREW_APP_ENV: now });
      expect(written.status, written.output).toBe(0);
      // A later run's upload fails before it keeps anything (its scp, say): the kept copy is the
      // earlier run's, so it stays, and the failed step's own message is the only error.
      const later = run(guarded.rollback, {
        GITHUB_RUN_ID: "4243",
        STARTED: "skipped",
        UPLOAD: "failure",
      });
      expect(later.status).toBe(1);
      expect(later.output).toBe(
        "::warning::The values kept on the app's server (.values.before) are not this run's, so OpsCrew left app.env and mask.re there as they are.\n",
      );
      expect(read("app.env")).toBe(now);
      expect(read("mask.re")).toBe("(hello-from-the-new-run)");
      expect(existsSync(appFile(".values.before"))).toBe(true);
      // The run that kept it puts it back (a cancel before its start, say).
      const same = run(guarded.rollback, { STARTED: "skipped", UPLOAD: "success" });
      expect(same.status).toBe(1);
      expect(same.output).toBe(`${PUT_BACK}\n`);
      expect(read("app.env")).toBe(values);
      expect(read("mask.re")).toBe(BOTH_MASKED);
      expect(existsSync(appFile(".values.before"))).toBe(false);
    });

    it("keeps and puts back the values as attempt 1 on a runner that sets no GITHUB_RUN_ATTEMPT (T7718)", () => {
      const guarded = scripts(withMonitoring(plan));
      const values = "GREETING=hello-from-before";
      writeFileSync(appFile("app.env"), values);
      writeFileSync(appFile("mask.re"), "(hello-from-before)");
      // An undefined value leaves the variable out of the step's environment.
      const noAttempt = { GITHUB_RUN_ATTEMPT: undefined };
      const written = run(guarded.upload, {
        ...noAttempt,
        OPSCREW_APP_ENV: "GREETING=hello-from-the-new-run",
      });
      expect(written.status, written.output).toBe(0);
      expect(read(".values.before/run")).toBe("4242.1");
      const back = run(guarded.rollback, { ...noAttempt, STARTED: "skipped" });
      expect(back.status).toBe(1);
      expect(back.output).toBe(`${PUT_BACK}\n`);
      expect(read("app.env")).toBe(values);
      expect(read("mask.re")).toBe(BOTH_MASKED);
      expect(existsSync(appFile(".values.before"))).toBe(false);
    });

    it("puts nothing back and adds no error when the upload never ran or kept nothing (T7718)", () => {
      const guarded = scripts(withMonitoring(plan));
      const now = "GREETING=hello-from-the-new-run";
      writeFileSync(appFile("app.env"), "GREETING=hello-from-before");
      expect(run(guarded.upload, { OPSCREW_APP_ENV: now }).status).toBe(0);
      resetCalls();
      // A failed SSH setup skips the upload: the rollback step reaches no server, even with a copy
      // of this run there, and the failed step's message is the only error.
      const skipped = run(guarded.rollback, { STARTED: "skipped", UPLOAD: "skipped" });
      expect(skipped.status).toBe(1);
      expect(skipped.output).toBe("");
      expect(file("ssh-count")).toBe("");
      expect(read("app.env")).toBe(now);
      expect(existsSync(appFile(".values.before/run"))).toBe(true);
      // A held or paused app stops the upload before it keeps anything.
      rmSync(appFile(".values.before"), { recursive: true });
      const held = run(guarded.rollback, { STARTED: "skipped", UPLOAD: "failure" });
      expect(held.status).toBe(1);
      expect(held.output).toBe("");
      expect(read("app.env")).toBe(now);
    });

    it("leaves no kept values once the start switched (T7718)", () => {
      writeFileSync(appFile("app.env"), "GREETING=hello-from-before");
      const upload = run(rolling.upload, { OPSCREW_APP_ENV: "GREETING=hello-from-the-new-run" });
      expect(upload.status, upload.output).toBe(0);
      expect(read(".values.before/run")).toBe("4242.1");
      server({ ".env": OLD }, [OLD]);
      const start = run(rolling.start);
      expect(start.status, start.output).toBe(0);
      expect(existsSync(appFile(".start.switched"))).toBe(true);
      expect(existsSync(appFile(".values.before"))).toBe(false);
    });

    it("removes an earlier app.env.previous when there is no app.env to keep", () => {
      writeFileSync(appFile("app.env.previous"), "LOG_LEVEL=stale\n");
      const result = run(rolling.upload, { OPSCREW_APP_ENV: "LOG_LEVEL=debug" });
      expect(result.status, result.output).toBe(0);
      expect(read("app.env")).toBe("LOG_LEVEL=debug");
      expect(read("app.env.previous")).toBeUndefined();
    });

    it("writes each service's env file from its own secret, printing none of its values", () => {
      const mysql = `MYSQL_PASSWORD=${fakeSecret("aws-secret-access-key", "mysql")}`;
      const rabbitmq = `RABBITMQ_DEFAULT_PASS=${fakeSecret("aws-secret-access-key", "rabbitmq")}`;
      const result = run(scripts(services).upload, {
        OPSCREW_APP_ENV: "LOG_LEVEL=info",
        OPSCREW_SERVICE_MAIN_DB_ENV: mysql,
        OPSCREW_SERVICE_RABBITMQ_ENV: rabbitmq,
      });
      expect(result.status, result.output).toBe(0);
      expect(read("main-db.env")).toBe(mysql);
      expect(read("rabbitmq.env")).toBe(rabbitmq);
      expect(read("app.env")).toBe("LOG_LEVEL=info");
      expect(result.output).toBe("");
    });
  });

  describe("origin TLS and the user's additions", () => {
    const proxied = DeployPlanSchema.parse({
      ...plan,
      dns: {
        provider: "cloudflare",
        domain: "shop.example.com",
        zone: "example.com",
        proxied: true,
        www: false,
      },
    });
    const withTls: RuntimeContext = {
      ...ctx,
      originTls: { hostnames: ["shop.example.com"] },
      additions: true,
    };
    const steps = () => {
      const all: Step[] = parse(workflowWithScripts(proxied, withTls).content).jobs.deploy.steps;
      const of = (match: (s: Step) => boolean) => all.find(match)?.run ?? "";
      return {
        upload: of((s) => s.name?.startsWith("Upload") === true),
        start: of((s) => s.id === "start"),
      };
    };
    const tlsFile = (name: string) => join(work, "srv", "edge", "tls", "shop", name);
    const readTls = (name: string) =>
      existsSync(tlsFile(name)) ? readFileSync(tlsFile(name), "utf8") : undefined;
    const edgeSite = (name: string) => join(work, "srv", "edge", "sites", name);
    const ADDITIONS = 'header X-Robots-Tag "noindex"\n';
    let origin = { certificate: "", key: "" };
    let pull = "";

    beforeEach(() => {
      // Made now, never committed: the origin certificate's stand-in and its key, and pull.pem.
      const key = generateP256().privateKey;
      origin = {
        certificate: selfSignedClientCertificate({ key, commonName: "shop.example.com", days: 1 }),
        key,
      };
      pull = selfSignedClientCertificate({
        key: generateP256().privateKey,
        commonName: "opscrew-shop",
        days: 1,
      });
      const checkout = join(work, "repos", "shop", "opscrew");
      writeAll(join(checkout, "runtime"), {
        ...runtimeFiles(proxied),
        "edge/sites/shop.caddy": renderCaddyfile(proxied, withTls).content,
        "edge/tls/pull.pem": pull,
      });
      writeAll(join(checkout, "proxy"), { "additions.caddy": ADDITIONS });
    });

    it("writes the certificate and the key from the secret into /srv/edge/tls/<app>, printing neither", () => {
      const result = run(steps().upload, {
        OPSCREW_ORIGIN_TLS: `${origin.certificate}${origin.key}`,
      });
      expect(result.status, result.output).toBe(0);
      // PEM readers skip the blank line printf's newline adds after the key.
      expect(readTls("origin.pem.new")).toBe(origin.certificate);
      expect(readTls("origin.key.new")?.trimEnd()).toBe(origin.key.trimEnd());
      expect(result.output).toBe("");
      // pull.pem and the additions arrive with the runtime files, in the app's folder.
      expect(read("edge/tls/pull.pem")).toBe(pull.trim());
      expect(read("additions.caddy")).toBe(ADDITIONS.trim());
      if (process.platform !== "win32") {
        const mode = (path: string) => (statSync(path).mode & 0o777).toString(8);
        expect(mode(join(work, "srv", "edge", "tls", "shop"))).toBe("700");
        expect(mode(tlsFile("origin.pem.new"))).toBe("600");
        expect(mode(tlsFile("origin.key.new"))).toBe("600");
      }
    });

    it("stops before writing anything when the secret holds no certificate and key", () => {
      for (const value of ["", origin.certificate, origin.key]) {
        rmSync(join(work, "srv", "edge", "tls"), { recursive: true, force: true });
        const result = run(steps().upload, { OPSCREW_ORIGIN_TLS: value });
        expect(result.status).toBe(1);
        expect(result.output).toContain(
          "::error::The deploy secret OPSCREW_ORIGIN_TLS must hold the app's Cloudflare origin certificate, then its private key.",
        );
        expect(existsSync(join(work, "srv", "edge", "tls"))).toBe(false);
        expect(result.output).not.toContain(origin.key.split("\n")[1] as string);
      }
    });

    it("puts the certificate, its key, pull.pem, the site and the additions in place before the switch", () => {
      const upload = run(steps().upload, {
        OPSCREW_ORIGIN_TLS: `${origin.certificate}${origin.key}`,
      });
      expect(upload.status, upload.output).toBe(0);
      const start = run(steps().start);
      expect(start.status, start.output).toBe(0);
      expect(readTls("origin.pem")).toBe(origin.certificate);
      expect(readTls("origin.key")?.trimEnd()).toBe(origin.key.trimEnd());
      expect(readTls("pull.pem")).toBe(pull);
      expect(readdirSync(join(work, "srv", "edge", "tls", "shop")).sort()).toEqual([
        "origin.key",
        "origin.pem",
        "pull.pem",
      ]);
      expect(readFileSync(edgeSite("shop.additions"), "utf8")).toBe(ADDITIONS);
      expect(readFileSync(edgeSite("shop.caddy"), "utf8")).toContain(
        "\ttls /etc/caddy/tls/shop/origin.pem /etc/caddy/tls/shop/origin.key {\n",
      );
      expect(routed()).toBe(NEW);
    });

    it("makes Caddy load a changed certificate although its configuration is the same, and only then (#607)", () => {
      /** Whether each reload of the deploy forces the same configuration to load again. */
      const deploy = (key = origin.key) => {
        writeFileSync(join(work, "projects.log"), "");
        const upload = run(steps().upload, { OPSCREW_ORIGIN_TLS: `${origin.certificate}${key}` });
        expect(upload.status, upload.output).toBe(0);
        const start = run(steps().start);
        expect(start.status, start.output).toBe(0);
        const reloads = readFileSync(join(work, "projects.log"), "utf8")
          .split("\n")
          .filter((line) => line.includes("exec -T caddy"));
        expect(reloads).not.toEqual([]);
        return reloads.map((line) => line.endsWith(" -H Cache-Control:must-revalidate"));
      };
      expect(deploy()).toEqual([true]);
      // Another app's open connections must not end for nothing.
      expect(deploy()).toEqual([false]);
      expect(deploy(generateP256().privateKey)).toEqual([true]);
    });

    it("loads the certificate of a deploy that was cut off before the reload (#607)", () => {
      const upload = run(steps().upload, {
        OPSCREW_ORIGIN_TLS: `${origin.certificate}${origin.key}`,
      });
      expect(upload.status, upload.output).toBe(0);
      expect(run(steps().start).status).toBe(0);
      const marker = tlsFile(".reload");
      expect(existsSync(marker)).toBe(false);
      mkdirSync(marker);
      writeFileSync(join(work, "projects.log"), "");
      const again = run(steps().start);
      expect(again.status, again.output).toBe(0);
      expect(readFileSync(join(work, "projects.log"), "utf8")).toContain(
        "-H Cache-Control:must-revalidate",
      );
      expect(existsSync(marker)).toBe(false);
    });

    it("puts the previous additions and certificate files back with the previous site when Caddy refuses them", () => {
      // What the server serves now: an earlier certificate, its key and client certificate.
      const served = {
        "origin.pem": "# the certificate Caddy serves now\n",
        "origin.key": "# its key\n",
        "pull.pem": "# the client certificate it trusts now\n",
      };
      writeAll(join(work, "srv", "edge", "tls", "shop"), served);
      expect(
        run(steps().upload, { OPSCREW_ORIGIN_TLS: `${origin.certificate}${origin.key}` }).status,
      ).toBe(0);
      server({ ".env": OLD }, [OLD]);
      writeAll(join(work, "srv", "edge", "sites"), {
        "shop.caddy": "# the site Caddy serves now\n",
        "shop.additions": "# the additions Caddy serves now\n",
      });
      const start = run(steps().start, { CADDY_RELOAD_FAIL: "1" });
      expect(start.status).toBe(1);
      expect(start.output).toContain("or your additions (opscrew/proxy/additions.caddy)");
      expect(readFileSync(edgeSite("shop.caddy"), "utf8")).toBe("# the site Caddy serves now\n");
      expect(readFileSync(edgeSite("shop.additions"), "utf8")).toBe(
        "# the additions Caddy serves now\n",
      );
      for (const [name, content] of Object.entries(served)) expect(readTls(name)).toBe(content);
      // The marker stays, so the next deploy has Caddy load the files that are there.
      expect(readdirSync(join(work, "srv", "edge", "tls", "shop")).sort()).toEqual([
        ".reload",
        "origin.key",
        "origin.pem",
        "pull.pem",
      ]);
      expect(containers()).toEqual([OLD]);
    });

    it("keeps no earlier certificate files once Caddy took the new ones", () => {
      writeAll(join(work, "srv", "edge", "tls", "shop"), {
        "origin.pem": "# an earlier certificate\n",
        "origin.key": "# its key\n",
        "pull.pem": "# an earlier client certificate\n",
      });
      expect(
        run(steps().upload, { OPSCREW_ORIGIN_TLS: `${origin.certificate}${origin.key}` }).status,
      ).toBe(0);
      const start = run(steps().start);
      expect(start.status, start.output).toBe(0);
      expect(readTls("origin.pem")).toBe(origin.certificate);
      expect(readTls("pull.pem")).toBe(pull);
      expect(readdirSync(join(work, "srv", "edge", "tls", "shop")).sort()).toEqual([
        "origin.key",
        "origin.pem",
        "pull.pem",
      ]);
    });

    it("removes first additions and certificate files Caddy refuses", () => {
      expect(
        run(steps().upload, { OPSCREW_ORIGIN_TLS: `${origin.certificate}${origin.key}` }).status,
      ).toBe(0);
      const start = run(steps().start, { CADDY_RELOAD_FAIL: "1" });
      expect(start.status).toBe(1);
      expect(existsSync(edgeSite("shop.additions"))).toBe(false);
      expect(existsSync(edgeSite("shop.caddy"))).toBe(false);
      // The new ones are gone too: there was nothing before them.
      expect(readdirSync(join(work, "srv", "edge", "tls", "shop"))).toEqual([".reload"]);
    });
  });

  describe("the shared edge", () => {
    const edgeFile = (name: string) => join(work, "srv", "edge", name);
    const serverEdge = () => readFileSync(edgeFile("compose.yaml"), "utf8");
    /** The server's edge Compose file from another app's deploy, stamped `version`. */
    const otherEdge = (version: number) => {
      const content = `name: opscrew-edge\n${EDGE_VERSION_KEY}: ${version}\n# another app's edge\n`;
      writeFileSync(edgeFile("compose.yaml"), content);
      return content;
    };
    const edgeCalls = () =>
      file("projects.log")
        .split("\n")
        .filter((line) => line.startsWith("opscrew-edge "));

    it("keeps the server's edge when the uploaded one is older, and still adds the app's site", () => {
      const theirs = otherEdge(EDGE_VERSION + 1);
      const start = run(rolling.start);
      expect(start.status, start.output).toBe(0);
      expect(serverEdge()).toBe(theirs);
      expect(start.output).toContain(
        `The server's shared edge (version ${EDGE_VERSION + 1}) is newer than this app's (${EDGE_VERSION}), so it stays.`,
      );
      expect(readFileSync(edgeFile("sites/shop.caddy"), "utf8")).toBe(
        renderCaddyfile(plan, ctx).content,
      );
      expect(edgeCalls().slice(0, 2)).toEqual([
        "opscrew-edge up -d --wait --remove-orphans",
        "opscrew-edge exec -T caddy curl -sS --fail-with-body -H Content-Type:text/caddyfile --data-binary @/etc/caddy/Caddyfile http://127.0.0.1:2019/load",
      ]);
    });

    it("keeps the server's edge when the uploaded one is the same file", () => {
      const same = renderEdgeCompose(plan).content;
      writeFileSync(edgeFile("compose.yaml"), same);
      const start = run(rolling.start);
      expect(start.status, start.output).toBe(0);
      expect(serverEdge()).toBe(same);
      expect(start.output).not.toContain("shared edge");
    });

    it("replaces the server's edge of the same version when its content differs", () => {
      otherEdge(EDGE_VERSION);
      const start = run(rolling.start);
      expect(start.status, start.output).toBe(0);
      expect(serverEdge()).toBe(renderEdgeCompose(plan).content);
      expect(start.output).toContain(
        "OpsCrew's shared edge on this server now has this app's settings (its ports, and the Cloudflare addresses it trusts).",
      );
    });

    it("an app moved from the tunnel to serving directly gets the public ports on its server", () => {
      const tunnelled = testPlan({ provider: "own", access: "tunnel", domain: "shop.example.com" });
      const direct = testPlan({ provider: "own" });
      // The server's edge from the app's last deploy, in tunnel mode: loopback only.
      writeFileSync(edgeFile("compose.yaml"), renderEdgeCompose(tunnelled).content);
      expect(serverEdge()).toContain("127.0.0.1:18080:80");
      uploaded(direct);
      const start = run(scripts(direct).start);
      expect(start.status, start.output).toBe(0);
      expect(serverEdge()).toBe(renderEdgeCompose(direct).content);
      expect(parse(serverEdge()).services.caddy.ports).toEqual(["80:80", "443:443", "443:443/udp"]);
    });

    it("replaces the server's edge with a newer upload", () => {
      otherEdge(EDGE_VERSION - 1);
      const start = run(rolling.start);
      expect(start.status, start.output).toBe(0);
      expect(serverEdge()).toBe(renderEdgeCompose(plan).content);
      expect(start.output).toContain(
        `OpsCrew's shared edge on this server is now version ${EDGE_VERSION}.`,
      );
    });

    it("sets the edge up on the first deploy: its network, its file, then Caddy and kamal-proxy", () => {
      const start = run(rolling.start);
      expect(start.status, start.output).toBe(0);
      expect(serverEdge()).toBe(renderEdgeCompose(plan).content);
      expect(existsSync(join(work, "network-opscrew-edge"))).toBe(true);
      const calls = dockerCalls().split("\n");
      const at = (text: string) => calls.findIndex((line) => line.includes(text));
      // Under the lock, the network comes before per-app kamal-proxy and the app's switch, which
      // finishes before the shared edge reloads Caddy to point at `<app>-kamal-proxy`.
      expect(file("flock.log")).toBe("flock 7\nflock 9");
      expect(at("docker network create opscrew-edge")).toBeGreaterThan(at("docker compose pull"));
      expect(at("docker network create opscrew-edge")).toBeLessThan(at(" up -d --wait"));
      expect(at(" up -d --wait")).toBeLessThan(at("exec -T caddy curl"));
      expect(at("--scale app=1 app")).toBeLessThan(at("exec -T caddy curl"));
      expect(routed()).toBe(NEW);
    });

    it("puts the app's previous site back when Caddy refuses the new one, and stops before the switch", () => {
      server({ ".env": OLD }, [OLD]);
      mkdirSync(edgeFile("sites"));
      writeFileSync(edgeFile("sites/shop.caddy"), "# the site Caddy serves now\n");
      const start = run(rolling.start, { CADDY_RELOAD_FAIL: "1" });
      expect(start.status).toBe(1);
      expect(start.output).toContain("Error: ambiguous site definition: :80");
      expect(start.output).toContain(
        "::error::OpsCrew's shared edge on the server (Caddy and kamal-proxy, in ",
      );
      expect(start.output).toContain(
        "did not accept this app's site (opscrew/runtime/edge/sites/shop.caddy), so the new version was not started, the previous version keeps serving and Caddy keeps the site it had.",
      );
      expect(readFileSync(edgeFile("sites/shop.caddy"), "utf8")).toBe(
        "# the site Caddy serves now\n",
      );
      expect(containers()).toEqual([OLD]);
      expect(routed()).toBe(OLD);
      expect(read(".env")).toBe(`APP_IMAGE=${OLD}`);

      resetCalls();
      expect(run(rolling.rollback).output).toContain("still runs the version it had");
    });

    it("removes a first site Caddy refuses, or that the edge could not start with", () => {
      for (const failure of ["CADDY_RELOAD_FAIL", "EDGE_UP_FAIL"]) {
        const start = run(rolling.start, { [failure]: "1" });
        expect(start.status, failure).toBe(1);
        expect(existsSync(edgeFile("sites/shop.caddy")), failure).toBe(false);
        expect(containers(), failure).toEqual([]);
      }
    });

    describe("Caddy's memory limit (target.caddyMemoryMb)", () => {
      /** `plan` with Caddy at `mb`. */
      const caddyAt = (mb: number) =>
        DeployPlanSchema.parse({ ...plan, target: { ...plan.target, caddyMemoryMb: mb } });
      /** Caddy's mem_limit and memswap_limit in the server's edge file. */
      const serverCaddy = () => {
        const { caddy } = parse(serverEdge()).services;
        return [caddy.mem_limit, caddy.memswap_limit];
      };
      /** Another app's site on the edge. */
      const otherSite = () => {
        mkdirSync(edgeFile("sites"), { recursive: true });
        writeFileSync(edgeFile("sites/blog.caddy"), "blog.example.com {\n}\n");
      };

      it("keeps the server's larger limit while another app has a site on the edge", () => {
        otherSite();
        const raised = renderEdgeCompose(caddyAt(256)).content;
        writeFileSync(edgeFile("compose.yaml"), raised);
        const start = run(rolling.start);
        expect(start.status, start.output).toBe(0);
        expect(serverEdge()).toBe(raised);
        expect(start.output).toContain(
          "Caddy keeps this server's memory limit of 256 MB, which is larger than this app's 128 MB (target.caddyMemoryMb): the OpsCrew apps on the server share it.",
        );
        expect(start.output).not.toContain("now has this app's settings");
        // The app's own upload stays as it came, and the resolved copy goes.
        expect(read("edge/compose.yaml")).toBe(renderEdgeCompose(plan).content.trim());
        expect(existsSync(appFile(".edge.resolved"))).toBe(false);
      });

      it("keeps it when the upload is a newer edge, which still replaces the server's", () => {
        otherSite();
        const older = renderEdgeCompose(caddyAt(256)).content.replace(
          `${EDGE_VERSION_KEY}: ${EDGE_VERSION}`,
          `${EDGE_VERSION_KEY}: ${EDGE_VERSION - 1}`,
        );
        writeFileSync(edgeFile("compose.yaml"), older);
        const start = run(rolling.start);
        expect(start.status, start.output).toBe(0);
        expect(serverEdge()).toBe(renderEdgeCompose(caddyAt(256)).content);
        expect(start.output).toContain(
          `OpsCrew's shared edge on this server is now version ${EDGE_VERSION}.`,
        );
      });

      it("takes the upload's limit when it is larger", () => {
        otherSite();
        writeFileSync(edgeFile("compose.yaml"), renderEdgeCompose(caddyAt(128)).content);
        uploaded(caddyAt(256));
        const start = run(rolling.start);
        expect(start.status, start.output).toBe(0);
        expect(serverEdge()).toBe(renderEdgeCompose(caddyAt(256)).content);
        expect(serverCaddy()).toEqual(["256m", "256m"]);
        expect(start.output).not.toContain("Caddy keeps");
      });

      it("takes the app's own limit, a lower one too, while no other app has a site on the edge", () => {
        writeFileSync(edgeFile("compose.yaml"), renderEdgeCompose(caddyAt(256)).content);
        // The app's own site from its last deploy does not count.
        mkdirSync(edgeFile("sites"), { recursive: true });
        writeFileSync(edgeFile("sites/shop.caddy"), renderCaddyfile(plan, ctx).content);
        const start = run(rolling.start);
        expect(start.status, start.output).toBe(0);
        expect(serverEdge()).toBe(renderEdgeCompose(plan).content);
        expect(serverCaddy()).toEqual(["128m", "128m"]);
        expect(start.output).not.toContain("Caddy keeps");
      });
    });

    describe("with two apps on one server", () => {
      const cloudflare = (domain: string, www: boolean) => ({
        provider: "cloudflare",
        domain,
        zone: "example.com",
        proxied: true,
        www,
      });
      const shop = DeployPlanSchema.parse({ ...plan, dns: cloudflare("example.com", true) });
      const blog = withProcesses(
        DeployPlanSchema.parse({
          ...plan,
          app: { ...plan.app, name: "blog" },
          dns: cloudflare("blog.example.com", false),
        }),
        { workers: [{ name: "worker", command: "node worker.js" }] },
      );
      /** Every file of the app's folder on the server, by path. */
      const folder = (app: string) => {
        const root = join(work, "srv", "apps", app);
        const files: Record<string, string> = {};
        const walk = (dir: string) => {
          for (const entry of readdirSync(dir, { withFileTypes: true })) {
            const path = join(dir, entry.name);
            if (entry.isDirectory()) walk(path);
            else
              files[path.slice(root.length + 1).replaceAll("\\", "/")] = readFileSync(path, "utf8");
          }
        };
        walk(root);
        return files;
      };
      // Give blog its own image repository so deploying blog exercises cross-app isolation without
      // matching shop's repository during old-image pruning.
      const BLOG_NEW = NEW.replace("/shop@", "/blog@");
      const deploy = (p: DeployPlan) => {
        repo(p);
        const steps = scripts(p);
        const upload = run(steps.upload, { OPSCREW_APP_ENV: `APP=${p.app.name}` }, p.app.name);
        expect(upload.status, upload.output).toBe(0);
        const start = run(
          steps.start,
          p.app.name === "blog" ? { IMAGE: BLOG_NEW } : {},
          p.app.name,
        );
        expect(start.status, start.output).toBe(0);
        return steps;
      };

      it("deploys each in its own folder and project, the edge serving both", () => {
        rmSync(join(work, "srv", "apps", "shop"), { recursive: true });
        deploy(shop);
        const shopFolder = folder("shop");
        const shopContainers = file("containers-shop");
        const shopRoute = file("routes/shop");
        const edgeAfterShop = serverEdge();
        resetCalls();

        const blogSteps = deploy(blog);
        // Not a word of blog's scripts names shop's folder or project.
        for (const script of Object.values(blogSteps)) {
          expect(script).not.toMatch(/\/srv\/apps\/shop|\bshop\b/);
        }
        // Every Compose call of blog's deploy is in blog's project or the edge's.
        const projects = file("projects.log")
          .split("\n")
          .map((line) => line.split(" ")[0]);
        expect(new Set(projects)).toEqual(new Set(["blog", "opscrew-edge"]));
        expect(dockerCalls()).not.toContain("shop");

        // shop is untouched: its files, its containers and its route.
        expect(folder("shop")).toEqual(shopFolder);
        expect(file("containers-shop")).toBe(shopContainers);
        expect(file("routes/shop")).toBe(shopRoute);
        // blog runs in its own project, with its own route and hostname on the same edge.
        expect(containers("blog")).toEqual([BLOG_NEW]);
        expect(routed("blog")).toBe(BLOG_NEW);
        expect(file("routes/blog")).toMatch(/^blog-app-\d+:3000$/);
        expect(processImages()).toEqual({});
        expect(file("processes-blog")).toMatch(/^p\d+ worker /);
        expect(read("app.env", "blog")).toBe("APP=blog");
        expect(read("app.env")).toBe("APP=shop");
        expect(serverEdge()).toBe(edgeAfterShop);
        expect(readdirSync(join(work, "srv", "edge", "sites")).sort()).toEqual([
          "blog.caddy",
          "shop.caddy",
        ]);
        expect(file("projects.log")).toContain(
          "blog exec -T app-proxy kamal-proxy deploy blog --target blog-app-",
        );
        expect(file("projects.log")).toMatch(
          /deploy blog --target blog-app-\d+:3000 --host blog\.example\.com --health-check-path/,
        );
      });

      it("gives Caddy the larger app's limit, whichever app deploys, and never switches it back", () => {
        rmSync(join(work, "srv", "apps", "shop"), { recursive: true });
        const big = DeployPlanSchema.parse({
          ...shop,
          target: { ...shop.target, caddyMemoryMb: 256 },
        });
        deploy(big);
        const raised = serverEdge();
        expect(parse(raised).services.caddy.mem_limit).toBe("256m");
        // blog sets no limit (128 MB); each deploy, in turn, leaves the server's edge as it is.
        for (const p of [blog, big, blog, big]) {
          repo(p);
          const steps = scripts(p);
          expect(run(steps.upload, {}, p.app.name).status).toBe(0);
          const start = run(steps.start, {}, p.app.name);
          expect(start.status, start.output).toBe(0);
          expect(serverEdge(), p.app.name).toBe(raised);
          expect(start.output).not.toContain("now has this app's settings");
          expect(start.output).not.toContain("is now version");
        }
      });

      it("gives kamal-proxy only the domain: the edge's proxy redirects www itself", () => {
        expect(scripts(shop).start).toContain(
          " kamal-proxy deploy shop --target \"${name#/}:3000\" --host example.com --health-check-path '/api/health' ",
        );
        expect(scripts(shop).rollback).toContain(" --host example.com --health-check-path ");
        expect(scripts(shop).start).not.toContain("--canonical-host");
      });

      it("rolls one app back without touching the other", () => {
        server({ ".env": OLD }, [OLD]);
        deploy(shop);
        const shopFolder = folder("shop");
        const shopContainers = file("containers-shop");
        const steps = scripts(blog);
        repo(blog);
        expect(run(steps.upload, {}, "blog").status).toBe(0);
        writeFileSync(appFile(".env", "blog"), `APP_IMAGE=${OLD}\n`);
        expect(run(steps.start, { CRASH: "worker" }, "blog").status).toBe(1);
        resetCalls();
        const rollback = run(steps.rollback, {}, "blog");
        expect(rollback.output).toContain("restored the previous version");
        expect(routed("blog")).toBe(OLD);
        expect(
          new Set(
            file("projects.log")
              .split("\n")
              .map((l) => l.split(" ")[0]),
          ),
        ).toEqual(new Set(["blog"]));
        expect(folder("shop")).toEqual(shopFolder);
        expect(file("containers-shop")).toBe(shopContainers);
        expect(routed()).toBe(NEW);
      });
    });
  });

  describe("the nginx edge, certbot's first certificate and the proxy switch", () => {
    const dns = (proxied: boolean) => ({
      provider: "cloudflare",
      domain: "shop.example.com",
      zone: "example.com",
      proxied,
      www: false,
    });
    /** The plan on `edge`, its hostname not proxied by Cloudflare (certbot's) unless `proxied`. */
    const on = (edge: "caddy" | "nginx", proxied = false) =>
      DeployPlanSchema.parse({ ...plan, target: { ...plan.target, edge }, dns: dns(proxied) });
    const nginxPlan = on("nginx");
    const edgeFile = (name: string) => join(work, "srv", "edge", name);
    const readEdge = (name: string) =>
      existsSync(edgeFile(name)) ? readFileSync(edgeFile(name), "utf8") : undefined;
    const site = (p: DeployPlan, name: string) =>
      renderEdgeSite(p, ctx).find((f) => f.path.endsWith(`/${name}`))?.content;
    const at = (text: string) =>
      dockerCalls()
        .split("\n")
        .findIndex((line) => line.includes(text));
    const certificate = () => {
      mkdirSync(join(work, "letsencrypt", "live", "shop"), { recursive: true });
      writeFileSync(join(work, "letsencrypt", "live", "shop", "fullchain.pem"), "# issued\n");
    };

    beforeEach(() => uploaded(nginxPlan));

    it("gets the first certificate: HTTP-only site, certbot, then the HTTPS site, all before the switch", () => {
      const start = run(scripts(nginxPlan).start);
      expect(start.status, start.output).toBe(0);
      expect(readEdge("sites/shop.conf")).toBe(site(nginxPlan, "shop.conf"));
      // nginx and certbot run as the deploy user, from the edge's .env.
      const uid = spawnSync("sh", ["-c", "id -u"], { encoding: "utf8" }).stdout.trim();
      expect(readEdge(".env")).toContain(`OPSCREW_DEPLOY_UID=${uid}\n`);
      const order = [
        "kamal-proxy deploy shop",
        "--entrypoint chown certbot",
        "--entrypoint test certbot -f /etc/letsencrypt/live/shop/fullchain.pem",
        " up -d --wait --remove-orphans",
        "exec -T nginx sh -c nginx -t -q && nginx -s reload",
        "--entrypoint certbot certbot certonly",
        "--entrypoint sh certbot -c",
      ].map(at);
      expect(order.every((n) => n >= 0)).toBe(true);
      expect([...order].sort((a, b) => a - b)).toEqual(order);
      // The second reload, with the HTTPS site, comes after certbot.
      expect(file("nginx-reloads")).toBe("2");
      expect(dockerCalls()).toContain(
        "--cert-name shop --domains shop.example.com --deploy-hook touch /var/www/reload/flag",
      );
      // renew_before_expiry written at the top of the renewal file, once.
      const renewal = () => readFileSync(join(work, "letsencrypt", "renewal", "shop.conf"), "utf8");
      expect(renewal()).toBe("renew_before_expiry = 45 days\nversion = 5.8.0\n[renewalparams]\n");
      resetCalls();
      expect(run(scripts(nginxPlan).start).status).toBe(0);
      expect(renewal()).toBe("renew_before_expiry = 45 days\nversion = 5.8.0\n[renewalparams]\n");
      expect(routed()).toBe(NEW);
    });

    it("keeps the site on HTTP when certbot fails, and ends with certbot's reason and the rate limits", () => {
      server({ ".env": OLD }, [OLD]);
      const start = run(scripts(nginxPlan).start, { CERTBOT_FAIL: "1" });
      expect(start.status).toBe(1);
      expect(start.output).toContain("too many certificates (5) already issued");
      expect(start.output).toContain(
        "::error::certbot could not get the certificate for shop.example.com, so the site stays on HTTP only, and the new version was not started. certbot's reason is above. Let's Encrypt issues at most 5 certificates a week for the same hostnames and allows 5 failed validations an hour for each hostname",
      );
      expect(readEdge("sites/shop.conf")).toBe(site(nginxPlan, "shop.http.conf"));
      expect(containers()).toEqual([OLD]);
      expect(routed()).toBe(OLD);
    });

    it("serves the HTTPS site at once when certbot already has the certificate", () => {
      certificate();
      const start = run(scripts(nginxPlan).start, { CERTBOT_FAIL: "1" });
      expect(start.status).toBe(1);
      expect(start.output).toContain(
        "so the site keeps its current certificate (which may not cover every hostname), and the new version was not started.",
      );
      expect(readEdge("sites/shop.conf")).toBe(site(nginxPlan, "shop.conf"));
    });

    it("puts the HTTP-only site back when nginx refuses the HTTPS one after certbot", () => {
      const start = run(scripts(nginxPlan).start, { NGINX_RELOAD_FAIL: "2" });
      expect(start.status).toBe(1);
      expect(start.output).toContain("nginx: [emerg] cannot load certificate");
      expect(start.output).toContain(
        "::error::nginx did not accept this app's site (opscrew/runtime/edge/sites/shop.conf) with certbot's certificate, so the site it had stays (on HTTP only before its first certificate), and the new version was not started.",
      );
      expect(readEdge("sites/shop.conf")).toBe(site(nginxPlan, "shop.http.conf"));
    });

    it("keeps the HTTPS site the app had when nginx refuses the new one after certbot", () => {
      certificate();
      mkdirSync(edgeFile("sites"), { recursive: true });
      writeFileSync(edgeFile("sites/shop.conf"), "# the HTTPS site nginx serves now\n");
      const start = run(scripts(nginxPlan).start, { NGINX_RELOAD_FAIL: "2" });
      expect(start.status).toBe(1);
      expect(readEdge("sites/shop.conf")).toBe("# the HTTPS site nginx serves now\n");
    });

    it("tries certbot once more when another certbot held its lock, without blaming the rate limits", () => {
      const start = run(scripts(nginxPlan).start, { CERTBOT_LOCKED: "1" });
      expect(start.status, start.output).toBe(0);
      expect(start.output).toContain("Another instance of Certbot is already running.");
      expect(start.output).not.toContain("Let's Encrypt issues");
      const calls = dockerCalls().split("\n");
      expect(calls.filter((line) => line.includes("certbot certonly"))).toHaveLength(2);
      expect(calls).toContain("sleep 10");
      expect(readEdge("sites/shop.conf")).toBe(site(nginxPlan, "shop.conf"));
    });

    it("puts Caddy back, serving HTTPS as before, when certbot fails during the switch to nginx", () => {
      const caddy = on("caddy");
      const caddyEdge = renderEdgeCompose(caddy).content;
      writeFileSync(edgeFile("compose.yaml"), caddyEdge);
      const served = {
        "sites/shop.caddy": "# the site Caddy serves now\n",
        "sites/shop.additions": "# the additions Caddy serves now\n",
        "tls/shop/origin.pem": "# the certificate Caddy serves now\n",
        "tls/shop/origin.key": "# its key\n",
        "tls/shop/pull.pem": "# the client certificate it trusts now\n",
      };
      writeAll(join(work, "srv", "edge"), served);
      server({ ".env": OLD }, [OLD]);
      const start = run(scripts(nginxPlan).start, { CERTBOT_FAIL: "1" });
      expect(start.status).toBe(1);
      expect(start.output).toContain(
        "::error::certbot could not get the certificate for shop.example.com, so the server keeps Caddy as its proxy, and the new version was not started.",
      );
      expect(readEdge("compose.yaml")).toBe(caddyEdge);
      for (const [name, content] of Object.entries(served)) expect(readEdge(name)).toBe(content);
      expect(readEdge("sites/shop.conf")).toBeUndefined();
      // Caddy started again, without nginx and certbot.
      expect(
        file("projects.log")
          .split("\n")
          .filter((line) => line === "opscrew-edge up -d --wait --remove-orphans"),
      ).toHaveLength(2);
      expect(containers()).toEqual([OLD]);
    });

    it("runs no certbot for an app whose hostnames all have the origin certificate", () => {
      const proxied = on("nginx", true);
      const c: RuntimeContext = { ...ctx, originTls: { hostnames: ["shop.example.com"] } };
      const start = parse(workflowWithScripts(proxied, c).content).jobs.deploy.steps.find(
        (s: Step) => s.id === "start",
      ).run;
      expect(start).not.toContain("certonly");
      expect(start).not.toContain("http.conf");
      expect(start).toContain('  put edge/sites/shop.conf "$EDGE_DIR"/sites/shop.conf\n');
      // The chown still runs: certbot's volumes stay the deploy user's.
      expect(start).toContain("--entrypoint chown certbot");
    });

    it("switches the server from Caddy to nginx, stating the interruption, and keeps kamal-proxy and the apps", () => {
      const caddy = on("caddy");
      writeFileSync(edgeFile("compose.yaml"), renderEdgeCompose(caddy).content);
      mkdirSync(edgeFile("sites"), { recursive: true });
      writeFileSync(edgeFile("sites/shop.caddy"), renderCaddyfile(caddy, ctx).content);
      server({ ".env": OLD }, [OLD]);
      const start = run(scripts(nginxPlan).start);
      expect(start.status, start.output).toBe(0);
      expect(start.output).toContain(
        "::notice::OpsCrew switches this server's proxy from Caddy to nginx (target.edge in opscrew/plan.yaml). kamal-proxy and the apps keep running; the sites stop for a few seconds while nginx starts, and hostnames not proxied by Cloudflare have no HTTPS for under a minute while certbot gets their certificates.",
      );
      expect(readEdge("compose.yaml")).toBe(renderEdgeCompose(nginxPlan).content);
      // Compose stops Caddy (no longer in the file) and starts nginx; only the app is replaced.
      expect(file("projects.log")).toContain("opscrew-edge up -d --wait --remove-orphans");
      expect(readEdge("sites/shop.caddy")).toBeUndefined();
      expect(readEdge("sites/shop.conf")).toBe(site(nginxPlan, "shop.conf"));
      expect(at("kamal-proxy deploy shop")).toBeLessThan(at("certonly"));
      expect(routed()).toBe(NEW);
    });

    it("puts Caddy back when the switch to nginx fails", () => {
      const caddy = on("caddy");
      const caddyEdge = renderEdgeCompose(caddy).content;
      writeFileSync(edgeFile("compose.yaml"), caddyEdge);
      mkdirSync(edgeFile("sites"), { recursive: true });
      writeFileSync(edgeFile("sites/shop.caddy"), "# the site Caddy serves now\n");
      server({ ".env": OLD }, [OLD]);
      const start = run(scripts(nginxPlan).start, { EDGE_UP_FAIL: "1" });
      expect(start.status).toBe(1);
      expect(start.output).toContain(
        "::error::The switch to nginx did not work, so the server keeps Caddy as its proxy.",
      );
      expect(readEdge("compose.yaml")).toBe(caddyEdge);
      expect(readEdge("sites/shop.caddy")).toBe("# the site Caddy serves now\n");
      expect(readEdge("sites/shop.conf")).toBeUndefined();
      // The previous edge started again, without the new proxy's containers.
      expect(
        file("projects.log")
          .split("\n")
          .filter((line) => line === "opscrew-edge up -d --wait --remove-orphans"),
      ).toHaveLength(2);
      expect(containers()).toEqual([OLD]);
    });

    it("switches the server from nginx back to Caddy, which keeps its own certificates", () => {
      const caddy = on("caddy");
      writeFileSync(edgeFile("compose.yaml"), renderEdgeCompose(nginxPlan).content);
      mkdirSync(edgeFile("sites"), { recursive: true });
      writeFileSync(edgeFile("sites/shop.conf"), site(nginxPlan, "shop.conf") ?? "");
      uploaded(caddy);
      const start = run(scripts(caddy).start);
      expect(start.status, start.output).toBe(0);
      expect(start.output).toContain(
        "::notice::OpsCrew switches this server's proxy from nginx to Caddy (target.edge in opscrew/plan.yaml).",
      );
      expect(start.output).toContain("while Caddy gets their certificates.");
      expect(readEdge("compose.yaml")).toBe(renderEdgeCompose(caddy).content);
      expect(readEdge("sites/shop.conf")).toBeUndefined();
      expect(readEdge("sites/shop.caddy")).toBe(renderCaddyfile(caddy, ctx).content);
      expect(dockerCalls()).not.toContain("certbot");
    });

    it("never switches the proxy of a server that already runs the plan's", () => {
      writeFileSync(edgeFile("compose.yaml"), renderEdgeCompose(nginxPlan).content);
      certificate();
      const start = run(scripts(nginxPlan).start);
      expect(start.status, start.output).toBe(0);
      expect(start.output).not.toContain("switches this server's proxy");
    });

    it("takes a deploy's old additions and origin files off the server, and back when the proxy refuses the site", () => {
      const caddy = on("caddy");
      uploaded(caddy);
      const served = {
        "sites/shop.caddy": "# the site Caddy serves now\n",
        "sites/shop.additions": "# the additions Caddy serves now\n",
        "tls/shop/origin.pem": "# the certificate\n",
        "tls/shop/origin.key": "# its key\n",
        "tls/shop/pull.pem": "# the client certificate\n",
      };
      writeAll(join(work, "srv", "edge"), served);
      const refused = run(scripts(caddy).start, { CADDY_RELOAD_FAIL: "1" });
      expect(refused.status).toBe(1);
      for (const [name, content] of Object.entries(served)) expect(readEdge(name)).toBe(content);
      const start = run(scripts(caddy).start);
      expect(start.status, start.output).toBe(0);
      expect(readEdge("sites/shop.additions")).toBeUndefined();
      expect(existsSync(edgeFile("tls/shop"))).toBe(false);
    });
  });

  describe("a rollback's start: rollback as the server script's $2", () => {
    const NO_RELEASE =
      "A rollback runs no release command: the data and the schema stay as they are.";
    /** The calls only the release command makes: the one-off container and its image. */
    const releaseCall = (call: string) =>
      call === "docker compose run --rm --no-deps -T release" ||
      call.startsWith("run image=") ||
      (call.startsWith("docker ps ") && call.includes("compose.service=release "));
    /** The fake's calls with the test's folder, which each setUp makes anew, as `WORK`. */
    const calls = () => dockerCalls().replaceAll(work, "WORK").split("\n");
    /** OLD running with its workers and cron, and an earlier release's output on the server. */
    const deployed = () => {
      server({ ".env": OLD, ".env.previous": OLDER }, [OLD]);
      runningProcesses(OLD);
      writeFileSync(appFile("release.log"), "the last release's output\n");
    };

    /** A rollback dispatch's step environment: verify's commit tag, and the mode. */
    const COMMIT = "e".repeat(40);
    const DISPATCH = { MODE: "rollback", TAG: `ghcr.io/acme/shop:${COMMIT}` };
    const summary = () => file("summary");
    /** No server address and no registry token reaches the run's log. */
    const noLeak = (output: string) => {
      expect(output).not.toContain("203.0.113.10");
      expect(output).not.toContain("registry-token-placeholder");
    };

    it("makes a push's calls as a start without $2, the switch's default", () => {
      deployed();
      const plain = run(withoutMode(withWorkers.start));
      expect(plain.status, plain.output).toBe(0);
      const before = calls();
      expect(before).toContain("docker compose run --rm --no-deps -T release");
      expect(plain.output).not.toContain(NO_RELEASE);

      setUp();
      deployed();
      const push = run(withWorkers.start);
      expect(push.status, push.output).toBe(0);
      expect(calls()).toEqual(before);
      expect(push.output).not.toContain(NO_RELEASE);
      expect(summary()).toBe("");
    });

    it("runs no release command in a rollback dispatch and says so; the rest is a push's", () => {
      deployed();
      expect(run(withWorkers.start).status).toBe(0);
      const deploy = calls();

      setUp();
      deployed();
      const rollback = run(withWorkers.start, DISPATCH);
      expect(rollback.status, rollback.output).toBe(0);
      expect(rollback.output).toContain(NO_RELEASE);
      expect(dockerCalls()).not.toContain("compose run");
      expect(read("release.log")).toBe("the last release's output");
      // The switch, the workers and their 30-second check, exactly as a deploy (with local image
      // inspection replacing pull when the rollback target digest is already present on the server).
      expect(calls()).toEqual(
        deploy
          .filter((call) => !releaseCall(call))
          .map((call) => (call === "docker compose pull" ? `docker image inspect ${NEW}` : call)),
      );
      expect(dockerCalls()).toContain("sleep 30");
      expect(routed()).toBe(NEW);
      expect(read(".env")).toBe(`APP_IMAGE=${NEW}`);
      expect(read(".env.previous")).toBe(`APP_IMAGE=${OLD}`);
      expect(processImages()).toEqual({ worker: NEW, beat: NEW, cron: NEW });
      noLeak(rollback.output);
      // The summary waits for the check from outside: its own step, after the health step.
      expect(summary()).toBe("");
      const said = run(withWorkers.rolledBack, DISPATCH);
      expect(said.status, said.output).toBe(0);
      expect(summary()).toBe(
        `Rolled back to \`${NEW}\` (built from \`${COMMIT}\`): no build, no release command.`,
      );
      noLeak(said.output);
    });

    it("names the commit of another environment's commit tag in the summary", () => {
      const tag = `ghcr.io/acme/shop:${COMMIT}-staging`;
      expect(run(rolling.rolledBack, { ...DISPATCH, TAG: tag }).status).toBe(0);
      expect(summary()).toBe(
        `Rolled back to \`${NEW}\` (built from \`${COMMIT}\`): no build, no release command.`,
      );
    });

    it("removes a copy that fails its health check, as a deploy does, and says the rollback failed", () => {
      server({ ".env": OLD }, [OLD]);
      mkdirSync(join(work, "routes"));
      writeFileSync(join(work, "routes", "shop"), "shop-app-90:3000\n");
      const start = run(release.start, { ...DISPATCH, UNHEALTHY: NEW });
      expect(start.status).toBe(1);
      expect(start.output).toContain(NO_RELEASE);
      expect(start.output).toContain("::error::The new version did not pass its health check");
      expect(dockerCalls()).toContain("docker rm -f c1");
      expect(dockerCalls()).not.toContain("compose run");
      expect(containers()).toEqual([OLD]);
      expect(routed()).toBe(OLD);
      expect(read(".env")).toBe(`APP_IMAGE=${OLD}`);
      expect(read(".failed-deploy/about")).toContain("failed=health");
      expect(summary()).toBe("");

      const back = run(release.rollback, DISPATCH);
      expect(back.status).toBe(1);
      expect(back.output.trim()).toBe(
        "::error::The rollback failed before the earlier version took traffic; the server still runs the version it had.",
      );
      noLeak(`${start.output}${back.output}`);
    });

    it("is switched back when the check from outside fails, as a deploy is, and says so", () => {
      for (const scripts of [rolling, recreate]) {
        setUp();
        server({ ".env": OLD, ".env.previous": OLDER }, [OLD]);
        const start = run(scripts.start, DISPATCH);
        expect(start.status, start.output).toBe(0);
        expect(routed()).toBe(NEW);

        resetCalls();
        const back = run(scripts.rollback, DISPATCH);
        expect(back.status).toBe(1);
        expect(back.output.trim()).toBe(
          "::error::The rollback failed: the earlier version did not pass its checks, so OpsCrew put back the version that ran before the rollback.",
        );
        expect(containers()).toEqual([OLD]);
        expect(routed()).toBe(OLD);
        expect(read(".env")).toBe(`APP_IMAGE=${OLD}`);
        noLeak(back.output);
        // A rollback that failed its check from outside never says it rolled back.
        expect(summary()).not.toContain("Rolled back");
      }
    });

    it("says a push's failure as before", () => {
      server({ ".env": OLD, ".env.previous": OLDER }, [OLD]);
      expect(run(rolling.start).status).toBe(0);
      resetCalls();
      const back = run(rolling.rollback);
      expect(back.status).toBe(1);
      expect(back.output.trim()).toBe(
        "::error::The deploy failed; OpsCrew restored the previous version.",
      );
    });

    it("says what to do when the server cannot be reached for a rollback's switch back", () => {
      server({ ".env": NEW, ".env.previous": OLD }, [NEW]);
      const back = run(rolling.rollback, { ...DISPATCH, SSH_FAIL_AT: "1" });
      expect(back.status).toBe(1);
      expect(back.output).toContain(
        "::error::The rollback failed and OpsCrew could not put back the version that ran before it. Connect to the server and run `docker compose ps` in /srv/apps/shop.",
      );
      noLeak(back.output);
    });
  });

  describe("the failed copy's last lines", () => {
    const kept = (name: string) => read(`.failed-deploy/${name}`);
    /** `about`'s lines for this run's image and `why`. */
    const about = (why: string) => [
      `image=${NEW}`,
      expect.stringMatching(/^time=\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/),
      `failed=${why}`,
    ];
    /** The fake's last lines of `id`, both streams. */
    const lines = (id: string) =>
      `2026-10-31T10:00:00.000000000Z copy-line out of ${id}\n2026-10-31T10:00:01.000000000Z copy-line err of ${id}`;
    /** The call that keeps `id`'s lines comes before `then`. */
    const keptBefore = (id: string, then: string) => {
      const calls = dockerCalls().split("\n");
      const at = calls.indexOf(`docker logs --timestamps --tail 500 ${id}`);
      expect(at, `docker logs ${id}`).toBeGreaterThan(-1);
      expect(at).toBeLessThan(calls.indexOf(then));
    };
    /** No kept line and no server address reaches the workflow's log. */
    const noLeak = (output: string) => {
      expect(output).not.toContain("copy-line");
      expect(output).not.toContain("203.0.113.10");
    };

    it("keeps a copy's lines that failed its health check, before removing it (rolling)", () => {
      server({ ".env": OLD }, [OLD]);
      const start = run(rolling.start, { UNHEALTHY: NEW });
      expect(start.status).toBe(1);
      expect(kept("about")?.split("\n")).toEqual(about("health"));
      expect(kept("app.log")).toBe(lines("c1"));
      keptBefore("c1", "docker rm -f c1");
      expect(start.output).toContain(
        "Its last lines are kept on the server: `opscrew logs --failed`.",
      );
      noLeak(start.output);

      // The rollback step changes nothing: the copy never took traffic.
      resetCalls();
      noLeak(run(rolling.rollback).output);
      expect(kept("about")?.split("\n")).toEqual(about("health"));
    });

    it("keeps a copy's lines that failed its health check, and the switch back keeps them (recreate)", () => {
      server({ ".env": OLD }, [OLD]);
      const start = run(recreate.start, { UNHEALTHY: NEW });
      expect(start.status).toBe(1);
      expect(kept("about")?.split("\n")).toEqual(about("health"));
      expect(kept("app.log")).toBe(lines("c1"));
      keptBefore("c1", "docker rm -f c1");
      noLeak(start.output);

      resetCalls();
      const rollback = run(recreate.rollback);
      expect(rollback.output).toContain("restored the previous version");
      expect(kept("about")?.split("\n")).toEqual(about("health"));
      expect(kept("app.log")).toBe(lines("c1"));
      noLeak(rollback.output);
    });

    it("keeps a stopped worker's lines and names it, before the start script exits", () => {
      server({ ".env": OLD }, [OLD]);
      runningProcesses(OLD);
      const start = run(withWorkers.start, { STOP: "beat" });
      expect(start.status).toBe(1);
      const beat = file("processes-shop")
        .split("\n")
        .find((line) => line.split(" ")[1] === "beat")
        ?.split(" ")[0];
      expect(beat).toMatch(/^p\d+$/);
      expect(kept("about")?.split("\n")).toEqual(about("process beat"));
      expect(kept("beat.log")).toBe(lines(beat ?? ""));
      expect(kept("app.log")).toBeUndefined();
      keptBefore(beat ?? "", "docker logout ghcr.io");
      noLeak(start.output);

      // The switch back restarts the previous version and keeps the worker's lines.
      resetCalls();
      const rollback = run(withWorkers.rollback);
      expect(rollback.output).toContain("restored the previous version");
      expect(kept("about")?.split("\n")).toEqual(about("process beat"));
      expect(kept("beat.log")).toBe(lines(beat ?? ""));
      expect(kept("app.log")).toBeUndefined();
      noLeak(rollback.output);
    });

    it("keeps the replaced app container's lines when the check from outside failed", () => {
      for (const scripts of [rolling, recreate]) {
        setUp();
        server({ ".env": OLD }, [OLD]);
        expect(run(scripts.start).status).toBe(0);
        expect(kept("about")).toBeUndefined();

        resetCalls();
        const rollback = run(scripts.rollback);
        expect(rollback.output).toContain("restored the previous version");
        expect(kept("about")?.split("\n")).toEqual(about("check"));
        expect(kept("app.log")).toBe(lines("c1"));
        // Before the switch back replaces it.
        keptBefore(
          "c1",
          scripts === rolling
            ? "docker stop c1"
            : "docker compose up -d --no-deps --remove-orphans app",
        );
        noLeak(rollback.output);
      }
    });

    it("clears another image's failure first", () => {
      server({ ".env": OLD }, [OLD]);
      mkdirSync(appFile(".failed-deploy"));
      writeFileSync(
        appFile(".failed-deploy/about"),
        `image=${OLDER}\ntime=x\nfailed=process beat\n`,
      );
      writeFileSync(appFile(".failed-deploy/beat.log"), "older lines\n");
      expect(run(rolling.start, { UNHEALTHY: NEW }).status).toBe(1);
      expect(readdirSync(appFile(".failed-deploy")).sort()).toEqual(["about", "app.log"]);
      expect(kept("about")?.split("\n")).toEqual(about("health"));
    });

    it("shows a re-run's own failure of the same image, not the earlier run's lines", () => {
      server({ ".env": OLD }, [OLD]);
      expect(run(rolling.start, { UNHEALTHY: NEW }).status).toBe(1);
      expect(kept("about")?.split("\n")).toEqual(about("health"));
      expect(kept("app.log")).toBe(lines("c1"));

      // The re-run starts, then fails the check from outside: its own copy's lines are kept.
      resetCalls();
      expect(run(rolling.start).status).toBe(0);
      resetCalls();
      expect(run(rolling.rollback).output).toContain("restored the previous version");
      expect(kept("about")?.split("\n")).toEqual(about("check"));
      expect(kept("app.log")).toBe(lines("c2"));

      // A worker's failure, then a re-run's health check: only the re-run's lines stay.
      setUp();
      server({ ".env": OLD }, [OLD]);
      runningProcesses(OLD);
      expect(run(withWorkers.start, { STOP: "beat" }).status).toBe(1);
      expect(readdirSync(appFile(".failed-deploy")).sort()).toEqual(["about", "beat.log"]);
      expect(run(withWorkers.start, { UNHEALTHY: NEW }).status).toBe(1);
      expect(readdirSync(appFile(".failed-deploy")).sort()).toEqual(["about", "app.log"]);
      expect(kept("about")?.split("\n")).toEqual(about("health"));
    });

    it("keeps the switched copy's lines as the start's when the start script failed after the switch", () => {
      server({ ".env": OLD }, [OLD]);
      runningProcesses(OLD);
      const start = run(withWorkers.start, { PROCESS_UP_FAIL: "1" });
      expect(start.status).not.toBe(0);
      expect(routed()).toBe(NEW);
      expect(kept("about")).toBeUndefined();

      resetCalls();
      const rollback = run(withWorkers.rollback);
      expect(rollback.output).toContain("restored the previous version");
      expect(kept("about")?.split("\n")).toEqual(about("start"));
      expect(kept("app.log")).toBe(lines("c1"));
      keptBefore("c1", "docker stop c1");
      noLeak(rollback.output);
    });

    it.skipIf(process.platform === "win32")(
      "keeps them for the deploy user only: the folder 0700, the files 0600",
      () => {
        server({ ".env": OLD }, [OLD]);
        runningProcesses(OLD);
        expect(run(withWorkers.start, { STOP: "beat" }).status).toBe(1);
        expect(statSync(appFile(".failed-deploy")).mode & 0o777).toBe(0o700);
        for (const name of ["about", "beat.log"]) {
          expect(statSync(appFile(`.failed-deploy/${name}`)).mode & 0o777, name).toBe(0o600);
        }
      },
    );
  });

  it("refuses an image that is not pinned by digest before touching the server", () => {
    server({ ".env": OLD }, [OLD]);
    const start = run(rolling.start, { IMAGE: "ghcr.io/acme/shop:latest" });
    expect(start.status).not.toBe(0);
    expect(start.output).toContain("digest");
    const rollback = run(rolling.rollback, { IMAGE: "x' ; touch pwned ; '" });
    expect(rollback.status).toBe(1);
    expect(rollback.output).toContain("still runs the version it had");
    expect(existsSync(join(work, "ssh-count"))).toBe(false);
    expect(read(".env")).toBe(`APP_IMAGE=${OLD}`);
  });
});

describe("the deploy job per strategy", () => {
  const deploy = (p: DeployPlan) => jobYaml(workflowWithScripts(p, ctx).content, "deploy");

  it("matches the snapshot for rolling", () => {
    expect(deploy(withBuild(plan, "buildpacks"))).toMatchSnapshot();
  });

  it("matches the snapshot for recreate", () => {
    const p = withPlan(withBuild(plan, "buildpacks"), { deploy: { strategy: "recreate" } });
    expect(deploy(p)).toMatchSnapshot();
  });

  it("matches the snapshot with services, workers and cron", () => {
    expect(deploy(components)).toMatchSnapshot();
  });

  it("drains the old copy for drainSeconds", () => {
    const p = withPlan(plan, { deploy: { drainSeconds: 90 } });
    expect(deploy(p)).toContain("--drain-timeout 90s");
  });

  it("lets every request run for 300 seconds, in the deploy and in the rollback", () => {
    for (const strategy of ["rolling", "recreate"] as const) {
      const job = deploy(withPlan(plan, { deploy: { strategy } }));
      const calls = job.split("\n").filter((line) => line.includes("kamal-proxy deploy"));
      // An app with a database has a recreate switch for a rollback that changes it: one more in
      // the rollback script, one more in a rolling app's start script, plus `restoreRoute` in
      // `install_edge` to put `$old` back: where the disk has no room for the edge's files, and
      // where the edge reload fails.
      expect(calls, strategy).toHaveLength(strategy === "rolling" ? 6 : 5);
      // kamal-proxy reads no stdin: the server script itself arrives on it.
      for (const call of calls) expect(call).toContain(" --target-timeout 300s < /dev/null");
    }
  });

  /** The builder hint: what follows the port sentence of the failed health check. */
  const hint = (p: DeployPlan) =>
    /answers \/api\/health\. ([^']*)'/.exec(deploy(p))?.[1] ?? "no hint found";
  const RERUN = "then run opscrew design, opscrew adapt and opscrew provision.";

  it("names the builder an automatic choice would pick and the settings that switch to it", () => {
    // Design keeps a builder only with app.build.chosen: user, so the hint names both settings.
    const SWITCH =
      "OpsCrew would choose Buildpacks: set app.build.builder: buildpacks and app.build.chosen: user in opscrew/plan.yaml,";
    const user = withBuild(plan, "railpack", { chosen: "user", automatic: "buildpacks" });
    expect(hint(user)).toBe(
      `It was built with Railpack (app.build.builder: railpack in opscrew/plan.yaml). ${SWITCH} ${RERUN}`,
    );
    // An own Dockerfile is chosen automatically: without chosen: user, design would keep it.
    const own = withBuild(plan, "own-dockerfile", { automatic: "buildpacks" });
    expect(own.app.build?.chosen).toBe("auto");
    expect(hint(own)).toBe(
      `It was built with your own Dockerfile (app.build.builder: own-dockerfile in opscrew/plan.yaml). ${SWITCH} ${RERUN}`,
    );
    for (const p of [user, own]) expect(hint(p)).not.toContain("generated-dockerfile");
  });

  it("names only the builder when it is the one OpsCrew chooses", () => {
    const same = withBuild(plan, "buildpacks", { automatic: "buildpacks" });
    expect(hint(same)).toBe(
      "It was built with Buildpacks, the builder OpsCrew chooses for this app (app.build.builder: buildpacks in opscrew/plan.yaml).",
    );
    const unknown = withBuild(plan, "railpack", { chosen: "user" });
    expect(hint(unknown)).toBe(
      "It was built with Railpack (app.build.builder: railpack in opscrew/plan.yaml).",
    );
    expect(hint(plan)).toBe(
      `It was built from Dockerfile; to let OpsCrew choose a builder, ${RERUN.replace("then ", "")}`,
    );
  });

  it("names app.port in opscrew/plan.yaml for the port the health check uses", () => {
    expect(deploy(plan)).toContain(
      "within 60 seconds, so OpsCrew removed it. It received no traffic: the previous version keeps serving. Its last lines are kept on the server: `opscrew logs --failed`. Check that the app listens on port 3000 (app.port in opscrew/plan.yaml, passed to the app as PORT) and answers /api/health.",
    );
  });
});

describe("the services' host settings in the deploy", () => {
  it("start with the services, since --no-deps starts no dependency", () => {
    const steady = (plan: DeployPlan) =>
      switchCommands(plan, []).find((line) => line.includes("--no-deps --wait"));
    expect(steady(withServices([{ kind: "opensearch" }, { kind: "postgres" }]))).toBe(
      "docker compose up -d --no-deps --wait sysctl opensearch db",
    );
    // On a server the user owns, the host plan sets them.
    expect(steady(withServices([{ kind: "opensearch" }], {}, { provider: "own" }))).toBe(
      "docker compose up -d --no-deps --wait opensearch",
    );
  });
});

describe("the failure messages", () => {
  it("point to the kept lines with the app's and the environment's flags, never to docker compose logs", () => {
    const workers = withProcesses(plan, {
      workers: [{ name: "worker", command: "node worker.js" }],
    });
    const other = ofApp(inEnvironment(workers, { name: "staging" }), "api");
    const script = switchCommands(other, []).join("\n");
    expect(script).toContain(
      "with `opscrew logs --failed --service %s --app api --env staging`, then fix its command",
    );
    expect(script).toContain(
      "Its last lines are kept on the server: `opscrew logs --failed --app api --env staging`.",
    );
    expect(script).not.toContain("docker compose logs");
    expect(switchCommands(workers, []).join("\n")).toContain(
      "with `opscrew logs --failed --service %s`, then fix its command",
    );
  });
});
