import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { materializeFixture } from "@opscrew/core/testing";
import { setMailServerEnabledForTests } from "@opscrew/plan-schema/testing";
import { describe, expect, it } from "vitest";
import { knownHostsName, readOwnServer, serverAddressesFile } from "../shared";
import { exportFacts, type SharedServerFacts, writeFactsFile } from "../shares/facts";
import {
  ED25519,
  ED25519_FINGERPRINT,
  SERVER_IPV4,
  type SharedServerProject,
  sharedServerProject,
} from "../testing";
import { splitFollowUps } from "./follow-ups";
import { answersToSharedServer, SERVER_FIELDS, type ServerQuestion } from "./own-server";
import type { InterviewAnswers } from "./questions";
import { runInterview } from "./run";

const examples = fileURLToPath(new URL("../../../../examples/", import.meta.url));

const BASE: InterviewAnswers = {
  expectedMonthlyUsers: "<1k",
  budgetMonthly: { amount: 10, currency: "EUR" },
  uptime: "standard",
  domain: "inventory.example.com",
  dnsProvider: "cloudflare",
};

const split = (server: Record<string, unknown>) =>
  splitFollowUps({ server }, "server", SERVER_FIELDS);

type Refusal = { code: string; message: string; hint?: string };

/** What `promise` was refused with (or what it gave, which then fails the test). */
async function refusal(promise: Promise<unknown>): Promise<Refusal | undefined> {
  return (await promise.catch((thrown: unknown) => thrown)) as Refusal | undefined;
}

interface FactsProject {
  project: SharedServerProject;
  facts: SharedServerFacts;
  /** The facts file, outside the second app's repository folder. */
  file: string;
}

/**
 * A second app's project (a static site) with no record yet, and the server's facts of `shop`
 * exported to a file outside it. Then the first app's repository folder and its project's OpsCrew
 * home are removed: nothing of them is left for the second app's interview to read.
 */
async function withFacts(): Promise<FactsProject> {
  const project = await sharedServerProject();
  await materializeFixture(join(examples, "static-vite"), project.deps.paths.root);
  await rm(serverAddressesFile(project.deps.paths));
  const facts = await exportFacts({ ...project.deps, paths: project.first });
  const outside = await mkdtemp(join(tmpdir(), "opscrew-facts-"));
  const file = await writeFactsFile(project.deps.paths, join(outside, "shop.json"), facts);
  await rm(project.ref.root, { recursive: true, force: true });
  await rm(dirname(project.first.files.deployKey), { recursive: true, force: true });
  return { project, facts, file };
}

/** What the interview printed, audited, recorded as its phase and wrote as requirements. */
async function output(project: SharedServerProject): Promise<string> {
  const { deps } = project;
  return [
    deps.reporter.text(),
    JSON.stringify(deps.audit.entries),
    await readFile(deps.paths.files.requirements, "utf8").catch(() => ""),
    JSON.stringify(await deps.state.read()),
  ].join("\n");
}

describe("answersToSharedServer with the server's facts", () => {
  it("takes the facts from a file outside the repository folder, relative or absolute", async () => {
    const { project, facts, file } = await withFacts();
    const root = project.deps.paths.root;
    expect(await answersToSharedServer(split({ shares: file }), { root })).toEqual({ facts });
    const fromRoot = split({ shares: relative(root, file) });
    expect(await answersToSharedServer(fromRoot, { root })).toEqual({ facts });
  });

  it("takes the facts from $OPSCREW_SHARED_SERVER, and refuses it unset or empty", async () => {
    const { project, facts, file } = await withFacts();
    const root = project.deps.paths.root;
    const set = { OPSCREW_SHARED_SERVER: await readFile(file, "utf8") };
    const shares = split({ shares: "$OPSCREW_SHARED_SERVER" });
    expect(await answersToSharedServer(shares, { root, env: set })).toEqual({ facts });
    for (const env of [{}, { OPSCREW_SHARED_SERVER: "" }, { OPSCREW_SHARED_SERVER: "  " }]) {
      const error = await refusal(answersToSharedServer(shares, { root, env }));
      expect(error).toMatchObject({
        code: "INVALID_INPUT",
        message: expect.stringContaining(
          "the variable OPSCREW_SHARED_SERVER is not set or is empty",
        ),
        hint: expect.stringContaining("Set OPSCREW_SHARED_SERVER"),
      });
      expect(error?.message).toMatch(/Nothing was changed\.$/);
    }
  });

  it("refuses a facts file inside the repository folder: move it out, never commit it", async () => {
    const { project, file } = await withFacts();
    const root = project.deps.paths.root;
    const inside = join(root, "shop-facts.json");
    await writeFile(inside, await readFile(file, "utf8"));
    for (const answer of [inside, "shop-facts.json"]) {
      const error = await refusal(answersToSharedServer(split({ shares: answer }), { root }));
      expect(error).toMatchObject({
        code: "INVALID_INPUT",
        message: expect.stringContaining(
          `The server's facts file ${inside} is inside the repository folder`,
        ),
        hint: expect.stringContaining(
          "Move the file out of the repository folder and never commit it",
        ),
      });
      expect(error?.message).toMatch(/Nothing was changed\.$/);
    }
  });

  it("refuses the app and environment answers beside the facts, which name them", async () => {
    const { project, file } = await withFacts();
    const root = project.deps.paths.root;
    const answers = split({ shares: file, "shares-app": "docs", "shares-env": "dev" });
    const error = await refusal(answersToSharedServer(answers, { root }));
    expect(error).toMatchObject({
      code: "INVALID_INPUT",
      message: expect.stringContaining(
        "server.shares-app, server.shares-env: the server's facts name the app and its environment; remove them",
      ),
    });
  });
});

describe("runInterview with the server's facts", () => {
  it("records them as the reference, joined with this app's own key, and pins their host key", async () => {
    const { project, facts, file } = await withFacts();
    const { deps } = project;
    const result = await runInterview(deps, {
      answers: { ...BASE, provider: "own", "server.shares": file },
    });
    expect(result.shares).toEqual({ facts });
    expect(result.ownServer).toBeUndefined();
    expect(await readOwnServer(deps.paths)).toEqual({
      host: SERVER_IPV4,
      port: 22,
      user: "deploy",
      agent: false,
      keyPath: deps.paths.files.deployKey,
      shares: { facts },
      hostKey: ED25519_FINGERPRINT,
      joined: true,
    });
    expect(await readFile(deps.paths.files.knownHosts, "utf8")).toContain(
      `${knownHostsName(SERVER_IPV4)} ssh-ed25519 ${ED25519}\n`,
    );
    expect((await deps.state.read()).phases.interview?.summary).toMatch(/the server of "shop"/);
    expect(deps.reporter.text()).toMatch(
      /runs on the server of "shop", with that server's address and host key from its facts, in \.opscrew\/server\.json, on this computer only\./,
    );
    const requirements = await readFile(deps.paths.files.requirements, "utf8");
    expect(requirements).toMatch(/provider: own/);
    expect(requirements).not.toMatch(/region|server|shares/);
    const all = await output(project);
    expect(all).not.toContain(SERVER_IPV4);
    expect(all).not.toContain(file);
    expect(all).not.toContain(project.firstKey);
  });

  it("refuses them for a mail server, which runs alone, and names the app they describe (103)", async () => {
    const { project, file } = await withFacts();
    const { deps } = project;
    await mkdir(dirname(deps.paths.files.declared), { recursive: true });
    await writeFile(
      deps.paths.files.declared,
      "schemaVersion: 1\nmailServer: { runtime: mailcow, hostname: mail.example.com, domain: example.com, timezone: UTC }\n",
    );
    const restore = setMailServerEnabledForTests(true);
    try {
      const refused = await refusal(
        runInterview(deps, {
          answers: {
            provider: "own",
            "server.shares": file,
            budgetMonthly: "25 EUR",
            uptime: "standard",
          },
        }),
      );
      expect(refused?.message).toMatch(/^The server already runs "shop", and /);
      expect(await readOwnServer(deps.paths)).toBeUndefined();
    } finally {
      restore();
    }
  });

  it("reads them from $OPSCREW_SHARED_SERVER of the injected environment", async () => {
    const { project, facts, file } = await withFacts();
    const env = { ...project.deps.env, OPSCREW_SHARED_SERVER: await readFile(file, "utf8") };
    const deps = { ...project.deps, env };
    const result = await runInterview(deps, {
      answers: { ...BASE, provider: "own", "server.shares": "$OPSCREW_SHARED_SERVER" },
    });
    expect(result.shares).toEqual({ facts });
    expect(await readOwnServer(deps.paths)).toMatchObject({
      host: SERVER_IPV4,
      shares: { facts },
      hostKey: ED25519_FINGERPRINT,
      joined: true,
    });
    const all = await output(project);
    expect(all).not.toContain(SERVER_IPV4);
    expect(all).not.toContain(project.firstKey);
  });

  it("asks neither the app nor the environment after the facts in a terminal", async () => {
    const { project, facts, file } = await withFacts();
    const rounds: ServerQuestion[][] = [];
    const result = await runInterview(project.deps, {
      advanced: true,
      ask: async () => ({ ...BASE, provider: "own" }),
      askServer: async (questions) => {
        rounds.push(questions);
        const id = questions[0]?.id;
        if (id === "server.kind") return { "server.kind": "shares" };
        if (id === "server.shares") return { "server.shares": file };
        throw new Error(`asked ${id ?? "nothing"} after the facts`);
      },
    });
    expect(rounds.map((round) => round.map((q) => q.id))).toEqual([
      ["server.kind"],
      ["server.shares"],
    ]);
    expect(result.shares).toEqual({ facts });
  });

  it("writes nothing when the facts file is inside the repository folder", async () => {
    const { project, file } = await withFacts();
    const { deps } = project;
    const inside = join(deps.paths.root, "shop-facts.json");
    await writeFile(inside, await readFile(file, "utf8"));
    const error = await refusal(
      runInterview(deps, { answers: { ...BASE, provider: "own", "server.shares": inside } }),
    );
    expect(error).toMatchObject({ code: "INVALID_INPUT" });
    await expect(readFile(deps.paths.files.requirements, "utf8")).rejects.toThrow();
    expect(await readOwnServer(deps.paths)).toBeUndefined();
  });
});
