// Feature 122: the host plan that writes the deploy secrets on the app's own server (T12202, FR-12204,
// SC-12203).
import { mkdir, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { type ApplyOptions, type HostPlan, hostPlanHash } from "@opscrew/connector-ssh-host";
import type { ApprovalRequest, RemoteExec } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { ensureDeployKey, recordServerAddress } from "../shared";
import {
  createProject,
  createTestPhaseDeps,
  ScriptedApprovalHandler,
  SERVER_IPV4,
  testPlan,
} from "../testing";
import {
  SERVER_SECRETS_LIMITS,
  type ServerSecretsWrite,
  storeServerSecrets,
} from "./server-secrets";

const plan: DeployPlan = DeployPlanSchema.parse({
  ...testPlan({ domain: "shop.example.com" }),
  environment: { deploySource: { from: "main" }, runner: "server", secrets: "server" },
});
const VALUE = fakeSecret("stripe-live-key");
const TOKEN = fakeSecret("cloudflare-token");
const values = { OPSCREW_APP_ENV: `STRIPE=${VALUE}\n`, OPSCREW_AGENT_TOKEN: TOKEN };

/** A server that keeps the deploy secrets in memory, and what was said and sent. */
async function setup(options: { store?: Record<string, string>; damaged?: boolean } = {}) {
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
  await ensureDeployKey(deps.paths, deps.redactor);
  await recordServerAddress(deps.paths, { ipv4: SERVER_IPV4 });
  const server = { version: "a".repeat(16), secrets: options.store };
  const commands: string[] = [];
  const applied: { plan: HostPlan; sent: Readonly<Record<string, string>> }[] = [];
  const remote = (): RemoteExec =>
    ({
      run: async (command: string, { input = "" }: { input?: string } = {}) => {
        commands.push(command);
        const { secrets } = server;
        if (options.damaged === true) return { exitCode: 0, stdout: "state=damaged\n", stderr: "" };
        if (secrets === undefined) return { exitCode: 0, stdout: "state=none\n", stderr: "" };
        const given = Object.fromEntries(
          input
            .split("\n")
            .filter(Boolean)
            .map((line) => line.split(" ")),
        );
        const names = Object.keys(secrets);
        const same = names.filter(
          (name) => given[name] === Buffer.from(secrets[name] ?? "").toString("base64"),
        );
        const lines = [
          "state=whole",
          `version=${server.version}`,
          ...names.map((name) => `name=${name}`),
          ...same.map((name) => `same=${name}`),
        ];
        return { exitCode: 0, stdout: `${lines.join("\n")}\n`, stderr: "" };
      },
    }) as unknown as RemoteExec;
  const apply = async (_remote: RemoteExec, hostPlan: HostPlan, opts: ApplyOptions) => {
    const params = hostPlan.steps[0]?.params as { version: string; keep: string };
    const sent = opts.secrets?.deploySecrets ?? {};
    applied.push({ plan: hostPlan, sent });
    const kept = params.keep.split(" ").filter(Boolean);
    server.secrets = {
      ...Object.fromEntries(kept.map((name) => [name, server.secrets?.[name] ?? ""])),
      ...sent,
    };
    server.version = params.version;
    return { applied: ["deploy-secrets" as const], skipped: [], stillRegistered: [], notes: [] };
  };
  let seed = 0;
  const store = (write: Partial<ServerSecretsWrite> = {}) =>
    storeServerSecrets(deps, plan, {
      values,
      remove: "others",
      command: "opscrew provision",
      phase: "provision",
      services: { remote, randomBytes: (size) => new Uint8Array(size).fill(++seed) },
      apply: apply as never,
      ...write,
    });
  return { deps, store, server, approvals, answer, applied, commands };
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
    expect(server).toEqual({ version: result.version, secrets: values });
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
});
