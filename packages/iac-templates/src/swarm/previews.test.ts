// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Swarm stack YAML and shell assertions, not JS templates.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fakeSecret } from "@opscrew/core/testing";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testContext } from "../__fixtures__/plans";
import { withServices } from "../catalog/__fixtures__/plans";
import { portainerTestPlan } from "../portainer-target/__fixtures__/plans";
import { withBuild } from "../workflow/__fixtures__/plans";
import {
  portainerSwarmPreviewsRefusal,
  renderSwarmPreviewEdgeStack,
  renderSwarmPreviewHelperScript,
  renderSwarmPreviewRecipe,
  renderSwarmPreviewWorkflow,
  SWARM_PREVIEW_HELPER_PATH,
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

function portainerSwarmPreviewPlan(): DeployPlan {
  const base = portainerTestPlan({ web: { mode: "proxy", port: 8080 }, postgres: true });
  const parsed = DeployPlanSchema.parse({
    ...base,
    app: { ...base.app, name: "shop-preview" },
    deploy: { ...base.deploy, snapshots: false },
    target: { ...base.target, swarm: true },
  });
  // Past the schema (which already refuses previews on Portainer) to test runtime refusal.
  return {
    ...parsed,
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
  } as DeployPlan;
}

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

const toPosix = (p: string) =>
  process.platform === "win32"
    ? p.replace(/^([A-Za-z]):/, (_, d: string) => `/${d.toLowerCase()}`).replaceAll("\\", "/")
    : p;

interface HarnessResult {
  status: number;
  stdout: string;
  stderr: string;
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

  constructor(plan: DeployPlan = ownSwarmPreviewPlan()) {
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
      memoryCapMb: 2048,
      env: {
        app: "APP_SECRET=@SECRET:app-secret:hex32@\n",
        services: { db: "OPSCREW_DB_PASSWORD=@SECRET:db-password:hex32@\n" },
      },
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
echo "docker $*" >> "$S/docker.log"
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
    if [ ! -f "$S/stacks" ] || ! grep -Fxq "$_last" "$S/stacks"; then
      echo "$_last" >> "$S/stacks"
    fi
    echo "$_last" >> "$S/deployed.log"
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
    exit 0
    ;;
  "exec edge-caddy-cid")
    echo "$*" >> "$S/reloads.log"
    if [ "\${FAKE_RELOAD_REJECT:-}" = "1" ] && [ -f "${toPosix(this.recipeDir)}/sites/opscrew-${this.app}-pr-42.caddy" ]; then exit 42; fi
    if [ "\${FAKE_RELOAD_FAIL:-}" = "1" ]; then exit 1; fi
    exit 0
    ;;
  "service update")
    echo "$*" >> "$S/reloads.log"
    if [ "\${FAKE_RELOAD_FAIL:-}" = "1" ]; then exit 1; fi
    exit 0
    ;;
  "volume ls")
    case "$*" in
      *"com.docker.stack.namespace=opscrew-${this.app}-pr-"*)
        echo "\${5#label=com.docker.stack.namespace=}_db_data"
        ;;
    esac
    exit 0
    ;;
  "volume rm")
    shift 2
    echo "$*" >> "$S/volumes-removed.log"
    exit 0
    ;;
  "login ghcr.io")
    cat >/dev/null
    echo "docker-login-ok" >> "$S/docker.log"
    exit 0
    ;;
  "service ls")
    echo "svc1"
    exit 0
    ;;
  "service inspect")
    echo "opscrew-${this.app}-pr-42_app"
    exit 0
    ;;
  "service logs")
    echo "preview app ready"
    exit 0
    ;;
esac
exit 0
`;
    const dockerPath = join(this.binDir, "docker");
    writeFileSync(dockerPath, dockerStub, "utf8");
    chmodSync(dockerPath, 0o755);
  }

  run(opts: {
    sshOriginalCommand?: string;
    args?: string[];
    stdin?: string;
    env?: Record<string, string>;
  }): HarnessResult {
    const helperPosix = toPosix(this.helperPath);
    const binPosix = toPosix(this.binDir);
    const argv = opts.args ?? [this.app];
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
    const res = spawnSync("sh", [helperPosix, ...argv], {
      encoding: "utf8",
      input: opts.stdin ?? "",
      env,
    });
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

function createHarness(plan?: DeployPlan): SwarmPreviewHarness {
  const h = new SwarmPreviewHarness(plan);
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
      env: {
        app: "APP_SECRET=@SECRET:app-secret:hex32@\n",
        services: { db: "OPSCREW_DB_PASSWORD=@SECRET:db-password:hex32@\n" },
      },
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

  it("refuses Portainer Swarm previews with why and what to use instead", () => {
    const plan = portainerSwarmPreviewPlan();
    const refusal = portainerSwarmPreviewsRefusal(plan);
    expect(refusal).toBeDefined();
    expect(refusal?.problem).toContain("Portainer Swarm");
    expect(refusal?.problem).toContain("PORTAINER_API_KEY");
    expect(refusal?.problem).toContain("ADR 0026");
    expect(refusal?.fix).toContain("your own Docker Swarm over SSH");

    expect(() =>
      renderSwarmPreviewRecipe(plan, {
        repository: REPO,
        imageName: IMAGE_NAME,
        clusterId: CLUSTER,
        dataNodeId: NODE,
        memoryCapMb: 512,
        env: { app: "", services: {} },
      }),
    ).toThrow(/Portainer Swarm/);
    expect(() => renderSwarmPreviewWorkflow(plan, testContext())).toThrow(/Portainer Swarm/);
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
  });

  it("renders per-app preview edge stack pinned to dataNodeId with admin localhost:2019, sites mount, origin-ca TLS, and tunnel mode (B1)", () => {
    const plan = ownSwarmPreviewPlan();
    const edge = renderSwarmPreviewEdgeStack(plan, { dataNodeId: NODE, tlsMode: "origin-ca" });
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
    expect(doc.services.caddy?.volumes).toContain(
      "/srv/apps/shop-preview/previews/edge/tls:/etc/caddy/tls/shop-preview:ro",
    );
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

    // Tunnel mode disables auto_https and adds cloudflared on preview_edge.
    const tunnelPlan = {
      ...plan,
      target: { ...plan.target, access: "tunnel" },
    } as DeployPlan;
    const tunnelEdge = renderSwarmPreviewEdgeStack(tunnelPlan, { dataNodeId: NODE });
    expect(tunnelEdge.tunnelMode).toBe(true);
    expect(tunnelEdge.caddyfile).toContain("auto_https off");
    const tDoc = parse(tunnelEdge.stackYaml) as {
      services: Record<string, Record<string, unknown>>;
    };
    expect(tDoc.services.caddy?.ports).toBeUndefined();
    expect(tDoc.services.cloudflared).toBeDefined();
    expect(tDoc.services.cloudflared?.networks).toEqual(["preview_edge"]);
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
      env: { app: "", services: { cache: "OPSCREW_SVC_CACHE_PASSWORD=@SECRET:c:hex32@\n" } },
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
    expect(h.readState("deployed.log").trim()).toBe("opscrew-shop-preview-pr-42");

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
    const auditLog = readFileSync(join(h.recipeDir, "previews.log"), "utf8");
    const combined = `${res.stdout}${res.stderr}${auditLog}${h.readState("docker.log")}`;
    expect(combined).not.toContain(h.secretVal);
    expect(auditLog).toMatch(/up 42 key running/);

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
    expect(h.readState("volumes-removed.log")).toContain("opscrew-shop-preview-pr-42_db_data");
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
    const previewMeta = join(h.recipeDir, "state", "pr-42", ".preview");
    const oldTs = Math.floor(Date.now() / 1000) - 10 * 86_400;
    writeFileSync(
      previewMeta,
      readFileSync(previewMeta, "utf8").replace(/updated=\d+/, `updated=${oldTs}`),
      "utf8",
    );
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
