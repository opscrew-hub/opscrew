// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Swarm YAML assertions, not JS templates.
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testContext } from "../__fixtures__/plans";
import { addonImage } from "../addons/compose";
import { withServices } from "../catalog/__fixtures__/plans";
import { IMAGES } from "../pins";
import { portainerTestPlan } from "../portainer-target/__fixtures__/plans";
import {
  SWARM_ADDON_MANAGED_MARKER,
  SWARM_ADDON_SPEC_HASH_LABEL,
  SWARM_ADDON_STACK_LABEL,
} from "./addon-owner";
import { swarmPrivateServices } from "./addon-parts";
import {
  enabledSwarmAddons,
  PORTAINER_SWARM_PROXY_PATTERN,
  portainerSwarmBindMountWarning,
  portainerSwarmPortainerAddonRefusal,
  renderSwarmAddonStack,
  SWARM_ADDON_KINDS,
  SWARM_GITEA_HTTP_PORT,
  type SwarmAddonKind,
  swarmAddonLabel,
  swarmAddonProxyPattern,
  swarmAddonSecretName,
  swarmAddonStackName,
} from "./addons";
import { renderSwarmStack } from "./stack";

const NODE = "x7g2m9k4p1q8r5t3v6w0y2z4a";

function ownSwarmPlan(overrides: Record<string, unknown> = {}): DeployPlan {
  const base = portainerTestPlan({ web: { mode: "caddy" }, proxied: false });
  return DeployPlanSchema.parse({
    ...base,
    deploy: { ...base.deploy, snapshots: false },
    target: {
      provider: "own",
      mode: "vps-compose",
      arch: "amd64",
      access: "public",
      swarm: true,
    },
    ...overrides,
  });
}

function portainerSwarmPlan(overrides: Record<string, unknown> = {}): DeployPlan {
  const base = portainerTestPlan({ web: { mode: "proxy", port: 8080 } });
  return DeployPlanSchema.parse({
    ...base,
    deploy: { ...base.deploy, snapshots: false },
    target: { ...base.target, swarm: true },
    ...overrides,
  });
}

type SwarmDoc = {
  version: string;
  services: Record<string, Record<string, unknown>>;
  networks: Record<string, Record<string, unknown>>;
  volumes?: Record<string, unknown>;
  configs?: Record<string, { name: string; file?: string }>;
  secrets?: Record<string, { external: boolean; name: string }>;
};

function parseAddon(plan: DeployPlan, kind: SwarmAddonKind, configs: "file" | "inline" = "file") {
  const rendered = renderSwarmAddonStack(plan, kind, { dataNodeId: NODE, configs });
  expect(rendered.compose.startsWith(SWARM_ADDON_MANAGED_MARKER)).toBe(true);
  expect(rendered.stackName).toBe(`opscrew-${kind}`);
  return { rendered, doc: parse(rendered.compose) as SwarmDoc };
}

const GITEA_ON = {
  enabled: true,
  version: "28.4.0",
  hostname: "git.example.com",
  adminEmail: "admin@example.com",
  appIntegration: { enabled: false },
};
const HEADSCALE_ON = {
  enabled: true,
  version: "0.29.8",
  hostname: "mesh.example.com",
};
const MONITORING_ON = {
  enabled: true,
  where: { kind: "app" as const },
  versions: { prometheus: "3.15.1", loki: "3.7.11", grafana: "13.3.4", alloy: "1.21.3" },
  retention: { metricsDays: 15, logsDays: 7, metricsMaxGb: 5 },
};

describe("Swarm add-on dedicated stacks (Feature 113, T11313, FR-11318)", () => {
  it("runs each add-on at the version the plan recorded, as on a server", () => {
    const recorded = ownSwarmPlan({
      portainer: { enabled: true, version: "2.45.2", access: "local" },
      gitea: { ...GITEA_ON, version: "28.3.0" },
      headscale: HEADSCALE_ON,
      observability: {
        beszel: { enabled: true, version: "0.21.1", mode: "hub", access: "local" },
        monitoring: {
          ...MONITORING_ON,
          versions: { prometheus: "3.15.0", loki: "3.7.9", grafana: "13.3.0", alloy: "1.21.2" },
        },
      },
    });
    const images = (kind: SwarmAddonKind) => {
      const { services } = parseAddon(recorded, kind).doc;
      return Object.fromEntries(Object.entries(services).map(([name, { image }]) => [name, image]));
    };
    const at = (ref: string, tag: string) => addonImage(ref, tag).image;
    expect(images("portainer").portainer).toBe(at(IMAGES.portainer.ref, "2.45.2"));
    expect(images("gitea").gitea).toBe("gitea/gitea:28.3.0-rootless");
    // One in full, since `addonImage` is what the others are built with.
    expect(images("headscale").headscale).toBe(
      "ghcr.io/juanfont/headscale:v0.29.8@sha256:f549a444481d7ab0ad8b506a7ee43cadb00001a20fbaec34b56f8ccb136735e0",
    );
    expect(images("beszel")).toMatchObject({
      beszel: at(IMAGES.beszel.ref, "0.21.1"),
      "beszel-agent": at(IMAGES.beszelAgent.ref, "0.21.1"),
    });
    expect(images("monitoring")).toMatchObject({
      prometheus: "prom/prometheus:v3.15.0",
      loki: at(IMAGES.loki.ref, "3.7.9"),
      grafana: at(IMAGES.grafana.ref, "13.3.0"),
      alloy: at(IMAGES.alloy.ref, "v1.21.2"),
    });
  });

  it("renders every add-on as a dedicated stack opscrew-<addon> with zero raw Docker socket mounts on add-on services", () => {
    const plan = ownSwarmPlan({
      portainer: { enabled: true, version: "2.45.6", access: "local" },
      gitea: GITEA_ON,
      headscale: HEADSCALE_ON,
      observability: {
        beszel: { enabled: true, version: "0.21.2", mode: "hub", access: "local" },
        grafanaCloud: {
          enabled: true,
          version: "1.21.3",
          metrics: { url: "https://prom.example.com/api/prom/push", user: "123" },
          logs: { url: "https://logs.example.com/loki/api/v1/push", user: "456" },
        },
        monitoring: MONITORING_ON,
      },
    });
    expect(enabledSwarmAddons(plan)).toEqual([...SWARM_ADDON_KINDS]);

    for (const kind of SWARM_ADDON_KINDS) {
      expect(swarmAddonStackName(kind)).toBe(`opscrew-${kind}`);
      const { doc } = parseAddon(plan, kind, "file");
      expect(doc.version).toBe("3.8");

      for (const [svcName, svc] of Object.entries(doc.services)) {
        // No service uses network_mode (unsupported by docker stack deploy), top-level tmpfs, or
        // 0.0.0.0-published Swarm ports (B2: every UI binds strictly to 127.0.0.1 on host network).
        expect(svc.network_mode, `${kind}/${svcName}`).toBeUndefined();
        expect(svc.tmpfs, `${kind}/${svcName}`).toBeUndefined();
        expect(svc.ports, `${kind}/${svcName} must never publish 0.0.0.0 ports`).toBeUndefined();

        const volumes = Array.isArray(svc.volumes) ? svc.volumes : [];
        const mountsRawSocket = volumes.some(
          (v) => typeof v === "string" && v.includes("/var/run/docker.sock"),
        );
        if (svcName === "docker-proxy") {
          // ONLY the allowlist proxy mounts /var/run/docker.sock, and publishes zero ports.
          expect(mountsRawSocket, `${kind}/docker-proxy`).toBe(true);
          expect(svc.ports, `${kind}/docker-proxy`).toBeUndefined();
          expect(svc.read_only, `${kind}/docker-proxy`).toBe(true);
        } else {
          // NO add-on service (agent, hub, UI) ever mounts /var/run/docker.sock, not even :ro!
          expect(mountsRawSocket, `${kind}/${svcName} must not mount raw docker.sock`).toBe(false);
        }
      }
    }
  });

  it("renders Alloy and Beszel monitoring agents as global Linux services with /proc & /sys :ro and no replicas or network_mode: host", () => {
    const plan = ownSwarmPlan({
      observability: {
        beszel: { enabled: true, version: "0.21.2", mode: "hub", access: "local" },
        grafanaCloud: {
          enabled: true,
          version: "1.21.3",
          metrics: { url: "https://prom.example.com/api/prom/push", user: "123" },
          logs: { url: "https://logs.example.com/loki/api/v1/push", user: "456" },
        },
        monitoring: MONITORING_ON,
      },
    });

    const agents: [SwarmAddonKind, string][] = [
      ["monitoring", "alloy"],
      ["grafana-cloud", "alloy"],
      ["beszel", "beszel-agent"],
    ];
    for (const [kind, svcName] of agents) {
      for (const mode of ["file", "inline"] as const) {
        const { doc } = parseAddon(plan, kind, mode);
        const svc = doc.services[svcName];
        expect(svc, `${kind}/${svcName} (${mode})`).toBeDefined();
        const deploy = svc?.deploy as {
          mode: string;
          replicas?: number;
          placement: { constraints: string[] };
        };
        expect(deploy.mode).toBe("global");
        expect(deploy.replicas).toBeUndefined();
        expect(deploy.placement.constraints).toEqual(["node.platform.os == linux"]);
        expect(svc?.network_mode).toBeUndefined();
        const vols = svc?.volumes as unknown[];
        expect(vols).toContain("/proc:/host/proc:ro");
        expect(vols).toContain("/sys:/host/sys:ro");
        expect(vols).toContain("docker_ro:/run/opscrew-docker-ro");
        expect((svc?.environment as Record<string, string> | undefined)?.DOCKER_HOST).toBe(
          "unix:///run/opscrew-docker-ro/docker.sock",
        );

        // Proxy is also global Linux with no published ports.
        const proxy = doc.services["docker-proxy"];
        const proxyDeploy = proxy?.deploy as {
          mode: string;
          replicas?: number;
          placement: { constraints: string[] };
        };
        expect(proxyDeploy.mode).toBe("global");
        expect(proxyDeploy.replicas).toBeUndefined();
        expect(proxyDeploy.placement.constraints).toEqual(["node.platform.os == linux"]);
        expect(proxy?.ports).toBeUndefined();
      }
    }
  });

  it.each(["file", "inline"] as const)(
    "gives every Caddy of the add-ons the capability its binary needs to start (%s configs)",
    (configs) => {
      const plan = ownSwarmPlan({
        portainer: { enabled: true, version: "2.45.2", access: "local" },
        observability: {
          beszel: { enabled: true, version: "0.21.1", mode: "hub", access: "local" },
          monitoring: MONITORING_ON,
        },
      });
      for (const kind of ["monitoring", "beszel", "portainer"] as const) {
        const caddies = Object.entries(parseAddon(plan, kind, configs).doc.services).filter(
          ([, service]) => service.image === IMAGES.caddy.ref,
        );
        expect(caddies.length).toBeGreaterThan(0);
        for (const [name, service] of caddies) {
          expect(service.cap_drop, `${kind} ${name}`).toEqual(["ALL"]);
          expect(service.cap_add, `${kind} ${name}`).toEqual(["NET_BIND_SERVICE"]);
        }
      }
    },
  );

  it("enforces per-agent read-only allowlist Docker proxy patterns (Beszel vs Alloy)", () => {
    const beszelRe = new RegExp(swarmAddonProxyPattern("beszel"));
    const alloyRe = new RegExp(swarmAddonProxyPattern("alloy"));

    // Beszel: ONLY _ping, version, info, containers/json, containers/{id}/stats
    for (const allowed of [
      "/_ping",
      "/v1.47/version",
      "/info",
      "/containers/json",
      "/containers/app1/stats",
    ]) {
      expect(beszelRe.test(allowed), `beszel allows ${allowed}`).toBe(true);
    }
    for (const denied of [
      "/containers/app1/logs",
      "/containers/app1/json",
      "/networks",
      "/containers/create",
      "/containers/app1/exec",
      "/secrets",
      "/volumes",
      "/images/create",
    ]) {
      expect(beszelRe.test(denied), `beszel denies ${denied}`).toBe(false);
    }

    // Alloy: _ping, version, info, containers/json, networks, containers/{id}/{stats,logs,json}
    for (const allowed of [
      "/_ping",
      "/v1.47/info",
      "/containers/json",
      "/networks",
      "/containers/app1/stats",
      "/containers/app1/logs",
      "/containers/app1/json",
    ]) {
      expect(alloyRe.test(allowed), `alloy allows ${allowed}`).toBe(true);
    }
    for (const denied of [
      "/containers/create",
      "/containers/app1/exec",
      "/containers/app1/start",
      "/secrets",
      "/volumes",
      "/images/create",
      "/services/create",
    ]) {
      expect(alloyRe.test(denied), `alloy denies ${denied}`).toBe(false);
    }

    // Verify rendered Caddyfiles carry method GET HEAD and respond 403 fallback.
    const plan = ownSwarmPlan({
      observability: { beszel: { enabled: true, version: "0.21.2", mode: "hub", access: "local" } },
    });
    const beszelFile = renderSwarmAddonStack(plan, "beszel", {
      dataNodeId: NODE,
      configs: "file",
    }).configFiles.find((c) => c.path === "configs/proxy-caddyfile")?.content;
    expect(beszelFile).toContain("method GET HEAD");
    expect(beszelFile).toContain("respond 403");
    expect(beszelFile).toContain(swarmAddonProxyPattern("beszel"));
  });

  it("renders stateful hubs/UIs with replicas: 1, order: stop-first, pinned to dataNodeId", () => {
    const plan = ownSwarmPlan({
      portainer: { enabled: true, version: "2.45.6", access: "local" },
      gitea: GITEA_ON,
      headscale: HEADSCALE_ON,
      observability: {
        beszel: { enabled: true, version: "0.21.2", mode: "hub", access: "local" },
        monitoring: MONITORING_ON,
      },
    });
    const hubs: [SwarmAddonKind, string][] = [
      ["monitoring", "prometheus"],
      ["monitoring", "loki"],
      ["monitoring", "grafana"],
      ["beszel", "beszel"],
      ["gitea", "gitea"],
      ["headscale", "headscale"],
      ["portainer", "portainer"],
    ];
    for (const [kind, svcName] of hubs) {
      const { doc } = parseAddon(plan, kind, "file");
      const deploy = doc.services[svcName]?.deploy as {
        mode: string;
        replicas: number;
        update_config: { order: string };
        placement: { constraints: string[] };
      };
      expect(deploy.mode, `${kind}/${svcName}`).toBe("replicated");
      expect(deploy.replicas, `${kind}/${svcName}`).toBe(1);
      expect(deploy.update_config.order, `${kind}/${svcName}`).toBe("stop-first");
      expect(deploy.placement.constraints, `${kind}/${svcName}`).toEqual([`node.id == ${NODE}`]);
    }
  });

  it("stamps dev.opscrew.addon.<addon>=true labels onto services.app in renderSwarmStack", () => {
    const plan = ownSwarmPlan({
      observability: {
        beszel: { enabled: true, version: "0.21.2", mode: "hub", access: "local" },
      },
      gitea: GITEA_ON,
    });
    const rendered = renderSwarmStack(plan, testContext(), { configs: "file", dataNodeId: NODE });
    const doc = parse(rendered.stack.content) as SwarmDoc;
    const labels = (doc.services.app?.deploy as { labels?: Record<string, string> })?.labels;
    expect(labels).toEqual({
      [swarmAddonLabel("beszel")]: "true",
      [swarmAddonLabel("gitea")]: "true",
    });
  });

  it("refuses portainer add-on on Portainer Swarm and emits AllowBindMountsForRegularUsers warning for host bind mounts", () => {
    // The plan's schema refuses this one already; the stack refuses it by itself too.
    const ptWithPortainer = {
      ...portainerSwarmPlan(),
      portainer: { enabled: true, version: "2.45.6", access: "local" },
    } as DeployPlan;
    expect(portainerSwarmPortainerAddonRefusal(ptWithPortainer)?.problem).toContain(
      "Portainer add-on (portainer) on a Portainer target",
    );
    expect(() =>
      renderSwarmAddonStack(ptWithPortainer, "portainer", { dataNodeId: NODE, configs: "inline" }),
    ).toThrow(/Portainer add-on/);

    const ptWithBeszel = portainerSwarmPlan({
      observability: {
        beszel: { enabled: true, version: "0.21.2", mode: "hub", access: "local" },
      },
    });
    const warning = portainerSwarmBindMountWarning(ptWithBeszel);
    expect(warning).toContain("AllowBindMountsForRegularUsers");
    expect(warning).toContain("Admin token");

    // Gitea/Headscale alone do not mount host /proc, /sys, or docker.sock -> no bind-mount warning.
    const ptGiteaOnly = portainerSwarmPlan({
      gitea: GITEA_ON,
    });
    expect(portainerSwarmBindMountWarning(ptGiteaOnly)).toBeUndefined();
    // Own Swarm never gets the Portainer bind-mount warning.
    expect(
      portainerSwarmBindMountWarning(
        ownSwarmPlan({
          observability: {
            beszel: { enabled: true, version: "0.21.2", mode: "hub", access: "local" },
          },
        }),
      ),
    ).toBeUndefined();
  });

  it("uses top-level content-hashed Swarm configs instead of relative host bind mounts on Own Swarm (B4)", () => {
    const plan = ownSwarmPlan({
      headscale: HEADSCALE_ON,
      portainer: { enabled: true, version: "2.45.6", access: "local" },
      observability: {
        beszel: { enabled: true, version: "0.21.2", mode: "hub", access: "local" },
        grafanaCloud: {
          enabled: true,
          version: "1.21.3",
          metrics: { url: "https://prom.example.com/api/prom/push", user: "123" },
          logs: { url: "https://logs.example.com/loki/api/v1/push", user: "456" },
        },
        monitoring: MONITORING_ON,
      },
    });
    for (const kind of [
      "monitoring",
      "beszel",
      "grafana-cloud",
      "headscale",
      "portainer",
    ] as const) {
      const { doc } = parseAddon(plan, kind, "file");
      expect(doc.configs, `${kind} top-level configs`).toBeDefined();
      for (const [cfgKey, cfgVal] of Object.entries(doc.configs ?? {})) {
        expect(cfgVal.name, `${kind}/${cfgKey}`).toMatch(/^opscrew-[a-z0-9_-]+-[0-9a-f]{12}$/);
        expect(cfgVal.file, `${kind}/${cfgKey}`).toMatch(/^\.\/configs\//);
      }
      for (const [svcName, svc] of Object.entries(doc.services)) {
        const vols = Array.isArray(svc.volumes) ? svc.volumes : [];
        const hasRelativeBind = vols.some((v) => typeof v === "string" && v.startsWith("./"));
        expect(hasRelativeBind, `${kind}/${svcName} must not use relative bind mount`).toBe(false);
      }
    }
  });

  it("binds every add-on UI to distinct 127.0.0.1 loopback ports with zero 0.0.0.0 ports, keeps Gitea DISABLE_REGISTRATION, and gives Portainer its own Swarm proxy allowlist (B2, B5, L1, L6)", () => {
    const plan = ownSwarmPlan({
      portainer: { enabled: true, version: "2.45.6", access: "local" },
      gitea: GITEA_ON,
      headscale: HEADSCALE_ON,
      observability: {
        beszel: {
          enabled: true,
          version: "0.21.2",
          mode: "agent",
          hubUrl: "https://beszel.example.com",
          hubKey: `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5${"A".repeat(48)}`,
        },
        grafanaCloud: {
          enabled: true,
          version: "1.21.3",
          metrics: { url: "https://prom.example.com/api/prom/push", user: "123" },
          logs: { url: "https://logs.example.com/loki/api/v1/push", user: "456" },
        },
        monitoring: MONITORING_ON,
      },
    });

    // Outbound agents get non-internal egress overlay while docker-proxy stays internal-only.
    for (const [kind, agentSvc] of [
      ["grafana-cloud", "alloy"],
      ["beszel", "beszel-agent"],
    ] as const) {
      const { doc } = parseAddon(plan, kind, "file");
      expect(doc.networks.egress).toEqual({ driver: "overlay" });
      expect(doc.services[agentSvc]?.networks).toEqual(["internal", "egress"]);
      expect(doc.services["docker-proxy"]?.networks).toEqual(["internal"]);
    }

    // Monitoring (Grafana) + Gitea both enabled: ZERO 0.0.0.0 ports and distinct loopback ports (3000 vs 3001, B2 + L1).
    const mon = parseAddon(plan, "monitoring", "file");
    expect(mon.doc.services.grafana?.ports).toBeUndefined();
    expect(mon.doc.networks.host).toEqual({ external: true, name: "host" });
    expect(mon.doc.services["grafana-loopback"]?.networks).toEqual(["host"]);
    const grafanaLoopbackCfg = mon.rendered.configFiles.find(
      (c) => c.path === "configs/ui-loopback-caddyfile",
    );
    expect(grafanaLoopbackCfg?.content).toContain("http://:3000 {");
    expect(grafanaLoopbackCfg?.content).toContain("\tbind 127.0.0.1");
    expect(grafanaLoopbackCfg?.content).not.toContain("http://127.0.0.1:");

    // Beszel hub: ZERO 0.0.0.0 ports, internal overlay for global agents, loopback bridge on 127.0.0.1:8090.
    const beszelHubPlan = ownSwarmPlan({
      observability: {
        beszel: { enabled: true, version: "0.21.2", mode: "hub", access: "local" },
      },
    });
    const bHub = parseAddon(beszelHubPlan, "beszel", "file");
    expect(bHub.doc.services.beszel?.ports).toBeUndefined();
    expect(bHub.doc.services["beszel-loopback"]?.networks).toEqual(["host"]);
    const beszelLoopbackCfg = bHub.rendered.configFiles.find(
      (c) => c.path === "configs/ui-loopback-caddyfile",
    )?.content;
    expect(beszelLoopbackCfg).toContain("http://:8090 {");
    expect(beszelLoopbackCfg).toContain("\tbind 127.0.0.1");
    expect(beszelLoopbackCfg).not.toContain("http://127.0.0.1:");

    // Gitea: loopback-only 127.0.0.1:3001 on host network + GITEA__service__DISABLE_REGISTRATION (B2, L1).
    const git = parseAddon(plan, "gitea", "file").doc;
    expect(git.services.gitea?.ports).toBeUndefined();
    expect(git.networks.host).toEqual({ external: true, name: "host" });
    expect(git.services.gitea?.networks).toEqual(["host"]);
    const gitEnv = git.services.gitea?.environment as Record<string, string>;
    expect(gitEnv.GITEA__server__HTTP_ADDR).toBe("127.0.0.1");
    expect(gitEnv.GITEA__server__HTTP_PORT).toBe(String(SWARM_GITEA_HTTP_PORT));
    expect(SWARM_GITEA_HTTP_PORT).toBe(3001);
    expect(gitEnv.GITEA__service__DISABLE_REGISTRATION).toBe("true");
    expect(gitEnv.GITEA__openid__ENABLE_OPENID_SIGNUP).toBe("false");

    // Gitea respects disableRegistration: false when explicitly enabled.
    const gitOpen = parseAddon(
      ownSwarmPlan({ gitea: { ...GITEA_ON, disableRegistration: false } }),
      "gitea",
      "file",
    ).doc;
    expect(
      (gitOpen.services.gitea?.environment as Record<string, string> | undefined)
        ?.GITEA__service__DISABLE_REGISTRATION,
    ).toBe("false");

    // Headscale: loopback-only listen_addr 127.0.0.1:8080 on host network + server_url https://... (B2, L6).
    const hs = parseAddon(plan, "headscale", "file");
    expect(hs.doc.services.headscale?.ports).toBeUndefined();
    expect(hs.doc.networks.host).toEqual({ external: true, name: "host" });
    expect(hs.doc.services.headscale?.networks).toEqual(["host"]);
    expect(hs.doc.services.headscale?.configs).toEqual([
      { source: "headscale_config", target: "/etc/headscale/config.yaml" },
      { source: "headscale_policy", target: "/etc/headscale/policy.hujson" },
    ]);
    const hsCfg = hs.rendered.configFiles.find((c) => c.path === "configs/headscale-config.yaml");
    expect(hsCfg?.content).toContain("server_url: https://mesh.example.com");
    expect(hsCfg?.content).toContain("listen_addr: 127.0.0.1:8080");
    expect(hsCfg?.content).not.toContain("listen_addr: 0.0.0.0:8080");

    // Portainer: loopback-only --bind-https=127.0.0.1:9443 on host network + dedicated Swarm proxy allowlist (B2, L6).
    const pt = parseAddon(plan, "portainer", "file");
    expect(pt.doc.services.portainer?.ports).toBeUndefined();
    expect(pt.doc.networks.host).toEqual({ external: true, name: "host" });
    expect(pt.doc.services.portainer?.networks).toEqual(["host"]);
    expect(pt.doc.services.portainer?.command).toEqual([
      "--http-disabled",
      "--bind-https=127.0.0.1:9443",
      "--tunnel-addr=127.0.0.1",
      "-H",
      "unix:///run/opscrew-docker-ro/docker.sock",
    ]);
    expect(pt.doc.services["docker-proxy"]).toBeDefined();
    const ptProxyCfg = pt.rendered.configFiles.find(
      (c) => c.path === "configs/proxy-caddyfile",
    )?.content;
    expect(ptProxyCfg).toContain(PORTAINER_SWARM_PROXY_PATTERN);
    expect(ptProxyCfg).toContain("method GET HEAD POST PUT DELETE");
    expect(ptProxyCfg).toContain("respond 403");
    const ptRe = new RegExp(PORTAINER_SWARM_PROXY_PATTERN);
    for (const allowed of [
      "/_ping",
      "/v1.47/version",
      "/info",
      "/containers/json",
      "/images/json",
      "/volumes",
      "/networks",
      "/services",
      "/v1.47/services/create",
      "/nodes",
      "/tasks",
      "/swarm",
    ]) {
      expect(ptRe.test(allowed), `portainer proxy allows ${allowed}`).toBe(true);
    }
    for (const denied of ["/build", "/plugins", "/auth", "/commit", "/session", "/system/df"]) {
      expect(ptRe.test(denied), `portainer proxy denies ${denied}`).toBe(false);
    }
  });

  it("stamps managed marker and spec hash labels onto every add-on service and changes specSha256 on config change (L2, L3)", () => {
    const planA = ownSwarmPlan({ gitea: GITEA_ON });
    const planB = ownSwarmPlan({ gitea: { ...GITEA_ON, memoryMb: { gitea: 768, postgres: 256 } } });
    const a = parseAddon(planA, "gitea", "file");
    const b = parseAddon(planB, "gitea", "file");
    const labelsA = (a.doc.services.gitea?.deploy as { labels?: Record<string, string> })?.labels;
    expect(labelsA?.[SWARM_ADDON_STACK_LABEL]).toBe("gitea");
    expect(labelsA?.[SWARM_ADDON_SPEC_HASH_LABEL]).toBe(a.rendered.specSha256);
    expect(a.rendered.specSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(b.rendered.specSha256).not.toBe(a.rendered.specSha256);
  });

  it("gives every secret of Beszel and Gitea as a Swarm secret, named by the plan's values and never in the stack", () => {
    const key = `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5${"A".repeat(48)}`;
    const beszel = (settings: Record<string, unknown>) => ({
      observability: { beszel: { enabled: true, version: "0.21.1", ...settings } },
    });
    for (const plan of [ownSwarmPlan, portainerSwarmPlan]) {
      for (const configs of ["file", "inline"] as const) {
        const hub = parseAddon(plan(beszel({ mode: "hub" })), "beszel", configs);
        expect(hub.rendered.secrets.map(({ key }) => key)).toEqual([
          "BESZEL_HUB_KEY",
          "BESZEL_PASSWORD",
          "BESZEL_TOKEN",
        ]);
        expect(hub.doc.secrets).toEqual({
          beszel_hub_key: { external: true, name: "${BESZEL_HUB_KEY_SECRET}" },
          beszel_password: { external: true, name: "${BESZEL_PASSWORD_SECRET}" },
          beszel_token: { external: true, name: "${BESZEL_TOKEN_SECRET}" },
        });
        expect(hub.rendered.envKeys).toEqual([
          "BESZEL_HUB_KEY_SECRET",
          "BESZEL_KEY",
          "BESZEL_PASSWORD_SECRET",
          "BESZEL_TOKEN_SECRET",
          "BESZEL_USER_EMAIL",
        ]);
        const agent = parseAddon(
          plan(beszel({ mode: "agent", hubUrl: "https://hub.example.com", hubKey: key })),
          "beszel",
          configs,
        );
        expect(agent.rendered.envKeys).toEqual(["BESZEL_KEY", "BESZEL_TOKEN_SECRET"]);
        const gitea = parseAddon(plan({ gitea: GITEA_ON }), "gitea", configs);
        expect(gitea.rendered.secrets).toEqual([
          { key: "GITEA_ADMIN_PASSWORD", variable: "GITEA_ADMIN_PASSWORD_SECRET" },
        ]);
        // Readable only by the user each container runs as.
        for (const { doc } of [hub, agent, gitea]) {
          const mounts = Object.values(doc.services).flatMap(
            (service) => (service.secrets ?? []) as { uid: string; gid: string; mode: number }[],
          );
          expect(mounts.length).toBeGreaterThan(0);
          for (const { uid, gid, mode } of mounts) {
            expect(gid).toBe(uid);
            expect(mode).toBe(0o400);
          }
        }
      }
    }
  });

  it("names a secret by its value's hash, so another value is another secret", () => {
    const name = swarmAddonSecretName("beszel", "BESZEL_TOKEN", "one");
    expect(name).toMatch(/^opscrew-beszel-token-[0-9a-f]{12}$/);
    expect(swarmAddonSecretName("beszel", "BESZEL_TOKEN", "two")).not.toBe(name);
    expect(swarmAddonSecretName("gitea", "GITEA_ADMIN_PASSWORD", "one")).toMatch(
      /^opscrew-gitea-admin-password-[0-9a-f]{12}$/,
    );
  });

  it("gives each node's Beszel agent its own identity, its name and the hub's key before it starts", () => {
    const plan = ownSwarmPlan({
      observability: { beszel: { enabled: true, version: "0.21.1", mode: "hub" } },
    });
    for (const configs of ["file", "inline"] as const) {
      const { doc } = parseAddon(plan, "beszel", configs);
      const agent = doc.services["beszel-agent"];
      expect(agent?.environment).toMatchObject({
        HUB_URL: "http://beszel:8090",
        SYSTEM_NAME: "{{.Node.Hostname}}",
        KEY_FILE: "/var/lib/beszel-agent/key",
        TOKEN_FILE: "/run/secrets/beszel_token",
      });
      const proxy = doc.services["docker-proxy"];
      expect(proxy?.environment).toEqual({
        NODE_ID: "{{.Node.ID}}",
        BESZEL_KEY: "${BESZEL_KEY}",
      });
      const command = String((proxy?.entrypoint as string[] | undefined)?.[2]);
      expect(command.indexOf("/fingerprint")).toBeLessThan(command.indexOf("/key.new"));
      expect(command.indexOf("/key.new")).toBeLessThan(command.indexOf("exec caddy run"));
      for (const service of [agent, proxy]) {
        expect(service?.volumes).toContain("beszel_agent:/var/lib/beszel-agent");
      }
    }
  });

  it("limits the VPN to the plan's private services, on their ports, and allows nothing without one", () => {
    const policyOf = (plan: DeployPlan) =>
      JSON.parse(
        parseAddon(plan, "headscale", "file").rendered.configFiles.find(
          ({ path }) => path === "configs/headscale-policy.hujson",
        )?.content ?? "null",
      ) as { acls: unknown[] };
    const none = ownSwarmPlan({ headscale: HEADSCALE_ON, services: [] });
    expect(policyOf(none).acls).toEqual([]);

    const { services: _none, ...fields } = none;
    const plan = withServices(
      [
        { kind: "postgres", name: "postgres" },
        { kind: "redis", name: "redis", enabled: false },
      ],
      fields,
    );
    expect(swarmPrivateServices(plan)).toEqual([{ name: "postgres", port: 5432 }]);
    const tag = `tag:opscrew-${plan.app.name}`;
    expect(policyOf(plan)).toEqual({
      groups: { "group:opscrew-admins": ["admin@"] },
      tagOwners: { [tag]: ["group:opscrew-admins"] },
      acls: [{ action: "accept", src: ["group:opscrew-admins"], dst: [`${tag}:5432`] }],
    });
  });

  it("gives a Portainer Swarm's Headscale its settings through another container, by their content", () => {
    const stack = (more: Record<string, unknown>) =>
      parseAddon(portainerSwarmPlan({ headscale: HEADSCALE_ON, ...more }), "headscale", "inline");
    const { doc } = stack({});
    const command = doc.services.headscale?.command as string[];
    const folder = /^(\/etc\/opscrew-headscale\/([0-9a-f]{12}))\/config\.yaml$/.exec(
      command[2] ?? "",
    );
    expect(command.slice(0, 2)).toEqual(["serve", "-c"]);
    expect(folder).not.toBeNull();
    const script = String(
      (doc.services["headscale-files"]?.entrypoint as string[] | undefined)?.[2],
    );
    expect(script).toContain(`mv /files/${folder?.[2]}.new /files/${folder?.[2]}`);
    const [config] = [...script.matchAll(/'([A-Za-z0-9+/=]{40,})'/g)].map((found) =>
      Buffer.from(found[1] ?? "", "base64").toString("utf8"),
    );
    expect(config).toContain(`path: ${folder?.[1]}/policy.hujson`);
    // Another setting is another folder, so Headscale never starts on the ones before.
    const other = stack({ headscale: { ...HEADSCALE_ON, hostname: "vpn.example.com" } }).doc;
    expect((other.services.headscale?.command as string[] | undefined)?.[2]).not.toBe(command[2]);
  });

  it("keeps the plan's versions, retention and log sampling, and labels and masks the logs", () => {
    const plan = ownSwarmPlan({
      observability: {
        monitoring: {
          ...MONITORING_ON,
          versions: { ...MONITORING_ON.versions, prometheus: "3.99.0" },
          retention: { metricsDays: 30, logsDays: 3, metricsMaxGb: 9 },
        },
        grafanaCloud: {
          enabled: true,
          version: "1.21.3",
          logSampling: 25,
          metrics: { url: "https://prom.example.com/api/prom/push", user: "123" },
          logs: { url: "https://logs.example.com/loki/api/v1/push", user: "456" },
        },
      },
    });
    const monitoring = parseAddon(plan, "monitoring", "file");
    const { prometheus, loki, grafana } = monitoring.doc.services;
    expect(prometheus?.image).toBe("prom/prometheus:v3.99.0");
    expect(grafana?.image).toBe(IMAGES.grafana.ref);
    expect(prometheus?.command).toContain("--storage.tsdb.retention.time=30d");
    expect(prometheus?.command).toContain("--storage.tsdb.retention.size=9GB");
    expect(loki?.command).toContain("-store.retention=72h");
    expect(grafana?.configs).toEqual([
      {
        source: "grafana_datasources",
        target: "/etc/grafana/provisioning/datasources/opscrew.yaml",
      },
    ]);
    const alloy = (kind: SwarmAddonKind) =>
      parseAddon(plan, kind, "file").rendered.configFiles.find(({ path }) =>
        path.endsWith("config.alloy"),
      )?.content;
    for (const kind of ["monitoring", "grafana-cloud"] as const) {
      expect(alloy(kind)).toContain('target_label  = "service"');
      expect(alloy(kind)).toContain('server = env("NODE_NAME")');
      expect(alloy(kind)).toContain('loki.secretfilter "default"');
      expect(alloy(kind)).toContain("stage.replace");
    }
    expect(alloy("monitoring")).not.toContain("stage.sampling");
    expect(alloy("grafana-cloud")).toContain("rate = 0.25");
  });
});
