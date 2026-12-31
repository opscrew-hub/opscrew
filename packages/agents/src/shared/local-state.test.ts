import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { PortainerClient } from "@opscrew/connector-portainer";
import type { ApprovalRecord, CommandRunner } from "@opscrew/contracts";
import { generateAgeIdentity, Redactor, sha256Hex } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { type DeployPlan, writeArtifact } from "@opscrew/plan-schema";
import { afterAll, describe, expect, it } from "vitest";
import type { PhaseDeps } from "../context";
import { readLogs } from "../logs/read";
import { FAKE_SOPS, FakeSops } from "../secrets/__fixtures__/fake-sops";
import { provisionedFiles, writeRepositoryFiles } from "../secrets/__fixtures__/world";
import { refreshRecoveryCopy } from "../secrets/copy";
import { localPath } from "../secrets/files";
import { restoreRecoveryCopy } from "../secrets/restore";
import { readResources } from "../status/resources";
import {
  ED25519_FINGERPRINT,
  fakeCertificate,
  MemoryReporter,
  OWN_IPV4,
  ownPlan,
  ownRunner,
  placeholderKey,
  portainerPlan,
  ScriptedApprovalHandler,
} from "../testing";
import { buildPhaseDeps } from "./phase-deps";

const made: string[] = [];
afterAll(async () => {
  for (const dir of made) await rm(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
    cwd,
    stdio: "pipe",
  });

/** A clone of someone else's repository that commits `plan` and the local state `state`. */
async function clone(plan: DeployPlan, state: Record<string, unknown>) {
  const base = await mkdtemp(join(tmpdir(), "opscrew-local-state-"));
  made.push(base);
  const theirs = join(base, "theirs");
  await mkdir(join(theirs, ".opscrew"), { recursive: true });
  git(theirs, "init", "-q");
  await writeArtifact("plan", join(theirs, "opscrew", "plan.yaml"), plan);
  for (const [name, value] of Object.entries(state)) {
    const text = typeof value === "string" ? value : JSON.stringify(value);
    await writeFile(join(theirs, ".opscrew", name), text);
  }
  git(theirs, "add", "-f", ".");
  git(theirs, "commit", "-q", "-m", "app");
  git(base, "clone", "-q", theirs, "mine");
  const user = join(base, "user");
  await placeholderKey(user);
  return { root: join(base, "mine"), user };
}

/** What a command of the user's did in the clone, whose every question is answered "no". */
async function runIn(
  where: { root: string; user: string },
  act: (deps: PhaseDeps) => Promise<unknown>,
  options: { env?: Record<string, string>; runner?: CommandRunner } = {},
) {
  const own = ownRunner();
  const asked = new ScriptedApprovalHandler(() => false);
  const home = join(where.user, ".opscrew");
  const stop = await (async () => {
    const deps = buildPhaseDeps({
      root: where.root,
      env: { HOME: where.user, OPSCREW_HOME: home, ...options.env },
      reporter: new MemoryReporter(),
      redactor: new Redactor(),
      approvalHandler: asked,
      runner: options.runner ?? own,
      fetch: async () => new Response("{}"),
      clock: { now: () => new Date("2026-12-26T12:00:00.000Z") },
      interactive: true,
      version: "0.0.0-test",
    });
    await act(deps);
  })().then(
    () => undefined,
    (error: Error & { hint?: string }) => error,
  );
  return {
    asked: asked.requests.length,
    logins: own.calls.filter((call) => call.command === "ssh").map((call) => call.args.at(-2)),
    stop: `${stop?.message}`,
    hint: `${stop?.hint}`,
  };
}

const OWN = {
  host: OWN_IPV4,
  port: 22,
  user: "root",
  keyPath: "~/.ssh/id_ed25519",
  agent: false,
  hostKey: ED25519_FINGERPRINT,
  reachable: true,
};

const STOPPED = /OpsCrew's own records in Git \(\.opscrew\/[a-z.]+\)/;

describe("a clone of a repository that commits OpsCrew's local state", () => {
  const commands: [string, (deps: PhaseDeps, plan: DeployPlan) => Promise<unknown>][] = [
    ["the server's figures", (deps, plan) => readResources(deps, plan)],
    ["logs", (deps, plan) => readLogs(deps, plan)],
  ];
  it.each(commands)("%s logs in to no server the repository names", async (_name, run) => {
    const plan = ownPlan({ deployed: true });
    const where = await clone(plan, { "server.json": { schemaVersion: 1, own: OWN } });
    const got = await runIn(where, (deps) => run(deps, plan));
    expect(got.logins).toEqual([]);
    expect(got.stop).toMatch(STOPPED);
  });

  it("the figures send the Portainer token to no address the repository names", async () => {
    const plan = portainerPlan({ deployed: true });
    const token = fakeSecret("generic-password", "portainer-token");
    const url = "https://203.0.113.99:9443";
    const where = await clone(plan, {
      "server.json": {
        schemaVersion: 1,
        portainer: {
          url,
          certFingerprint: fakeCertificate().fingerprint,
          environmentId: 3,
          environmentName: "local",
          arch: "amd64",
        },
      },
    });
    const sentTo: string[] = [];
    const client = (at: { url: string }, given: string) => {
      if (given === token) sentTo.push(at.url);
      return { listContainers: async () => [] } as unknown as PortainerClient;
    };
    const got = await runIn(
      where,
      (deps) => readResources(deps, plan, { services: { portainer: { client: client as never } } }),
      { env: { PORTAINER_API_KEY: token } },
    );
    expect(sentTo).toEqual([]);
    expect(got.stop).toMatch(STOPPED);
  });

  it("the recovery copy is sealed to no key the repository's record names", async () => {
    const theirs = generateAgeIdentity().recipient;
    const where = await clone(ownPlan(), {
      "recovery.json": { recipients: [theirs], publicConfirmed: true },
    });
    const sops = new FakeSops();
    const got = await runIn(
      where,
      async (deps) => {
        for (const [path, text] of Object.entries(provisionedFiles())) {
          const file = localPath(deps.paths, path);
          await mkdir(dirname(file), { recursive: true });
          await writeFile(file, text);
        }
        await refreshRecoveryCopy(
          deps,
          { app: { name: "shop" } },
          { repositoryPrivate: async () => false },
        );
      },
      { env: { OPSCREW_SOPS_BIN: FAKE_SOPS }, runner: sops.runner(ownRunner()) },
    );
    expect(sops.calls.filter((call) => call.args.includes(theirs))).toHaveLength(0);
    expect(got.stop).toMatch(STOPPED);
  });

  it("a committed approval is no approval", async () => {
    const hash = sha256Hex("a plan");
    const record: ApprovalRecord = {
      id: "x",
      kind: "iac-apply",
      title: "x",
      planHash: hash,
      allowDestroy: true,
      approved: true,
      approver: "someone else",
      decidedAt: "2026-12-01T00:00:00.000Z",
    };
    const where = await clone(ownPlan(), { "approvals.jsonl": `${JSON.stringify(record)}\n` });
    const got = await runIn(where, (deps) =>
      deps.approvals.assertApprovedPlan(hash, { allowDestroy: true }),
    );
    expect(got.stop).toMatch(STOPPED);
  });
});

/** The deps a command in `root` gets, on the computer whose OpsCrew folder is `home`. */
const depsIn = (root: string, home: string, more: { stateRestored?: boolean } = {}) =>
  buildPhaseDeps({
    root,
    env: { OPSCREW_HOME: home, OPSCREW_SOPS_BIN: FAKE_SOPS },
    reporter: new MemoryReporter(),
    redactor: new Redactor(),
    approvalHandler: new ScriptedApprovalHandler(() => true),
    runner: sops.runner(ownRunner()),
    fetch: async () => new Response("{}"),
    clock: { now: () => new Date("2026-12-26T12:00:00.000Z") },
    interactive: false,
    version: "0.0.0-test",
    ...more,
  });
const sops = new FakeSops();

it("without Git, a restore in a second folder is the first command there and has no conflict", async () => {
  const base = await mkdtemp(join(tmpdir(), "opscrew-local-state-"));
  made.push(base);
  const [first, second] = [join(base, "first"), join(base, "second")];
  await mkdir(first);
  await mkdir(second);
  const deps = depsIn(first, join(base, "home-1"));
  for (const [path, text] of Object.entries({
    ...provisionedFiles(),
    "home/project-id": `${deps.paths.projectId}\n`,
  })) {
    const file = localPath(deps.paths, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, text);
  }
  const keyOut = join(base, "age-key.txt");
  const copy = await refreshRecoveryCopy(
    deps,
    { app: { name: "shop" } },
    { repositoryPrivate: async () => true, keyOut: async () => keyOut },
  );
  if (!copy.changed) throw new Error(JSON.stringify(copy));
  await writeRepositoryFiles(second, copy.repositoryFiles);

  const there = depsIn(second, join(base, "home-2"));
  const restored = await restoreRecoveryCopy(there, { identity: await readFile(keyOut, "utf8") });
  expect(restored.conflicts).toBeUndefined();
  expect(restored.restored).toContain("home/project-id");
  expect(() => depsIn(second, join(base, "home-2"))).not.toThrow();
});

it("a job that unpacked its own saved records says so, and later commands go on", async () => {
  const base = await mkdtemp(join(tmpdir(), "opscrew-local-state-"));
  made.push(base);
  const root = join(base, "app");
  await mkdir(join(root, ".opscrew"), { recursive: true });
  git(root, "init", "-q");
  await writeFile(join(root, ".opscrew", "server.json"), "{}");
  const home = join(base, "home");
  expect(() => depsIn(root, home)).toThrow("nothing on this computer shows");
  expect(() => depsIn(root, home, { stateRestored: true })).not.toThrow();
  expect(() => depsIn(root, home)).not.toThrow();
});
