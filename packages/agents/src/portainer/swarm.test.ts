import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { sha256Hex } from "@opscrew/core";
import { portainerStackTemplatePath, swarmStackEnvKeys } from "@opscrew/iac-templates";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { createTestPhaseDeps, portainerPlan } from "../testing";
import { NODE_ID, NODE_NAME, OTHER_NODE_ID, swarmPlan } from "./__fixtures__/swarm";
import {
  appDataNode,
  portainerSwarmStack,
  readSwarmDataNode,
  recordSwarmDataNode,
  requireSwarmStack,
  swarmDataNode,
  swarmEnvKeys,
  swarmPinFile,
  swarmStackEnv,
  withSwarmStack,
  withSwarmTemplate,
} from "./swarm";

const facts = (nodeId: string) => ({
  environment: { id: 3, name: "swarm", swarm: { id: "cluster", nodeId } },
});

describe("the app's Swarm stack in Portainer", () => {
  it("is the stack template, its settings files external configs and its data pinned to the node", () => {
    const plan = swarmPlan({ postgres: true });
    const swarm = portainerSwarmStack(plan, {}, NODE_ID);
    expect(swarm.stack.path).toBe(portainerStackTemplatePath(plan));
    expect(swarm.stack.content).toContain(`node.id == ${NODE_ID}`);
    expect(swarm.configs.length).toBeGreaterThan(0);
    for (const config of swarm.configs) {
      expect(config.name.startsWith("opscrew-shop-")).toBe(true);
      expect(swarm.stack.content).toContain(`name: ${config.name}\n    external: true`);
    }
    const files = withSwarmTemplate(
      [
        { path: swarm.stack.path, content: "standalone", kind: "runtime" },
        { path: "other.yml", content: "kept", kind: "runtime" },
      ],
      swarm,
    );
    expect(files).toEqual([swarm.stack, { path: "other.yml", content: "kept", kind: "runtime" }]);
  });

  it("binds the stack file, exactly its variables, its configs by SHA-256 and its volumes into the desired stacks", () => {
    const plan = swarmPlan({ postgres: true });
    const swarm = portainerSwarmStack(plan, {}, NODE_ID);
    const desired = withSwarmStack(
      {
        app: "shop",
        environmentId: 3,
        repository: {
          url: "https://github.com/acme/shop",
          branch: "opscrew-deploy",
          composeFile: "compose.yaml",
          private: false,
        },
        envKeys: ["STANDALONE_ONLY"],
        redeploy: "updater",
        volumes: ["opscrew-shop_snapshots"],
      },
      swarm,
      ["APP_PREVIOUS_KEYS"],
    );
    expect(desired.envKeys).toEqual(
      [...swarmStackEnvKeys(swarm.stack.content), "APP_PREVIOUS_KEYS"].sort(),
    );
    expect(desired.envKeys).not.toContain("STANDALONE_ONLY");
    expect(desired.swarmConfigs).toEqual(
      swarm.configs.map((config) => ({ name: config.name, sha256: config.sha256 })),
    );
    expect(desired.volumes).toEqual(["opscrew-shop_db_data", "opscrew-shop_version"]);
    // The plan binds the stack file provision commits.
    expect(desired.stackSha256).toBe(sha256Hex(swarm.stack.content));
  });

  it("sends an app variable named as OpsCrew's own under another name, never as OpsCrew's (#670)", () => {
    const base = swarmPlan({ postgres: true });
    const appNames = ["OPSCREW_DB_PASSWORD", "COMPOSE_FILE", "STRIPE_SECRET_KEY"];
    const plan = DeployPlanSchema.parse({
      ...base,
      app: { ...base.app, env: appNames.map((name) => ({ name, secret: true, source: "user" })) },
    });
    const swarm = portainerSwarmStack(plan, {}, NODE_ID);
    const opscrew = Object.fromEntries(
      swarmEnvKeys(swarm)
        .filter((key) => key.startsWith("OPSCREW_") && !key.startsWith("OPSCREW_APPENV_"))
        .map((key) => [key, `value of ${key}`]),
    );
    const env = swarmStackEnv(swarm, {
      app: { OPSCREW_DB_PASSWORD: "the app's", COMPOSE_FILE: "a file", STRIPE_SECRET_KEY: "s" },
      appNames: [...appNames, "DATABASE_URL"],
      opscrew,
    });
    expect(env).toMatchObject({
      OPSCREW_DB_PASSWORD: "value of OPSCREW_DB_PASSWORD",
      OPSCREW_APPENV_OPSCREW_DB_PASSWORD: "the app's",
      OPSCREW_APPENV_COMPOSE_FILE: "a file",
      STRIPE_SECRET_KEY: "s",
    });
    expect(env).not.toHaveProperty("COMPOSE_FILE");
  });

  it("sends exactly the stack's variables, and none of OpsCrew's empty", () => {
    const plan = swarmPlan({ postgres: true });
    const swarm = portainerSwarmStack(plan, {}, NODE_ID);
    const keys = swarmEnvKeys(swarm);
    const opscrew = Object.fromEntries(
      keys.filter((key) => key.startsWith("OPSCREW_")).map((key) => [key, `value of ${key}`]),
    );
    const appNames = keys.filter((key) => !key.startsWith("OPSCREW_"));
    const env = swarmStackEnv(swarm, {
      app: { EXTRA_NOT_IN_THE_STACK: "x" },
      appNames,
      opscrew: { ...opscrew, OPSCREW_NOT_IN_THE_STACK: "y" },
    });
    expect(Object.keys(env).sort()).toEqual(keys);
    // An app variable without a production value goes empty, as in every Portainer stack.
    for (const name of appNames) expect(env[name]).toBe("");
    expect(env.OPSCREW_DB_PASSWORD).toBe("value of OPSCREW_DB_PASSWORD");

    // OpsCrew's own variable without a value, or one the stack names that nobody knows, stops.
    for (const values of [
      { app: {}, appNames, opscrew: { ...opscrew, OPSCREW_DB_PASSWORD: undefined } },
      { app: {}, appNames: [], opscrew },
    ]) {
      expect(() => swarmStackEnv(swarm, values)).toThrow(
        expect.objectContaining({
          code: "INTERNAL",
          message: expect.stringContaining("none rather than an empty one"),
        }),
      );
    }
  });
});

describe("requireSwarmStack (FR-7509)", () => {
  const proxied = (plan = swarmPlan({ web: { mode: "caddy" } })) =>
    DeployPlanSchema.parse({ ...plan, dns: { ...plan.dns, proxied: true } });

  it("refuses Cloudflare origin TLS to the stack's Caddy, which a single Docker host serves", () => {
    expect(() => requireSwarmStack(proxied())).toThrow(
      expect.objectContaining({
        code: "PHASE_PRECONDITION",
        message: expect.stringContaining(
          "Cloudflare origin TLS between Cloudflare and the stack's Caddy",
        ),
      }),
    );
    expect(() =>
      requireSwarmStack(proxied(portainerPlan({ web: { mode: "caddy" } }))),
    ).not.toThrow();
    // Behind a tunnel, or DNS only, the Caddy is no origin of Cloudflare's.
    expect(() => requireSwarmStack(swarmPlan({ web: { mode: "tunnel" } }))).not.toThrow();
    expect(() => requireSwarmStack(swarmPlan({ web: { mode: "caddy" } }))).not.toThrow();
  });

  it("refuses a release command without a site GitHub reaches, saying the way through (#619)", () => {
    const plan = swarmPlan({ postgres: true });
    expect(() => requireSwarmStack(plan)).not.toThrow();
    const migrating = { ...plan, app: { ...plan.app, releaseCommand: "npm run migrate" } };
    expect(() => requireSwarmStack(migrating)).not.toThrow();
    const nowhere = DeployPlanSchema.parse({
      ...swarmPlan({ postgres: true, web: { mode: "proxy", port: 8080 } }),
      app: migrating.app,
      dns: { provider: "none", proxied: false },
    });
    expect(() => requireSwarmStack(nowhere)).toThrow(
      expect.objectContaining({
        code: "PHASE_PRECONDITION",
        message: expect.stringContaining("it uses a release command (app.releaseCommand)"),
        hint: expect.stringContaining("run the migrations in the app's start command"),
      }),
    );
    expect(() => requireSwarmStack({ ...portainerPlan(), app: migrating.app })).not.toThrow();
  });
});

describe("the node a call about the app's data names (#758)", () => {
  const portainer = (info: { swarmNodeId?: string; swarmManagers?: number }) => ({
    dockerInfo: async () => ({ swarmActive: true, ...info }),
    swarmNodeName: async (_: number, id: string) => (id === NODE_ID ? NODE_NAME : "swarm-2"),
  });

  it("is the recorded one, whichever node Portainer answers from", async () => {
    const deps = await createTestPhaseDeps();
    await recordSwarmDataNode(deps.paths, OTHER_NODE_ID);
    const client = portainer({ swarmNodeId: NODE_ID, swarmManagers: 3 });
    expect(await appDataNode(deps.paths, swarmPlan(), client)).toEqual({
      id: OTHER_NODE_ID,
      name: "swarm-2",
    });
  });

  it("is the one manager without a record, and none off a Swarm", async () => {
    const deps = await createTestPhaseDeps();
    const client = portainer({ swarmNodeId: NODE_ID, swarmManagers: 1 });
    expect(await appDataNode(deps.paths, swarmPlan(), client)).toEqual({
      id: NODE_ID,
      name: NODE_NAME,
    });
    expect(await appDataNode(deps.paths, portainerPlan(), client)).toBeUndefined();
  });

  it("stops without a record when it can't tell which node it is", async () => {
    const deps = await createTestPhaseDeps();
    for (const [info, why] of [
      [{ swarmNodeId: NODE_ID, swarmManagers: 3 }, "the Swarm has 3 managers"],
      [{}, "Portainer's environment shows no Swarm node"],
    ] as const) {
      await expect(appDataNode(deps.paths, swarmPlan(), portainer(info))).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringContaining(why),
      });
    }
  });
});

describe("the Swarm node that keeps the app's data", () => {
  it("is the node Portainer reaches until the first deploy records it", async () => {
    const deps = await createTestPhaseDeps();
    const plan = swarmPlan();
    expect(await swarmDataNode(deps.paths, plan, facts(NODE_ID), "opscrew provision")).toBe(
      NODE_ID,
    );
    await recordSwarmDataNode(deps.paths, NODE_ID);
    expect(await readSwarmDataNode(deps.paths)).toBe(NODE_ID);
    expect(await swarmDataNode(deps.paths, plan, facts(NODE_ID), "opscrew provision")).toBe(
      NODE_ID,
    );
  });

  it("never moves: a plan on another node is refused, saying how to move the data on purpose", async () => {
    const deps = await createTestPhaseDeps();
    await recordSwarmDataNode(deps.paths, NODE_ID);
    const refused = await swarmDataNode(
      deps.paths,
      swarmPlan(),
      facts(OTHER_NODE_ID),
      "opscrew provision",
    ).catch((error: unknown) => error);
    expect(refused).toMatchObject({
      code: "PHASE_PRECONDITION",
      message: `Your app's data is on the Swarm node ${NODE_ID}, where OpsCrew first deployed it, but Portainer now reaches the node ${OTHER_NODE_ID}. OpsCrew never moves the app's data to another node: its databases would start there on empty volumes. Nothing was changed.`,
      hint: `Connect Portainer's environment to the node ${NODE_ID} again, then run \`opscrew provision\` again. To move the data on purpose: stop the app, copy its volumes (opscrew-shop_…) to the node ${OTHER_NODE_ID}, delete .opscrew/portainer-swarm.json, then run \`opscrew provision\`: it pins the data to the node Portainer reaches.`,
    });
    // The record stays as it was.
    expect(await readSwarmDataNode(deps.paths)).toBe(NODE_ID);
  });

  it("stops plainly when Portainer's environment is no longer a Swarm", async () => {
    const deps = await createTestPhaseDeps();
    await expect(
      swarmDataNode(deps.paths, swarmPlan(), { environment: undefined }, "opscrew provision"),
    ).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message:
        "opscrew/plan.yaml deploys the app to a Docker Swarm, but Portainer's environment is not one now (its Docker info shows no Swarm). Nothing was changed.",
      hint: "If the environment left its Swarm, pick it again with `opscrew interview`, then run `opscrew design` and `opscrew provision`.",
    });
  });

  it("names the volumes of a staging environment's stack in the way to move the data", async () => {
    const deps = await createTestPhaseDeps();
    await recordSwarmDataNode(deps.paths, NODE_ID);
    const plan = swarmPlan();
    const staging = DeployPlanSchema.parse({
      ...plan,
      app: { ...plan.app, name: "shop-staging" },
      environment: { name: "staging", deploySource: { from: "main" } },
    });
    await expect(
      swarmDataNode(deps.paths, staging, facts(OTHER_NODE_ID), "opscrew provision --env staging"),
    ).rejects.toMatchObject({
      hint: expect.stringContaining("copy its volumes (opscrew-shop-staging_…)"),
    });
  });

  it("stops on a record it cannot read, as on a damaged one, instead of pinning anew", async () => {
    const deps = await createTestPhaseDeps();
    // A folder where the record should be: reading it fails, and not because it is missing.
    await mkdir(swarmPinFile(deps.paths), { recursive: true });
    await expect(readSwarmDataNode(deps.paths)).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("(.opscrew/portainer-swarm.json) is damaged"),
    });
  });

  it("stops on a damaged record instead of pinning anew", async () => {
    const deps = await createTestPhaseDeps();
    const file = swarmPinFile(deps.paths);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, '{"dataNodeId": "a-hostname"}\n');
    await expect(
      swarmDataNode(deps.paths, swarmPlan(), facts(NODE_ID), "opscrew provision"),
    ).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("(.opscrew/portainer-swarm.json) is damaged"),
    });
  });
});
