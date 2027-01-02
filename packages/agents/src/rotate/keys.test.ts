// Feature 025 (T2508): the SSH keys, replaced add-first, proven, then removed (FR-2506).
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { checkKeyLine, previewKeyLine } from "@opscrew/connector-ssh-host";
import type { CommandResult, IacEngine, RemoteExec } from "@opscrew/contracts";
import { exists, OpsCrewError, resolveProjectPaths, tfstateFile } from "@opscrew/core";
import { CHECK_SECRETS, DEPLOY_SECRETS, deploySecretName, PIPELINES } from "@opscrew/iac-templates";
import {
  type DeployPlan,
  DeployPlanSchema,
  readArtifact,
  workflowPathFor,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { ensureCheckKey } from "../check/key";
import { environmentPaths } from "../environments/paths";
import { networked, splitPlan } from "../network/__fixtures__/plans";
import { ensurePreviewKey } from "../previews/keys";
import { inEnvironment } from "../promote/__fixtures__/world";
import { createdServersOf } from "../provision/created-servers";
import { ensureStatePassphrase } from "../shared/secret-files";
import { updateServerAddresses } from "../shared/server-record";
import { ensureDeployKey } from "../shared/ssh-keys";
import {
  createTestPhaseDeps,
  DEPLOY_PAUSES,
  FakeDeployPause,
  FakeEngine,
  FakeImageRegistry,
  imageReads,
  ownPlan,
  PromotedWorkflow,
  plainState,
  previewTestPlan,
  ScriptedApprovalHandler,
  type TestPhaseDeps,
  testPlan,
} from "../testing";
import { withCreatedCopies } from "../testing/on-demand";
import { AZURE_CICD, FakePipelines, RUN_PAGE } from "./__fixtures__/pipelines";
import { type OwnHostPlanInput, rotateSshKey, type SshKeyGitHub, type SshKeyName } from "./keys";
import { bareKey } from "./keys-files";
import { addKeyScript, keyHolders, keyLine, removeKeyScript } from "./keys-servers";
import { credentialsRecordFile } from "./record";

const NOW = new Date("2026-11-08T10:00:00.000Z");
const APP = "203.0.113.10";
const DATA = "203.0.113.20";
const REPOSITORY = "acme/shop";
const RUN_URL = "https://github.com/acme/shop/actions/runs/7";

/**
 * `command` in a real `sh` with `home` as the deploy user's home, sent on standard input (`sh -s`)
 * as `SshRemoteExec` does for multi-line scripts so Windows MSYS `argv` parsing never unescapes
 * backslashes in the script.
 */
function sh(command: string, home: string, input?: string): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn("sh", ["-s"], { env: { ...process.env, HOME: home } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ exitCode: code ?? 1, stdout, stderr }));
    const script =
      input === undefined
        ? `${command}\n`
        : `printf '%s' '${input.replaceAll("'", "'\\''")}' | {\n${command}\n}; exit $?\n`;
    child.stdin.end(script);
  });
}

/**
 * Servers whose deploy user's authorized_keys is a real file, reached over a fake SSH that lets in
 * only a key listed there (its `.pub` beside the private key file says which), runs a restricted
 * line's forced command whatever is asked, and runs anything else in a real `sh`.
 */
class FakeServers {
  readonly homes = new Map<string, string>();
  /** Hosts that do not answer. */
  readonly offline = new Set<string>();
  /** Hosts whose scripts fail (a full disk). */
  readonly failing = new Set<string>();
  /** The image the app's server runs, by its digest (`APP_IMAGE`), as its last deploy left it. */
  image = "";
  /** Hosts whose forced commands fail. */
  readonly forcedFails = new Set<string>();
  /** Every login: the host and the key file. */
  readonly logins: { host: string; keyFile: string }[] = [];

  constructor(private readonly dir: string) {}

  async add(host: string, lines: readonly string[]): Promise<void> {
    const home = join(this.dir, host).replaceAll("\\", "/");
    await mkdir(join(home, ".ssh"), { recursive: true });
    await writeFile(join(home, ".ssh", "authorized_keys"), `${lines.join("\n")}\n`);
    this.homes.set(host, home);
  }

  async keys(host: string): Promise<string[]> {
    const text = await readFile(
      join(this.homes.get(host) as string, ".ssh", "authorized_keys"),
      "utf8",
    );
    return text.split("\n").filter((line) => line !== "");
  }

  async set(host: string, lines: readonly string[]): Promise<void> {
    await this.add(host, lines);
  }

  remote = (host: string, keyFile: string): RemoteExec => ({
    host,
    run: async (command, options) => {
      if (this.offline.has(host) || !this.homes.has(host)) {
        return { exitCode: 255, stdout: "", stderr: "ssh: connect to host: Connection timed out" };
      }
      const key = bareKey(await readFile(`${keyFile}.pub`, "utf8"));
      const line = (await this.keys(host)).find((each) => each.includes(key));
      if (line === undefined) {
        return { exitCode: 255, stdout: "", stderr: "Permission denied (publickey)." };
      }
      this.logins.push({ host, keyFile });
      if (line.startsWith('restrict,command="')) {
        if (this.forcedFails.has(host)) return { exitCode: 1, stdout: "", stderr: "" };
        if (!line.includes("opscrew-preview")) {
          return { exitCode: 0, stdout: "Filesystem 1-blocks Used\n/dev/sda1 50% /\n", stderr: "" };
        }
        return command === "list"
          ? { exitCode: 0, stdout: "opscrew-preview: listed 0\n", stderr: "" }
          : { exitCode: 2, stdout: "opscrew-preview: refused command\n", stderr: "" };
      }
      if (this.failing.has(host)) {
        return { exitCode: 1, stdout: "", stderr: "No space left on device" };
      }
      if (command.includes("s/^APP_IMAGE=//p")) {
        return { exitCode: 0, stdout: `image=${this.image}\nmarker=none\n`, stderr: "" };
      }
      return sh(command, this.homes.get(host) as string, options?.input);
    },
  });
}

/** GitHub's secrets and workflow runs. */
class FakeGitHub extends FakeDeployPause {
  /** By `<environment>/<name>` (`/<name>` for a repository secret). */
  readonly secrets = new Map<string, string>();
  readonly dispatched: string[] = [];
  /** The inputs of each run started, in order. */
  readonly inputs: Record<string, string>[] = [];
  readonly registry = new FakeImageRegistry();
  /** Set for a promoted environment: what its workflow asks of each run. */
  promoted: PromotedWorkflow | undefined;
  conclusion = "success";
  status: "completed" | "waiting" = "completed";
  /** The run's attempt that ended. */
  attempt = 1;
  failSecrets = false;
  /** Runs while a workflow is dispatched: what the servers hold then. */
  onDispatch: () => Promise<void> = async () => {};

  async setActionsSecret(_owner: string, _repo: string, name: string, value: string) {
    this.put("", name, value);
  }
  async setEnvironmentSecret(
    _owner: string,
    _repo: string,
    environment: string,
    name: string,
    value: string,
  ) {
    this.put(environment, name, value);
  }
  private put(environment: string, name: string, value: string) {
    if (this.failSecrets) throw new OpsCrewError("PROVIDER_ERROR", "GitHub answered 502.");
    this.secrets.set(`${environment}/${name}`, value);
  }
  async dispatchWorkflow(
    _owner: string,
    _repo: string,
    file: string,
    ref: string,
    inputs: Record<string, string>,
    onAccepted?: () => Promise<void>,
  ) {
    this.promoted?.check(ref, inputs);
    this.inputs.push(inputs);
    this.dispatched.push(`${file}@${ref}`);
    await onAccepted?.();
    await this.onDispatch();
    return { runId: 7, url: RUN_URL };
  }
  async waitForWorkflowRun() {
    return {
      id: 7,
      status: this.status,
      conclusion: this.status === "waiting" ? null : this.conclusion,
      htmlUrl: RUN_URL,
      headSha: "abc1234def",
      attempt: this.attempt,
    };
  }
}

/** A world: deps, plan, servers, GitHub, and the own servers' host plans. */
interface World {
  deps: TestPhaseDeps;
  plan: DeployPlan;
  servers: FakeServers;
  github: FakeGitHub;
  /** The own server's host plans asked, in order. */
  hostPlans: OwnHostPlanInput[];
  /** The deploy keys the own server holds (`own` hosts in `servers` are set by the host plan). */
  run: (which: SshKeyName) => ReturnType<typeof rotateSshKey>;
}

async function world(
  plan: DeployPlan,
  options: { environment?: string; answer?: ScriptedApprovalHandler; engine?: IacEngine } = {},
): Promise<World> {
  const deps = await createTestPhaseDeps({
    clock: { now: () => NOW },
    ...(options.environment === undefined ? {} : { environment: options.environment }),
    ...(options.answer === undefined ? {} : { approvalHandler: options.answer }),
  });
  // A plan of another environment is not written there (a refusal reads none).
  if ((plan.environment?.name ?? "prod") === deps.paths.environment) {
    await writeArtifact("plan", deps.paths.files.plan, plan);
  }
  const servers = new FakeServers(await mkdtemp(join(deps.paths.root, "servers-")));
  const github = new FakeGitHub();
  const hostPlans: OwnHostPlanInput[] = [];
  const api = Object.assign(github, imageReads(github.registry)) as unknown as SshKeyGitHub["api"];
  return {
    deps,
    plan,
    servers,
    github,
    hostPlans,
    run: (which) =>
      rotateSshKey(deps, plan, which, {
        github: { api, owner: "acme", repo: "shop", defaultBranch: "main" },
        remote: servers.remote,
        sleep: async () => {},
        ownHostPlan: async (input) => {
          hostPlans.push(input);
          // As the host plan's deploy-key step does: exactly the keys given.
          await servers.set(DATA, [
            input.deployKey,
            ...(input.previousDeployKey === undefined ? [] : [input.previousDeployKey]),
          ]);
        },
        ...(options.engine === undefined
          ? {}
          : { engine: async () => options.engine as IacEngine }),
      }),
  };
}

/** The app on its Hetzner server and Postgres on server `data` (Hetzner, or the user's own). */
async function split(
  data: "cloud" | "own" = "cloud",
  answer?: ScriptedApprovalHandler,
  engine?: IacEngine,
  more: Partial<DeployPlan> = {},
) {
  const { plan: networkedPlan } = networked(splitPlan({ data }), {
    app: { udpPortsInUse: [], wireguardInterfaces: [] },
    data: { udpPortsInUse: [], wireguardInterfaces: [] },
  });
  const plan = DeployPlanSchema.parse({
    ...networkedPlan,
    ...more,
    deployment: { lastApplyAt: "2026-10-12T08:00:00.000Z" },
  });
  const w = await world(plan, {
    ...(answer === undefined ? {} : { answer }),
    ...(engine === undefined ? {} : { engine }),
  });
  await updateServerAddresses(w.deps.paths, () => ({
    schemaVersion: 1,
    deployment: { ipv4: APP },
    servers: { data: { ipv4: DATA } },
    ...(data === "own"
      ? { ownServers: { data: { host: DATA, port: 22, user: "admin", agent: true } } }
      : {}),
  }));
  const key = await ensureDeployKey(w.deps.paths, w.deps.redactor);
  await w.servers.add(APP, [key.publicKeyOpenSsh]);
  await w.servers.add(DATA, [key.publicKeyOpenSsh]);
  return { ...w, old: key };
}

async function deployKeyNow(w: World): Promise<string> {
  return (await readFile(w.deps.paths.files.deployKeyPub, "utf8")).trim();
}

async function failure(promise: Promise<unknown>): Promise<OpsCrewError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(OpsCrewError);
  return error as OpsCrewError;
}

/** The private key's base64 lines, each of which no output may hold. */
function keyLines(privateKey: string): string[] {
  return privateKey.split("\n").filter((line) => line !== "" && !line.startsWith("-----"));
}

describe("rotateSshKey: the deploy key", () => {
  it("proves the new key of an environment that takes only promotions with the image it runs", async () => {
    const running = `sha256:${"c".repeat(64)}`;
    const commit = "1".repeat(40);
    const base = testPlan();
    const w = await split("cloud", undefined, undefined, {
      environment: { deploySource: { from: "promote", source: "staging" }, runner: "github" },
      cicd: { ...base.cicd, branch: "release" },
    });
    await writeArtifact(
      "plan",
      environmentPaths(w.deps.paths, "staging").files.plan,
      inEnvironment(base, "staging"),
    );
    w.github.promoted = new PromotedWorkflow("shop/prod");
    const handler = w.deps.approvalHandler as ScriptedApprovalHandler;
    // OpsCrew can't tell what to deploy: no image there by digest, then one GitHub shows no build of.
    for (const image of ["", `ghcr.io/acme/shop@${running}`]) {
      w.servers.image = image;
      const error = await failure(w.run("deploy-key"));
      expect(error.code).toBe("PHASE_PRECONDITION");
      expect(error.message).toContain("Nothing was changed.");
      expect(error.hint).toContain("`opscrew promote --to prod`");
      expect(error.hint).toContain("then run `opscrew rotate deploy-key --env prod` again");
    }
    expect(handler.requests).toEqual([]);
    expect(await w.servers.keys(APP)).toEqual([w.old.publicKeyOpenSsh]);
    expect(w.github.secrets.size).toBe(0);

    w.github.registry.build(running, { runId: 501, commit });
    await w.run("deploy-key");
    expect(w.github.dispatched).toEqual(["opscrew-deploy.yml@main"]);
    expect(w.github.inputs).toEqual([{ digest: running, tag: `${commit}-staging` }]);
    expect(await w.servers.keys(APP)).toEqual([await deployKeyNow(w)]);
    const asked = handler.requests.find((r) => r.kind === "remote-exec")?.details;
    expect(asked).toContain("A deploy on main of the version it runs now");
    expect(asked).not.toContain("release");
  });

  it("adds the new key on every server, replaces the secret, proves it with a deploy, then removes the old one", async () => {
    const w = await split();
    const old = w.old.publicKeyOpenSsh;
    const atDispatch: string[][] = [];
    w.github.onDispatch = async () => {
      atDispatch.push(await w.servers.keys(APP), await w.servers.keys(DATA));
    };
    const result = await w.run("deploy-key");

    const fresh = await deployKeyNow(w);
    expect(fresh).not.toBe(old);
    expect(fresh).toMatch(/^ssh-ed25519 \S+ opscrew-deploy@/);
    // Both keys on both servers while the deploy proved the new one; only the new one after.
    expect(atDispatch).toEqual([
      [old, fresh],
      [old, fresh],
    ]);
    expect(await w.servers.keys(APP)).toEqual([fresh]);
    expect(await w.servers.keys(DATA)).toEqual([fresh]);
    const privateKey = await readFile(w.deps.paths.files.deployKey, "utf8");
    const secret = deploySecretName(w.plan, DEPLOY_SECRETS.sshKey);
    expect(w.github.secrets.get(`/${secret}`)).toBe(privateKey);
    expect(w.github.dispatched).toEqual(["opscrew-deploy.yml@main"]);
    // The old key added the new one; the new one removed the old one.
    expect(w.servers.logins.map((login) => login.keyFile)).toEqual([
      w.deps.paths.files.deployKey,
      w.deps.paths.files.deployKey,
      w.deps.paths.files.deployKey,
      w.deps.paths.files.deployKey,
    ]);
    expect(await exists(`${w.deps.paths.files.deployKey}.next`)).toBe(false);
    expect(await exists(`${w.deps.paths.files.deployKey}.previous.pub`)).toBe(false);

    const handler = w.deps.approvalHandler as ScriptedApprovalHandler;
    const request = handler.requests.find((r) => r.kind === "remote-exec");
    expect(request?.planHash).toBe(result.hash);
    expect(request?.details).toContain("the app's server and server data over SSH");
    expect(request?.details).toContain(`GitHub's secret ${secret} of acme/shop is replaced`);
    expect(request?.details).toContain(`Rotation hash: ${result.hash}`);
    expect(handler.requests.filter((r) => r.kind === "remote-exec")).toHaveLength(1);

    const record = await readArtifact("credentials", credentialsRecordFile(w.deps.paths));
    expect(record.environments.prod?.["deploy-key"]).toEqual({
      rotatedAt: NOW.toISOString(),
      generation: 2,
    });
    expect(result.copy.changed).toBe(false);
    // No key material in any output, audit entry or approval.
    const said = [
      w.deps.reporter.text(),
      JSON.stringify(w.deps.audit.entries),
      JSON.stringify(handler.requests),
    ].join("\n");
    for (const line of [...keyLines(privateKey), ...keyLines(w.old.privateKeyOpenSsh)]) {
      expect(said).not.toContain(line);
    }
    expect(w.deps.redactor.redact(privateKey)).not.toContain(keyLines(privateKey)[0]);
  });

  it("has no created server to go to: only app's own key opens those (100, T10020)", async () => {
    const w = await split();
    const plan = withCreatedCopies(w.plan, { installed: true });
    const holders = await keyHolders(w.deps, plan, "deploy-key");
    expect(holders.map((holder) => holder.server)).toEqual(["app", "data"]);
    const started = createdServersOf(plan, {
      copyPublicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestCopyControlKey app",
      endpoints: { app: APP, data: DATA },
    });
    expect(started?.firstBoot).toContain("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestCopyControlKey");
    expect(started?.firstBoot.match(/ssh-ed25519 /g)).toHaveLength(1);
    expect(started?.firstBoot).not.toContain(bareKey(w.old.publicKeyOpenSsh));
  });

  it("then replaces the provider's copy of the deploy key in its own approved plan", async () => {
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
    const w = await split("cloud", undefined, engine);
    await ensureStatePassphrase(w.deps.paths);
    await mkdir(w.deps.paths.files.tfstateDir, { recursive: true });
    await writeFile(tfstateFile(w.deps.paths), plainState([]));
    // The root's committed variables, where the new key goes before the plan.
    const tfvars = join(w.deps.paths.root, w.plan.infra.dir, "terraform.tfvars.json");
    await mkdir(dirname(tfvars), { recursive: true });
    await writeFile(
      tfvars,
      `${JSON.stringify({ deploy_ssh_public_key: w.old.publicKeyOpenSsh })}\n`,
    );
    let keysAtApply: string[] = [];
    const apply = engine.apply.bind(engine);
    engine.apply = async (...args) => {
      keysAtApply = await w.servers.keys(APP);
      return apply(...args);
    };
    await w.run("deploy-key");
    const handler = w.deps.approvalHandler as ScriptedApprovalHandler;
    expect(handler.requests.map((r) => r.kind)).toEqual(["remote-exec", "iac-apply"]);
    expect(handler.requests[1]).toMatchObject({ allowDestroy: true, confirmPhrase: "shop" });
    // Only once the new key proved itself and the old one left the servers.
    expect(keysAtApply).toEqual([await deployKeyNow(w)]);
    expect(engine.applied).toHaveLength(1);
    expect(JSON.parse(await readFile(tfvars, "utf8"))).toEqual({
      deploy_ssh_public_key: await deployKeyNow(w),
    });
  });

  it("goes through the host plan on the user's own server: both keys, then the new one only", async () => {
    const w = await split("own");
    const old = w.old.publicKeyOpenSsh;
    let held: string[] = [];
    w.github.onDispatch = async () => {
      held = await w.servers.keys(DATA);
    };
    await w.run("deploy-key");
    const fresh = await deployKeyNow(w);
    expect(w.hostPlans).toEqual([
      { server: "data", deployKey: fresh, previousDeployKey: old },
      { server: "data", deployKey: fresh },
    ]);
    expect(held).toEqual([fresh, old]);
    expect(await w.servers.keys(DATA)).toEqual([fresh]);
    // Only the app's server, which OpsCrew created, is changed over SSH.
    expect(new Set(w.servers.logins.map((login) => login.host))).toEqual(new Set([APP]));
  });

  it("leaves both keys working when a server does not answer, and goes on with the same key", async () => {
    const w = await split();
    const old = w.old.publicKeyOpenSsh;
    w.servers.offline.add(DATA);
    const error = await failure(w.run("deploy-key"));
    expect(error.message).toMatch(/server data did not answer over SSH/);
    expect(error.message).toMatch(/The old key still works beside the new one: nothing removed it/);
    expect(error.hint).toContain("run `opscrew rotate deploy-key` again");
    expect(await deployKeyNow(w)).toBe(old);
    expect(await w.servers.keys(DATA)).toEqual([old]);
    expect((await w.servers.keys(APP))[0]).toBe(old);
    expect(w.github.secrets.size).toBe(0);
    expect(w.github.dispatched).toEqual([]);

    w.servers.offline.delete(DATA);
    const handler = w.deps.approvalHandler as ScriptedApprovalHandler;
    const first = handler.requests.at(-1)?.planHash;
    const result = await w.run("deploy-key");
    expect(result.hash).toBe(first);
    const fresh = await deployKeyNow(w);
    expect(await w.servers.keys(APP)).toEqual([fresh]);
    expect(await w.servers.keys(DATA)).toEqual([fresh]);
  });

  it("removes nothing when GitHub's secret can't be replaced", async () => {
    const w = await split();
    w.github.failSecrets = true;
    const error = await failure(w.run("deploy-key"));
    expect(error.message).toMatch(/GitHub answered 502\. The old key still works/);
    expect(await w.servers.keys(APP)).toContain(w.old.publicKeyOpenSsh);
    expect(await w.servers.keys(DATA)).toContain(w.old.publicKeyOpenSsh);
    expect(w.github.dispatched).toEqual([]);
    expect(await deployKeyNow(w)).toBe(w.old.publicKeyOpenSsh);
  });

  it("removes nothing when the deploy fails or waits for a reviewer", async () => {
    for (const fail of ["failure", "waiting"] as const) {
      const w = await split();
      if (fail === "waiting") w.github.status = "waiting";
      else w.github.conclusion = "failure";
      const error = await failure(w.run("deploy-key"));
      expect(error.message).toMatch(
        fail === "waiting"
          ? /waits in GitHub for a required reviewer/
          : /did not succeed \(failure\)/,
      );
      expect(error.message).toMatch(/The old key still works beside the new one/);
      expect(await w.servers.keys(APP)).toHaveLength(2);
      expect(await w.servers.keys(DATA)).toHaveLength(2);
      expect(await deployKeyNow(w)).toBe(w.old.publicKeyOpenSsh);
      expect(await exists(`${w.deps.paths.files.deployKey}.next`)).toBe(true);
    }
  });

  it.each(DEPLOY_PAUSES)(
    "starts nothing while the deploys are paused: %o",
    async (entry, command) => {
      const w = await split();
      w.github.pause("shop/prod", entry);
      const error = await failure(w.run("deploy-key"));
      expect(error.code).toBe("PHASE_PRECONDITION");
      expect(error.message).toContain(`paused`);
      expect(error.message).toContain("Nothing was changed.");
      expect(`${error.message} ${error.hint}`).toContain(command);
      expect(error.hint).toContain("`opscrew rotate deploy-key`");
      // Not even the new key is made.
      expect(await exists(`${w.deps.paths.files.deployKey}.next`)).toBe(false);
      expect((w.deps.approvalHandler as ScriptedApprovalHandler).requests).toEqual([]);
      expect(await w.servers.keys(APP)).toEqual([w.old.publicKeyOpenSsh]);
      expect(w.github.secrets.size).toBe(0);
      expect(w.github.dispatched).toEqual([]);
    },
  );

  it("takes no run for proof whose deploy job a pause skipped, and goes on once it ended", async () => {
    const w = await split();
    // The pause begins after the rotation's own check.
    w.github.onDispatch = async () => {
      w.github.pause("shop/prod", DEPLOY_PAUSES[0]?.[0]);
      w.github.skipsDeploy = true;
    };
    const error = await failure(w.run("deploy-key"));
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain(`skipped its deploy job (${RUN_URL})`);
    expect(error.message).toContain("The old key still works beside the new one");
    expect(error.hint).toContain("`opscrew rotate deploy-key`");
    for (const server of [APP, DATA]) expect(await w.servers.keys(server)).toHaveLength(2);
    expect(await deployKeyNow(w)).toBe(w.old.publicKeyOpenSsh);
    // Again while the pause lasts: named, and nothing started.
    expect((await failure(w.run("deploy-key"))).hint).toContain("opscrew rollback");
    expect(w.github.dispatched).toHaveLength(1);

    w.github.pause("shop/prod");
    w.github.skipsDeploy = false;
    w.github.onDispatch = async () => {};
    await w.run("deploy-key");
    for (const server of [APP, DATA]) {
      expect(await w.servers.keys(server)).toEqual([await deployKeyNow(w)]);
    }
  });

  it("reads the attempt that ended, when somebody ran the failed run again", async () => {
    const w = await split();
    w.github.attempt = 2;
    w.github.attempts.set(1, "failure");
    await w.run("deploy-key");
    for (const server of [APP, DATA]) {
      expect(await w.servers.keys(server)).toEqual([await deployKeyNow(w)]);
    }
    // One that failed was not paused, so its hint sends nobody to look for a pause.
    const failed = await split();
    failed.github.attempts.set(1, "failure");
    const error = await failure(failed.run("deploy-key"));
    expect(error.message).toContain("ended with failure");
    expect(error.hint).toContain("Open the run");
    expect(error.hint).not.toContain("paused");
  });

  it("removes nothing when it can't tell whether the deploy job ran", async () => {
    const other = await split();
    other.github.deployJob = "Somebody's own job";
    const renamed = await failure(other.run("deploy-key"));
    expect(renamed.message).toContain('no job "Deploy to the server"');
    expect(renamed.hint).toContain("`opscrew provision`");
    const unread = await split();
    unread.github.runAttemptJobs = async () => {
      throw new OpsCrewError("PROVIDER_ERROR", "GitHub answered 502.");
    };
    expect((await failure(unread.run("deploy-key"))).message).toContain(
      "could not read whether its deploy job ran: GitHub answered 502.",
    );
    const unfinished = await split();
    let reads = 0;
    unfinished.github.runAttemptJobs = async () => {
      reads++;
      return [{ name: "Deploy to the server", conclusion: null as unknown as string }];
    };
    expect((await failure(unfinished.run("deploy-key"))).message).toContain(
      "GitHub doesn't say yet how its deploy job ended: the new deploy key has not proved itself yet.",
    );
    expect(reads).toBe(4);
    for (const w of [other, unread, unfinished]) {
      expect(await w.servers.keys(APP)).toHaveLength(2);
      expect(await deployKeyNow(w)).toBe(w.old.publicKeyOpenSsh);
    }
  });

  it("says when the token can't read the pause and goes on, still taking no skipped deploy for proof", async () => {
    const w = await split();
    w.github.hidesVariables = true;
    w.github.skipsDeploy = true;
    const error = await failure(w.run("deploy-key"));
    expect(error.message).toContain("skipped its deploy job");
    expect(await w.servers.keys(APP)).toHaveLength(2);
    expect(w.deps.reporter.text()).toContain(
      "OpsCrew couldn't check whether the deploys of shop/prod are paused",
    );
    w.github.skipsDeploy = false;
    await w.run("deploy-key");
    expect(await w.servers.keys(APP)).toEqual([await deployKeyNow(w)]);
  });

  it("changes nothing when the plan is not approved, and names its hash for a script", async () => {
    const w = await split("cloud", new ScriptedApprovalHandler(() => false));
    const error = await failure(w.run("deploy-key"));
    expect(error.code).toBe("APPROVAL_REFUSED");
    expect(error.message).toMatch(/Nothing on the servers or in GitHub was changed/);
    const hash = (w.deps.approvalHandler as ScriptedApprovalHandler).requests[0]?.planHash;
    expect(error.hint).toContain(`--approve ${hash}`);
    expect(await w.servers.keys(APP)).toEqual([w.old.publicKeyOpenSsh]);
    expect(w.github.secrets.size).toBe(0);
  });

  it("keeps the old key where the removal stopped, and removes it when run again", async () => {
    const w = await split();
    w.github.onDispatch = async () => {
      w.servers.failing.add(DATA);
    };
    const error = await failure(w.run("deploy-key"));
    const fresh = await deployKeyNow(w);
    expect(error.message).toMatch(/could not remove the old deploy key on server data/);
    expect(error.message).toMatch(/The new deploy key is in place and works/);
    expect(error.hint).toContain("run `opscrew rotate deploy-key` again to remove it");
    expect(await w.servers.keys(APP)).toEqual([fresh]);
    expect(await w.servers.keys(DATA)).toEqual([w.old.publicKeyOpenSsh, fresh]);

    w.servers.failing.delete(DATA);
    w.github.onDispatch = async () => {};
    // What is left needs no deploy, so a pause doesn't stop it.
    w.github.pause("shop/prod", DEPLOY_PAUSES[0]?.[0]);
    await w.run("deploy-key");
    expect(await w.servers.keys(DATA)).toEqual([fresh]);
    // The second run only removed: no second deploy; the same plan, its text the steps left.
    expect(w.github.dispatched).toHaveLength(1);
    const requests = (w.deps.approvalHandler as ScriptedApprovalHandler).requests.filter(
      (r) => r.kind === "remote-exec",
    );
    expect(requests).toHaveLength(2);
    expect(requests[1]?.details).toMatch(/is in place and proved itself/);
    expect(requests[1]?.planHash).toBe(requests[0]?.planHash);
    expect(await exists(`${w.deps.paths.files.deployKey}.previous.pub`)).toBe(false);
  });

  it("is refused in a preview environment, whose GitHub secret is the preview key", async () => {
    const w = await world(previewTestPlan(), { environment: "preview" });
    const error = await failure(w.run("deploy-key"));
    expect(error.code).toBe("INVALID_INPUT");
    expect(error.hint).toContain("preview-key");
  });
});

describe("rotateSshKey: the scheduled check's key", () => {
  async function checked() {
    const base = testPlan({ deployed: true });
    const plan = DeployPlanSchema.parse({
      ...base,
      observability: { ...base.observability, check: { enabled: true } },
    });
    const w = await world(plan);
    await updateServerAddresses(w.deps.paths, () => ({
      schemaVersion: 1,
      deployment: { ipv4: APP },
    }));
    const deploy = await ensureDeployKey(w.deps.paths, w.deps.redactor);
    const check = await ensureCheckKey(w.deps.paths, w.deps.redactor);
    const oldLine = checkKeyLine(check.publicKeyOpenSsh, REPOSITORY);
    await w.servers.add(APP, [deploy.publicKeyOpenSsh, oldLine]);
    return { ...w, deploy, check, oldLine };
  }

  it("keeps its restricted line, proves it over SSH and with a check run, then removes the old line", async () => {
    const w = await checked();
    let held: string[] = [];
    w.github.onDispatch = async () => {
      held = await w.servers.keys(APP);
    };
    await w.run("check-key");
    const now = (await readFile(w.deps.paths.files.checkKey, "utf8")).trim();
    const fresh = (await ensureCheckKey(w.deps.paths, w.deps.redactor)).publicKeyOpenSsh;
    expect(fresh).not.toBe(w.check.publicKeyOpenSsh);
    expect(held).toEqual([w.deploy.publicKeyOpenSsh, w.oldLine, checkKeyLine(fresh, REPOSITORY)]);
    expect(await w.servers.keys(APP)).toEqual([
      w.deploy.publicKeyOpenSsh,
      checkKeyLine(fresh, REPOSITORY),
    ]);
    expect(w.github.secrets.get(`/${CHECK_SECRETS.sshKey}`)?.trim()).toBe(now);
    expect(w.github.dispatched).toEqual(["opscrew-check.yml@main"]);
    // The proof logged in with the new check key, everything else with the deploy key.
    expect(w.servers.logins.map((login) => login.keyFile)).toEqual([
      w.deps.paths.files.deployKey,
      `${w.deps.paths.files.checkKey}.next`,
      w.deps.paths.files.deployKey,
    ]);
    expect(await exists(`${w.deps.paths.files.checkKey}.next.pub`)).toBe(false);
  });

  it("removes nothing when a server does not answer with the new key", async () => {
    const w = await checked();
    w.servers.forcedFails.add(APP);
    const error = await failure(w.run("check-key"));
    expect(error.message).toMatch(/did not answer the check's command over SSH with the new/);
    expect(error.message).toMatch(/The old key still works/);
    expect(await w.servers.keys(APP)).toContain(w.oldLine);
    expect(w.github.dispatched).toEqual([]);
  });

  it("preserves an own storage server's custom storage.dir in the rotated check-key line (Low 1)", () => {
    const base = testPlan({ deployed: true, domain: "shop.example.com" });
    const plan = {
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
            hostname: "storage.shop.example.com",
            dir: "/mnt/files",
          },
        },
      ],
    };
    const key = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestCheckKey00000000000000000000000000000000";
    expect(keyLine("check-key", key, REPOSITORY, plan, "files")).toBe(
      checkKeyLine(key, REPOSITORY, "/mnt/files"),
    );
    expect(keyLine("check-key", key, REPOSITORY, plan, "app")).toBe(checkKeyLine(key, REPOSITORY));
  });

  it("removes nothing when the check run fails", async () => {
    const w = await checked();
    w.github.conclusion = "failure";
    const error = await failure(w.run("check-key"));
    expect(error.message).toMatch(/scheduled check's run did not succeed/);
    expect(await w.servers.keys(APP)).toContain(w.oldLine);
  });

  it("is the first app's prod's only", async () => {
    const w = await world(testPlan({ deployed: true }), { environment: "staging" });
    expect((await failure(w.run("check-key"))).code).toBe("INVALID_INPUT");
  });

  it("goes on every server each environment's check reads over SSH, each named in the plan", async () => {
    /** `base` with the check on, in `environment` (its app `shop-<env>`) unless prod. */
    const on = (base: DeployPlan, environment?: string, more: object = {}) =>
      DeployPlanSchema.parse({
        ...base,
        ...(environment === undefined
          ? {}
          : {
              app: { ...base.app, name: `shop-${environment}` },
              environment: { name: environment },
            }),
        observability: { ...base.observability, check: { enabled: true } },
        ...more,
      });
    const { plan: splitNetworked } = networked(splitPlan(), {
      app: { udpPortsInUse: [], wireguardInterfaces: [] },
      data: { udpPortsInUse: [], wireguardInterfaces: [] },
    });
    const prod = on(splitNetworked);
    const w = await world(prod, { answer: new ScriptedApprovalHandler(() => false) });
    const at = (environment: string) =>
      resolveProjectPaths(w.deps.paths.root, { env: w.deps.env, environment });
    const deployed = { deployment: { lastApplyAt: "2026-10-12T08:00:00.000Z" } };
    // staging's app server is read over SSH; dev is behind a tunnel, which the check's ssh
    // can't pass; old was torn down.
    await writeArtifact("plan", at("staging").files.plan, on(testPlan(), "staging", deployed));
    await writeArtifact("plan", at("dev").files.plan, on(ownPlan({ access: "tunnel" }), "dev"));
    await writeArtifact(
      "plan",
      at("old").files.plan,
      on(testPlan(), "old", {
        deployment: {
          lastApplyAt: "2026-10-01T08:00:00.000Z",
          destroyedAt: "2026-10-02T08:00:00.000Z",
        },
      }),
    );
    await ensureCheckKey(w.deps.paths, w.deps.redactor);

    const holders = await keyHolders(w.deps, prod, "check-key");
    expect(holders.map((h) => [h.deps.paths.environment, h.server, h.via, h.words])).toEqual([
      ["prod", "app", "ssh", "the app's server"],
      ["prod", "data", "ssh", "server data"],
      ["staging", "app", "ssh", "the app's server of shop-staging staging"],
    ]);
    const handler = w.deps.approvalHandler as ScriptedApprovalHandler;
    expect((await failure(w.run("check-key"))).code).toBe("APPROVAL_REFUSED");
    expect(handler.requests[0]?.details).toContain(
      "the app's server, server data and the app's server of shop-staging staging over SSH",
    );
    expect(handler.requests[0]?.details).toContain(
      `GitHub's secret ${CHECK_SECRETS.sshKey} of acme/shop is replaced`,
    );
  });
});

describe("rotateSshKey: a deploy key the deploy does not use", () => {
  it("is proven by a login from this computer when the deploy runs on the server itself", async () => {
    const base = testPlan({ deployed: true });
    const plan = DeployPlanSchema.parse({
      ...base,
      environment: { runner: "server" },
    });
    const w = await world(plan);
    await updateServerAddresses(w.deps.paths, () => ({
      schemaVersion: 1,
      deployment: { ipv4: APP },
    }));
    const old = await ensureDeployKey(w.deps.paths, w.deps.redactor);
    await w.servers.add(APP, [old.publicKeyOpenSsh]);
    await w.run("deploy-key");
    const fresh = await deployKeyNow(w);
    expect(await w.servers.keys(APP)).toEqual([fresh]);
    // No secret replaced and no deploy started: GitHub holds no copy of the key.
    expect(w.github.secrets.size).toBe(0);
    expect(w.github.dispatched).toEqual([]);
    expect(w.servers.logins.map((login) => login.keyFile)).toEqual([
      w.deps.paths.files.deployKey,
      `${w.deps.paths.files.deployKey}.next`,
      w.deps.paths.files.deployKey,
    ]);
    const details = (w.deps.approvalHandler as ScriptedApprovalHandler).requests[0]?.details;
    expect(details).toContain(
      "2. GitHub holds no copy of it: the deploy runs on the server itself.",
    );
    expect(details).toContain("This computer logs in to the server over SSH with the new key");
  });
});

describe("rotateSshKey: the preview key", () => {
  async function previews(plan = previewTestPlan()) {
    const w = await world(plan, { environment: "preview" });
    await updateServerAddresses(w.deps.paths, () => ({
      schemaVersion: 1,
      deployment: { ipv4: APP },
    }));
    const deploy = await ensureDeployKey(w.deps.paths, w.deps.redactor);
    const preview = await ensurePreviewKey(w.deps.paths, w.deps.redactor);
    const oldLine = previewKeyLine(bareKey(preview.publicKeyOpenSsh), REPOSITORY, plan.app.name);
    await w.servers.add(APP, [deploy.publicKeyOpenSsh, oldLine]);
    return { ...w, deploy, preview, oldLine };
  }

  it("goes on the preview server, proven by its check with the new key, and replaces the preview's secret", async () => {
    const w = await previews();
    await w.run("preview-key");
    const fresh = (await readFile(w.deps.paths.files.previewKeyPub, "utf8")).trim();
    const line = previewKeyLine(bareKey(fresh), REPOSITORY, w.plan.app.name);
    expect(await w.servers.keys(APP)).toEqual([w.deploy.publicKeyOpenSsh, line]);
    const secret = deploySecretName(w.plan, DEPLOY_SECRETS.sshKey);
    const stored = [...w.github.secrets.entries()].find(([place]) => place.endsWith(`/${secret}`));
    expect(stored?.[1]).toBe(await readFile(w.deps.paths.files.previewKey, "utf8"));
    expect(w.github.dispatched).toEqual([]);
    expect(w.servers.logins.map((login) => login.keyFile)).toContain(
      `${w.deps.paths.files.previewKey}.next`,
    );
  });

  it("removes nothing when the preview server's check fails with the new key", async () => {
    const w = await previews();
    w.servers.forcedFails.add(APP);
    const error = await failure(w.run("preview-key"));
    expect(error.message).toMatch(/did not answer the preview server's check/);
    expect(await w.servers.keys(APP)).toContain(w.oldLine);
    expect((await readFile(w.deps.paths.files.previewKeyPub, "utf8")).trim()).toBe(
      w.preview.publicKeyOpenSsh,
    );
  });

  describe("on GitLab (#775)", () => {
    async function onGitLab() {
      const base = previewTestPlan();
      const provider = "gitlab-ci";
      const w = await previews(
        DeployPlanSchema.parse({
          ...base,
          cicd: {
            provider,
            registry: "gitlab-registry",
            branch: "main",
            workflowPath: workflowPathFor(undefined, "preview", provider),
            deployTags: { enabled: false },
          },
        }),
      );
      const host = new FakePipelines("gitlab");
      const secret = deploySecretName(w.plan, DEPLOY_SECRETS.sshKey);
      const [start = "", stop = ""] = PIPELINES[provider].previewJobs?.(w.plan) ?? [];
      const looks: unknown[] = [];
      let waited = 0;
      const jobs = (up: FakePipelines["listed"][number]) => [
        { name: start, status: up },
        // It waits for a person's click, as GitLab's client says it.
        { name: stop, status: "skipped" as const },
      ];
      host.jobs = jobs("success");
      const guards: unknown[] = [];
      const store = host.setSecret.bind(host);
      Object.assign(host, {
        environmentCapability: async () => ({
          available: true,
          protectedAvailable: true,
          branchProtected: true,
        }),
        setSecret: async (...args: Parameters<typeof store>) => {
          guards.push((args[3] as { protected?: boolean }).protected);
          return store(...args);
        },
      });
      const list = host.listPipelineRuns.bind(host);
      host.listPipelineRuns = async (...args: unknown[]) => {
        looks.push(args[1]);
        return list();
      };
      const run = (which: SshKeyName = "preview-key") =>
        rotateSshKey(w.deps, w.plan, which, {
          platform: host.setup(),
          remote: w.servers.remote,
          sleep: async (ms) => {
            waited += ms;
          },
        });
      return { ...w, host, secret, guards, looks, jobs, run, waited: () => waited };
    }

    it("rotates it, proven by the preview server, and stores it where a merge request reads it", async () => {
      const w = await onGitLab();
      // Another pipeline of the repository runs, and this preview's waits for a click: no matter.
      w.host.listed = ["running", "success"];
      await w.run();
      const fresh = (await readFile(w.deps.paths.files.previewKeyPub, "utf8")).trim();
      const line = previewKeyLine(bareKey(fresh), REPOSITORY, w.plan.app.name);
      expect(await w.servers.keys(APP)).toEqual([w.deploy.publicKeyOpenSsh, line]);
      expect(w.host.secrets.get(w.secret)).toBe(
        await readFile(w.deps.paths.files.previewKey, "utf8"),
      );
      // In the scope of the merge requests' own environments, where their jobs run.
      expect(w.host.calls).toEqual([`secret review/preview/mr-*/${w.secret}`]);
      // A merge request's branch isn't protected, though the deploy branch is.
      expect(w.guards).toEqual([false]);
      const details = (w.deps.approvalHandler as ScriptedApprovalHandler).requests[0]?.details;
      expect(details).toContain(`GitLab's secret ${w.secret}`);
      expect(details).toContain("no pipeline of a preview runs that may still use it");
      expect(details).not.toContain("GitHub");
    });

    it("removes the old key only once no preview's pipeline runs, on any branch", async () => {
      const w = await onGitLab();
      w.host.listed = ["running"];
      w.host.jobs = w.jobs("running");
      const error = await failure(w.run());
      expect(error.message).toContain("A preview's pipeline still runs on GitLab after");
      expect(error.message).toContain("The new preview key is in place and works");
      // Both keys open the server, so nothing of that pipeline fails.
      expect(await w.servers.keys(APP)).toContain(w.oldLine);
      expect(await w.servers.keys(APP)).toHaveLength(3);
      expect(w.looks).toContainEqual({ limit: 100 });
      expect(JSON.stringify(w.looks)).not.toContain("ref");
      const before = w.waited();
      w.host.jobs = w.jobs("queued");
      const read = w.host.listPipelineJobs.bind(w.host);
      let reads = 0;
      w.host.listPipelineJobs = async () => {
        reads += 1;
        expect(await w.servers.keys(APP)).toContain(w.oldLine);
        if (reads === 3) w.host.jobs = w.jobs("success");
        return read();
      };
      await w.run();
      expect(w.waited() - before).toBe(30_000);
      expect(await w.servers.keys(APP)).not.toContain(w.oldLine);
      expect(await w.servers.keys(APP)).toHaveLength(2);
      // The second run had only the removal left: the secret was stored once.
      expect(w.guards).toHaveLength(1);
    });

    it("names GitLab where the deploy key is asked for instead", async () => {
      const w = await onGitLab();
      const error = await failure(w.run("deploy-key"));
      expect(error.message).toContain("GitLab holds the preview key in the preview environment");
      expect(error.hint).toContain("opscrew rotate preview-key");
    });
  });

  it("is refused outside a preview environment", async () => {
    const w = await world(ownPlan({ deployed: true }));
    expect((await failure(w.run("preview-key"))).code).toBe("INVALID_INPUT");
  });
});

describe("the authorized_keys scripts", () => {
  it("append once, after a last line without its newline, and remove only while the new line is there", async () => {
    const home = (
      await mkdtemp(join((await createTestPhaseDeps()).paths.root, "home-"))
    ).replaceAll("\\", "/");
    await mkdir(join(home, ".ssh"));
    const file = join(home, ".ssh", "authorized_keys");
    await writeFile(file, "ssh-ed25519 AAAAold old");
    expect((await sh(addKeyScript("ssh-ed25519 AAAAnew new"), home)).exitCode).toBe(0);
    expect((await sh(addKeyScript("ssh-ed25519 AAAAnew new"), home)).exitCode).toBe(0);
    expect(await readFile(file, "utf8")).toBe("ssh-ed25519 AAAAold old\nssh-ed25519 AAAAnew new\n");
    const refused = await sh(
      removeKeyScript("ssh-ed25519 AAAAold", "ssh-ed25519 AAAAgone x"),
      home,
    );
    expect(refused.exitCode).toBe(4);
    expect(await readFile(file, "utf8")).toContain("AAAAold");
    expect(
      (await sh(removeKeyScript("ssh-ed25519 AAAAold", "ssh-ed25519 AAAAnew new"), home)).exitCode,
    ).toBe(0);
    expect(await readFile(file, "utf8")).toBe("ssh-ed25519 AAAAnew new\n");
  });
});

// 059 (T5912, #763): the same promise on a Git host whose deploys prove a key.
describe("rotateSshKey: the deploy key off GitHub", () => {
  const SECRET = "OPSCREW_SSH_PRIVATE_KEY";

  /** GitLab's pipeline, whose deploys prove a key too (#775). */
  const GITLAB_CICD = {
    provider: "gitlab-ci",
    registry: "gitlab-registry",
    workflowPath: ".gitlab-ci.yml",
    branch: "main",
    deployTags: { enabled: false },
  };
  const gitlab = () => azure(undefined, new FakePipelines("gitlab"), GITLAB_CICD);

  async function azure(
    answer?: ScriptedApprovalHandler,
    host = new FakePipelines(),
    cicd: object = AZURE_CICD,
  ) {
    const base = testPlan({ deployed: true });
    // Azure DevOps's pipeline deploys to the app's server only.
    const plan = DeployPlanSchema.parse({
      ...base,
      cicd,
      supplyChain: { ...base.supplyChain, sign: false },
    });
    const w = await world(plan, answer === undefined ? {} : { answer });
    await updateServerAddresses(w.deps.paths, () => ({
      schemaVersion: 1,
      deployment: { ipv4: APP },
    }));
    const old = await ensureDeployKey(w.deps.paths, w.deps.redactor);
    await w.servers.add(APP, [old.publicKeyOpenSsh]);
    const run = (which: SshKeyName = "deploy-key") =>
      rotateSshKey(w.deps, w.plan, which, {
        platform: host.setup(),
        remote: w.servers.remote,
        sleep: async () => {},
      });
    const handler = w.deps.approvalHandler as ScriptedApprovalHandler;
    return { ...w, old, host, run, handler };
  }

  /** The server still opens with the old key. */
  async function oldKeyWorks(w: Awaited<ReturnType<typeof azure>>) {
    expect(await w.servers.keys(APP)).toContain(w.old.publicKeyOpenSsh);
  }

  it("adds the new key, replaces the pipeline's, proves it with a deploy, then removes the old one", async () => {
    const w = await azure();
    const old = w.old.publicKeyOpenSsh;
    const atDeploy: string[][] = [];
    w.host.onTrigger = async () => {
      atDeploy.push(await w.servers.keys(APP));
    };
    const result = await w.run();
    const fresh = await deployKeyNow(w);
    expect(fresh).not.toBe(old);
    expect(atDeploy).toEqual([[old, fresh]]);
    expect(await w.servers.keys(APP)).toEqual([fresh]);
    const privateKey = await readFile(w.deps.paths.files.deployKey, "utf8");
    expect(w.host.secrets.get(SECRET)).toBe(privateKey);
    // Who may use the key is limited before it is stored, and the deploy comes last.
    expect(w.host.calls).toEqual([
      "restrict",
      "pipeline .azure-pipelines/opscrew-deploy.yml production main",
      `secret production/${SECRET}`,
      "run .azure-pipelines/opscrew-deploy.yml main",
    ]);
    const [request, ...others] = w.handler.requests;
    expect(others).toEqual([]);
    expect(request).toMatchObject({ kind: "remote-exec", planHash: result.hash });
    expect(request?.details).toContain(
      `Azure DevOps's secret ${SECRET} (in the environment production) of acme/Shop/web is replaced`,
    );
    expect(request?.details).toContain("lets only it, and only from the branch main");
    expect(request?.details).not.toContain("GitHub");
    const record = await readArtifact("credentials", credentialsRecordFile(w.deps.paths));
    expect(record.environments.prod?.["deploy-key"]?.generation).toBe(2);
    const said = [
      w.deps.reporter.text(),
      JSON.stringify(w.deps.audit.entries),
      JSON.stringify(w.handler.requests),
    ].join("\n");
    for (const line of [...keyLines(privateKey), ...keyLines(w.old.privateKeyOpenSsh)]) {
      expect(said).not.toContain(line);
    }
  });

  it("does the same on GitLab, whose variable is replaced in place (#775)", async () => {
    const w = await gitlab();
    await w.run();
    expect(w.host.calls).toEqual([`secret production/${SECRET}`, "run .gitlab-ci.yml main"]);
    expect(await w.servers.keys(APP)).toEqual([await deployKeyNow(w)]);
    const details = w.handler.requests[0]?.details;
    expect(details).toContain(`GitLab's secret ${SECRET} (in the environment production)`);
    expect(details).not.toContain("GitHub");
  });

  /** The hosts whose good runs skip a job, so that the deploy job's own result counts (#775). */
  const BY_JOB = [
    ["GitLab", "gitlab", ".gitlab-ci.yml"],
    ["Forgejo", "forgejo", ".forgejo/workflows/opscrew-deploy.yml"],
    ["Gitea", "gitea", ".gitea/workflows/opscrew-deploy.yml"],
    ["Bitbucket", "bitbucket", "bitbucket-pipelines.yml"],
  ] as const;
  type ByJob = readonly [string, (typeof BY_JOB)[number][1], string];
  const byJob = ([, id, workflowPath]: ByJob, answer?: ScriptedApprovalHandler) =>
    azure(answer, new FakePipelines(id), {
      branch: "main",
      workflowPath,
      deployTags: { enabled: false },
      ...(id === "bitbucket"
        ? {
            provider: "bitbucket-pipelines",
            registry: "docker-hub",
            registryHost: "docker.io/acme",
          }
        : {
            provider: id === "gitlab" ? "gitlab-ci" : `${id}-actions`,
            registry: `${id}-registry`,
          }),
    });

  it.each(BY_JOB)("takes the deploy job's own result on %s (#775)", async (...row) => {
    const [name, , workflowPath] = row;
    const w = await byJob(row);
    const [deploy] = w.host.jobs.filter((job) => /^deploy/i.test(job.name));
    for (const [jobs, said] of [
      [[{ name: deploy?.name ?? "", status: "skipped" }], "without running its job"],
      [[{ name: "Build the image", status: "success" }], "without running its job"],
      [[{ name: deploy?.name ?? "", status: "failed" }], "did not succeed (failed)"],
      [[{ name: deploy?.name ?? "", status: "running" }], "didn't end within"],
    ] as const) {
      w.host.jobs = [...jobs];
      const error = await failure(w.run());
      expect(error.message).toContain(said);
      expect(error.message).toContain("The old key still works beside the new one");
      await oldKeyWorks(w);
    }

    w.host.calls.length = 0;
    w.host.jobs = [
      { name: "Another job", status: "skipped" },
      { name: deploy?.name ?? "", status: "success" },
    ];
    await w.run();
    expect(w.host.calls.at(-1)).toBe(`run ${workflowPath} main`);
    expect(await w.servers.keys(APP)).toEqual([await deployKeyNow(w)]);
    expect(w.handler.requests[0]?.details).toContain(`${name}'s secret ${SECRET}`);
  });

  it.each([
    [BY_JOB[1], "15.0.4+gitea-1.22.0", "16.0.0"],
    [BY_JOB[2], "1.25.5", "1.26.0"],
    [BY_JOB[2], "development", "1.26.0"],
  ] as const)("stops before any change on %s %s (#775)", async (row, version, since) => {
    const w = await byJob(row);
    w.host.version = version;
    const error = await failure(w.run());
    expect(error.message).toContain(`runs ${row[0]} ${version}, which can't say`);
    expect(error.message).toContain("Nothing was changed.");
    expect(error.hint).toContain(`to ${since} or newer`);
    expect(w.handler.requests).toEqual([]);
    expect(w.host.calls).toEqual([]);
    expect(await w.servers.keys(APP)).toEqual([w.old.publicKeyOpenSsh]);
  });

  it.each([
    ["fails", ["running", "failed"], "did not succeed (failed)"],
    ["is cancelled", ["cancelled"], "did not succeed (cancelled)"],
    ["skips its jobs", ["skipped"], "without running all of its jobs"],
    ["can't be followed", [new OpsCrewError("PROVIDER_ERROR", "Busy.")], "could not follow"],
    ["ends in an unknown state", ["unknown"], "could not follow"],
    ["never ends", ["running"], "didn't end within"],
  ] as const)(
    "keeps the old key when the deploy %s, and goes on from there",
    async (_how, reads, said) => {
      const w = await azure();
      w.host.reads = [...reads];
      const error = await failure(w.run());
      expect(error.message).toContain(said);
      expect(error.message).toContain(RUN_PAGE);
      expect(error.message).toContain("The old key still works beside the new one");
      expect(error.hint).toContain("`opscrew rotate deploy-key` again");
      await oldKeyWorks(w);
      expect(await deployKeyNow(w)).toBe(w.old.publicKeyOpenSsh);
      const stored = w.host.secrets.get(SECRET);

      w.host.reads = ["success"];
      await w.run();
      // The same new key, not another one.
      expect(w.host.secrets.get(SECRET)).toBe(stored);
      expect(await w.servers.keys(APP)).toEqual([await deployKeyNow(w)]);
    },
  );

  it("keeps the old key when it can't tell whether, or which, deploy started", async () => {
    const lost = await azure();
    lost.host.onTrigger = async () => {
      throw new OpsCrewError("PROVIDER_ERROR", "Lost.");
    };
    const unnamed = await azure();
    unnamed.host.named = false;
    for (const [w, said] of [
      [lost, "can't tell whether Azure DevOps started"],
      [unnamed, "didn't say which run it is"],
    ] as const) {
      const error = await failure(w.run());
      expect(error.message).toContain(said);
      expect(error.message).toContain("The old key still works beside the new one");
      expect(error.hint).toContain("`opscrew rotate deploy-key` again");
      await oldKeyWorks(w);
      expect(await deployKeyNow(w)).toBe(w.old.publicKeyOpenSsh);
    }
  });

  it("says what is deleted and what else the plan reaches, and binds the hash to it", async () => {
    const w = await azure(new ScriptedApprovalHandler(() => false));
    await failure(w.run());
    await failure(w.run());
    const moved = { ...w.plan, cicd: { ...w.plan.cicd, branch: "release" } };
    await failure(
      rotateSshKey(w.deps, moved, "deploy-key", {
        platform: w.host.setup(),
        remote: w.servers.remote,
        sleep: async () => {},
      }),
    );
    const [first, same, other] = w.handler.requests;
    expect(first?.details).toContain("deletes the secure file it replaces");
    expect(first?.details).toContain("every pipeline in that project, your own included");
    expect(same?.planHash).toBe(first?.planHash);
    expect(other?.planHash).not.toBe(first?.planHash);
  });

  it("goes on following after a read that failed", async () => {
    const w = await azure();
    const busy = new OpsCrewError("PROVIDER_ERROR", "Busy.");
    w.host.reads = [busy, "running", busy, busy, "success"];
    await w.run();
    expect(await w.servers.keys(APP)).toEqual([await deployKeyNow(w)]);
  });

  it("gives Azure DevOps no key that the server didn't get first", async () => {
    const w = await azure(
      new ScriptedApprovalHandler(() => {
        w.servers.offline.add(APP);
        return true;
      }),
    );
    await failure(w.run());
    expect(w.handler.requests).toHaveLength(1);
    expect(w.host.calls).toEqual([]);
    w.servers.offline.delete(APP);
    await oldKeyWorks(w);
  });

  it("keeps the old key when Azure DevOps doesn't take the new one", async () => {
    const w = await azure();
    w.host.failing = [SECRET];
    const error = await failure(w.run());
    expect(error.message).toContain("The old key still works beside the new one");
    expect(w.host.calls.join()).not.toContain("run ");
    await oldKeyWorks(w);
  });

  it("stops before anything while a deploy is queued, and before the key is replaced when one came since", async () => {
    const w = await azure();
    w.host.listed = ["running"];
    const error = await failure(w.run());
    expect(error.message).toContain("Nothing was changed.");
    expect(w.handler.requests).toEqual([]);
    expect(await w.servers.keys(APP)).toEqual([w.old.publicKeyOpenSsh]);

    const late = await azure(
      new ScriptedApprovalHandler(() => {
        late.host.listed = ["queued"];
        return true;
      }),
    );
    const stopped = await failure(late.run());
    expect(stopped.message).toContain("This run changed nothing in Azure DevOps.");
    expect(late.host.calls).toEqual([]);
    await oldKeyWorks(late);
  });

  it("changes nothing when it isn't approved", async () => {
    const w = await azure(new ScriptedApprovalHandler(() => false));
    const error = await failure(w.run());
    expect(error.message).toContain("Nothing on the servers or in Azure DevOps was changed.");
    expect(w.host.calls).toEqual([]);
    expect(await w.servers.keys(APP)).toEqual([w.old.publicKeyOpenSsh]);
  });
});
