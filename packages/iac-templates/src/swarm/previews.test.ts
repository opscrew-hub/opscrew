// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Swarm stack YAML and shell assertions, not JS templates.
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fakeSecret } from "@opscrew/core/testing";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testCloudflare, testContext } from "../__fixtures__/plans";
import { withServices } from "../catalog/__fixtures__/plans";
import { renderInfra } from "../infra";
import { portainerTestPlan, previewGateTestPlan } from "../portainer-target/__fixtures__/plans";
import type { PreviewEnvTemplates } from "../previews";
import { withBuild } from "../workflow/__fixtures__/plans";
import { renderPreviewGate } from "./preview-gate";
import { renderSwarmPreviewWorkflow } from "./preview-workflow";
import {
  renderSwarmPreviewEdgeStack,
  renderSwarmPreviewHelperScript,
  renderSwarmPreviewRecipe,
  SWARM_PREVIEW_HELPER_PATH,
  SWARM_PREVIEW_LABEL,
  SWARM_PREVIEW_MANIFEST_DIR,
  swarmPreviewEdgeNetwork,
  swarmPreviewEdgeStackName,
  swarmPreviewKeyLine,
  swarmPreviewStackName,
  swarmPreviewStackPrefix,
} from "./previews";

const NODE = "x7g2m9k4p1q8r5t3v6w0y2z4a";
const CLUSTER = "cluster1234567890";
const REPO = "acme/shop";
const IMAGE_NAME = "ghcr.io/acme/shop";
const DIGEST_A = `sha256:${"a".repeat(64)}`;
const DIGEST_B = `sha256:${"b".repeat(64)}`;
const PREVIEW_DOMAIN = "preview.example.com";
/** The env templates of a preview with a plain PostgreSQL, as provision makes them. */
const ENV = {
  app: "APP_SECRET=@SECRET:app-secret:hex32@\nDATABASE_URL=postgres://app:@SECRET:db-password:hex32@@db:5432/app\n",
  services: {},
  stack:
    "OPSCREW_DB_USER=app\nOPSCREW_DB_NAME=app\nOPSCREW_DB_PASSWORD=@SECRET:db-password:hex32@\n",
};
/** The same with a login for the app and one for the release command. */
const STEPS_ENV = {
  ...ENV,
  stack: `${ENV.stack}OPSCREW_SVC_DB_OWNER_PASSWORD=@SECRET:db-owner:hex32@\nOPSCREW_SVC_DB_RUNTIME_PASSWORD=@SECRET:db-runtime:hex32@\n`,
};

function ownSwarmPreviewPlan(overrides: Record<string, unknown> = {}): DeployPlan {
  const base = portainerTestPlan({ web: { mode: "caddy" }, proxied: false, postgres: true });
  return DeployPlanSchema.parse({
    ...base,
    app: { ...base.app, name: "shop-preview", replicas: 3 },
    deploy: { ...base.deploy, strategy: "rolling", snapshots: false },
    dns: { provider: "cloudflare", zone: PREVIEW_DOMAIN, proxied: true, www: false },
    security: { ...base.security, httpAllowedFrom: "edge" },
    supplyChain: { ...base.supplyChain, sign: false },
    cicd: { ...base.cicd, deployTags: { enabled: false, release: false } },
    target: {
      provider: "own",
      mode: "vps-compose",
      arch: "amd64",
      access: "public",
      swarm: true,
    },
    environment: {
      name: "preview",
      deploySource: { from: "main" },
      runner: "github",
      previews: {
        cap: 2,
        lifetimeDays: 7,
        domain: PREVIEW_DOMAIN,
        seed: null,
      },
    },
    ...overrides,
  });
}

/** With a release command, a PostgreSQL with two logins, and the seed `seed`. */
function stepsPlan(seed: string | null = "echo seeded"): DeployPlan {
  const plan = ownSwarmPreviewPlan();
  return DeployPlanSchema.parse({
    ...plan,
    app: { ...plan.app, releaseCommand: "node migrate.js" },
    services: plan.services.map((service) =>
      service.kind === "postgres"
        ? { ...service, options: { ...service.options, logins: "separate" } }
        : service,
    ),
    environment: {
      ...plan.environment,
      previews: { ...plan.environment?.previews, seed },
    },
  });
}

const RECIPE = {
  repository: REPO,
  imageName: IMAGE_NAME,
  clusterId: CLUSTER,
  dataNodeId: NODE,
  env: ENV,
};

function shAvailable(): boolean {
  if (process.platform === "win32") {
    const r = spawnSync("sh", ["-c", "command -v sha256sum >/dev/null && echo ok"], {
      encoding: "utf8",
    });
    return r.status === 0 && r.stdout.trim() === "ok";
  }
  const r = spawnSync("sh", ["-c", "echo ok"], { encoding: "utf8" });
  return r.status === 0 && r.stdout.trim() === "ok";
}

const SH_WORKS = shAvailable();
/** Two requests at once need the real lock, which Git Bash doesn't have. */
const FLOCK = spawnSync("sh", ["-c", "command -v flock"], { encoding: "utf8" }).stdout?.trim();

const toPosix = (p: string) =>
  process.platform === "win32"
    ? p.replace(/^([A-Za-z]):/, (_, d: string) => `/${d.toLowerCase()}`).replaceAll("\\", "/")
    : p;

interface HarnessResult {
  status: number;
  stdout: string;
  stderr: string;
}

interface HarnessRequest {
  sshOriginalCommand?: string;
  args?: string[];
  stdin?: string;
  env?: Record<string, string>;
}

/** Waits until `check` holds. */
async function until(check: () => boolean): Promise<void> {
  for (let i = 0; !check(); i += 1) {
    if (i > 200) throw new Error("It did not happen within 10 seconds.");
    await sleep(50);
  }
}

class SwarmPreviewHarness {
  readonly work: string;
  readonly binDir: string;
  readonly stateDir: string;
  readonly helperPath: string;
  readonly recipeDir: string;
  readonly manifestPath: string;
  readonly app: string;
  readonly secretVal: string;

  constructor(plan: DeployPlan = ownSwarmPreviewPlan(), env: PreviewEnvTemplates = ENV) {
    this.work = mkdtempSync(join(tmpdir(), "opscrew-swarm-preview-test-"));
    this.binDir = join(this.work, "bin");
    this.stateDir = join(this.work, "state");
    this.app = plan.app.name;
    this.secretVal = fakeSecret("stripe-live-key", "swarm-preview");
    this.helperPath = join(this.work, SWARM_PREVIEW_HELPER_PATH.slice(1));
    this.recipeDir = join(this.work, "srv", "apps", this.app, "previews");
    this.manifestPath = join(this.work, SWARM_PREVIEW_MANIFEST_DIR.slice(1), `${this.app}.sha256`);

    mkdirSync(this.binDir, { recursive: true });
    mkdirSync(this.stateDir, { recursive: true });
    mkdirSync(dirname(this.helperPath), { recursive: true });
    mkdirSync(this.recipeDir, { recursive: true });
    mkdirSync(dirname(this.manifestPath), { recursive: true });

    const rendered = renderSwarmPreviewRecipe(plan, {
      repository: REPO,
      imageName: IMAGE_NAME,
      clusterId: CLUSTER,
      dataNodeId: NODE,
      env,
    });
    for (const [rel, content] of Object.entries(rendered.recipeFiles)) {
      const dest = join(this.recipeDir, rel);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, content, "utf8");
    }
    writeFileSync(this.manifestPath, rendered.manifest, "utf8");
    writeFileSync(join(this.recipeDir, "values.env"), `STRIPE_KEY=${this.secretVal}\n`, "utf8");
    writeFileSync(this.helperPath, rendered.helperScript, "utf8");
    chmodSync(this.helperPath, 0o755);

    const statePosix = toPosix(this.stateDir);
    // Fake `docker` tracking stacks, deploys, removals, volume cleanup, caddy reloads, and env vars.
    const dockerStub = `#!/bin/sh
S="${statePosix}"
STATES="${toPosix(this.recipeDir)}/state"
echo "docker $*" >> "$S/docker.log"
if [ "$1 $2" = "\${FAKE_FAILS:-}" ]; then
  echo "Cannot connect to the Docker daemon" >&2
  exit 1
fi
case "$1 $2" in
  "info --format")
    if [ -n "\${FAKE_SWARM_INFO:-}" ]; then
      echo "$FAKE_SWARM_INFO"
    else
      echo "active true ${CLUSTER}"
    fi
    exit 0
    ;;
  "stack ls")
    if [ -f "$S/stacks" ]; then cat "$S/stacks"; fi
    exit 0
    ;;
  "stack deploy")
    # Last argument is stack name
    for _arg in "$@"; do _last="$_arg"; done
    _services="$(awk '/^services:/ { on = 1; next } /^[^ ]/ { on = 0 } on && /^  [a-z]/ { sub(/^  /, ""); sub(/:.*/, ""); print }' "$4")"
    echo "\${4##*/} $(echo $_services)$(case " $* " in *" --prune "*) echo " --prune" ;; esac)" >> "$S/sent.log"
    mkdir -p "$S/services"
    # A service that exists is updated, which Swarm ends as "paused" when it runs once.
    mkdir -p "$S/updated"
    for _one in $_services; do
      if [ -f "$S/services/\${_last}_$_one" ]; then touch "$S/updated/\${_last}_$_one"; fi
    done
    case " $* " in *" --prune "*) rm -f "$S/services/$_last"_* ;; esac
    for _one in $_services; do
      # Which services run once, by the restart policy the file gives them.
      awk -v name="  $_one:" '/^  [a-z]/ { on = ($0 == name) } on && /condition: none/ { print "once" }' "$4" > "$S/services/\${_last}_$_one"
    done
    env | grep -E '^OPSCREW_|^DATABASE_URL=|^APP_SECRET=' | sort > "$S/deploy-env"
    env | grep -E '^(DOCKER_|LD_|STACK_NAME=|P=|https_proxy=)' | sort > "$S/deploy-names"
    if [ ! -f "$S/stacks" ] || ! grep -Fxq "$_last" "$S/stacks"; then
      echo "$_last" >> "$S/stacks"
    fi
    echo "$_last" >> "$S/deployed.log"
    echo "\${_last}_db_data" >> "$S/volumes"
    # Its pull request is closed while this stage runs.
    if [ "\${4##*/}" = "\${FAKE_CLOSED:-}.yaml" ]; then
      : > "$STATES/.remove-42"
      if [ -n "\${FAKE_FOREIGN_THEN:-}" ]; then : > "$S/foreign-service"; fi
    fi
    if [ -n "\${LITERAL_TEST_VAL:-}" ]; then
      printf '%s\\n' "$LITERAL_TEST_VAL" > "$S/deploy-env-literal"
    fi
    if [ -n "\${DOTENV_TEST_VAL:-}" ]; then
      printf '%s' "$DOTENV_TEST_VAL" > "$S/deploy-env-dotenv"
    fi
    exit 0
    ;;
  "stack rm")
    _target="$3"
    if [ -n "\${FAKE_PAUSE:-}" ]; then
      : > "$S/paused"
      while [ ! -f "$S/go" ]; do /bin/sleep 0.1; done
    fi
    echo "$_target" >> "$S/removed.log"
    if [ -f "$S/stacks" ]; then
      grep -Fxv "$_target" "$S/stacks" > "$S/stacks.tmp" || true
      mv "$S/stacks.tmp" "$S/stacks"
    fi
    exit 0
    ;;
  "ps -q")
    case "$*" in
      *"preview-edge_caddy"*) echo "edge-caddy-cid" ;;
    esac
    exit 0
    ;;
  "ps -aq")
    if [ "$(cat "$S/slept" 2>/dev/null || echo 0)" -lt "\${FAKE_STOPPED_AT:-0}" ]; then echo app-cid; fi
    exit 0
    ;;
  "exec edge-caddy-cid")
    echo "$*" >> "$S/reloads.log"
    if [ "\${FAKE_RELOAD_REJECT:-}" = "1" ] && [ -f "${toPosix(this.recipeDir)}/sites/opscrew-${this.app}-pr-42.caddy" ]; then exit 42; fi
    if [ "\${FAKE_RELOAD_FAIL:-}" = "1" ]; then exit 1; fi
    exit 0
    ;;
  "service update")
    case "$*" in *"--replicas 0"*)
      echo "$*" >> "$S/stopped.log"
      exit 0
      ;;
    esac
    echo "$*" >> "$S/reloads.log"
    if [ "\${FAKE_RELOAD_FAIL:-}" = "1" ]; then exit 1; fi
    exit 0
    ;;
  "volume ls")
    case "$*" in
      *"com.docker.stack.namespace=opscrew-${this.app}-pr-"*)
        _stack="\${5#label=com.docker.stack.namespace=}"
        # A volume of someone else's stack under a preview's name has none of its labels.
        case "$*" in *"${SWARM_PREVIEW_LABEL}="*) if [ -f "$S/foreign-volume" ]; then exit 0; fi ;; esac
        if [ -f "$S/foreign-volume" ] || grep -Fxq "\${_stack}_db_data" "$S/volumes" 2>/dev/null; then echo "\${_stack}_db_data"; fi
        ;;
    esac
    exit 0
    ;;
  "inspect --type")
    # inspect --type task --format <format> <task>...
    shift 5
    for _task in "$@"; do
      _name="\${_task#task-}"
      _once="$(cat "$S/services/$_name" 2>/dev/null)"
      # The first stage has an idle service of the release command's name, which always ends well.
      case "$_name $(tail -n 1 "$S/sent.log")" in *"_release before.yaml "*) FAKE_ENDS="" ;; esac
      case ",\${FAKE_ENDS:-}," in
        *",\${_name##*_},"*) echo "shutdown|failed|{"$_name"}" ;;
        *) if [ -n "$_once" ]; then echo "shutdown|complete|{"$_name"}"; else echo "running|running|{"$_name"}"; fi ;;
      esac
      # A task of the version before says nothing about this one.
      echo "shutdown|failed|{"older"}"
    done
    exit 0
    ;;
  "volume rm")
    shift 2
    if [ -f "$S/volume-in-use" ]; then
      echo "Error response from daemon: remove $1: volume is in use" >&2
      exit 1
    fi
    echo "$*" >> "$S/volumes-removed.log"
    for _volume in "$@"; do
      grep -Fxv "$_volume" "$S/volumes" > "$S/volumes.tmp" || true
      mv "$S/volumes.tmp" "$S/volumes"
    done
    exit 0
    ;;
  "login ghcr.io")
    cat >/dev/null
    echo "docker-login-ok" >> "$S/docker.log"
    exit 0
    ;;
  "service ls")
    case "$*" in *"${SWARM_PREVIEW_LABEL}="*) if [ -f "$S/foreign-service" ]; then exit 0; fi ;; esac
    if [ -f "$S/foreign-service" ] || [ -f "$S/stacks" ]; then echo "svc1"; fi
    exit 0
    ;;
  "service inspect")
    for _name in "$@"; do :; done
    case "$*" in
      *ContainerSpec*)
        if [ ! -f "$S/services/$_name" ]; then exit 1; fi
        _update="\${FAKE_UPDATE:-}"
        _policy=any
        if [ -n "$(cat "$S/services/$_name")" ]; then
          _policy=none
          if [ -f "$S/updated/$_name" ]; then _update=paused; fi
        fi
        # The whole settings come with Docker's defaults, which a task's don't have.
        case "$*" in *"json .Spec.TaskTemplate.ContainerSpec}"*) _name="$_name, defaults" ;; esac
        echo "$_update|$_policy|1|{"$_name"}"
        ;;
      *) echo "opscrew-${this.app}-pr-42_app" ;;
    esac
    exit 0
    ;;
  "service ps")
    for _name in "$@"; do :; done
    if [ "\${FAKE_LATER:-}" = "1" ]; then echo later > "${toPosix(this.recipeDir)}/state/.latest-42"; fi
    case "$*" in
      *Error*) echo ""; echo "\${FAKE_ERROR:-task: non-zero exit (1)}" ;;
      *) for _i in 1 2 3; do echo "task-$_name"; done ;;
    esac
    exit 0
    ;;
  "service logs")
    echo "preview app ready"
    exit 0
    ;;
esac
exit 0
`;
    // Waiting takes no time: `sleep` moves the clock that `date` reads.
    const date = spawnSync("sh", ["-c", "command -v date"], { encoding: "utf8" }).stdout.trim();
    const flock = spawnSync("sh", ["-c", "command -v flock"], { encoding: "utf8" }).stdout.trim();
    const stubs = {
      docker: dockerStub,
      // Someone else has the lock of the pull request FAKE_HELD.
      flock: `#!/bin/sh
# While a request waits for the lock, someone else's stack takes the preview's name.
if [ -n "\${FAKE_FOREIGN_AT_LOCK:-}" ]; then : > "${statePosix}/foreign-service"; fi
case "$(readlink "/proc/self/fd/$2")" in */.lock-"\${FAKE_HELD:-none}") exit 1 ;; esac
${flock === "" ? "exit 0" : `exec ${flock} "$@"`}
`,
      // Between counting the previews and taking a place, for two requests to meet.
      mkdir: `#!/bin/sh
case "\${FAKE_SLOW:-}$*" in 1*/pr-*) /bin/sleep 1 ;; esac
exec /bin/mkdir "$@"
`,
      sleep: `#!/bin/sh
echo $(($(cat "${statePosix}/slept" 2>/dev/null || echo 0) + $1)) > "${statePosix}/slept.new"
mv "${statePosix}/slept.new" "${statePosix}/slept"
`,
      date: `#!/bin/sh
if [ "$*" = +%s ]; then
  echo $(($(${date} +%s) + $(cat "${statePosix}/slept" 2>/dev/null || echo 0)))
else
  exec ${date} "$@"
fi
`,
    };
    for (const [name, text] of Object.entries(stubs)) {
      const path = join(this.binDir, name);
      writeFileSync(path, text, "utf8");
      chmodSync(path, 0o755);
    }
  }

  /** The helper's command line and environment for a request. */
  private request(opts: HarnessRequest): { argv: string[]; env: Record<string, string> } {
    const binPosix = toPosix(this.binDir);
    const argv = [toPosix(this.helperPath), ...(opts.args ?? [this.app])];
    const env: Record<string, string> = {
      ...process.env,
      PATH:
        process.platform === "win32"
          ? `${binPosix}:/usr/bin:/bin:${process.env.PATH ?? ""}`
          : `${binPosix}:${process.env.PATH ?? ""}`,
      ...(opts.env ?? {}),
    };
    if (opts.sshOriginalCommand !== undefined) {
      env.SSH_ORIGINAL_COMMAND = opts.sshOriginalCommand;
    } else {
      delete env.SSH_ORIGINAL_COMMAND;
    }
    return { argv, env };
  }

  /** Starts a request, for one beside another. */
  start(opts: HarnessRequest): Promise<HarnessResult> {
    const { argv, env } = this.request(opts);
    const child = spawn("sh", argv, { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.stdin.end(opts.stdin ?? "");
    return new Promise((resolve) => {
      child.on("close", (status) => resolve({ status: status ?? 1, stdout, stderr }));
    });
  }

  /** Takes the lock `file` of the state folder; the function it gives does `then` and lets go. */
  async hold(file: string, then = ":"): Promise<() => void> {
    const path = `${toPosix(this.recipeDir)}/state/${file}`;
    mkdirSync(join(this.recipeDir, "state"), { recursive: true });
    const script = `exec 9> "${path}"; flock 9; echo held; read -r _; ${then.replaceAll("@", path)}`;
    const child = spawn("sh", ["-c", script], { stdio: ["pipe", "pipe", "inherit"] });
    await new Promise((resolve) => child.stdout.once("data", resolve));
    return () => child.stdin.end("\n");
  }

  run(opts: HarnessRequest): HarnessResult {
    const { argv, env } = this.request(opts);
    const res = spawnSync("sh", argv, { encoding: "utf8", input: opts.stdin ?? "", env });
    return {
      status: res.status ?? 1,
      stdout: res.stdout ?? "",
      stderr: res.stderr ?? "",
    };
  }

  readState(name: string): string {
    try {
      return readFileSync(join(this.stateDir, name), "utf8");
    } catch {
      return "";
    }
  }

  /** The stack files sent so far, each with its services. */
  sent(): string[] {
    return this.readState("sent.log").split("\n").filter(Boolean);
  }

  /** What the server recorded of the requests, without the times. */
  log(): string[] {
    const lines = readFileSync(join(this.recipeDir, "state", "previews.log"), "utf8").split("\n");
    return lines.filter(Boolean).map((line) => line.replace(/^\S+ /, ""));
  }

  /** What the server keeps of the previews beside that record. */
  kept(): string[] {
    return readdirSync(join(this.recipeDir, "state"))
      .filter((name) => !["previews.log", ".record", ".lock"].includes(name))
      .sort();
  }

  /** Dates the last update of pull request `n`'s preview 10 days back, past its lifetime. */
  age(n: number): void {
    const file = join(this.recipeDir, "state", `pr-${n}`, ".preview");
    const old = Math.floor(Date.now() / 1000) - 10 * 86_400;
    const text = readFileSync(file, "utf8").replace(/updated=\d+/, `updated=${old}`);
    writeFileSync(file, text, "utf8");
  }

  /** Whether something still uses the previews' volumes, so that Docker removes none. */
  volumesInUse(inUse: boolean): void {
    const file = join(this.stateDir, "volume-in-use");
    if (inUse) writeFileSync(file, "", "utf8");
    else rmSync(file);
  }

  /** Makes everything under the previews' names someone else's. */
  foreign(kind: "service" | "volume"): void {
    writeFileSync(join(this.stateDir, `foreign-${kind}`), "", "utf8");
  }

  addStack(name: string): void {
    const existing = this.readState("stacks");
    writeFileSync(join(this.stateDir, "stacks"), `${existing}${name}\n`, "utf8");
  }

  dispose(): void {
    rmSync(this.work, { recursive: true, force: true });
  }
}

const harnesses: SwarmPreviewHarness[] = [];
afterEach(() => {
  for (const h of harnesses) h.dispose();
  harnesses.length = 0;
});

function createHarness(plan?: DeployPlan, env?: PreviewEnvTemplates): SwarmPreviewHarness {
  const h = new SwarmPreviewHarness(plan, env);
  harnesses.push(h);
  return h;
}

describe("Own Swarm pull-request previews renderer (T11312, FR-11314)", () => {
  it("renders isolated per-PR stack template with replicas: 1, dataNodeId-pinned stateful services, and memory limits", () => {
    const plan = ownSwarmPreviewPlan();
    const rendered = renderSwarmPreviewRecipe(plan, {
      repository: REPO,
      imageName: IMAGE_NAME,
      clusterId: CLUSTER,
      dataNodeId: NODE,
      memoryCapMb: 2048,
      env: ENV,
    });

    const stackDoc = parse(rendered.recipeFiles["template/swarm-stack.yaml"] ?? "") as {
      version: string;
      services: Record<string, Record<string, unknown>>;
      networks: Record<string, Record<string, unknown>>;
    };
    expect(stackDoc.version).toBe("3.8");
    // Even though base plan had replicas: 3, preview template enforces replicas: 1.
    expect((stackDoc.services.app?.deploy as { replicas: number } | undefined)?.replicas).toBe(1);
    expect(stackDoc.services.app?.image).toBe("@IMAGE@");
    expect(stackDoc.services.app?.networks).toEqual(
      expect.arrayContaining(["edge", "internal", "preview_edge"]),
    );
    // Stateful backing service is pinned to dataNodeId with stop-first and isolated on internal only.
    const dbDeploy = stackDoc.services.db?.deploy as {
      replicas: number;
      placement: { constraints: string[] };
      update_config: { order: string };
      resources: { limits: { memory: string } };
    };
    expect(dbDeploy.replicas).toBe(1);
    expect(dbDeploy.placement.constraints).toEqual([`node.id == ${NODE}`]);
    expect(dbDeploy.update_config.order).toBe("stop-first");
    expect(dbDeploy.resources.limits.memory).toMatch(/^\d+M$/);
    expect(stackDoc.services.db?.networks).toEqual(["internal"]);

    expect(stackDoc.networks.internal).toMatchObject({ driver: "overlay", internal: true });
    expect(stackDoc.networks.preview_edge).toEqual({
      external: true,
      name: swarmPreviewEdgeNetwork("shop-preview"),
    });

    // Settings & site template enforce strict prefix and noindex.
    expect(rendered.recipeFiles["settings.env"]).toContain("STACK_PREFIX=opscrew-shop-preview-pr-");
    expect(rendered.recipeFiles["settings.env"]).toContain("CAP=2");
    expect(rendered.recipeFiles["settings.env"]).toContain("LIFETIME_DAYS=7");
    expect(rendered.recipeFiles["settings.env"]).toContain("MEMORY_CAP_MB=2048");
    expect(rendered.recipeFiles["template/site.caddy"]).toContain(
      'X-Robots-Tag "noindex, nofollow"',
    );
    expect(rendered.recipeFiles["template/site.caddy"]).toContain(
      "reverse_proxy opscrew-shop-preview-pr-@N@_app:3000",
    );
    // The preview's app gets the visitor's address as the app's own site does.
    expect(rendered.recipeFiles["template/site.caddy"]).toContain("request_header X-Real-IP");
    expect(rendered.recipeFiles["template/site.caddy"]).toContain(
      "request_header -CF-Connecting-IP",
    );

    // Forced-command key line matches ADR 0045.
    const keyLine = swarmPreviewKeyLine(
      "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAItest comment",
      REPO,
      "shop-preview",
    );
    expect(keyLine).toBe(
      `restrict,command="${SWARM_PREVIEW_HELPER_PATH} shop-preview" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAItest opscrew-swarm-preview:${REPO}:shop-preview`,
    );
    expect(swarmPreviewStackPrefix("shop-preview")).toBe("opscrew-shop-preview-pr-");
    expect(swarmPreviewStackName("shop-preview", 42)).toBe("opscrew-shop-preview-pr-42");
  });

  const render = (plan: DeployPlan, env: PreviewEnvTemplates) =>
    renderSwarmPreviewRecipe(plan, {
      repository: REPO,
      imageName: IMAGE_NAME,
      clusterId: CLUSTER,
      dataNodeId: NODE,
      sshUser: "ubuntu",
      env,
    });
  type Services = Record<
    string,
    { deploy: { labels?: unknown; resources: { limits: { memory: string } } } }
  >;
  const servicesOf = (text: string | undefined) =>
    (parse(text ?? "services: {}") as { services: Services }).services;

  it("renders what runs before and after the stack, all of it labelled and within one memory cap", () => {
    const rendered = render(stepsPlan(), STEPS_ENV);
    const files = rendered.recipeFiles;
    const stages = ["before", "release", "swarm-stack", "seed"].map((name) =>
      servicesOf(files[`template/${name}.yaml`]),
    );
    const [before = {}, release = {}, stack = {}, seed = {}] = stages;
    expect(Object.keys(release)).toEqual(["release"]);
    expect(Object.keys(seed)).toEqual(["seed"]);
    expect(Object.keys(before)).toContain("db");
    expect(Object.keys(before)).not.toContain("app");
    expect(Object.keys(stack)).toContain("app");
    for (const service of stages.flatMap((one) => Object.values(one))) {
      expect(service.deploy.labels).toEqual({ [SWARM_PREVIEW_LABEL]: "shop-preview" });
    }
    const { volumes } = parse(files["template/swarm-stack.yaml"] ?? "") as {
      volumes: Record<string, unknown>;
    };
    expect(Object.values(volumes)).toEqual(
      Object.keys(volumes).map(() => ({ labels: { [SWARM_PREVIEW_LABEL]: "shop-preview" } })),
    );
    // The release command and the seed run beside the stack, so the cap counts them.
    const limits = [stack, release, seed]
      .flatMap((one) => Object.values(one))
      .map(({ deploy }) => Number.parseInt(deploy.resources.limits.memory, 10));
    const sum = limits.reduce((a, b) => a + b, 0);
    expect(rendered.memoryCapMb).toBe(sum);
    expect(files["settings.env"]).toContain(`MEMORY_CAP_MB=${sum}\n`);
    // Each start of the release command is told apart from the one before it.
    expect(files["template/release.yaml"]).toContain('"@RUN@"');
    expect(rendered.gcServiceUnit).toContain("User=ubuntu\n");

    const plain = render(ownSwarmPreviewPlan(), ENV).recipeFiles;
    expect(Object.keys(plain).filter((path) => /release|seed/.test(path))).toEqual([]);
  });

  it("renders no recipe whose stack names a variable nothing gives a value", () => {
    expect(() => render(ownSwarmPreviewPlan(), { app: "", services: {} })).toThrow(
      /no value for .*OPSCREW_DB_PASSWORD/,
    );
    expect(() =>
      render(ownSwarmPreviewPlan(), { ...ENV, app: "KEY=@SECRET:db-password:base64@\n" }),
    ).toThrow();
  });

  it("renders no recipe with a variable that the deploy's shell or Docker would take for its own", () => {
    for (const name of ["STACK_NAME", "PATH", "DOCKER_HOST", "LD_PRELOAD", "https_proxy"]) {
      for (const base of [ownSwarmPreviewPlan(), previewGateTestPlan()]) {
        const plan = {
          ...base,
          app: { ...base.app, env: [...base.app.env, { name, secret: false }] },
        } as DeployPlan;
        const render = () =>
          base.target.provider === "own"
            ? renderSwarmPreviewRecipe(plan, RECIPE)
            : renderPreviewGate(plan, { ...RECIPE, tokenSha256: "a".repeat(64) });
        expect(render, `${name} on ${base.target.provider}`).toThrow(
          new RegExp(`uses the variable ${name}, which the deploy's shell or the Docker CLI`),
        );
      }
    }
  });

  it("takes any name for a value that only the image's build reads: no stack has it", () => {
    for (const mark of [{ buildArg: true }, { buildSecret: true, secret: true }]) {
      const base = ownSwarmPreviewPlan();
      const variable = { name: "DOCKER_HOST", secret: false, ...mark };
      const plan = {
        ...base,
        app: { ...base.app, env: [...base.app.env, variable] },
      } as DeployPlan;
      const { recipeFiles } = renderSwarmPreviewRecipe(plan, RECIPE);
      expect(JSON.stringify(recipeFiles["template/swarm-stack.yaml"])).not.toContain("DOCKER_HOST");
    }
  });

  it("says that each preview's address is in a public certificate, where the edge gets one for each", () => {
    const plan = ownSwarmPreviewPlan();
    const files = renderInfra(plan, testContext({ cloudflare: testCloudflare() }));
    const main = files.find(({ path }) => path === `${plan.infra.dir}/main.tf`)?.content;
    expect(main).toContain(
      "# pr-<number>-<random>.<base>, with a public certificate of its own.\n",
    );
    expect(main).not.toContain("a name in no public certificate");
  });

  it("refuses a login name that isn't one", () => {
    for (const sshUser of ["root;id", "-x", "a b", ""]) {
      expect(() =>
        renderSwarmPreviewRecipe(ownSwarmPreviewPlan(), {
          repository: REPO,
          imageName: IMAGE_NAME,
          clusterId: CLUSTER,
          dataNodeId: NODE,
          sshUser,
          env: ENV,
        }),
      ).toThrow(/Invalid SSH login user/);
    }
  });

  it("renders no recipe over SSH for a Swarm in Portainer, whose previews go through the gate", () => {
    const plan = previewGateTestPlan();
    expect(() =>
      renderSwarmPreviewRecipe(plan, {
        repository: REPO,
        imageName: IMAGE_NAME,
        clusterId: CLUSTER,
        dataNodeId: NODE,
        memoryCapMb: 512,
        env: { app: "", services: {} },
      }),
    ).toThrow(/no previews on a Docker Swarm of the user's own/);
  });

  it("renders Own Swarm preview workflow sending only PR number and sha256 digest, matching configured sshUser (B2)", () => {
    const wf = renderSwarmPreviewWorkflow(ownSwarmPreviewPlan(), testContext(), {
      sshUser: "ubuntu",
    });
    expect(wf.path).toBe(".github/workflows/opscrew-preview.yml");
    expect(wf.content).toContain('DIGEST="${IMAGE#*@}"');
    expect(wf.content).toContain('"ubuntu@${HOST}" "up $NUMBER $DIGEST"');
    expect(wf.content).toContain('"ubuntu@${HOST}" "down $NUMBER"');
    expect(wf.content).not.toContain("pull_request_target");
    expect(wf.content).toContain("opscrew-swarm-preview: ");
    // A failed release command and a failed seed are answers of their own.
    expect(wf.content).toContain("4 failed (pull|release|start|edge|remove|docker)");
    expect(wf.content).toContain("5\\ seed-failed");
  });

  it("renders per-app preview edge stack pinned to dataNodeId with admin localhost:2019 and sites mount (B1)", () => {
    const plan = ownSwarmPreviewPlan();
    const edge = renderSwarmPreviewEdgeStack(plan, { dataNodeId: NODE });
    expect(edge.stackName).toBe(swarmPreviewEdgeStackName("shop-preview"));
    expect(edge.caddyfile).toContain("admin localhost:2019");
    expect(edge.caddyfile).not.toContain("admin off");
    expect(edge.caddyfile).toContain("import /etc/caddy/sites/*.caddy");
    const doc = parse(edge.stackYaml) as {
      services: Record<string, Record<string, unknown>>;
      networks: Record<string, Record<string, unknown>>;
      configs: Record<string, { name: string; file: string }>;
    };
    expect(doc.services.caddy?.ports).toEqual(["80:80", "443:443", "443:443/udp"]);
    expect(doc.services.caddy?.volumes).toContain(
      "/srv/apps/shop-preview/previews/sites:/etc/caddy/sites:ro",
    );
    expect(Object.keys(doc.services)).toEqual(["caddy"]);
    expect(
      (doc.services.caddy?.deploy as { placement?: { constraints?: string[] } } | undefined)
        ?.placement?.constraints,
    ).toEqual([`node.id == ${NODE}`]);
    expect(doc.networks.preview_edge).toEqual({
      external: true,
      name: swarmPreviewEdgeNetwork("shop-preview"),
    });
    expect(doc.configs.caddyfile?.name).toMatch(
      /^opscrew-shop-preview-preview-caddy-[0-9a-f]{12}$/,
    );
  });

  it("pins stateful companions/SQLite to dataNodeId in preview stack template", () => {
    const base = withBuild(ownSwarmPreviewPlan(), "railpack");
    const plan = ownSwarmPreviewPlan({
      app: { ...base.app, replicas: 1, build: { ...base.app.build, workdir: "/app" } },
      deploy: { ...base.deploy, strategy: "recreate", snapshots: false },
      services: withServices([{ name: "cache", kind: "valkey", enabled: true }]).services,
      storage: { sqlite: { dir: "data" } },
    });
    const rendered = renderSwarmPreviewRecipe(plan, {
      repository: REPO,
      imageName: IMAGE_NAME,
      clusterId: CLUSTER,
      dataNodeId: NODE,
      memoryCapMb: 2048,
      env: {
        app: "REDIS_URL=redis://:@SECRET:c:hex32@@cache:6379\n",
        services: {},
        stack: "OPSCREW_SVC_CACHE_PASSWORD=@SECRET:c:hex32@\n",
      },
    });
    const doc = parse(rendered.recipeFiles["template/swarm-stack.yaml"] ?? "") as {
      services: Record<
        string,
        { deploy: { placement: { constraints: string[] }; replicas: number } }
      >;
    };
    expect(doc.services.app?.deploy.placement.constraints).toEqual([`node.id == ${NODE}`]);
    expect(doc.services.app?.deploy.replicas).toBe(1);
    expect(doc.services.cache?.deploy.placement.constraints).toEqual([`node.id == ${NODE}`]);
  });
});

describe.skipIf(!SH_WORKS)("opscrew-swarm-preview forced-command helper (real sh)", () => {
  it("renders the stack from the approved recipe and deploys opscrew-<app>-pr-<N> for a valid PR number and digest", () => {
    const h = createHarness();
    // Production stack exists on the Swarm and must never be touched.
    h.addStack("opscrew-shop");

    const res = h.run({ sshOriginalCommand: `up 42 ${DIGEST_A}` });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toMatch(
      new RegExp(
        `^opscrew-swarm-preview: running pr-42-[a-z0-9]{10}\\.${PREVIEW_DOMAIN.replaceAll(".", "\\.")}\\n$`,
      ),
    );
    // Its database first, then all of it, and nothing under another name.
    expect(h.sent().map((line) => line.split(" ")[0])).toEqual(["before.yaml", "swarm-stack.yaml"]);
    expect(new Set(h.readState("deployed.log").trim().split("\n"))).toEqual(
      new Set(["opscrew-shop-preview-pr-42"]),
    );

    // Rendered stack substitutes @IMAGE@, @N@, @R@ and keeps replicas: 1 and dataNodeId pin.
    const deployedStack = readFileSync(
      join(h.recipeDir, "state", "pr-42", "swarm-stack.yaml"),
      "utf8",
    );
    expect(deployedStack).toContain(`${IMAGE_NAME}@${DIGEST_A}`);
    expect(deployedStack).not.toContain("@IMAGE@");
    expect(deployedStack).not.toContain("@N@");
    expect(deployedStack).not.toContain(h.secretVal);

    // No secret leaked in stdout, stderr, previews.log, or docker.log.
    const auditLog = h.log().join("\n");
    const combined = `${res.stdout}${res.stderr}${auditLog}${h.readState("docker.log")}`;
    expect(combined).not.toContain(h.secretVal);
    // The address is the preview's only secret from strangers, so the log leaves it out.
    expect(auditLog).toBe("up 42 key running");

    // list works through the key and reports 1/2.
    const listed = h.run({ sshOriginalCommand: "list" });
    expect(listed.status).toBe(0);
    expect(listed.stdout).toContain(`42 running `);
    expect(listed.stdout).toContain("opscrew-swarm-preview: listed 1/2");

    // down removes ONLY opscrew-shop-preview-pr-42, reloads edge Caddy (B1), and prunes named volumes (B6).
    const down = h.run({ sshOriginalCommand: "down 42" });
    expect(down.status).toBe(0);
    expect(down.stdout).toBe("opscrew-swarm-preview: removed 42\n");
    expect(h.readState("removed.log").trim()).toBe("opscrew-shop-preview-pr-42");
    expect(h.readState("stacks")).toContain("opscrew-shop");
    expect(h.readState("stacks")).not.toContain("opscrew-shop-preview-pr-42");
    expect(h.readState("reloads.log").trim().split("\n")).toHaveLength(2);
    expect(h.readState("reloads.log")).toContain("caddy reload");
    expect(h.log()).toEqual(["up 42 key running", "list - key listed 1/2", "down 42 key removed"]);
    expect(h.readState("volumes-removed.log")).toContain("opscrew-shop-preview-pr-42_db_data");
  });

  it("starts the data services, then the release command, then the version, then the seed once", () => {
    const h = createHarness(stepsPlan(), STEPS_ENV);
    expect(h.run({ sshOriginalCommand: `up 42 ${DIGEST_A}` }).status).toBe(0);
    const names = h.sent().map((line) => line.split(" ")[0]);
    expect(names).toEqual(["before.yaml", "release.yaml", "swarm-stack.yaml", "seed.yaml"]);
    // Only the version itself takes away what it lacks.
    expect(h.sent().filter((line) => line.endsWith(" --prune"))).toHaveLength(1);
    // Every value reaches the stack, the generated ones too, and the app has the database's own.
    const env = Object.fromEntries(
      h
        .readState("deploy-env")
        .trim()
        .split("\n")
        .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
    );
    expect(env.OPSCREW_DB_USER).toBe("app");
    expect(env.OPSCREW_DB_PASSWORD).toMatch(/^[0-9a-f]{64}$/);
    expect(env.OPSCREW_SVC_DB_RUNTIME_PASSWORD).toMatch(/^[0-9a-f]{64}$/);
    expect(env.OPSCREW_SVC_DB_RUNTIME_PASSWORD).not.toBe(env.OPSCREW_DB_PASSWORD);
    expect(env.DATABASE_URL).toContain(`:${env.OPSCREW_DB_PASSWORD}@`);

    // The next version is released before it starts; the data has its seed already.
    expect(h.run({ sshOriginalCommand: `up 42 ${DIGEST_B}` }).status).toBe(0);
    expect(
      h
        .sent()
        .slice(4)
        .map((line) => line.split(" ")[0]),
    ).toEqual(["before.yaml", "release.yaml", "swarm-stack.yaml"]);
  });

  it("leaves the running version alone when the release command fails", () => {
    const h = createHarness(stepsPlan(), STEPS_ENV);
    expect(h.run({ sshOriginalCommand: `up 42 ${DIGEST_A}` }).status).toBe(0);
    const failed = h.run({
      sshOriginalCommand: `up 42 ${DIGEST_B}`,
      env: { FAKE_ENDS: "release" },
    });
    expect(failed).toMatchObject({
      status: 4,
      stdout: "opscrew-swarm-preview: failed release\n",
    });
    expect(h.sent().at(-1)).toMatch(/^release\.yaml /);
    expect(h.readState("stopped.log")).toContain("opscrew-shop-preview-pr-42_release");
    const listed = h.run({ sshOriginalCommand: "list" }).stdout;
    expect(listed).toContain(`42 running `);
    expect(listed).toContain(DIGEST_A);
    expect(listed).not.toContain(DIGEST_B);
  });

  it("gives a preview its address only once it runs", () => {
    const h = createHarness();
    const site = join(h.recipeDir, "sites", "opscrew-shop-preview-pr-42.caddy");
    const failed = h.run({ sshOriginalCommand: `up 42 ${DIGEST_A}`, env: { FAKE_ENDS: "app" } });
    expect(failed).toMatchObject({ status: 4, stdout: "opscrew-swarm-preview: failed start\n" });
    expect(existsSync(site)).toBe(false);
    expect(h.readState("reloads.log")).toBe("");
    // A failed one still counts, so that it is removed like the rest.
    expect(h.run({ sshOriginalCommand: "list" }).stdout).toContain("42 failed ");

    const paused = h.run({
      sshOriginalCommand: `up 42 ${DIGEST_A}`,
      env: { FAKE_UPDATE: "paused" },
    });
    expect(paused.stdout).toBe("opscrew-swarm-preview: failed start\n");
    const missing = h.run({
      sshOriginalCommand: `up 42 ${DIGEST_A}`,
      env: { FAKE_ENDS: "app", FAKE_ERROR: "No such image: ghcr.io/acme/shop@sha256:aaaa" },
    });
    expect(missing).toMatchObject({ status: 4, stdout: "opscrew-swarm-preview: failed pull\n" });

    expect(h.run({ sshOriginalCommand: `up 42 ${DIGEST_A}` }).status).toBe(0);
    expect(readFileSync(site, "utf8")).toMatch(/^pr-42-[a-z0-9]{10}\.preview\.example\.com \{/);
  });

  it("says that a seed failed and tries it again with the next version", () => {
    const h = createHarness(stepsPlan(), STEPS_ENV);
    const first = h.run({ sshOriginalCommand: `up 42 ${DIGEST_A}`, env: { FAKE_ENDS: "seed" } });
    expect(first.status).toBe(5);
    expect(first.stdout).toMatch(/^opscrew-swarm-preview: seed-failed pr-42-[a-z0-9]{10}\./);
    expect(h.log()).toEqual(["up 42 key seed-failed"]);
    expect(h.run({ sshOriginalCommand: "list" }).stdout).toContain("42 seed-failed ");
    const second = h.run({ sshOriginalCommand: `up 42 ${DIGEST_B}` });
    expect(second.stdout).toMatch(/^opscrew-swarm-preview: running /);
    expect(h.sent().filter((line) => line.startsWith("seed.yaml"))).toHaveLength(2);
  });

  it("says a preview is removed only once its volumes are gone, and tries again until then", () => {
    const h = createHarness();
    expect(h.run({ sshOriginalCommand: `up 42 ${DIGEST_A}` }).status).toBe(0);
    h.volumesInUse(true);
    expect(h.run({ sshOriginalCommand: "down 42" })).toMatchObject({
      status: 4,
      stdout: "opscrew-swarm-preview: failed remove\n",
    });
    // It is stopped, and the server keeps what the next try needs.
    expect(h.readState("stacks")).not.toContain("opscrew-shop-preview-pr-42");
    expect(existsSync(join(h.recipeDir, "sites", "opscrew-shop-preview-pr-42.caddy"))).toBe(false);
    expect(h.kept()).toEqual([".lock-42", ".remove-42", "pr-42"]);
    expect(h.run({ sshOriginalCommand: "list" }).stdout).toMatch(/^42 removing /);

    // The cleanup doesn't wait for its lifetime, says that it failed again, and goes on trying.
    const again = h.run({ args: [h.app, "gc"] });
    expect(again).toMatchObject({ status: 4, stderr: "opscrew-swarm-preview: failed remove\n" });
    h.volumesInUse(false);
    expect(h.run({ args: [h.app, "gc"] }).status).toBe(0);
    expect(h.readState("volumes-removed.log")).toBe("opscrew-shop-preview-pr-42_db_data\n");
    expect(h.kept()).toEqual([]);
    expect(h.log()).toEqual([
      "up 42 key running",
      "down 42 key failed remove",
      "list - key listed 1/2",
      "gc 42 local failed remove",
      "gc 42 local removed",
    ]);
  });

  it("gives the containers their stop grace before it calls a removal failed", () => {
    const h = createHarness();
    expect(h.run({ sshOriginalCommand: `up 42 ${DIGEST_A}` }).status).toBe(0);
    const stack = readFileSync(join(h.recipeDir, "state", "pr-42", "swarm-stack.yaml"), "utf8");
    const grace = Number(/stop_grace_period: "?(\d+)s/.exec(stack)?.[1]);
    expect(grace).toBeGreaterThan(30);
    const down = (seconds: number) =>
      h.run({
        sshOriginalCommand: "down 42",
        env: { FAKE_STOPPED_AT: `${Number(h.readState("slept")) + seconds}` },
      });
    expect(down(grace + 60).stdout).toBe("opscrew-swarm-preview: failed remove\n");
    expect(h.readState("volumes-removed.log")).toBe("");
    expect(down(grace + 5).stdout).toBe("opscrew-swarm-preview: removed 42\n");
  });

  it("records a removal it can't do yet, for whoever works on the preview then", () => {
    const h = createHarness();
    expect(h.run({ sshOriginalCommand: `up 42 ${DIGEST_A}` }).status).toBe(0);
    const waited = h.run({ sshOriginalCommand: "down 42", env: { FAKE_HELD: "42" } });
    expect(waited).toMatchObject({ status: 7, stdout: "opscrew-swarm-preview: removing 42\n" });
    expect(h.log().at(-1)).toBe("down 42 key removing");
    expect(h.readState("removed.log")).toBe("");
    // The cleanup leaves it while it is held, and removes it afterwards, however young it is.
    expect(h.run({ args: [h.app, "gc"], env: { FAKE_HELD: "42" } }).status).toBe(0);
    expect(h.readState("removed.log")).toBe("");
    expect(h.run({ args: [h.app, "gc"] }).status).toBe(0);
    expect(h.readState("removed.log")).toBe("opscrew-shop-preview-pr-42\n");
    expect(h.kept()).toEqual([]);
  });

  it("removes a preview itself when its pull request is closed while it starts", () => {
    // In the stage of the release command, of the version and of the seed, and when one fails.
    const stages: [closed: string, sent: number, fails: string, answer: string][] = [
      ["release", 2, "", "busy 0"],
      ["release", 2, "release", "failed release"],
      ["swarm-stack", 3, "", "busy 0"],
      ["seed", 4, "", "busy 0"],
      ["seed", 4, "seed", "busy 0"],
    ];
    for (const [closed, sent, fails, answer] of stages) {
      const h = createHarness(stepsPlan(), STEPS_ENV);
      const up = h.run({
        sshOriginalCommand: `up 42 ${DIGEST_A}`,
        env: { FAKE_CLOSED: closed, FAKE_ENDS: fails },
      });
      const what = `${closed} ${fails}`;
      expect(up.stdout, what).toBe(`opscrew-swarm-preview: ${answer}\n`);
      expect(h.sent(), what).toHaveLength(sent);
      expect(h.readState("stacks"), what).toBe("");
      expect(h.readState("volumes"), what).toBe("");
      expect(existsSync(join(h.recipeDir, "sites", "opscrew-shop-preview-pr-42.caddy"))).toBe(
        false,
      );
      expect(h.kept(), what).toEqual([]);
      expect(h.log(), what).toEqual(["down 42 key removed", `up 42 key ${answer}`]);
    }
  });

  it("starts a pull request that is opened again with nothing of what is still to be removed", () => {
    const h = createHarness(stepsPlan(), STEPS_ENV);
    const first = h.run({ sshOriginalCommand: `up 42 ${DIGEST_A}` });
    h.run({ sshOriginalCommand: "down 42", env: { FAKE_HELD: "42" } });
    const second = h.run({ sshOriginalCommand: `up 42 ${DIGEST_B}` });
    expect(second.stdout).toMatch(/^opscrew-swarm-preview: running /);
    expect(second.stdout).not.toBe(first.stdout);
    expect(h.readState("volumes-removed.log")).toBe("opscrew-shop-preview-pr-42_db_data\n");
    expect(h.sent().filter((line) => line.startsWith("seed.yaml"))).toHaveLength(2);
    expect(h.log()).toEqual([
      "up 42 key running",
      "down 42 key removing",
      "down 42 key removed",
      "up 42 key running",
    ]);

    // While its old data can't go, it doesn't start on it.
    h.run({ sshOriginalCommand: "down 42", env: { FAKE_HELD: "42" } });
    h.volumesInUse(true);
    const third = h.run({ sshOriginalCommand: `up 42 ${DIGEST_A}` });
    expect(third).toMatchObject({ status: 4, stdout: "opscrew-swarm-preview: failed remove\n" });
    expect(h.readState("stacks")).toBe("");
  });

  it("lets no pull request wait for another's, and cleans up beside a busy one", () => {
    const h = createHarness();
    const busy = { FAKE_HELD: "10" };
    expect(h.run({ sshOriginalCommand: `up 10 ${DIGEST_A}` }).status).toBe(0);
    // 10 and 74 are equal modulo 64.
    expect(h.run({ sshOriginalCommand: `up 74 ${DIGEST_A}`, env: busy }).status).toBe(0);
    h.age(10);
    h.age(74);
    const slept = h.readState("slept");
    expect(h.run({ args: [h.app, "gc"], env: busy }).status).toBe(0);
    expect(h.readState("removed.log")).toBe("opscrew-shop-preview-pr-74\n");
    expect(h.readState("slept")).toBe(slept);
    expect(h.run({ args: [h.app, "gc"] }).status).toBe(0);
    expect(h.kept()).toEqual([]);
  });

  it("changes and removes nothing under a preview's name that isn't its own", () => {
    for (const kind of ["service", "volume"] as const) {
      const h = createHarness();
      h.addStack("opscrew-shop-preview-pr-42");
      h.foreign(kind);
      for (const request of [`up 42 ${DIGEST_A}`, "down 42"]) {
        expect(h.run({ sshOriginalCommand: request }), request).toMatchObject({
          status: 2,
          stdout: "opscrew-swarm-preview: refused label\n",
        });
      }
      // The cleanup keeps no record of it, which would still take a preview's place once it is gone.
      expect(h.run({ args: [h.app, "gc"] }).status).toBe(0);
      expect(h.kept().filter((name) => !name.startsWith(".latest-"))).toEqual([]);
      // Nor does it remove the stack when a preview's old record has its number.
      const old = Math.floor(Date.now() / 1000) - 10 * 86_400;
      const folder = join(h.recipeDir, "state", "pr-42");
      mkdirSync(folder);
      writeFileSync(join(folder, ".preview"), `updated=${old}\n`, "utf8");
      expect(h.run({ args: [h.app, "gc"] }).status).toBe(4);
      expect(h.log().at(-1)).toBe("gc 42 local refused label");
      expect(h.sent()).toEqual([]);
      expect(h.readState("removed.log")).toBe("");
      expect(h.readState("volumes-removed.log")).toBe("");
    }
  });

  it("sends an app's values to its own stack alone, whatever their names are", () => {
    const h = createHarness();
    h.addStack("opscrew-shop");
    writeFileSync(
      join(h.recipeDir, "values.env"),
      [
        `STRIPE_KEY=${h.secretVal}`,
        "STACK_NAME=opscrew-shop",
        "P=/nowhere",
        "RECIPE=/nowhere",
        "PATH=/nowhere",
        "DOCKER_HOST=tcp://192.0.2.7:2375",
        "DOCKER_CONFIG=/nowhere",
        "LD_PRELOAD=/nowhere.so",
        "https_proxy=http://192.0.2.7:3128",
        "",
      ].join("\n"),
      "utf8",
    );
    const res = h.run({ sshOriginalCommand: `up 42 ${DIGEST_A}` });
    expect(res.status, res.stderr).toBe(0);
    expect(new Set(h.readState("deployed.log").trim().split("\n"))).toEqual(
      new Set(["opscrew-shop-preview-pr-42"]),
    );
    // Docker's own command has none of what would change it; the app's own names stay the app's.
    const names = h.readState("deploy-names").trim().split("\n");
    expect(names.filter((line) => /nowhere|192\.0\.2\.7/.test(line))).toEqual(["P=/nowhere"]);
    expect(names).toContain("STACK_NAME=opscrew-shop");
  });

  it("takes no answer from Docker for none: it removes and starts nothing then", () => {
    const h = createHarness();
    expect(h.run({ sshOriginalCommand: `up 42 ${DIGEST_A}` }).status).toBe(0);
    const failed = { status: 4, stdout: "opscrew-swarm-preview: failed docker\n" };
    const sent = h.sent().length;
    for (const [request, fails] of [
      [`up 42 ${DIGEST_B}`, "service ls"],
      [`up 42 ${DIGEST_B}`, "volume ls"],
      [`up 43 ${DIGEST_A}`, "stack ls"],
      ["list", "stack ls"],
      ["down 42", "service ls"],
    ] as const) {
      const res = h.run({ sshOriginalCommand: request, env: { FAKE_FAILS: fails } });
      expect(res, `${request}, ${fails}`).toMatchObject(failed);
    }
    expect(h.run({ args: [h.app, "gc"], env: { FAKE_FAILS: "stack ls" } })).toMatchObject(failed);
    expect(h.run({ args: [h.app, "logs", "42"], env: { FAKE_FAILS: "service ls" } })).toMatchObject(
      failed,
    );
    expect(h.sent()).toHaveLength(sent);
    expect(h.kept()).not.toContain("pr-43");
    // The stack may be there although Docker doesn't list it, so its removal isn't done.
    expect(h.run({ sshOriginalCommand: "down 42", env: { FAKE_FAILS: "stack ls" } })).toMatchObject(
      { status: 4, stdout: "opscrew-swarm-preview: failed remove\n" },
    );
    expect(h.readState("removed.log")).toBe("");
    expect(h.kept()).toContain("pr-42");
    // The cleanup does what was asked for meanwhile.
    expect(h.run({ args: [h.app, "gc"] }).status).toBe(0);
    expect(h.readState("removed.log")).toBe("opscrew-shop-preview-pr-42\n");
    expect(h.kept()).toEqual([]);
  });

  it("looks again whose a stack is before it removes it, after each wait", () => {
    // Someone else's takes the name while the removal waits for its turn.
    const waited = createHarness();
    expect(waited.run({ sshOriginalCommand: `up 42 ${DIGEST_A}` }).status).toBe(0);
    expect(
      waited.run({ sshOriginalCommand: "down 42", env: { FAKE_FOREIGN_AT_LOCK: "1" } }),
    ).toMatchObject({ status: 2, stdout: "opscrew-swarm-preview: refused label\n" });
    expect(waited.readState("removed.log")).toBe("");
    // And while a preview starts whose pull request is closed meanwhile.
    const started = createHarness();
    const closed = started.run({
      sshOriginalCommand: `up 42 ${DIGEST_A}`,
      env: { FAKE_CLOSED: "swarm-stack", FAKE_FOREIGN_THEN: "1" },
    });
    expect(closed).toMatchObject({ status: 6, stdout: "opscrew-swarm-preview: busy 0\n" });
    expect(started.readState("removed.log")).toBe("");
  });

  it.skipIf(!FLOCK)("counts the previews once for two requests at the same time", async () => {
    const h = createHarness();
    expect(h.run({ sshOriginalCommand: `up 1 ${DIGEST_A}` }).status).toBe(0);
    // One place is left, and each takes a second from its count to taking the place.
    const both = await Promise.all(
      [2, 3].map((n) =>
        h.start({ sshOriginalCommand: `up ${n} ${DIGEST_A}`, env: { FAKE_SLOW: "1" } }),
      ),
    );
    expect(both.map(({ status }) => status).sort()).toEqual([0, 3]);
    expect(both.map(({ stdout }) => stdout)).toContain("opscrew-swarm-preview: cap 2/2\n");
    expect(new Set(h.readState("deployed.log").trim().split("\n")).size).toBe(2);
  });

  it.skipIf(!FLOCK)("holds the lock that is there, not one that went with a preview", async () => {
    const h = createHarness();
    expect(h.run({ sshOriginalCommand: `up 42 ${DIGEST_A}` }).status).toBe(0);
    // The request before this one removes the lock's file as it ends.
    const release = await h.hold(".lock-42", 'rm -f "@"');
    const down = h.start({ sshOriginalCommand: "down 42", env: { FAKE_PAUSE: "1" } });
    await until(() => h.kept().includes(".latest-42"));
    await sleep(500);
    release();
    await until(() => existsSync(join(h.stateDir, "paused")));
    const other = spawnSync("flock", ["-n", join(h.recipeDir, "state", ".lock-42"), "true"]);
    expect(other.status).toBe(1);
    writeFileSync(join(h.stateDir, "go"), "", "utf8");
    expect(await down).toMatchObject({ status: 0, stdout: "opscrew-swarm-preview: removed 42\n" });
  });

  it.skipIf(!FLOCK)("writes and shortens its record one after the other", async () => {
    for (const args of [["list"], ["gc"]]) {
      const h = createHarness();
      expect(h.run({ args: [h.app, "list"] }).status).toBe(0);
      const release = await h.hold(".record");
      const request = h.start({ args: [h.app, ...args] });
      const first = await Promise.race([request.then(() => "ended"), sleep(1_500, "waits")]);
      expect(first, args[0]).toBe("waits");
      release();
      expect((await request).status).toBe(0);
    }
  });

  it("dates a preview whose record is lost from its next cleanup on", () => {
    const h = createHarness();
    h.addStack("opscrew-shop-preview-pr-42");
    expect(h.run({ args: [h.app, "gc"] }).status).toBe(0);
    expect(h.kept()).toContain("pr-42");
    expect(h.readState("removed.log")).toBe("");
  });

  it("ends the wait of a request that a later one for the same pull request replaced", () => {
    const h = createHarness();
    const replaced = h.run({
      sshOriginalCommand: `up 42 ${DIGEST_A}`,
      env: { FAKE_LATER: "1", FAKE_ENDS: "app" },
    });
    expect(replaced).toMatchObject({ status: 6, stdout: "opscrew-swarm-preview: busy 0\n" });
    // The later one's ticket stays for it.
    expect(readFileSync(join(h.recipeDir, "state", ".latest-42"), "utf8")).toBe("later\n");
  });

  it("keeps the last 2000 lines of what it recorded", () => {
    const h = createHarness();
    const lines = Array.from({ length: 2_500 }, (_, i) => `t up ${i} key running\n`).join("");
    mkdirSync(join(h.recipeDir, "state"), { recursive: true });
    writeFileSync(join(h.recipeDir, "state", "previews.log"), lines, "utf8");
    expect(h.run({ args: [h.app, "gc"] }).status).toBe(0);
    expect(h.log()).toHaveLength(2_000);
    expect(h.log().at(-1)).toBe("up 2499 key running");
  });

  it("ends a cleanup well, with its whole record, when the disk can't take the shorter one", () => {
    const h = createHarness();
    const lines = Array.from({ length: 2_500 }, (_, i) => `t up ${i} key running\n`).join("");
    mkdirSync(join(h.recipeDir, "state"), { recursive: true });
    writeFileSync(join(h.recipeDir, "state", "previews.log"), lines, "utf8");
    writeFileSync(join(h.binDir, "tail"), "#!/bin/sh\necho cut\nexit 1\n", { mode: 0o755 });
    const { status, stdout } = h.run({ args: [h.app, "gc"] });
    expect({ status, stdout }).toMatchObject({ status: 0 });
    expect(h.log()).toHaveLength(2_500);
    expect(existsSync(join(h.recipeDir, "state", ".previews.log.new"))).toBe(false);
  });

  it("enforces MEMORY_CAP_MB against the preview stack template memory limits (L4)", () => {
    const h = createHarness();
    const lowCap = readFileSync(join(h.recipeDir, "settings.env"), "utf8").replace(
      /MEMORY_CAP_MB=\d+/,
      "MEMORY_CAP_MB=64",
    );
    writeFileSync(join(h.recipeDir, "settings.env"), lowCap, "utf8");
    const { createHash } = require("node:crypto") as typeof import("node:crypto");
    const newHash = createHash("sha256").update(lowCap).digest("hex");
    const oldManifest = readFileSync(h.manifestPath, "utf8");
    writeFileSync(
      h.manifestPath,
      oldManifest.replace(/^[0-9a-f]{64} {2}settings\.env$/m, `${newHash}  settings.env`),
      "utf8",
    );
    const res = h.run({ sshOriginalCommand: `up 42 ${DIGEST_A}` });
    expect(res.status).toBe(2);
    expect(res.stdout).toBe("opscrew-swarm-preview: refused memory\n");
    expect(h.readState("deployed.log")).toBe("");
  });

  it("parses env files safely without shell sourcing so $ and backticks are never expanded or executed (L5)", () => {
    const h = createHarness();
    const pwnFile = toPosix(join(h.stateDir, "pwned"));
    const trickyValue = `cost=$HOME$$_\`touch ${pwnFile}\`_$(touch ${pwnFile})`;
    writeFileSync(
      join(h.recipeDir, "values.env"),
      `STRIPE_KEY=${h.secretVal}\nLITERAL_TEST_VAL=${trickyValue}\n`,
      "utf8",
    );
    const res = h.run({ sshOriginalCommand: `up 42 ${DIGEST_A}` });
    expect(res.status, res.stderr).toBe(0);
    expect(h.readState("pwned")).toBe("");
    expect(h.readState("deploy-env-literal").trim()).toBe(trickyValue);
  });

  it("refuses a stack file, an option, a path, and a tag before calling Docker", () => {
    const h = createHarness();
    const cases: [string, string, string | undefined, RegExp][] = [
      // 1. Stack files (as argument or piped on stdin)
      ["stack file arg (yaml)", "up 42 swarm-stack.yaml", undefined, /refused (request|digest)/],
      ["stack file extra arg", `up 42 ${DIGEST_A} swarm-stack.yaml`, undefined, /refused request/],
      [
        "stack file piped on stdin",
        `up 42 ${DIGEST_A}`,
        'version: "3.8"\nservices:\n  pwn:\n    image: alpine\n',
        /refused token/,
      ],
      // 2. Options / flags
      ["long option --prune", `up --prune 42 ${DIGEST_A}`, undefined, /refused option/],
      ["short option -c", "up -c stack.yaml", undefined, /refused option/],
      ["down option --force", "down --force 42", undefined, /refused option/],
      ["trailing option", `up 42 --replicas=5`, undefined, /refused option/],
      // 3. Paths
      ["absolute path", "up 42 /etc/passwd", undefined, /refused path/],
      ["relative traversal path", "up 42 ../prod/swarm-stack.yaml", undefined, /refused path/],
      ["dot-slash path", "up 42 ./swarm-stack.yaml", undefined, /refused path/],
      ["down traversal path", "down ../opscrew-shop", undefined, /refused path/],
      // 4. Tags (instead of sha256 digest)
      ["tag latest", "up 42 latest", undefined, /refused digest/],
      ["tag pr-42", "up 42 pr-42", undefined, /refused (request|digest)/],
      ["tag v1.2.3", "up 42 v1.2.3", undefined, /refused (request|digest)/],
      ["image with tag", `up 42 ${IMAGE_NAME}:latest`, undefined, /refused path/],
      ["short sha256", `up 42 sha256:${"a".repeat(32)}`, undefined, /refused digest/],
      ["sha512 digest", `up 42 sha512:${"a".repeat(64)}`, undefined, /refused digest/],
    ];

    for (const [label, cmd, stdin, expected] of cases) {
      const res = h.run({ sshOriginalCommand: cmd, ...(stdin === undefined ? {} : { stdin }) });
      expect(res.status, label).toBe(2);
      expect(res.stdout, label).toMatch(expected);
    }
    // Docker was never invoked for any refused input.
    expect(h.readState("docker.log")).toBe("");
    expect(h.readState("deployed.log")).toBe("");
  });

  it("refuses out-of-prefix stack names, prod stack targeting, and disallowed key commands", () => {
    const h = createHarness();
    h.addStack("opscrew-shop");

    const refusedCommands = [
      "down opscrew-shop",
      `up opscrew-shop ${DIGEST_A}`,
      "down 0",
      "down 042",
      "down 1234567",
      "gc",
      "logs 42",
      "rm opscrew-shop",
      "sh",
    ];
    for (const cmd of refusedCommands) {
      const res = h.run({ sshOriginalCommand: cmd });
      expect(res.status, cmd).toBe(2);
      expect(res.stdout, cmd).toMatch(/^opscrew-swarm-preview: refused /);
    }
    expect(h.readState("docker.log")).toBe("");
    expect(h.readState("removed.log")).toBe("");
    expect(h.readState("stacks")).toContain("opscrew-shop");
  });

  it("refuses exceeding max previews (CAP) while allowing updates to an existing PR preview", () => {
    const h = createHarness();
    // CAP is 2 in ownSwarmPreviewPlan()
    expect(h.run({ sshOriginalCommand: `up 1 ${DIGEST_A}` }).status).toBe(0);
    expect(h.run({ sshOriginalCommand: `up 2 ${DIGEST_A}` }).status).toBe(0);

    // 3rd concurrent PR is refused with exit 3 cap 2/2.
    const capped = h.run({ sshOriginalCommand: `up 3 ${DIGEST_A}` });
    expect(capped.status).toBe(3);
    expect(capped.stdout).toBe("opscrew-swarm-preview: cap 2/2\n");
    expect(h.readState("deployed.log")).not.toContain("opscrew-shop-preview-pr-3");

    // Updating existing PR 2 with a new digest still succeeds at cap.
    const updated = h.run({ sshOriginalCommand: `up 2 ${DIGEST_B}` });
    expect(updated.status).toBe(0);
    expect(updated.stdout).toMatch(/^opscrew-swarm-preview: running pr-2-[a-z0-9]{10}\./);
  });

  it("refuses tampered recipes (modified stack, modified settings, extra file, missing manifest) before Docker runs", () => {
    // 1. Tampered template/swarm-stack.yaml
    const h1 = createHarness();
    const stackFile = join(h1.recipeDir, "template", "swarm-stack.yaml");
    writeFileSync(stackFile, `${readFileSync(stackFile, "utf8")}\n# tampered\n`, "utf8");
    const r1 = h1.run({ sshOriginalCommand: `up 42 ${DIGEST_A}` });
    expect(r1.status).toBe(2);
    expect(r1.stdout).toBe("opscrew-swarm-preview: refused tampered\n");
    expect(h1.readState("docker.log")).toBe("");

    // 2. Tampered settings.env (e.g., trying to raise CAP or point STACK_PREFIX at prod)
    const h2 = createHarness();
    const settingsFile = join(h2.recipeDir, "settings.env");
    writeFileSync(
      settingsFile,
      readFileSync(settingsFile, "utf8").replace(
        "STACK_PREFIX=opscrew-shop-preview-pr-",
        "STACK_PREFIX=opscrew-shop",
      ),
      "utf8",
    );
    const r2 = h2.run({ sshOriginalCommand: `up 42 ${DIGEST_A}` });
    expect(r2.status).toBe(2);
    expect(r2.stdout).toBe("opscrew-swarm-preview: refused tampered\n");
    expect(h2.readState("docker.log")).toBe("");

    // 3. Planted unexpected file under template/
    const h3 = createHarness();
    writeFileSync(join(h3.recipeDir, "template", "evil.yaml"), "services:\n", "utf8");
    const r3 = h3.run({ sshOriginalCommand: "list" });
    expect(r3.status).toBe(2);
    expect(r3.stdout).toBe("opscrew-swarm-preview: refused tampered\n");
    expect(h3.readState("docker.log")).toBe("");

    // 4. Missing manifest file
    const h4 = createHarness();
    rmSync(h4.manifestPath);
    const r4 = h4.run({ sshOriginalCommand: "list" });
    expect(r4.status).toBe(2);
    expect(r4.stdout).toBe("opscrew-swarm-preview: refused tampered\n");
    expect(h4.readState("docker.log")).toBe("");

    // 5. Even if manifest were somehow re-signed with an out-of-prefix STACK_PREFIX, prefix guard refuses it!
    const h5 = createHarness();
    const badSettings = readFileSync(join(h5.recipeDir, "settings.env"), "utf8").replace(
      "STACK_PREFIX=opscrew-shop-preview-pr-",
      "STACK_PREFIX=opscrew-prod-",
    );
    writeFileSync(join(h5.recipeDir, "settings.env"), badSettings, "utf8");
    // Recompute manifest for settings.env to isolate the prefix check itself.
    const oldManifest = readFileSync(h5.manifestPath, "utf8");
    const { createHash } = require("node:crypto") as typeof import("node:crypto");
    const newHash = createHash("sha256").update(badSettings).digest("hex");
    writeFileSync(
      h5.manifestPath,
      oldManifest.replace(/^[0-9a-f]{64} {2}settings\.env$/m, `${newHash}  settings.env`),
      "utf8",
    );
    const r5 = h5.run({ sshOriginalCommand: `up 42 ${DIGEST_A}` });
    expect(r5.status).toBe(2);
    expect(r5.stdout).toBe("opscrew-swarm-preview: refused prefix\n");
    expect(h5.readState("docker.log")).toBe("");
  });

  it("refuses wrong Swarm cluster ID via SWARM_GUARD and supports local logs/gc", () => {
    const h = createHarness();
    const wrongCluster = h.run({
      sshOriginalCommand: "list",
      env: { FAKE_SWARM_INFO: "active true other-cluster-id" },
    });
    expect(wrongCluster.status).toBe(2);
    expect(wrongCluster.stdout).toBe("opscrew-swarm-preview: refused swarm\n");

    // Deploy PR 42, then verify local logs and local gc (idle past LIFETIME_DAYS).
    expect(h.run({ sshOriginalCommand: `up 42 ${DIGEST_A}` }).status).toBe(0);
    const logs = h.run({ args: [h.app, "logs", "42"] });
    expect(logs.status).toBe(0);
    expect(logs.stdout).toContain("preview app ready");
    expect(logs.stdout).toContain("opscrew-swarm-preview: listed 42");

    // Backdate updated timestamp by 10 days (> LIFETIME_DAYS=7) and run local gc.
    h.age(42);
    const gc = h.run({ args: [h.app, "gc"] });
    expect(gc.status).toBe(0);
    expect(gc.stdout).toBe("");
    expect(h.readState("removed.log")).toContain("opscrew-shop-preview-pr-42");
  });

  it("reloads edge via http://127.0.0.1:2019/load, falls back only when unreachable, and rolls back rejected site configs without restarting edge (B1, L2)", () => {
    const h = createHarness();
    const ok = h.run({ sshOriginalCommand: `up 42 ${DIGEST_A}` });
    expect(ok.status, ok.stderr).toBe(0);
    expect(h.readState("reloads.log")).toContain("http://127.0.0.1:2019/load");

    // Admin API unreachable -> falls back to `docker service update --force`, fails up if both fail.
    const hFail = createHarness();
    const failed = hFail.run({
      sshOriginalCommand: `up 42 ${DIGEST_A}`,
      env: { FAKE_RELOAD_FAIL: "1" },
    });
    expect(failed.status).toBe(4);
    expect(failed.stdout).toBe("opscrew-swarm-preview: failed edge\n");
    expect(hFail.readState("reloads.log")).toContain("http://127.0.0.1:2019/load");
    expect(hFail.readState("reloads.log")).toContain("service update --force");

    // L2: Admin API answered and rejected config (exit 42) -> does NOT force-restart edge,
    // removes the bad site file, reloads previous good config, and fails up cleanly.
    const hReject = createHarness();
    const rejected = hReject.run({
      sshOriginalCommand: `up 42 ${DIGEST_A}`,
      env: { FAKE_RELOAD_REJECT: "1" },
    });
    expect(rejected.status).toBe(4);
    expect(rejected.stdout).toBe("opscrew-swarm-preview: failed edge\n");
    expect(hReject.readState("reloads.log")).not.toContain("service update --force");
    expect(hReject.readState("reloads.log").trim().split("\n")).toHaveLength(2);
    expect(existsSync(join(hReject.recipeDir, "sites", "opscrew-shop-preview-pr-42.caddy"))).toBe(
      false,
    );
  });

  it("unescapes dotenvLine double-quote escapes losslessly without shell expansion (L3)", () => {
    const h = createHarness();
    const original = "pa'ss\"w\\tail\n$HOME`id`$(echo pwn)$$";
    const encoded = original
      .replace(/\\/g, "\\\\")
      .replace(/"/g, '\\"')
      .replace(/\n/g, "\\n")
      .replace(/\$/g, "$$$$");
    writeFileSync(
      join(h.recipeDir, "values.env"),
      `STRIPE_KEY=${h.secretVal}\nDOTENV_TEST_VAL="${encoded}"\n`,
      "utf8",
    );
    const res = h.run({ sshOriginalCommand: `up 42 ${DIGEST_A}` });
    expect(res.status, res.stderr).toBe(0);
    expect(h.readState("deploy-env-dotenv")).toBe(original);
  });

  it("refuses invocation from non-canonical path", () => {
    const script = renderSwarmPreviewHelperScript();
    const dir = mkdtempSync(join(tmpdir(), "opscrew-bad-path-"));
    try {
      const p = join(dir, "evil-helper");
      writeFileSync(p, script, "utf8");
      chmodSync(p, 0o755);
      const res = spawnSync("sh", [toPosix(p), "shop-preview", "list"], { encoding: "utf8" });
      expect(res.status).toBe(4);
      expect(res.stdout).toBe("opscrew-swarm-preview: failed start\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
