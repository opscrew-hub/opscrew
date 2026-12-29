import { readFile } from "node:fs/promises";
import { findExecutable } from "@opscrew/core";
import { serviceSpec } from "@opscrew/iac-templates";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import type { LocalDocker } from "@opscrew/secops";
import { describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { runDestroy } from "../destroy/run";
import {
  deployImage,
  everythingShown,
  forbiddenIn,
  type PortainerProject,
  portainerPlan,
  portainerProject,
  provisionPortainerProject,
} from "../drift/__fixtures__/portainer-project";
import { runDrift } from "../drift/run";
import { swarmPlan } from "../portainer/__fixtures__/swarm";
import { readPortainerConnection, recordPortainerConnection } from "../shared";
import { runSecure } from "./run";

/**
 * A public resolver that finds every name at an example address, as web mode `caddy` checks
 * before Caddy starts; anything else goes to `fetch`.
 */
function resolvingEverything(
  fetch: PortainerProject["deps"]["fetch"],
): PortainerProject["deps"]["fetch"] {
  return async (url, init) => {
    const parsed = new URL(String(url));
    if (`${parsed.origin}${parsed.pathname}` !== "https://cloudflare-dns.com/dns-query") {
      return fetch(url, init);
    }
    const name = parsed.searchParams.get("name") ?? "";
    return new Response(
      JSON.stringify({ Status: 0, Answer: [{ name, type: 1, TTL: 60, data: "203.0.113.40" }] }),
    );
  };
}

async function deployed(o: Parameters<typeof portainerProject>[0] = {}) {
  const s = await portainerProject(o);
  s.deps.fetch = resolvingEverything(s.deps.fetch);
  await provisionPortainerProject(s);
  await deployImage(s);
  return s;
}

/** The host checks of a `secure` run, by id. */
async function checksOf(s: PortainerProject) {
  const result = await secure(s);
  return Object.fromEntries(result.hostChecks.map((check) => [check.id, check]));
}

const secure = (s: PortainerProject) =>
  runSecure(s.deps, {
    scanners: [],
    offline: true,
    tcpConnect: async () => {
      throw new Error("secure probes no port of a Portainer host");
    },
    ...(s.services.portainer?.client !== undefined
      ? { portainer: { client: s.services.portainer.client } }
      : {}),
  });

describe.skipIf(!findExecutable("git"))("opscrew secure for the user's Portainer", () => {
  it("with --deep runs only testssl.sh, at Cloudflare's edge, and says why the other two do not run", async () => {
    const s = await deployed();
    const calls: (readonly string[])[] = [];
    const docker: LocalDocker = {
      async run(args) {
        calls.push(args);
        if (args[0] === "version") return { exitCode: 0, stdout: "29.8.2\n", stderr: "" };
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            version: "3.2.4 ",
            scanResult: [{ targetHost: "shop.example.com", protocols: [] }],
          }),
          stderr: "",
        };
      },
    };
    const result = await runSecure(s.deps, {
      scanners: [],
      offline: true,
      tcpConnect: async () => {
        throw new Error("secure probes no port of a Portainer host");
      },
      deep: true,
      docker,
      ...(s.services.portainer?.client !== undefined
        ? { portainer: { client: s.services.portainer.client } }
        : {}),
    });
    const [lynis, sshAudit, testssl] = result.deep ?? [];
    for (const run of [lynis, sshAudit]) {
      expect(run?.results).toEqual([
        expect.objectContaining({
          status: "skip",
          message: expect.stringContaining(
            "OpsCrew reaches your Portainer only through its API, never over SSH",
          ),
        }),
      ]);
    }
    expect(testssl?.results).toEqual([
      expect.objectContaining({ status: "pass", target: "shop.example.com (Cloudflare's edge)" }),
    ]);
    expect(calls.filter((args) => args[0] === "run").map((args) => args.at(-1))).toEqual([
      "shop.example.com:443",
    ]);
    expect(result.report).toContain("### testssl.sh 3.2.4");
  });

  it("without the token or the connection skips the Portainer checks plainly and still writes the report", async () => {
    const s = await portainerProject();
    delete s.deps.env.PORTAINER_API_KEY;
    let result = await secure(s);
    expect(result.hostChecks).toEqual([]);
    let report = await readFile(s.deps.paths.files.securityReport, "utf8");
    expect(report).toContain("## The app's stacks in your Portainer");
    expect(report).toContain("Skipped: PORTAINER_API_KEY is not set");
    expect(report).toContain("## Code scan");
    expect(report).toContain("## Infrastructure policies");
    expect(s.deps.reporter.text()).toContain(
      "Portainer checks skipped: PORTAINER_API_KEY is not set",
    );
    expect(s.fake.calls).toEqual([]);

    s.deps.env.PORTAINER_API_KEY = s.secrets.portainerToken;
    await recordPortainerConnection(s.deps.paths, undefined);
    result = await secure(s);
    expect(result.hostChecks).toEqual([]);
    report = await readFile(s.deps.paths.files.securityReport, "utf8");
    expect(report).toContain("Skipped: OpsCrew does not know how to reach your Portainer");
    expect(s.fake.calls).toEqual([]);
  });

  it("skips the checks for another environment than the plan's, saying so without a change claim", async () => {
    const s = await portainerProject();
    const connection = await readPortainerConnection(s.deps.paths);
    if (connection === undefined) throw new Error("no recorded connection");
    await recordPortainerConnection(s.deps.paths, {
      ...connection,
      environmentId: 4,
      environmentName: "edge",
    });
    const result = await secure(s);
    expect(result.hostChecks).toEqual([]);
    const reason =
      "opscrew/plan.yaml deploys to Portainer environment 3, but the interview on this computer chose environment 4 (edge). Run `opscrew design` again so the plan uses the environment you chose, then run `opscrew provision` again.";
    const report = await readFile(s.deps.paths.files.securityReport, "utf8");
    expect(report).toContain(`Skipped: ${reason}`);
    expect(s.deps.reporter.text()).toContain(`Portainer checks skipped: ${reason}`);
    expect(`${report}\n${s.deps.reporter.text()}`).not.toContain("Nothing was changed.");
    expect(s.fake.calls).toEqual([]);
  });

  it("checks the app and its stacks read-only and says the host and backups stay the user's", async () => {
    const s = await deployed();
    const mutations = s.fake.mutations().length;
    const result = await secure(s);

    expect(result.hostChecks.map((check) => [check.id, check.status])).toEqual([
      ["portainer-connection", "pass"],
      ["stack-app", "pass"],
      ["stack-app-file", "pass"],
      ["stack-updater", "pass"],
      ["stack-updater-file", "pass"],
      ["stack-app-redeploy", "pass"],
      ["registry-entry", "pass"],
      ["service-db-login", "pass"],
    ]);
    expect(result.probes).toEqual([]);
    expect(result.passed).toBe(true);
    expect(s.fake.mutations()).toHaveLength(mutations);

    const report = await readFile(s.deps.paths.files.securityReport, "utf8");
    expect(report).toContain("## The app's stacks in your Portainer");
    expect(report).toContain("OpsCrew does not change the host");
    expect(report).toContain("Backing up the Portainer host itself is your responsibility");
    expect(report).toContain("OpsCrew does not probe your Portainer host");
    expect(report).not.toContain("## Server hardening");
    expect(s.deps.reporter.text()).toContain("OpsCrew does not change the host");
    const text = `${await everythingShown(s)}\n${report}`;
    for (const secret of forbiddenIn(s)) expect(text).not.toContain(secret);
  });

  it("on a Docker Swarm, passes the stacks as rendered in every web mode: no no-new-privileges, swarm-status's socket proxy and Caddy's one capability", async () => {
    for (const web of [
      { mode: "tunnel" },
      { mode: "caddy" },
      { mode: "proxy", port: 8080 },
    ] as const) {
      const s = await deployed({ plan: swarmPlan({ web }), swarm: true });
      const byId = await checksOf(s);
      for (const id of ["stack-app-file", "stack-updater-file"]) {
        expect(byId[id], `${web.mode}: ${id}`).toMatchObject({ status: "pass" });
        expect(byId[id]?.message).toContain(
          "A Docker Swarm service has no no-new-privileges setting, so OpsCrew does not check it there.",
        );
      }
      expect(byId["stack-app-file"]?.message).toContain(
        "none is privileged, none but swarm-status reaches the Docker socket",
      );
      expect(byId["stack-app-file"]?.message).toContain(
        "swarm-status reads the app's service through a GET-only proxy of Docker's socket (ADR 0036's pattern).",
      );
    }
  });

  it("on a Docker Swarm, still fails a stack whose services differ from OpsCrew's", async () => {
    const s = await deployed({ plan: swarmPlan(), swarm: true });
    const appFile = async (change: (services: Record<string, Record<string, unknown>>) => void) => {
      const app = s.fake.stacks.find((stack) => stack.Name === "opscrew-shop");
      if (app === undefined) throw new Error("no app stack");
      const original = app.file;
      const doc = parse(original) as { services: Record<string, Record<string, unknown>> };
      change(doc.services);
      app.file = stringify(doc);
      const check = (await checksOf(s))["stack-app-file"];
      app.file = original;
      return check;
    };
    type Spec = Record<string, unknown>;
    // swarm-status with `more` of its spec changed.
    const status = (more: (spec: Spec) => Spec) => (services: Record<string, Spec>) => {
      const spec = services["swarm-status"] ?? {};
      services["swarm-status"] = { ...spec, ...more(spec) };
    };
    const volume = await appFile(
      status((spec) => ({ volumes: [...(spec.volumes as string[]), "/etc:/host-etc"] })),
    );
    expect(volume).toMatchObject({ status: "fail", severity: "critical" });
    expect(volume?.message).toContain("swarm-status mounts the Docker socket");
    const port = await appFile(status(() => ({ ports: ["8080:8080"] })));
    expect(port).toMatchObject({ status: "fail", severity: "critical" });
    expect(port?.message).toContain("swarm-status mounts the Docker socket");
    expect(port?.message).toContain("swarm-status publishes host port 8080");
    const capability = await appFile((services) => {
      services.caddy = { ...services.caddy, cap_add: ["NET_BIND_SERVICE", "NET_ADMIN"] };
    });
    expect(capability).toMatchObject({ status: "fail", severity: "medium" });
    expect(capability?.message).toContain("caddy adds capabilities (NET_BIND_SERVICE, NET_ADMIN)");
    const privileged = await appFile((services) => {
      services.extra = { image: "busybox", privileged: true };
    });
    expect(privileged).toMatchObject({ status: "fail", severity: "critical" });
    expect(privileged?.message).toContain("extra runs privileged");
    expect(privileged?.message).not.toContain("no-new-privileges");
  });

  it("checks each service's login through the app stack's variables, by name only", async () => {
    const base = portainerPlan();
    const entry = (kind: "mysql" | "valkey", fields = {}) => {
      const spec = serviceSpec(kind);
      return {
        kind,
        version: spec.defaultVersion,
        memoryMb: spec.memory.defaultMb,
        options: {},
        reason: "The app uses it.",
        licence: spec.licence.id,
        ...fields,
      };
    };
    const plan = DeployPlanSchema.parse({
      ...base,
      services: [
        ...base.services,
        entry("mysql"),
        entry("valkey", { name: "cache", options: { mode: "cache" } }),
      ],
    });
    const s = await portainerProject({ plan });
    await provisionPortainerProject(s);
    await deployImage(s);
    let result = await secure(s);
    const byId = () => Object.fromEntries(result.hostChecks.map((check) => [check.id, check]));
    expect(byId()["service-mysql-login"]).toMatchObject({
      status: "pass",
      severity: "high",
      message:
        "MySQL (mysql) requires its login: OPSCREW_SVC_MYSQL_PASSWORD and OPSCREW_SVC_MYSQL_ROOT_PASSWORD are set in the app stack's environment.",
    });
    expect(byId()["service-db-login"]?.status).toBe("pass");
    expect(byId()["service-cache-login"]).toMatchObject({
      status: "pass",
      message:
        "Valkey (cache) requires its login: OPSCREW_SVC_CACHE_PASSWORD is set in the app stack's environment.",
    });

    // A login removed, and one emptied, in Portainer.
    const app = s.fake.stacks.find((stack) => stack.Name === "opscrew-shop");
    if (app === undefined) throw new Error("no app stack");
    const password = app.Env.find((pair) => pair.name === "OPSCREW_SVC_MYSQL_PASSWORD")?.value;
    app.Env = app.Env.filter((pair) => pair.name !== "OPSCREW_SVC_MYSQL_ROOT_PASSWORD").map(
      (pair) => (pair.name === "OPSCREW_SVC_MYSQL_PASSWORD" ? { ...pair, value: "" } : pair),
    );
    result = await secure(s);
    expect(byId()["service-mysql-login"]).toMatchObject({
      status: "fail",
      message:
        "The app stack's environment has no value for OPSCREW_SVC_MYSQL_PASSWORD and OPSCREW_SVC_MYSQL_ROOT_PASSWORD, so MySQL (mysql) runs without its login.",
    });
    expect(result.passed).toBe(false);
    const report = await readFile(s.deps.paths.files.securityReport, "utf8");
    expect(`${report}\n${s.deps.reporter.text()}`).not.toContain(password);
  });

  it("checks a Kafka's login only when it has one", async () => {
    const base = portainerPlan();
    const kafka = (name: string, options: object) => {
      const spec = serviceSpec("kafka");
      return {
        name,
        kind: "kafka",
        version: spec.defaultVersion,
        memoryMb: spec.memory.defaultMb,
        options,
        reason: "The app uses it.",
        licence: spec.licence.id,
      };
    };
    const plan = DeployPlanSchema.parse({
      ...base,
      services: [...base.services, kafka("open", {}), kafka("closed", { login: true })],
    });
    const s = await portainerProject({ plan });
    await provisionPortainerProject(s);
    await deployImage(s);
    const result = await secure(s);
    const ids = result.hostChecks.map((check) => check.id);
    expect(ids).not.toContain("service-open-login");
    expect(result.hostChecks.find((check) => check.id === "service-closed-login")).toMatchObject({
      status: "pass",
      message:
        "Apache Kafka (closed) requires its login: OPSCREW_SVC_CLOSED_PASSWORD is set in the app stack's environment.",
    });
  });

  it("fails on a hand-hardened-down stack, a failed deploy, a missing updater and a lost grant", async () => {
    const s = await deployed();
    const app = s.fake.stacks.find((stack) => stack.Name === "opscrew-shop");
    if (app === undefined) throw new Error("no app stack");
    app.file = [
      "services:",
      "  app:",
      `    image: ghcr.io/acme/shop@sha256:${"ab".repeat(32)}`,
      "    privileged: true",
      "    ports: ['9999:3000']",
      "    volumes: ['/var/run/docker.sock:/var/run/docker.sock']",
      "",
    ].join("\n");
    app.Status = 4;
    app.DeploymentStatus.push({ Status: 4, Message: "port is already allocated", Time: 1 });
    const updater = s.fake.stacks.findIndex((stack) => stack.Name === "opscrew-shop-updater");
    s.fake.stacks.splice(updater, 1);
    const entry = s.fake.registries[0];
    if (entry !== undefined) entry.RegistryAccesses = {};

    const result = await secure(s);
    const byId = Object.fromEntries(result.hostChecks.map((check) => [check.id, check]));
    expect(byId["stack-app"]?.status).toBe("fail");
    expect(byId["stack-app"]?.message).toContain("port is already allocated");
    expect(byId["stack-app-file"]).toMatchObject({ status: "fail", severity: "critical" });
    expect(byId["stack-app-file"]?.message).toContain("app runs privileged");
    expect(byId["stack-app-file"]?.message).toContain("app mounts the Docker socket");
    expect(byId["stack-app-file"]?.message).toContain(
      "app publishes host port 9999, which this setup does not use",
    );
    expect(byId["stack-updater"]?.status).toBe("fail");
    expect(byId["registry-entry"]?.status).toBe("fail");
    expect(result.passed).toBe(false);
    const report = await readFile(s.deps.paths.files.securityReport, "utf8");
    expect(report).toContain("Portainer stacks: ");
  });

  it("allows declared app.publicPorts on a Portainer Swarm containerized game without flagging host ports (B3)", async () => {
    const base = portainerPlan({ web: { mode: "proxy", port: 8080 } });
    const { port: _p, healthPath: _h, ...noWebApp } = base.app;
    const gamePlan = DeployPlanSchema.parse({
      ...base,
      target: { ...base.target, swarm: true },
      app: {
        ...noWebApp,
        healthCheck: { kind: "process" },
        publicPorts: [
          { port: 25565, protocol: "tcp", publishMode: "host", purpose: "Game TCP" },
          { port: 25565, protocol: "udp", publishMode: "host", purpose: "Game UDP" },
        ],
      },
      deploy: { ...base.deploy, strategy: "recreate" },
      dns: { provider: "none", proxied: false },
      gameServer: { runtime: "docker" },
    });
    const s = await deployed({ plan: gamePlan, swarm: true });
    const byId = await checksOf(s);
    expect(byId["stack-app-file"]).toMatchObject({ status: "pass" });
  });

  it("verifies Portainer Swarm static autoscaler stack hardening (stack-scaler) (L3-R2)", async () => {
    const base = portainerPlan({ web: { mode: "proxy", port: 8080 } });
    const autoscalePlan = DeployPlanSchema.parse({
      ...base,
      target: { ...base.target, swarm: true },
      observability: { check: { enabled: true, intervalMinutes: 5 } },
      scaling: {
        swarmAutoscale: {
          app: base.app.name,
          environment: "prod",
          billing: "kept",
          monthlyBudgetCap: { amount: 50, currency: "EUR" },
          web: {
            minCopies: 2,
            maxCopies: 5,
            triggers: [{ metric: "cpu_percent", scaleOutAbove: 75, scaleInBelow: 30 }],
            allowScaleInRemoval: true,
          },
        },
      },
    });
    const s = await deployed({ plan: autoscalePlan, swarm: true });

    // Hardened scaler stack deployed by provision passes stack-scaler
    const passChecks = await checksOf(s);
    expect(passChecks["stack-scaler"]).toMatchObject({ status: "pass" });

    // Tampering with scaler stack to inject PORTAINER_API_KEY fails stack-scaler
    const scaler = s.fake.stacks.find((st) => st.Name === "opscrew-shop-scaler");
    expect(scaler).toBeDefined();
    if (scaler) {
      scaler.file = `${scaler.file ?? ""}\n      PORTAINER_API_KEY: leaked\n`;
    }
    const failChecks = await checksOf(s);
    expect(failChecks["stack-scaler"]).toMatchObject({ status: "fail" });
    expect(failChecks["stack-scaler"]?.message).toContain("PORTAINER_API_KEY");

    // Drift detects tampered scaler compose (L3-R2)
    const driftReport = await runDrift(s.deps, {
      services: s.services,
    });
    expect(
      driftReport.portainer?.differences.some((d) =>
        d.title.includes("Swarm autoscaler stack opscrew-shop-scaler differs"),
      ),
    ).toBe(true);

    // Destroy removes opscrew-shop-scaler cleanly (L3-R2)
    await runDestroy(s.deps, {
      services: { ...s.services, github: s.github },
    });
    expect(s.fake.stacks.find((st) => st.Name === "opscrew-shop-scaler")).toBeUndefined();
  });
});
