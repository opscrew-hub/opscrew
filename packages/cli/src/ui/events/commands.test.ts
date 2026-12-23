// T9606: real commands driven through the event protocol with the existing fakes: each kind of
// question, an approval bound to its plan's hash, a destroy's typed name, a time-out and a cancel,
// and the secret sweep over everything each run wrote.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseDotenv, recordServerAddress } from "@opscrew/agents";
import {
  FakeAddonServer,
  FakeDestroyGitHub,
  FakeEngine,
  FakeGitHub,
  FakeServers,
  firstAppLook,
  ScriptedDestroyEngine,
  SERVER_IPV4,
  testPlan,
} from "@opscrew/agents/testing";
import type { CommandRunner } from "@opscrew/contracts";
import { isBcryptHash, resolveProjectPaths } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { DeployPlanSchema, readArtifact, writeArtifact } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { withServices } from "../../deps";
import type { TestContext } from "../../test-context";
import { DeployRunner, deployProject, provisionServices } from "../__fixtures__/deploy";
import { inEnvironment, planFile, withEnvironments } from "../__fixtures__/environments";
import {
  auditText,
  GIT,
  GitOnlyRunner,
  projectContext,
  type TempProject,
  tempProject,
} from "../__fixtures__/harness";
import { runEvents, type Script, TIME_OUT } from "./__fixtures__/client";
import type { AskLine, EventLine } from "./protocol";

/** The approver of these runs: git's user name ({@link namedGit}) via the client. */
const APPROVER = "Ada Lovelace via opscrew-vscode";

/** The secrets the runs use, by what each is: the sweep looks for each in what every run wrote. */
const SECRETS = {
  "the typed password": fakeSecret("generic-password", "events-typed"),
  "the typed API key": fakeSecret("stripe-live-key", "events-typed"),
  "the token in the environment": fakeSecret("hcloud-token", "events-env"),
  "the generated password": fakeSecret("generic-password", "events-generated"),
};

/** What one run wrote: every chunk, as the client read it, and its `--report` file. */
interface Written {
  run: string;
  chunks: readonly string[];
  report: string;
}

let project: TempProject | undefined;
/** Every run of the current test. */
const written: Written[] = [];
/** The secrets the current test's runs made (generated passwords and keys), by what each is. */
const generated = new Map<string, string>();

afterEach(async () => {
  const swept = project;
  project = undefined;
  try {
    if (swept !== undefined) await sweep(swept);
  } finally {
    written.length = 0;
    generated.clear();
    await swept?.cleanup();
  }
});

/**
 * The secret sweep, after every test: no secret a run used or made appears in a line it wrote, its
 * `--report` file or the audit log.
 */
async function sweep(swept: TempProject): Promise<void> {
  const places: [string, string][] = [["the audit log", await auditText(swept)]];
  for (const { run, chunks, report } of written) {
    places.push([`the lines of ${run}`, chunks.join("")]);
    places.push([`the --report file of ${run}`, await readFile(report, "utf8")]);
  }
  const secrets = [...Object.entries(SECRETS), ...generated];
  const leaks = places.flatMap(([place, text]) =>
    secrets.filter(([, value]) => text.includes(value)).map(([what]) => `${what} in ${place}`),
  );
  expect(leaks).toEqual([]);
}

/** Makes `created` the test's project, with a cloud token in its environment, as a shell has. */
function track<T extends TempProject>(created: T): T {
  created.env.HCLOUD_TOKEN = SECRETS["the token in the environment"];
  project = created;
  return created;
}

/** Adds `value`, a secret a run made, to the sweep; fails when the run made none. */
function keepGenerated(what: string, value: string | undefined): void {
  if (value === undefined || value.length < 12) throw new Error(`The run made no ${what}.`);
  generated.set(what, value);
}

/**
 * Runs `opscrew <args>` with `ctx` in event mode, the client replying from `script`, with a
 * `--report` file beside the project; what it wrote is kept for the sweep.
 */
async function runClient(ctx: TestContext, script: Script, ...args: string[]) {
  if (project === undefined) throw new Error("No project: call track first.");
  const report = path.join(project.dir, `report-${written.length + 1}.json`);
  const result = await runEvents(ctx, script, "--report", report, ...args);
  written.push({ run: `opscrew ${args.join(" ")}`, chunks: result.client.chunks, report });
  return result;
}

/** `runner`, where git's user is Ada Lovelace: the name a person's approval is recorded under. */
function namedGit(runner: CommandRunner): CommandRunner {
  return {
    run: (command, args, options) =>
      args.join(" ") === "config user.name"
        ? Promise.resolve({ exitCode: 0, stdout: "Ada Lovelace\n", stderr: "" })
        : runner.run(command, args, options),
  };
}

type ApprovalAsk = Extract<AskLine, { kind: "approval" }>;
type QuestionAsk = Exclude<AskLine, { kind: "approval" }>;

/** The `ask` lines among `lines`, in order (one sent again after `invalid` is there twice). */
function asks(lines: readonly EventLine[]): AskLine[] {
  return lines.filter((line): line is AskLine => line.type === "ask");
}

function approvalAsks(lines: readonly EventLine[]): ApprovalAsk[] {
  return asks(lines).filter((ask): ask is ApprovalAsk => ask.kind === "approval");
}

function questionAsks(lines: readonly EventLine[]): QuestionAsk[] {
  return asks(lines).filter((ask): ask is QuestionAsk => ask.kind !== "approval");
}

/** Replies with each of `values` in turn, then cancels: answers in the order the asks come. */
function inOrder(values: readonly unknown[]): Script {
  const left = [...values];
  return (ask) =>
    left.length === 0 ? { id: ask.id, cancel: true } : { id: ask.id, value: left.shift() };
}

/** The approvals the audit log recorded: the plan hash in `target`, the approver in `detail`. */
async function auditedApprovals(audited: TempProject): Promise<Record<string, unknown>[]> {
  return (await auditText(audited))
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((entry) => entry.kind === "approval");
}

/** A result line's ending of a run that stopped because a question got no answer in time. */
const TIMED_OUT = {
  message: "No answer came within the time limit, so OpsCrew stopped at that question.",
  hint: "Run the command again and answer each question within --ui-timeout minutes (15 by default).",
};

describe("questions in event mode", () => {
  it("interview: each select, text and confirm is an ask; a budget its check refuses gets invalid and the same ask", async () => {
    const p = track(await tempProject("nextjs-postgres"));
    const { code, lines } = await runClient(
      projectContext(p),
      inOrder([
        "<1k", // users
        "digitalocean", // where the app runs
        "us-east", // region
        "", // no domain, so the DNS provider question is skipped
        "lots", // the budget, refused by its check
        "15 USD", // the budget again
        false, // keep the defaults of the advanced options
      ]),
      "interview",
    );
    expect(code).toBe(0);

    const questions = questionAsks(lines);
    expect(questions.map((ask) => [ask.id, ask.kind])).toEqual([
      [1, "select"],
      [2, "select"],
      [3, "select"],
      [4, "text"],
      [5, "text"],
      [5, "text"],
      [6, "confirm"],
    ]);
    expect(questions[0]).toEqual({
      type: "ask",
      id: 1,
      kind: "select",
      message:
        "How many people will use the app each month?\nA rough guess is fine. It decides the server size.",
      options: [
        { value: "<1k", label: "Fewer than 1,000" },
        { value: "1k-10k", label: "1,000 to 10,000" },
        { value: "10k-100k", label: "10,000 to 100,000" },
        { value: ">100k", label: "More than 100,000" },
      ],
    });
    const budget = {
      type: "ask",
      id: 5,
      kind: "text",
      message:
        "What is your monthly budget for hosting?\nIn EUR or USD, for example 10 EUR. OpsCrew shows which options fit it.",
      placeholder: "10 EUR",
    };
    // The check runs in the CLI: the refused answer gets `invalid` with its reason, then the same
    // ask, with the same number, and nothing in between.
    const refused = lines.findIndex((line) => line.type === "invalid");
    expect(lines.slice(refused - 1, refused + 2)).toEqual([
      budget,
      { type: "invalid", id: 5, message: "Write an amount such as 10 EUR or 20 USD." },
      budget,
    ]);
    expect(lines.filter((line) => line.type === "invalid")).toHaveLength(1);
    // Without --advanced, the last question offers the options left at their defaults.
    expect(questions.at(-1)).toEqual({
      type: "ask",
      id: 6,
      kind: "confirm",
      message: expect.stringMatching(/^Customize advanced options\?\n/),
      initial: false,
    });
    expect(lines.at(-1)).toEqual({ type: "result", ok: true, exitCode: 0 });

    const paths = resolveProjectPaths(p.root, { env: p.env });
    const requirements = parse(await readFile(paths.files.requirements, "utf8"));
    expect(requirements.provider).toBe("digitalocean");
    expect(requirements.region).toBe("us-east");
    expect(requirements.budgetMonthly).toEqual({ amount: 15, currency: "USD" });
  });

  it("env set --basic-auth: each password is an ask with its message only, and the run keeps only its hash", async () => {
    const prod = testPlan({ deployed: true, domain: "example.com" });
    const p = track(await withEnvironments({ staging: inEnvironment(prod, "staging") }, prod));
    const password = SECRETS["the typed password"];
    const { code, lines } = await runClient(
      projectContext(p),
      [
        { id: 1, value: password },
        { id: 2, value: password },
      ],
      "env",
      "set",
      "staging",
      "--basic-auth",
      "reviewer",
    );
    expect(code).toBe(0);
    expect(asks(lines)).toEqual([
      {
        type: "ask",
        id: 1,
        kind: "password",
        message:
          "HTTP Basic Auth password for reviewer on staging (min 12 chars; hashed locally with bcrypt, never committed)",
      },
      {
        type: "ask",
        id: 2,
        kind: "password",
        message: "Confirm HTTP Basic Auth password for reviewer on staging",
      },
    ]);
    expect(lines.at(-1)).toEqual({ type: "result", ok: true, exitCode: 0 });
    const plan = await readArtifact("plan", planFile(p.root, "staging"));
    expect(plan.security.basicAuth).toEqual({ username: "reviewer", realm: "Restricted" });
    // The password's bcrypt hash, kept on this computer only, is swept too.
    const home = resolveProjectPaths(p.root, { env: p.env, environment: "staging" }).projectHomeDir;
    const kept = JSON.parse(await readFile(path.join(home, "generated_values.json"), "utf8")) as {
      basicAuth?: string;
    };
    const hash = kept.basicAuth?.slice("reviewer:".length);
    expect(isBcryptHash(hash ?? "")).toBe(true);
    keepGenerated("bcrypt hash of the typed password", hash);
  });

  it("env set --basic-auth: a password under 12 characters fails the terminal's own check, and nothing is written", async () => {
    const prod = testPlan({ deployed: true, domain: "example.com" });
    const p = track(await withEnvironments({ staging: inEnvironment(prod, "staging") }, prod));
    const short = "too-short-1";
    const { code, lines, client } = await runClient(
      projectContext(p),
      [
        { id: 1, value: short },
        { id: 2, value: short },
      ],
      "env",
      "set",
      "staging",
      "--basic-auth",
      "reviewer",
    );
    expect(code).toBe(2);
    expect(lines.at(-1)).toEqual({
      type: "result",
      ok: false,
      exitCode: 2,
      code: "INVALID_INPUT",
      message: "HTTP Basic Auth password must be at least 12 characters long.",
      hint: "Use a passphrase of at least 12 characters.",
    });
    expect(client.chunks.join("")).not.toContain(short);
    const plan = await readArtifact("plan", planFile(p.root, "staging"));
    expect(plan.security.basicAuth).toBeUndefined();
  });

  describe.skipIf(GIT === undefined)("provision", () => {
    it("asks a select, a multiselect and a password for the app's values, and applies only the plan whose hash its approval showed", async () => {
      const base = testPlan({ userSecret: true });
      const p = track(
        await deployProject(
          DeployPlanSchema.parse({
            ...base,
            app: {
              ...base.app,
              env: [
                ...base.app.env,
                { name: "SUPPORT_EMAIL", secret: false, source: "user", optional: true },
              ],
            },
          }),
        ),
      );
      const engine = new FakeEngine();
      const github = new FakeGitHub();
      const ctx = projectContext(p, { services: { runner: namedGit(new DeployRunner()) } });
      withServices(ctx, { provision: provisionServices(engine, github) });
      const unexpected: string[] = [];
      const { code, lines } = await runClient(
        ctx,
        (ask) => {
          const value = (answer: unknown) => ({ id: ask.id, value: answer });
          switch (ask.kind) {
            case "approval":
              return value(ask.phrase ?? true);
            case "select":
              if (ask.message.startsWith("Found ")) return value("pick-optional");
              if (ask.message.startsWith("Production value for SUPPORT_EMAIL")) {
                return value("type");
              }
              if (ask.message.startsWith("Review app environment variables")) {
                return value("confirm");
              }
              break;
            case "multiselect":
              if (ask.message.startsWith("Select optional variables")) {
                return value(["SUPPORT_EMAIL"]);
              }
              break;
            case "password":
              if (ask.message.startsWith("Production value for STRIPE_SECRET_KEY")) {
                return value(SECRETS["the typed API key"]);
              }
              break;
            case "text":
              if (ask.message.startsWith("Production value for SUPPORT_EMAIL")) {
                return value("help@example.com");
              }
              // No age key of the user's own, and no file for a new one yet: no recovery copy.
              if (ask.message.includes("Do you already have an age key")) return value("");
              if (ask.message.startsWith("Where should OpsCrew write your new age key")) {
                return { id: ask.id, cancel: true };
              }
              break;
          }
          unexpected.push(JSON.stringify(ask));
          return { id: ask.id, cancel: true };
        },
        "provision",
      );
      expect(unexpected).toEqual([]);
      expect(code).toBe(0);
      expect(lines.at(-1)).toEqual({ type: "result", ok: true, exitCode: 0 });

      const values = questionAsks(lines).filter((ask) =>
        /^(?:Found |Select optional|Production value|Review app)/.test(ask.message),
      );
      expect(values.map((ask) => [ask.kind, ask.message])).toEqual([
        [
          "select",
          "Found 2 production environment variables (1 required, 1 optional with defaults). How would you like to enter them?",
        ],
        ["multiselect", "Select optional variables to set (space to toggle, enter to confirm)"],
        ["password", "Production value for STRIPE_SECRET_KEY (leave empty to skip)"],
        ["select", "Production value for SUPPORT_EMAIL (optional)"],
        [
          "text",
          "Production value for SUPPORT_EMAIL (optional: leave empty to keep the app's default)",
        ],
        ["select", "Review app environment variables before storing (2 set, 0 unset)"],
      ]);
      expect(values[1]).toEqual({
        type: "ask",
        id: expect.any(Number),
        kind: "multiselect",
        message: "Select optional variables to set (space to toggle, enter to confirm)",
        options: [
          { value: "SUPPORT_EMAIL", label: "SUPPORT_EMAIL", hint: "optional, app default" },
        ],
        required: false,
      });
      expect(values[2]).toEqual({
        type: "ask",
        id: expect.any(Number),
        kind: "password",
        message: "Production value for STRIPE_SECRET_KEY (leave empty to skip)",
      });
      const deployed = parseDotenv(github.secrets.get("OPSCREW_APP_ENV") ?? "");
      expect(deployed.get("STRIPE_SECRET_KEY")).toBe(SECRETS["the typed API key"]);
      expect(deployed.get("SUPPORT_EMAIL")).toBe("help@example.com");
      keepGenerated("generated SESSION_SECRET", deployed.get("SESSION_SECRET"));
      const database = new URL(deployed.get("DATABASE_URL") ?? "postgresql://none");
      keepGenerated("generated database password", decodeURIComponent(database.password));

      // The CLI applied exactly the plan whose hash the approval showed, and the audit log names
      // the person via the client beside that hash.
      const hashes = approvalAsks(lines).flatMap((ask) => ask.planHash ?? []);
      const applied = engine.applied.map((apply) => apply.approval.approvedPlanHash);
      expect(applied).toHaveLength(1);
      expect(hashes).toEqual(applied);
      expect(await auditedApprovals(p)).toContainEqual(
        expect.objectContaining({
          action: "iac-apply",
          target: applied[0],
          decision: "approved",
          detail: expect.stringMatching(/ \(by Ada Lovelace via opscrew-vscode\)$/),
        }),
      );
    });
  });
});

/** A deployed app `shop` whose server is a {@link FakeAddonServer}, as in the `addon` tests. */
async function addonSetup() {
  const p = track(await tempProject());
  const paths = resolveProjectPaths(p.root, { env: p.env });
  await writeArtifact("plan", paths.files.plan, testPlan({ deployed: true, userSecret: false }));
  await recordServerAddress(paths, { ipv4: SERVER_IPV4 });
  const otherApps = await firstAppLook(paths);
  const host = new FakeAddonServer();
  const ctx = projectContext(p, {
    services: {
      runner: namedGit(new GitOnlyRunner()),
      addon: { deployRemote: host.shell, applyHost: host.apply, otherApps },
    },
  });
  /** Beszel's dashboard password and agent token, made before the approval: swept too. */
  const keepBeszelSecrets = async () => {
    const secrets = JSON.parse(await readFile(paths.files.beszelSecrets, "utf8")) as {
      password?: string;
      token?: string;
    };
    keepGenerated("Beszel's generated password", secrets.password);
    keepGenerated("Beszel's generated token", secrets.token);
  };
  const beszel = async () => (await readArtifact("plan", paths.files.plan)).observability?.beszel;
  return { p, ctx, host, keepBeszelSecrets, beszel };
}

describe("approvals in event mode", () => {
  const HOST_PLAN = {
    type: "ask",
    id: 1,
    kind: "approval",
    title: "Run Beszel (its dashboard and agent) on the server",
    planHash: expect.stringMatching(/^[0-9a-f]{64}$/),
  };

  it("addon enable: the approval carries the host plan's hash, only that plan is applied, and the audit log names the person via the client beside it", async () => {
    const s = await addonSetup();
    const { code, lines } = await runClient(
      s.ctx,
      [{ id: 1, value: true }],
      "addon",
      "enable",
      "beszel",
    );
    await s.keepBeszelSecrets();
    expect(code).toBe(0);
    const approvals = approvalAsks(lines);
    expect(asks(lines)).toEqual(approvals);
    expect(approvals).toEqual([expect.objectContaining(HOST_PLAN)]);
    expect(approvals[0]).not.toHaveProperty("phrase");
    const hash = approvals[0]?.planHash;
    expect(s.host.applies.map((apply) => apply.options.approvedHash)).toEqual([hash]);
    expect(await auditedApprovals(s.p)).toContainEqual(
      expect.objectContaining({
        action: "host-apply",
        target: hash,
        decision: "approved",
        detail: `Run Beszel (its dashboard and agent) on the server (by ${APPROVER})`,
      }),
    );
    expect(lines.at(-1)).toEqual({ type: "result", ok: true, exitCode: 0 });
    expect((await s.beszel())?.enabled).toBe(true);
  });

  it("addon enable: an approval left unanswered times out, changes nothing, and the result says no answer came in time", async () => {
    const s = await addonSetup();
    const { code, lines, client } = await runClient(s.ctx, [TIME_OUT], "addon", "enable", "beszel");
    await s.keepBeszelSecrets();
    expect(code).toBe(1);
    expect(asks(lines)).toEqual([expect.objectContaining(HOST_PLAN)]);
    expect(client.timeouts).toEqual([15 * 60_000]);
    expect(lines.at(-1)).toEqual({
      type: "result",
      ok: false,
      exitCode: 1,
      code: "APPROVAL_REFUSED",
      ...TIMED_OUT,
    });
    expect(s.host.applies).toEqual([]);
    expect(await s.beszel()).toBeUndefined();
  });

  it("addon enable: a cancelled approval changes nothing, and the result says it was cancelled", async () => {
    const s = await addonSetup();
    const { code, lines } = await runClient(
      s.ctx,
      [{ id: 1, cancel: true }],
      "addon",
      "enable",
      "beszel",
    );
    await s.keepBeszelSecrets();
    expect(code).toBe(1);
    expect(asks(lines)).toEqual([expect.objectContaining(HOST_PLAN)]);
    expect(lines.at(-1)).toMatchObject({
      type: "result",
      ok: false,
      exitCode: 1,
      code: "APPROVAL_REFUSED",
      message:
        "The host plan was not approved (cancelled by the user). Nothing on the server was changed.",
    });
    expect(s.host.applies).toEqual([]);
    expect(await s.beszel()).toBeUndefined();
  });
});

/** A deployed Hetzner app `shop` with the `destroy` fakes, as the `destroy` tests have it. */
async function destroySetup() {
  const p = track(
    await deployProject(testPlan({ deployed: true, httpAllowedFrom: "any", userSecret: false })),
  );
  const paths = resolveProjectPaths(p.root, { env: p.env });
  await mkdir(paths.files.tfstateDir, { recursive: true });
  await writeFile(
    path.join(paths.files.tfstateDir, "prod.tfstate"),
    '{"version":4,"resources":[{}]}',
  );
  await mkdir(path.join(p.root, "opscrew/infra/prod"), { recursive: true });
  await writeFile(
    path.join(p.root, "opscrew/infra/prod/variables.tf"),
    'variable "delete_protection" {\n  type    = bool\n  default = true\n}\n',
  );
  await mkdir(paths.projectHomeDir, { recursive: true });
  await writeFile(paths.files.statePassphrase, `${"p".repeat(43)}\n`);
  const engine = new ScriptedDestroyEngine();
  const servers = new FakeServers();
  const github = new FakeDestroyGitHub();
  const ctx = projectContext(p, {
    services: {
      runner: namedGit(new DeployRunner()),
      destroy: {
        engine: async () => engine,
        provider: { configured: true, verify: async () => ({ ok: true, message: "ok" }) },
        servers,
        cloudflare: null,
        github,
        sleep: async () => undefined,
        otherApps: await firstAppLook(paths),
      },
    },
  });
  const destroyedAt = async () =>
    (await readArtifact("plan", paths.files.plan)).deployment?.destroyedAt;
  return { ctx, engine, servers, github, destroyedAt };
}

describe.skipIf(GIT === undefined)("a destroy's typed name in event mode", () => {
  const TYPED_NAME = {
    type: "ask",
    id: 1,
    kind: "text",
    message: expect.stringContaining("Type shop to delete everything listed above"),
    placeholder: "shop",
  };

  it("a wrong name is refused, not asked again, and nothing is deleted", async () => {
    const s = await destroySetup();
    const { code, lines } = await runClient(s.ctx, [{ id: 1, value: "shpo" }], "destroy");
    expect(code).toBe(1);
    expect(asks(lines)).toEqual([TYPED_NAME]);
    expect(lines.filter((line) => line.type === "invalid")).toEqual([]);
    expect(lines.at(-1)).toEqual({
      type: "result",
      ok: false,
      exitCode: 1,
      code: "APPROVAL_REFUSED",
      message: expect.stringContaining(
        "name was not confirmed, so nothing was deleted and nothing was changed.",
      ),
      hint: expect.stringContaining("type shop when asked"),
    });
    expect(s.engine.applied).toEqual([]);
    expect(s.servers.snapshots).toEqual([]);
    expect(s.github.deleted).toEqual([]);
    expect(await s.destroyedAt()).toBeUndefined();
  });

  it("the right name deletes, and removing the GitHub secrets is still an approval of its own", async () => {
    const s = await destroySetup();
    const { code, lines } = await runClient(
      s.ctx,
      [
        { id: 1, value: "shop" },
        { id: 2, value: true },
      ],
      "destroy",
      "--no-snapshot",
    );
    expect(code).toBe(0);
    const [typed, secrets] = asks(lines);
    expect(typed).toEqual(TYPED_NAME);
    expect(secrets).toMatchObject({ type: "ask", id: 2, kind: "approval" });
    expect(secrets).not.toHaveProperty("planHash");
    expect(s.engine.applied.map((apply) => apply.kind)).toEqual(["unprotect", "destroy"]);
    expect(s.servers.snapshots).toEqual([]);
    expect(s.github.deleted).toContain("OPSCREW_HOST");
    expect(await s.destroyedAt()).toBeDefined();
    expect(lines.at(-1)).toEqual({ type: "result", ok: true, exitCode: 0 });
  });
});

describe("secrets shown once in event mode", () => {
  it("wordpress install never makes the admin's password, so none is sent or kept anywhere", async () => {
    const prod = testPlan({ deployed: true });
    const p = track(await withEnvironments({ staging: inEnvironment(prod, "staging") }, prod));
    const password = vi.fn(() => SECRETS["the generated password"]);
    const ctx = withServices(projectContext(p), { wordpress: { password } });
    const { code, lines } = await runClient(
      ctx,
      [],
      "wordpress",
      "install",
      "--env",
      "staging",
      "--admin-user",
      "ana",
      "--admin-email",
      "ana@example.com",
    );
    expect(code).toBe(1);
    expect(password).not.toHaveBeenCalled();
    expect(asks(lines)).toEqual([]);
    expect(lines.at(-1)).toMatchObject({
      type: "result",
      ok: false,
      exitCode: 1,
      code: "INTERACTIVE_REQUIRED",
    });
  });
});
