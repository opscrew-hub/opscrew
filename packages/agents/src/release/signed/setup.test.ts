// Feature 123, T12311: setting up signed releases, changing who signs them and ending them, with real Git
// and ssh-keygen here and a server and a Git host from a few values. What the host plan's scripts do on a
// real server is in `install.docker.test.ts`.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  HostApplyError,
  type HostPlan,
  hostPlanHash,
  keyFingerprint,
} from "@opscrew/connector-ssh-host";
import type {
  CommandResult,
  CommandRunner,
  GitPlatformClient,
  GitPlatformDeployKey,
  RemoteExec,
} from "@opscrew/contracts";
import { NodeCommandRunner, OpsCrewError, sha256Hex } from "@opscrew/core";
import {
  type DeployPlan,
  DeployPlanSchema,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { ensureDeployKey } from "../../shared";
import { createTestPhaseDeps, ScriptedApprovalHandler } from "../../testing";
import { releasedPlan, releaseProject } from "../../testing/release";
import { changeSigningKeys } from "./keys";
import {
  endSignedReleasesFirst,
  signedReleasesFollow,
  withSignedReleasesRemoved,
} from "./provision";
import {
  endSignedReleases,
  ensureSignedReleases,
  readKeyTitle,
  type SignedReleasesServices,
} from "./setup";

const real = new NodeCommandRunner();
const ok = (stdout = "", exitCode = 0): CommandResult => ({ exitCode, stdout, stderr: "" });
const hostKey = (name: string) => `ssh-ed25519 ${Buffer.from(`host ${name}`).toString("base64")}`;
const readKey = (name: string) => `ssh-ed25519 ${Buffer.from(`read ${name}`).toString("base64")}`;

interface Params {
  deployment: string;
  fresh: boolean;
  program: string;
  service: string;
  timer: string;
  allowedSigners: string;
  knownHosts: string;
  settings: string;
  buildValues: string;
}

/** The app's server: what is installed there, and who can get on it. */
class FakeServer {
  installed: Params | undefined;
  number: number | undefined;
  readKey: string | undefined;
  runners: string[] = [];
  /** More keys of the login deploy, by fingerprint. */
  otherKeys: string[] = [];
  deployKey = "";
  clockAhead = 0;
  looks = 0;
  looked = "Nothing new to release.";
  readonly applied: HostPlan[] = [];
  /** Stops the next apply: before it changed anything, or with everything in place. */
  stop: "first" | "last" | undefined;
  /** Runs at the start of each apply. */
  onApply: () => Promise<void> = async () => {};
  /** The server doesn't answer. */
  off = false;
  keysMade = 0;

  constructor(private readonly now: () => Date) {}

  readonly remote = {
    run: async (command: string): Promise<CommandResult> => {
      if (this.off) throw new Error("Connection timed out");
      if (command.includes("/looked")) {
        this.looks++;
        const at = (seconds: number) =>
          new Date(Date.UTC(2027, 0, 2, 3, 4, seconds)).toISOString().replace(".000", "");
        return ok(`${at(this.looks)}\n${at(this.looks < 3 ? 0 : 3)} ${this.looked}\n`);
      }
      return ok(command.includes("signed-releases.look") ? this.#look() : "root\n");
    },
  } as unknown as RemoteExec;

  #look(): string {
    const { installed } = this;
    const file = (name: string, text: string) => [
      `sum.${name}=${sha256Hex(text)}`,
      `text.${name}=${Buffer.from(text).toString("base64")}`,
    ];
    const ways = [
      ...this.runners.map((runner) => `runner=${runner}`),
      ...[this.deployKey, ...this.otherKeys].map((print) => `key=deploy open ${print}`),
    ];
    return [
      ...(installed === undefined
        ? []
        : [
            "installed=yes",
            `sum.program=${sha256Hex(installed.program)}`,
            `sum.service=${sha256Hex(installed.service)}`,
            `sum.timer=${sha256Hex(installed.timer)}`,
            ...file("allowedSigners", installed.allowedSigners),
            ...file("knownHosts", installed.knownHosts),
            ...file("settings", installed.settings),
            `sum.buildValues=${sha256Hex(installed.buildValues)}`,
            `deployment=${installed.deployment}`,
            `number=${this.number ?? "broken"}`,
            `read-key=${this.readKey}`,
            "timer=on",
          ]),
      "git=2.43",
      "ssh=9.6",
      `clock=${Math.round(this.now().getTime() / 1000) + this.clockAhead}`,
      "synchronized=yes",
      ...ways.map((way) => `way.${way}`),
      `ways=${sha256Hex(ways.join("\n"))}`,
      "",
    ].join("\n");
  }

  readonly host: NonNullable<SignedReleasesServices["host"]> = {
    inspect: async () => {
      throw new Error("The signed releases need no inspection.");
    },
    apply: async (_remote, plan, options) => {
      expect(options.approvedHash).toBe(hostPlanHash(plan));
      await this.onApply();
      const stop = this.stop;
      this.stop = undefined;
      if (stop === "first") throw new HostApplyError("COMMAND_FAILED", "The line was cut.", []);
      this.applied.push(plan);
      const [step] = plan.steps;
      if (step?.params.remove === true) {
        this.installed = undefined;
        this.number = undefined;
        this.readKey = undefined;
      } else {
        this.installed = step?.params as unknown as Params;
        if (this.installed.fresh) this.number = 0;
        this.readKey ??= readKey(`${++this.keysMade}`);
      }
      if (stop === "last") throw new HostApplyError("COMMAND_FAILED", "The line was cut.", []);
      return { applied: ["signed-releases"], skipped: [] };
    },
  };
}

/** The Git host's half: the repository's address and its deploy keys. */
class FakeHost {
  keys: GitPlatformDeployKey[] = [];
  readonly calls: string[] = [];
  off = false;
  #ids = 0;
  readonly client = {
    getRepo: async () => {
      this.#call("getRepo");
      return { defaultBranch: "main", private: true, sshUrl: "git@github.com:acme/shop.git" };
    },
    deployKeys: async () => {
      this.#call("deployKeys");
      return this.keys;
    },
    addReadKey: async (_remote: unknown, key: { title: string; publicKey: string }) => {
      this.#call("addReadKey");
      const made = { id: ++this.#ids, title: key.title, key: key.publicKey, readOnly: true };
      this.keys.push(made);
      return made;
    },
    removeDeployKey: async (_remote: unknown, id: number) => {
      this.#call("removeDeployKey");
      this.keys = this.keys.filter((key) => key.id !== id);
    },
  } as unknown as GitPlatformClient;

  #call(name: string) {
    this.calls.push(name);
    if (this.off) throw new OpsCrewError("PROVIDER_ERROR", "The Git host doesn't answer.");
  }
}

const made: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const remove of made.splice(0)) await remove();
});

/** An app that its user releases, with a signing key `laptop` that Git signs with here. */
async function world(
  o: {
    /** Whether the plan has the setting. */
    signed?: boolean;
    answers?: ConstructorParameters<typeof ScriptedApprovalHandler>[0];
  } = {},
) {
  const shown = { host: hostKey("one") };
  const runner: CommandRunner = {
    run: async (command, args, options) =>
      command === "ssh-keyscan"
        ? ok(`github.com ${shown.host}\n`)
        : // This computer's own known_hosts isn't the test's to read.
          args[0] === "-F"
          ? ok("", 1)
          : real.run(command, args, options),
  };
  const base = releasedPlan();
  const project = await releaseProject(base, { runner });
  made.push(project.remove);
  const { folder } = project;
  const makeKey = async (name: string) => {
    await real.run(
      "ssh-keygen",
      ["-q", "-t", "ed25519", "-N", "", "-C", "", "-f", join(folder.outside, name)],
      { env: folder.env },
    );
    const line = await readFile(join(folder.outside, `${name}.pub`), "utf8");
    return { name, publicKey: line.trim().split(" ").slice(0, 2).join(" ") };
  };
  const laptop = await makeKey("laptop");
  const other = await makeKey("other");
  await folder.git(["config", "gpg.format", "ssh"]);
  await folder.git(["config", "user.signingkey", join(folder.outside, "laptop.pub")]);
  const plan: DeployPlan =
    o.signed === false
      ? base
      : DeployPlanSchema.parse({
          ...base,
          environment: { ...base.environment, signedReleases: { keys: [laptop] } },
        });
  const approvalHandler = new ScriptedApprovalHandler(o.answers);
  const { approvals } = await createTestPhaseDeps({
    root: folder.root,
    env: folder.env,
    approvalHandler,
  });
  const deps = { ...project.deps, approvals, terminal: real };
  await ensureDeployKey(deps.paths, deps.redactor);
  const server = new FakeServer(() => deps.clock.now());
  server.deployKey = keyFingerprint(await readFile(deps.paths.files.deployKeyPub, "utf8"));
  const host = new FakeHost();
  const services: SignedReleasesServices = {
    remote: () => server.remote,
    host: server.host,
    gitPlatform: host.client,
    sleep: async () => {},
  };
  const recorded: DeployPlan[] = [];
  const input = {
    services,
    phase: "provision" as const,
    command: "opscrew provision",
    host: "ask" as const,
    record: async (to: DeployPlan) => {
      recorded.push(to);
      await writeArtifact("plan", deps.paths.files.plan, to);
    },
  };
  const shownText = () => approvalHandler.requests.map((request) => JSON.stringify(request));
  return {
    ...project,
    deps,
    plan,
    laptop,
    other,
    server,
    host,
    services,
    input,
    recorded,
    shown,
    shownText,
    makeKey,
    messages: () => JSON.stringify(deps.reporter),
  };
}

describe("setting up signed releases (123)", () => {
  it("asks once, installs, gives the server's own key read access and waits for its first look", async () => {
    const w = await world();
    const outcome = await ensureSignedReleases(w.deps, w.plan, w.input);
    expect(w.shownText()).toHaveLength(1);
    const [step] = w.server.applied[0]?.steps ?? [];
    expect(step?.reason).toContain(`laptop ${keyFingerprint(w.laptop.publicKey)}`);
    expect(step?.reason).toContain("ssh://git@github.com/acme/shop.git");
    expect(w.server.number).toBe(0);
    const id = outcome.plan.deployment.signedReleases?.id;
    expect(id).toMatch(/^[a-z2-7]{26}$/);
    expect(w.server.installed?.settings).toContain(`deployment=${id}`);
    // The plan has the id before the server has anything.
    expect(w.recorded[0]?.deployment.signedReleases).toEqual({ id });
    expect(w.host.keys).toEqual([
      { id: 1, title: readKeyTitle(w.plan), key: readKey("1"), readOnly: true },
    ]);
    expect(w.messages()).toContain("The server read the repository: Nothing new to release.");
    // And no private key is anywhere in the approval or the host plan.
    expect(w.shownText().join() + JSON.stringify(w.server.applied)).not.toContain("PRIVATE KEY");
  }, 60_000);

  it("changes nothing when it is run again", async () => {
    const w = await world();
    const { plan } = await ensureSignedReleases(w.deps, w.plan, w.input);
    const calls = w.server.looks;
    const again = await ensureSignedReleases(w.deps, plan, w.input);
    expect(again.approval).toBeUndefined();
    expect(again.plan).toEqual(plan);
    expect(w.server.applied).toHaveLength(1);
    expect(w.host.keys).toHaveLength(1);
    expect(w.server.looks).toBe(calls);
  }, 60_000);

  it("plans the same with --plan-only as the run that applies it, and changes nothing", async () => {
    const w = await world();
    const planned = await ensureSignedReleases(w.deps, w.plan, {
      ...w.input,
      planOnly: true,
    }).catch((error: { code: string }) => error);
    expect(w.server.applied).toEqual([]);
    expect(w.host.keys).toEqual([]);
    expect(w.recorded).toEqual([]);
    const applied = await ensureSignedReleases(w.deps, w.plan, w.input);
    if ("hash" in planned) expect(applied.hash).toBe(planned.hash);
    else expect(planned).toMatchObject({ code: expect.stringMatching(/APPROVAL|PLAN_ONLY/) });
  }, 60_000);

  it("is refused while the server has a runner, another key or a wrong clock, and asks nothing", async () => {
    for (const [name, change, says] of [
      ["runner", (s: FakeServer) => s.runners.push("the service act_runner"), /runner/],
      ["key", (s: FakeServer) => s.otherKeys.push(`SHA256:${"x".repeat(43)}`), /didn't put there/],
      ["clock", (s: FakeServer) => (s.clockAhead = -7200), /clock is 2 hours behind/],
    ] as const) {
      const w = await world();
      change(w.server);
      await expect(ensureSignedReleases(w.deps, w.plan, w.input), name).rejects.toThrow(says);
      expect(w.shownText(), name).toEqual([]);
      expect(w.server.applied, name).toEqual([]);
      expect(w.host.keys, name).toEqual([]);
    }
  }, 120_000);

  it("is refused without a test signature by a key of the plan", async () => {
    const w = await world();
    await w.folder.git(["config", "user.signingkey", join(w.folder.outside, "other.pub")]);
    await expect(ensureSignedReleases(w.deps, w.plan, w.input)).rejects.toMatchObject({
      message: expect.stringContaining(keyFingerprint(w.other.publicKey)),
      hint: expect.stringContaining("opscrew release keys --add"),
    });
    await w.folder.git(["config", "--unset", "gpg.format"]);
    await expect(ensureSignedReleases(w.deps, w.plan, w.input)).rejects.toThrow(/SSH key/);
    expect(w.shownText()).toEqual([]);
    expect(w.server.applied).toEqual([]);
  }, 60_000);

  it("leaves the server alone when the approval is refused", async () => {
    const w = await world({ answers: [false] });
    await expect(ensureSignedReleases(w.deps, w.plan, w.input)).rejects.toMatchObject({
      code: "APPROVAL_REFUSED",
    });
    expect([w.server.applied, w.host.keys, w.recorded]).toEqual([[], [], []]);
  }, 60_000);

  it("goes on after it stopped at any step, with the same deployment", async () => {
    for (const stop of ["first", "last"] as const) {
      const w = await world();
      w.server.stop = stop;
      await expect(ensureSignedReleases(w.deps, w.plan, w.input), stop).rejects.toThrow();
      const id = w.recorded[0]?.deployment.signedReleases?.id;
      const outcome = await ensureSignedReleases(w.deps, w.recorded[0] ?? w.plan, w.input);
      expect(outcome.plan.deployment.signedReleases, stop).toEqual({ id });
      expect(w.host.keys, stop).toHaveLength(1);
    }
    // The Git host stops answering between the server's half and its own.
    const w = await world();
    w.server.onApply = async () => {
      w.host.off = true;
    };
    await expect(ensureSignedReleases(w.deps, w.plan, w.input)).rejects.toThrow();
    w.host.off = false;
    const again = await ensureSignedReleases(w.deps, w.plan, w.input);
    expect(again.approval).toBeUndefined();
    expect(w.host.keys).toHaveLength(1);
  }, 120_000);

  it("gives a server that was built anew another id, and takes the old one's key off the host", async () => {
    const w = await world();
    const { plan } = await ensureSignedReleases(w.deps, w.plan, w.input);
    Object.assign(w.server, { installed: undefined, number: undefined, readKey: undefined });
    const next = await ensureSignedReleases(w.deps, plan, w.input);
    expect(next.plan.deployment.signedReleases?.id).not.toBe(plan.deployment.signedReleases?.id);
    expect(w.server.number).toBe(0);
    expect(w.host.keys.map(({ key }) => key)).toEqual([readKey("2")]);
  }, 60_000);

  it("says what the server says when it can't read the repository", async () => {
    const w = await world();
    w.server.looked = "The Git host refused the key.";
    await ensureSignedReleases(w.deps, w.plan, w.input);
    expect(w.messages()).toContain("The server looked at the repository: The Git host refused");
  }, 60_000);
});

describe("who may sign (123)", () => {
  const installed = async (...args: Parameters<typeof world>) => {
    const w = await world(...args);
    const { plan } = await ensureSignedReleases(w.deps, w.plan, w.input);
    await w.input.record(plan);
    w.host.calls.length = 0;
    return { ...w, plan };
  };
  const names = (plan: DeployPlan) =>
    plan.environment?.signedReleases?.keys.map(({ name }) => name) ?? [];

  it("changes with the Git host switched off, in the plan and on the server", async () => {
    const w = await installed();
    w.host.off = true;
    w.shown.host = hostKey("a thief's");
    const before = w.server.installed;
    const result = await changeSigningKeys(w.deps, {
      remove: "laptop",
      add: { name: "token", file: join(w.folder.outside, "other.pub") },
      services: w.services,
    });
    expect(result.changed).toBe(true);
    expect(w.host.calls).toEqual([]);
    expect(w.server.installed?.allowedSigners).toContain(w.other.publicKey);
    expect(w.server.installed?.allowedSigners).not.toContain(w.laptop.publicKey);
    expect(w.server.installed).toMatchObject({
      fresh: false,
      deployment: before?.deployment,
      knownHosts: before?.knownHosts,
    });
    const saved = await readArtifact("plan", w.deps.paths.files.plan);
    expect(names(saved)).toEqual(["token"]);
    expect(saved.approvals.length).toBe(w.plan.approvals.length + 1);
    // The approval says that nobody tried the new key here.
    expect(w.shownText().at(-1)).toContain("Not tried from this computer: token");
  }, 60_000);

  it("is never refused over a runner or a strange key: a stolen key has to go at once", async () => {
    const w = await installed();
    w.server.runners.push("the service act_runner");
    await changeSigningKeys(w.deps, {
      add: { name: "token", file: join(w.folder.outside, "other.pub") },
      services: w.services,
    });
    expect(w.server.applied.at(-1)?.steps[0]?.reason).toContain("Not in order: The server has a");
  }, 60_000);

  it("keeps the plan file when the approval is refused, and keeps the last key", async () => {
    const answers = [true, false];
    const w = await installed({ answers });
    const text = await readFile(w.deps.paths.files.plan, "utf8");
    const add = { name: "token", file: join(w.folder.outside, "other.pub") };
    await expect(changeSigningKeys(w.deps, { add, services: w.services })).rejects.toMatchObject({
      code: "APPROVAL_REFUSED",
    });
    await expect(
      changeSigningKeys(w.deps, { remove: "laptop", services: w.services }),
    ).rejects.toThrow(/only key/);
    await expect(
      changeSigningKeys(w.deps, { remove: "phone", services: w.services }),
    ).rejects.toThrow(/no signing key called phone/);
    await expect(
      changeSigningKeys(w.deps, { add: { ...add, name: "laptop" }, services: w.services }),
    ).rejects.toThrow(/called laptop already/);
    expect(await readFile(w.deps.paths.files.plan, "utf8")).toBe(text);
    expect(w.server.applied).toHaveLength(1);
  }, 60_000);

  it("takes no private key and no key twice", async () => {
    const w = await installed();
    for (const [name, file, says] of [
      ["token", "other", /private key/],
      ["token", "laptop.pub", /in this list already/],
      ["Token!", "other.pub", /name/],
      ["token", "missing.pub", /no file/],
    ] as const) {
      await expect(
        changeSigningKeys(w.deps, {
          add: { name, file: join(w.folder.outside, file) },
          services: w.services,
        }),
        file,
      ).rejects.toThrow(says);
    }
    expect(w.server.applied).toHaveLength(1);
  }, 60_000);

  it("adds the first key, the one Git signs with here, to the plan alone", async () => {
    const w = await world({ signed: false });
    const result = await changeSigningKeys(w.deps, {
      add: { name: "laptop" },
      services: w.services,
    });
    expect(result.nextSteps.join()).toContain("opscrew provision");
    const saved = await readArtifact("plan", w.deps.paths.files.plan);
    expect(saved.environment?.signedReleases?.keys).toEqual([w.laptop]);
    expect(w.shownText()).toEqual([]);
    expect(w.server.applied).toEqual([]);
  }, 60_000);

  it("--off ends them, on the server, at the Git host and in the plan", async () => {
    const w = await installed();
    const result = await changeSigningKeys(w.deps, { off: true, services: w.services });
    expect(result.changed).toBe(true);
    expect(w.server.installed).toBeUndefined();
    expect(w.host.keys).toEqual([]);
    const saved = await readArtifact("plan", w.deps.paths.files.plan);
    expect(saved.environment).toEqual(releasedPlan().environment);
    expect(saved.deployment.signedReleases).toBeUndefined();
  }, 60_000);
});

describe("ending signed releases (123)", () => {
  /** Installed, and then taken out of the plan by hand. */
  const dropped = async () => {
    const w = await world();
    const { plan } = await ensureSignedReleases(w.deps, w.plan, w.input);
    const { signedReleases: _dropped, ...environment } = plan.environment ?? {};
    return { ...w, plan: DeployPlanSchema.parse({ ...plan, environment }) };
  };

  it("tries the Git host again while it is off, and the server's half is gone at once", async () => {
    const w = await dropped();
    w.host.off = true;
    const first = await endSignedReleases(w.deps, w.plan, w.input);
    expect(w.server.installed).toBeUndefined();
    expect(first.plan.deployment.signedReleases).toBeDefined();
    expect(w.messages()).toContain("may still be at the Git host");
    w.host.off = false;
    const second = await endSignedReleases(w.deps, first.plan, w.input);
    expect(second.approval).toBeUndefined();
    expect(second.plan.deployment.signedReleases).toBeUndefined();
    expect(w.host.keys).toEqual([]);
    // Nothing is left to do, or to look at.
    w.server.off = true;
    expect(await endSignedReleases(w.deps, second.plan, w.input)).toEqual({ plan: second.plan });
  }, 60_000);

  it("leaves the user's own keys at the Git host", async () => {
    const w = await dropped();
    const mine = { id: 77, title: "my backup", key: readKey("mine"), readOnly: true };
    w.host.keys.push(mine);
    await endSignedReleases(w.deps, w.plan, w.input);
    expect(w.host.keys).toEqual([mine]);
  }, 60_000);

  it("doesn't keep provision from a new server when the old one is gone", async () => {
    const w = await dropped();
    w.server.off = true;
    const outcome = await endSignedReleasesFirst(w.deps, w.plan, w.input);
    expect(outcome.plan).toBe(w.plan);
    expect(w.messages()).toContain("couldn't take the signed releases off");
    expect(signedReleasesFollow(w.plan)?.plan).toContain("ends the signed releases");
  }, 60_000);

  it("goes first when the app is removed", async () => {
    const w = await dropped();
    const teardown: HostPlan = {
      schemaVersion: "1",
      purpose: "teardown",
      app: w.plan.app.name,
      findings: [],
      steps: [
        {
          id: "app-dirs",
          title: "Delete it",
          state: "change",
          scope: "app",
          reason: "",
          params: {},
        },
      ],
    } as unknown as HostPlan;
    const { steps } = await withSignedReleasesRemoved(w.plan, teardown, w.server.remote);
    expect(steps.map(({ id }) => id)).toEqual(["signed-releases", "app-dirs"]);
    expect(steps[0]?.params).toEqual({ app: w.plan.app.name, remove: true });
    const without = releasedPlan();
    expect(await withSignedReleasesRemoved(without, teardown, w.server.remote)).toBe(teardown);
  }, 60_000);
});
