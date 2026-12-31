// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell, GitLab, Bitbucket, and Azure Pipelines syntax.
/**
 * Rendered-script rollback tests for GitLab CI, Bitbucket Pipelines, and Azure Pipelines (#659):
 * extracts the actual deploy and rollback scripts rendered by each host and executes them in a real
 * POSIX shell against a fake server (fake `docker`, `ssh`, `scp`, `flock`, `sleep`, `wget`) for:
 * - `recreate` and `rolling` strategies,
 * - with and without workers + cron,
 * - apps without a web process (`kind: process` and `kind: command`),
 * - subsequent deploys vs first deploys (where there is no previous version),
 * - failed switch, cancelled job, SSH drop and reconnect, closed output pipe, and successful deploy,
 * - host hard-killing the job before rollback runs, followed by a next deploy that puts it right.
 */
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { findExecutable } from "@opscrew/core";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseAllDocuments, parseDocument } from "yaml";
import {
  noWebCommandPlan,
  noWebProcessPlan,
  testContext,
  testServices,
} from "../__fixtures__/plans";
import { renderCompose, renderEdgeSite, renderRuntimeFiles } from "../runtime";
import { NIGHTLY, withBuild, withPlan, withProcesses } from "./__fixtures__/plans";
import { fakeBin } from "./__fixtures__/sh";
import { renderAzurePipeline } from "./azure-pipelines";
import { renderBitbucketPipeline } from "./bitbucket-pipelines";
import { renderGitLabPipeline } from "./gitlab";

const PINNED_TARGET = {
  host: "203.0.113.10",
  knownHosts: "203.0.113.10 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestHostKey659",
};

const OLD_DIGEST = `sha256:${"a".repeat(64)}`;
const NEW_DIGEST = `sha256:${"b".repeat(64)}`;
const NEXT_DIGEST = `sha256:${"c".repeat(64)}`;

const BASE_PLAN: DeployPlan = DeployPlanSchema.parse({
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
  deploy: { snapshots: false },
});

const CTX = {
  ...testContext({ github: { owner: "acme", repo: "shop" } }),
  pinnedTarget: PINNED_TARGET,
};

const AZURE_CTX = {
  ...testContext({ github: { owner: "acme/Shop", repo: "Web" } }),
  pinnedTarget: PINNED_TARGET,
};

type HostId = "gitlab" | "bitbucket" | "azure";

interface HostSpec {
  id: HostId;
  name: string;
  imageBase: string;
  cicd: Record<string, unknown>;
  render: (plan: DeployPlan) => {
    deploy: string;
    rollback: string;
    manualRollback: string;
    manualRollbackUndo: string;
    env: (
      workDir: string,
      image: string,
      extra?: Record<string, string>,
    ) => Record<string, string | undefined>;
  };
}

function planForHost(base: DeployPlan, host: HostSpec): DeployPlan {
  return DeployPlanSchema.parse({
    ...base,
    cicd: { ...base.cicd, workflowPath: undefined, ...host.cicd },
  });
}

/** The line of a Bitbucket step that takes only its image's own programs, not the fakes here. */
const BITBUCKET_PATH =
  "export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin HOME=/root";

/** The settings a Bitbucket step clears and names on stderr (`TOOL_SETTINGS`). */
const TOOL_SETTING =
  /^(?:(?:DOCKER|BUILDX|BUILDKIT|EXPERIMENTAL_BUILDKIT|OTEL|LD|GIT)_.*|SSL_CERT_FILE|SSL_CERT_DIR|GODEBUG|TMPDIR|BASH_ENV|XDG_CONFIG_HOME)$/;

/** Bitbucket's own steps start without them, so the ones of the machine that runs the tests go. */
const NO_TOOL_SETTINGS: Record<string, undefined> = Object.fromEntries(
  Object.keys(process.env)
    .filter((name) => TOOL_SETTING.test(name))
    .map((name) => [name, undefined]),
);

/** A Bitbucket step's script with the fakes' `PATH` and `HOME` kept. */
function withFakes(lines: unknown): string {
  const script = ((lines as string[] | undefined) ?? []).join("\n");
  expect(script).toContain(BITBUCKET_PATH);
  return script.replace(BITBUCKET_PATH, ":");
}

const HOSTS: readonly HostSpec[] = [
  {
    id: "gitlab",
    name: "GitLab CI",
    imageBase: "registry.gitlab.com/acme/shop",
    cicd: { provider: "gitlab-ci", registry: "gitlab-registry" },
    render: (plan) => {
      const file = renderGitLabPipeline(plan, CTX);
      const docs = parseAllDocuments(file.content).map((d) => {
        expect(d.errors).toEqual([]);
        return d.toJS() as Record<string, Record<string, unknown>>;
      });
      const jobs = docs[docs.length - 1] as Record<string, Record<string, unknown>>;
      return {
        deploy: ((jobs.deploy?.script as string[] | undefined) ?? []).join("\n"),
        rollback: ((jobs.deploy?.after_script as string[] | undefined) ?? []).join("\n"),
        manualRollback: ((jobs.rollback?.script as string[] | undefined) ?? []).join("\n"),
        manualRollbackUndo: ((jobs.rollback?.after_script as string[] | undefined) ?? []).join(
          "\n",
        ),
        env: (workDir, image, extra = {}) => ({
          CI_REGISTRY: "registry.gitlab.com",
          CI_REGISTRY_IMAGE: "registry.gitlab.com/acme/shop",
          CI_REGISTRY_USER: "gitlab-ci-token",
          CI_JOB_TOKEN: "job-token-placeholder",
          APP_IMAGE: image,
          OPSCREW_HOST: "203.0.113.10",
          OPSCREW_SSH_PRIVATE_KEY: "dummy-ssh-key",
          OPSCREW_SSH_KNOWN_HOSTS: PINNED_TARGET.knownHosts,
          OPSCREW_APP_ENV: "APP_MODE=prod",
          OPSCREW_SERVICE_DB_ENV: "POSTGRES_PASSWORD=pw",
          HOME: workDir,
          ...extra,
        }),
      };
    },
  },
  {
    id: "bitbucket",
    name: "Bitbucket Pipelines",
    imageBase: "crg.apkg.io/acme/shop",
    cicd: { provider: "bitbucket-pipelines", registry: "bitbucket-packages" },
    render: (plan) => {
      const file = renderBitbucketPipeline(plan, CTX);
      const doc = parseDocument(file.content);
      expect(doc.errors).toEqual([]);
      const parsed = doc.toJS() as {
        pipelines: {
          branches: Record<
            string,
            Array<{ stage: { steps: Array<{ step: Record<string, unknown> }> } }>
          >;
          custom: { rollback: Array<{ step?: Record<string, unknown> }> };
        };
      };
      const deployStep = parsed.pipelines.branches.main?.[0]?.stage.steps[1]?.step;
      const rollbackStep = parsed.pipelines.custom.rollback.find((e) => e.step !== undefined)?.step;
      return {
        deploy: withFakes(deployStep?.script),
        rollback: withFakes(deployStep?.["after-script"]),
        manualRollback: withFakes(rollbackStep?.script),
        manualRollbackUndo: withFakes(rollbackStep?.["after-script"]),
        env: (workDir, image, extra = {}) => ({
          BITBUCKET_CLONE_DIR: workDir,
          BITBUCKET_PACKAGES_USERNAME: "bb-user",
          BITBUCKET_PACKAGES_TOKEN: "bb-token-placeholder",
          OPSCREW_SSH_PRIVATE_KEY: "dummy-ssh-key",
          OPSCREW_APP_ENV: "APP_MODE=prod",
          OPSCREW_SERVICE_DB_ENV: "POSTGRES_PASSWORD=pw",
          HOME: workDir,
          ...NO_TOOL_SETTINGS,
          ...extra,
          _BB_IMAGE: image,
        }),
      };
    },
  },
  {
    id: "azure",
    name: "Azure Pipelines",
    imageBase: "acmeshop.azurecr.io/web",
    cicd: { provider: "azure-pipelines", registry: "acr", registryHost: "acmeshop.azurecr.io" },
    render: (plan) => {
      const file = renderAzurePipeline(plan, AZURE_CTX);
      const doc = parseDocument(file.content);
      expect(doc.errors).toEqual([]);
      const parsed = doc.toJS() as { stages: Array<Record<string, unknown>> };
      const stagesOf = (key: string) =>
        (parsed.stages.find((s) => key in s)?.[key] as Array<{
          jobs: Array<Record<string, unknown>>;
        }>) ?? [];
      const deployStrategy = stagesOf("${{ if eq(parameters.mode, 'deploy') }}")[1]?.jobs[0]
        ?.strategy as
        | {
            runOnce: {
              deploy: { steps: Array<{ name?: string; script?: string; condition?: string }> };
            };
          }
        | undefined;
      const deploySteps = deployStrategy?.runOnce.deploy.steps ?? [];
      const rollbackStrategy = stagesOf("${{ if eq(parameters.mode, 'rollback') }}")[0]?.jobs[0]
        ?.strategy as
        | {
            runOnce: {
              deploy: { steps: Array<{ name?: string; script?: string; condition?: string }> };
            };
          }
        | undefined;
      const rollbackSteps = rollbackStrategy?.runOnce.deploy.steps ?? [];
      const byName = (steps: typeof deploySteps, name: string) => {
        const s = steps.find((step) => step.name === name);
        expect(s, name).toBeDefined();
        return s as { name?: string; script?: string; condition?: string };
      };
      expect(byName(deploySteps, "restore").condition).toBe("or(failed(), canceled())");
      expect(byName(rollbackSteps, "restore").condition).toBe("or(failed(), canceled())");
      return {
        deploy: byName(deploySteps, "deploy").script ?? "",
        rollback: byName(deploySteps, "restore").script ?? "",
        manualRollback: byName(rollbackSteps, "rollback").script ?? "",
        manualRollbackUndo: byName(rollbackSteps, "restore").script ?? "",
        env: (workDir, image, extra = {}) => ({
          AGENT_TEMPDIRECTORY: `${workDir}/tmp`,
          OPSCREW_IMAGE_BASE: "acmeshop.azurecr.io/web",
          OPSCREW_REGISTRY_USER: "acr-user",
          OPSCREW_REGISTRY_TOKEN: "acr-token-placeholder",
          APP_IMAGE: image,
          OPSCREW_HOST: "203.0.113.10",
          OPSCREW_SSH_PRIVATE_KEY: `${workDir}/deploy-key`,
          OPSCREW_SSH_KNOWN_HOSTS: PINNED_TARGET.knownHosts,
          OPSCREW_APP_ENV: "APP_MODE=prod",
          OPSCREW_SERVICE_DB_ENV: "POSTGRES_PASSWORD=pw",
          HOME: workDir,
          ...extra,
        }),
      };
    },
  },
];

const FAKE_SSH = [
  "#!/usr/bin/env bash",
  'echo "ssh $*" >> "$WORK/ssh.log"',
  'n=$(( $(cat "$WORK/ssh-count" 2>/dev/null || echo 0) + 1 ))',
  'echo "$n" > "$WORK/ssh-count"',
  'if [[ "$n" == "${SSH_FAIL_AT:-0}" ]]; then echo "ssh: connection closed" >&2; exit 255; fi',
  'while [[ "$1" != deploy@* ]]; do shift; done',
  "shift",
  'if [[ "$1" == sh && "$2" == -s ]]; then',
  "  shift 3",
  '  script="$(cat)"',
  '  mapped="${script//\\/srv\\//$WORK/srv/}"',
  '  if [[ -n "${SSH_DROP_AFTER_SWITCH:-}" && "$*" != "" ]]; then',
  '    if [[ ! -f "$WORK/dropped-once" ]]; then',
  '      touch "$WORK/dropped-once"',
  '      rm -f "$WORK/said.pipe"; mkfifo "$WORK/said.pipe"',
  '      cat "$WORK/said.pipe" > "$WORK/said" &',
  '      echo "$!" > "$WORK/reader"',
  '      printf "%s\\n" "$mapped" | sh -s -- "$@" > "$WORK/said.pipe" 2>&1',
  "      exit 255",
  "    fi",
  "  fi",
  '  printf "%s\\n" "$mapped" | sh -s -- "$@"',
  "else",
  '  cmd="${*//\\/srv\\//$WORK/srv/}"',
  '  sh -c "$cmd"',
  "fi",
].join("\n");

const FAKE_SCP = [
  "#!/usr/bin/env bash",
  'if [[ -n "${SCP_FAIL:-}" ]]; then echo "scp: connection closed" >&2; exit 1; fi',
  'dest="${*: -1}"; dest="$WORK${dest#*:}"',
  'mkdir -p "$dest"',
  'for arg in "$@"; do if [[ "$arg" == opscrew/* && -e "$arg" ]]; then cp -r "$arg" "$dest"; fi; done',
].join("\n");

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
  'touch "$state" "$processes"',
  'if [[ -n "${CLOSE_AT:-}" && "$project $*" == *"$CLOSE_AT"* && -f "$WORK/reader" ]]; then',
  '  reader="$(cat "$WORK/reader")"; rm "$WORK/reader"; kill "$reader"',
  '  for _ in $(seq 100); do kill -0 "$reader" 2> /dev/null || break; /bin/sleep 0.05; done',
  "fi",
  'if [[ -n "${KILL_AT:-}" && "$project $*" == *"$KILL_AT"* && ! -f "$WORK/killed" ]]; then',
  '  touch "$WORK/killed"; kill -s "${KILL_WITH:-TERM}" "$PPID"; exit 0',
  "fi",
  'say() { [[ -z "${CLOSE_AT:-}" ]] || echo " Container $project" >&2 || exit 1; }',
  'case "$1 $2" in "compose up" | "compose start") say ;; esac',
  'image_now() { echo "${APP_IMAGE:-$(sed -n "s/^APP_IMAGE=//p" .env 2>/dev/null)}"; }',
  'next_id() { local n; n="$(cat "$WORK/next" 2>/dev/null || echo 1)"; echo $(( n + 1 )) > "$WORK/next"; echo "$n"; }',
  "start_one() {",
  '  local n; n="$(next_id)"',
  '  local image; image="$(image_now)"',
  '  local status=running; [[ " ${EXITED:-} " == *" $image "* ]] && status=exited',
  '  local health=healthy; [[ " ${UNHEALTHY_CMD:-} " == *" $image "* ]] && health=unhealthy',
  '  local values; values="$(head -n 1 app.env 2> /dev/null | tr -d " ")"',
  '  echo "c$n $project-app-$n $image $status ${values:--} 0 $health" >> "$state"',
  "}",
  "up_process() {",
  '  local image; image="$(image_now)"',
  '  if awk -v s="$1" -v i="$image" \'$2 == s && $3 == i { found = 1 } END { exit !found }\' "$processes"; then',
  '    awk -v s="$1" \'{ if ($2 == s) $4 = "running"; print }\' "$processes" > "$processes.tmp"',
  '    mv "$processes.tmp" "$processes"; return 0',
  "  fi",
  '  { grep -v "^p[0-9]* $1 " "$processes" || true',
  '    echo "p$(next_id) $1 $image running 0"; } > "$processes.tmp"',
  '  mv "$processes.tmp" "$processes"',
  "}",
  'case "$1 $2" in',
  '  "login "* | "logout "*) cat > /dev/null; exit 0 ;;',
  '  "pull "* | "compose pull" | "image inspect" | "buildx imagetools") exit 0 ;;',
  '  "network inspect") [[ -f "$WORK/network-$3" ]] ;;',
  '  "network create") touch "$WORK/network-$3" ;;',
  '  "compose up")',
  '    if [[ "$project" == opscrew-edge ]]; then exit 0; fi',
  '    if [[ "${@: -1}" != app ]]; then',
  '      for arg in "${@:3}"; do',
  '        [[ " ${PROCESSES:-} " != *" $arg "* ]] && continue',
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
  '  "compose start")',
  '    awk -v all="$#" -v s=" ${*:3} " \'{ if (all == 2 || index(s, " " $2 " ")) $4 = "running"; print }\' "$processes" > "$processes.tmp"',
  '    mv "$processes.tmp" "$processes" ;;',
  '  "compose exec")',
  "    cat > /dev/null",
  '    if [[ "$4" == caddy ]]; then exit 0; fi',
  '    if [[ "$project" == opscrew-edge && "$6" == remove ]]; then exit 0; fi',
  '    if [[ "$6" == list ]]; then',
  '      if [[ -d "$WORK/routes" ]]; then ls "$WORK/routes" 2> /dev/null || true; fi',
  "      exit 0",
  "    fi",
  '    if [[ "$6" == pause || "$6" == resume ]]; then',
  '      if [[ ! -f "$WORK/routes/$7" ]]; then echo "Error: service not found" >&2; exit 1; fi',
  '      mkdir -p "$WORK/paused"',
  '      if [[ "$6" == pause ]]; then touch "$WORK/paused/$7"; else rm -f "$WORK/paused/$7"; fi',
  "      exit 0",
  "    fi",
  '    target=""; prev=""; for arg in "$@"; do [[ "$prev" == --target ]] && target="$arg"; prev="$arg"; done',
  '    image="$(cat "$WORK"/containers-* | awk -v n="${target%:*}" \'$2 == n { print $3 }\')"',
  '    status="$(cat "$WORK"/containers-* | awk -v n="${target%:*}" \'$2 == n { print $4 }\')"',
  '    if [[ "$status" != running || " ${UNHEALTHY:-} " == *" $image "* ]]; then',
  '      echo "Error: target failed to become healthy within configured timeout (60s)" >&2; exit 1',
  "    fi",
  '    mkdir -p "$WORK/routes"; echo "$target" > "$WORK/routes/$7" ;;',
  '  "inspect --format")',
  '    if [[ "${@: -1}" == p* ]]; then',
  '      cat "$WORK"/processes-* | awk -v id="${@: -1}" -v f="$3" \'$1 == id { print (f == "{{.RestartCount}}" ? $5 : $4 ":" $5) }\'',
  "    else",
  '      cat "$WORK"/containers-* | awk -v id="${@: -1}" -v f="$3" \'$1 == id {',
  '        if (f == "{{.Name}}") print "/" $2;',
  '        else if (f == "{{.RestartCount}}") print $6;',
  '        else if (index(f, "Health")) print $4 ":" $6 ":" $7;',
  '        else print $4 ":" $6;',
  "      }'",
  "    fi ;;",
  '  "logs --timestamps")',
  '    echo "2026-10-31T10:00:00Z fake-log ${@: -1}" ;;',
  "  *)",
  '    if [[ "$1" == rm ]]; then grep -v "^${@: -1} " "$state" > "$state.tmp" || true; mv "$state.tmp" "$state"; fi ;;',
  "esac",
].join("\n");

const FAKE_SLEEP = [
  "#!/usr/bin/env bash",
  'processes="$WORK/processes-$(basename "$PWD")"',
  'state="$WORK/containers-$(basename "$PWD")"',
  'touch "$processes" "$state"',
  'awk -v crash=" ${CRASH:-} " -v stop=" ${STOP:-} " \'{',
  '  if (index(crash, " " $2 " ")) $5 = $5 + 1',
  '  if (index(stop, " " $2 " ")) $4 = "exited"',
  "  print",
  '}\' "$processes" > "$processes.tmp" && mv "$processes.tmp" "$processes"',
  'if [[ -n "${APP_CRASH:-}" ]]; then',
  '  awk \'{ $6 = $6 + 1; print }\' "$state" > "$state.tmp" && mv "$state.tmp" "$state"',
  "fi",
].join("\n");

const FAKE_FLOCK = "#!/usr/bin/env bash\nexit 0\n";
const FAKE_WGET = [
  "#!/usr/bin/env bash",
  'if [[ -n "${WGET_FAIL:-}" ]]; then exit 1; fi',
  "exit 0",
].join("\n");

const SH_BIN = findExecutable("sh");

function shWorks(): boolean {
  if (SH_BIN === undefined) return false;
  const dir = mkdtempSync(join(tmpdir(), "opscrew-pipe-sh-")).replaceAll("\\", "/");
  try {
    const pathSep = process.platform === "win32" ? ";" : ":";
    const probe = spawnSync(SH_BIN, ["-c", 'cd "$WORK" && bash -c "echo ok"'], {
      env: {
        ...process.env,
        PATH: `${dirname(SH_BIN)}${pathSep}${process.env.PATH ?? ""}`,
        WORK: dir,
      },
      encoding: "utf8",
    });
    return probe.status === 0 && probe.stdout.trim() === "ok";
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const hasBash = shWorks();
let work = "";

function resetWork(plan: DeployPlan): void {
  if (work !== "") rmSync(work, { recursive: true, force: true });
  work = mkdtempSync(join(tmpdir(), "opscrew-pipe-rb-")).replaceAll("\\", "/");
  const app = plan.app.name;
  for (const dir of [`repos/${app}`, `srv/apps/${app}`, "srv/edge", "tmp"]) {
    mkdirSync(join(work, dir), { recursive: true });
  }
  writeFileSync(join(work, "deploy-key"), "dummy-ssh-key\n");
  fakeBin(work, {
    ssh: FAKE_SSH,
    scp: FAKE_SCP,
    docker: FAKE_DOCKER,
    sleep: FAKE_SLEEP,
    flock: FAKE_FLOCK,
    wget: FAKE_WGET,
  });
  // Write runtime files into the repo so scp copies them, just like a real CI checkout.
  const files = [renderCompose(plan), ...renderRuntimeFiles(plan), ...renderEdgeSite(plan, CTX)];
  for (const f of files) {
    const target = join(work, "repos", app, f.path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, f.content);
  }
}

function appFile(name: string, app = "shop"): string {
  return join(work, "srv", "apps", app, name);
}

function readAppFile(name: string, app = "shop"): string | undefined {
  return existsSync(appFile(name, app))
    ? readFileSync(appFile(name, app), "utf8").trim()
    : undefined;
}

function readWork(name: string): string {
  return existsSync(join(work, name)) ? readFileSync(join(work, name), "utf8").trim() : "";
}

function seedRunning(
  app: string,
  image: string,
  o: { workers?: readonly string[]; web?: boolean; appEnv?: string } = {},
): void {
  writeFileSync(appFile(".env", app), `APP_IMAGE=${image}\n`);
  writeFileSync(appFile("app.env", app), `${o.appEnv ?? "APP_MODE=old"}\n`);
  writeFileSync(
    join(work, `containers-${app}`),
    `c90 ${app}-app-90 ${image} running ${o.appEnv ?? "APP_MODE=old"} 0 healthy\n`,
  );
  if (o.web !== false) {
    mkdirSync(join(work, "routes"), { recursive: true });
    writeFileSync(join(work, "routes", app), `${app}-app-90:3000\n`);
  }
  if (o.workers && o.workers.length > 0) {
    writeFileSync(
      join(work, `processes-${app}`),
      o.workers.map((s, i) => `p${80 + i} ${s} ${image} running 0\n`).join(""),
    );
  }
}

function containersOf(app = "shop"): string[] {
  return readWork(`containers-${app}`)
    .split("\n")
    .filter(Boolean)
    .map((l) => l.split(" ")[2] as string);
}

function routedOf(app = "shop"): string | undefined {
  const name = readWork(`routes/${app}`).split(":")[0];
  return readWork(`containers-${app}`)
    .split("\n")
    .find((l) => l.split(" ")[1] === name)
    ?.split(" ")[2];
}

function processImagesOf(app = "shop"): Record<string, string> {
  return Object.fromEntries(
    readWork(`processes-${app}`)
      .split("\n")
      .filter(Boolean)
      .map((l) => l.split(" ").slice(1, 3) as [string, string]),
  );
}

function processStatusOf(app = "shop"): Record<string, string> {
  return Object.fromEntries(
    readWork(`processes-${app}`)
      .split("\n")
      .filter(Boolean)
      .map((l) => [l.split(" ")[1] as string, l.split(" ")[3] as string]),
  );
}

function runScript(
  script: string,
  app: string,
  env: Record<string, string | undefined>,
): { status: number | null; output: string } {
  const repoDir = join(work, "repos", app);
  if (env._BB_IMAGE !== undefined) {
    writeFileSync(join(repoDir, ".opscrew-image.env"), `APP_IMAGE=${env._BB_IMAGE}\n`);
  }
  const file = join(work, "run-step.sh");
  writeFileSync(file, script);
  const pathSep = process.platform === "win32" ? ";" : ":";
  const shDir = SH_BIN !== undefined ? `${dirname(SH_BIN)}${pathSep}` : "";
  const result = spawnSync(SH_BIN ?? "sh", [file], {
    cwd: repoDir,
    env: {
      ...process.env,
      PATH: `${work}/bin${pathSep}${shDir}${process.env.PATH ?? ""}`,
      WORK: work,
      PROCESSES: "worker cron",
      ...env,
    },
    encoding: "utf8",
  });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

/** Runs deploy, then runs the host's rollback hook with the host's failure/cancel/success status. */
function runHostDeploy(
  host: HostSpec,
  plan: DeployPlan,
  image: string,
  o: {
    extra?: Record<string, string>;
    rollbackExtra?: Record<string, string>;
    simulateCancel?: boolean;
    skipRollback?: boolean;
  } = {},
) {
  const rendered = host.render(plan);
  const app = plan.app.name;
  const deployEnv = rendered.env(work, image, o.extra);
  const deploy = runScript(rendered.deploy, app, deployEnv);
  if (o.skipRollback) {
    return { deploy, rollback: { status: 0, output: "" } };
  }
  // Azure Pipelines skips `restore` when `deploy` succeeded (`condition: or(failed(), canceled())`).
  if (host.id === "azure" && deploy.status === 0 && !o.simulateCancel) {
    return { deploy, rollback: { status: 0, output: "" } };
  }
  const hostStatusEnv: Record<string, string> =
    host.id === "gitlab"
      ? {
          CI_JOB_STATUS: o.simulateCancel ? "canceled" : deploy.status === 0 ? "success" : "failed",
        }
      : host.id === "bitbucket"
        ? { BITBUCKET_EXIT_CODE: String(o.simulateCancel ? 143 : (deploy.status ?? 1)) }
        : {};
  const rollbackEnv = rendered.env(work, image, {
    ...hostStatusEnv,
    ...(o.rollbackExtra ?? {}),
  });
  const rollback = runScript(rendered.rollback, app, rollbackEnv);
  return { deploy, rollback };
}

describe.skipIf(!hasBash)(
  "pipeline rollback across GitLab, Bitbucket and Azure Pipelines (#659)",
  { timeout: 300_000 },
  () => {
    afterEach(() => {
      if (work !== "") {
        rmSync(work, { recursive: true, force: true });
        work = "";
      }
    });

    describe.each(HOSTS)("$name", (host) => {
      const OLD = `${host.imageBase}@${OLD_DIGEST}`;
      const NEW = `${host.imageBase}@${NEW_DIGEST}`;
      const NEXT = `${host.imageBase}@${NEXT_DIGEST}`;

      const recreatePlain = planForHost(
        withPlan(withBuild(BASE_PLAN, "railpack"), { deploy: { strategy: "recreate" } }),
        host,
      );
      const recreateWorkers = planForHost(
        withProcesses(recreatePlain, {
          workers: [{ name: "worker", command: "node worker.js" }],
          cron: [NIGHTLY],
        }),
        host,
      );
      const rollingPlain = planForHost(withBuild(BASE_PLAN, "buildpacks"), host);
      const rollingWorkers = planForHost(
        withProcesses(rollingPlain, {
          workers: [{ name: "worker", command: "node worker.js" }],
          cron: [NIGHTLY],
        }),
        host,
      );
      const noWebProc = planForHost(noWebProcessPlan(), host);
      const noWebCmd = planForHost(noWebCommandPlan("python -m bot.health"), host);
      const noWebWorkers = planForHost(
        withProcesses(noWebProcessPlan(), {
          workers: [{ name: "worker", command: "node worker.js" }],
          cron: [NIGHTLY],
        }),
        host,
      );

      describe("recreate (without workers)", () => {
        beforeEach(() => resetWork(recreatePlain));

        it("brings the previous version back when the new version fails its health check", () => {
          seedRunning("shop", OLD, { appEnv: "APP_MODE=old" });
          const { deploy, rollback } = runHostDeploy(host, recreatePlain, NEW, {
            extra: { UNHEALTHY: NEW, OPSCREW_APP_ENV: "APP_MODE=new" },
          });
          expect(deploy.status).not.toBe(0);
          expect(deploy.output).toContain(
            "The app is down until OpsCrew puts the previous version back.",
          );
          expect(rollback.output).toContain(
            "The deploy failed; OpsCrew restored the previous version.",
          );
          expect(containersOf()).toEqual([OLD]);
          expect(routedOf()).toBe(OLD);
          expect(readAppFile(".env")).toBe(`APP_IMAGE=${OLD}`);
          expect(readAppFile("app.env")).toBe("APP_MODE=old");
          expect(readAppFile(".env.previous")).toBeUndefined();
        });

        it("says there is no previous version when the first deploy fails", () => {
          const { deploy, rollback } = runHostDeploy(host, recreatePlain, NEW, {
            extra: { UNHEALTHY: NEW },
          });
          expect(deploy.status).not.toBe(0);
          expect(deploy.output).toContain(
            "This is the first deploy, so there is no previous version to serve.",
          );
          expect(deploy.output).not.toContain("puts the previous version back");
          expect(rollback.output).toContain("there is no earlier version to restore (first deploy");
          expect(containersOf()).toEqual([]);
        });

        it("does not run rollback on a successful deploy", () => {
          seedRunning("shop", OLD);
          const { deploy, rollback } = runHostDeploy(host, recreatePlain, NEW);
          expect(deploy.status, deploy.output).toBe(0);
          expect(rollback.output).toBe("");
          expect(containersOf()).toEqual([NEW]);
          expect(routedOf()).toBe(NEW);
          expect(readAppFile(".env")).toBe(`APP_IMAGE=${NEW}`);
        });

        it("brings the previous version back when the job is cancelled mid-switch", () => {
          seedRunning("shop", OLD);
          const { deploy, rollback } = runHostDeploy(host, recreatePlain, NEW, {
            extra: { KILL_AT: "kamal-proxy deploy" },
            simulateCancel: true,
          });
          expect(deploy.status).not.toBe(0);
          expect(rollback.output).toContain(
            "The deploy failed; OpsCrew restored the previous version.",
          );
          expect(containersOf()).toEqual([OLD]);
          expect(routedOf()).toBe(OLD);
          expect(readAppFile(".env")).toBe(`APP_IMAGE=${OLD}`);
        });

        it("brings the previous version back when the SSH connection drops (closed output) and comes back", () => {
          seedRunning("shop", OLD);
          const { deploy, rollback } = runHostDeploy(host, recreatePlain, NEW, {
            extra: {
              SSH_DROP_AFTER_SWITCH: "1",
              CLOSE_AT: "kamal-proxy deploy",
              UNHEALTHY: NEW,
            },
          });
          expect(deploy.status).not.toBe(0);
          expect(existsSync(join(work, "reader")), "output pipe reader was killed").toBe(false);
          expect(rollback.output).toContain(
            "The deploy failed; OpsCrew restored the previous version.",
          );
          expect(containersOf()).toEqual([OLD]);
          expect(routedOf()).toBe(OLD);
          expect(readAppFile(".env")).toBe(`APP_IMAGE=${OLD}`);
        });

        it("finishes restoring the previous version even if the SSH output closes during rollback", () => {
          seedRunning("shop", OLD);
          const { deploy } = runHostDeploy(host, recreatePlain, NEW, {
            extra: { UNHEALTHY: NEW },
            skipRollback: true,
          });
          expect(deploy.status).not.toBe(0);
          expect(containersOf()).toEqual([]);

          const rendered = host.render(recreatePlain);
          const hostStatusEnv: Record<string, string> =
            host.id === "gitlab"
              ? { CI_JOB_STATUS: "failed" }
              : host.id === "bitbucket"
                ? { BITBUCKET_EXIT_CODE: "1" }
                : {};
          runScript(
            rendered.rollback,
            "shop",
            rendered.env(work, NEW, {
              ...hostStatusEnv,
              SSH_DROP_AFTER_SWITCH: "1",
              CLOSE_AT: "compose up",
            }),
          );
          expect(existsSync(join(work, "reader")), "rollback output pipe reader was killed").toBe(
            false,
          );
          expect(containersOf()).toEqual([OLD]);
          expect(routedOf()).toBe(OLD);
          expect(readAppFile(".env")).toBe(`APP_IMAGE=${OLD}`);
        });

        it("recovers on the next deploy when the host ends the job before rollback runs", () => {
          seedRunning("shop", OLD);
          const cut = runHostDeploy(host, recreatePlain, NEW, {
            extra: { UNHEALTHY: NEW },
            skipRollback: true,
          });
          expect(cut.deploy.status).not.toBe(0);
          expect(containersOf()).toEqual([]);

          const next = runHostDeploy(host, recreatePlain, NEXT);
          expect(next.deploy.status, next.deploy.output).toBe(0);
          expect(containersOf()).toEqual([NEXT]);
          expect(routedOf()).toBe(NEXT);
          expect(readAppFile(".env")).toBe(`APP_IMAGE=${NEXT}`);
        });
      });

      describe("a run that fails before it writes app.env (review of #712)", () => {
        beforeEach(() => resetWork(recreatePlain));

        /** The server after two deploys that passed: `image` runs, NEXT ran before it. */
        const deployedTwice = (image: string) => {
          seedRunning("shop", image, { appEnv: "APP_MODE=running" });
          writeFileSync(appFile("app.env.previous"), "APP_MODE=two-deploys-ago\n");
          writeFileSync(appFile(".env.previous"), `APP_IMAGE=${NEXT}\n`);
          writeFileSync(appFile(".start.switched"), "");
        };

        it.each([
          ["another version", OLD],
          ["the version that already runs", NEW],
        ])("keeps the running version and its values on a deploy of %s", (_what, running) => {
          deployedTwice(running);
          const { deploy, rollback } = runHostDeploy(host, recreatePlain, NEW, {
            extra: { SCP_FAIL: "1", OPSCREW_APP_ENV: "APP_MODE=new" },
          });
          expect(deploy.status).not.toBe(0);
          expect(rollback.output).toContain("the server still runs the version it had");
          expect(readAppFile("app.env")).toBe("APP_MODE=running");
          expect(readAppFile(".env")).toBe(`APP_IMAGE=${running}`);
          expect(containersOf()).toEqual([running]);
          expect(routedOf()).toBe(running);
        });

        it("keeps them on a manual rollback too", () => {
          deployedTwice(NEW);
          const rendered = host.render(recreatePlain);
          const env = (extra: Record<string, string>) =>
            rendered.env(work, NEW, { OPSCREW_ROLLBACK_TO: OLD_DIGEST, SCP_FAIL: "1", ...extra });
          expect(runScript(rendered.manualRollback, "shop", env({})).status).not.toBe(0);
          const undo = runScript(
            rendered.manualRollbackUndo,
            "shop",
            env({ CI_JOB_STATUS: "failed", BITBUCKET_EXIT_CODE: "1" }),
          );
          expect(undo.output).toContain("the server still runs the version it had");
          expect(readAppFile("app.env")).toBe("APP_MODE=running");
          expect(containersOf()).toEqual([NEW]);
        });
      });

      describe("recreate (with workers and cron)", () => {
        beforeEach(() => resetWork(recreateWorkers));

        it("brings the previous web, workers and cron back when the new web fails", () => {
          seedRunning("shop", OLD, { workers: ["worker", "cron"] });
          const { deploy, rollback } = runHostDeploy(host, recreateWorkers, NEW, {
            extra: { UNHEALTHY: NEW },
          });
          expect(deploy.status).not.toBe(0);
          expect(rollback.output).toContain(
            "The deploy failed; OpsCrew restored the previous version.",
          );
          expect(containersOf()).toEqual([OLD]);
          expect(routedOf()).toBe(OLD);
          expect(processImagesOf()).toEqual({ worker: OLD, cron: OLD });
          expect(processStatusOf()).toEqual({ worker: "running", cron: "running" });
        });

        it("brings the previous web, workers and cron back when a new worker crashes", () => {
          seedRunning("shop", OLD, { workers: ["worker", "cron"] });
          const { deploy, rollback } = runHostDeploy(host, recreateWorkers, NEW, {
            extra: { CRASH: "worker" },
          });
          expect(deploy.status).not.toBe(0);
          expect(deploy.output).toContain(
            "puts the web and the workers back on the previous version",
          );
          expect(rollback.output).toContain(
            "The deploy failed; OpsCrew restored the previous version.",
          );
          expect(containersOf()).toEqual([OLD]);
          expect(routedOf()).toBe(OLD);
          expect(processImagesOf()).toEqual({ worker: OLD, cron: OLD });
          expect(processStatusOf()).toEqual({ worker: "running", cron: "running" });
        });
      });

      describe("rolling (with and without workers)", () => {
        it("keeps the previous version serving when health check fails (without workers)", () => {
          resetWork(rollingPlain);
          seedRunning("shop", OLD, { appEnv: "APP_MODE=old" });
          const { deploy, rollback } = runHostDeploy(host, rollingPlain, NEW, {
            extra: { UNHEALTHY: NEW, OPSCREW_APP_ENV: "APP_MODE=new" },
          });
          expect(deploy.status).not.toBe(0);
          expect(deploy.output).toContain(
            "It received no traffic: the previous version keeps serving.",
          );
          expect(rollback.output).toContain(
            "before the new version took traffic; the server still runs the version it had.",
          );
          expect(containersOf()).toEqual([OLD]);
          expect(routedOf()).toBe(OLD);
          expect(readAppFile("app.env")).toBe("APP_MODE=old");
        });

        it("says there is no previous version on a failed first rolling deploy", () => {
          resetWork(rollingPlain);
          const { deploy, rollback } = runHostDeploy(host, rollingPlain, NEW, {
            extra: { UNHEALTHY: NEW },
          });
          expect(deploy.status).not.toBe(0);
          expect(deploy.output).toContain(
            "This is the first deploy, so there is no previous version to serve.",
          );
          expect(deploy.output).not.toContain("previous version keeps serving");
          expect(rollback.output).toContain("there is no earlier version to restore (first deploy");
          expect(rollback.output).not.toContain("still runs the version it had");
        });

        it("rolls back web, workers and cron when a worker crashes on rolling", () => {
          resetWork(rollingWorkers);
          seedRunning("shop", OLD, { workers: ["worker", "cron"] });
          const { deploy, rollback } = runHostDeploy(host, rollingWorkers, NEW, {
            extra: { CRASH: "worker" },
          });
          expect(deploy.status).not.toBe(0);
          expect(deploy.output).toContain(
            "puts the web and the workers back on the previous version",
          );
          expect(rollback.output).toContain(
            "The deploy failed; OpsCrew restored the previous version.",
          );
          expect(containersOf()).toEqual([OLD]);
          expect(routedOf()).toBe(OLD);
          expect(processImagesOf()).toEqual({ worker: OLD, cron: OLD });
          expect(processStatusOf()).toEqual({ worker: "running", cron: "running" });
        });

        it("says there is no previous version when a worker crashes on the first rolling deploy", () => {
          resetWork(rollingWorkers);
          const { deploy, rollback } = runHostDeploy(host, rollingWorkers, NEW, {
            extra: { CRASH: "worker" },
          });
          expect(deploy.status).not.toBe(0);
          expect(deploy.output).toContain("there is no previous version to restore (first deploy)");
          expect(deploy.output).not.toContain("puts the web and the workers back");
          expect(rollback.output).toContain("there is no earlier version to restore (first deploy");
        });

        it("restores the running version when a manual rollback pipeline fails", () => {
          resetWork(recreatePlain);
          seedRunning("shop", NEW);
          const rendered = host.render(recreatePlain);
          const manualEnv = rendered.env(work, OLD, {
            OPSCREW_ROLLBACK_TO: OLD_DIGEST,
            UNHEALTHY: OLD,
          });
          const manual = runScript(rendered.manualRollback, "shop", manualEnv);
          expect(manual.status).not.toBe(0);
          const hostStatusEnv: Record<string, string> =
            host.id === "gitlab"
              ? { CI_JOB_STATUS: "failed" }
              : host.id === "bitbucket"
                ? { BITBUCKET_EXIT_CODE: "1" }
                : {};
          const undo = runScript(
            rendered.manualRollbackUndo,
            "shop",
            rendered.env(work, OLD, { OPSCREW_ROLLBACK_TO: OLD_DIGEST, ...hostStatusEnv }),
          );
          expect(undo.output).toContain(
            "The rollback failed: the earlier version did not pass its checks, so OpsCrew put back the version that ran before the rollback.",
          );
          expect(containersOf()).toEqual([NEW]);
          expect(routedOf()).toBe(NEW);
        });
      });

      describe("app without a web process", () => {
        it("restores the previous version on a process-check failure, and reports first deploy accurately", () => {
          resetWork(noWebProc);
          seedRunning("bot", OLD, { web: false });
          const sub = runHostDeploy(host, noWebProc, NEW, { extra: { APP_CRASH: "1" } });
          expect(sub.deploy.status).not.toBe(0);
          expect(sub.deploy.output).toContain("puts the previous version back");
          expect(sub.rollback.output).toContain(
            "The deploy failed; OpsCrew restored the previous version.",
          );
          expect(containersOf("bot")).toEqual([OLD]);
          expect(readAppFile(".env", "bot")).toBe(`APP_IMAGE=${OLD}`);

          resetWork(noWebProc);
          const first = runHostDeploy(host, noWebProc, NEW, { extra: { APP_CRASH: "1" } });
          expect(first.deploy.status).not.toBe(0);
          expect(first.deploy.output).toContain(
            "there is no previous version to restore (first deploy)",
          );
          expect(first.deploy.output).not.toContain("puts the previous version back");
          expect(first.rollback.output).toContain(
            "there is no earlier version to restore (first deploy",
          );
        });

        it("restores the previous version on a command health-check failure, and reports first deploy accurately", () => {
          resetWork(noWebCmd);
          seedRunning("bot", OLD, { web: false });
          const sub = runHostDeploy(host, noWebCmd, NEW, { extra: { UNHEALTHY_CMD: NEW } });
          expect(sub.deploy.status).not.toBe(0);
          expect(sub.deploy.output).toContain("removed it and puts the previous version back.");
          expect(sub.rollback.output).toContain(
            "The deploy failed; OpsCrew restored the previous version.",
          );
          expect(containersOf("bot")).toEqual([OLD]);
          expect(readAppFile(".env", "bot")).toBe(`APP_IMAGE=${OLD}`);

          resetWork(noWebCmd);
          const first = runHostDeploy(host, noWebCmd, NEW, { extra: { UNHEALTHY_CMD: NEW } });
          expect(first.deploy.status).not.toBe(0);
          expect(first.deploy.output).toContain(
            "There is no previous version to restore (first deploy)",
          );
          expect(first.deploy.output).not.toContain("puts the previous version back");
          expect(first.rollback.output).toContain(
            "there is no earlier version to restore (first deploy",
          );
        });

        it("restores a no-web app and its workers when a worker fails", () => {
          resetWork(noWebWorkers);
          seedRunning("bot", OLD, { web: false, workers: ["worker", "cron"] });
          const { deploy, rollback } = runHostDeploy(host, noWebWorkers, NEW, {
            extra: { CRASH: "worker" },
          });
          expect(deploy.status).not.toBe(0);
          expect(deploy.output).toContain(
            "puts the app and the workers back on the previous version",
          );
          expect(rollback.output).toContain(
            "The deploy failed; OpsCrew restored the previous version.",
          );
          expect(containersOf("bot")).toEqual([OLD]);
          expect(processImagesOf("bot")).toEqual({ worker: OLD, cron: OLD });
        });
      });
    });

    it("GitLab runner: server runs rollback locally on failure/cancel without SSH", () => {
      const plan = DeployPlanSchema.parse({
        ...withPlan(withBuild(BASE_PLAN, "railpack"), { deploy: { strategy: "recreate" } }),
        app: { ...BASE_PLAN.app, name: "shop-staging" },
        environment: { name: "staging", runner: "server" },
        cicd: { provider: "gitlab-ci", registry: "gitlab-registry", branch: "main" },
      });
      resetWork(plan);
      const OLD = `registry.gitlab.com/acme/shop@${OLD_DIGEST}`;
      const NEW = `registry.gitlab.com/acme/shop@${NEW_DIGEST}`;
      seedRunning("shop-staging", OLD);
      const file = renderGitLabPipeline(plan, CTX);
      const docs = parseAllDocuments(file.content).map(
        (d) => d.toJS() as Record<string, Record<string, unknown>>,
      );
      const jobs = docs[docs.length - 1] as Record<string, Record<string, unknown>>;
      const deployScript = ((jobs["deploy-staging"]?.script as string[] | undefined) ?? [])
        .join("\n")
        .replaceAll("/srv/", `${work}/srv/`);
      const afterScript = ((jobs["deploy-staging"]?.after_script as string[] | undefined) ?? [])
        .join("\n")
        .replaceAll("/srv/", `${work}/srv/`);
      expect(afterScript).not.toContain("StrictHostKeyChecking");
      const env = {
        CI_REGISTRY: "registry.gitlab.com",
        CI_REGISTRY_IMAGE: "registry.gitlab.com/acme/shop",
        CI_REGISTRY_USER: "gitlab-ci-token",
        CI_JOB_TOKEN: "job-tok",
        APP_IMAGE: NEW,
        OPSCREW_STAGING_APP_ENV: "APP_MODE=prod",
        OPSCREW_STAGING_SERVICE_DB_ENV: "POSTGRES_PASSWORD=pw",
        HOME: work,
        UNHEALTHY: NEW,
      };
      const deploy = runScript(deployScript, "shop-staging", env);
      expect(deploy.status).not.toBe(0);
      const rollback = runScript(afterScript, "shop-staging", { ...env, CI_JOB_STATUS: "failed" });
      expect(rollback.output).toContain(
        "The deploy failed; OpsCrew restored the previous version.",
      );
      expect(containersOf("shop-staging")).toEqual([OLD]);
      expect(routedOf("shop-staging")).toBe(OLD);
      expect(existsSync(join(work, "ssh.log"))).toBe(false);
    });

    it("Bitbucket rolls back when the post-deploy wget health check fails and does not tag the failed image", () => {
      const bbHost = HOSTS.find((h) => h.id === "bitbucket") as HostSpec;
      const plan = planForHost(withBuild(BASE_PLAN, "buildpacks"), bbHost);
      resetWork(plan);
      const OLD = `${bbHost.imageBase}@${OLD_DIGEST}`;
      const NEW = `${bbHost.imageBase}@${NEW_DIGEST}`;
      seedRunning("shop", OLD);
      const { deploy, rollback } = runHostDeploy(bbHost, plan, NEW, {
        extra: { WGET_FAIL: "1" },
      });
      expect(deploy.status).not.toBe(0);
      expect(readWork("docker.log")).not.toContain("buildx imagetools");
      expect(rollback.output).toContain(
        "The deploy failed; OpsCrew restored the previous version.",
      );
      expect(containersOf()).toEqual([OLD]);
      expect(routedOf()).toBe(OLD);
      expect(readAppFile(".failed-deploy/about")).toContain("failed=check");
    });

    it.each(HOSTS)(
      "$name first deploy with only the game-server agent on creates no .env.previous (#659 review)",
      (host) => {
        const gamePlan = DeployPlanSchema.parse({
          ...planForHost(noWebProcessPlan(), host),
          gameServer: {
            agent: {
              enabled: true,
              worldDir: "world",
              allowedActions: ["restart"],
            },
          },
        });
        resetWork(gamePlan);
        const NEW = `${host.imageBase}@${NEW_DIGEST}`;
        const token = `opscrew_game_agent_${"a".repeat(43)}`;
        const url = "wss://dashboard.opscrew.dev/agent";
        const gameAgentEnv: Record<string, string> =
          host.id === "bitbucket"
            ? { OPSCREW_GAME_AGENT_CONNECTION: `${url} ${token}` }
            : { OPSCREW_GAME_AGENT_URL: url, OPSCREW_GAME_AGENT_TOKEN: token };
        const { deploy, rollback } = runHostDeploy(host, gamePlan, NEW, {
          extra: { ...gameAgentEnv, APP_CRASH: "1" },
        });
        expect(deploy.status).not.toBe(0);
        // agent.write put OPSCREW_DEPLOY_UID/GID into .env before savePreviousLine ran,
        // yet no .env.previous was saved because .env held no APP_IMAGE=.
        expect(readAppFile(".env", "bot")).toContain("OPSCREW_DEPLOY_UID=");
        expect(existsSync(join(work, "srv/apps/bot/.env.previous"))).toBe(false);
        expect(rollback.output).toContain("there is no earlier version to restore (first deploy");
      },
    );

    describe("when ssh is missing from PATH (#659 review)", () => {
      /**
       * Builds a PATH directory containing coreutils and fake server tools (docker/scp/flock/sleep/
       * wget) but NO `ssh` binary, so `command -v ssh` genuinely fails.
       */
      function makeNoSshBin(apkScript?: string): string {
        const root = join(work, `no-ssh-${Math.random().toString(36).slice(2, 8)}`);
        const dir = join(root, "bin");
        mkdirSync(dir, { recursive: true });
        const utils = [
          "sh",
          "bash",
          "env",
          "sed",
          "rm",
          "mktemp",
          "mkdir",
          "chmod",
          "cat",
          "tr",
          "grep",
          "cp",
          "mv",
          "awk",
          "wc",
          "cut",
          "date",
          "head",
          "tail",
          "cmp",
          "ls",
          "basename",
          "touch",
        ];
        for (const name of utils) {
          const found = findExecutable(name);
          if (found === undefined) continue;
          const target = join(dir, name);
          if (existsSync(target)) continue;
          if (process.platform === "win32") {
            fakeBin(root, { [name]: `#!/bin/sh\nexec "${found.replaceAll("\\", "/")}" "$@"\n` });
          } else {
            symlinkSync(found, target);
          }
        }
        for (const tool of ["docker", "scp", "flock", "sleep", "wget"]) {
          const src = join(work, "bin", tool);
          if (existsSync(src)) copyFileSync(src, join(dir, tool));
        }
        if (apkScript !== undefined) {
          fakeBin(root, { apk: apkScript });
        }
        return dir;
      }

      it("GitLab after_script installs openssh-client only when a rollback is due and ssh is missing", () => {
        const glHost = HOSTS.find((h) => h.id === "gitlab") as HostSpec;
        const plan = planForHost(withPlan(BASE_PLAN, { deploy: { strategy: "recreate" } }), glHost);
        const OLD = `${glHost.imageBase}@${OLD_DIGEST}`;
        const NEW = `${glHost.imageBase}@${NEW_DIGEST}`;
        const rendered = glHost.render(plan);

        // 1. On a successful job, after_script must not call apk.
        resetWork(plan);
        const noSshSuccess = makeNoSshBin('#!/bin/sh\necho "apk $*" >> "$WORK/apk.log"\nexit 0\n');
        writeFileSync(
          join(work, "repos", "shop", ".opscrew-rollback.target"),
          `IMAGE=${NEW}\nMODE=deploy\n`,
        );
        const onSuccess = runScript(
          rendered.rollback,
          "shop",
          rendered.env(work, NEW, { CI_JOB_STATUS: "success", PATH: noSshSuccess }),
        );
        expect(onSuccess.status).toBe(0);
        expect(existsSync(join(work, "apk.log"))).toBe(false);

        // 2. When the job failed before touching the server (no target file), after_script must not call apk.
        resetWork(plan);
        const noSshEarly = makeNoSshBin('#!/bin/sh\necho "apk $*" >> "$WORK/apk.log"\nexit 0\n');
        const onEarlyFail = runScript(
          rendered.rollback,
          "shop",
          rendered.env(work, NEW, { CI_JOB_STATUS: "failed", PATH: noSshEarly }),
        );
        expect(onEarlyFail.status).toBe(0);
        expect(existsSync(join(work, "apk.log"))).toBe(false);

        // 3. After a failed deploy when ssh is absent in after_script, apk installs openssh-client and rollback succeeds.
        resetWork(plan);
        seedRunning("shop", OLD);
        const deploy = runScript(
          rendered.deploy,
          "shop",
          rendered.env(work, NEW, { UNHEALTHY: NEW }),
        );
        expect(deploy.status).not.toBe(0);
        const noSshInstall = makeNoSshBin(
          [
            "#!/bin/sh",
            'echo "apk $*" >> "$WORK/apk.log"',
            'cp "$WORK/bin/ssh" "$NO_SSH_BIN/ssh"',
            'chmod +x "$NO_SSH_BIN/ssh"',
          ].join("\n"),
        );
        const rollback = runScript(
          rendered.rollback,
          "shop",
          rendered.env(work, NEW, {
            CI_JOB_STATUS: "failed",
            PATH: noSshInstall,
            NO_SSH_BIN: noSshInstall,
          }),
        );
        expect(rollback.status).toBe(0);
        expect(readWork("apk.log")).toContain("apk add --no-cache openssh-client");
        expect(rollback.output).toContain(
          "The deploy failed; OpsCrew restored the previous version.",
        );
        expect(containersOf()).toEqual([OLD]);
        expect(routedOf()).toBe(OLD);
      });

      it.each(HOSTS)(
        "$name says the rollback did not run and exits non-zero when ssh stays unavailable",
        (host) => {
          const plan = planForHost(withPlan(BASE_PLAN, { deploy: { strategy: "recreate" } }), host);
          resetWork(plan);
          const OLD = `${host.imageBase}@${OLD_DIGEST}`;
          const NEW = `${host.imageBase}@${NEW_DIGEST}`;
          seedRunning("shop", OLD);
          const rendered = host.render(plan);
          const deploy = runScript(
            rendered.deploy,
            "shop",
            rendered.env(work, NEW, { UNHEALTHY: NEW }),
          );
          expect(deploy.status).not.toBe(0);

          const noSshFail = makeNoSshBin("#!/bin/sh\nexit 1\n");
          const statusEnv: Record<string, string> =
            host.id === "gitlab"
              ? { CI_JOB_STATUS: "failed" }
              : host.id === "bitbucket"
                ? { BITBUCKET_EXIT_CODE: "1" }
                : {};
          const rollback = runScript(
            rendered.rollback,
            "shop",
            rendered.env(work, NEW, { ...statusEnv, PATH: noSshFail }),
          );
          expect(rollback.status).toBe(1);
          expect(rollback.output).toContain(
            "The rollback did not run because ssh is not available in this job.",
          );
          expect(rollback.output).toContain("opscrew/RUNBOOK.md");
        },
      );
    });
  },
);

describe("pipeline rollback and script timeouts (#659 review)", () => {
  it("sets GitLab RUNNER_SCRIPT_TIMEOUT and RUNNER_AFTER_SCRIPT_TIMEOUT within the job limit", () => {
    const parseJobs = (plan: DeployPlan) => {
      const file = renderGitLabPipeline(plan, CTX);
      const docs = parseAllDocuments(file.content).map(
        (d) => d.toJS() as Record<string, Record<string, unknown>>,
      );
      return docs[docs.length - 1] as Record<string, Record<string, unknown>>;
    };
    const glPlan = (patch: { app?: object; deploy?: object } = {}) =>
      DeployPlanSchema.parse({
        ...BASE_PLAN,
        app: { ...BASE_PLAN.app, ...(patch.app ?? {}) },
        deploy: { ...BASE_PLAN.deploy, ...(patch.deploy ?? {}) },
        cicd: { provider: "gitlab-ci", registry: "gitlab-registry", branch: "main" },
      });

    const plain = parseJobs(glPlan());
    expect(plain.deploy?.variables).toEqual({
      RUNNER_SCRIPT_TIMEOUT: "42m",
      RUNNER_AFTER_SCRIPT_TIMEOUT: "18m",
    });
    expect(plain.rollback?.variables).toEqual({
      RUNNER_SCRIPT_TIMEOUT: "42m",
      RUNNER_AFTER_SCRIPT_TIMEOUT: "18m",
    });

    const withRelease = parseJobs(glPlan({ app: { releaseCommand: "npm run migrate" } }));
    expect(withRelease.deploy?.timeout).toBe("2 hours");
    expect(withRelease.deploy?.variables).toEqual({
      RUNNER_SCRIPT_TIMEOUT: "102m",
      RUNNER_AFTER_SCRIPT_TIMEOUT: "18m",
    });

    const longRelease = parseJobs(
      glPlan({
        app: { releaseCommand: "npm run migrate" },
        deploy: { releaseTimeoutMinutes: 120 },
      }),
    );
    expect(longRelease.deploy?.timeout).toBe("3 hours");
    expect(longRelease.deploy?.variables).toEqual({
      RUNNER_SCRIPT_TIMEOUT: "162m",
      RUNNER_AFTER_SCRIPT_TIMEOUT: "18m",
    });

    const slowHealth = parseJobs(glPlan({ deploy: { healthTimeoutSeconds: 300 } }));
    expect(slowHealth.deploy?.variables).toEqual({
      RUNNER_SCRIPT_TIMEOUT: "33m",
      RUNNER_AFTER_SCRIPT_TIMEOUT: "27m",
    });

    // Longest health check on a 60-minute job still keeps 30m for script and 30m for after_script.
    const maxHealth = parseJobs(glPlan({ deploy: { healthTimeoutSeconds: 900 } }));
    expect(maxHealth.deploy?.variables).toEqual({
      RUNNER_SCRIPT_TIMEOUT: "30m",
      RUNNER_AFTER_SCRIPT_TIMEOUT: "30m",
    });
  });

  it("sets Azure Pipelines cancelTimeoutInMinutes from the plan's rollback wait", () => {
    const parseStageJobs = (plan: DeployPlan) => {
      const file = renderAzurePipeline(plan, AZURE_CTX);
      const doc = parseDocument(file.content).toJS() as {
        stages: Array<
          Record<string, Array<{ stage: string; jobs: Array<Record<string, unknown>> }>>
        >;
      };
      const allStages = doc.stages.flatMap((entry) => Object.values(entry).flat());
      const deployStage = allStages.find((s) => s.stage === "deploy");
      const rollbackStage = allStages.find((s) => s.stage === "rollback");
      return {
        deploy: deployStage?.jobs.find((j) => j.deployment === "deploy"),
        rollback: rollbackStage?.jobs.find((j) => j.deployment === "rollback"),
      };
    };
    const azPlan = (patch: { app?: object; deploy?: object } = {}) =>
      DeployPlanSchema.parse({
        ...BASE_PLAN,
        app: { ...BASE_PLAN.app, ...(patch.app ?? {}) },
        deploy: { ...BASE_PLAN.deploy, ...(patch.deploy ?? {}) },
        cicd: {
          provider: "azure-pipelines",
          registry: "ghcr",
          registryHost: "ghcr.io/acme",
          branch: "main",
        },
      });

    const plain = parseStageJobs(azPlan());
    expect(plain.deploy?.cancelTimeoutInMinutes).toBe(18);
    expect(plain.rollback?.cancelTimeoutInMinutes).toBe(18);

    const slowHealth = parseStageJobs(azPlan({ deploy: { healthTimeoutSeconds: 300 } }));
    expect(slowHealth.deploy?.cancelTimeoutInMinutes).toBe(27);
    expect(slowHealth.rollback?.cancelTimeoutInMinutes).toBe(27);

    const longDeploy = parseStageJobs(
      azPlan({
        app: { releaseCommand: "npm run migrate" },
        deploy: { healthTimeoutSeconds: 900 },
      }),
    );
    expect(longDeploy.deploy?.timeoutInMinutes).toBe(120);
    expect(longDeploy.deploy?.cancelTimeoutInMinutes).toBe(47);
  });
});
