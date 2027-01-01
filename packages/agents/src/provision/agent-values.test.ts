// Feature 122, T12205: the addresses and tokens of the dashboard's agents where the plan keeps its
// deploy secrets on the app's own server (FR-12208, D8).
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { OpsCrewError } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { type RuntimeContext, runtimeDir } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { readLocalFiles } from "../secrets/files";
import {
  createTestPhaseDeps,
  FakeGitHub,
  FakeSecretStore,
  ScriptedApprovalHandler,
  testPlan,
  withServerSecrets,
} from "../testing";
import { requireOwnGameAgentToken, serverAgentOf } from "./agent";
import {
  agentValueRows,
  changeAgentValues,
  changesAgentValues,
  checkAgentValueChange,
  GAME_AGENT,
  readAgentValues,
  requireAgentValues,
  SERVER_AGENT,
} from "./agent-values";
import { serverSecretValues } from "./server-secrets-provision";

const URL = "wss://app.example.com/agent";
const TOKEN = fakeSecret("github-token", "agent-values");
const plan = withServerSecrets(testPlan({ deployed: true }));

/** `plan` with an agent for its game. */
function gamePlan(): DeployPlan {
  return DeployPlanSchema.parse({
    ...plan,
    deploy: { ...plan.deploy, strategy: "recreate" },
    gameServer: { agent: { enabled: true, dataDir: "data", allowedActions: ["status"] } },
  });
}

async function world(store = new FakeSecretStore({ OPSCREW_APP_ENV: "" }), approve = true) {
  const handler = new ScriptedApprovalHandler(() => approve);
  const deps = await createTestPhaseDeps({ approvalHandler: handler });
  await store.reach(deps);
  const change = (
    input: { set?: Record<string, string>; unset?: string[]; planOnly?: boolean },
    p = plan,
  ) =>
    changeAgentValues(deps, p, {
      set: input.set ?? {},
      unset: input.unset ?? [],
      ...(input.planOnly === undefined ? {} : { planOnly: input.planOnly }),
      services: store.services,
    });
  const seen = () =>
    JSON.stringify([
      handler.requests,
      deps.reporter.lines,
      deps.audit.entries,
      store.commands,
      store.applied.map((each) => each.plan),
    ]);
  const github = new FakeGitHub();
  const read = () => serverAgentOf(deps, plan, { api: github, owner: "acme", repo: "shop" });
  return { deps, store, handler, change, seen, github, read };
}

async function failure(work: Promise<unknown> | (() => unknown)): Promise<OpsCrewError> {
  const error = await (typeof work === "function" ? Promise.resolve().then(work) : work).then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(OpsCrewError);
  return error as OpsCrewError;
}

describe("setting an agent's address and token (122, FR-12208)", () => {
  it("keeps them on this computer and writes them to the store, showing neither", async () => {
    const w = await world();
    await w.change({ set: { OPSCREW_AGENT_URL: URL } });
    await w.change({ set: { OPSCREW_AGENT_TOKEN: TOKEN } });
    expect(w.store.secrets).toEqual({
      OPSCREW_APP_ENV: "",
      OPSCREW_AGENT_URL: URL,
      OPSCREW_AGENT_TOKEN: TOKEN,
    });
    expect(w.seen()).not.toContain(TOKEN);
    const file = join(w.deps.paths.projectHomeDir, "agent_values.json");
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({
      OPSCREW_AGENT_URL: URL,
      OPSCREW_AGENT_TOKEN: TOKEN,
    });
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
    // The recovery copy takes it along, and its values are masked from then on.
    const other = await createTestPhaseDeps();
    await mkdir(other.paths.projectHomeDir, { recursive: true });
    await writeFile(
      join(other.paths.projectHomeDir, "agent_values.json"),
      await readFile(file, "utf8"),
    );
    expect(Object.keys(await readLocalFiles(other.paths, other.redactor))).toContain(
      "home/agent_values.json",
    );
    expect(other.redactor.redact(`x ${TOKEN}`)).not.toContain(TOKEN);
    expect(await agentValueRows(w.deps, plan)).toEqual([
      { name: "OPSCREW_AGENT_URL", secret: true, source: "user", set: true },
      { name: "OPSCREW_AGENT_TOKEN", secret: true, source: "user", set: true },
    ]);
  });

  it("keeps them here alone until the first provision wrote the store, which then has them", async () => {
    const w = await world(new FakeSecretStore());
    await w.change({ set: { OPSCREW_AGENT_TOKEN: TOKEN } });
    expect(w.store.applied).toEqual([]);
    expect(w.handler.requests).toEqual([]);
    const { values, keep } = serverSecretValues(
      plan,
      { serverAgent: "on" } as RuntimeContext,
      {},
      await readAgentValues(w.deps),
    );
    expect(values.OPSCREW_AGENT_TOKEN).toBe(TOKEN);
    // Of the address this computer knows nothing, so the server's own stays.
    expect(keep).toEqual(["OPSCREW_AGENT_URL"]);
  });

  it("changes nothing when its plan is refused, and nothing with --plan-only", async () => {
    const refused = await world(undefined, false);
    const set = { OPSCREW_AGENT_TOKEN: TOKEN };
    expect((await failure(refused.change({ set }))).code).toBe("APPROVAL_REFUSED");
    expect(await readAgentValues(refused.deps)).toEqual({});
    const w = await world();
    await w.change({ set, planOnly: true }).catch(() => undefined);
    expect(await readAgentValues(w.deps)).toEqual({});
    expect(w.store.applied).toEqual([]);
  });

  it("removes them from both, and the store isn't given them again", async () => {
    const w = await world();
    await w.change({ set: { OPSCREW_AGENT_URL: URL } });
    await w.change({ set: { OPSCREW_AGENT_TOKEN: TOKEN } });
    await w.change({ unset: ["OPSCREW_AGENT_TOKEN", "OPSCREW_AGENT_URL"] });
    expect(w.store.secrets).toEqual({ OPSCREW_APP_ENV: "" });
    const agents = await readAgentValues(w.deps);
    expect(
      serverSecretValues(plan, { serverAgent: "on" } as RuntimeContext, {}, agents).keep,
    ).toEqual([]);
  });

  it("refuses a value of another form without showing it", async () => {
    const w = await world();
    const bad = `wss://me:${TOKEN}@app.example.com/agent`;
    const sets: Record<string, string>[] = [
      { OPSCREW_AGENT_URL: bad },
      { OPSCREW_AGENT_TOKEN: `${TOKEN} x` },
      { OPSCREW_GAME_AGENT_TOKEN: TOKEN },
    ];
    for (const set of sets) {
      const error = await failure(w.change({ set }));
      expect(error.code).toBe("INVALID_INPUT");
      expect(`${error.message} ${error.hint}`).not.toContain(TOKEN);
    }
    expect(w.store.applied).toEqual([]);
  });

  it("takes them alone, without the flags of the app's values, and only for an agent the app has", async () => {
    const refusal = async (change: Parameters<typeof checkAgentValueChange>[1]) =>
      (await failure(() => checkAgentValueChange(plan, change))).message;
    const set = ["OPSCREW_AGENT_TOKEN"];
    expect(await refusal({ set: [...set, "STRIPE_SECRET_KEY"], unset: [] })).toContain(
      "STRIPE_SECRET_KEY is a value of the app's",
    );
    expect(await refusal({ set, unset: [], plain: true })).toContain("--plain");
    expect(await refusal({ set, unset: [], redeploy: true })).toContain("--redeploy");
    expect(await refusal({ set: ["OPSCREW_GAME_AGENT_TOKEN"], unset: [] })).toContain(
      "no place for the game agent",
    );
    expect(() =>
      checkAgentValueChange(gamePlan(), { set: ["OPSCREW_GAME_AGENT_TOKEN"], unset: [] }),
    ).not.toThrow();
  });

  it("is no special name for a plan that keeps its secrets at the Git host", () => {
    const change = { set: ["OPSCREW_AGENT_TOKEN"], unset: [] };
    expect(changesAgentValues(plan, change)).toBe(true);
    expect(changesAgentValues(testPlan(), change)).toBe(false);
  });
});

describe("the agents of a server plan (122)", () => {
  it("installs OpsCrew's agent by what this computer keeps, not by the Git host", async () => {
    const w = await world();
    expect(await w.read()).toMatchObject({ token: false, committed: false });
    w.github.secrets.set("OPSCREW_AGENT_TOKEN", TOKEN);
    const atHost = await w.read();
    expect(atHost).toMatchObject({ misplaced: true });
    expect(atHost.serverAgent).toBeUndefined();
    expect(atHost.reason).toContain("`opscrew values set OPSCREW_AGENT_TOKEN`");
    await w.change({ set: { OPSCREW_AGENT_TOKEN: TOKEN } });
    expect((await w.read()).reason).toContain("doesn't have OPSCREW_AGENT_URL");
    await w.change({ set: { OPSCREW_AGENT_URL: URL } });
    expect(await w.read()).toEqual({ serverAgent: "on", token: true, committed: false });
  });

  it("keeps an agent the app runs while this computer knows nothing of its connection", async () => {
    const w = await world();
    const compose = join(w.deps.paths.root, runtimeDir(plan), "compose.yaml");
    await mkdir(dirname(compose), { recursive: true });
    await writeFile(compose, "services:\n  opscrew-agent: {}\n");
    expect(await w.read()).toEqual({ serverAgent: "on", committed: true });
    await w.change({ unset: ["OPSCREW_AGENT_TOKEN", "OPSCREW_AGENT_URL"] });
    expect((await w.read()).serverAgent).toBe("removed");
  });

  it("stops the move over while only the Git host has the connection of an agent that runs", async () => {
    const w = await world(new FakeSecretStore());
    const connected = async () => true;
    const error = await failure(requireAgentValues(w.deps, plan, SERVER_AGENT, connected));
    expect(error.message).toContain("Nothing was changed");
    expect(error.hint).toContain("`opscrew values set OPSCREW_AGENT_URL`");
    expect(error.hint).toContain("`opscrew values unset OPSCREW_AGENT_URL OPSCREW_AGENT_TOKEN`");
    // Not for an agent nobody connected, or an app without one.
    await requireAgentValues(w.deps, plan, SERVER_AGENT, async () => false);
    await requireAgentValues(w.deps, plan, GAME_AGENT, connected);
    await failure(requireAgentValues(w.deps, gamePlan(), GAME_AGENT, connected));
    await w.change({ unset: ["OPSCREW_AGENT_TOKEN", "OPSCREW_AGENT_URL"] });
    await requireAgentValues(w.deps, plan, SERVER_AGENT, connected);
  });

  it("shares no token's place at the Git host with another environment", async () => {
    const w = await world();
    await requireOwnGameAgentToken(w.deps, gamePlan(), {
      owner: "acme",
      repo: "shop",
      api: {
        actionsSecretExists: async () => {
          throw new Error("not asked");
        },
        environmentSecretExists: async () => {
          throw new Error("not asked");
        },
      },
    });
  });
});
