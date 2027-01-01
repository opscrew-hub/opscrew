// Feature 122: the host plan that writes the deploy secrets on the app's own server (T12202, FR-12204,
// SC-12203).
import { mkdir, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { hostPlanHash } from "@opscrew/connector-ssh-host";
import type { ApprovalRequest } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { keptStoreVersion } from "../shared/secret-dates";
import {
  createProject,
  createTestPhaseDeps,
  FakeSecretStore,
  FIRST_STORE_VERSION,
  ScriptedApprovalHandler,
  testPlan,
  withServerSecrets,
} from "../testing";
import {
  acceptServerSecrets,
  approveServerSecrets,
  lookAtServerSecrets,
  SERVER_SECRETS_LIMITS,
  type ServerSecretsWrite,
  storeServerSecrets,
} from "./server-secrets";

const plan = withServerSecrets(testPlan({ domain: "shop.example.com" }));
const VALUE = fakeSecret("stripe-live-key");
const TOKEN = fakeSecret("cloudflare-token");
const values = { OPSCREW_APP_ENV: `STRIPE=${VALUE}\n`, OPSCREW_AGENT_TOKEN: TOKEN };

/** A server that keeps the deploy secrets in memory, and what was said and sent. */
async function setup(
  options: { store?: Record<string, string>; damaged?: boolean; byOther?: true } = {},
) {
  const { root } = await createProject(plan);
  const approvals: ApprovalRequest[] = [];
  const answer = { approve: true };
  const deps = await createTestPhaseDeps({
    root,
    approvalHandler: new ScriptedApprovalHandler((request) => {
      approvals.push(request);
      return answer.approve;
    }),
  });
  await mkdir(deps.paths.files.plansDir, { recursive: true });
  const server = new FakeSecretStore(options.store);
  server.damaged = options.damaged === true;
  await server.reach(deps, options);
  const { services, applied, commands } = server;
  const write: ServerSecretsWrite = {
    values,
    remove: "others",
    command: "opscrew provision",
    phase: "provision",
    services,
  };
  const store = (change: Partial<ServerSecretsWrite> = {}) =>
    storeServerSecrets(deps, plan, { ...write, ...change });
  const approve = (change: Partial<ServerSecretsWrite> = {}) =>
    approveServerSecrets(deps, plan, { ...write, ...change });
  const look = () => lookAtServerSecrets(deps, plan, services);
  return { deps, store, approve, look, server, approvals, answer, applied, commands };
}

const errorOf = async (work: Promise<unknown>): Promise<OpsCrewError> => {
  const error = await work.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(OpsCrewError);
  return error as OpsCrewError;
};

describe("the deploy secrets are written on the app's server (122, FR-12204)", () => {
  it("shows the names and the limits, asks for the plan's hash and sends the values only then", async () => {
    const { store, approvals, applied, server } = await setup();
    const result = await store();
    expect(result.applied).toBe(true);
    expect(approvals).toHaveLength(1);
    expect(approvals[0]?.planHash).toBe(hostPlanHash(result.plan));
    expect(approvals[0]?.details).toContain("new: OPSCREW_AGENT_TOKEN, OPSCREW_APP_ENV");
    for (const limit of SERVER_SECRETS_LIMITS) expect(approvals[0]?.details).toContain(limit);
    expect(applied[0]?.sent).toEqual(values);
    expect(server).toMatchObject({ version: result.version, secrets: values });
  });

  it("puts no value in the approval, the plan's file, the audit log, a command or the output", async () => {
    const { deps, store, approvals, commands } = await setup();
    const result = await store();
    const files: string[] = [];
    const dir = deps.paths.files.plansDir;
    for (const name of await readdir(dir)) files.push(await readFile(join(dir, name), "utf8"));
    expect(files).not.toEqual([]);
    const audited = deps.audit.entries;
    expect(audited).not.toEqual([]);
    const said = deps.reporter.lines;
    const seen = [JSON.stringify([approvals, said, audited, commands, result]), ...files].join(
      "\n",
    );
    expect(seen).toContain("OPSCREW_APP_ENV");
    for (const value of [VALUE, TOKEN, ...Object.values(values)]) {
      expect(seen).not.toContain(value);
      expect(seen).not.toContain(Buffer.from(value).toString("base64"));
    }
  });

  it("changes some of them and keeps the rest, or removes what it is told to", async () => {
    const before = { ...values, OPSCREW_BASIC_AUTH: "ana:x" };
    const { store, server, applied } = await setup({ store: before });
    const next = { OPSCREW_APP_ENV: "STRIPE=\n" };
    await store({ values: next, remove: [] });
    expect(applied[0]?.sent).toEqual(next);
    expect(server.secrets).toEqual({ ...before, ...next });
    await store({ values: {}, remove: ["OPSCREW_BASIC_AUTH"] });
    expect(applied[1]?.sent).toEqual({});
    expect(server.secrets).toEqual({ OPSCREW_AGENT_TOKEN: TOKEN, ...next });
  });

  it("asks nothing when the server has them already, and names the store's version", async () => {
    const { store, approvals, server } = await setup({ store: values });
    const result = await store();
    expect(result).toMatchObject({ applied: false, version: server.version });
    expect(approvals).toEqual([]);
  });

  it("keeps the plan's hash from --plan-only to --approve, and takes a new id after it is applied", async () => {
    const { store, approvals, answer, server } = await setup();
    const shown = await store({ planOnly: true });
    expect(shown.applied).toBe(false);
    expect(server.secrets).toBeUndefined();
    answer.approve = false;
    expect((await errorOf(store())).code).toBe("APPROVAL_REFUSED");
    expect(server.secrets).toBeUndefined();
    answer.approve = true;
    const done = await store();
    expect(approvals.map(({ planHash }) => planHash)).toEqual([shown.hash, shown.hash]);
    expect(done.version).toBe(shown.version);
    const again = await store({ values: { ...values, OPSCREW_APP_ENV: "" } });
    expect(again.version).not.toBe(done.version);
  });

  it("doesn't change only some of a set that isn't whole", async () => {
    for (const options of [{}, { damaged: true }]) {
      const { store, approvals } = await setup(options);
      const error = await errorOf(store({ remove: [] }));
      expect(error.code).toBe("PHASE_PRECONDITION");
      expect(error.hint).toContain("opscrew provision");
      expect(approvals).toEqual([]);
    }
  });

  it("has both writes of a rotation approved before the first one is made", async () => {
    const { approve, approvals, applied, server, store } = await setup({ store: values });
    const both = { ...values, OPSCREW_APP_ENV: "TOKEN=new,old\n" };
    const narrow = { ...both, OPSCREW_APP_ENV: "TOKEN=new\n" };
    const { first, second } = await approve({ values: both, remove: [], afterwards: narrow });
    expect(approvals.map(({ planHash }) => planHash)).toEqual([first.hash, second?.hash]);
    expect(applied).toEqual([]);
    await first.write();
    expect(server.secrets).toEqual(both);
    await second?.write();
    expect(server.secrets).toEqual(narrow);
    expect(applied.map(({ sent }) => Object.keys(sent))).toEqual([
      ["OPSCREW_APP_ENV"],
      ["OPSCREW_APP_ENV"],
    ]);
    // Cut in between: what is there is still this computer's own.
    await (await approve({ values: both, remove: [], afterwards: narrow })).first.write();
    await store({ values: narrow, remove: [] });
    expect(server.secrets).toEqual(narrow);
  });

  it("keeps a secret it has no value of, when it is told to", async () => {
    const { store, server } = await setup({ store: values });
    await store({ values: { OPSCREW_APP_ENV: "" }, keep: ["OPSCREW_AGENT_TOKEN"] });
    expect(server.secrets).toEqual({ OPSCREW_APP_ENV: "", OPSCREW_AGENT_TOKEN: TOKEN });
  });

  it("stops over a set that something else wrote, unless the user said that it may (FR-12209)", async () => {
    const next = { ...values, OPSCREW_APP_ENV: "" };
    const { deps, store, look, server, approvals } = await setup({ store: values, byOther: true });
    const error = await errorOf(store({ values: next }));
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain("older");
    expect(approvals).toEqual([]);
    const found = await look();
    expect(found.ours).toBe(false);
    await acceptServerSecrets(deps, found.look);
    const { version } = await store({ values: next });
    expect(server.secrets).toEqual(next);
    expect(await keptStoreVersion(deps.paths)).toBe(version);
    expect((await look()).ours).toBe(true);
    // Once more by another computer: that yes was for the set before.
    server.version = "z".repeat(16);
    expect((await errorOf(store())).code).toBe("PHASE_PRECONDITION");
  });

  it("takes another computer's set as its own when it has the same values", async () => {
    const { deps, store, look } = await setup({ store: values, byOther: true });
    expect((await store()).applied).toBe(false);
    expect(await keptStoreVersion(deps.paths)).toBe(FIRST_STORE_VERSION);
    expect((await look()).ours).toBe(true);
  });
});
