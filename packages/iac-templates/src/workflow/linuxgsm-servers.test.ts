import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "@opscrew/core";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { noWebCommandPlan, testContext } from "../__fixtures__/plans";
import { serviceSpec } from "../catalog";
import { renderDeployment } from "../render";
import { buildGameAgentBounds } from "../runtime/game-agent";
import {
  type NativeServersOptions,
  nativePlan,
  nativeServersPlan,
} from "./__fixtures__/native-servers";
import { inEnvironment, splitPlan } from "./__fixtures__/plans";
import { fakeBin, runSh, shWorks } from "./__fixtures__/sh";
import { DEPLOY_SECRETS, deploySecretNamesFor, renderWorkflowFiles } from "./index";
import { linuxGsmCheckScript } from "./linuxgsm";
import { serverDeploySecrets } from "./servers";
import { serviceEnvSecret } from "./shared";

/** `plan` with the Docker game agent on (`gameServer.agent`, Docker runtime) and `recreate`. */
function dockerGame(plan: DeployPlan): DeployPlan {
  return DeployPlanSchema.parse({
    ...plan,
    deploy: { ...plan.deploy, strategy: "recreate" },
    gameServer: { agent: { enabled: true, worldDir: "world", allowedActions: ["restart"] } },
  });
}

/** `plan` with the native game agent on. */
function nativeAgent(plan: DeployPlan): DeployPlan {
  return DeployPlanSchema.parse({
    ...plan,
    gameServer: {
      ...plan.gameServer,
      agent: { enabled: true, console: "linuxgsm", allowedActions: ["status"] },
    },
  });
}

/** `plan` on Forgejo Actions with its registry. */
function onForgejo(plan: DeployPlan): DeployPlan {
  return DeployPlanSchema.parse({
    ...plan,
    cicd: {
      ...plan.cicd,
      provider: "forgejo-actions",
      registry: "forgejo-registry",
      workflowPath: undefined,
    },
  });
}

/**
 * Every rendered workflow file of `plan`, step files included, and the secrets it reads: each
 * file's text, or with `digests` its SHA-256 alone (a Docker app's workflow, whose text the other
 * suites' snapshots hold).
 */
function rendered(plan: DeployPlan, digests = false): string {
  const files = renderWorkflowFiles(plan, testContext({ sshPort: 2222 }));
  return [
    `secrets: ${deploySecretNamesFor(plan).join(" ")}`,
    ...files.map((file) =>
      digests
        ? `${file.path} sha256:${sha256Hex(file.content)}`
        : `=== ${file.path}\n${file.content}`,
    ),
  ].join("\n");
}

/**
 * Today's layouts (plan.md D8): a native game on one host, with and without services there, a
 * Docker app with extra servers and a Docker game server. Each renders byte for byte as committed.
 */
const NATIVE_TODAY: readonly [string, () => DeployPlan][] = [
  ["a native game on its own server", () => nativePlan("own")],
  ["a native game on Hetzner", () => nativePlan("hetzner")],
  ["a native game with PostgreSQL on the game host", () => nativePlan("own", { postgres: true })],
  [
    "a native game with PostgreSQL and scheduled snapshots on the server's runner",
    () =>
      DeployPlanSchema.parse({
        ...nativePlan("own", { postgres: true }),
        environment: { runner: "server" },
        snapshots: { schedule: { every: "6h", keep: 2 } },
      }),
  ],
  ["a native game with its agent", () => nativeAgent(nativePlan("own"))],
];

const DOCKER_TODAY: readonly [string, () => DeployPlan][] = [
  ["a Docker app with extra servers", () => splitPlan()],
  [
    "a Docker app with extra servers and public SSH closed",
    () => inEnvironment(splitPlan({ publicSsh: false }), { runner: "server" }),
  ],
  [
    "a Docker app with extra servers on the server's runner",
    () => inEnvironment(splitPlan(), { runner: "server" }),
  ],
  ["a Docker app with extra servers on Forgejo", () => onForgejo(splitPlan())],
  ["a Docker game server", () => dockerGame(noWebCommandPlan())],
  ["a Docker game server with extra servers", () => dockerGame(splitPlan())],
];

describe("today's renders stay byte for byte (093 D8)", () => {
  it.each(NATIVE_TODAY)("%s", (_name, plan) => {
    expect(rendered(plan())).toMatchSnapshot();
  });

  it.each(DOCKER_TODAY)("%s", (_name, plan) => {
    expect(rendered(plan(), true)).toMatchSnapshot();
  });
});

/** A catalog service entry as design writes it, with the catalog's defaults. */
function serviceSpecEntry(kind: "nats", name: string) {
  const spec = serviceSpec(kind);
  return {
    name,
    kind,
    version: spec.defaultVersion,
    memoryMb: spec.memory.defaultMb,
    enabled: true,
    options: {},
    reason: "The game uses it.",
    licence: spec.licence.id,
  };
}

/** Where the shell tests write: the run's temporary folder, else the system's. */
const testTmp = () => process.env.OPSCREW_TEST_TMP ?? tmpdir();

/** A deploy job's step as parsed. */
interface Step {
  name?: string;
  uses?: string;
  env?: Record<string, string>;
  run?: string;
}

/** The four layouts: each game launcher on each host (SC-9302). */
const LAYOUTS = [
  { host: "hetzner", game: "armarserver" },
  { host: "own", game: "armarserver" },
  { host: "hetzner", game: "mcserver" },
  { host: "own", game: "mcserver" },
] as const satisfies readonly NativeServersOptions[];

/** Each step of the deploy job, with its text: its YAML and the step file it runs, if moved. */
function deploySteps(plan: DeployPlan): { name: string; text: string; step: Step }[] {
  const [workflow, ...files] = renderWorkflowFiles(plan, testContext({ sshPort: 2222 }));
  const steps: Step[] = parse(workflow.content).jobs.deploy.steps;
  return steps.map((step) => {
    const moved = files.filter((file) => step.run?.includes(file.path) === true);
    return {
      name: step.name ?? step.uses ?? "",
      text: [stringify({ ...step, run: undefined }), step.run, ...moved.map((f) => f.content)].join(
        "\n",
      ),
      step,
    };
  });
}

const CHECKOUT = /^actions\/checkout@/;
const OTHER_SERVERS = "Configure SSH for the app's other servers";
const DATA = "Update the services on the server data";
const CONNECT = "Configure SSH with the pinned host key";
const HOLD = "Check that the game server isn't held or paused";
const UPLOAD = "Upload runtime files and environment";
const LOGIN = "Write the game's login on the game server";
const AGENT = "Deliver the native game agent credentials";
const check = (plan: DeployPlan) => `Check opscrew-gamesrv-${plan.app.name}.service`;

/** The deploy job's steps on the game host: all but the checkout and data's. */
function gameHostSteps(plan: DeployPlan) {
  return deploySteps(plan).filter(
    ({ name }) => !CHECKOUT.test(name) && name !== OTHER_SERVERS && name !== DATA,
  );
}

/** The deploy job's step names, the checkout as `checkout`. */
function names(plan: DeployPlan): string[] {
  return deploySteps(plan).map(({ name }) => (CHECKOUT.test(name) ? "checkout" : name));
}

describe("a native game with services on extra servers (093)", () => {
  it.each(LAYOUTS)("renders the deploy and the workflow for $game on $host", (o) => {
    const plan = nativeServersPlan(o);
    expect(() => renderDeployment(plan, testContext())).not.toThrow();
    const [workflow] = renderWorkflowFiles(plan, testContext());
    expect(workflow.content).toContain(DATA);
  });

  it.each(LAYOUTS)("checks the hold, updates data, then the game host for $game on $host", (o) => {
    const plan = nativeServersPlan(o);
    expect(names(plan)).toEqual([
      "checkout",
      CONNECT,
      HOLD,
      OTHER_SERVERS,
      DATA,
      LOGIN,
      check(plan),
    ]);
  });

  it("checks the hold before any extra server's step, a standby's included (review of #429)", () => {
    const base = nativeServersPlan({ host: "hetzner", game: "armarserver" });
    // PostgreSQL on the game host, its standby on data: data has a step but no service of its own.
    const plan = DeployPlanSchema.parse({
      ...base,
      services: base.services.map(({ server: _server, ...rest }) => ({
        ...rest,
        replica: { server: "data" },
      })),
    });
    const steps = names(plan);
    expect(steps.slice(0, 3)).toEqual(["checkout", CONNECT, HOLD]);
    expect(steps).toContain(OTHER_SERVERS);
    expect(steps.indexOf(HOLD)).toBeLessThan(steps.indexOf(OTHER_SERVERS));
  });

  it("runs the agent's step after the login and before the check", () => {
    const plan = nativeServersPlan({ host: "hetzner", game: "armarserver", agent: true });
    expect(names(plan)).toEqual([
      "checkout",
      CONNECT,
      HOLD,
      OTHER_SERVERS,
      DATA,
      LOGIN,
      AGENT,
      check(plan),
    ]);
  });

  it("deploys the game host's own service as today, after data's step", () => {
    const plan = nativeServersPlan({ host: "own", game: "armarserver", serviceOnGameHost: true });
    expect(names(plan)).toEqual([
      "checkout",
      CONNECT,
      HOLD,
      OTHER_SERVERS,
      DATA,
      UPLOAD,
      check(plan),
    ]);
    const steps = deploySteps(plan);
    expect(steps.at(-1)?.text).toContain("docker compose up -d");
    // The hold step checked the hold and the pause already.
    expect(steps.find(({ name }) => name === UPLOAD)?.text).not.toContain("/.snapshots/.held");
  });

  it("runs on the server's runner with no connect step", () => {
    const plan = nativeServersPlan({ host: "own", game: "armarserver", serverRunner: true });
    expect(names(plan)).toEqual(["checkout", HOLD, OTHER_SERVERS, DATA, LOGIN, check(plan)]);
  });

  it("gives data's step no release: no image, mode or running version", () => {
    for (const o of [...LAYOUTS, { host: "own", game: "armarserver", agent: true } as const]) {
      const plan = nativeServersPlan(o);
      const data = deploySteps(plan).find(({ name }) => name === DATA);
      expect(Object.keys(data?.step.env ?? {})).not.toContain("IMAGE");
      expect(Object.keys(data?.step.env ?? {})).not.toContain("MODE");
      expect(Object.keys(data?.step.env ?? {})).not.toContain("RUNNING");
      const text = renderWorkflowFiles(plan, testContext())
        .map((file) => file.content)
        .join("\n");
      // snapshot.sh reads an earlier image's name from .env when there is one, as on one host.
      expect(text).not.toMatch(
        /\$IMAGE\b|\$APP_IMAGE|steps\.build|ghcr\.io|docker (?:build|push|login)/,
      );
      expect(text).not.toMatch(/Railpack|packages: write/);
    }
  });

  describe("a held or paused deploy (093)", () => {
    it.skipIf(!shWorks())("stops before data's step and changes nothing", () => {
      const plan = nativeServersPlan({ host: "hetzner", game: "armarserver" });
      const steps = deploySteps(plan);
      const hold = steps.findIndex(({ name }) => name === HOLD);
      expect(hold).toBeGreaterThanOrEqual(0);
      expect(hold).toBeLessThan(steps.findIndex(({ name }) => name === OTHER_SERVERS));
      const run = steps[hold]?.step.run ?? "";
      const work = mkdtempSync(join(testTmp(), "opscrew-hold-"));
      try {
        // ssh answers the probes as the game host would, and records every other command.
        fakeBin(work, {
          ssh: [
            "#!/bin/sh",
            "for last; do :; done",
            'case "$last" in',
            '  *.held*) [ "$STATE" = held ] && echo "held restore 1700000000" ;;',
            '  *paused*) [ "$STATE" = paused ] && echo paused ;;',
            '  *) echo "$last" >> "$WORK/changed" ;;',
            "esac",
            "exit 0",
          ].join("\n"),
        });
        for (const state of ["held", "paused"]) {
          const result = runSh(
            [run],
            [],
            { WORK: work, STATE: state, HOST: "game", MODE: "deploy" },
            "bash",
          );
          expect(result.status, result.output).toBe(1);
          expect(result.output).toMatch(
            state === "held" ? /::error::.*restor/i : /::error::.*paus/i,
          );
          expect(existsSync(join(work, "changed"))).toBe(false);
        }
        const free = runSh(
          [run],
          [],
          { WORK: work, STATE: "", HOST: "game", MODE: "deploy" },
          "bash",
        );
        expect(free.status, free.output).toBe(0);
      } finally {
        rmSync(work, { recursive: true, force: true });
      }
    });

    it("checks the hold first on the server's runner too", () => {
      const plan = nativeServersPlan({ host: "own", game: "armarserver", serverRunner: true });
      const hold = deploySteps(plan).find(({ name }) => name === HOLD);
      expect(hold?.text).toContain("/.snapshots/.held");
      expect(hold?.text).toContain("paused");
      expect(hold?.text).not.toContain("ssh ");
    });
  });

  describe("secrets", () => {
    const data = serverDeploySecrets("data");

    it("reads data's host, known hosts and its service's env file", () => {
      const plan = nativeServersPlan({ host: "hetzner", game: "armarserver" });
      expect(deploySecretNamesFor(plan)).toEqual([
        DEPLOY_SECRETS.host,
        DEPLOY_SECRETS.sshKey,
        DEPLOY_SECRETS.knownHosts,
        data.host,
        data.knownHosts,
        DEPLOY_SECRETS.appEnv,
        serviceEnvSecret("db"),
      ]);
    });

    it("reads only data's known hosts and the deploy key with public SSH closed in place", () => {
      const plan = nativeServersPlan({
        host: "own",
        game: "mcserver",
        publicSshClosed: true,
        serverRunner: true,
      });
      expect(deploySecretNamesFor(plan)).toEqual([
        DEPLOY_SECRETS.sshKey,
        data.knownHosts,
        DEPLOY_SECRETS.appEnv,
        serviceEnvSecret("mysql"),
      ]);
      const step = deploySteps(plan).find(({ name }) => name === DATA);
      expect(step?.step.env?.HOST).toBe("10.200.4.2");
    });

    it("names each service's env secret only in its own server's step", () => {
      const plan = nativeServersPlan({ host: "own", game: "armarserver", serviceOnGameHost: true });
      const steps = deploySteps(plan);
      const naming = (name: string) =>
        steps.filter(({ text }) => text.includes(name)).map((step) => step.name);
      expect(naming(serviceEnvSecret("db"))).toEqual([DATA]);
      expect(naming(serviceEnvSecret("cache"))).toEqual([UPLOAD]);
      expect(naming(DEPLOY_SECRETS.appEnv)).toEqual([UPLOAD]);
    });

    it("names no service env secret of data on the game host", () => {
      for (const o of LAYOUTS) {
        const plan = nativeServersPlan(o);
        const service = plan.services[0]?.name ?? "";
        for (const { text } of gameHostSteps(plan)) {
          expect(text).not.toContain(serviceEnvSecret(service));
        }
      }
    });
  });

  describe("the game's login (D4)", () => {
    it("writes app.env owner-only into the app's folder, with no docker compose there", () => {
      const plan = nativeServersPlan({ host: "hetzner", game: "armarserver" });
      const steps = deploySteps(plan);
      const login = steps.find(({ name }) => name === LOGIN);
      expect(login?.step.env?.[DEPLOY_SECRETS.appEnv]).toBe(
        `\${{ secrets.${DEPLOY_SECRETS.appEnv} }}`,
      );
      expect(login?.text).toContain("umask 077");
      expect(login?.text).toContain("cat > /srv/apps/bot/.upload/app.env");
      expect(login?.text).toContain("mkdir -p /srv/apps/bot");
      for (const { text } of gameHostSteps(plan)) expect(text).not.toContain("docker compose");
    });

    it("writes it in place on the server's runner", () => {
      const plan = nativeServersPlan({ host: "own", game: "armarserver", serverRunner: true });
      const login = deploySteps(plan).find(({ name }) => name === LOGIN);
      expect(login?.text).toContain("dir=/srv/apps/bot");
      expect(login?.text).toContain('cat > "$dir"/.upload/app.env');
      expect(login?.text).not.toContain("ssh ");
    });
  });

  describe("the reach check (D6)", () => {
    it.each([
      [{ host: "hetzner", game: "armarserver" }, "nc -z -w 5 10.200.4.2 5432"],
      [{ host: "own", game: "mcserver" }, "nc -z -w 5 10.200.4.2 3306"],
      [{ host: "own", game: "armarserver", pooler: true }, "nc -z -w 5 10.200.4.2 6432"],
      [{ host: "own", game: "armarserver", meshOnly: true }, "nc -z -w 5 100.64.0.11 5432"],
    ] as const)("checks %j with %s before the unit check", (o, line) => {
      const plan = nativeServersPlan(o);
      const last = deploySteps(plan).at(-1);
      expect(last?.name).toBe(check(plan));
      const text = last?.text ?? "";
      expect(text).toContain(line);
      expect(text.indexOf(line)).toBeLessThan(text.indexOf("systemctl is-active"));
    });

    it("checks nothing for a native game on one host", () => {
      for (const plan of [nativePlan("own"), nativePlan("own", { postgres: true })]) {
        expect(linuxGsmCheckScript(plan, true).join("\n")).not.toContain("nc -z");
      }
    });

    it.skipIf(!shWorks())("passes sh -n and stops with the service, its server and status", () => {
      const plan = nativeServersPlan({ host: "own", game: "mcserver" });
      const script = linuxGsmCheckScript(plan, false);
      const syntax = runSh(["set -n", ...script], [], { WORK: "." });
      expect(syntax.status, syntax.output).toBe(0);
      const failed = runSh(["nc() { return 1; }", "systemctl() { return 0; }", ...script], [], {
        WORK: ".",
      });
      expect(failed.status).toBe(1);
      expect(failed.output).toContain(
        "The game server can't reach mysql on the server data over the private network.",
      );
      expect(failed.output).toContain("opscrew status");
      expect(failed.output).not.toMatch(/OPSCREW_|secrets\./);
      const reached = runSh(
        ["nc() { return 0; }", 'systemctl() { [ "$1" = show ] && echo 3; return 0; }', ...script],
        [],
        { WORK: "." },
      );
      expect(reached.status, reached.output).toBe(0);
    });
  });

  it("filters pushes on data's Compose file", () => {
    for (const o of LAYOUTS) {
      const [workflow, ...files] = renderWorkflowFiles(nativeServersPlan(o), testContext());
      const paths: string[] = parse(workflow.content).on.push.paths;
      expect(paths).toContain("opscrew/runtime/servers/data/compose.yaml");
      if (files.length > 0) expect(paths).toContain("opscrew/deploy-steps/**");
    }
  });

  it("filters pushes on the settings folder of a service on data", () => {
    const base = nativeServersPlan({ host: "own", game: "armarserver" });
    const nats = { ...serviceSpecEntry("nats", "events"), server: "data" };
    const plan = DeployPlanSchema.parse({ ...base, services: [...base.services, nats] });
    const [workflow, ...files] = renderWorkflowFiles(plan, testContext());
    const paths: string[] = parse(workflow.content).on.push.paths;
    expect(paths).toContain("opscrew/runtime/services/events/**");
    expect(paths).not.toContain("opscrew/runtime/services/**");
    const data = files.find((file) => file.path.endsWith("-server-data.sh"));
    expect(data?.content).toContain("opscrew/runtime/services/events ");
    // With a service on the game host, the upload's services folder covers it.
    const both = nativeServersPlan({ host: "own", game: "armarserver", serviceOnGameHost: true });
    const covered = DeployPlanSchema.parse({ ...both, services: [...both.services, nats] });
    const bothPaths: string[] = parse(renderWorkflowFiles(covered, testContext())[0].content).on
      .push.paths;
    expect(bothPaths).toContain("opscrew/runtime/services/**");
    expect(bothPaths).not.toContain("opscrew/runtime/services/events/**");
  });

  it("renders the same steps on Forgejo Actions", () => {
    const github = nativeServersPlan({ host: "hetzner", game: "armarserver" });
    const forgejo = nativeServersPlan({ host: "hetzner", game: "armarserver", forgejo: true });
    const [workflow] = renderWorkflowFiles(forgejo, testContext());
    expect(workflow.path).toBe(".forgejo/workflows/opscrew-deploy.yml");
    const steps: Step[] = parse(workflow.content).jobs.deploy.steps;
    const forgejoNames = steps.map((step) => step.name ?? "checkout");
    expect(forgejoNames.filter((name) => !/checkout/.test(name))).toEqual(
      names(github).filter((name) => name !== "checkout"),
    );
    expect(workflow.content).toContain("nc -z -w 5 10.200.4.2 5432");
  });

  it("renders the native agent's step and bounds as before", () => {
    const plan = nativeServersPlan({ host: "hetzner", game: "armarserver", agent: true });
    const alone = DeployPlanSchema.parse({
      ...plan,
      services: [],
      servers: undefined,
      network: undefined,
    });
    const agent = (p: DeployPlan) => deploySteps(p).find(({ name }) => name === AGENT)?.text;
    expect(agent(plan)).toBeDefined();
    expect(agent(plan)).toBe(agent(alone));
    expect(buildGameAgentBounds(plan)).toEqual(buildGameAgentBounds(alone));
  });
});
