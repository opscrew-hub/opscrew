// Feature 025 (T2515): `opscrew rotate`, its listing, its flags and the dispatch of each name to
// its rotation; `opscrew secrets rotate` moved to `opscrew rotate recovery-key`.
import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  allocateNetwork,
  credentialsRecordFile,
  portainerPasswordFile,
  refreshRecoveryCopy,
  updateServerAddresses,
} from "@opscrew/agents";
import {
  createTestPhaseDeps,
  FAKE_SOPS,
  FakeEngine,
  FakeGitHub,
  FakeHold,
  FakeSops,
  ownPlan,
  ScriptedRunner,
  sitePlan,
  testKeyMaker,
  testPlan,
} from "@opscrew/agents/testing";
import type {
  ApprovalDecision,
  ApprovalHandler,
  ApprovalRequest,
  GitPlatformClient,
  IacRunOptions,
  RemoteExec,
} from "@opscrew/contracts";
import {
  AGE_IDENTITY_LINE,
  ageKeyKind,
  agePostQuantumAvailable,
  generateAgeIdentity,
  prepareProjectHome,
  resolveProjectPaths,
  tfstateFile,
} from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { serviceSpec } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import type { CliServices } from "../deps";
import { type DeployProject, DeployRunner, deployProject } from "../ui/__fixtures__/deploy";
import {
  auditText,
  CANCEL,
  GIT,
  git,
  projectContext,
  run,
  ScriptedPrompts,
} from "../ui/__fixtures__/harness";
import { rotationApprovals } from "./rotate";

let project: DeployProject | undefined;
afterEach(async () => {
  await project?.cleanup();
  project = undefined;
});

/** Approves everything (the scripted human). */
class ApproveAll implements ApprovalHandler {
  readonly requests: ApprovalRequest[] = [];
  async request(request: ApprovalRequest): Promise<ApprovalDecision> {
    this.requests.push(request);
    return { approved: true, approver: "test", decidedAt: "2026-11-09T12:00:00.000Z" };
  }
}

const DB_PASSWORD = fakeSecret("generic-password", "cli-rotate-db");
const SESSION_SECRET = fakeSecret("generic-password", "cli-rotate-session");
const DEPLOY_KEY = fakeSecret("private-key-pem", "cli-rotate-deploy-key");
const HCLOUD_TOKEN = fakeSecret("hcloud-token", "cli-rotate");

/** GitHub's fake whose deploy runs, started to put new values in place, pass. */
class SiteGitHub extends FakeGitHub {
  /** The jobs of a run whose deploy ran, whatever the app's target. */
  async runAttemptJobs() {
    return ["Deploy to the server", "Deploy to Cloudflare", "Check the LinuxGSM service"].map(
      (name) => ({ name, conclusion: "success" }),
    );
  }
  async waitForWorkflowRun(_owner: string, _repo: string, options: { runId: number }) {
    return {
      id: options.runId,
      status: "completed" as const,
      conclusion: "success",
      htmlUrl: `https://github.com/acme/shop/actions/runs/${options.runId}`,
      headSha: "abc1234def",
    };
  }
}

/** A deployed Hetzner app (`plan`), with what provision leaves on this computer for it. */
async function setup(
  plan: DeployPlan = testPlan({ deployed: true, userSecret: false }),
  origin?: string,
) {
  project = await deployProject(plan);
  if (origin !== undefined) {
    await git(project.env, project.root, "remote", "set-url", "origin", origin);
    // deployProject cached the GitHub origin's home for this project.
    prepareProjectHome(project.root, { env: project.env });
  }
  project.env.OPSCREW_SOPS_BIN = FAKE_SOPS;
  const home = resolveProjectPaths(project.root, { env: project.env }).projectHomeDir;
  await mkdir(home, { recursive: true });
  await writeFile(
    path.join(home, "generated_values.json"),
    `${JSON.stringify({ dbPassword: DB_PASSWORD, env: { SESSION_SECRET } })}\n`,
  );
  await writeFile(path.join(home, "deploy_key"), `${DEPLOY_KEY}\n`);
  return project;
}

/** A run's context: a script unless `interactive`, GitHub faked, every approval given by default. */
function context(
  p: DeployProject,
  sops: FakeSops,
  options: {
    interactive?: boolean;
    prompts?: ScriptedPrompts;
    approvals?: ApprovalHandler | null;
    services?: CliServices;
  } = {},
) {
  const github = new FakeGitHub();
  const ctx = projectContext(p, {
    interactive: options.interactive ?? false,
    services: {
      runner: sops.runner(new DeployRunner()),
      clock: { now: () => new Date("2026-11-09T12:00:00.000Z") },
      ...(options.approvals === null
        ? {}
        : { approvalHandler: options.approvals ?? new ApproveAll() }),
      ...(options.prompts !== undefined ? { prompts: options.prompts } : {}),
      provision: { github },
      ...options.services,
    },
  });
  return { ctx, github };
}

/** The key line of a key file OpsCrew wrote. */
async function identityIn(file: string): Promise<string> {
  const line = (await readFile(file, "utf8"))
    .split("\n")
    .find((text) => AGE_IDENTITY_LINE.test(text));
  if (line === undefined) throw new Error(`no age key in ${file}`);
  expect(ageKeyKind(line)).toBe(agePostQuantumAvailable() ? "post-quantum" : "legacy");
  return line;
}

/** The project's first recovery copy, committed (its key in `keyFile`). */
async function withCopy(p: DeployProject, sops: FakeSops) {
  const keyFile = path.join(p.dir, "age-key.txt");
  const first = await refreshRecoveryCopy(
    await createTestPhaseDeps({
      root: p.root,
      env: p.env,
      runner: sops.runner(new ScriptedRunner()),
    }),
    { app: { name: "shop" } },
    { repositoryPrivate: async () => true, keyOut: async () => keyFile },
  );
  if (!first.changed) throw new Error("expected the first copy");
  for (const file of first.repositoryFiles) {
    await mkdir(path.dirname(path.join(p.root, file.path)), { recursive: true });
    await writeFile(path.join(p.root, file.path), file.content);
  }
  await git(p.env, p.root, "add", "opscrew");
  await git(p.env, p.root, "commit", "-q", "-m", "copy");
  return { keyFile, identity: await identityIn(keyFile) };
}

const HASH = "ab".repeat(32);

/** The GitHub client a key's rotation follows its proof with. */
type RotateGitHub = NonNullable<CliServices["rotate"]>["github"];

/** The state passphrase and a plain infrastructure state, as provision leaves them here. */
async function withState(
  p: DeployProject,
  passphrase = fakeSecret("generic-password", "cli-rotate-state-file"),
) {
  const paths = resolveProjectPaths(p.root, { env: p.env });
  await mkdir(path.dirname(paths.files.statePassphrase), { recursive: true });
  await writeFile(paths.files.statePassphrase, `${passphrase}\n`);
  await mkdir(path.dirname(tfstateFile(paths)), { recursive: true });
  await writeFile(tfstateFile(paths), `${JSON.stringify({ version: 4, resources: [] })}\n`);
  return paths;
}

/**
 * An engine whose state opens with the current passphrase `current` until a plan rewrote it, and
 * with the new one alone from then on.
 */
class RewritingEngine extends FakeEngine {
  constructor(private readonly current: string) {
    super({ changes: [] });
  }
  override readonly stateResources = async (
    _file: string,
    options?: IacRunOptions,
  ): Promise<string[]> => {
    const withCurrent = (options?.env?.TF_ENCRYPTION ?? "").includes(this.current);
    if (withCurrent !== (this.applied.length === 0)) throw new Error("Failed to decrypt the state");
    return [];
  };
}

describe("opscrew rotate", () => {
  it("lists its names, flags and examples in its help", async () => {
    const p = await setup();
    const { ctx } = context(p, new FakeSops());
    expect(await run(ctx, "rotate", "--help")).toBe(0);
    for (const text of [
      "[names...]",
      "--all",
      "--json",
      "--approve <hash>",
      "--confirm <app>",
      "--undo",
      "--qr",
      "--key-out <path>",
      "--no-backup",
      "--app <key>",
      "--env <name>",
      "opscrew rotate grant:laptop/cache",
      "opscrew rotate controller-token",
    ]) {
      expect(ctx.output, text).toContain(text);
    }
    const secrets = context(p, new FakeSops()).ctx;
    expect(await run(secrets, "secrets", "--help")).toBe(0);
    expect(secrets.output).not.toMatch(/^\s+rotate\b/m);
  });

  it.each([["check-key"], ["data-key"], ["github"]])(
    "refuses %s for a repository on GitLab before any change, and says why it has none",
    async (name) => {
      const base = testPlan({ deployed: true, userSecret: false });
      const p = await setup(
        DeployPlanSchema.parse({
          ...base,
          supplyChain: { ...base.supplyChain, sign: false },
          cicd: {
            provider: "gitlab-ci",
            registry: "gitlab-registry",
            workflowPath: ".gitlab-ci.yml",
            branch: "main",
            deployTags: { enabled: false },
          },
        }),
      );
      const approvals = new ApproveAll();
      const { ctx } = context(p, new FakeSops(), { approvals });
      expect(await run(ctx, "rotate", name)).not.toBe(0);
      expect(ctx.errors).toMatch(
        /(This|this) (one|repository) is on GitLab\b.* Nothing was changed\./,
      );
      expect(ctx.errors).toContain("opscrew values set <name>");
      expect(approvals.requests).toEqual([]);
    },
  );

  it("lists every credential with how it rotates and its date, as text and JSON, recording nothing", async () => {
    const base = testPlan({ deployed: true, userSecret: false });
    const p = await setup(
      DeployPlanSchema.parse({
        ...base,
        deployment: { ...base.deployment, firstDeployAt: "2026-10-11T11:00:00.000Z" },
      }),
    );
    p.env.HCLOUD_TOKEN = HCLOUD_TOKEN;
    const paths = resolveProjectPaths(p.root, { env: p.env });
    await mkdir(path.dirname(credentialsRecordFile(paths)), { recursive: true });
    await writeFile(
      credentialsRecordFile(paths),
      "schemaVersion: 1\nenvironments:\n  prod:\n    db:\n      rotatedAt: 2026-11-01T09:00:00.000Z\n      generation: 2\n",
    );
    const { ctx } = context(p, new FakeSops());
    expect(await run(ctx, "rotate"), ctx.errors).toBe(0);
    expect(ctx.output).toContain(
      "The credentials OpsCrew made for shop in prod (`opscrew rotate <name>` rotates one):",
    );
    expect(ctx.output).toContain(
      "- db: a short swap: new connections fail for up to 31 seconds; rotated 2026-11-01, 8 days ago.",
    );
    expect(ctx.output).toContain(
      "- app:SESSION_SECRET: the app's users are logged out, or its issued tokens stop working; since the first deploy, 2026-10-11, 29 days ago.",
    );
    expect(ctx.output).toContain("- deploy-key: seamless:");
    expect(ctx.output).toContain("Your own tokens (make the new one at its provider");
    expect(ctx.output).toContain("- hetzner (HCLOUD_TOKEN): date unknown.");

    const json = context(p, new FakeSops()).ctx;
    expect(await run(json, "rotate", "--json"), json.errors).toBe(0);
    const listed = JSON.parse(json.output) as {
      app: string;
      environment: string;
      credentials: { name: string; kind: string; variable?: string }[];
    };
    expect(listed).toMatchObject({ app: "shop", environment: "prod" });
    expect(listed.credentials.map((c) => c.name)).toEqual(
      expect.arrayContaining([
        "db",
        "app",
        "app:SESSION_SECRET",
        "deploy-key",
        "hetzner",
        "github",
      ]),
    );
    expect(listed.credentials.find((c) => c.name === "hetzner")).toMatchObject({
      kind: "user-token",
      variable: "HCLOUD_TOKEN",
    });
    const said = `${ctx.output}${ctx.errors}${json.output}${json.errors}`;
    for (const secret of [DB_PASSWORD, SESSION_SECRET, HCLOUD_TOKEN]) {
      expect(said).not.toContain(secret);
    }
    // The listing never records a token's first-seen date.
    expect(await readdir(paths.homeDir)).not.toContain("token-dates.json");
  });

  it("refuses flags that don't go with the names, before anything is read", async () => {
    const p = await setup();
    const cases: [string[], string][] = [
      [["--json", "db"], "--json goes only with the list"],
      [["db", "--qr"], "--qr goes only with network and device:<name>"],
      [["tunnel-token", "--approve", HASH], "rotates only in a terminal"],
      [["preview-token", "--approve", HASH], "rotates only in a terminal"],
      [["preview-token", "--confirm", "shop-preview"], "rotates only in a terminal"],
      [["preview-token"], "rotates only in a terminal"],
      [["network", "db"], "network rotates on its own"],
      [["vault:db"], "vault:db is not a name `opscrew rotate` takes."],
      [["grant:laptop"], "grant:laptop is not a name"],
      [["deploy-key", "--undo"], "--undo goes only with services, app secrets and device logins"],
      [["--undo"], "--undo goes with a rotation: name the credential to rotate."],
      [["--all", "db"], "Use either --all or the names to rotate."],
      [
        ["db", "--key-out", "key.txt"],
        "--key-out, --backup and --no-backup go only with recovery-key",
      ],
      [["db", "--approve", "not-a-hash"], "--approve expects the 64-character SHA-256 hash"],
      [
        ["network", "--confirm", "shop"],
        "--confirm goes only with the app's secrets, access-token, deploy-key and ghcr",
      ],
      // --yes publishes a rotation's record, so it needs a rotation.
      [["--yes"], "--yes goes with a rotation: name the credential to rotate."],
      [["db", "--drop-previous"], "--drop-previous goes only with app"],
    ];
    for (const [args, error] of cases) {
      const { ctx } = context(p, new FakeSops());
      expect(await run(ctx, "rotate", ...args), args.join(" ")).toBe(2);
      expect(ctx.errors, args.join(" ")).toContain(error);
    }
  });

  it.skipIf(GIT === undefined)(
    "takes each name to its own rotation, which refuses what the environment does not have",
    async () => {
      const p = await setup();
      const cases: [string[], string][] = [
        [["cache"], "cache is no service of shop. Nothing was changed."],
        [["network"], "shop has no private network, so it has no WireGuard key to rotate."],
        [["device:phone"], "Device phone is not on shop's private network"],
        [["access-token"], "prod has no Cloudflare Access service token"],
        [["tunnel-token"], "prod has no Cloudflare Tunnel, so it has no tunnel token."],
        [["portainer"], "OpsCrew did not install Portainer for prod"],
        // Its plan asks for the app and the environment (100), so the app's name alone is refused.
        [["controller-token", "--confirm", "shop"], "Give --confirm shop-prod."],
        [["controller-token", "--confirm", "shop-prod"], "no pool of servers on demand"],
        [["beszel"], "Beszel is off in prod, so it has no credentials to rotate."],
        [["hetzner"], "HCLOUD_TOKEN is not set, so there is no new"],
        [["app:STRIPE_SECRET_KEY"], "STRIPE_SECRET_KEY is no secret OpsCrew generated for shop"],
      ];
      for (const [args, error] of cases) {
        const { ctx } = context(p, new FakeSops());
        expect(await run(ctx, "rotate", ...args), args.join(" ")).not.toBe(0);
        expect(ctx.errors, args.join(" ")).toContain(error);
      }
    },
  );

  it("takes the controller token's printed --approve and --confirm in a script (100, T10021)", async () => {
    const { ctx } = context(await setup(), new FakeSops());
    const base: ApprovalHandler = {
      request: async () => ({
        approved: false,
        approver: "test",
        decidedAt: "2026-11-09T12:00:00.000Z",
      }),
    };
    const clock = { now: () => new Date("2026-11-09T12:00:00.000Z") };
    const request: ApprovalRequest = {
      kind: "host-apply",
      title: "Install the controller token",
      details: "",
      planHash: HASH,
      confirmPhrase: "shop-prod",
    };
    for (const [confirm, approved] of [
      ["shop-prod", true],
      ["shop", false],
    ] as const) {
      const handler = rotationApprovals(ctx, { hashes: [HASH], confirm, yes: false })(base, clock);
      expect((await handler.request(request)).approved, confirm).toBe(approved);
    }
  });

  it("--yes approves only the record's push and pull request, never a rotation's plan", async () => {
    const p = await setup();
    const asked: ApprovalRequest[] = [];
    const base: ApprovalHandler = {
      request: async (request) => {
        asked.push(request);
        return { approved: false, approver: "test", decidedAt: "2026-11-09T12:00:00.000Z" };
      },
    };
    const { ctx } = context(p, new FakeSops());
    const handler = rotationApprovals(ctx, { hashes: [], confirm: undefined, yes: true })(base, {
      now: () => new Date("2026-11-09T12:00:00.000Z"),
    });
    for (const kind of ["git-push", "pull-request"] as const) {
      expect((await handler.request({ kind, title: kind, details: "" })).approved, kind).toBe(true);
    }
    const rotations = [
      "github-secrets",
      "remote-exec",
      "iac-apply",
      "host-apply",
      "stack-apply",
      "cloudflare-apply",
    ] as const;
    for (const kind of rotations) {
      const request = { kind, title: kind, details: "", planHash: HASH };
      expect((await handler.request(request)).approved, kind).toBe(false);
    }
    expect(asked.map((request) => request.kind)).toEqual([...rotations]);
  });

  it.skipIf(GIT === undefined)(
    "shows a refused plan's lines in a script, also of a rotation that loses nothing",
    async () => {
      const plan = testPlan({ deployed: true, userSecret: false });
      const p = await setup(plan);
      // The app's server runs db on the catalog's start command and has the app's settings.
      const db = plan.services.find((service) => service.name === "db");
      if (db === undefined) throw new Error("testPlan has no db");
      const spec = serviceSpec(db.kind);
      const start = { plan, service: db, secretRef: () => "" };
      const starts = [
        `entrypoint db ${JSON.stringify(spec.entrypoint?.(start) ?? ["docker-entrypoint.sh"])}`,
        `cmd db ${JSON.stringify(spec.command?.(start) ?? [db.kind])}`,
      ].join("\n");
      const remote = (host: string): RemoteExec => ({
        host,
        run: async (command) => ({
          exitCode: 0,
          stdout: command.includes("for s in db") ? `${starts}\n` : "",
          stderr: "",
        }),
      });
      const services: CliServices = { provision: { github: new FakeGitHub(), remote } };
      const { ctx } = context(p, new FakeSops(), { approvals: null, services });
      expect(await run(ctx, "rotate", "db")).toBe(1);
      expect(ctx.errors).toMatch(/--approve [0-9a-f]{64}/);
      // The window line comes before the refusal's hint.
      expect(ctx.output).toContain("a short swap: new connections the running app opens to");
      expect(ctx.output).toMatch(/Rotation hash: [0-9a-f]{64}/);
      expect(`${ctx.output}${ctx.errors}`).not.toContain(DB_PASSWORD);
    },
  );

  it.skipIf(GIT === undefined)(
    "rotates the state passphrase in a script: refused with its plan's hash, stepped back from with --undo, then a saved plan applied by its hash",
    async () => {
      const p = await setup();
      const sops = new FakeSops();
      await withCopy(p, sops);
      const passphrase = fakeSecret("generic-password", "cli-rotate-state");
      const paths = await withState(p, passphrase);
      const engine = new RewritingEngine(passphrase);
      const services = { provision: { github: new FakeGitHub(), engine: async () => engine } };

      // Refused, then stepped back from with --undo: the new passphrase is gone.
      const next = `${paths.files.statePassphrase}.next`;
      const stepped = context(p, sops, { approvals: null, services });
      expect(await run(stepped.ctx, "rotate", "state-passphrase")).toBe(1);
      expect(stepped.ctx.errors).toContain(
        "To step back instead, run `opscrew rotate state-passphrase --undo`.",
      );
      const undone = context(p, sops, { approvals: null, services });
      expect(await run(undone.ctx, "rotate", "state-passphrase", "--undo"), undone.ctx.errors).toBe(
        0,
      );
      await expect(stat(next)).rejects.toThrow();

      const first = context(p, sops, { approvals: null, services });
      expect(await run(first.ctx, "rotate", "state-passphrase")).toBe(1);
      const hash = /--approve ([0-9a-f]{64}) added/.exec(first.ctx.errors)?.[1] as string;
      expect(first.ctx.errors).toContain(
        `To apply this saved plan in a script, run \`opscrew rotate state-passphrase\` again with the flags you gave (each --approve <hash> too) and --approve ${hash} added.`,
      );
      expect(await readFile(paths.files.statePassphrase, "utf8")).toBe(`${passphrase}\n`);

      const second = context(p, sops, { approvals: null, services });
      const code = await run(second.ctx, "rotate", "state-passphrase", "--approve", hash, "--yes");
      expect(code, second.ctx.errors).toBe(0);
      // One plan per refused run; the approved run applied the saved one.
      expect(engine.calls.filter((call) => call === "plan")).toHaveLength(2);
      expect(engine.applied.map((applied) => applied.approval.approvedPlanHash)).toEqual([hash]);
      expect((await readFile(paths.files.statePassphrase, "utf8")).trim()).not.toBe(passphrase);
      expect(`${first.ctx.output}${first.ctx.errors}${second.ctx.output}`).not.toContain(
        passphrase,
      );
    },
  );

  it.skipIf(GIT === undefined)(
    "rotates the deploy key on Hetzner in a script: refused with the provider plan's hash, then finished with both hashes and --confirm",
    async () => {
      const p = await setup();
      const sops = new FakeSops();
      await withCopy(p, sops);
      const paths = await withState(p);
      const old = `ssh-ed25519 ${randomBytes(32).toString("base64")} opscrew-deploy@old`;
      await writeFile(paths.files.deployKeyPub, `${old}\n`);
      // The root's variables provision committed, with the old key.
      const plan = testPlan({ deployed: true, userSecret: false });
      const tfvars = `${plan.infra.dir}/terraform.tfvars.json`;
      await mkdir(path.join(p.root, plan.infra.dir), { recursive: true });
      await writeFile(
        path.join(p.root, tfvars),
        `${JSON.stringify({ app_name: "shop", deploy_ssh_public_key: old }, null, 2)}\n`,
      );
      await git(p.env, p.root, "add", tfvars);
      await git(p.env, p.root, "commit", "-q", "-m", "infra");
      const engine = new FakeEngine({
        changes: [
          {
            address: "module.server.hcloud_ssh_key.deploy[0]",
            type: "hcloud_ssh_key",
            name: "deploy",
            provider: "registry.opentofu.org/hetznercloud/hcloud",
            action: "replace",
          },
        ],
      });
      // The deploy user's shell on the server takes every key script; the deploy run passes.
      const remote = (host: string): RemoteExec => ({
        host,
        run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      });
      const services: CliServices = {
        provision: { github: new FakeGitHub(), engine: async () => engine, remote },
        rotate: { github: new SiteGitHub() as unknown as RotateGitHub },
      };
      const script = (...args: string[]) => {
        const { ctx } = context(p, sops, { approvals: null, services });
        return run(ctx, "rotate", "deploy-key", ...args).then((code) => ({ code, ctx }));
      };

      // The rotation's own plan names its hash.
      const start = await script();
      expect(start.code).toBe(1);
      const rotation = /--approve ([0-9a-f]{64})/.exec(start.ctx.errors)?.[1] as string;

      // Run 1: the key is replaced on the server; the provider's copy is refused with its hash.
      const first = await script("--approve", rotation);
      expect(first.code).toBe(1);
      const provider = /--approve ([0-9a-f]{64}) --confirm shop added/.exec(
        first.ctx.errors,
      )?.[1] as string;
      expect(provider).not.toBe(rotation);
      expect(first.ctx.errors).toContain(
        `To apply this saved plan in a script, run \`opscrew rotate deploy-key\` again with the flags you gave (each --approve <hash> too) and --approve ${provider} --confirm shop added.`,
      );
      expect(first.ctx.errors).not.toContain("Then run");

      // Run 2: both hashes and the app's name; the saved plan is applied, none made again.
      const second = await script(
        "--approve",
        rotation,
        "--approve",
        provider,
        "--confirm",
        "shop",
        "--yes",
      );
      expect(second.code, second.ctx.errors).toBe(0);
      expect(engine.calls.filter((call) => call === "plan")).toHaveLength(1);
      expect(engine.applied.map((applied) => applied.approval.approvedPlanHash)).toEqual([
        provider,
      ]);
      // The new key is in the root's variables, committed with the rotation's record.
      const fresh = (await readFile(paths.files.deployKeyPub, "utf8")).trim();
      expect(fresh).not.toBe(old);
      const committed = await git(p.env, p.root, "show", `HEAD:${tfvars}`);
      expect(JSON.parse(committed)).toEqual({ app_name: "shop", deploy_ssh_public_key: fresh });
      const changed = await git(p.env, p.root, "show", "--name-only", "--format=", "HEAD");
      const record = path.relative(p.root, credentialsRecordFile(paths)).replaceAll("\\", "/");
      expect(changed.split("\n")).toEqual(expect.arrayContaining([tfvars, record]));
      expect(second.ctx.output).not.toContain("Run `opscrew provision");
    },
  );

  it.skipIf(GIT === undefined)(
    "replaces the Access token in a script by the saved plan the refused run named",
    async () => {
      const p = await setup(ownPlan({ access: "tunnel", deployed: true }));
      const sops = new FakeSops();
      await withCopy(p, sops);
      const paths = await withState(p);
      // The deploys are kept away on the app's server too.
      await updateServerAddresses(paths, (current) => ({
        ...current,
        own: { host: "192.0.2.50", port: 22, user: "admin", agent: true },
      }));
      const engine = new FakeEngine({
        changes: [
          {
            address: "module.access.cloudflare_zero_trust_access_service_token.ssh[0]",
            type: "cloudflare_zero_trust_access_service_token",
            name: "ssh",
            provider: "registry.opentofu.org/cloudflare/cloudflare",
            action: "replace",
          },
        ],
        outputs: {
          deploy_service_token_client_id: randomBytes(16).toString("hex"),
          deploy_service_token_client_secret: randomBytes(32).toString("hex"),
        },
      });
      const hold = new FakeHold();
      const services: CliServices = {
        provision: {
          github: new FakeGitHub(),
          engine: async () => engine,
          remote: (host) => ({
            host,
            run: async (command, options) =>
              hold.answer(command, options?.input) ?? { exitCode: 0, stdout: "", stderr: "" },
          }),
          sleep: async () => {},
        },
      };
      const script = (...args: string[]) => {
        const { ctx } = context(p, sops, { approvals: null, services });
        return run(ctx, "rotate", "access-token", ...args).then((code) => ({ code, ctx }));
      };
      const first = await script();
      expect(first.code).toBe(1);
      expect(first.ctx.errors).toContain("--confirm shop added");
      const hash = /--approve ([0-9a-f]{64}) --confirm shop added/.exec(
        first.ctx.errors,
      )?.[1] as string;
      expect(hash).toMatch(/^[0-9a-f]{64}$/);

      const second = await script("--approve", hash, "--confirm", "shop", "--yes");
      expect(second.code, second.ctx.errors).toBe(0);
      expect(engine.calls.filter((call) => call === "plan")).toHaveLength(1);
      expect(engine.applied.map((applied) => applied.approval.approvedPlanHash)).toEqual([hash]);
      expect(hold.line).toBeUndefined();
    },
  );

  it.skipIf(GIT === undefined)(
    "stops before any change for an age key this computer doesn't know, or another computer's copy",
    async () => {
      const p = await setup();
      const sops = new FakeSops();
      await withCopy(p, sops);
      const rule = path.join(p.root, "opscrew", ".sops.yaml");
      const own = await readFile(rule, "utf8");
      const stops = async (text: string) => {
        for (const names of [["db"], ["deploy-key"], ["storage-links"], ["--all"]]) {
          const approvals = new ApproveAll();
          const { ctx, github } = context(p, sops, { approvals });
          expect(await run(ctx, "rotate", ...names), names.join()).not.toBe(0);
          expect(ctx.errors, names.join()).toContain(text);
          expect(approvals.requests).toEqual([]);
          expect(github.secrets.size).toBe(0);
        }
      };
      const other = generateAgeIdentity().recipient;
      await writeFile(rule, own.replace(/(age: )(\S+)/, `$1$2,${other}`));
      await stops("now names the age key");
      await writeFile(rule, own);
      await writeFile(path.join(p.root, "opscrew", "secrets.sops.json"), "{}\n");
      await stops("is not the copy this computer last wrote");
    },
  );

  it("forgets an add-on's rotation that was never approved with --undo, and refuses otherwise", async () => {
    const p = await setup();
    const none = context(p, new FakeSops()).ctx;
    expect(await run(none, "rotate", "monitoring", "--undo")).toBe(1);
    expect(none.errors).toContain(
      "No rotation of monitoring is unfinished in prod, so there is nothing to undo.",
    );

    const home = resolveProjectPaths(p.root, { env: p.env }).projectHomeDir;
    const pending = path.join(home, "pending_rotation.json");
    const pair = {
      old: fakeSecret("generic-password", "cli-grafana-old"),
      new: fakeSecret("generic-password", "cli-grafana-new"),
    };
    const write = (step: string) =>
      writeFile(
        pending,
        `${JSON.stringify({
          names: ["monitoring"],
          services: { monitoring: { grafanaAdminPassword: pair } },
          hash: "0".repeat(64),
          step,
        })}\n`,
      );
    await write("switched");
    const begun = context(p, new FakeSops()).ctx;
    expect(await run(begun, "rotate", "monitoring", "--undo")).toBe(1);
    expect(begun.errors).toContain("an add-on's rotation only goes forward, so it can't be undone");
    expect(begun.errors).toContain("`opscrew rotate monitoring` to finish it");

    await write("planned");
    const planned = context(p, new FakeSops()).ctx;
    expect(await run(planned, "rotate", "monitoring", "--undo"), planned.errors).toBe(0);
    expect(planned.output).toContain("Forgot the rotation of monitoring in prod");
    await expect(stat(pending)).rejects.toThrow();
    const said = `${begun.output}${begun.errors}${planned.output}${planned.errors}`;
    expect(said).not.toContain(pair.old);
    expect(said).not.toContain(pair.new);
  });

  it.skipIf(GIT === undefined)(
    "approves a rotation's plan in a script only by --approve and its hash; --yes publishes the record",
    async () => {
      const plan = DeployPlanSchema.parse({
        ...testPlan({ deployed: true, userSecret: false }),
        portainer: { enabled: true, version: "2.33.1", access: "local" },
      });
      const p = await setup(plan);
      const paths = resolveProjectPaths(p.root, { env: p.env });
      const current = fakeSecret("generic-password", "cli-portainer-current");
      await writeFile(portainerPasswordFile(paths), `${current}\n`);
      const inputs: string[] = [];
      const remote = (host: string): RemoteExec => ({
        host,
        run: async (_command, options) => {
          inputs.push(options?.input ?? "");
          return { exitCode: 0, stdout: "opscrew-rotate: portainer changed\n", stderr: "" };
        },
      });
      const github = new FakeGitHub();
      const services: CliServices = { provision: { github, remote } };

      // --yes never approves the rotation's own plan.
      const refused = context(p, new FakeSops(), { approvals: null, services }).ctx;
      expect(await run(refused, "rotate", "portainer", "--yes")).toBe(1);
      const hash = /--approve ([0-9a-f]{64})/.exec(refused.errors)?.[1];
      expect(hash, refused.errors).toBeDefined();
      expect(inputs).toEqual([]);

      const { ctx } = context(p, new FakeSops(), { approvals: null, services });
      expect(
        await run(ctx, "rotate", "portainer", "--approve", hash as string, "--yes"),
        ctx.errors,
      ).toBe(0);
      expect(ctx.output).toContain("(approved with --approve)");
      expect(inputs.some((input) => input.startsWith(`${current}\n`))).toBe(true);
      const next = (await readFile(portainerPasswordFile(paths), "utf8")).trim();
      expect(next).not.toBe(current);
      // With --yes, the record of the rotation is pushed and proposed in the deploy pull request.
      expect(
        await git(p.env, p.bare, "show", "opscrew/deploy-setup:opscrew/credentials.yaml"),
      ).toContain("portainer:");
      expect(github.pulls).toEqual([expect.objectContaining({ head: "opscrew/deploy-setup" })]);
      const said = `${refused.output}${refused.errors}${ctx.output}${ctx.errors}${await auditText(p)}`;
      expect(said).not.toContain(current);
      expect(said).not.toContain(next);
    },
  );

  it.skipIf(GIT === undefined)(
    "takes a lossy app secret in a script only with --confirm <app> and --approve <hash>",
    async () => {
      const base = sitePlan({ render: "ssr", deployed: true });
      const plan = DeployPlanSchema.parse({
        ...base,
        app: { ...base.app, env: [{ name: "SESSION_SECRET", secret: true, source: "generated" }] },
      });
      const p = await setup(plan);
      const github = new SiteGitHub();
      const services: CliServices = { provision: { github }, rotate: { github } };

      const refused = context(p, new FakeSops(), { approvals: null, services }).ctx;
      expect(await run(refused, "rotate", "app:SESSION_SECRET")).toBe(1);
      expect(refused.errors).toContain("--confirm example-app");
      // The request is shown first, with its hash and what it costs.
      expect(refused.output).toContain("Every user of example-app is logged out");
      const hash = /Rotation hash: ([0-9a-f]{64})/.exec(refused.output)?.[1];
      expect(hash, refused.output).toBeDefined();
      expect(github.secrets.size).toBe(0);

      const hashOnly = context(p, new FakeSops(), { approvals: null, services }).ctx;
      expect(await run(hashOnly, "rotate", "app:SESSION_SECRET", "--approve", hash as string)).toBe(
        1,
      );
      expect(github.secrets.size).toBe(0);

      const { ctx } = context(p, new FakeSops(), { approvals: null, services });
      expect(
        await run(
          ctx,
          "rotate",
          "app:SESSION_SECRET",
          "--confirm",
          "example-app",
          "--approve",
          hash as string,
        ),
        ctx.errors,
      ).toBe(0);
      expect(ctx.output).toContain("(confirmed with --confirm example-app)");
      expect(github.secrets.size).toBeGreaterThan(0);
      expect(github.dispatches).toHaveLength(1);
      const said = `${refused.output}${refused.errors}${ctx.output}${ctx.errors}`;
      expect(said).not.toContain(SESSION_SECRET);
      for (const value of github.secrets.values()) expect(said).not.toContain(value);
    },
  );

  describe.skipIf(GIT === undefined)(
    "recovery-key, which took over `opscrew secrets rotate`",
    () => {
      it("writes a new key only to --key-out and proposes the copy in a pull request", async () => {
        const p = await setup();
        const sops = new FakeSops();
        const { identity } = await withCopy(p, sops);
        const keyOut = path.join(p.dir, "new-key.txt");
        const { ctx, github } = context(p, sops);
        expect(await run(ctx, "rotate", "recovery-key", "--key-out", keyOut), ctx.errors).toBe(0);

        const fresh = await identityIn(keyOut);
        expect(fresh).not.toBe(identity);
        expect(ctx.output).toContain(`OpsCrew wrote your new age key to ${keyOut}.`);
        expect(github.pulls).toEqual([expect.objectContaining({ head: "opscrew/deploy-setup" })]);
        expect(ctx.output).toContain("Pull request: https://github.com/acme/shop/pull/7");
        expect(
          await git(p.env, p.root, "show", "opscrew/deploy-setup:opscrew/credentials.yaml"),
        ).toContain("recovery-key:");
        expect(`${ctx.output}${ctx.errors}${await auditText(p)}`).not.toContain(fresh);
      });

      it("works on Bitbucket, and says when to replace the key stored there", async () => {
        const base = testPlan({ deployed: true, userSecret: false });
        const p = await setup(
          DeployPlanSchema.parse({
            ...base,
            dns: { provider: "none", proxied: false },
            supplyChain: { ...base.supplyChain, sign: false },
            cicd: {
              provider: "bitbucket-pipelines",
              registry: "bitbucket-packages",
              branch: "main",
            },
          }),
          "https://bitbucket.org/acme/shop.git",
        );
        const sops = new FakeSops();
        await withCopy(p, sops);
        const url = "https://bitbucket.org/acme/shop/pull-requests/7";
        const github = new FakeGitHub();
        const gitPlatform = {
          getRepo: async () => ({ private: true, defaultBranch: "main" }),
          environmentCapability: async () => ({ available: true, protectedAvailable: false }),
          secretExists: async (_remote: unknown, name: string, o?: { environment?: string }) =>
            name === "OPSCREW_RECOVERY_KEY" && o?.environment === "opscrew-cloud",
          findOpenChangeRequest: async () => undefined,
          createChangeRequest: async () => ({ number: 7, url }),
        } as unknown as GitPlatformClient;
        const { ctx } = context(p, sops, { services: { provision: { github, gitPlatform } } });
        const keyOut = path.join(p.dir, "new-key.txt");
        expect(await run(ctx, "rotate", "recovery-key", "--key-out", keyOut), ctx.errors).toBe(0);
        expect(ctx.output).toContain(`Pull request: ${url}`);
        expect(ctx.output).toContain("Repository settings > Deployments > opscrew-cloud");
        expect(github.pulls).toEqual([]);
        expect(`${ctx.output}${ctx.errors}`).not.toContain(await identityIn(keyOut));
      });

      it("asks for the key file in a terminal and refuses a script without --key-out", async () => {
        const p = await setup();
        const sops = new FakeSops();
        await withCopy(p, sops);
        const script = context(p, sops).ctx;
        expect(await run(script, "rotate", "recovery-key")).toBe(2);
        expect(script.errors).toContain("OpsCrew never prints a key");
        expect(script.errors).toContain("`opscrew rotate recovery-key` in a terminal");

        const cancel = context(p, sops, {
          interactive: true,
          prompts: new ScriptedPrompts([CANCEL]),
        }).ctx;
        expect(await run(cancel, "rotate", "recovery-key")).toBe(1);
        expect(cancel.errors).toContain("You cancelled the key rotation, so nothing was written.");

        const keyOut = path.join(p.dir, "asked-key.txt");
        const prompts = new ScriptedPrompts([keyOut]);
        const asked = context(p, sops, { interactive: true, prompts }).ctx;
        expect(await run(asked, "rotate", "recovery-key", "--no-backup"), asked.errors).toBe(0);
        expect(prompts.calls[0]?.message).toContain("Where should OpsCrew write your new age key");
        expect(`${asked.output}${asked.errors}`).not.toContain(await identityIn(keyOut));
      });

      it("accepts storage-links and storage-sftp as credential names (T7613)", async () => {
        const p = await setup();
        const sops = new FakeSops();
        for (const name of ["storage-links", "storage-sftp"]) {
          const { ctx } = context(p, sops);
          expect(await run(ctx, "rotate", name)).toBe(2);
          expect(ctx.errors).toContain("no storage server of kind sftp-links");
          expect(ctx.errors).not.toContain("is not a name `opscrew rotate` takes");
        }
      });

      async function setupStorageRotation() {
        const base = testPlan({ deployed: true, domain: "example.com", userSecret: false });
        const split = {
          ...base,
          servers: [
            {
              name: "files",
              target: {
                provider: "own" as const,
                mode: "vps-compose" as const,
                arch: "amd64" as const,
              },
              storage: {
                kind: "sftp-links" as const,
                hostname: "storage.example.com",
                dir: "/mnt/files",
              },
            },
          ],
        };
        const storagePlan = DeployPlanSchema.parse({
          ...split,
          network: allocateNetwork(
            split,
            { files: { udpPortsInUse: [], wireguardInterfaces: [] } },
            testKeyMaker(),
          ).network,
        });
        const p = await setup(storagePlan);
        const sops = new FakeSops();
        const paths = resolveProjectPaths(p.root, { env: p.env });
        const initialSecret = "1".repeat(64);
        const initialSftpPrivateKey = [
          "-----BEGIN OPENSSH PRIVATE KEY-----",
          "fake-cli-rotate-test-key",
          "-----END OPENSSH PRIVATE KEY-----",
          "",
        ].join("\n");
        const initialSftpPublicKey =
          "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOldSftpKeyForCliRotateTest0000000000000000 opscrew-sftp@test";
        await writeFile(
          path.join(paths.projectHomeDir, "generated_values.json"),
          `${JSON.stringify({
            dbPassword: DB_PASSWORD,
            env: { SESSION_SECRET },
            storage: {
              key: 1,
              secret: initialSecret,
              sftpPrivateKey: initialSftpPrivateKey,
              sftpPublicKey: initialSftpPublicKey,
            },
          })}\n`,
        );
        await writeFile(
          path.join(paths.projectHomeDir, "app_values.json"),
          `${JSON.stringify({
            app: {
              SESSION_SECRET,
              STORAGE_SIGNING_KEY_ID: "k1",
              STORAGE_SIGNING_SECRET: initialSecret,
              STORAGE_SFTP_PRIVATE_KEY: initialSftpPrivateKey,
            },
            build: {},
          })}\n`,
        );
        await updateServerAddresses(paths, (current) => ({
          ...current,
          servers: { files: { ipv4: "203.0.113.50" } },
          ownServers: {
            files: { host: "203.0.113.50", port: 22, user: "deploy", agent: true },
          },
        }));

        const remote: RemoteExec = {
          host: "203.0.113.50",
          run: async (command, options) => {
            if (command.includes("echo sudo-password")) {
              return { exitCode: 0, stdout: "root\n", stderr: "", timedOut: false };
            }
            if (`${command}\n${options?.input ?? ""}`.includes("storage.owner")) {
              return {
                exitCode: 0,
                stdout: "owner=shop\nuser=true\nedge=true\ngroup=987 existing\ndeploy=1001:1001\n",
                stderr: "",
                timedOut: false,
              };
            }
            return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
          },
        };
        const siteGitHub = new SiteGitHub();
        const hostAdapter: NonNullable<NonNullable<CliServices["provision"]>["own"]>["host"] = {
          inspect: async () =>
            ({
              listeners: [],
              apps: [],
              sshd: { ports: [22] },
              privilege: "root",
            }) as never,
          apply: async (_r, hostPlan) => ({
            applied: hostPlan.steps.map((s) => s.id),
            skipped: [],
          }),
        };
        const services: CliServices = {
          rotate: { github: siteGitHub as unknown as RotateGitHub },
          provision: {
            github: siteGitHub,
            remote: () => remote,
            serverHost: hostAdapter,
            own: {
              remote: () => remote,
              verifyLogin: async () => true,
              host: hostAdapter,
            },
          },
        };
        return { p, sops, services, siteGitHub, initialSecret, initialSftpPrivateKey };
      }

      it("rotates storage-links through the CLI and pushes rotated STORAGE_SIGNING_* secrets to GitHub (F8)", async () => {
        const { p, sops, services, siteGitHub, initialSecret } = await setupStorageRotation();
        const linksRun = context(p, sops, { services });
        expect(await run(linksRun.ctx, "rotate", "storage-links"), linksRun.ctx.errors).toBe(0);
        const afterLinks = siteGitHub.secrets.get("OPSCREW_APP_ENV") ?? "";
        expect(afterLinks).toContain("STORAGE_SIGNING_KEY_ID=k2");
        expect(afterLinks).not.toContain(initialSecret);
      });

      it.each(["storage-links", "storage-sftp"])(
        "starts no rotation of %s while a rollback pins the deploys",
        async (name) => {
          const { p, sops, services, siteGitHub } = await setupStorageRotation();
          siteGitHub.variables.set(
            "OPSCREW_DEPLOY_PAUSED",
            JSON.stringify({
              "shop/prod": {
                reason: "rollback",
                since: "2026-11-08T10:00:00.000Z",
                image: `sha256:${"a".repeat(64)}`,
                commit: "b".repeat(40),
              },
            }),
          );
          const { ctx } = context(p, sops, { services });
          expect(await run(ctx, "rotate", name)).not.toBe(0);
          expect(ctx.errors).toContain("opscrew rollback --resume");
          expect(ctx.errors).toContain(`opscrew rotate ${name}`);
          expect(siteGitHub.secrets.size).toBe(0);
          const home = resolveProjectPaths(p.root, { env: p.env }).projectHomeDir;
          expect((await readdir(home)).filter((file) => file.endsWith(".next"))).toEqual([]);
        },
      );

      it.each(["storage-links", "storage-sftp"])(
        "starts no rotation of %s when GitHub got the app's settings from elsewhere since (#580)",
        async (name) => {
          const { p, sops, services, siteGitHub } = await setupStorageRotation();
          const home = resolveProjectPaths(p.root, { env: p.env }).projectHomeDir;
          const kept = { updatedAt: "2026-10-10T13:00:00Z", sha256: "a".repeat(64) };
          await writeFile(
            path.join(home, "secret_dates.json"),
            JSON.stringify({ "acme/shop": { OPSCREW_APP_ENV: kept } }),
          );
          await siteGitHub.setActionsSecret("acme", "shop", "OPSCREW_APP_ENV", "NEWER=1\n");
          const { ctx } = context(p, sops, { services });
          expect(await run(ctx, "rotate", name)).not.toBe(0);
          expect(ctx.errors).toContain("OPSCREW_APP_ENV in GitHub was stored again");
          expect(siteGitHub.secrets.get("OPSCREW_APP_ENV")).toBe("NEWER=1\n");
        },
      );

      it("rotates storage-sftp through the CLI and pushes rotated STORAGE_SFTP_PRIVATE_KEY to GitHub (F8)", async () => {
        const { p, sops, services, siteGitHub, initialSftpPrivateKey } =
          await setupStorageRotation();
        const sftpRun = context(p, sops, { services });
        expect(await run(sftpRun.ctx, "rotate", "storage-sftp"), sftpRun.ctx.errors).toBe(0);
        const afterSftp = siteGitHub.secrets.get("OPSCREW_APP_ENV") ?? "";
        expect(afterSftp).toContain("STORAGE_SFTP_PRIVATE_KEY=");
        expect(afterSftp).not.toContain(initialSftpPrivateKey);
      });
    },
  );

  it("recognizes data-key and unlock-key in the listing and refuses them when encryption is off (081, T8117)", async () => {
    const plain = await setup();
    const sops = new FakeSops();
    const offData = context(plain, sops).ctx;
    expect(await run(offData, "rotate", "data-key")).toBe(2);
    expect(offData.errors).toContain("does not have encryption at rest enabled");

    const offUnlock = context(plain, sops, {
      services: { rotate: { github: new SiteGitHub() } },
    }).ctx;
    expect(await run(offUnlock, "rotate", "unlock-key")).toBe(2);
    expect(offUnlock.errors).toContain("does not have encryption at rest enabled");

    await plain.cleanup();
    project = undefined;

    const encrypted = await setup({
      ...testPlan({ deployed: true, userSecret: false }),
      dataEncryption: { backing: "file", sizeGb: 20 },
    });
    const home = resolveProjectPaths(encrypted.root, { env: encrypted.env }).projectHomeDir;
    await writeFile(path.join(home, "OPSCREW_DATA_KEY"), `${randomBytes(32).toString("base64")}\n`);
    await writeFile(path.join(home, "OPSCREW_UNLOCK_SSH_KEY"), `${DEPLOY_KEY}\n`);

    const listed = context(encrypted, sops).ctx;
    expect(await run(listed, "rotate", "--json"), listed.errors).toBe(0);
    const parsed = JSON.parse(listed.output) as { credentials: { name: string }[] };
    const names = parsed.credentials.map((c) => c.name);
    expect(names).toContain("data-key");
    expect(names).toContain("unlock-key");
  });
});
