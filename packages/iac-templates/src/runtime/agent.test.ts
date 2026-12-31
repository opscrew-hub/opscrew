// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Compose interpolation in expected contents, not JavaScript templates.
import { OpsCrewError } from "@opscrew/core";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { mailServerPlan, testContext, testPlan } from "../__fixtures__/plans";
import { renderAgentCaddyfile } from "../addons/proxy";
import { withServices } from "../catalog/__fixtures__/plans";
import { localhostPlan } from "../edge/__fixtures__/localhost";
import { IMAGES } from "../pins";
import { portainerTestPlan } from "../portainer-target/__fixtures__/plans";
import { previewPlan } from "../previews/__fixtures__/plans";
import { cloudflarePlan, pagesPlan } from "../serverless/__fixtures__/plans";
import { workflowWithScripts } from "../workflow/__fixtures__/deploy-scripts";
import { inEnvironment, splitPlan, withProcesses } from "../workflow/__fixtures__/plans";
import { scalingPlan } from "../workflow/__fixtures__/scaling";
import { agentFiles, agentUnavailable, offeredServices } from "./agent";
import { renderCompose, renderRuntimeFiles } from "./index";

/** The agent's script as the bundle would hold it; T4000's stub is empty. */
const SCRIPT = vi.hoisted(() => ({ value: "" }));
vi.mock("@opscrew/server-agent", () => ({
  get AGENT_SCRIPT() {
    return SCRIPT.value;
  },
  AGENT_VERSION: "1.0.0",
}));

const BUNDLE = "// OpsCrew's agent (test bundle)\nconsole.log('agent');\n";

beforeEach(() => {
  SCRIPT.value = BUNDLE;
});

const VERSION = "0.2.13";

interface Service {
  image?: string;
  command?: string[];
  user?: string;
  env_file?: string[];
  environment?: Record<string, string>;
  volumes?: string[];
  networks?: string[];
  network_mode?: string;
  ports?: unknown;
  read_only?: boolean;
  cap_drop?: string[];
  cap_add?: string[];
  mem_limit?: string;
  memswap_limit?: string;
  security_opt?: string[];
}

interface Compose {
  services: Record<string, Service>;
  networks: Record<string, unknown>;
  volumes?: Record<string, unknown>;
}

function compose(plan: DeployPlan, serverAgent?: "on" | "removed"): Compose {
  return parse(renderCompose(plan, { serverAgent, opscrewVersion: VERSION }).content);
}

/**
 * The shared test plan (`shop`, Postgres `db`) with a release command, the worker `worker`, the
 * disabled worker `mailer` and the cron job `nightly`.
 */
function busyPlan(): DeployPlan {
  const base = testPlan();
  return withProcesses(
    DeployPlanSchema.parse({ ...base, app: { ...base.app, releaseCommand: "npm run migrate" } }),
    {
      workers: [
        { name: "worker", command: "npm run worker" },
        { name: "mailer", command: "npm run mail", enabled: false },
      ],
      cron: [{ name: "nightly", schedule: "@daily", command: "npm run nightly" }],
    },
  );
}

/** `plan` with a server the user owns as its target. */
function ownPlan(plan: DeployPlan): DeployPlan {
  return DeployPlanSchema.parse({
    ...plan,
    target: { provider: "own", mode: "vps-compose", arch: "amd64", access: "public" },
  });
}

/** `plan` targeting the user's own Docker Swarm manager over SSH. */
function ownSwarmPlan(plan: DeployPlan = testPlan()): DeployPlan {
  return DeployPlanSchema.parse({
    ...plan,
    target: { provider: "own", mode: "vps-compose", arch: "amd64", access: "public", swarm: true },
  });
}

describe("without the agent", () => {
  it.each([
    ["no context", undefined],
    ["removed", "removed" as const],
  ])("renders every runtime file as before (%s)", (_label, serverAgent) => {
    for (const plan of [testPlan(), busyPlan(), splitPlan(), ownPlan(busyPlan())]) {
      expect(renderCompose(plan, { serverAgent, opscrewVersion: VERSION })).toEqual(
        renderCompose(plan),
      );
      expect(renderRuntimeFiles(plan, { serverAgent })).toEqual(renderRuntimeFiles(plan));
    }
  });
});

describe("with the agent on", () => {
  it("adds the agent, its proxy, the agent network and the proxy's volume", () => {
    const file = renderCompose(busyPlan(), { serverAgent: "on", opscrewVersion: VERSION });
    const doc: Compose = parse(file.content);
    const before: Compose = parse(renderCompose(busyPlan()).content);
    expect(Object.keys(doc.services)).toEqual([
      ...Object.keys(before.services),
      "opscrew-agent",
      "opscrew-agent-proxy",
    ]);
    for (const name of Object.keys(before.services)) {
      expect(doc.services[name]).toEqual(before.services[name]);
    }
    expect(doc.networks).toEqual({ ...before.networks, agent: {} });
    expect(doc.volumes).toEqual({ ...before.volumes, docker_ro: {} });
    expect(file.content).toMatchSnapshot();
  });

  it("runs the agent on the pinned Node image as the deploy user, with its environment", () => {
    const agent = compose(busyPlan(), "on").services["opscrew-agent"];
    expect(agent?.image).toBe(IMAGES.nodeAlpine.ref);
    expect(agent?.command).toEqual(["node", "--max-old-space-size=32", "/agent/agent.mjs"]);
    expect(agent?.user).toMatch(
      /^\$\{OPSCREW_DEPLOY_UID:\?[^}]+\}:\$\{OPSCREW_DEPLOY_GID:\?[^}]+\}$/,
    );
    expect(agent?.env_file).toEqual(["agent.env"]);
    expect(agent?.environment).toEqual({
      OPSCREW_APP: "shop",
      OPSCREW_ENVIRONMENT: "prod",
      OPSCREW_PROJECT: "shop",
      OPSCREW_SERVICES: "app,worker,cron,db",
      OPSCREW_VERSION: VERSION,
      DOCKER_HOST: "unix:///run/opscrew-docker-ro/docker.sock",
    });
  });

  it("names a staging environment's agent by the environment", () => {
    const staging = inEnvironment(busyPlan(), { name: "staging" });
    const agent = compose(staging, "on").services["opscrew-agent"];
    expect(agent?.environment?.OPSCREW_ENVIRONMENT).toBe("staging");
    expect(agent?.environment?.OPSCREW_PROJECT).toBe("shop-staging");
  });

  it("keeps the agent apart: no Docker socket, its own network, read-only, no capabilities, 64 MB", () => {
    const doc = compose(busyPlan(), "on");
    const agent = doc.services["opscrew-agent"] as Service;
    const proxy = doc.services["opscrew-agent-proxy"] as Service;
    expect(agent.volumes?.some((volume) => volume.includes("docker.sock"))).toBe(false);
    expect(agent.networks).toEqual(["agent"]);
    expect(agent.network_mode).toBeUndefined();
    expect(agent.ports).toBeUndefined();
    expect(agent.read_only).toBe(true);
    expect(agent.cap_drop).toEqual(["ALL"]);
    expect(agent.cap_add).toBeUndefined();
    expect(agent.security_opt).toEqual(["no-new-privileges:true"]);
    expect([agent.mem_limit, agent.memswap_limit]).toEqual(["64m", "64m"]);
    // Only the proxy mounts Docker's socket, with no network at all.
    const sockets = Object.entries(doc.services)
      .filter(([, service]) => service.volumes?.some((volume) => volume.includes("docker.sock")))
      .map(([name]) => name);
    expect(sockets).toEqual(["opscrew-agent-proxy"]);
    expect(proxy.network_mode).toBe("none");
    expect(proxy.networks).toBeUndefined();
    expect(proxy.read_only).toBe(true);
    expect([proxy.mem_limit, proxy.memswap_limit]).toEqual(["32m", "32m"]);
    expect(proxy.volumes).toEqual([
      "./agent/Caddyfile:/etc/caddy/Caddyfile:ro",
      "/var/run/docker.sock:/var/run/docker.sock",
      "docker_ro:/run/opscrew-docker-ro",
    ]);
    // Both share only the proxy's socket volume.
    expect(agent.volumes).toContain("docker_ro:/run/opscrew-docker-ro");
    // No other service is on the agent's network.
    for (const [name, service] of Object.entries(doc.services)) {
      if (name !== "opscrew-agent") expect(service.networks ?? []).not.toContain("agent");
    }
  });

  it("works the same on a server the user owns", () => {
    const own = compose(ownPlan(busyPlan()), "on");
    const created = compose(busyPlan(), "on");
    expect(own.services["opscrew-agent"]).toEqual(created.services["opscrew-agent"]);
    expect(own.services["opscrew-agent-proxy"]).toEqual(created.services["opscrew-agent-proxy"]);
  });
});

it("names the service of a game in Docker, and none for another app", () => {
  const env = (plan: DeployPlan) => compose(plan, "on").services["opscrew-agent"]?.environment;
  const game: DeployPlan = { ...testPlan(), gameServer: { runtime: "docker" } };
  expect(env(game)).toEqual({ ...env(testPlan()), OPSCREW_GAME_SERVICE: "app" });
});

describe("with autoscaling (feature 100)", () => {
  const agentOf = (plan: DeployPlan) => compose(plan, "on").services["opscrew-agent"] as Service;

  it("mounts only the workers' lists, read-only, and never lets Docker create the folder", () => {
    const agent = agentOf(scalingPlan());
    const plain = agentOf(scalingPlan({ scaled: false }));
    expect(agent.environment).toEqual({
      ...plain.environment,
      OPSCREW_SCALED_SERVICES: "mailer",
    });
    expect((agent.volumes ?? []).filter((volume) => !plain.volumes?.includes(volume))).toEqual([
      {
        type: "bind",
        source: "./.controllers/active-workers",
        target: "/run/opscrew/active-workers",
        read_only: true,
        bind: { create_host_path: false },
      },
    ]);
    expect(JSON.stringify(plain)).not.toMatch(/controllers|SCALED/);
  });

  it("names app, and mounts nothing, when only the web copies scale", () => {
    const plan = scalingPlan({ scaled: false });
    const web = {
      ...plan,
      scaling: { ...plan.scaling, autoscale: {} },
    } as unknown as DeployPlan;
    const agent = agentOf(web);
    expect(agent.environment?.OPSCREW_SCALED_SERVICES).toBe("app");
    expect(agent.volumes).toEqual(agentOf(plan).volumes);
  });
});

describe("offeredServices", () => {
  it("offers the app, enabled workers, cron with an enabled job, and the services on the app's server", () => {
    const plan = withProcesses(splitPlan(), {
      workers: [
        { name: "worker", command: "npm run worker" },
        { name: "mailer", command: "npm run mail", enabled: false },
      ],
      cron: [{ name: "nightly", schedule: "@daily", command: "npm run nightly" }],
    });
    // db, docs (on `data`) and orders (on `box-2`) run on extra servers.
    expect(offeredServices(plan)).toEqual(["app", "worker", "cron", "cache"]);
  });

  it("leaves out cron when every job is disabled, the release, the edge and the agent's own", () => {
    const plan = withProcesses(busyPlan(), {
      cron: [{ name: "nightly", schedule: "@daily", command: "npm run nightly", enabled: false }],
    });
    expect(offeredServices(plan)).toEqual(["app", "db"]);
    const disabled = withServices([{ kind: "valkey", name: "cache", enabled: false }]);
    expect(offeredServices(disabled)).toEqual(["app"]);
  });

  it("is the list in the proxy's allow-list", () => {
    const files = agentFiles(busyPlan(), BUNDLE);
    const caddyfile = files.find((file) => file.path.endsWith("/agent/Caddyfile"));
    expect(caddyfile?.content).toBe(
      renderAgentCaddyfile({ project: "shop", services: ["app", "worker", "cron", "db"] }),
    );
  });
});

describe("the agent's env file mounts", () => {
  /** The env files the deploy workflow writes on a server, by name. */
  function deployEnvFiles(plan: DeployPlan): Set<string> {
    const workflow = workflowWithScripts(plan, testContext()).content;
    return new Set(
      [...workflow.matchAll(/cat > (?:\S*\/)?([a-z0-9_.-]+\.env)\b/g)].map((m) => m[1] ?? ""),
    );
  }

  it.each([
    ["the shared test plan", testPlan()],
    ["a plan over three servers", splitPlan()],
    [
      "a plan with Postgres and Valkey on the app's server",
      withServices([
        { kind: "postgres", name: "db" },
        { kind: "valkey", name: "cache" },
      ]),
    ],
  ])(
    "mounts app.env and each service's env file on the app's server, read-only (%s)",
    (_label, plan) => {
      const agent = compose(plan, "on").services["opscrew-agent"] as Service;
      const mounts = (agent.volumes ?? []).filter(
        (volume) => volume.startsWith("./") && volume.includes(".env:"),
      );
      const files = mounts.map((mount) => {
        const [source, target, mode] = mount.split(":");
        expect(mode).toBe("ro");
        expect(target).toBe(`/run/opscrew/env/${source?.slice(2)}`);
        return source?.slice(2) ?? "";
      });
      expect(files[0]).toBe("app.env");
      const written = deployEnvFiles(plan);
      for (const file of files) expect(written, file).toContain(file);
      // Each service on the app's server, and only those.
      const onAppServer = plan.services.filter((s) => s.enabled && s.server === undefined);
      expect(files.slice(1)).toEqual(onAppServer.map((s) => `${s.name}.env`));
    },
  );

  it("mounts the script, the deploy's progress and the proxy's socket", () => {
    const agent = compose(testPlan(), "on").services["opscrew-agent"] as Service;
    expect(agent.volumes).toContain("./agent/agent.mjs:/agent/agent.mjs:ro");
    expect(agent.volumes).toContain("./.deploy-progress:/run/opscrew/deploy-progress:ro");
    expect(agent.volumes).toContain("docker_ro:/run/opscrew-docker-ro");
  });
});

describe("the agent's files", () => {
  it("adds agent/agent.mjs and agent/Caddyfile to the runtime files", () => {
    const plan = busyPlan();
    const files = renderRuntimeFiles(plan, { serverAgent: "on" });
    const before = renderRuntimeFiles(plan);
    expect(files.slice(0, before.length)).toEqual(before);
    const added = files.slice(before.length);
    expect(added.map((file) => [file.path, file.kind])).toEqual([
      ["opscrew/runtime/agent/agent.mjs", "runtime"],
      ["opscrew/runtime/agent/Caddyfile", "runtime"],
    ]);
    expect(added[0]?.content).toBe(BUNDLE);
    expect(added).toEqual(agentFiles(plan, BUNDLE));
  });

  it("refuses an empty script with INTERNAL, so the bundle's stub never ships", () => {
    SCRIPT.value = "";
    let error: unknown;
    try {
      renderRuntimeFiles(busyPlan(), { serverAgent: "on" });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(OpsCrewError);
    expect((error as OpsCrewError).code).toBe("INTERNAL");
    expect(() => agentFiles(busyPlan(), "")).toThrow(OpsCrewError);
  });
});

describe("refusals", () => {
  /** The OpsCrewError `run` throws. */
  function refusal(run: () => unknown): OpsCrewError {
    try {
      run();
    } catch (error) {
      if (error instanceof OpsCrewError) return error;
      throw error;
    }
    throw new Error("expected a refusal");
  }

  it.each([
    ["a service", withServices([{ kind: "valkey", name: "opscrew-agent" }])],
    ["a service", withServices([{ kind: "valkey", name: "opscrew-agent-proxy" }])],
    ["a worker", withProcesses(testPlan(), { workers: [{ name: "opscrew-agent", command: "x" }] })],
    [
      "a cron job",
      withProcesses(testPlan(), {
        cron: [{ name: "opscrew-agent-proxy", schedule: "@daily", command: "x" }],
      }),
    ],
  ])("refuses %s named as one of the agent's services", (_label, plan) => {
    for (const serverAgent of ["on", "removed"] as const) {
      const error = refusal(() => renderCompose(plan, { serverAgent, opscrewVersion: VERSION }));
      expect(error.code).toBe("INVALID_INPUT");
      expect(error.message).toMatch(/OpsCrew's agent/);
      expect(error.message).toMatch(/opscrew\/plan\.yaml/);
      expect(() => renderRuntimeFiles(plan, { serverAgent })).toThrow(error.message);
    }
    // Without the agent the name is the plan's to use.
    expect(() => renderCompose(plan)).not.toThrow();
  });

  it.each([
    ["a Portainer", portainerTestPlan()],
    ["Cloudflare's hosting", cloudflarePlan()],
    ["GitHub Pages", pagesPlan()],
    ["this computer", localhostPlan()],
    ["your own Docker Swarm", ownSwarmPlan()],
    [
      "a hosting account",
      DeployPlanSchema.parse({
        ...testPlan({ postgres: false, domain: "shop.example.com" }),
        target: {
          provider: "hosting",
          panel: "cpanel",
          app: "php",
          webRoot: "public",
          php: { version: "8.3", via: "handler" },
        },
        services: [],
        externalServices: [],
        security: { httpAllowedFrom: "any" },
      }),
    ],
    ["a mail server", mailServerPlan()],
    ["a preview environment", previewPlan()],
  ])("refuses the agent on %s", (_label, plan) => {
    const where = agentUnavailable(plan);
    expect(where).toBeDefined();
    for (const serverAgent of ["on", "removed"] as const) {
      const compose = refusal(() => renderCompose(plan, { serverAgent, opscrewVersion: VERSION }));
      expect(compose.code).toBe("INVALID_INPUT");
      expect(compose.message).toBe(
        `OpsCrew's agent for the dashboard runs only on the app's server, a server OpsCrew created or one you own, so it can't run ${where}.`,
      );
      if (plan.mailServer !== undefined) {
        expect(compose.hint).not.toMatch(/secret|repository/i);
        expect(compose.hint).toContain("opscrew provision");
      } else {
        expect(compose.hint).toContain("secrets");
      }
      const files = refusal(() => renderRuntimeFiles(plan, { serverAgent }));
      expect(files.code).toBe("INVALID_INPUT");
    }
  });

  it("names where the agent can't run, and nothing on a server", () => {
    expect(agentUnavailable(portainerTestPlan())).toBe("in your existing Portainer");
    expect(agentUnavailable(localhostPlan())).toBe("on this computer");
    expect(agentUnavailable(ownSwarmPlan())).toBe("on your own Docker Swarm");
    expect(agentUnavailable(pagesPlan())).toBe("for a site without a server of its own");
    expect(agentUnavailable(mailServerPlan())).toBe("on a mail server");
    expect(agentUnavailable(previewPlan())).toBe("for previews");
    expect(agentUnavailable(testPlan())).toBeUndefined();
  });
});
