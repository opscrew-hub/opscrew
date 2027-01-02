// Feature 123, T12306: the move off a pipeline, and the way back, as `opscrew provision` makes them
// (FR-12302, D10, SC-12302).
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { FakeZone } from "@opscrew/connector-cloudflare/testing";
import { type HostPlan, hostPlanHash, keyFingerprint } from "@opscrew/connector-ssh-host";
import type { GitPlatformDeployKey, RemoteExec } from "@opscrew/contracts";
import { exists, findExecutable, NodeCommandRunner, OpsCrewError } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { PIPELINES, releaseScriptPath, signedRunPath } from "@opscrew/iac-templates";
import {
  CICD_HOSTS,
  type CicdProvider,
  type DeployPlan,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { ED25519_FINGERPRINT, ownProject } from "../drift/__fixtures__/own-project";
import { setEnvironment } from "../environments/set";
import { FakeSignedServer } from "../release/signed/__fixtures__/server";
import { bareKey } from "../rotate/keys-files";
import { FakeCloudRunnerHost } from "../runners/__fixtures__/cloud-host";
import { RunnerHost } from "../runners/__fixtures__/own-host";
import type { HostAdapterApi } from "../shared/host-plan";
import { pipelineDrift, pipelineGoneCheck, protectionStatusLines } from "../status/server-secrets";
import {
  createProject,
  createTestPhaseDeps,
  FakeEngine,
  FakeGitHub,
  FakeGitPlatform,
  FakeRunnerGitHub,
  FakeSecretStore,
  fakeSharedCloudflare,
  ownPlan,
  projectRunner,
  readyRemote,
  releasedPlan,
  ScriptedApprovalHandler,
  testPlan,
  withServerSecrets,
} from "../testing";
import { noOtherApps } from "../testing/other-apps";
import { stillReachable } from "./off-pipeline";
import { runProvision } from "./run";
import type { ProvisionServices } from "./types";

/** The Git hosts whose runner OpsCrew installs on an app's server, each with a repository's address. */
const HOSTS: Partial<Record<CicdProvider, { registry: string; host: string }>> = {
  "github-actions": { registry: "ghcr", host: "github.com" },
  "gitlab-ci": { registry: "gitlab-registry", host: "gitlab.com" },
  "forgejo-actions": { registry: "forgejo-registry", host: "codeberg.org" },
  "gitea-actions": { registry: "gitea-registry", host: "gitea.com" },
};
const GITHUB: CicdProvider = "github-actions";
const PROVIDERS = (Object.keys(CICD_HOSTS) as CicdProvider[]).filter(
  (id) => CICD_HOSTS[id].serverRunner,
);
const DEPLOYED = "d".repeat(40);
/** The branch's newest commit, which doesn't run. */
const HEAD = "e".repeat(40);

/** The app's server: its deploy secrets, the image it runs, and the keys its deploy user takes. */
class AppServer {
  readonly store = new FakeSecretStore(undefined, {
    run: (command: string) => this.#other(command),
  } as never);
  /** Each key's `<type> <base64>`; `undefined` before the first login with a key that is named. */
  keys: string[] | undefined;
  /** Until then it takes the key of this file, which a host plan may have replaced there. */
  keyOf: string | undefined;
  readonly facts: Record<string, string> = {
    folder: "yes",
    git: "yes",
    flock: "yes",
    setsid: "yes",
    buildx: "yes",
    arch: "amd64",
    memory: "6000",
    disk: "40000",
    image: "",
    others: "",
  };
  /** The commit that was noted beside the image. */
  noted: string | undefined;
  /** The fingerprint that was noted as the pipeline's key. */
  pipelineKey: string | undefined;
  /** The connection drops before the next removal of an old key. */
  drops = false;
  #host = "";

  readonly remote = (host: string, keyFile?: string): RemoteExec => {
    const shell = this.store.remote();
    return {
      host,
      run: async (command, options) => {
        this.#host = host;
        if (keyFile !== undefined) {
          const key = bareKey(await readFile(`${keyFile}.pub`, "utf8"));
          this.keys ??= [key];
          if (!this.keys.includes(key)) {
            return { exitCode: 255, stdout: "", stderr: "Permission denied (publickey)." };
          }
        }
        return shell.run(command, options);
      },
    };
  };

  async #other(command: string) {
    const ok = (stdout = "") => ({ exitCode: 0, stdout, stderr: "" });
    if (command.includes("echo folder=yes")) {
      const running = this.noted === undefined ? {} : { running: this.noted };
      return ok(
        Object.entries({ ...this.facts, ...running })
          .map(([name, value]) => `${name}=${value}\n`)
          .join(""),
      );
    }
    const noted = /^printf '%s %s\\n' \S+ ([0-9a-f]{40}) > \S+\/deployed\.new$/m.exec(command)?.[1];
    if (noted !== undefined) {
      this.noted = noted;
      return ok();
    }
    if (command.includes("echo read=yes")) {
      const note = this.pipelineKey === undefined ? [] : [`pipeline=${this.pipelineKey}`];
      const one = this.keyOf === undefined ? [] : [bareKey(await readFile(this.keyOf, "utf8"))];
      const keys = (this.keys ?? one).map((key) => `login=${key} opscrew`);
      return ok(
        [
          ...note,
          ...keys,
          'login=command="/bin/check",no-pty ssh-ed25519 AAAA',
          "read=yes",
          "",
        ].join("\n"),
      );
    }
    const key = /^printf '%s\\n' '?(SHA256:[^' ]+)'? > \S+\/pipeline-key\.new$/m.exec(command)?.[1];
    if (key !== undefined) {
      this.pipelineKey = key;
      return ok();
    }
    if (/^rm -f \S+\/pipeline-key$/.test(command)) {
      this.pipelineKey = undefined;
      return ok();
    }
    if (command.includes("authorized_keys")) {
      if (this.drops && command.includes("\nold=")) {
        this.drops = false;
        return { exitCode: 255, stdout: "", stderr: "client_loop: send disconnect: Broken pipe" };
      }
      const quoted = (name: string) =>
        bareKey(new RegExp(`^${name}='([^']+)'$`, "m").exec(command)?.[1] ?? "");
      if (command.includes("\nold=")) this.keys = this.keys?.filter((key) => key !== quoted("old"));
      else if (!this.keys?.includes(quoted("line"))) this.keys?.push(quoted("line"));
      return ok();
    }
    return readyRemote(this.#host).run(command);
  }
}

/** A Git host other than GitHub, with its secrets and its pipeline's runs. */
class Platform extends FakeGitPlatform {
  readonly secrets = new Map<string, string>();
  runs: { id: string; status: string; url: string; sha: string }[] = [];
  readonly requests: { title: string; body: string }[] = [];
  override async setSecret(_remote: unknown, name: string, value = "") {
    this.secrets.set(name, value);
  }
  override async secretExists(_remote?: unknown, name = "") {
    return this.secrets.has(name);
  }
  override async deleteSecret(_remote?: unknown, name = "") {
    this.secrets.delete(name);
  }
  async listPipelineRuns() {
    return this.runs;
  }
  override async createChangeRequest(
    remote: { fullPath: string; host: string },
    input: { title: string; body: string; head: string; base: string },
  ) {
    this.requests.push(input);
    return super.createChangeRequest(remote, input);
  }
  override async getRepo(remote: { fullPath: string; host: string }) {
    const repo = await super.getRepo(remote);
    return { ...repo, sshUrl: `git@${remote.host}:${remote.fullPath}.git` };
  }
  deployKeyList: GitPlatformDeployKey[] = [];
  async deployKeys() {
    return this.deployKeyList;
  }
  async addReadKey(_remote: unknown, { title, publicKey }: { title: string; publicKey: string }) {
    const key = { id: 1, title, key: publicKey, readOnly: true };
    this.deployKeyList.push(key);
    return key;
  }
  async removeDeployKey() {
    this.deployKeyList = [];
  }
}

/** An app on a server OpsCrew created, whose pipeline runs there and reads its secrets there. */
async function world(provider: CicdProvider = GITHUB) {
  const of = HOSTS[provider] as { registry: string; host: string };
  const base = releasedPlan(testPlan({ userSecret: false }));
  const plan = withServerSecrets({
    ...base,
    deployment: testPlan().deployment,
    cicd: { provider, registry: of.registry, branch: "main" } as DeployPlan["cicd"],
    environment: undefined,
  } as DeployPlan);
  const project = await createProject(plan);
  if (provider !== GITHUB) {
    const url = `https://${of.host}/acme/shop.git`;
    await project.git(project.root, "remote", "set-url", "origin", url);
    await project.git(project.root, "remote", "set-url", "--push", "origin", project.bare);
  }
  /** Refuses an approval by its title. */
  const refuse: { title?: RegExp } = {};
  const handler = new ScriptedApprovalHandler(({ title }) => refuse.title?.test(title) !== true);
  const deps = await createTestPhaseDeps({
    root: project.root,
    env: {
      ...process.env,
      OPSCREW_HOME: join(project.root, ".home-opscrew"),
      HCLOUD_TOKEN: fakeSecret("hcloud-token"),
    },
    runner: projectRunner(),
    approvalHandler: handler,
  });
  const server = new AppServer();
  server.keyOf = deps.paths.files.deployKeyPub;
  const runner = new FakeCloudRunnerHost();
  const github = new FakeGitHub();
  const platform = new Platform();
  const engine = new FakeEngine();
  const services = {
    ...server.store.services,
    engine: async () => engine,
    provider: { configured: true, verify: async () => ({ ok: true, message: "ok" }) },
    ...(provider === GITHUB
      ? { github, runnerGitHub: new FakeRunnerGitHub() }
      : { github: null, gitPlatform: platform.client }),
    tcpConnect: async () => true,
    remote: server.remote,
    sleep: async () => undefined,
    sharedCloudflare: fakeSharedCloudflare(new FakeZone()),
    otherApps: { inspect: noOtherApps },
    runnerHost: runner,
  } as unknown as ProvisionServices;
  const readPlan = () => readArtifact("plan", deps.paths.files.plan);
  const said = () => deps.reporter.text();
  return {
    ...project,
    gitIn: (...args: string[]) => project.git(project.root, ...args),
    provider,
    deps,
    handler,
    refuse,
    server,
    runner,
    github,
    platform,
    services,
    readPlan,
    said,
    /** The Git host's secrets, by name. */
    atHost: () => [...(provider === GITHUB ? github.secrets : platform.secrets).keys()],
    /** The titles asked for since the last call. */
    asked: () => handler.requests.splice(0).map(({ title }) => title),
    provision: (planOnly = false) =>
      runProvision(deps, { services, ...(planOnly ? { planOnly } : {}) }),
  };
}
type World = Awaited<ReturnType<typeof world>>;

/** The user merges the deploy pull request on the Git host. */
async function merge(w: World): Promise<void> {
  // A second pull request has a branch of its own: the first one's is still there.
  const branch = await w.gitIn("branch", "--show-current");
  await w.gitIn("checkout", "-q", "main");
  await w.gitIn("merge", "-q", "--no-edit", branch);
  await w.gitIn("push", "-q", "origin", "main");
}

/**
 * A push's pipeline deploys `DEPLOYED`, with the secrets on the server. The newest run that succeeded is
 * a later one that changed nothing there, and carries the branch's commit.
 */
function pipelineDeploys(w: World): void {
  w.server.store.used = w.server.store.version;
  const digest = `sha256:${"1".repeat(64)}`;
  w.server.facts.image = `registry.example/shop@${digest}`;
  w.github.registry.build(digest, { runId: 5, commit: DEPLOYED, environment: "prod" });
  w.github.workflowRuns = [run("completed", "success")] as never;
  w.platform.runs = [{ id: "7", status: "success", url: "https://example.com/7", sha: HEAD }];
}
const run = (status: string, conclusion: string | null) => ({
  id: 7,
  status,
  conclusion,
  htmlUrl: "https://example.com/runs/7",
  headSha: HEAD,
  createdAt: "2027-01-01T10:00:00Z",
});

/** The app deployed by its pipeline, which its plan then loses. */
async function leaving(provider?: CicdProvider): Promise<World> {
  const w = await world(provider);
  await w.provision();
  await merge(w);
  pipelineDeploys(w);
  // What an app whose secrets were at the Git host once still has there.
  for (const secrets of [w.github.secrets, w.platform.secrets]) {
    secrets.set("OPSCREW_SSH_PRIVATE_KEY", "kept");
  }
  await setEnvironment(w.deps, { runner: { runner: "none" } });
  w.asked();
  return w;
}

async function failure(promise: Promise<unknown>): Promise<OpsCrewError> {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(OpsCrewError);
  return error as OpsCrewError;
}

const whole = (error: OpsCrewError) => `${error.message} ${error.hint}`;
const fingerprint = async (w: World) =>
  keyFingerprint(await readFile(w.deps.paths.files.deployKeyPub, "utf8"));
const reachable = async (w: World) =>
  stillReachable(w.deps, await w.readPlan(), {
    services: w.services,
    host: (w.provider === GITHUB
      ? { api: w.github, owner: "acme", repo: "shop", defaultBranch: "main" }
      : undefined) as never,
  });

/** What `opscrew status` says of it, and what `opscrew verify` and `opscrew secure` check. */
const reported = async (w: World) => {
  const plan = await w.readPlan();
  const check = await pipelineGoneCheck(w.deps, plan, {
    github: { client: w.github, repo: { owner: "acme", repo: "shop" } },
    services: w.services,
  });
  const lines = await protectionStatusLines(w.deps, plan, w.services);
  const notes: string[] = [];
  const drift = await pipelineDrift(w.deps, plan, w.services, notes);
  return { check, status: lines.join("\n"), drift, notes };
};

const RUNNER = /runner/i;
const SECRETS = /^Delete \d+ deploy secrets? from/;
const KEY = /deploy key/i;

describe.skipIf(!findExecutable("git"))("the move off the pipeline (123, FR-12302)", () => {
  it.each(PROVIDERS)(
    "takes the runner, the secrets, the key and the file of %s away, in that order",
    async (provider) => {
      const w = await leaving(provider);
      const { workflowPath } = (await w.readPlan()).cicd;
      const before = await fingerprint(w);
      expect(w.runner.facts.runners).toHaveLength(1);

      await w.provision();
      const asked = w.asked();
      const order = [RUNNER, SECRETS, KEY].map((title) =>
        asked.findIndex((one) => title.test(one)),
      );
      expect(order).toEqual([...order].sort((a, b) => a - b));
      expect(order[0]).toBeGreaterThanOrEqual(0);
      expect(w.runner.facts.runners).toEqual([]);
      expect(w.atHost()).toEqual([]);
      // No key the pipeline had or could open opens the server any more.
      expect(await fingerprint(w)).not.toBe(before);
      expect(w.server.keys).toHaveLength(1);
      // Only the running image's own provenance says its commit, never the newest run (finding 27).
      expect(w.server.noted).toBe(provider === GITHUB ? DEPLOYED : undefined);
      if (provider !== GITHUB) {
        expect(w.said()).toContain("your first release can't list what changed since");
      }
      expect(w.server.store.secrets?.OPSCREW_APP_ENV).toContain("SESSION_SECRET=");
      // The file goes with the pull request, and until it is merged every text says so.
      const removed = await w.gitIn("show", "--name-status", "--format=", "HEAD");
      // GitLab runs no other file, so that one stays for the other environments' (finding 25).
      const stays = PIPELINES[provider].rootFile !== undefined;
      expect(removed).toContain(`${stays ? "M" : "D"}\t${workflowPath}`);
      const request = provider === GITHUB ? w.github.pulls.at(-1) : w.platform.requests.at(-1);
      expect(request?.body).toContain(workflowPath);
      expect(w.said()).toContain(`${workflowPath} is still on main, so a push still starts it`);

      await merge(w);
      await w.provision();
      expect(w.asked().filter((one) => [RUNNER, SECRETS, KEY].some((t) => t.test(one)))).toEqual(
        [],
      );
      expect(w.said()).toContain("No pipeline deploys prod");
    },
    120_000,
  );

  it("keeps GitLab's one pipeline file for the other environments, without this one's jobs", async () => {
    const w = await leaving("gitlab-ci");
    const staging = "deploy-staging:\n  script: [sh opscrew/environments/staging/deploy.sh]\n";
    await mkdir(join(w.root, ".gitlab"), { recursive: true });
    await writeFile(join(w.root, ".gitlab/opscrew-deploy-staging.yml"), staging);
    await w.gitIn("add", ".gitlab");
    await w.gitIn("commit", "-q", "-m", "Staging");
    await w.gitIn("push", "-q", "origin", "main");
    await w.provision();
    await merge(w);
    const [header = "", pipeline = ""] = (
      await readFile(join(w.root, ".gitlab-ci.yml"), "utf8")
    ).split("\n---\n");
    expect(Object.keys(parse(header).spec.inputs)).toContain("rollback_to");
    const { include, stages, variables, workflow, ...jobs } = parse(pipeline);
    expect(include).toContainEqual({
      local: ".gitlab/opscrew-deploy-*.yml",
      rules: [{ exists: [".gitlab/opscrew-deploy-*.yml"] }],
    });
    expect([stages, variables, workflow]).not.toContain(undefined);
    // GitLab refuses a file without a job, so one is there that never runs.
    expect(Object.values(jobs)).toEqual([expect.objectContaining({ rules: [{ when: "never" }] })]);
    expect(await readFile(join(w.root, ".gitlab/opscrew-deploy-staging.yml"), "utf8")).toBe(
      staging,
    );
    await w.provision();
    expect(w.said()).toContain("No pipeline deploys prod");
  }, 120_000);

  it("stops before any change while GitLab's one file is edited and stays as it is", async () => {
    const w = await leaving("gitlab-ci");
    const file = join(w.root, ".gitlab-ci.yml");
    await writeFile(file, `${await readFile(file, "utf8")}lint:\n  script: [make lint]\n`);
    await w.gitIn("commit", "-q", "-am", "Lint");
    await w.gitIn("push", "-q", "origin", "main");
    w.refuse.title = /This run needs OpsCrew's version of \.gitlab-ci\.yml/;
    const refused = await failure(w.provision());
    expect(whole(refused)).toContain("Nothing was changed.");
    expect(refused.message).toContain(
      "it still deploys prod, which you release yourself, and the other environments' pipelines run only through this file",
    );
    expect(w.runner.facts.runners).toHaveLength(1);
    expect(w.atHost()).toContain("OPSCREW_SSH_PRIVATE_KEY");
    expect(await readFile(file, "utf8")).toContain("make lint");
  }, 120_000);

  it.each([
    { at: "the runner", refused: RUNNER, says: "a push still deploys it too", left: 3 },
    { at: "the Git host's secrets", refused: SECRETS, says: "still has deploy secrets", left: 2 },
    { at: "the deploy key", refused: KEY, says: "can still log in to the server with it", left: 1 },
  ])(
    "stops at $at, says how the app is deployed, and goes on from there",
    async ({ refused, says, left }) => {
      const w = await leaving();
      w.refuse.title = refused;
      const stopped = await failure(w.provision());
      expect(whole(stopped)).toContain("The app can be released with `opscrew release`");
      expect(whole(stopped)).toContain(says);
      expect(whole(stopped)).toContain("`opscrew provision` goes on from there.");
      // The pipeline's file is still there, and so is everything after the step that stopped.
      const all = [/has the runner of/, /has deploy secrets/, /deploy key/, /is still on main/];
      expect(await reachable(w)).toEqual(
        all.slice(3 - left).map((line) => expect.stringMatching(line)),
      );
      const during = await reported(w);
      expect(during.status).toContain("may still change what runs on prod's server");
      expect(during.status).toContain("so a push still starts it");
      expect(during.check).toMatchObject({ id: "pipeline-gone", status: "warn" });
      expect(during.check?.message).toContain("The protection isn't on yet");
      expect(during.drift).toMatchObject([{ area: "server", restoredByProvision: true }]);
      expect(during.drift[0]?.detail).toContain("so a push still starts it");
      expect(await exists(join(w.root, (await w.readPlan()).cicd.workflowPath))).toBe(true);

      delete w.refuse.title;
      w.asked();
      await w.provision();
      const asked = w.asked();
      expect([RUNNER, SECRETS, KEY].filter((t) => asked.some((one) => t.test(one)))).toHaveLength(
        left,
      );
      expect((await reported(w)).check?.status).toBe("warn");
      await merge(w);
      expect(await reachable(w)).toEqual([]);
      const done = await reported(w);
      expect(done.status).toContain("No pipeline deploys prod");
      expect(done.check).toMatchObject({ id: "pipeline-gone", status: "pass" });
      expect(done).toMatchObject({ drift: [], notes: [] });
    },
    120_000,
  );

  it("goes on with the key when the connection dropped before the old one went (finding 24)", async () => {
    const w = await leaving();
    const before = await fingerprint(w);
    w.server.drops = true;
    expect(whole(await failure(w.provision()))).toContain(
      "`opscrew provision` goes on from there.",
    );
    // This computer has the new key, and the server takes both.
    expect(await fingerprint(w)).not.toBe(before);
    expect(w.server.keys).toHaveLength(2);
    const during = await reported(w);
    expect(during.status).toContain("The deploy key the old pipeline had or could open isn't");
    expect(during.check?.status).toBe("warn");

    w.asked();
    await w.provision();
    expect(w.asked().filter((title) => KEY.test(title))).toHaveLength(1);
    expect(w.server.keys).toHaveLength(1);
    await merge(w);
    expect((await reported(w)).check?.status).toBe("pass");
  }, 120_000);

  it("replaces the pipeline's key too when an older replacement wasn't over", async () => {
    const w = await leaving();
    const plan = await w.readPlan();
    // `opscrew rotate deploy-key`, whose pipeline still deployed then, had yet to remove this one.
    const older = `ssh-ed25519 ${Buffer.from("an older deploy key").toString("base64")}`;
    await writeFile(`${w.deps.paths.files.deployKey}.previous.pub`, `${older}\n`);
    w.server.keys = [bareKey(await readFile(w.deps.paths.files.deployKeyPub, "utf8")), older];
    const before = await fingerprint(w);
    await w.provision();
    expect(await fingerprint(w)).not.toBe(before);
    expect(w.server.keys).toHaveLength(1);
    await merge(w);
    expect(await stillReachable(w.deps, plan, { services: w.services })).toEqual([]);
  }, 120_000);

  it("says that the protection is on only from what the server shows", async () => {
    const w = await leaving();
    const old = bareKey(await readFile(w.deps.paths.files.deployKeyPub, "utf8"));
    await w.provision();
    await merge(w);
    expect((await reported(w)).check?.status).toBe("pass");

    // A server from a snapshot takes the old key again, whatever this computer recorded.
    w.server.keys?.push(old);
    expect((await reported(w)).status).toContain("The deploy key the old pipeline had");
    w.server.keys?.pop();
    w.server.keys?.push(`ssh-ed25519 ${Buffer.from("somebody's key").toString("base64")}`);
    const other = await reported(w);
    expect(other.status).toMatch(/couldn't see whose key SHA256:\S+ is, which logs in/);
    expect(other.check?.status).toBe("warn");
    expect(other.drift).toEqual([]);
    expect(other.notes).toHaveLength(1);
    // One whose sshd takes its keys from another file shows not even the key OpsCrew logged in with.
    w.server.keys = [];
    expect((await reported(w)).status).toContain("couldn't see which keys log in to the server");
    w.server.keys = undefined;
    const read = w.services.remote;
    w.services.remote = () => {
      throw new OpsCrewError("COMMAND_FAILED", "The server did not answer.");
    };
    expect((await reported(w)).status).toContain("which keys log in to the server");
    w.services.remote = read as never;
  }, 120_000);

  it("takes the runner and the old key off a server the user owns, each by its own host plan", async () => {
    const own = ownPlan();
    const plan = withServerSecrets({
      ...releasedPlan(own),
      deployment: own.deployment,
      environment: undefined,
    } as DeployPlan);
    const s = await ownProject({ plan });
    const host = new RunnerHost(s.host.facts);
    const server = new AppServer();
    server.keyOf = s.deps.paths.files.deployKeyPub;
    const services = {
      ...s.services,
      ...server.store.services,
      remote: (name: string) => server.remote(name),
      own: { ...s.services.own, host },
      runnerGitHub: new FakeRunnerGitHub(),
      runnerHost: { inspect: async () => host.facts },
    } as unknown as ProvisionServices;
    const provision = () => runProvision(s.deps, { services, hostKey: ED25519_FINGERPRINT });
    await provision();
    s.engine.changes = [];
    await s.git(s.root, "checkout", "-q", "main");
    await s.git(s.root, "merge", "-q", "--ff-only", "opscrew/deploy-setup");
    await s.git(s.root, "push", "-q", "origin", "main");
    server.store.used = server.store.version;
    await setEnvironment(s.deps, { runner: { runner: "none" } });
    expect(host.facts.runners).toHaveLength(1);
    const before = keyFingerprint(await readFile(s.deps.paths.files.deployKeyPub, "utf8"));
    const applied = host.applies.length;

    await provision();
    expect(host.facts.runners).toEqual([]);
    expect(keyFingerprint(await readFile(s.deps.paths.files.deployKeyPub, "utf8"))).not.toBe(
      before,
    );
    const changes = host.applies
      .slice(applied)
      .map(({ plan: one }) =>
        one.steps.filter(({ state }) => state === "change").map(({ id }) => id),
      );
    const runner = changes.findIndex((ids) => ids.includes("github-runner"));
    expect(runner).toBeGreaterThanOrEqual(0);
    expect(changes.findIndex((ids) => ids.includes("deploy-key"))).toBeGreaterThan(runner);
    // Each of them was approved by its own hash.
    for (const { plan: one, options } of host.applies.slice(applied)) {
      expect(options.approvedHash).toBe(hostPlanHash(one));
    }
  }, 120_000);

  it("changes nothing for --plan-only, and says what the run that applies takes away", async () => {
    const w = await leaving();
    const planned = await w.provision(true);
    expect(planned.later?.map(({ why }) => why).join("\n")).toContain(
      "the host plan that removes the app's runner from its server",
    );
    expect(w.runner.facts.runners).toHaveLength(1);
    expect(w.atHost()).toContain("OPSCREW_SSH_PRIVATE_KEY");
    expect(await reachable(w)).toHaveLength(4);
  }, 120_000);

  it("takes nothing away while the server can't take a release or a deploy runs", async () => {
    const w = await leaving();
    delete w.server.facts.git;
    expect(whole(await failure(w.provision()))).toContain("a push still deploys the app");
    expect(w.runner.facts.runners).toHaveLength(1);

    w.server.facts.git = "yes";
    w.github.workflowRuns = [run("in_progress", null)] as never;
    const running = await failure(w.provision());
    expect(whole(running)).toContain("https://example.com/runs/7");
    expect(whole(running)).toContain("a push still deploys the app");
    expect(w.runner.facts.runners).toHaveLength(1);
    expect(w.atHost()).toContain("OPSCREW_SSH_PRIVATE_KEY");
  }, 120_000);

  it.each([
    ["another app's files", (w: World) => Object.assign(w.server.facts, { others: "blog" })],
    [
      "another app's runner",
      (w: World) => {
        const [own] = w.runner.facts.runners;
        w.runner.facts = {
          ...w.runner.facts,
          runners: [own, { ...own, app: "blog" }] as typeof w.runner.facts.runners,
        };
      },
    ],
  ])(
    "is refused before any change while the server has %s",
    async (_what, change) => {
      const w = await leaving();
      change(w);
      const refused = await failure(w.provision());
      expect(refused.code).toBe("PHASE_PRECONDITION");
      expect(whole(refused)).toContain("blog");
      expect(whole(refused)).toContain("Nothing was changed.");
      expect(w.asked().filter((title) => title !== "")).toEqual([]);
      expect(w.atHost()).toContain("OPSCREW_SSH_PRIVATE_KEY");
    },
    120_000,
  );

  it("is refused while the pipeline's file has the dashboard's pipelines too", async () => {
    const w = await leaving();
    const file = join(w.root, (await w.readPlan()).cicd.workflowPath);
    const text = await readFile(file, "utf8");
    await writeFile(file, `${text}    # opscrew-dashboard: end\n`);
    const refused = await w.provision().then(
      () => "",
      (error: OpsCrewError) => whole(error),
    );
    expect(refused).toContain("dashboard");
    expect(w.runner.facts.runners).toHaveLength(1);
  }, 120_000);
});

describe.skipIf(!findExecutable("git"))("the way back to a pipeline (123, FR-12302)", () => {
  it.each(PROVIDERS)(
    "gives an app its user releases a pipeline of %s again, and takes it away once more",
    async (provider) => {
      const w = await leaving(provider);
      await w.provision();
      await merge(w);
      const released = await w.readPlan();
      const script = join(w.root, releaseScriptPath(released));
      expect(await exists(script)).toBe(true);
      const second = await fingerprint(w);

      await setEnvironment(w.deps, { runner: { runner: "server" } });
      await w.provision();
      expect(w.runner.facts.runners).toHaveLength(1);
      expect(await exists(join(w.root, released.cicd.workflowPath))).toBe(true);
      expect(await exists(script)).toBe(false);
      // Its first deploy finds no digest of the user's own release to take a snapshot under.
      expect(w.said()).toContain("run `opscrew snapshot` before you merge");
      expect(w.server.pipelineKey).toBeUndefined();
      await merge(w);
      pipelineDeploys(w);
      // The pipeline's server may have given the key away again, so it is replaced again.
      await setEnvironment(w.deps, { runner: { runner: "none" } });
      await w.provision();
      expect(w.runner.facts.runners).toEqual([]);
      expect(await fingerprint(w)).not.toBe(second);
      await merge(w);
      expect(await exists(script)).toBe(true);
    },
    180_000,
  );
});

describe.skipIf(!findExecutable("git") || !findExecutable("ssh-keygen"))(
  "signed releases after the move off the pipeline (123, FR-12314)",
  () => {
    /** An app leaving its pipeline, whose plan has a signing key that Git signs with here. */
    const signing = async () => {
      const w = await leaving("forgejo-actions");
      const real = new NodeCommandRunner();
      const key = join(w.root, ".git", "laptop");
      await real.run("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "", "-f", key]);
      const line = (await readFile(`${key}.pub`, "utf8")).trim();
      await w.gitIn("config", "gpg.format", "ssh");
      await w.gitIn("config", "user.signingkey", `${key}.pub`);
      const plan = await w.readPlan();
      const keys = [{ name: "laptop", publicKey: line.split(" ").slice(0, 2).join(" ") }];
      await writeArtifact("plan", w.deps.paths.files.plan, {
        ...plan,
        environment: {
          ...plan.environment,
          deploySource: { from: "main" },
          runner: "none",
          signedReleases: { keys },
        },
      });
      const signed = new FakeSignedServer(() => w.deps.clock.now());
      // Who can get on the server is what the steps before it left there.
      const look = () => {
        signed.runners = w.runner.facts.runners.map(({ app }) => `the runner of ${app}`);
        const [first = "", ...others] = (w.server.keys ?? []).map((key) => keyFingerprint(key));
        signed.deployKey = first;
        signed.otherKeys = others;
      };
      const { host, remote } = w.services as unknown as {
        host: HostAdapterApi;
        remote: AppServer["remote"];
      };
      Object.assign(w.deps, { terminal: real });
      Object.assign(w.services, {
        remote: (address: string, keyFile?: string): RemoteExec => {
          const shell = remote(address, keyFile);
          return {
            ...shell,
            run: (command, options) => {
              look();
              return /signed-releases[.]look|[/]looked|sudo -n true/.test(command)
                ? signed.remote.run(command, options)
                : shell.run(command, options);
            },
          };
        },
        host: {
          ...host,
          apply: (to: RemoteExec, plan: HostPlan, options: never) =>
            plan.steps[0]?.id === "signed-releases"
              ? signed.host.apply(to, plan, options)
              : host.apply(to, plan, options),
        },
      });
      return { ...w, signed };
    };
    const SIGNED = /release what you sign/;

    it("come last, once nothing of the pipeline is left, and go first when the plan drops them", async () => {
      const w = await signing();
      await w.provision(true);
      expect(w.said()).toContain("The host plan that lets the app's server release what you sign");
      expect(w.signed.applied).toEqual([]);

      await w.provision();
      const asked = w.asked();
      const at = (title: RegExp) => asked.findIndex((one) => title.test(one));
      for (const before of [RUNNER, SECRETS, KEY]) {
        expect(at(before)).toBeGreaterThanOrEqual(0);
        expect(at(SIGNED), asked.join("\n")).toBeGreaterThan(at(before));
      }
      expect(w.signed.installed?.program).toContain("opscrew-signed-release");
      const plan = await w.readPlan();
      expect(plan.deployment.signedReleases?.id).toBe(w.signed.installed?.deployment);
      expect(w.platform.deployKeyList).toHaveLength(1);
      // The approval is recorded once, and the repository has the script.
      const hashes = plan.approvals.map(({ planHash }) => planHash);
      const hash = hostPlanHash(w.signed.applied[0] as HostPlan);
      expect(hashes.filter((one) => one === hash)).toHaveLength(1);
      expect(await w.gitIn("show", `HEAD:${signedRunPath(plan)}`)).toContain("#!/bin/sh");

      // Nothing changes when it runs again.
      await w.provision();
      expect(w.signed.applied).toHaveLength(1);
      expect((await w.readPlan()).deployment.signedReleases).toEqual(
        plan.deployment.signedReleases,
      );

      // Dropped from the plan: off the server first, then out of the repository.
      const { signedReleases: _dropped, ...environment } = plan.environment ?? {};
      await writeArtifact("plan", w.deps.paths.files.plan, {
        ...(await w.readPlan()),
        environment: environment as DeployPlan["environment"],
      });
      w.asked();
      await w.provision();
      expect(w.asked()[0]).toMatch(/Stop releasing what is signed/);
      expect(w.signed.installed).toBeUndefined();
      expect(w.platform.deployKeyList).toEqual([]);
      const after = await w.readPlan();
      expect(after.deployment.signedReleases).toBeUndefined();
      expect(after.approvals.map(({ planHash }) => planHash)).toContain(
        hostPlanHash(w.signed.applied[1] as HostPlan),
      );
      await expect(w.gitIn("show", `HEAD:${signedRunPath(plan)}`)).rejects.toThrow();
    }, 120_000);
  },
);
