import { type ApplyOptions, type HostPlan, hostPlanHash } from "@opscrew/connector-ssh-host";
import type {
  ApprovalRequest,
  PoolProbeResult,
  PoolResource,
  RemoteExec,
  ServerPoolApi,
} from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { IMAGES } from "@opscrew/iac-templates";
import { describe, expect, it } from "vitest";
import { type PoolRecord, readPoolRecord, writePoolRecord } from "../shared/pool-record";
import { CONTROLLERS_MARK } from "../status/controllers";
import { controllerStatusReport } from "../status/controllers-report";
import { createTestPhaseDeps, ScriptedApprovalHandler, testPlan } from "../testing";
import { createdServer, FakeServerPool, POOL_ID, POOL_RECORD } from "../testing/created-servers";
import { withCreatedCopies } from "../testing/on-demand";
import { reprobeAutoscalePoolToken, rotateAutoscaleControllerToken } from "./autoscale-pool";

const OWN_TOKEN = fakeSecret("hcloud-token", "own");
const POOL_TOKEN = fakeSecret("hcloud-token", "pool");
const ENV = { HCLOUD_TOKEN: OWN_TOKEN, OPSCREW_CONTROLLER_HCLOUD_TOKEN: POOL_TOKEN };

/** The app at another provider than its pool: only the pool's counts. */
function planWithPool() {
  const plan = withCreatedCopies(testPlan());
  return { ...plan, target: { ...plan.target, provider: "contabo" } } as typeof plan;
}

/** A pool whose probe answers `result`, or fails with it. */
function fakePool(result: PoolProbeResult | Error, resources: readonly PoolResource[] = []) {
  const probed: Readonly<Record<string, string | undefined>>[] = [];
  /** The ids it was asked with. */
  const ids: string[] = [];
  const unused = async () => {
    throw new Error("not called here");
  };
  const pool = (poolId: string): ServerPoolApi => {
    ids.push(poolId);
    return {
      list: async () => ({ resources }),
      create: unused,
      delete: unused,
      hourlyPrice: unused,
      probe: async (provisioning) => {
        probed.push(provisioning);
        if (result instanceof Error) throw result;
        return result;
      },
    };
  };
  return { pool, probed, ids };
}

/** `app`, with `slots` as what the program there knows of its servers; without the program else. */
const remoteWith = (slots?: string, poolId = POOL_ID): RemoteExec => {
  const recipe = JSON.stringify({ ...POOL_RECORD, poolId, slots: POOL_RECORD.servers });
  const said = slots === undefined ? [] : ["yes", recipe, slots];
  const stdout = ["program", "recipe", "slots", "end"]
    .map((name, i) => `==opscrew-pool:${name}\n${said[i] ?? ""}\n`)
    .join("");
  return {
    host: "203.0.113.10",
    run: async (command) => ({
      exitCode: 0,
      stdout: command.includes("==opscrew-pool:") ? stdout : "",
      stderr: "",
    }),
  };
};
const remote = remoteWith();

describe("rotateAutoscaleControllerToken", () => {
  async function rotate(
    result: PoolProbeResult | Error,
    env: Record<string, string> = ENV,
    app: {
      slots?: string;
      /** The id in the recipe there. */
      poolId?: string;
      resources?: readonly PoolResource[];
      record?: PoolRecord;
    } = {},
    given?: FakeServerPool,
  ) {
    const requests: ApprovalRequest[] = [];
    const applies: { plan: HostPlan; options: ApplyOptions }[] = [];
    const deps = await createTestPhaseDeps({
      env,
      approvalHandler: new ScriptedApprovalHandler((request) => {
        requests.push(request);
        return true;
      }),
    });
    if (app.record !== undefined) await writePoolRecord(deps.paths, app.record);
    const { pool, probed, ids } = fakePool(result, app.resources);
    const outcome = rotateAutoscaleControllerToken(deps, planWithPool(), {
      command: "opscrew rotate controller-token",
      phase: "provision",
      remote: remoteWith(app.slots, app.poolId),
      pool: given?.open ?? pool,
      apply: async (_remote, plan, options) => {
        applies.push({ plan, options });
        return { applied: plan.steps.map((step) => step.id), skipped: [] };
      },
    });
    return { outcome, requests, applies, probed, ids, deps };
  }

  it("puts the checked token on app by its variable's name, through an approved plan", async () => {
    const { outcome, requests, applies, probed } = await rotate({ ok: true });
    expect((await outcome).applied).toBe(true);
    expect(probed).toEqual([{ HCLOUD_TOKEN: OWN_TOKEN }]);
    const [applied] = applies;
    if (applied === undefined) throw new Error("nothing was applied");
    expect(applied.options.approvedHash).toBe(hostPlanHash(applied.plan));
    // Root owns the file, and the deploy login is root only through Docker (#790).
    expect(applied.options.rootImage).toBe(IMAGES.caddy.ref);
    expect(JSON.parse(applied.options.secrets?.controllerToken ?? "")).toEqual({
      OPSCREW_CONTROLLER_HCLOUD_TOKEN: POOL_TOKEN,
    });
    expect(JSON.stringify([applied.plan, requests])).not.toContain(POOL_TOKEN);
    expect(requests.map((request) => request.details).join("")).toContain(
      "beyond your monthlyBudgetCap",
    );
  });

  it("changes nothing when the token reaches more than the pool, or can't be checked", async () => {
    const refused = await rotate({ ok: false, reason: `Token ${POOL_TOKEN} reads the server db.` });
    const error = await refused.outcome.then(
      () => undefined,
      (e: unknown) => e as OpsCrewError,
    );
    expect(error?.message).toContain("reads the server db");
    expect(error?.message).not.toContain(POOL_TOKEN);
    expect(refused.applies).toEqual([]);

    const unknown = await rotate(new OpsCrewError("PROVIDER_ERROR", "HTTP 503"));
    await expect(unknown.outcome).rejects.toThrow("HTTP 503");
    expect(unknown.applies).toEqual([]);
  });

  it("refuses a token whose project has none of the servers on record on app", async () => {
    const slot = (name: string, state: string, id: string) =>
      `${name} ${state} ${id} used 1766484000 1766484000 - 0`;
    const slots = (...lines: string[]) =>
      ["slots 1 2 - 1766484000", ...lines, "end", ""].join("\n");
    const two = slots(slot("web-9", "ready", "1"), slot("job-9", "deleting", "11"));

    const other = await rotate({ ok: true }, ENV, { slots: two });
    await expect(other.outcome).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringMatching(/lists none of shop's servers on demand \(web-9 and job-9\)/),
      hint: expect.stringMatching(/OPSCREW_CONTROLLER_HCLOUD_TOKEN.*If you deleted them/),
    });
    expect([other.requests, other.applies]).toEqual([[], []]);

    // One of them is enough; and without a listed one, or a whole record, there is nothing to compare.
    for (const app of [
      { slots: two, resources: createdServer("job-9", 11) },
      { slots: slots(slot("web-9", "unsure", "1")) },
      { slots: two.replace("end\n", "") },
    ]) {
      expect((await (await rotate({ ok: true }, ENV, app)).outcome).applied).toBe(true);
    }
  });

  it("refuses a token whose project has servers without the pool's id, whatever their names", async () => {
    // Before the pool's first server too, when there is nothing to compare with.
    for (const own of [[], createdServer("web-9", 1)]) {
      const slots = own.length === 0 ? "" : "web-9 ready 1 used 1766484000 1766484000 - 0\n";
      const pool = new FakeServerPool(own);
      pool.others = createdServer("job-9", 51);
      const app = { slots: `slots 1 2 - 1766484000\n${slots}end\n` };
      const { outcome, requests, applies } = await rotate({ ok: true }, ENV, app, pool);
      await expect(outcome).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringMatching(/server job-9 \(id 51\).*without the id of this pool/),
        hint: expect.stringContaining("delete them yourself"),
      });
      expect([requests, applies, pool.opened]).toEqual([[], [], [POOL_ID]]);
    }
  });

  it("goes by the id on record, else by app's, and stops when they differ", async () => {
    const slots = "slots 1 2 - 1766484000\nend\n";
    const OTHER = "f0e1d2c3b4a5";
    const lost = await rotate({ ok: true }, ENV, { record: POOL_RECORD });
    expect((await lost.outcome).applied).toBe(true);
    expect(lost.ids).toEqual([POOL_ID]);
    const elsewhere = await rotate({ ok: true }, ENV, { slots, poolId: OTHER });
    expect((await elsewhere.outcome).applied).toBe(true);
    expect(elsewhere.ids).toEqual([OTHER]);
    const both = await rotate({ ok: true }, ENV, { slots, poolId: OTHER, record: POOL_RECORD });
    await expect(both.outcome).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining(`${POOL_ID} here, and ${OTHER} on app`),
    });
    expect([both.requests, both.applies, both.ids]).toEqual([[], [], []]);
    // Replacing a token installs no pool, so nothing goes on record.
    expect(await readPoolRecord(elsewhere.deps.paths)).toBeUndefined();
  });

  it("names the variable that is missing", async () => {
    const { outcome, probed } = await rotate({ ok: true }, { HCLOUD_TOKEN: OWN_TOKEN });
    await expect(outcome).rejects.toMatchObject({
      code: "CREDENTIALS_MISSING",
      hint: expect.stringContaining("OPSCREW_CONTROLLER_HCLOUD_TOKEN"),
    });
    expect(probed).toEqual([]);
  });

  it("says that an app without a pool has no such token", async () => {
    const deps = await createTestPhaseDeps({ env: ENV });
    await expect(
      rotateAutoscaleControllerToken(deps, testPlan(), {
        command: "opscrew rotate controller-token",
        phase: "provision",
        remote,
      }),
    ).rejects.toThrow("no pool of servers on demand");
  });
});

describe("the token of a pool that left the plan (T10021)", () => {
  it("can still be replaced and is still checked, at the provider it was made for", async () => {
    const applied: string[] = [];
    const deps = await createTestPhaseDeps({ env: ENV });
    await writePoolRecord(deps.paths, POOL_RECORD);
    const outcome = await rotateAutoscaleControllerToken(deps, testPlan(), {
      command: "opscrew rotate controller-token",
      phase: "provision",
      remote,
      pool: fakePool({ ok: true }).pool,
      apply: async (_remote, plan) => {
        applied.push(...plan.steps.map((step) => step.id));
        return { applied: plan.steps.map((step) => step.id), skipped: [] };
      },
    });
    expect(outcome.applied).toBe(true);
    expect(applied).toHaveLength(1);
    expect(
      await reprobeAutoscalePoolToken(deps, testPlan(), { pool: fakePool({ ok: true }).pool }),
    ).toEqual({ status: "ok", place: "project" });
  });

  it("is said by status with the servers it may have made and what deletes them", async () => {
    const deps = await createTestPhaseDeps({ env: ENV });
    await writePoolRecord(deps.paths, POOL_RECORD);
    const { lines } = await controllerStatusReport(deps, testPlan(), "", {
      pool: fakePool({ ok: true }).pool,
    });
    expect(lines.at(-1)).toMatch(
      /^Servers on demand that the plan doesn't have any more may still exist at hetzner, and cost money: web-9 and job-9, at most .* `opscrew provision` deletes them\.$/,
    );
  });
});

describe("reprobeAutoscalePoolToken", () => {
  it("asks nothing for an app without a pool", async () => {
    const deps = await createTestPhaseDeps({ env: ENV });
    const { pool, probed } = fakePool({ ok: true });
    expect(await reprobeAutoscalePoolToken(deps, testPlan(), { pool })).toBeUndefined();
    expect(probed).toEqual([]);
  });

  it("says what it found, or why it could not look", async () => {
    const deps = await createTestPhaseDeps({ env: ENV });
    await writePoolRecord(deps.paths, POOL_RECORD);
    const check = (result: PoolProbeResult | Error) =>
      reprobeAutoscalePoolToken(deps, planWithPool(), { pool: fakePool(result).pool });
    expect(await check({ ok: true })).toEqual({ status: "ok", place: "project" });
    expect(await check({ ok: false, reason: `${POOL_TOKEN} reads db` })).toEqual({
      status: "failed",
      detail: expect.not.stringContaining(POOL_TOKEN),
      place: "project",
    });
    expect(await check(new OpsCrewError("PROVIDER_ERROR", "HTTP 503"))).toEqual({
      status: "error",
      detail: expect.stringContaining("Hetzner Cloud: HTTP 503"),
    });
    const without = await createTestPhaseDeps({ env: { HCLOUD_TOKEN: OWN_TOKEN } });
    expect(await reprobeAutoscalePoolToken(without, planWithPool())).toEqual({
      status: "skipped",
      reason: expect.stringContaining("OPSCREW_CONTROLLER_HCLOUD_TOKEN"),
    });
  });

  it("goes by the id on record, else by app's, and asks nothing without one", async () => {
    const deps = await createTestPhaseDeps({ env: ENV });
    const check = async (onApp?: string) => {
      const { pool, ids } = fakePool({ ok: true });
      const options = { pool, ...(onApp === undefined ? {} : { poolId: onApp }) };
      return { result: await reprobeAutoscalePoolToken(deps, planWithPool(), options), ids };
    };
    const without = await check();
    expect(without.result).toMatchObject({
      status: "skipped",
      reason: expect.stringMatching(/doesn't know the pool's id.*`opscrew provision`/),
    });
    expect(without.ids).toEqual([]);
    const OTHER = "f0e1d2c3b4a5";
    expect(await check(OTHER)).toEqual({
      result: { status: "ok", place: "project" },
      ids: [OTHER],
    });
    await writePoolRecord(deps.paths, POOL_RECORD);
    expect(await check(POOL_ID)).toEqual({
      result: { status: "ok", place: "project" },
      ids: [POOL_ID],
    });
    const differ = await check(OTHER);
    expect(differ.result).toMatchObject({
      status: "error",
      detail: expect.stringContaining(`${POOL_ID} here, and ${OTHER} on app`),
    });
    expect(differ.ids).toEqual([]);
  });

  it("shows in status what the token reaches besides the pool", async () => {
    const deps = await createTestPhaseDeps({ env: ENV });
    // The id comes with the recipe on app: this computer has no record of the pool.
    const recipe = {
      schemaVersion: 1,
      controller: "pool",
      app: "shop",
      environment: "prod",
      poolId: POOL_ID,
      provider: "hetzner",
      location: "nbg1",
      startedHours: true,
      apiPrices: true,
      slots: POOL_RECORD.servers,
    };
    const statusOut = [
      `${CONTROLLERS_MARK}present`,
      `${CONTROLLERS_MARK}crash-loop-hash`,
      "",
      `${CONTROLLERS_MARK}autoscale-hash`,
      "a".repeat(64),
      `${CONTROLLERS_MARK}crash-loop-state`,
      "",
      `${CONTROLLERS_MARK}autoscale-state`,
      JSON.stringify({ armed: true, activeStatelessCopies: [] }),
      `${CONTROLLERS_MARK}autoscale-recipe`,
      JSON.stringify({ cooldownSeconds: 300 }),
      `${CONTROLLERS_MARK}paused-present`,
      "",
      `${CONTROLLERS_MARK}paused`,
      "",
      `${CONTROLLERS_MARK}active-copies`,
      `${CONTROLLERS_MARK}pool-recipe`,
      JSON.stringify(recipe),
      `${CONTROLLERS_MARK}actions`,
      "",
    ].join("\n");

    const wide = fakePool({ ok: false, reason: `${POOL_TOKEN} reads the volume old.` });
    const { lines, controllers } = await controllerStatusReport(
      deps,
      withCreatedCopies(testPlan()),
      statusOut,
      { pool: wide.pool },
    );
    expect(wide.ids).toEqual([POOL_ID]);
    expect(controllers?.poolIsolationAlert).toContain("reads the volume old");
    expect(lines.join("\n")).toContain("Pool token isolation alert:");
    expect(lines.join("\n")).toContain("opscrew rotate");
    expect(JSON.stringify([lines, controllers])).not.toContain(POOL_TOKEN);

    // A provider that is down says nothing about the token: a note, no alert (T10021).
    const down = await controllerStatusReport(deps, withCreatedCopies(testPlan()), statusOut, {
      pool: fakePool(new OpsCrewError("PROVIDER_ERROR", "HTTP 503")).pool,
    });
    expect(down.controllers?.poolIsolationAlert).toBeUndefined();
    expect(down.controllers?.poolIsolationNote).toContain("HTTP 503");
    expect(down.lines.join("\n")).toContain("Pool token isolation: OpsCrew could not check");
    expect(down.lines.join("\n")).not.toContain("alert: OpsCrew");
  });
});
