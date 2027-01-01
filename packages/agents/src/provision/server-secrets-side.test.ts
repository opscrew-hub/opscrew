// #774: the deploy secrets of each server while the app moves from one to the other (T12209, D12, D13).
import { mkdir } from "node:fs/promises";
import { OpsCrewError } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { keepStoreVersion, keptStoreVersions } from "../shared/secret-dates";
import { deploySecretsDrift } from "../status/server-secrets";
import {
  createTestPhaseDeps,
  FakeSecretStore,
  FIRST_STORE_VERSION,
  ScriptedRunner,
  storeServerSecrets,
  testPlan,
  withServerSecrets,
} from "../testing";
import {
  lookAtServerSecrets,
  requireStoreToMove,
  type ServerSecretsServices,
  settleStoreMove,
  startStoreMove,
} from "./server-secrets";

const plan = withServerSecrets(testPlan({ domain: "shop.example.com" }));
const values = {
  OPSCREW_APP_ENV: `STRIPE=${fakeSecret("stripe-live-key", "side")}\n`,
  OPSCREW_AGENT_TOKEN: fakeSecret("github-token", "side-agent"),
};

/** The server the app leaves, whose store this computer wrote, and the new one without any. */
async function world() {
  const branch: { pipeline?: string | undefined; unread?: true } = {
    pipeline: "cd .deploy-secrets",
  };
  const runner = new ScriptedRunner((_command, args) => {
    const said = (stdout: string, exitCode = 0) => ({ exitCode, stdout, stderr: "" });
    if (args.includes("fetch")) return said("", branch.unread === true ? 1 : 0);
    if (args.includes("rev-parse")) return said("c".repeat(40));
    if (args.includes("show")) {
      return branch.pipeline !== undefined && String(args.at(-1)).endsWith(plan.cicd.workflowPath)
        ? said(branch.pipeline)
        : said("", 1);
    }
    return said("");
  });
  const deps = await createTestPhaseDeps({ runner });
  await mkdir(deps.paths.files.plansDir, { recursive: true });
  const old = new FakeSecretStore({ ...values });
  const next = new FakeSecretStore();
  await old.reach(deps);
  const onNew: ServerSecretsServices = { ...next.services, newServer: next.remote() };
  const write = (services: ServerSecretsServices, change = {}) =>
    storeServerSecrets(deps, plan, {
      values: { ...values, ...change },
      remove: "others",
      command: "opscrew retarget",
      phase: "retarget",
      services,
    });
  const ready = (unknown: string[] = []) =>
    requireStoreToMove(deps, plan, { unknown, defaultBranch: "main", services: old.services });
  const look = (services: ServerSecretsServices) => lookAtServerSecrets(deps, plan, services);
  return { deps, branch, old, next, onNew, write, ready, look };
}

const refusal = async (work: Promise<unknown>): Promise<OpsCrewError> => {
  const error = await work.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(OpsCrewError);
  expect((error as OpsCrewError).code).toBe("PHASE_PRECONDITION");
  expect((error as OpsCrewError).message).toContain("Nothing was changed.");
  return error as OpsCrewError;
};

describe("a store per side of a move (#774, D12)", () => {
  it("writes the new server's through the shell it is given and leaves the old one's", async () => {
    const { deps, old, next, onNew, write, look } = await world();
    const { version } = await write(onNew);
    expect(next.secrets).toEqual(values);
    expect(old.applied).toEqual([]);
    expect(await keptStoreVersions(deps.paths)).toEqual([version, FIRST_STORE_VERSION]);
    // Each is this computer's own, for `status` and for the next write.
    expect((await look(onNew)).ours).toBe(true);
    expect((await look(old.services)).ours).toBe(true);
    expect(await deploySecretsDrift(deps, plan, old.services, [])).toEqual([]);
    await write(onNew, { OPSCREW_APP_ENV: "" });
    expect((await look(old.services)).ours).toBe(true);
    await settleStoreMove(deps, "old");
    expect(await keptStoreVersions(deps.paths)).toEqual([FIRST_STORE_VERSION]);
    expect((await look(old.services)).ours).toBe(true);
  });

  it("knows its own write that was cut off before its version was kept", async () => {
    const { deps, next, onNew, write, look } = await world();
    const apply = next.apply;
    const host = onNew.host as NonNullable<typeof onNew.host>;
    const cut: ServerSecretsServices = {
      ...onNew,
      host: {
        ...host,
        apply: async (...args) => {
          await apply(...args);
          throw new Error("The connection broke.");
        },
      },
    };
    await expect(write(cut)).rejects.toThrow("broke");
    expect(next.secrets).toEqual(values);
    expect(await keptStoreVersions(deps.paths)).toEqual([FIRST_STORE_VERSION]);
    expect((await look(onNew)).ours).toBe(true);
    expect((await write(onNew)).applied).toBe(false);
    expect(await keptStoreVersions(deps.paths)).toEqual([next.version, FIRST_STORE_VERSION]);
  });
});

describe("what a move needs of the store before it starts (#774, D13)", () => {
  it("takes a whole set of this computer's that a deploy and the deploy branch read", async () => {
    const { deps, ready } = await world();
    const look = await ready(["OPSCREW_GAME_AGENT_TOKEN"]);
    expect(look?.version).toBe(FIRST_STORE_VERSION);
    expect(
      await requireStoreToMove(deps, testPlan(), { unknown: [], defaultBranch: "main" }),
    ).toBeUndefined();
  });

  it("stops before any change with what is missing and the way on", async () => {
    type World = Awaited<ReturnType<typeof world>>;
    const cases: [change: (w: World) => unknown, why: RegExp, hint: RegExp, unknown?: string[]][] =
      [
        [({ old }) => Object.assign(old, { secrets: undefined }), /no deploy secrets/, /provision/],
        [({ old }) => Object.assign(old, { damaged: true }), /damaged/, /provision/],
        [({ old }) => Object.assign(old, { version: "z".repeat(16) }), /something else/, /restore/],
        [() => {}, /OPSCREW_AGENT_TOKEN/, /values set/, ["OPSCREW_AGENT_TOKEN"]],
        [({ old }) => Object.assign(old, { used: undefined }), /No deploy has read/, /deploy pass/],
        [({ branch }) => Object.assign(branch, { unread: true }), /couldn't read/, /git fetch/],
        [({ branch }) => Object.assign(branch, { pipeline: "secrets.X" }), /doesn't read/, /merge/],
        [({ branch }) => Object.assign(branch, { pipeline: undefined }), /doesn't read/, /merge/],
      ];
    for (const [change, why, hint, unknown] of cases) {
      const w = await world();
      change(w);
      const error = await refusal(w.ready(unknown));
      expect(error.message).toMatch(why);
      expect(error.hint).toMatch(hint);
    }
  });

  it("starts from the version that is on the server, with nothing left of an earlier move", async () => {
    const { deps, ready } = await world();
    // As an older recovery copy brings it back after an abort.
    const removed = { version: "d".repeat(16), updatedAt: "2026-12-02T10:00:00Z" };
    await keepStoreVersion(deps.paths, removed, { onNewServer: true });
    const look = await ready();
    if (look === undefined) throw new Error("It has a store.");
    await startStoreMove(deps, look);
    expect(await keptStoreVersions(deps.paths)).toEqual([FIRST_STORE_VERSION]);
  });
});
