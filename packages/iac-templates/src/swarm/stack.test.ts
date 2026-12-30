// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Compose/Swarm interpolation in expected YAML, not JavaScript templates.
import { sha256Hex } from "@opscrew/core";
import { type AppBuild, type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testContext, testPlan } from "../__fixtures__/plans";
import { withServices } from "../catalog/__fixtures__/plans";
import { IMAGES } from "../pins";
import {
  fillPortainerStack,
  PORTAINER_VERSION_PATH,
  portainerImageVersion,
  portainerVersionVolume,
} from "../portainer-target";
import { portainerTestPlan, TEST_ENV } from "../portainer-target/__fixtures__/plans";
import type { RuntimeContext } from "../runtime";
import { appHealthcheck } from "../runtime/healthcheck";
import { withOwnDatabase } from "../workflow/__fixtures__/own-database";
import { withBuild, withProcesses, withSqlite } from "../workflow/__fixtures__/plans";
import {
  hasSwarmCaddyCapabilities,
  isSwarmStatusService,
  renderSwarmStack,
  requireSwarmStackSupport,
  SWARM_NEW_COMPANION,
  SWARM_RELEASE_MARK,
  SWARM_STATUS_SERVICE,
  type SwarmStackOptions,
  swarmBeforeMinutes,
  swarmChecksHealthPath,
  swarmReleaseCompanions,
  swarmStackEnvKeys,
} from "./index";

type SwarmDoc = {
  version: string;
  services: Record<string, Record<string, unknown>>;
  networks: Record<string, Record<string, unknown>>;
  volumes?: Record<string, unknown>;
  configs?: Record<string, Record<string, unknown>>;
};

/** A Swarm node id as `docker info` reports it (25 lower-case letters and digits). */
const NODE = "x7g2m9k4p1q8r5t3v6w0y2z4a";
const IMAGE = `ghcr.io/acme/shop@sha256:${"ab".repeat(32)}`;
const FILE: SwarmStackOptions = { configs: "file", dataNodeId: NODE };

/** `plan` without snapshots, which a Swarm stack does not take yet. */
function noSnapshots(plan: DeployPlan): DeployPlan {
  return DeployPlanSchema.parse({ ...plan, deploy: { ...plan.deploy, snapshots: false } });
}

function swarmPlan(o: Parameters<typeof portainerTestPlan>[0] = {}): DeployPlan {
  return noSnapshots(portainerTestPlan(o));
}

function render(plan: DeployPlan, options: Partial<SwarmStackOptions> = {}) {
  const rendered = renderSwarmStack(plan, testContext(), { ...FILE, ...options });
  return { ...rendered, doc: parse(rendered.stack.content) as SwarmDoc };
}

/** `plan` on a Swarm in the user's Portainer, with `target` over it. */
function onSwarmPlan(plan: DeployPlan, target: Record<string, unknown> = {}): DeployPlan {
  return DeployPlanSchema.parse({ ...plan, target: { ...plan.target, swarm: true, ...target } });
}

/** `plan` with that many copies of its web process, which only a Swarm's plan may have. */
function withReplicas(plan: DeployPlan, replicas: number): DeployPlan {
  const swarm = onSwarmPlan({ ...plan, deploy: { ...plan.deploy, strategy: "rolling" } });
  return DeployPlanSchema.parse({ ...swarm, app: { ...swarm.app, replicas } });
}

/** A non-web `shop` (process health check by default, recreate) on a Hetzner plan with Postgres. */
function nonWebPlan(healthCheck: DeployPlan["app"]["healthCheck"] = { kind: "process" }) {
  const base = testPlan();
  const { port: _port, healthPath: _hp, ...restApp } = base.app;
  return noSnapshots(
    DeployPlanSchema.parse({
      ...base,
      app: { ...restApp, healthCheck },
      deploy: { ...base.deploy, strategy: "recreate" },
      dns: { provider: "none", proxied: false },
    }),
  );
}

describe("renderSwarmStack", () => {
  it("renders a valid v3.8 Swarm stack with start-first rolling updates, deploy.resources, and no unsupported Compose keys", () => {
    const plan = withReplicas(swarmPlan({ web: { mode: "caddy" }, postgres: true }), 2);
    const { stack, doc } = render(plan);

    expect(stack.path).toBe("opscrew/runtime/swarm-stack.yaml");
    expect(doc.version).toBe("3.8");

    const app = doc.services.app;
    expect(app?.mem_limit).toBeUndefined();
    expect(app?.restart).toBeUndefined();
    expect(app?.depends_on).toBeUndefined();
    expect(app?.env_file).toBeUndefined();
    expect(app?.security_opt).toBeUndefined();
    expect(app?.cap_drop).toEqual(["ALL"]);
    expect(app?.healthcheck).toBeDefined();
    expect(app?.deploy).toEqual({
      mode: "replicated",
      replicas: 2,
      update_config: {
        parallelism: 1,
        delay: "10s",
        failure_action: "rollback",
        monitor: "30s",
        order: "start-first",
      },
      rollback_config: { parallelism: 1, order: "start-first" },
      restart_policy: { condition: "any", delay: "5s" },
      resources: { limits: { memory: `${plan.app.memoryMb}M` } },
    });
    expect(doc.services.caddy?.ports).toEqual(["80:80", "443:443", "443:443/udp"]);
  });

  it("runs app.replicas copies anywhere on the Swarm, or one (FR-11301)", () => {
    const plan = swarmPlan({ web: { mode: "caddy" }, postgres: true });
    const one = render(withReplicas(plan, 1));
    expect(render(onSwarmPlan(plan)).stack.content).toBe(one.stack.content);
    const three = render(withReplicas(plan, 3));
    expect(three.doc.services.app?.deploy).toMatchObject({
      replicas: 3,
      update_config: { order: "start-first" },
      rollback_config: { order: "start-first" },
    });
    // A Swarm of fewer nodes than copies still runs them all.
    expect(three.stack.content).not.toContain("max_replicas_per_node");
    expect(three.doc.services.app?.deploy).not.toHaveProperty("placement");
    expect(three.stack.content.replace("replicas: 3", "replicas: 1")).toBe(one.stack.content);
  });

  it("encrypts every overlay network only when the plan asks for it (FR-11304)", () => {
    const plan = swarmPlan({ web: { mode: "caddy" }, postgres: true });
    const off = render(onSwarmPlan(plan), { image: IMAGE }).doc.networks;
    expect(off).toEqual({
      edge: { driver: "overlay" },
      internal: { driver: "overlay", internal: true },
      status: { driver: "overlay", internal: true },
    });
    const encrypted = onSwarmPlan(plan, { overlayEncrypted: true });
    const driver_opts = { encrypted: "true" };
    expect(render(encrypted, { image: IMAGE }).doc.networks).toEqual({
      edge: { ...off.edge, driver_opts },
      internal: { ...off.internal, driver_opts },
      status: { ...off.status, driver_opts },
    });
  });

  it.each(["caddy", "nginx", "openlitespeed"])(
    "gives no health check a start_interval behind %s, which `docker stack deploy` refuses",
    (edge) => {
      const plan = onSwarmPlan(swarmPlan({ web: { mode: "caddy" }, postgres: true, redis: true }), {
        edge,
      });
      const { doc, stack } = render(plan);
      expect(doc.services[edge]).toBeDefined();
      expect(doc.services.db?.healthcheck).toBeDefined();
      expect(stack.content).not.toContain("start_interval");
    },
  );

  it("gives Caddy its folders in memory as volumes, since Swarm ignores a service's tmpfs", () => {
    for (const web of [
      { mode: "caddy" },
      { mode: "tunnel" },
      { mode: "proxy", port: 8080 },
    ] as const) {
      const { doc } = render(swarmPlan({ web, postgres: true }), { image: IMAGE });
      for (const [name, service] of Object.entries(doc.services)) {
        expect(service, `${web.mode} ${name}`).not.toHaveProperty("tmpfs");
      }
      const memory = ((doc.services.caddy?.volumes ?? []) as unknown[]).filter(
        (volume) => typeof volume !== "string",
      );
      expect(memory, web.mode).toEqual(
        web.mode === "caddy"
          ? []
          : [
              { type: "tmpfs", target: "/data" },
              { type: "tmpfs", target: "/config" },
            ],
      );
      expect(doc.services.caddy?.read_only, web.mode).toBe(web.mode === "caddy" ? undefined : true);
    }
  });

  it("says when a Swarm can't ask the image for the health path (FR-11305)", () => {
    const plan = swarmPlan({ web: { mode: "caddy" } });
    expect(swarmChecksHealthPath(plan)).toBe(true);
    const built = withBuild(plan, "railpack");
    const bare = { ...built.app.build, probe: "none" } as DeployPlan["app"]["build"];
    const compiled = { ...built, app: { ...built.app, build: bare } } as DeployPlan;
    expect(swarmChecksHealthPath(compiled)).toBe(false);
    expect(render(compiled).doc.services.app).not.toHaveProperty("healthcheck");
    expect(swarmChecksHealthPath(nonWebPlan())).toBe(false);
  });

  it("pins every service that keeps data to the inspected node by its id, never by its role", () => {
    const plan = swarmPlan({ web: { mode: "caddy" }, postgres: true });
    const { stack, doc } = render(plan);

    const pinned = { constraints: [`node.id == ${NODE}`] };
    expect(doc.services.db?.deploy).toMatchObject({
      replicas: 1,
      update_config: { order: "stop-first", failure_action: "pause" },
      placement: pinned,
    });
    // Caddy keeps its certificates in a volume, and reads the version from the stamp's.
    expect(doc.services.caddy?.deploy).toMatchObject({ replicas: 1, placement: pinned });
    // The stateless app may run anywhere.
    expect(doc.services.app?.deploy).not.toHaveProperty("placement");
    // Only the Swarm's status reader also needs a manager; nothing is pinned by role alone.
    for (const [name, service] of Object.entries(doc.services)) {
      const constraints = (service.deploy as { placement?: { constraints: string[] } }).placement
        ?.constraints;
      if (constraints === undefined) continue;
      expect(constraints[0], name).toBe(`node.id == ${NODE}`);
      if (name !== "swarm-status") expect(constraints, name).toEqual([`node.id == ${NODE}`]);
    }
    expect(stack.content.match(/node\.role/g)).toHaveLength(1);

    const sqlite = withSqlite(withBuild(swarmPlan({ web: { mode: "caddy" } }), "railpack"), {
      dir: "data",
    });
    const pinnedApp = render(sqlite);
    expect(pinnedApp.doc.services.app?.deploy).toMatchObject({
      replicas: 1,
      update_config: { order: "stop-first", failure_action: "pause" },
      placement: pinned,
    });
    expect(pinnedApp.doc.volumes).toHaveProperty("sqlite");
  });

  it("pins the workers beside an app that keeps data, and each companion that keeps data", () => {
    const base = withProcesses(
      withSqlite(withBuild(swarmPlan({ web: { mode: "caddy" } }), "railpack"), { dir: "data" }),
      { workers: [{ name: "worker", command: "bin/jobs", count: 2 }] },
    );
    const image = (repository: string) => ({
      repository,
      tag: "1.0",
      digest: `sha256:${"b".repeat(64)}`,
    });
    const plan = DeployPlanSchema.parse({
      ...base,
      storage: {
        ...base.storage,
        volumes: [{ name: "vmail", dir: "vmail", purpose: "Mailboxes" }],
      },
      companions: [
        {
          name: "postfix",
          image: image("mailcow/postfix"),
          memoryMb: 256,
          volumes: [{ volume: "vmail", target: "/var/vmail" }],
        },
        { name: "clamd", image: image("mailcow/clamd"), memoryMb: 512 },
      ],
    });
    const { doc } = render(plan);

    const pinned = { constraints: [`node.id == ${NODE}`] };
    // The workers share the app's volume, so they run where it is, one task stopping first.
    expect(doc.services.worker?.deploy).toMatchObject({
      replicas: 2,
      update_config: { order: "stop-first" },
      placement: pinned,
    });
    expect(doc.services.postfix?.deploy).toMatchObject({
      replicas: 1,
      update_config: { order: "stop-first" },
      placement: pinned,
    });
    expect(doc.services.clamd?.deploy).not.toHaveProperty("placement");
    // Each volume once, by the name the services mount.
    expect(Object.keys(doc.volumes ?? {}).sort()).toEqual(
      ["caddy_config", "caddy_data", "sqlite", "version", "vol_vmail"].sort(),
    );
  });

  it("serves the image's version at /.well-known/opscrew-version, as the standalone stack does", () => {
    const plan = swarmPlan({ web: { mode: "caddy" } });
    const { doc, configs } = render(plan, { image: IMAGE });
    const pinned = { constraints: [`node.id == ${NODE}`] };

    // The stamp writes the version into its volume once Swarm runs the image (stamp.test.ts runs
    // its loop), and keeps running: Swarm has no one-off service a stack waits for.
    const stamp = doc.services.stamp;
    expect(stamp?.image).toBe(IMAGES.curl.ref);
    expect(stamp?.environment).toEqual({
      OPSCREW_APP_VERSION: portainerImageVersion(IMAGE),
      OPSCREW_APP_IMAGE: IMAGE,
    });
    const entrypoint = stamp?.entrypoint as string[];
    expect(entrypoint.slice(0, 2)).toEqual(["/bin/sh", "-c"]);
    expect(entrypoint[2]).toContain("while true; do");
    // Compose fills in nothing of the loop: every `$` of it is the shell's.
    expect(swarmStackEnvKeys(entrypoint[2] ?? "")).toEqual([]);
    expect(stamp?.volumes).toEqual(["version:/version"]);
    expect(stamp).toMatchObject({ user: "0:0", init: true, read_only: true, cap_drop: ["ALL"] });
    // It left `internal` for `status`, which it shares with swarm-status alone: no way out.
    expect(stamp?.networks).toEqual(["status"]);
    expect(stamp?.deploy).toMatchObject({
      replicas: 1,
      resources: { limits: { memory: "16M" } },
      placement: pinned,
    });
    for (const key of ["restart", "network_mode", "depends_on", "security_opt", "mem_limit"]) {
      expect(stamp, key).not.toHaveProperty(key);
    }

    // Caddy serves the file read-only at the version path.
    expect(doc.services.caddy?.volumes).toContain("version:/srv/opscrew-version:ro");
    const caddyfile = configs.find((config) => config.path === "configs/caddyfile")?.content;
    expect(caddyfile).toContain(`handle ${PORTAINER_VERSION_PATH} {`);
    expect(caddyfile).toContain("root * /srv/opscrew-version");
    // The volume is the standalone stack's, which destroy knows holds no data.
    expect(doc.volumes).toHaveProperty("version");
    expect(`opscrew-${plan.app.name}_version`).toBe(portainerVersionVolume(plan));
  });

  it("leaves the version to the deploy workflow in the template, as the standalone stack does", () => {
    const { stack, doc } = render(swarmPlan({ web: { mode: "tunnel" } }), {
      configs: "external",
    });
    expect(doc.services.stamp?.environment).toEqual({
      OPSCREW_APP_VERSION: "__OPSCREW_APP_VERSION__",
      OPSCREW_APP_IMAGE: "__OPSCREW_APP_IMAGE__",
    });
    const filled = parse(fillPortainerStack(stack.content, IMAGE)) as SwarmDoc;
    expect(filled.services.stamp?.environment).toEqual({
      OPSCREW_APP_VERSION: portainerImageVersion(IMAGE),
      OPSCREW_APP_IMAGE: IMAGE,
    });
    expect(filled.services.app?.image).toBe(IMAGE);
  });

  it("changes only the stamp and the app's containers with a new image, so Caddy keeps running", () => {
    const plan = withProcesses(swarmPlan({ web: { mode: "caddy" }, postgres: true }), {
      workers: [{ name: "worker", command: "bin/jobs" }],
      cron: [{ name: "nightly", schedule: "0 3 * * *", command: "bin/nightly" }],
    });
    const before = render(plan, { image: IMAGE });
    const after = render(plan, { image: `ghcr.io/acme/shop@sha256:${"cd".repeat(32)}` });
    const changed = Object.keys(before.doc.services).filter(
      (name) =>
        JSON.stringify(before.doc.services[name]) !== JSON.stringify(after.doc.services[name]),
    );
    expect(changed.sort()).toEqual(["app", "cron", "stamp", "worker"]);
    expect(after.configs).toEqual(before.configs);
  });

  it("pins Caddy beside the stamp's volume in every web mode, and has no stamp without a web process", () => {
    const pinned = { constraints: [`node.id == ${NODE}`] };
    for (const web of [{ mode: "tunnel" }, { mode: "proxy", port: 8080 }] as const) {
      const { doc } = render(swarmPlan({ web }));
      // Nothing of Caddy's own to keep there, so it still starts its new task first.
      expect(doc.services.caddy?.deploy, web.mode).toMatchObject({
        update_config: { order: "start-first" },
        placement: pinned,
      });
      expect(doc.services.stamp?.deploy, web.mode).toMatchObject({ placement: pinned });
    }
    const nonWeb = render(nonWebPlan(), { web: { mode: "none" } });
    expect(nonWeb.doc.services.stamp).toBeUndefined();
    expect(nonWeb.doc.volumes ?? {}).not.toHaveProperty("version");
  });

  it("gives Docker's socket to swarm-status alone: read-only, no port, only Caddy's own capability, on the data node, a manager", () => {
    for (const web of [
      { mode: "caddy" },
      { mode: "tunnel" },
      { mode: "proxy", port: 8080 },
    ] as const) {
      const plan = withProcesses(swarmPlan({ web, postgres: true }), {
        workers: [{ name: "worker", command: "bin/jobs" }],
        cron: [{ name: "nightly", schedule: "0 3 * * *", command: "bin/nightly" }],
      });
      const { doc, configs } = render(plan, { image: IMAGE });
      const withSocket = Object.entries(doc.services)
        .filter(([, service]) => JSON.stringify(service.volumes ?? []).includes("docker.sock"))
        .map(([name]) => name);
      expect(withSocket, web.mode).toEqual(["swarm-status"]);
      expect(doc.services["swarm-status"], web.mode).toEqual({
        image: IMAGES.caddy.ref,
        configs: [{ source: "swarm-status", target: "/etc/caddy/Caddyfile" }],
        volumes: [
          "/var/run/docker.sock:/var/run/docker.sock",
          { type: "tmpfs", target: "/data" },
          { type: "tmpfs", target: "/config" },
        ],
        read_only: true,
        cap_drop: ["ALL"],
        // Caddy's binary carries this file capability; without it Caddy does not start at all.
        cap_add: ["NET_BIND_SERVICE"],
        deploy: {
          mode: "replicated",
          replicas: 1,
          update_config: {
            parallelism: 1,
            delay: "10s",
            failure_action: "pause",
            order: "stop-first",
          },
          restart_policy: { condition: "any", delay: "5s" },
          resources: { limits: { memory: "32M" } },
          placement: { constraints: [`node.id == ${NODE}`, "node.role == manager"] },
        },
        logging: doc.services.app?.logging,
        networks: ["status"],
      });
      // Its Caddyfile is a config named after its content, like the stack's other settings files.
      const config = configs.find((c) => c.path === "configs/swarm-status");
      expect(config?.sha256).toBe(sha256Hex(config?.content ?? ""));
      expect(doc.configs?.["swarm-status"]).toEqual({
        name: `opscrew-shop-swarm-status-${config?.sha256.slice(0, 12)}`,
        file: "./configs/swarm-status",
      });
    }
  });

  it("recognises swarm-status as rendered, and no service that differs from it", () => {
    const { doc } = render(swarmPlan({ web: { mode: "tunnel" }, postgres: true }), {
      image: IMAGE,
    });
    const status = doc.services[SWARM_STATUS_SERVICE] ?? {};
    expect(isSwarmStatusService(status)).toBe(true);
    // As a stack deployed before 0.2.18 has it, with the `tmpfs:` Swarm ignored.
    const socket = ["/var/run/docker.sock:/var/run/docker.sock"];
    const before = { ...status, volumes: socket, tmpfs: ["/data", "/config"] };
    expect(isSwarmStatusService(before)).toBe(true);
    for (const [change, spec] of [
      ["another volume", { volumes: [...(status.volumes as unknown[]), "/etc:/host-etc"] }],
      ["no socket", { volumes: [{ type: "tmpfs", target: "/data" }] }],
      ["a port", { ports: ["8080:8080"] }],
      ["another image", { image: "caddy:latest" }],
      ["another config", { configs: [...(status.configs as unknown[]), { source: "caddyfile" }] }],
      ["a writable root", { read_only: false }],
      ["another capability", { cap_add: ["NET_BIND_SERVICE", "SYS_ADMIN"] }],
      ["every capability kept", { cap_drop: [] }],
      ["another network", { networks: ["status", "edge"] }],
      ["privileged", { privileged: true }],
    ] as const) {
      expect(isSwarmStatusService({ ...status, ...spec }), change).toBe(false);
    }
    expect(isSwarmStatusService(doc.services.caddy ?? {})).toBe(false);
  });

  it("recognises the stack Caddy's one capability in every web mode, and no other", () => {
    for (const web of [
      { mode: "caddy" },
      { mode: "tunnel" },
      { mode: "proxy", port: 8080 },
    ] as const) {
      const caddy = render(swarmPlan({ web }), { image: IMAGE }).doc.services.caddy ?? {};
      expect(hasSwarmCaddyCapabilities(caddy), web.mode).toBe(true);
      for (const [change, spec] of [
        ["another capability", { cap_add: ["NET_BIND_SERVICE", "NET_ADMIN"] }],
        ["every capability kept", { cap_drop: [] }],
        ["another image", { image: "caddy:latest" }],
      ] as const) {
        expect(hasSwarmCaddyCapabilities({ ...caddy, ...spec }), `${web.mode}: ${change}`).toBe(
          false,
        );
      }
    }
  });

  it("puts swarm-status and the stamp alone on the status network, which has no way out", () => {
    const plan = withProcesses(swarmPlan({ web: { mode: "tunnel" }, postgres: true }), {
      workers: [{ name: "worker", command: "bin/jobs" }],
    });
    const { doc } = render(plan);
    expect(doc.networks.status).toEqual({ driver: "overlay", internal: true });
    const onStatus = Object.entries(doc.services)
      .filter(([, service]) => (service.networks as string[]).includes("status"))
      .map(([name]) => name);
    expect(onStatus.sort()).toEqual(["stamp", "swarm-status"]);
    expect(doc.services.stamp?.networks).toEqual(["status"]);
    expect(doc.services["swarm-status"]?.networks).toEqual(["status"]);

    // Without a web process there is no stamp, so no status reader and no status network.
    const nonWeb = render(nonWebPlan(), { web: { mode: "none" } });
    expect(nonWeb.doc.services["swarm-status"]).toBeUndefined();
    expect(nonWeb.doc.networks).not.toHaveProperty("status");
    expect(nonWeb.stack.content).not.toContain("docker.sock");
  });

  it("lets swarm-status pass exactly the stamp's two reads about the app's service, and 403 for the rest", () => {
    const filters = (app: string) =>
      `filters=${encodeURIComponent(JSON.stringify({ service: { [app]: true }, "desired-state": { running: true } }))}`;
    const site = (app: string) =>
      [
        "http://:8080 {",
        "\t@service {",
        "\t\tmethod GET HEAD",
        `\t\tpath /services/${app}`,
        "\t}",
        "\t@tasks {",
        "\t\tmethod GET HEAD",
        "\t\tpath /tasks",
        `\t\tvars {http.request.uri.query} ${filters(app)}`,
        "\t}",
        "\thandle @service {",
        "\t\treverse_proxy unix//var/run/docker.sock",
        "\t}",
        "\thandle @tasks {",
        "\t\treverse_proxy unix//var/run/docker.sock",
        "\t}",
        "\thandle {",
        "\t\trespond 403",
        "\t}",
        "}",
        "",
      ].join("\n");
    const base = swarmPlan({ web: { mode: "caddy" } });
    const staging = DeployPlanSchema.parse({
      ...base,
      environment: { name: "staging" },
      app: { ...base.app, name: "shop-staging" },
    });
    for (const [plan, app] of [
      [base, "opscrew-shop_app"],
      [staging, "opscrew-shop-staging_app"],
    ] as const) {
      const { doc, configs } = render(plan);
      const caddyfile = configs.find((c) => c.path === "configs/swarm-status")?.content ?? "";
      // No admin API, no certificates, no saved configuration; then the one site.
      expect(caddyfile).toContain("{\n\tadmin off\n\tauto_https off\n\tpersist_config off\n}\n");
      expect(caddyfile.slice(caddyfile.indexOf("http://"))).toBe(site(app));
      // The stamp asks for exactly these two.
      const loop = (doc.services.stamp?.entrypoint as string[] | undefined)?.[2] ?? "";
      const urls = [...loop.matchAll(/"\$\$api([^"]*)"/g)].map((match) => match[1]);
      expect(urls).toEqual([`/services/${app}`, `/tasks?${filters(app)}`]);
      expect(loop).toContain("api=http://swarm-status:8080\n");
    }
  });

  it("refuses a data node that is not a Swarm node id", () => {
    expect(() => render(swarmPlan(), { dataNodeId: "node.role == manager" })).toThrow(
      /is not a Docker Swarm node id/,
    );
  });

  it("gives each worker its count of replicas", () => {
    const plan = withProcesses(swarmPlan({ postgres: true }), {
      workers: [
        { name: "worker", command: "bin/jobs", count: 3 },
        { name: "mailer", command: "bin/mailer" },
      ],
    });
    const { doc } = render(plan);
    expect(doc.services.worker?.deploy).toMatchObject({ replicas: 3 });
    expect(doc.services.mailer?.deploy).toMatchObject({ replicas: 1 });
  });

  it("keeps the backing services on the internal network alone and gives every other container a way out", () => {
    const plan = withProcesses(swarmPlan({ web: { mode: "tunnel" }, postgres: true }), {
      workers: [{ name: "worker", command: "bin/jobs" }],
      cron: [{ name: "nightly", schedule: "0 3 * * *", command: "bin/nightly" }],
    });
    const { doc } = render(plan);

    // Neither network is attachable (FR-7505): no plain container from outside the stack may join.
    expect(doc.networks.internal).toEqual({ driver: "overlay", internal: true });
    expect(doc.networks.edge).toEqual({ driver: "overlay" });
    expect(doc.networks.edge).not.toHaveProperty("internal");
    expect(doc.services.db?.networks).toEqual(["internal"]);
    for (const name of ["app", "worker", "cron"]) {
      expect(doc.services[name]?.networks, name).toEqual(["edge", "internal"]);
    }
    expect(doc.services.caddy?.networks).toEqual(["edge"]);
    expect(doc.services.cloudflared?.networks).toEqual(["edge"]);

    const nonWeb = render(nonWebPlan(), { web: { mode: "none" } });
    expect(nonWeb.doc.services.caddy).toBeUndefined();
    expect(nonWeb.doc.services.app?.networks).toEqual(["edge", "internal"]);
  });

  it("supports tunnel mode with cloudflared and no published host ports", () => {
    const { doc } = render(swarmPlan({ web: { mode: "tunnel" } }));
    expect(doc.services.caddy?.ports).toBeUndefined();
    expect(doc.services.caddy?.read_only).toBe(true);
    expect(doc.services.cloudflared?.environment).toEqual({
      TUNNEL_TOKEN: "${OPSCREW_TUNNEL_TOKEN}",
    });
    expect(doc.services.cloudflared?.deploy).toMatchObject({
      update_config: { order: "start-first" },
    });
  });

  it("gives Caddy target.caddyMemoryMb, else its 128 MB default", () => {
    const caddyDeploy = (plan: DeployPlan) => render(plan).doc.services.caddy?.deploy;
    const plan = swarmPlan({ web: { mode: "caddy" } });
    expect(caddyDeploy(plan)).toMatchObject({ resources: { limits: { memory: "128M" } } });
    const set = DeployPlanSchema.parse({ ...plan, target: { ...plan.target, caddyMemoryMb: 256 } });
    expect(caddyDeploy(set)).toMatchObject({ resources: { limits: { memory: "256M" } } });
  });

  it("supports proxy mode publishing only the chosen port", () => {
    const { doc } = render(swarmPlan({ web: { mode: "proxy", port: 8080 } }));
    expect(doc.services.caddy?.ports).toEqual(["8080:80"]);
    expect(doc.services.cloudflared).toBeUndefined();
  });

  it("keeps the one capability Caddy's binary needs to start, in every mode", () => {
    for (const web of [
      { mode: "caddy" },
      { mode: "tunnel" },
      { mode: "proxy", port: 8080 },
    ] as const) {
      const { doc } = render(swarmPlan({ web }));
      expect(doc.services.caddy?.cap_drop, web.mode).toEqual(["ALL"]);
      expect(doc.services.caddy?.cap_add, web.mode).toEqual(["NET_BIND_SERVICE"]);
    }
  });

  it("names each settings file after its content, as a file next to the stack or a config created before it", () => {
    const plan = withProcesses(swarmPlan({ web: { mode: "caddy" } }), {
      cron: [{ name: "nightly", schedule: "0 3 * * *", command: "bin/nightly" }],
    });
    const file = render(plan);
    const caddy = file.configs.find((config) => config.path === "configs/caddyfile");
    expect(caddy).toBeDefined();
    if (caddy === undefined) return;
    expect(caddy.content).toContain("reverse_proxy app:");
    expect(caddy.sha256).toBe(sha256Hex(caddy.content));
    expect(caddy.name).toBe(`opscrew-shop-caddyfile-${caddy.sha256.slice(0, 12)}`);
    expect(file.doc.configs?.caddyfile).toEqual({ name: caddy.name, file: "./configs/caddyfile" });
    expect(file.doc.configs?.crontab).toMatchObject({ file: "./configs/crontab" });
    expect(file.doc.services.caddy?.configs).toEqual([
      { source: "caddyfile", target: "/etc/caddy/Caddyfile" },
    ]);
    // No inline content, which `docker stack deploy` refuses.
    expect(JSON.stringify(file.doc.configs)).not.toContain('"content"');

    const external = render(plan, { configs: "external" });
    expect(external.configs).toEqual(file.configs);
    expect(external.doc.configs?.caddyfile).toEqual({ name: caddy.name, external: true });

    // Another Caddyfile is another config: Swarm never changes a config's data.
    const other = render(swarmPlan({ web: { mode: "caddy" }, domain: "other.example.com" }));
    const otherCaddy = other.configs.find((config) => config.path === "configs/caddyfile");
    expect(otherCaddy?.name).not.toBe(caddy.name);

    // A long app name still fits Docker's 64 characters.
    const long = DeployPlanSchema.parse({ ...plan, app: { ...plan.app, name: "a".repeat(41) } });
    for (const config of render(long).configs) {
      expect(config.name.length).toBeLessThanOrEqual(64);
      expect(config.name).toMatch(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*[a-zA-Z0-9]$/);
    }
  });

  it("runs each service's one-time setup beside it, over the network, with nothing of its data (#619)", () => {
    const target = {
      ...portainerTestPlan({ web: { mode: "proxy", port: 8080 } }).target,
      swarm: true,
    } as DeployPlan["target"];
    const plan = noSnapshots(
      withServices(
        [
          {
            name: "db",
            kind: "postgres",
            enabled: true,
            options: { logins: "separate", extensions: ["vector"] },
          },
          { name: "docs", kind: "mongodb", enabled: true, options: { replicaSet: true } },
          { name: "cache", kind: "valkey", enabled: true },
        ],
        { target },
      ),
    );
    const { doc } = render(plan, { image: IMAGE });
    const { "db-init": db, "docs-init": docs } = doc.services;
    expect(Object.keys(doc.services).filter((name) => name.endsWith("-init"))).toEqual([
      "db-init",
      "docs-init",
    ]);
    expect(db).toMatchObject({
      image: doc.services.db?.image,
      environment: {
        POSTGRES_PASSWORD: "${OPSCREW_DB_PASSWORD}",
        OPSCREW_RUN: portainerImageVersion(IMAGE),
      },
      volumes: [{ type: "tmpfs", target: "/var/lib/postgresql/data" }],
      healthcheck: { disable: true },
      cap_drop: ["ALL"],
      networks: ["internal"],
      deploy: {
        replicas: 1,
        restart_policy: { condition: "none", max_attempts: 1 },
        placement: { constraints: [`node.id == ${NODE}`] },
      },
    });
    // No published port, no socket, no way out; nothing of the image's data but empty folders.
    for (const setup of [db, docs]) {
      expect(setup?.ports).toBeUndefined();
      expect(setup?.volumes).toSatisfy((volumes: { type: string }[]) =>
        volumes.every(({ type }) => type === "tmpfs"),
      );
    }
    const script = (setup: Record<string, unknown> | undefined) =>
      String((setup?.entrypoint as string[] | undefined)?.[2]).replaceAll("$$", "$");
    // The server asks for a password at its own name: the superuser's, from the stack's variables.
    expect(script(db)).toContain('PGPASSWORD="$POSTGRES_PASSWORD"');
    expect(script(db)).toContain("export PGHOST=db;");
    expect(script(db)).not.toContain("127.0.0.1");
    expect(script(docs)).toContain("mongosh --quiet --host docs ");
    // The app never gets the superuser's or the owner's password.
    const app = JSON.stringify(doc.services.app);
    expect(app).not.toContain("OPSCREW_DB_PASSWORD");
    expect(app).not.toMatch(/OWNER_PASSWORD/);
  });

  it("gives the user's own Swarm the files that go first, and the owner's login to the release command alone (#619)", () => {
    const target = {
      provider: "own",
      mode: "vps-compose",
      arch: "amd64",
      access: "public",
      swarm: true,
    } as DeployPlan["target"];
    const plain = noSnapshots(
      withServices(
        [
          { name: "db", kind: "postgres", enabled: true, options: { logins: "separate" } },
          { name: "cache", kind: "valkey", enabled: true },
        ],
        { target },
      ),
    );
    const plan = DeployPlanSchema.parse({
      ...plain,
      app: { ...plain.app, releaseCommand: "bin/migrate --all" },
      processes: {
        ...plain.processes,
        workers: [{ name: "mail", command: "node w.js", count: 1, source: "user" }],
      },
    });
    const { stack, stages, doc } = render(plan, { image: IMAGE, run: "7" });
    const before = parse(stages?.before ?? "") as SwarmDoc;
    const release = parse(stages?.release ?? "") as SwarmDoc;

    // The app, its worker and Caddy aren't named in a file that goes first: they stay as they run.
    expect(Object.keys(before.services).sort()).toEqual(["cache", "db", "db-init", "release"]);
    expect(Object.keys(release.services)).toEqual(["release"]);
    for (const name of Object.keys(before.services)) {
      expect(before.services[name], name).toEqual(doc.services[name]);
    }
    // Each file has what its services name, and nothing else.
    expect(Object.keys(before.networks)).toEqual(["internal"]);
    for (const name of Object.keys(before.volumes ?? {})) {
      expect(JSON.stringify(before.services), name).toContain(`"${name}:`);
    }
    expect(release).not.toHaveProperty("volumes");
    expect(stages?.before).not.toContain("--prune");
    expect(stages?.release).not.toContain("--prune");
    expect(stack.content).toContain("--prune");

    // At rest: another image, nothing to run, no password.
    expect(doc.services.release).toMatchObject({
      image: IMAGES.curl.ref,
      entrypoint: ["/bin/true"],
      environment: { OPSCREW_RELEASE: "skip", OPSCREW_RUN: "7" },
    });
    expect(JSON.stringify(doc.services.release)).not.toContain("PASSWORD");
    // Running: the new image with the app's environment, the owner's login instead of the app's.
    const running = release.services.release;
    expect(running).toMatchObject({
      image: IMAGE,
      environment: { OPSCREW_RELEASE: "run", OPSCREW_RUN: "7" },
      healthcheck: { disable: true },
      cap_drop: ["ALL"],
      networks: ["edge", "internal"],
      deploy: { replicas: 1, restart_policy: { condition: "none", max_attempts: 1 } },
    });
    expect(running?.ports).toBeUndefined();
    expect(running?.command).toEqual(["bin/migrate", "--all"]);
    const url = (service: Record<string, unknown> | undefined) =>
      String((service?.environment as Record<string, string> | undefined)?.DATABASE_URL);
    expect(url(running)).toContain("app_owner");
    // The app's own address comes from its environment file, with the login it always runs with.
    expect(url(doc.services.app)).toBe("${DATABASE_URL}");
    for (const [name, service] of Object.entries(doc.services)) {
      if (name === "db" || name === "db-init") continue;
      expect(JSON.stringify(service), name).not.toMatch(/OWNER_PASSWORD|app_owner/);
    }
    // In Portainer the deploy workflow makes the stages, from the one file the plan binds: at rest
    // too, with the running release in a comment.
    const portainer = DeployPlanSchema.parse({
      ...swarmPlan({ web: { mode: "caddy" }, releaseCommand: "bin/migrate --all" }),
      services: plan.services,
    });
    const inPortainer = render(portainer);
    expect(inPortainer.stages).toBeUndefined();
    expect(inPortainer.doc.services.release).toMatchObject({
      image: IMAGES.curl.ref,
      environment: { OPSCREW_RELEASE: "skip", OPSCREW_RUN: "__OPSCREW_DEPLOY_RUN__" },
    });
    const comment = inPortainer.stack.content
      .split("\n")
      .filter((line) => line.startsWith(SWARM_RELEASE_MARK))
      .map((line) => line.slice(SWARM_RELEASE_MARK.length));
    const commented = (parse(`services:\n${comment.join("\n")}\n`) as SwarmDoc).services.release;
    expect(commented).toMatchObject({
      image: "__OPSCREW_APP_IMAGE__",
      environment: { OPSCREW_RELEASE: "run", OPSCREW_RUN: "__OPSCREW_DEPLOY_RUN__" },
      deploy: { restart_policy: { condition: "none", max_attempts: 1 } },
    });
    expect(url(commented)).toContain("app_owner");
    // Neither a setup nor a command: the one file it always was.
    const cacheOnly = noSnapshots(
      withServices([{ name: "cache", kind: "valkey", enabled: true }], { target }),
    );
    expect(render(cacheOnly).stages).toBeUndefined();
    expect(render(cacheOnly, { run: "7" }).stack).toEqual(render(cacheOnly).stack);
  });

  it("starts the companions the release command needs before it, but none a version uses (#619)", () => {
    const base = withBuild(
      swarmPlan({ postgres: false, releaseCommand: "bin/migrate" }),
      "railpack",
    );
    const own = withOwnDatabase(base, {
      deploy: { snapshots: false },
      volumes: [
        { name: "pgdata", dir: "pgdata" },
        { name: "scratch", dir: "scratch" },
      ],
    });
    const plan = DeployPlanSchema.parse({
      ...own,
      target: {
        provider: "own",
        mode: "vps-compose",
        arch: "amd64",
        access: "public",
        swarm: true,
      },
      // It needs `pg` itself.
      app: { ...own.app, dependsOn: ["indexer"] },
    });
    expect(swarmReleaseCompanions(plan)).toEqual(["pg", "indexer"]);
    expect(swarmBeforeMinutes(plan)).toBe(30);
    const { stages, doc } = render(plan, { image: IMAGE, run: "7" });
    const before = parse(stages?.before ?? "") as SwarmDoc;
    // Together with what gives their folders an owner; `idle` waits for the new version.
    expect(Object.keys(before.services).sort()).toEqual([
      "companion_folders",
      "indexer",
      "pg",
      "release",
    ]);
    const { pg } = before.services;
    // Nothing else tells it from the version's own.
    const labels = { [SWARM_NEW_COMPANION]: "true" };
    expect(pg).toEqual({
      ...doc.services.pg,
      deploy: { ...(doc.services.pg?.deploy as object), labels },
    });
    // Once the version runs, nothing marks them.
    expect(JSON.stringify(doc)).not.toContain(SWARM_NEW_COMPANION);

    const names = (keptCompanions: string[]) => {
      const kept = render(plan, { image: IMAGE, run: "7", keptCompanions });
      expect(kept.stack).toEqual(render(plan, { image: IMAGE, run: "7" }).stack);
      return Object.keys((parse(kept.stages?.before ?? "") as SwarmDoc).services).sort();
    };
    expect(names(["pg"])).toEqual(["companion_folders", "indexer", "release"]);
    expect(names(["pg", "indexer"])).toEqual(["release"]);
    // Without a release command nothing of it.
    const { releaseCommand: _command, ...app } = plan.app;
    const plain = DeployPlanSchema.parse({ ...plan, app });
    expect(swarmReleaseCompanions(plain)).toEqual([]);
    expect(render(plain, { image: IMAGE, run: "7" }).stages).toBeUndefined();
  });

  it("refuses each plan feature a Swarm stack does not do yet, naming it, rather than leaving it out", () => {
    const PROXY_TARGET = portainerTestPlan({ web: { mode: "proxy", port: 8080 } }).target;
    /** The render's refusal, which the check before any render gives too ("rendered" for none). */
    const refusal = (
      plan: DeployPlan,
      ctx: Pick<RuntimeContext, "acmeEmail" | "originTls"> = testContext(),
      options = {},
    ) => {
      let checked = "rendered";
      try {
        requireSwarmStackSupport(plan, ctx, options);
      } catch (error) {
        expect(error).toMatchObject({ code: "PHASE_PRECONDITION" });
        checked = String(error);
      }
      try {
        renderSwarmStack(plan, ctx, { ...FILE, ...options });
      } catch (error) {
        expect(error).toMatchObject({ code: "PHASE_PRECONDITION" });
        expect(String(error)).toBe(checked);
        return checked;
      }
      expect(checked).toBe("rendered");
      return checked;
    };
    // Portainer's deploy workflow learns on the site whether the command has ended.
    expect(refusal(swarmPlan({ releaseCommand: "bin/migrate" }))).toBe("rendered");
    const unreachable = DeployPlanSchema.parse({
      ...swarmPlan({ web: { mode: "proxy", port: 8080 }, releaseCommand: "bin/migrate" }),
      dns: { provider: "none", proxied: false },
    });
    expect(refusal(unreachable)).toMatch(
      /cannot deploy shop to a Docker Swarm yet: it uses a release command \(app\.releaseCommand\) and no site that GitHub can reach/,
    );
    expect(() => requireSwarmStackSupport(unreachable, {})).toThrow(
      expect.objectContaining({
        hint: expect.stringMatching(
          /give the app a domain that answers on the internet .*, or run the migrations in the app's start command instead of app\.releaseCommand .*; or deploy it to a server or a Docker host without Swarm\.$/,
        ),
      }),
    );
    // A worker with the name of a service's setup would take its place in the stack.
    const named = withServices(
      [{ name: "docs", kind: "mongodb", enabled: true, options: { replicaSet: true } }],
      { target: { ...PROXY_TARGET, swarm: true } as DeployPlan["target"] },
    );
    expect(refusal(noSnapshots(named))).toBe("rendered");
    expect(
      refusal(
        noSnapshots({
          ...named,
          processes: {
            ...named.processes,
            workers: [{ name: "docs-init", command: "node w.js", count: 1, source: "user" }],
          },
        } as DeployPlan),
      ),
    ).toMatch(/the name docs-init, which the stack gives a service's one-time setup/);
    expect(
      refusal(
        noSnapshots(
          withServices([{ name: "search", kind: "opensearch", enabled: true }], {
            target: PROXY_TARGET,
          }),
        ),
      ),
    ).toMatch(/OpenSearch search, which needs the kernel setting vm\.max_map_count/);
    const caddy = swarmPlan({ web: { mode: "caddy" } });
    expect(
      refusal(
        DeployPlanSchema.parse({
          ...caddy,
          security: { basicAuth: { username: "team", realm: "Restricted" } },
        }),
      ),
    ).toBe("rendered");
    expect(
      refusal(caddy, testContext({ originTls: { hostnames: ["shop.example.com"] } } as never)),
    ).toMatch(/Cloudflare origin TLS/);
    // Behind a tunnel the stack's Caddy is no origin, so origin TLS does not apply there.
    expect(
      refusal(
        swarmPlan({ web: { mode: "tunnel" } }),
        testContext({ originTls: { hostnames: ["shop.example.com"] } } as never),
      ),
    ).toBe("rendered");
    // Snapshots are enabled on Swarm (T11309); stop-required scheduled snapshots stay refused on Portainer Swarm.
    expect(refusal(portainerTestPlan({ postgres: true }))).toBe("rendered");
    expect(
      refusal(
        DeployPlanSchema.parse({
          ...swarmPlan({ postgres: true }),
          snapshots: { schedule: { every: "daily" } },
        }),
      ),
    ).toBe("rendered");
    expect(
      refusal(
        swarmPlan({
          env: [{ name: "OPSCREW_RUN", secret: true, source: "user", optional: false }],
        }),
      ),
    ).toMatch(/the app's variable OPSCREW_RUN, which OpsCrew sets itself/);
    expect(refusal(swarmPlan(), testContext(), { image: "ghcr.io/acme/shop:latest" })).toMatch(
      /the image ghcr\.io\/acme\/shop:latest, which is not a GitHub Container Registry image pinned by digest/,
    );
    expect(refusal(swarmPlan(), testContext(), { image: IMAGE })).toBe("rendered");
  });
});

describe("the app's health check on a Swarm", () => {
  /** A Swarm plan whose image `builder` builds for `language`, probed with `probe`. */
  function builtPlan(
    builder: AppBuild["builder"],
    language: AppBuild["runtime"]["language"],
    probe: AppBuild["probe"],
  ): DeployPlan {
    const plan = withBuild(swarmPlan({ web: { mode: "caddy" } }), builder, {
      language,
      version: "1.0",
    });
    const build = { ...(plan.app.build as AppBuild), probe };
    return DeployPlanSchema.parse({ ...plan, app: { ...plan.app, build } });
  }
  const healthcheckOf = (plan: DeployPlan) =>
    render(plan).doc.services.app?.healthcheck as { test: string[] } | undefined;

  it.each([
    ["python", "generated-dockerfile", "python", "python"],
    ["ruby", "generated-dockerfile", "ruby", "env"],
    ["php", "generated-dockerfile", "php", "php"],
    ["elixir", "generated-dockerfile", "bash", "bash"],
    ["node", "generated-dockerfile", "node", "node"],
    ["node (static site)", "generated-dockerfile", "wget", "wget"],
    ["go", "buildpacks", "bash", "/cnb/lifecycle/launcher"],
    ["ruby", "railpack", "ruby", "env"],
    ["rust", "railpack", "bash", "bash"],
  ] as const)(
    "probes a %s image from %s with what it holds, as Compose does (%s)",
    (name, builder, probe, program) => {
      const language = name === "node (static site)" ? "node" : name;
      const plan = builtPlan(builder, language, probe);
      const test = healthcheckOf(plan)?.test;
      expect(test?.slice(0, 2)).toEqual(["CMD", program]);
      expect(test).toEqual((appHealthcheck(plan) as { test: string[] }).test);
      // The probe's own shell variables are escaped, never asked of the stack's environment.
      expect(swarmStackEnvKeys(render(plan).stack.content)).not.toContain("code");
    },
  );

  it.each(["java", "go", "rust", "dotnet"] as const)(
    "gives OpsCrew's %s image no check, as Compose does: it has no shell to run one",
    (language) => {
      expect(healthcheckOf(builtPlan("generated-dockerfile", language, "none"))).toBeUndefined();
    },
  );

  it("checks an app without a web process by its command, as Compose does", () => {
    const check = (healthCheck: DeployPlan["app"]["healthCheck"]) => {
      const { doc } = render(nonWebPlan(healthCheck), { web: { mode: "none" } });
      return doc.services.app?.healthcheck;
    };
    expect(check({ kind: "command", command: "node check.js" })).toEqual({
      test: ["CMD", "node", "check.js"],
      interval: "30s",
      timeout: "10s",
      retries: 3,
      start_period: "60s",
    });
    expect(
      check({ kind: "command", command: 'test "$READY" = 1', startPeriodSeconds: 300 }),
    ).toMatchObject({
      test: ["CMD", "sh", "-c", 'test "$$READY" = 1'],
      start_period: "300s",
    });
    // Not the image's own either, as in Compose: the user chose to look at the process alone.
    expect(check({ kind: "process" })).toEqual({ disable: true });
  });

  it("goes back by itself when an app without a web process fails, the old copy stopped first", () => {
    for (const check of [
      { kind: "process" },
      { kind: "command", command: "node check.js" },
    ] as const) {
      const { doc } = render(nonWebPlan(check), { web: { mode: "none" } });
      expect(doc.services.app?.deploy).toMatchObject({
        replicas: 1,
        update_config: { order: "stop-first", failure_action: "rollback", monitor: "30s" },
        rollback_config: { parallelism: 1, order: "stop-first" },
      });
    }
  });

  it("lets the workers and cron go back by themselves too, never two of what stops first", () => {
    const processes = {
      workers: [{ name: "worker", command: "bin/jobs", count: 2 }],
      cron: [{ name: "nightly", schedule: "0 3 * * *", command: "bin/nightly" }],
    };
    const web = swarmPlan();
    const files = withSqlite(withBuild(web, "railpack"), { dir: "data" });
    for (const [plan, name, order] of [
      [web, "worker", "start-first"],
      [web, "cron", "stop-first"],
      [files, "worker", "stop-first"],
      [files, "cron", "stop-first"],
    ] as const) {
      const { doc } = render(withProcesses(plan, processes));
      expect(doc.services[name]?.deploy, `${name} ${order}`).toMatchObject({
        update_config: { parallelism: 1, order, failure_action: "rollback", monitor: "30s" },
        rollback_config: { parallelism: 1, order },
      });
    }
  });

  it("asks the user's own image with wget or curl, unless the plan names a probe", () => {
    const today = {
      test: [
        "CMD-SHELL",
        expect.stringMatching(
          /^wget -qO- \S+ >\/dev\/null 2>&1 \|\| curl -fsS \S+ >\/dev\/null 2>&1$/,
        ),
      ],
      interval: "15s",
      timeout: "5s",
      retries: 3,
      start_period: "30s",
    };
    const { build: _build, ...app } = swarmPlan().app;
    expect(healthcheckOf(DeployPlanSchema.parse({ ...swarmPlan(), app }))).toEqual(today);
    expect(healthcheckOf(builtPlan("own-dockerfile", "python", "none"))).toEqual(today);
    expect(healthcheckOf(builtPlan("own-dockerfile", "python", "python"))?.test[1]).toBe("python");
  });
});

describe("swarmStackEnvKeys", () => {
  it("lists every variable the rendered stack interpolates, the services' secrets included", () => {
    const base = swarmPlan({ web: { mode: "tunnel" }, postgres: true, redis: true });
    const plan = DeployPlanSchema.parse({ ...base, app: { ...base.app, env: TEST_ENV } });
    const { stack } = render(plan);
    const keys = swarmStackEnvKeys(stack.content);

    expect(keys).toEqual(
      expect.arrayContaining([
        "DATABASE_URL",
        "OPSCREW_DB_PASSWORD",
        "OPSCREW_DB_USER",
        "OPSCREW_DB_NAME",
        "OPSCREW_TUNNEL_TOKEN",
      ]),
    );
    for (const key of keys) expect(stack.content).toContain(`\${${key}}`);
    // Every `${…}` of the stack is listed (a `$${…}` is an escape the container's shell reads).
    const unescaped = stack.content.replaceAll("$$", "");
    const referenced = [...unescaped.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g)].map(
      (match) => match[1],
    );
    expect(new Set(keys)).toEqual(new Set(referenced));
    expect(stack.content).not.toContain("env_file");
  });

  it("names a rotation's previous values bare, outside the variables every deploy must give", () => {
    const base = swarmPlan();
    const plan = DeployPlanSchema.parse({
      ...base,
      app: {
        ...base.app,
        env: [
          ...base.app.env,
          { name: "APP_KEY", secret: true, source: "generated" },
          { name: "BETTER_AUTH_SECRET", secret: true, source: "generated" },
        ],
      },
    });
    const { stack } = render(plan);
    // The deploy gives them only once a rotation keeps an old value (the SSH apply reads `: null`).
    expect(stack.content).toMatch(/^ {6}APP_PREVIOUS_KEYS: null$/m);
    expect(stack.content).toMatch(/^ {6}BETTER_AUTH_SECRETS: null$/m);
    expect(swarmStackEnvKeys(stack.content)).not.toContain("APP_PREVIOUS_KEYS");
    expect(swarmStackEnvKeys(stack.content)).toContain("APP_KEY");
  });

  it("leaves a variable marked as a build secret to the image build: the stack never names it", () => {
    const plan = swarmPlan({
      env: [
        { name: "COMPOSER_AUTH", secret: true, source: "user", buildSecret: true },
        { name: "LOG_LEVEL", secret: false, source: "user" },
      ],
    });
    const { stack } = render(plan);
    expect(stack.content).not.toContain("COMPOSER_AUTH");
    expect(swarmStackEnvKeys(stack.content)).not.toContain("COMPOSER_AUTH");
    expect(swarmStackEnvKeys(stack.content)).toContain("LOG_LEVEL");
  });

  it("skips `$$` escapes and reads defaults and bare references", () => {
    expect(swarmStackEnvKeys("a: $$HOME ${A} ${B:-x} $C $${D}")).toEqual(["A", "B", "C"]);
  });
});

describe("app.single on Docker Swarm (#623)", () => {
  function singleSwarmPlan(drainSeconds = 30) {
    const base = swarmPlan();
    return DeployPlanSchema.parse({
      ...base,
      app: { ...base.app, single: true },
      deploy: { ...base.deploy, strategy: "recreate", drainSeconds },
    });
  }

  it("stops a single worker before its next one starts, and no other (#670)", () => {
    const base = swarmPlan();
    const worker = (name: string) => ({ name, command: `bin/${name}`, source: "user" as const });
    const plan = DeployPlanSchema.parse({
      ...base,
      processes: { workers: [{ ...worker("scheduler"), single: true }, worker("mail")], cron: [] },
    });
    const { doc } = render(plan);
    const order = (name: string) =>
      (doc.services[name]?.deploy as { update_config?: { order?: string } } | undefined)
        ?.update_config?.order;
    expect(order("scheduler")).toBe("stop-first");
    expect(order("mail")).toBe("start-first");
  });

  it("gives an app with a Dockerfile of its own deploy.drainSeconds to stop (#670)", () => {
    const base = swarmPlan();
    const { build: _build, ...app } = base.app;
    const plan = DeployPlanSchema.parse({
      ...base,
      app,
      deploy: { ...base.deploy, drainSeconds: 90 },
    });
    expect(render(plan).doc.services.app?.stop_grace_period).toBe("95s");
  });

  it("pins app to the data node, always renders stop_grace_period, and rolls back with stop-first", () => {
    const { doc } = render(singleSwarmPlan(30));
    const app = doc.services.app;
    expect(app?.stop_grace_period).toBe("35s");
    expect(app?.deploy).toMatchObject({
      replicas: 1,
      update_config: {
        parallelism: 1,
        delay: "10s",
        failure_action: "rollback",
        monitor: "30s",
        order: "stop-first",
      },
      rollback_config: { parallelism: 1, order: "stop-first" },
      placement: { constraints: [`node.id == ${NODE}`] },
    });
  });

  it("refuses a stop time above 55 seconds, both in requireSwarmStackSupport and renderSwarmStack", () => {
    // 50 + 5 = 55s -> allowed.
    expect(() => requireSwarmStackSupport(singleSwarmPlan(50), {})).not.toThrow();
    // 51 + 5 = 56s -> refused.
    expect(() => requireSwarmStackSupport(singleSwarmPlan(51), {})).toThrow(
      expect.objectContaining({
        code: "PHASE_PRECONDITION",
        message: expect.stringContaining("56-second stop time"),
        hint: expect.stringContaining("to 50 or less"),
      }),
    );
    expect(() => render(singleSwarmPlan(60))).toThrow(/65-second stop time/);
  });
});

describe("companion tmpfs and HTTP Basic Auth on Swarm (T11308, FR-11312, FR-11315)", () => {
  it("renders companion tmpfs as long-syntax volumes with no top-level tmpfs key", () => {
    const base = swarmPlan();
    const plan = DeployPlanSchema.parse({
      ...base,
      companions: [
        {
          name: "worker-cache",
          image: {
            repository: "example/cache",
            tag: "1",
            digest: `sha256:${"c".repeat(64)}`,
          },
          memoryMb: 256,
          readOnlyRoot: true,
          shmSizeMb: 64,
          tmpfs: ["/tmp", "/var/cache"],
        },
      ],
    });
    const { doc } = render(plan);
    const svc = doc.services["worker-cache"];
    expect(svc).toBeDefined();
    expect(svc).not.toHaveProperty("tmpfs");
    expect(svc?.volumes).toEqual([
      { type: "tmpfs", target: "/dev/shm", tmpfs: { size: 64 * 1024 * 1024 } },
      { type: "tmpfs", target: "/tmp" },
      { type: "tmpfs", target: "/var/cache" },
    ]);
    // tmpfs alone does not pin the companion to dataNodeId
    expect(
      (svc?.deploy as { placement?: { constraints?: string[] } } | undefined)?.placement,
    ).toBeUndefined();
  });

  it("wires security.basicAuth via OPSCREW_BASIC_AUTH env + /run/opscrew-auth tmpfs, exempting healthPath and version path, with no secret in configs", () => {
    for (const mode of ["caddy", "tunnel"] as const) {
      const base = swarmPlan({ web: { mode } });
      const plan = DeployPlanSchema.parse({
        ...base,
        security: { basicAuth: { username: "reviewer", realm: "Preview Area" } },
      });
      const { doc, configs, stack } = render(plan);
      const caddy = doc.services.caddy;
      expect(caddy).toBeDefined();
      expect(caddy).not.toHaveProperty("tmpfs");
      expect(caddy?.environment).toEqual({ OPSCREW_BASIC_AUTH: "${OPSCREW_BASIC_AUTH}" });
      expect(swarmStackEnvKeys(stack.content)).toContain("OPSCREW_BASIC_AUTH");
      expect(caddy?.volumes).toContainEqual({ type: "tmpfs", target: "/run/opscrew-auth" });
      const entrypoint = (caddy?.entrypoint as string[] | undefined)?.[2] ?? "";
      expect(entrypoint).toContain("OPSCREW_BASIC_AUTH");
      expect(entrypoint).toContain("/run/opscrew-auth/basic-auth.caddy");
      expect(entrypoint).toContain("/health");
      expect(entrypoint).toContain("/.well-known/opscrew-version");
      expect(entrypoint).toContain("Preview Area");
      expect(entrypoint).toContain("unset _ba_user _ba_hash OPSCREW_BASIC_AUTH");

      const caddyCfg = configs.find((c) => c.path === "configs/caddyfile")?.content ?? "";
      expect(caddyCfg).toContain("import /run/opscrew-auth/basic-auth.caddy");
      expect(caddyCfg).not.toContain("OPSCREW_BASIC_AUTH");
      expect(caddyCfg).not.toMatch(/\$2[aby]\$/);
    }
  });
});

describe("non-Caddy web servers on Swarm (T11314, FR-11319)", () => {
  it("renders target.edge: nginx with Swarm resolver, dynamic upstream, tmpfs Basic Auth, certbot, and version path", () => {
    const base = onSwarmPlan(swarmPlan({ web: { mode: "caddy" } }), { edge: "nginx" });
    const plan = DeployPlanSchema.parse({
      ...base,
      app: { ...base.app, maxBodyMb: 25 },
      security: { basicAuth: { username: "ops", realm: "Admin" } },
    });
    const { doc, configs, stack } = render(plan);
    expect(doc.services.caddy).toBeUndefined();
    expect(doc.services.nginx).toBeDefined();
    expect(doc.services.certbot).toBeDefined();
    expect(doc.services.nginx?.networks).toEqual(["edge"]);
    expect(doc.services.nginx?.volumes).toContainEqual({
      type: "tmpfs",
      target: "/run/opscrew-auth",
    });
    expect(doc.services.nginx?.environment).toEqual({
      OPSCREW_BASIC_AUTH: "${OPSCREW_BASIC_AUTH}",
    });
    expect(swarmStackEnvKeys(stack.content)).toContain("OPSCREW_BASIC_AUTH");
    expect(doc.services.certbot?.deploy).toMatchObject({
      replicas: 1,
      update_config: { order: "stop-first" },
      placement: { constraints: [`node.id == ${NODE}`] },
    });
    const conf = configs.find((c) => c.path === "configs/nginx_conf")?.content ?? "";
    expect(conf).toContain("resolver 127.0.0.11 valid=10s ipv6=off;");
    expect(conf).toContain("set $upstream http://app:3000;");
    expect(conf).toContain("client_max_body_size 25m;");
    expect(conf).toContain("location = /.well-known/opscrew-version");
  });

  it("renders target.edge: openlitespeed with ADR 0031 PID-1 wrapper, init: true, page cache off, and tmpfs Origin TLS", () => {
    const plan = onSwarmPlan(swarmPlan({ web: { mode: "caddy" } }), { edge: "openlitespeed" });
    const rendered = renderSwarmStack(
      plan,
      { ...testContext(), originTls: { hostnames: ["shop.example.com"] } },
      FILE,
    );
    const doc = parse(rendered.stack.content) as SwarmDoc;
    expect(doc.services.caddy).toBeUndefined();
    expect(doc.services.certbot).toBeUndefined();
    expect(doc.services.openlitespeed).toBeDefined();
    expect(doc.services.openlitespeed?.init).toBe(true);
    expect(doc.services.openlitespeed?.environment).toEqual({
      OPSCREW_ORIGIN_TLS: "${OPSCREW_ORIGIN_TLS}",
    });
    expect(doc.services.openlitespeed?.volumes).toContainEqual({
      type: "tmpfs",
      target: "/run/opscrew-tls",
    });
    expect(swarmStackEnvKeys(rendered.stack.content)).toContain("OPSCREW_ORIGIN_TLS");
    const httpd = rendered.configs.find((c) => c.path === "configs/ols_httpd")?.content ?? "";
    expect(httpd).toContain("enableCache             0");
    expect(httpd).toContain("enablePrivateCache      0");
    const vhconf = rendered.configs.find((c) => c.path === "configs/ols_vhconf")?.content ?? "";
    expect(vhconf).toContain("context /.well-known/opscrew-version");
    expect(vhconf).toContain("CACertFile              /run/opscrew-tls/pull.pem");
  });

  it("still refuses Cloudflare Origin TLS when target.edge is caddy", () => {
    const plan = onSwarmPlan(swarmPlan({ web: { mode: "caddy" } }));
    expect(() =>
      requireSwarmStackSupport(plan, { originTls: { hostnames: ["shop.example.com"] } }),
    ).toThrow(/Cloudflare origin TLS between Cloudflare and the stack's Caddy/);
  });

  it("renders app.publicPorts and companions[].publicPorts as Compose v3.8 long syntax with NO host_ip (FR-11321)", () => {
    const base = onSwarmPlan(swarmPlan({ web: { mode: "caddy" } }));
    const plan: DeployPlan = {
      ...base,
      app: {
        ...base.app,
        publicPorts: [
          { port: 25565, protocol: "tcp", containerPort: 25565, purpose: "Game TCP" },
          { port: 25565, protocol: "udp", containerPort: 25566, publishMode: "host" },
        ],
      },
      companions: [
        {
          name: "relay",
          enabled: true,
          image: {
            repository: "ghcr.io/acme/relay",
            tag: "v1",
            digest: `sha256:${"c".repeat(64)}`,
          },
          memoryMb: 256,
          readOnlyRoot: true,
          publicPorts: [{ port: 9000, protocol: "udp", publishMode: "host" }],
        },
        {
          name: "proxy",
          enabled: true,
          image: {
            repository: "ghcr.io/acme/proxy",
            tag: "v1",
            digest: `sha256:${"d".repeat(64)}`,
          },
          memoryMb: 256,
          readOnlyRoot: true,
          publicPorts: [{ port: 9001, protocol: "tcp", publishMode: "ingress" }],
        },
      ],
    };
    const rendered = renderSwarmStack(plan, testContext(), FILE);
    const doc = parse(rendered.stack.content) as SwarmDoc;

    // App with mode: host (default & explicit): long syntax, no host_ip, replicas 1, pinned, stop-first.
    expect(doc.services.app?.ports).toEqual([
      { target: 25565, published: 25565, protocol: "tcp", mode: "host" },
      { target: 25566, published: 25565, protocol: "udp", mode: "host" },
    ]);
    expect(rendered.stack.content).not.toContain("host_ip");
    expect(doc.services.app?.deploy).toMatchObject({
      replicas: 1,
      update_config: { order: "stop-first" },
      placement: { constraints: [`node.id == ${NODE}`] },
    });

    // Companion with mode: host: long syntax, replicas 1, pinned, stop-first.
    expect(doc.services.relay?.ports).toEqual([
      { target: 9000, published: 9000, protocol: "udp", mode: "host" },
    ]);
    expect(doc.services.relay?.deploy).toMatchObject({
      replicas: 1,
      update_config: { order: "stop-first" },
      placement: { constraints: [`node.id == ${NODE}`] },
    });

    // Companion with only mode: ingress (and no volumes): long syntax, start-first, unpinned.
    expect(doc.services.proxy?.ports).toEqual([
      { target: 9001, published: 9001, protocol: "tcp", mode: "ingress" },
    ]);
    expect(doc.services.proxy?.deploy).toMatchObject({
      update_config: { order: "start-first" },
    });
    expect((doc.services.proxy?.deploy as Record<string, unknown>)?.placement).toBeUndefined();
  });

  it("keeps multi-replica start-first unpinned app when all app.publicPorts use publishMode: ingress (FR-11321)", () => {
    const base = onSwarmPlan(swarmPlan({ web: { mode: "caddy" } }));
    const plan: DeployPlan = {
      ...base,
      app: {
        ...base.app,
        replicas: 3,
        publicPorts: [{ port: 9000, protocol: "tcp", publishMode: "ingress" }],
      },
    };
    const rendered = renderSwarmStack(plan, testContext(), FILE);
    const doc = parse(rendered.stack.content) as SwarmDoc;
    expect(doc.services.app?.ports).toEqual([
      { target: 9000, published: 9000, protocol: "tcp", mode: "ingress" },
    ]);
    expect(doc.services.app?.deploy).toMatchObject({
      replicas: 3,
      update_config: { order: "start-first" },
    });
    expect((doc.services.app?.deploy as Record<string, unknown>)?.placement).toBeUndefined();
  });

  it("renders containerized game servers on Own Swarm and Portainer Swarm with replicas: 1, dataNodeId pin, stop-first, mode: host ports, and internal-only RCON (FR-11323)", () => {
    const base = nonWebPlan({ kind: "process" });
    const ownTarget = {
      provider: "own" as const,
      mode: "vps-compose" as const,
      arch: "amd64" as const,
      access: "public" as const,
      swarm: true as const,
    };
    const portainerTarget = {
      provider: "portainer" as const,
      mode: "portainer-stack" as const,
      environmentId: 2,
      arch: "amd64" as const,
      redeploy: "updater" as const,
      web: { mode: "proxy" as const, port: 8080 },
      swarm: true as const,
    };

    for (const target of [ownTarget, portainerTarget]) {
      const plan = DeployPlanSchema.parse({
        ...base,
        target,
        app: {
          ...base.app,
          publicPorts: [
            { port: 25565, protocol: "tcp", publishMode: "host", purpose: "Game TCP" },
            { port: 25565, protocol: "udp", purpose: "Game UDP" },
          ],
        },
        gameServer: { runtime: "docker" },
      });

      expect(() => requireSwarmStackSupport(plan, {})).not.toThrow();
      const rendered = renderSwarmStack(plan, testContext(), FILE);
      const doc = parse(rendered.stack.content) as SwarmDoc;

      // Forced mode: host on all game public ports, NO host_ip.
      expect(doc.services.app?.ports).toEqual([
        { target: 25565, published: 25565, protocol: "tcp", mode: "host" },
        { target: 25565, published: 25565, protocol: "udp", mode: "host" },
      ]);
      expect(rendered.stack.content).not.toContain("host_ip");
      // replicas: 1, dataNodeId pin, stop-first.
      expect(doc.services.app?.deploy).toMatchObject({
        replicas: 1,
        update_config: { order: "stop-first" },
        placement: { constraints: [`node.id == ${NODE}`] },
      });
      // Attached to internal overlay for internal-only RCON; no RCON port published.
      expect(doc.services.app?.networks).toContain("internal");
      expect(doc.networks.internal).toMatchObject({ driver: "overlay", internal: true });
    }
  });

  it("renders ${OPSCREW_APP_REPLICAS} and worker replica vars on Own Swarm autoscaled stacks, and minCopies on Portainer Swarm (T11322)", () => {
    const base = portainerTestPlan();
    const autoscale = {
      app: base.app.name,
      environment: "prod",
      billing: "kept" as const,
      monthlyBudgetCap: { amount: 50, currency: "EUR" as const },
      web: {
        minCopies: 2,
        maxCopies: 6,
        triggers: [{ metric: "cpu_percent" as const, scaleOutAbove: 75, scaleInBelow: 30 }],
        allowScaleInRemoval: true,
      },
      workers: [
        {
          worker: "jobs",
          minCopies: 1,
          maxCopies: 4,
          backlog: {
            command: "node queue.js",
            unit: "jobs" as const,
            scaleOutAbove: 10,
            scaleInBelow: 2,
          },
          allowScaleInRemoval: true,
        },
      ],
    };
    const withWorker = {
      ...base,
      storage: undefined,
      deploy: { ...base.deploy, strategy: "rolling" as const },
      processes: {
        workers: [
          {
            name: "jobs",
            command: "node worker.js",
            count: 1,
            enabled: true,
            source: "user" as const,
            stopGraceSeconds: 30,
          },
        ],
        cron: [],
      },
      scaling: { swarmAutoscale: autoscale },
    };

    const ownPlan = DeployPlanSchema.parse({
      ...withWorker,
      target: {
        provider: "own",
        mode: "vps-compose",
        arch: "amd64",
        access: "public",
        swarm: true,
      },
    });
    const ownRendered = renderSwarmStack(ownPlan, testContext(), FILE);
    const ownDoc = parse(ownRendered.stack.content) as SwarmDoc;
    expect(ownDoc.services.app?.deploy).toMatchObject({ replicas: "${OPSCREW_APP_REPLICAS}" });
    expect(ownDoc.services.jobs?.deploy).toMatchObject({
      replicas: "${OPSCREW_WORKER_JOBS_REPLICAS}",
    });
    // L1: internal overlay is attachable when worker backlog probes exist
    expect(ownDoc.networks.internal).toMatchObject({ internal: true, attachable: true });

    const portainerPlan = DeployPlanSchema.parse({
      ...withWorker,
      target: {
        provider: "portainer",
        mode: "portainer-stack",
        environmentId: 2,
        arch: "amd64",
        redeploy: "updater",
        web: { mode: "caddy" },
        swarm: true,
      },
    });
    const portainerRendered = renderSwarmStack(portainerPlan, testContext(), FILE);
    const portainerDoc = parse(portainerRendered.stack.content) as SwarmDoc;
    expect(portainerDoc.services.app?.deploy).toMatchObject({ replicas: 2 });
    expect(portainerDoc.services.jobs?.deploy).toMatchObject({ replicas: 1 });
    expect(portainerDoc.networks.internal).toMatchObject({ internal: true, attachable: true });
  });
});
