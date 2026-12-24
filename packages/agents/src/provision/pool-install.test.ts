// Feature 100 (T10008): what `provision` asks of a pool's credential and its project before it changes
// anything (ADR 0042, amendment of 2026-12-23, points 5, 13 and 16).
import type { PoolResource, RemoteExec } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { writePoolRecord } from "../shared/pool-record";
import { createTestPhaseDeps, testPlan } from "../testing";
import { createdServer, FakeServerPool, POOL_RECORD } from "../testing/created-servers";
import { withCreatedCopies } from "../testing/on-demand";
import { preparePool, rehearsalError } from "./pool-install";

const TOKEN = fakeSecret("hcloud-token", "pool");
const ENV = { OPSCREW_CONTROLLER_HCLOUD_TOKEN: TOKEN };
const PLAN = withCreatedCopies(testPlan());
const COMMAND = "opscrew provision";

/** A line of `pool.slots` with the server the program listed there. */
const slot = (name: string, id: number, state = "ready") =>
  `${name} ${state} ${id} used 1766484000 1766484000 - 0`;

/**
 * What `app` says of the program there: its recipe, as `pool.json` has it, whether it was ever asked for
 * a server, and what it has listed.
 */
function program(
  place: {
    provider?: string;
    location?: string;
    names?: string[];
    asked?: boolean;
    slots?: string[];
  } = {},
): string {
  const recipe = {
    schemaVersion: 1,
    controller: "pool",
    app: "shop",
    environment: "prod",
    provider: place.provider ?? "hetzner",
    location: place.location ?? "nbg1",
    startedHours: true,
    apiPrices: true,
    slots: (place.names ?? ["web-9", "job-9"]).map((name) => ({
      name,
      serverType: "cx23",
      hourlyPrice: { amount: 0.01, currency: "EUR" },
    })),
  };
  const slots = ["slots 1 2 - 1766484000", ...(place.slots ?? [slot("web-9", 41)]), "end"];
  return [
    "==opscrew-pool:program",
    "yes",
    "==opscrew-pool:recipe",
    JSON.stringify(recipe),
    "==opscrew-pool:asked",
    place.asked === false ? "" : "yes",
    "==opscrew-pool:slots",
    ...slots,
    "==opscrew-pool:end",
    "",
  ].join("\n");
}
const NOTHING =
  "==opscrew-pool:program\n==opscrew-pool:recipe\n==opscrew-pool:asked\n==opscrew-pool:slots\n==opscrew-pool:end\n";

async function prepare(
  o: {
    env?: Record<string, string>;
    resources?: readonly PoolResource[];
    pool?: FakeServerPool;
    /** What `app` answers; null while it can't be reached, undefined while there is none. */
    app?: string | null;
    record?: boolean;
    /** The record says that a plan with the try of a server was applied. */
    tried?: boolean;
  } = {},
) {
  const deps = await createTestPhaseDeps({ env: o.env ?? ENV });
  if (o.record === true || o.tried === true) {
    await writePoolRecord(deps.paths, {
      ...POOL_RECORD,
      ...(o.tried === true ? { tried: true } : {}),
    });
  }
  const asked: string[] = [];
  const pool = o.pool ?? new FakeServerPool(o.resources ?? []);
  const { app } = o;
  const remote: RemoteExec | undefined =
    app === undefined
      ? undefined
      : {
          host: "203.0.113.10",
          run: async (command) => {
            asked.push(command);
            return app === null
              ? { exitCode: 255, stdout: "", stderr: "ssh: Connection refused" }
              : { exitCode: 0, stdout: app, stderr: "" };
          },
        };
  const result = await preparePool(deps, {
    plan: PLAN,
    command: COMMAND,
    remote: async () => remote,
    pool,
  }).then(
    (prepared) => ({ prepared, error: undefined }),
    (error: unknown) => ({ prepared: undefined, error: error as OpsCrewError }),
  );
  return { ...result, pool, asked, deps, said: deps.reporter.text() };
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

  // Two projects whose app and environment have the same names have the same labels: the program of
  // each would take the other's servers for its own.
  it("refuses servers with this app's labels that nothing here knows of, and names them", async () => {
    const resources = createdServer("web-9", 41);
    for (const app of [undefined, NOTHING]) {
      const { error, pool } = await prepare({ app, resources });
      expect(error).toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringMatching(
          /server web-9 \(cx23, nbg1, id 41\) and address of web-9 \(id 42\).*shop \(prod\).*Nothing was changed/s,
        ),
        hint: expect.stringMatching(/same name.*project of its own.*delete them/s),
      });
      expect(pool.deleted).toEqual([]);
    }
  });

  // The names are on record, and the program lists the project every minute, long before the first server
  // is asked for: a server that turns up in between is another project's.
  it("never takes a server for this app's because the plan has its name", async () => {
    const resources = createdServer("web-9", 41);
    for (const app of [undefined, NOTHING, program({ asked: false })]) {
      const { error, pool } = await prepare({ app, resources, record: true });
      expect(error).toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringContaining("server web-9 (cx23, nbg1, id 41)"),
      });
      expect(pool.deleted).toEqual([]);
    }
  });

  // `app` was lost and is made anew: nothing there knows its servers any more, and they cost money.
  it("goes on with those from before app was made anew, once this computer tried one", async () => {
    const resources = createdServer("web-9", 41);
    for (const app of [undefined, null, NOTHING, program({ asked: false })]) {
      const { prepared, error } = await prepare({ app, resources, tried: true });
      expect(error).toBeUndefined();
      expect(prepared?.earlier).toMatch(/^server web-9 \(cx23, nbg1, id 41\) and address/);
    }
    // Without the token here, by what the program on app has listed.
    const app = program({ asked: false });
    expect((await prepare({ env: {}, app, tried: true })).prepared?.earlier).toBe(
      "server web-9 (id 41)",
    );
    expect((await prepare({ env: {}, app, record: true })).error).toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("server web-9 (id 41)"),
    });
    // The program knows its own.
    expect((await prepare({ app: program(), resources })).prepared).not.toHaveProperty("earlier");
    // A name that this computer never had is another project's in any case.
    const other = await prepare({ resources: createdServer("web-7", 61), tried: true });
    expect(other.error?.message).toContain("server web-7 (cx23, nbg1, id 61)");
  });

  it("changes nothing while the program's record of its servers can't be read", async () => {
    const resources = createdServer("web-9", 41);
    const app = program().replace("end\n", "");
    expect((await prepare({ resources, app, tried: true })).error).toMatchObject({
      code: "COMMAND_FAILED",
      message: expect.stringMatching(/web-9.*can't be read.*Nothing was changed/s),
    });
    // A server on its way has no id yet.
    const slots = ["web-9 unsure - new 1766484000 1766484000 1766484300 1"];
    expect((await prepare({ resources, app: program({ slots }) })).error).toBeUndefined();
  });

  it("goes on with the servers that the program on app made, and names any other by its id", async () => {
    const own = createdServer("web-9", 41);
    expect((await prepare({ resources: own, app: program() })).error).toBeUndefined();
    const resources = [...own, ...createdServer("job-9", 51)];
    const { error } = await prepare({ resources, app: program(), record: true });
    expect(error).toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("server job-9 (cx23, nbg1, id 51)"),
    });
    expect(error?.message).not.toContain("web-9");
    // Not when that program is for another place.
    const elsewhere = await prepare({ resources: own, app: program({ provider: "contabo" }) });
    expect(elsewhere.error?.code).toBe("PHASE_PRECONDITION");
  });

  it("says that app couldn't be asked rather than call its servers another project's", async () => {
    const { error } = await prepare({ resources: createdServer("web-9", 41), app: null });
    expect(error).toMatchObject({
      code: "COMMAND_FAILED",
      message: expect.stringMatching(/web-9.*app couldn't be asked.*Nothing was changed/s),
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

  it("points at a token that can only read, which no check before this one sees", () => {
    const { hint } = failed(
      "The try of a server on demand failed, so scaling isn't on. Nothing of it is left at your provider. Hetzner refused it (HTTP 403, forbidden)",
    );
    expect(hint).toMatch(/only read.*OPSCREW_CONTROLLER_HCLOUD_TOKEN.*`opscrew provision`/s);
  });
});
