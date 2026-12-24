// Feature 100 (T10008): what `provision` asks of a pool's credential and its project before it changes
// anything (ADR 0042, amendment of 2026-12-23, points 5, 13 and 16; the pool's id: plan.md, point 13).
import type { PoolResource, RemoteExec } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { writePoolRecord } from "../shared/pool-record";
import { createTestPhaseDeps, testPlan } from "../testing";
import { createdServer, FakeServerPool, POOL_ID, POOL_RECORD } from "../testing/created-servers";
import { withCreatedCopies } from "../testing/on-demand";
import { preparePool, rehearsalError } from "./pool-install";

const TOKEN = fakeSecret("hcloud-token", "pool");
const ENV = { OPSCREW_CONTROLLER_HCLOUD_TOKEN: TOKEN };
const PLAN = withCreatedCopies(testPlan());
const COMMAND = "opscrew provision";

/** What `app` says of the program there: its recipe, as `pool.json` has it, and what it has listed. */
function program(
  o: { poolId?: string; provider?: string; location?: string; names?: string[] } = {},
): string {
  const recipe = {
    schemaVersion: 1,
    controller: "pool",
    app: "shop",
    environment: "prod",
    poolId: o.poolId ?? POOL_ID,
    provider: o.provider ?? "hetzner",
    location: o.location ?? "nbg1",
    startedHours: true,
    apiPrices: true,
    slots: (o.names ?? ["web-9", "job-9"]).map((name) => ({
      name,
      serverType: "cx23",
      hourlyPrice: { amount: 0.01, currency: "EUR" },
    })),
  };
  return [
    "==opscrew-pool:program",
    "yes",
    "==opscrew-pool:recipe",
    JSON.stringify(recipe),
    "==opscrew-pool:slots",
    "slots 1 2 - 1766484000",
    "web-9 ready 41 used 1766484000 1766484000 - 0",
    "end",
    "==opscrew-pool:end",
    "",
  ].join("\n");
}
const NOTHING =
  "==opscrew-pool:program\n==opscrew-pool:recipe\n==opscrew-pool:slots\n==opscrew-pool:end\n";
/** Another pool's id. */
const OTHER = "f0e1d2c3b4a5";

async function prepare(
  o: {
    env?: Record<string, string>;
    /** What the project has with the id {@link POOL_ID}. */
    resources?: readonly PoolResource[];
    pool?: FakeServerPool;
    /** What `app` answers; null while it can't be reached, undefined while there is none. */
    app?: string | null;
    record?: boolean;
  } = {},
) {
  const deps = await createTestPhaseDeps({ env: o.env ?? ENV });
  if (o.record === true) await writePoolRecord(deps.paths, POOL_RECORD);
  const pool = o.pool ?? new FakeServerPool(o.resources ?? []);
  const { app } = o;
  const remote: RemoteExec | undefined =
    app === undefined
      ? undefined
      : {
          host: "203.0.113.10",
          run: async () =>
            app === null
              ? { exitCode: 255, stdout: "", stderr: "ssh: Connection refused" }
              : { exitCode: 0, stdout: app, stderr: "" },
        };
  const result = await preparePool(deps, {
    plan: PLAN,
    command: COMMAND,
    remote: async () => remote,
    pool: pool.open,
  }).then(
    (prepared) => ({ prepared, error: undefined }),
    (error: unknown) => ({ prepared: undefined, error: error as OpsCrewError }),
  );
  return { ...result, pool, deps, said: deps.reporter.text() };
}

describe("preparing an app's pool", () => {
  it("has the credential checked and the pool's project seen empty, and changes nothing", async () => {
    const { prepared, error, pool, deps } = await prepare();
    expect(error).toBeUndefined();
    expect(JSON.parse(prepared?.credential ?? "")).toEqual(ENV);
    expect([pool.lists, pool.deleted]).toEqual([1, []]);
    const audit = JSON.stringify(deps.audit.entries);
    expect(audit).toContain("check that the on-demand pool's credential reaches the pool alone");
    expect(audit).not.toContain(TOKEN);
  });

  it("is nothing for an app without a pool", async () => {
    const deps = await createTestPhaseDeps({ env: {} });
    expect(
      await preparePool(deps, {
        plan: testPlan(),
        command: COMMAND,
        remote: async () => undefined,
      }),
    ).toBeUndefined();
  });

  it("says how to make the credential while no server has one", async () => {
    for (const app of [undefined, NOTHING, null]) {
      const { error, pool } = await prepare({ env: {}, app });
      expect(error).toMatchObject({
        code: "CREDENTIALS_MISSING",
        message: expect.stringMatching(/token of their own at Hetzner Cloud.*Nothing was changed/),
        hint: expect.stringMatching(
          /project.*for them alone.*create and delete servers.*OPSCREW_CONTROLLER_HCLOUD_TOKEN.*opscrew provision/s,
        ),
      });
      expect(pool.lists).toBe(0);
    }
  });

  it("goes on without the credential when app has it for this very pool, and says so", async () => {
    const { prepared, error, said, pool } = await prepare({ env: {}, app: program() });
    expect(error).toBeUndefined();
    expect(prepared).toMatchObject({ credential: undefined });
    expect(said).toContain("OPSCREW_CONTROLLER_HCLOUD_TOKEN");
    expect(pool.lists).toBe(0);
    // Its credential goes with a pool that leaves its place, or a server of it that does.
    for (const other of [{ location: "fsn1" }, { names: ["web-9", "web-8"] }]) {
      expect((await prepare({ env: {}, app: program(other) })).error?.code).toBe(
        "CREDENTIALS_MISSING",
      );
    }
  });

  it("refuses a credential that reaches more than the pool, in the provider's words", async () => {
    const pool = new FakeServerPool([]);
    pool.probed = { ok: false, reason: `Token ${TOKEN} reads the server db.` };
    const { error } = await prepare({ pool });
    expect(error).toMatchObject({ code: "PHASE_PRECONDITION" });
    expect(error?.message).toMatch(/reads the server db\. Nothing was changed\./);
    expect(error?.message).not.toContain(TOKEN);
    expect(pool.lists).toBe(0);
  });

  it("passes on that the provider can't be asked", async () => {
    const pool = new FakeServerPool([]);
    pool.onList = () => {
      throw new OpsCrewError("PROVIDER_ERROR", "HTTP 503", { hint: "Try again in a minute." });
    };
    expect((await prepare({ pool })).error).toMatchObject({
      code: "PROVIDER_ERROR",
      message: expect.stringMatching(/HTTP 503\. Nothing was changed\./),
      hint: "Try again in a minute.",
    });
  });

  it("goes by the id on this computer's record, else by app's, else by a new one", async () => {
    const own = createdServer("web-9", 41);
    // With the record, whatever became of app: lost, silent, or made anew without the program.
    for (const app of [undefined, null, NOTHING, program()]) {
      const { prepared, error } = await prepare({ app, resources: own, record: true });
      expect(error).toBeUndefined();
      expect(prepared).toMatchObject({ poolId: POOL_ID, listed: own });
    }
    const theirs = new FakeServerPool(own);
    theirs.poolId = OTHER;
    const app = program({ poolId: OTHER });
    expect((await prepare({ app, pool: theirs })).prepared?.poolId).toBe(OTHER);
    expect((await prepare({ env: {}, app })).prepared).toMatchObject({ poolId: OTHER });

    const fresh = await prepare();
    expect(fresh.prepared?.poolId).toMatch(/^[0-9a-f]{12}$/);
    expect(fresh.prepared?.listed).toEqual([]);
    expect(fresh.pool.opened).toEqual([fresh.prepared?.poolId]);
  });

  it("stops when the two have different ids, before it asks the provider", async () => {
    const envs: Record<string, string>[] = [ENV, {}];
    for (const env of envs) {
      const { error, pool } = await prepare({ env, record: true, app: program({ poolId: OTHER }) });
      expect(error).toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringMatching(new RegExp(`${POOL_ID} here, and ${OTHER} on app`)),
        hint: expect.stringMatching(/other computer.*delete \.opscrew\/pool\.json/s),
      });
      expect(pool.opened).toEqual([]);
    }
  });

  // Two projects whose app and environment have the same names have the same labels: the program of
  // each would take the other's servers for its own.
  it("refuses servers with this app's names and labels but without its id, and names them", async () => {
    for (const o of [{}, { app: NOTHING }, { app: program(), record: true }]) {
      const pool = new FakeServerPool([]);
      pool.others = createdServer("web-9", 41);
      const { error } = await prepare({ ...o, pool });
      expect(error).toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringMatching(
          /server web-9 \(id 41\), address web-9 \(id 42\).*shop \(prod\).*Nothing was changed/s,
        ),
        hint: expect.stringMatching(/delete them yourself.*project of its own/s),
      });
      expect(pool.deleted).toEqual([]);
    }
  });

  it("says that app couldn't be asked when nothing here knows the pool's id", async () => {
    const { error } = await prepare({ resources: createdServer("web-9", 41), app: null });
    expect(error).toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringMatching(
        /web-9 \(id 41\).*couldn't ask app.*Connection refused.*Nothing was changed/s,
      ),
    });
    expect((await prepare({ app: null })).error).toBeUndefined();
  });
});

describe("a failed try of a server on demand", () => {
  const failed = (message: string) =>
    rehearsalError(new OpsCrewError("COMMAND_FAILED", message, { hint: "Generic." }), {
      plan: PLAN,
      names: ["web-9"],
      command: COMMAND,
    });

  it("names the server, its cost and how to delete it by hand, whatever broke off", () => {
    const error = failed("OpsCrew stopped while trying a server on demand for shop: it was cut.");
    expect(error.message).toContain("it was cut.");
    expect(error.hint).toMatch(/web-9.*at most €7\.44 for a whole month/s);
    expect(error.hint).toMatch(/app deletes it.*every minute/s);
    expect(error.hint).toContain("https://console.hetzner.cloud");
    expect(error.hint).toContain("`opscrew provision`");
  });

  it("says no more than what to do next once nothing is left, or nothing was made", () => {
    for (const message of [
      "The try of a server on demand failed, so scaling isn't on. Nothing of it is left at your provider. The app didn't start on web-9",
      "No server was tried: a deploy, a snapshot or another command is at work on app. Run this again in a few minutes",
    ]) {
      const { hint } = failed(message);
      expect(hint).toContain("`opscrew provision`");
      expect(hint).not.toContain("whole month");
    }
  });

  it("says what a server costs that still comes after its create got no answer", () => {
    const listed =
      "The try of a server on demand failed, so scaling isn't on. Your provider lists nothing of it now, and app looks again every minute. No server could be made for web-9: ";
    expect(failed(`${listed}no answer (HTTP 504)`).hint).toMatch(
      /If Hetzner Cloud still makes web-9, it costs money, at most €7\.44 for a whole month.*alert.*`opscrew provision` deletes it/s,
    );
    // Whoever may not make a server gets none later either.
    const refused = failed(`${listed}it may not (HTTP 403)`).hint;
    expect(refused).toContain("can only read");
    expect(refused).not.toContain("still makes");
  });

  it("points at a token that can only read, which no check before this one sees", () => {
    const { hint } = failed(
      "The try of a server on demand failed, so scaling isn't on. Nothing of it is left at your provider. Hetzner refused it (HTTP 403, forbidden)",
    );
    expect(hint).toMatch(/only read.*OPSCREW_CONTROLLER_HCLOUD_TOKEN.*`opscrew provision`/s);
  });
});
