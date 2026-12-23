import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { generateEd25519KeyPair } from "@opscrew/agents";
import {
  createdServerFacts,
  FakeHostServer,
  SERVER_IPV4,
  type SharedServerProject,
  sharedServerProject,
  staticSpaFacts,
} from "@opscrew/agents/testing";
import { HostFactsSchema, keyFingerprint } from "@opscrew/connector-ssh-host";
import type { CommandRunner, RunReportJoinRequest } from "@opscrew/contracts";
import { RunReportSchema } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { type Architecture, writeArtifact } from "@opscrew/plan-schema";
import sodium from "libsodium-wrappers";
import { afterEach, describe, expect, it } from "vitest";
import { withServices } from "../deps";
import { ACTIONS_EXCLUDED_OPS } from "../report";
import { createTestContext, type TestContext } from "../test-context";
import { run } from "../ui/__fixtures__/harness";
import { OwnRunner } from "../ui/__fixtures__/own";

/** contracts/commands.md's `nextSteps`, word for word. */
const EXPORT_NEXT =
  "Give the facts to the second app's project, then run `opscrew interview` there and answer the server question with them.";
const REQUEST_NEXT =
  'Run `opscrew shares join` in the project of "shop" with this request, then approve its plan.';
const JOIN_NEXT = "Run `opscrew design` and `opscrew provision` in the second app's project.";

/** What the joined key can reach (D7), said in the join plan. */
const DISCLOSURE =
  "This key can run Docker on the server, so it can reach the data of every app there, this app's included.";

const cleanup: string[] = [];
afterEach(async () => {
  for (const dir of cleanup.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** A fresh folder outside both repositories, removed after the test. */
async function outside(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "opscrew-shares-out-"));
  cleanup.push(dir);
  return dir;
}

/**
 * The first app `shop` provisioned on a server OpsCrew created (`ref.root`), and a second app
 * (`deps.paths.root`) that names its folder, both in one OpsCrew home.
 */
async function shared(): Promise<SharedServerProject> {
  const project = await sharedServerProject();
  cleanup.push(project.deps.paths.root, project.ref.root);
  return project;
}

/** A sealed-box key pair, as GitHub's secrets public-key API gives the public half. */
async function keyPair() {
  await sodium.ready;
  const pair = sodium.crypto_box_keypair();
  return {
    publicKey: sodium.to_base64(pair.publicKey, sodium.base64_variants.ORIGINAL),
    open: (box: string) =>
      sodium.to_string(
        sodium.crypto_box_seal_open(
          sodium.from_base64(box, sodium.base64_variants.ORIGINAL),
          pair.publicKey,
          pair.privateKey,
        ),
      ),
  };
}

/** `runner`, with the second app's `origin` remote at `origin`. */
function withOrigin(
  runner: CommandRunner,
  origin = "https://github.com/example/inventory.git",
): CommandRunner {
  return {
    run: (command, args, options) =>
      path.basename(command).replace(/\.exe$/i, "") === "git" && args.includes("get-url")
        ? Promise.resolve({
            exitCode: 0,
            stdout: `${origin}\n`,
            stderr: "",
          })
        : runner.run(command, args, options),
  };
}

/** The first app's server, `shop` on it, as the second apps' adapter sees it. */
function firstServer(): FakeHostServer {
  return new FakeHostServer(
    HostFactsSchema.parse({
      ...createdServerFacts(),
      deployUser: {
        groups: ["deploy", "docker"],
        keys: [generateEd25519KeyPair("opscrew-deploy@shop").publicKeyOpenSsh],
      },
      containers: [{ name: "shop-app-1", project: "shop", ports: "", running: true }],
    }),
  );
}

/** The join request of the second app `inventory` for `shop` (a key made now). */
function requestOf(): RunReportJoinRequest {
  const pair = generateEd25519KeyPair("opscrew-deploy@inventory");
  const [type, key] = pair.publicKeyOpenSsh.split(" ");
  return {
    schemaVersion: 1,
    kind: "opscrew-join-request",
    app: "inventory",
    environment: "prod",
    repository: "example/inventory",
    publicKey: `${type} ${key}`,
    first: { environment: "prod", name: "shop" },
  };
}

/** A context in `root` with `project`'s OpsCrew home, in a terminal or (`ci`) in GitHub Actions. */
function contextIn(
  project: SharedServerProject,
  root: string,
  o: { ci?: boolean; host?: FakeHostServer; runner?: CommandRunner } = {},
): TestContext {
  const ctx = createTestContext({
    cwd: root,
    env: {
      PATH: process.env.PATH,
      OPSCREW_HOME: project.deps.env.OPSCREW_HOME,
      ...(o.ci === true ? { OPSCREW_ACTIONS_RUN: "1" } : {}),
    },
  });
  return withServices(ctx, {
    runner: o.runner ?? new OwnRunner(),
    fetch: async () => {
      throw new Error("no network in tests");
    },
    clock: { now: () => new Date("2026-12-19T12:00:00.000Z") },
    ...(o.host === undefined ? {} : { provision: { own: { host: o.host } } }),
  });
}

async function reportOf(file: string) {
  return RunReportSchema.parse(JSON.parse(await readFile(file, "utf8")));
}

/** Everything a run showed, on both streams. */
const shown = (ctx: TestContext) => `${ctx.output}${ctx.errors}`;

describe("opscrew shares export", () => {
  it("from a terminal writes the facts to --out, outside the repository, and prints no address", async () => {
    const project = await shared();
    const file = path.join(await outside(), "shop.facts.json");
    const report = path.join(await outside(), "report.json");
    const ctx = contextIn(project, project.ref.root);

    expect(await run(ctx, "--report", report, "shares", "export", "--out", file)).toBe(0);
    const facts = JSON.parse(await readFile(file, "utf8"));
    expect(facts).toMatchObject({ kind: "opscrew-shared-server", address: { ipv4: SERVER_IPV4 } });
    expect(shown(ctx)).toContain(file);
    expect(shown(ctx)).not.toContain(SERVER_IPV4);
    const written = await reportOf(report);
    expect(written.status).toBe("ok");
    expect(written.secrets).toEqual([]);
    expect(written.nextSteps).toEqual([EXPORT_NEXT]);
    expect(JSON.stringify(written)).not.toContain(SERVER_IPV4);
  });

  it("takes a relative --out from the current folder, as join takes --request", async () => {
    const project = await shared();
    const file = path.join(await outside(), "shop.facts.json");
    const ctx = contextIn(project, project.ref.root);

    const relative = path.relative(ctx.cwd, file);
    expect(await run(ctx, "shares", "export", "--out", relative)).toBe(0);
    expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({
      kind: "opscrew-shared-server",
    });
    expect(ctx.output).toContain(file);
  });

  it("from a terminal refuses --out inside the repository folder, writing nothing", async () => {
    const project = await shared();
    const ctx = contextIn(project, project.ref.root);
    expect(await run(ctx, "shares", "export", "--out", "facts.json")).not.toBe(0);
    expect(ctx.errors).toContain("inside the repository folder");
    await expect(stat(path.join(project.ref.root, "facts.json"))).rejects.toThrow();
  });

  it("from a terminal requires --out", async () => {
    const project = await shared();
    const ctx = contextIn(project, project.ref.root);
    expect(await run(ctx, "shares", "export")).toBe(2);
    expect(ctx.errors).toContain("--out <file>");
    expect(ctx.errors).toContain("Nothing was changed.");
  });

  it.each([
    ["--seal-for", "example/inventory"],
    ["--seal-key-id", "k1"],
    ["--seal-key", "AAAA"],
  ])("from a terminal refuses %s", async (flag, value) => {
    const project = await shared();
    const file = path.join(await outside(), "facts.json");
    const ctx = contextIn(project, project.ref.root);
    expect(await run(ctx, "shares", "export", "--out", file, flag, value)).toBe(2);
    expect(ctx.errors).toContain(`${flag} goes only with a GitHub Actions run`);
    expect(ctx.errors).toContain("Nothing was changed.");
    await expect(stat(file)).rejects.toThrow();
  });

  it("in CI seals the facts to the second repository's key: one secrets[] entry, no address in plain fields", async () => {
    const project = await shared();
    const pair = await keyPair();
    const report = path.join(await outside(), "report.json");
    const ctx = contextIn(project, project.ref.root, { ci: true });

    const code = await run(
      ctx,
      "--report",
      report,
      "shares",
      "export",
      "--seal-for",
      "example/inventory",
      "--seal-key-id",
      "repo-key-7",
      "--seal-key",
      pair.publicKey,
    );
    expect(code).toBe(0);
    const written = await reportOf(report);
    expect(written.status).toBe("ok");
    expect(written.secrets).toEqual([
      {
        name: "OPSCREW_SHARED_SERVER",
        keyId: "repo-key-7",
        encryptedValue: expect.any(String),
        place: { kind: "repository", repository: "example/inventory" },
      },
    ]);
    const [secret] = written.secrets;
    const facts = JSON.parse(pair.open(secret?.encryptedValue ?? ""));
    expect(facts).toMatchObject({ kind: "opscrew-shared-server", address: { ipv4: SERVER_IPV4 } });
    expect(JSON.stringify({ ...written, secrets: [] })).not.toContain(SERVER_IPV4);
    expect(written.nextSteps).toEqual([EXPORT_NEXT]);
    expect(shown(ctx)).not.toContain(SERVER_IPV4);
  });

  it("in CI refuses --out", async () => {
    const project = await shared();
    const pair = await keyPair();
    const file = path.join(await outside(), "facts.json");
    const report = path.join(await outside(), "report.json");
    const ctx = contextIn(project, project.ref.root, { ci: true });
    const code = await run(
      ctx,
      "--report",
      report,
      "shares",
      "export",
      "--out",
      file,
      "--seal-for",
      "example/inventory",
      "--seal-key-id",
      "k1",
      "--seal-key",
      pair.publicKey,
    );
    expect(code).toBe(2);
    expect(ctx.errors).toContain("--out is refused in a GitHub Actions run");
    await expect(stat(file)).rejects.toThrow();
    expect((await reportOf(report)).secrets).toEqual([]);
  });

  it.each(["--seal-for", "--seal-key-id", "--seal-key"])("in CI requires %s", async (left) => {
    const project = await shared();
    const pair = await keyPair();
    const report = path.join(await outside(), "report.json");
    const ctx = contextIn(project, project.ref.root, { ci: true });
    const flags = [
      ["--seal-for", "example/inventory"],
      ["--seal-key-id", "k1"],
      ["--seal-key", pair.publicKey],
    ].filter(([flag]) => flag !== left);
    const code = await run(ctx, "--report", report, "shares", "export", ...flags.flat());
    expect(code).toBe(2);
    expect(ctx.errors).toContain(`needs ${left}`);
    expect((await reportOf(report)).secrets).toEqual([]);
  });

  it.each([
    ["https://github.com/example/inventory", "example/inventory"],
    [`https://oauth2:${fakeSecret("gitlab-token")}@gitlab.com/acme/blog`, "acme/blog"],
  ])(
    "in CI refuses a --seal-for that is not owner/repo, before sealing (case %#)",
    async (given, name) => {
      const project = await shared();
      const pair = await keyPair();
      const report = path.join(await outside(), "report.json");
      const ctx = contextIn(project, project.ref.root, { ci: true });
      const code = await run(
        ctx,
        "--report",
        report,
        "shares",
        "export",
        "--seal-for",
        given,
        "--seal-key-id",
        "k1",
        "--seal-key",
        pair.publicKey,
      );
      expect(code).toBe(2);
      expect(ctx.errors).toContain("a repository on GitHub as owner/repo");
      expect(ctx.errors).toContain("opscrew shares export --out <file>");
      // Neither the address nor a token in it is repeated.
      expect(ctx.errors).not.toContain(given);
      if (name === "acme/blog") expect(ctx.errors).not.toContain(name);
      expect((await reportOf(report)).secrets).toEqual([]);
    },
  );

  it("in CI refuses a run without a report, where the sealed facts would go nowhere", async () => {
    const project = await shared();
    const pair = await keyPair();
    const ctx = contextIn(project, project.ref.root, { ci: true });
    const code = await run(
      ctx,
      "shares",
      "export",
      "--seal-for",
      "example/inventory",
      "--seal-key-id",
      "k1",
      "--seal-key",
      pair.publicKey,
    );
    expect(code).toBe(2);
    expect(ctx.errors).toContain("--report <path>");
  });
});

describe("opscrew shares request", () => {
  /** The second app of `project` as detection left it before design (a static site, `landing`). */
  async function secondApp(
    project: SharedServerProject,
    ci = false,
    origin?: string,
  ): Promise<TestContext> {
    const architecture: Architecture = {
      schemaVersion: 1,
      generatedAt: "2026-12-19T10:00:00.000Z",
      generator: { tool: "opscrew", version: "0.0.0-test" },
      facts: staticSpaFacts(),
      summary: "A test app.",
      risks: [],
      aiEnriched: false,
    };
    await writeArtifact("architecture", project.deps.paths.files.architecture, architecture);
    return contextIn(project, project.deps.paths.root, {
      ci,
      runner: withOrigin(new OwnRunner(), origin),
    });
  }

  it("names a repository on another Git host by its address, without the token in origin (102)", async () => {
    const project = await shared();
    const token = fakeSecret("gitlab-token");
    const report = path.join(await outside(), "report.json");
    const origin = `https://oauth2:${token}@gitlab.com/example/games/inventory.git`;
    const ctx = await secondApp(project, false, origin);
    expect(await run(ctx, "--report", report, "shares", "request")).toBe(0);
    const printed = JSON.parse(ctx.output) as RunReportJoinRequest;
    expect(printed.repository).toBe("https://gitlab.com/example/games/inventory");
    expect((await reportOf(report)).joinRequest).toEqual(printed);
    expect(`${shown(ctx)}${await readFile(report, "utf8")}`).not.toContain(token);

    // The first app's project shows the address with the plan.
    const joinReport = path.join(await outside(), "join.json");
    const joining = contextIn(project, project.ref.root, { host: firstServer() });
    const request = JSON.stringify(printed);
    const args = ["--report", joinReport, "shares", "join", "--request", request, "--plan-only"];
    expect(await run(joining, ...args)).toBe(0);
    const [plan] = (await reportOf(joinReport)).plans;
    expect(plan?.title).toContain(`"landing" from ${printed.repository}`);
    expect(plan?.details).toContain(printed.repository);
  });

  it("prints the request without --out, and the report holds it as joinRequest", async () => {
    const project = await shared();
    const report = path.join(await outside(), "report.json");
    const ctx = await secondApp(project, true);

    expect(await run(ctx, "--report", report, "shares", "request")).toBe(0);
    const printed = JSON.parse(ctx.output) as RunReportJoinRequest;
    expect(printed).toMatchObject({
      kind: "opscrew-join-request",
      app: "landing",
      repository: "example/inventory",
      first: { environment: "prod", name: "shop" },
    });
    const written = await reportOf(report);
    expect(written.status).toBe("ok");
    expect(written.joinRequest).toEqual(printed);
    expect(written.nextSteps).toEqual([REQUEST_NEXT]);
    expect(shown(ctx)).not.toContain(SERVER_IPV4);
  });

  it("writes the request to --out, and the report holds it too", async () => {
    const project = await shared();
    const file = path.join(await outside(), "join.json");
    const report = path.join(await outside(), "report.json");
    const ctx = await secondApp(project);

    expect(await run(ctx, "--report", report, "shares", "request", "--out", file)).toBe(0);
    const request = JSON.parse(await readFile(file, "utf8"));
    expect(request).toMatchObject({ kind: "opscrew-join-request", app: "landing" });
    expect(ctx.output).toContain(file);
    const written = await reportOf(report);
    expect(written.joinRequest).toEqual(request);
    expect(written.nextSteps).toEqual([REQUEST_NEXT]);
  });

  it("takes a relative --out from the current folder, and refuses one inside the repository", async () => {
    const project = await shared();
    const file = path.join(await outside(), "join.json");
    const ctx = await secondApp(project);

    expect(await run(ctx, "shares", "request", "--out", path.relative(ctx.cwd, file))).toBe(0);
    expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({ app: "landing" });
    expect(ctx.output).toContain(file);

    const inside = await secondApp(project);
    expect(await run(inside, "shares", "request", "--out", "join.json")).not.toBe(0);
    expect(inside.errors).toContain("inside the repository folder");
    await expect(stat(path.join(inside.cwd, "join.json"))).rejects.toThrow();
  });
});

describe("opscrew shares join", () => {
  it("requires --request", async () => {
    const project = await shared();
    const ctx = contextIn(project, project.ref.root);
    expect(await run(ctx, "shares", "join", "--plan-only")).toBe(2);
    expect(ctx.errors).toContain("--request");
  });

  it("refuses --plan-only with --approve", async () => {
    const project = await shared();
    const ctx = contextIn(project, project.ref.root, { host: firstServer() });
    const code = await run(
      ctx,
      "shares",
      "join",
      "--request",
      JSON.stringify(requestOf()),
      "--plan-only",
      "--approve",
      "a".repeat(64),
    );
    expect(code).toBe(2);
    expect(ctx.errors).toContain("Use either --plan-only or --approve");
  });

  it("refuses an --approve that is not a plan hash", async () => {
    const project = await shared();
    const host = firstServer();
    const ctx = contextIn(project, project.ref.root, { host });
    const code = await run(
      ctx,
      "shares",
      "join",
      "--request",
      JSON.stringify(requestOf()),
      "--approve",
      "abc",
    );
    expect(code).toBe(2);
    expect(ctx.errors).toContain("64-character SHA-256 hash");
    expect(host.inspections).toBe(0);
  });

  it("plans from a JSON --request with --plan-only, applies with --approve <that hash>, and its file gives the same plan", async () => {
    const project = await shared();
    const host = firstServer();
    const request = requestOf();
    const json = JSON.stringify(request);

    const planReport = path.join(await outside(), "plan.json");
    const planning = contextIn(project, project.ref.root, { ci: true, host });
    const planned = await run(
      planning,
      "--report",
      planReport,
      "shares",
      "join",
      "--request",
      json,
      "--plan-only",
    );
    expect(planned).toBe(0);
    const run1 = await reportOf(planReport);
    expect(run1.status).toBe("needs-approval");
    expect(run1.plans).toHaveLength(1);
    const [plan] = run1.plans;
    expect(plan).toMatchObject({ kind: "host-apply", approved: false });
    expect(plan?.title).toContain('"inventory"');
    expect(plan?.details).toContain("example/inventory");
    expect(plan?.details).toContain(keyFingerprint(request.publicKey));
    expect(plan?.details).toContain(DISCLOSURE);
    const hash = plan?.planHash ?? "";
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(run1.nextSteps.join("\n")).toContain(`--approve ${hash}`);
    expect(host.applies).toEqual([]);

    const file = path.join(await outside(), "join.json");
    await writeFile(file, `${JSON.stringify(request, null, 2)}\n`);
    const fromFile = path.join(await outside(), "file.json");
    const reading = contextIn(project, project.ref.root, { ci: true, host });
    const args = ["--report", fromFile, "shares", "join", "--request", file, "--plan-only"];
    expect(await run(reading, ...args)).toBe(0);
    expect((await reportOf(fromFile)).plans.map((item) => item.planHash)).toEqual([hash]);
    expect(host.applies).toEqual([]);

    const applyReport = path.join(await outside(), "apply.json");
    const applying = contextIn(project, project.ref.root, { ci: true, host });
    const applied = await run(
      applying,
      "--report",
      applyReport,
      "shares",
      "join",
      "--request",
      json,
      "--approve",
      hash,
    );
    expect(applied).toBe(0);
    expect(host.applies).toHaveLength(1);
    expect(host.applies[0]?.plan.purpose).toBe("join");
    const run2 = await reportOf(applyReport);
    expect(run2.status).toBe("ok");
    expect(run2.nextSteps).toEqual([JOIN_NEXT]);
  });

  it("applies nothing and fails with another hash", async () => {
    const project = await shared();
    const host = firstServer();
    const ctx = contextIn(project, project.ref.root, { ci: true, host });
    const code = await run(
      ctx,
      "shares",
      "join",
      "--request",
      JSON.stringify(requestOf()),
      "--approve",
      "0".repeat(64),
    );
    expect(code).toBe(1);
    expect(host.applies).toEqual([]);
  });
});

describe("opscrew shares", () => {
  it("runs in GitHub Actions: none of its commands is excluded there", () => {
    for (const op of ["shares", "shares export", "shares request", "shares join"]) {
      expect(ACTIONS_EXCLUDED_OPS.has(op)).toBe(false);
    }
  });

  it("--help lists export, request and join", async () => {
    const ctx = createTestContext();
    expect(await run(ctx, "shares", "--help")).toBe(0);
    for (const name of ["export", "request", "join"]) {
      expect(ctx.output).toMatch(new RegExp(`^\\s+${name}\\b`, "m"));
    }
  });
});
