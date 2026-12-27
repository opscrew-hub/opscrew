import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { resolveProjectPaths } from "@opscrew/core";
import { type DeployPlan, DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { networked, splitPlan } from "../network/__fixtures__/plans";
import { createTestPhaseDeps, fingerprintOf, hostKeyBlob, ownPlan, testPlan } from "../testing";
import {
  elsewhere,
  givenHostKeys,
  HOST_KEY_VARIABLE,
  HostKeyStop,
  readHostKeys,
  withHostKey,
  withMoveHostKeys,
} from "./host-keys";

const APP = fingerprintOf(hostKeyBlob("ssh-ed25519", "app"));
const DATA = fingerprintOf(hostKeyBlob("ssh-ed25519", "data"));
const NEW = fingerprintOf(hostKeyBlob("ssh-ed25519", "new"));

/** The keys as `[server, fingerprint, origin]`, in the order given. */
const listed = (flag?: string, variable?: string) =>
  [...readHostKeys(flag, variable)].map(([server, key]) => [server, key.fingerprint, key.origin]);

describe("readHostKeys", () => {
  it("takes a plain fingerprint for the app's own server, as --host-key always did", () => {
    expect(listed(APP)).toEqual([["app", APP, "flag"]]);
    expect(listed(` ${APP} `)).toEqual([["app", APP, "flag"]]);
    expect(listed(undefined, APP)).toEqual([["app", APP, "variable"]]);
  });

  it("takes a comma-separated list with <server>=SHA256:… for extra servers", () => {
    expect(listed(`${APP}, data=${DATA}`)).toEqual([
      ["app", APP, "flag"],
      ["data", DATA, "flag"],
    ]);
    expect(listed(undefined, `data=${DATA},app=${APP}`)).toEqual([
      ["data", DATA, "variable"],
      ["app", APP, "variable"],
    ]);
  });

  it("is empty without either, and with an empty variable (an unset CI variable)", () => {
    expect(listed()).toEqual([]);
    expect(listed(undefined, "")).toEqual([]);
    expect(listed(undefined, "  ")).toEqual([]);
  });

  it("lets the flag win for a server both name, and keeps the variable's others", () => {
    expect(listed(NEW, `${APP},data=${DATA}`)).toEqual([
      ["app", NEW, "flag"],
      ["data", DATA, "variable"],
    ]);
  });

  it.each([
    ["an empty flag", "", ""],
    ["an empty entry", `${APP},`, ""],
    ["another hash", "MD5:aa:bb", "MD5:aa:bb"],
    ["a short fingerprint", "SHA256:short", "SHA256:short"],
    ["a padded fingerprint", `${APP}=`, `${APP}=`],
    ["a name without a fingerprint", "data=", "data="],
    ["a fingerprint without a name", `=${APP}`, `=${APP}`],
    ["a name that is no server's", `Data_1=${APP}`, `Data_1=${APP}`],
    ["a list separated by spaces", `${APP} data=${DATA}`, `${APP} data=${DATA}`],
  ])("stops on %s, naming the entry and where it was given", (_what, list, entry) => {
    expect(() => readHostKeys(list, undefined)).toThrow(HostKeyStop);
    expect(() => readHostKeys(list, undefined)).toThrow(/^--host-key expects /);
    expect(() => readHostKeys(list, undefined)).toThrow(`The entry "${entry}" is neither.`);
    if (list === "") return;
    expect(() => readHostKeys(undefined, list)).toThrow(/^OPSCREW_HOST_KEY expects /);
    expect(() => readHostKeys(undefined, list)).toThrow(`The entry "${entry}" is neither.`);
  });

  it("checks the variable also when the flag would win", () => {
    expect(() => readHostKeys(APP, "nope")).toThrow("OPSCREW_HOST_KEY expects");
  });

  it.each([
    [`${APP},${NEW}`, "the app's server", NEW],
    [`${APP},app=${NEW}`, "the app's server", `app=${NEW}`],
    [`data=${DATA},data=${DATA}`, "server data", `data=${DATA}`],
  ])("stops on a server given twice (%s)", (list, server, entry) => {
    expect(() => readHostKeys(list, undefined)).toThrow(
      `--host-key gives two fingerprints for ${server}; the second entry is "${entry}".`,
    );
    expect(() => readHostKeys(undefined, list)).toThrow("OPSCREW_HOST_KEY gives two fingerprints");
  });
});

/** What the network's allocation reads of a server the user owns. */
const FACTS = { udpPortsInUse: [], wireguardInterfaces: [] };

/** A phase's dependencies with `plan` on disk, and the job's variable. */
async function setup(plan?: DeployPlan, variable?: string) {
  const deps = await createTestPhaseDeps();
  deps.env[HOST_KEY_VARIABLE] = variable;
  if (plan !== undefined) await writeArtifact("plan", deps.paths.files.plan, plan);
  return deps;
}

/** The message and hint `run` stopped with. */
async function stopOf(run: Promise<unknown>): Promise<{ message: string; hint: string }> {
  const error = await run.catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(HostKeyStop);
  expect(error).toMatchObject({ code: "INVALID_INPUT" });
  return error as { message: string; hint: string };
}

describe("givenHostKeys", () => {
  const ownData = () => networked(splitPlan({ data: "own" }), { data: FACTS }).plan;

  it("stops on a server the plan doesn't have, naming the entry and the app's servers", async () => {
    const deps = await setup(ownData(), `dta=${DATA}`);
    const { message, hint } = await stopOf(givenHostKeys(deps));
    expect(message).toBe(
      `OPSCREW_HOST_KEY has the entry "dta=${DATA}", but the app has no server named dta. OpsCrew did not connect.`,
    );
    expect(hint).toContain("The app's servers are: app, data.");
  });

  it("stops on a server OpsCrew created, for the app's and an extra one", async () => {
    const app = await stopOf(givenHostKeys({ ...(await setup(testPlan())), hostKey: APP }));
    expect(app.message).toContain(
      `--host-key gives the fingerprint ${APP} for the app's server, but OpsCrew created that server and pins its SSH host key itself`,
    );
    const cloud = networked(splitPlan({ data: "cloud" })).plan;
    const extra = await stopOf(givenHostKeys(await setup(cloud, `data=${DATA}`)));
    expect(extra.message).toContain("for server data, but OpsCrew created that server");
    expect(extra.hint).toContain("Take that entry out of OPSCREW_HOST_KEY.");
  });

  it("stops for a second app on a server OpsCrew created for another app", async () => {
    const plan = ownPlan({ deployed: true });
    const shared = DeployPlanSchema.parse({
      ...plan,
      target: { ...plan.target, shares: { app: "first", provider: "hetzner" } },
    });
    const { message } = await stopOf(givenHostKeys(await setup(undefined, APP), { plan: shared }));
    expect(message).toContain("OpsCrew created that server");
  });

  it("takes the key of a server being connected to now, before the plan has it", async () => {
    const deps = await setup(testPlan(), APP);
    expect((await givenHostKeys(deps, { connecting: "app" })).get("app")?.fingerprint).toBe(APP);
  });

  it("knows only the app's server without a plan, and checks no name in a damaged one", async () => {
    expect((await givenHostKeys(await setup(undefined, APP))).size).toBe(1);
    await stopOf(givenHostKeys(await setup(undefined, `data=${DATA}`)));
    const deps = await setup(undefined, `data=${DATA}`);
    await mkdir(dirname(deps.paths.files.plan), { recursive: true });
    await writeFile(deps.paths.files.plan, "servers: [");
    expect((await givenHostKeys(deps)).size).toBe(1);
  });

  it("checks both the flag's and the variable's entries at a command's start", async () => {
    const deps = await setup(ownData(), `data=${DATA}`);
    expect((await withHostKey(deps, undefined)).hostKey).toBeUndefined();
    expect((await withHostKey(deps, `data=${NEW}`)).hostKey).toBe(`data=${NEW}`);
    await stopOf(withHostKey(deps, `other=${NEW}`));
    deps.env[HOST_KEY_VARIABLE] = `other=${NEW}`;
    await stopOf(withHostKey(deps, `data=${DATA}`));
  });
});

describe("withMoveHostKeys", () => {
  it("keeps the flag's app entry for the new server alone, and it wins over the variable's", async () => {
    const { plan } = networked(splitPlan({ app: "own", data: "own" }), {
      app: FACTS,
      data: FACTS,
    });
    const deps = await withMoveHostKeys(
      await setup(plan, `${APP},data=${DATA}`),
      `${NEW},data=${NEW}`,
    );
    expect(deps.hostKey).toBe(`data=${NEW}`);
    expect(deps.env[HOST_KEY_VARIABLE]).toBeUndefined();
  });

  it("keeps the variable for the servers the flag doesn't name, as the variable's", async () => {
    const { plan } = networked(splitPlan({ app: "own", data: "own" }), {
      app: FACTS,
      data: FACTS,
    });
    const start = await setup(plan, `${APP},data=${DATA}`);
    const deps = await withMoveHostKeys(start, NEW);
    expect(deps.hostKey).toBeUndefined();
    expect(deps.env[HOST_KEY_VARIABLE]).toBe(`data=${DATA}`);
    const without = await withMoveHostKeys(start, undefined);
    expect(without.env[HOST_KEY_VARIABLE]).toBe(`${APP},data=${DATA}`);
  });

  it("sends the new server's fingerprint to --host-key while the app's is OpsCrew's", async () => {
    const { hint } = await stopOf(withMoveHostKeys(await setup(testPlan(), NEW), undefined));
    expect(hint).toContain("`opscrew retarget --host-key`");
  });
});

describe("elsewhere", () => {
  it("leaves the given fingerprints out for another environment's servers, never for its own", async () => {
    const deps = { ...(await setup(undefined, APP)), hostKey: NEW };
    const other = resolveProjectPaths(deps.paths.root, { env: deps.env, environment: "staging" });
    const there = elsewhere(deps, other);
    expect(there.paths).toBe(other);
    expect((await givenHostKeys(there)).size).toBe(0);
    expect((await givenHostKeys(elsewhere(deps, deps.paths))).get("app")?.fingerprint).toBe(NEW);
    expect(deps.env[HOST_KEY_VARIABLE]).toBe(APP);
  });
});
