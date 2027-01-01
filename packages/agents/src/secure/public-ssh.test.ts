import { EventEmitter } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import {
  type ApplyOptions,
  type ApplyResult,
  type AppRecord,
  type HostFacts,
  HostFactsSchema,
  type HostPlan,
  hostPlanHash,
  type WireGuardPeer,
} from "@opscrew/connector-ssh-host";
import type { CommandResult, RemoteExec } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { type DeployPlan, type Network, readArtifact, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { allocateNetwork } from "../network";
import { splitPlan, withNetwork } from "../network/__fixtures__/plans";
import type { ProvisionOptions, ProvisionResult } from "../provision/types";
import type { StoppableProcess } from "../shared/run-end";
import { reopenedPlan, serverRemote } from "../shared/server-address";
import { type ServerAddresses, updateServerAddresses } from "../shared/server-record";
import { writeKnownHost } from "../shared/wait";
import {
  createTestPhaseDeps,
  DEPLOYED_AT,
  firstAppLook,
  freshFacts,
  ownPlan,
  ScriptedApprovalHandler,
  ScriptedRunner,
  secondAppRecord,
  testKeyMaker,
  testKeyPair,
} from "../testing";
import { probeExpectedPorts } from "./probes";
import { closePublicSsh, openPublicSsh } from "./public-ssh";

const NOW = new Date("2026-10-31T12:00:00.000Z");
const APP_IPV4 = "203.0.113.10";
const DATA_IPV4 = "203.0.113.30";
const ALLOWED = ["198.51.100.0/24", "2001:db8::/32"];
/** A pinned host key (a public key, not a secret). */
const HOST_KEY = {
  type: "ssh-ed25519",
  key: "AAAAC3NzaC1lZDI1NTE5AAAAIHostKeyOfTheServersForTests",
};

/** A server OpsCrew created, as inspection reads it through Docker: ufw on, SSH public and on the network. */
function cloudFacts(open: boolean): HostFacts {
  const facts = freshFacts({ user: "deploy", privilege: "docker" });
  return HostFactsSchema.parse({
    ...facts,
    firewall: {
      ...facts.firewall,
      ufw: "active",
      ufwRules: [
        ...(open ? [{ rule: "allow 22/tcp", comment: null }] : []),
        { rule: "allow in on wg-opscrew0 to any port 22 proto tcp", comment: "opscrew-network" },
      ],
    },
    network: { dropIn: null, interfaces: [], filterUnit: null, filters: [] },
  });
}

/** The split plan (`db` on server `data`) on its network with the device laptop, deployed. */
function networked(o: { runner?: "github" | "server"; network?: Partial<Network> } = {}) {
  const split = splitPlan();
  const base = {
    ...split,
    environment: { runner: o.runner ?? "server" },
    security: { ...split.security, sshAllowedCidrs: ALLOWED },
    deployment: { ...split.deployment, lastApplyAt: DEPLOYED_AT },
  } as Omit<DeployPlan, "network">;
  const { network } = allocateNetwork(base, {}, testKeyMaker("server"));
  const prefix = network.range.split(".").slice(0, 3).join(".");
  const laptop = {
    name: "laptop",
    address: `${prefix}.100`,
    publicKey: testKeyPair("laptop").publicKey,
    addedAt: "2026-10-30T10:00:00.000Z",
  };
  return {
    plan: withNetwork(base, { ...network, devices: [laptop], ...o.network }),
    prefix,
  };
}

interface Apply {
  host: string;
  plan: HostPlan;
}

/**
 * A deployed project with `plan`, the servers' addresses and host keys on this computer, and fakes:
 * each server's shell (at the address `serverRemote` gives for the plan on disk now), WireGuard's
 * handshakes (`ages`, seconds by server), the host adapter and provision.
 */
async function world(o: {
  plan: DeployPlan;
  record?: Partial<ServerAddresses>;
  ages?: Record<string, number | undefined>;
  open?: boolean;
  answer?: () => boolean;
  /** This computer's commands (ssh's own logins), default all succeed. */
  runner?: ScriptedRunner;
  /** How provision stops, when it does. */
  provisionError?: OpsCrewError;
}) {
  const handler = new ScriptedApprovalHandler(o.answer ?? (() => true));
  const deps = await createTestPhaseDeps({
    approvalHandler: handler,
    clock: { now: () => NOW },
    ...(o.runner !== undefined ? { runner: o.runner } : {}),
  });
  await writeArtifact("plan", deps.paths.files.plan, o.plan);
  await updateServerAddresses(deps.paths, (current) => ({
    ...current,
    deployment: { ipv4: APP_IPV4 },
    servers: { data: { ipv4: DATA_IPV4 } },
    thisDevice: "laptop",
    ...o.record,
  }));
  for (const name of [APP_IPV4, DATA_IPV4]) {
    await writeKnownHost(deps.paths.files.knownHosts, name, [HOST_KEY]);
  }
  const plan = () => readArtifact("plan", deps.paths.files.plan);
  /** Where each server was reached, in order, and what ran there. */
  const events: string[] = [];
  const applies: Apply[] = [];
  const shellAt = (host: string): RemoteExec => ({
    host,
    async run(command): Promise<CommandResult> {
      if (command.startsWith("ping ")) {
        return { exitCode: 0, stdout: "3 received, rtt = 1/2/3/4 ms", stderr: "" };
      }
      return { exitCode: 0, stdout: "docker\n", stderr: "" };
    },
  });
  const ages = o.ages ?? { app: 5, data: 20 };
  /** Each server by its public and its private address. */
  const servers: Record<string, string> = {
    [APP_IPV4]: "app",
    [DATA_IPV4]: "data",
    ...Object.fromEntries((o.plan.network?.members ?? []).map((m) => [m.address, m.name])),
  };
  const provisioned: { options: ProvisionOptions; plan: DeployPlan }[] = [];
  // The look for apps from other repositories on the server finds none.
  const look = await firstAppLook(deps.paths);
  const services = {
    otherApps: look,
    remote: async (server: string) =>
      shellAt((await serverRemote(deps, await plan(), server)).host),
    readWireGuard: async (remote: RemoteExec): Promise<WireGuardPeer[]> => {
      const age = ages[servers[remote.host] ?? ""];
      return age === undefined
        ? []
        : [
            {
              publicKey: testKeyPair("laptop").publicKey,
              latestHandshake: new Date(NOW.getTime() - age * 1000),
              allowedIps: [],
            },
          ];
    },
    host: {
      async inspect(remote: RemoteExec) {
        events.push(`inspect ${remote.host}`);
        return cloudFacts(o.open ?? true);
      },
      async apply(remote: RemoteExec, p: HostPlan, options: ApplyOptions): Promise<ApplyResult> {
        if (options.approvedHash !== hostPlanHash(p)) throw new Error("host plan hash mismatch");
        events.push(`apply ${remote.host}`);
        applies.push({ host: remote.host, plan: p });
        return {
          applied: p.steps.filter((s) => s.state === "change").map((s) => s.id),
          skipped: [],
        };
      },
    },
    provision: async (_deps: unknown, options: ProvisionOptions): Promise<ProvisionResult> => {
      events.push("provision");
      provisioned.push({ options, plan: await plan() });
      if (o.provisionError !== undefined) throw o.provisionError;
      if (options.planOnly === true) {
        return { planHash: "a".repeat(64), applied: false, outputs: {} } as ProvisionResult;
      }
      return { planHash: "a".repeat(64), applied: true, outputs: {} } as ProvisionResult;
    },
  };
  return { deps, handler, services, plan, events, applies, provisioned };
}

async function failure(promise: Promise<unknown>): Promise<OpsCrewError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(OpsCrewError);
  return error as OpsCrewError;
}

/** `plan` with a native game whose files need a Steam login (#636). */
function withSteamGame(plan: DeployPlan): DeployPlan {
  return {
    ...plan,
    deploy: { ...plan.deploy, strategy: "recreate" },
    gameServer: { runtime: "linuxgsm", linuxgsm: { serverScript: "arma3server" } },
  } as DeployPlan;
}

/** `plan` built with Buildpacks and a Go the pinned builder no longer has. */
function withDroppedGo(plan: DeployPlan): DeployPlan {
  const build = {
    builder: "buildpacks",
    chosen: "auto",
    reason: "test",
    runtime: { language: "go", version: "1.25" },
    probe: "bash",
  };
  return { ...plan, app: { ...plan.app, build } } as DeployPlan;
}

/** The stop names the version, the command to run again, and what was left alone. */
function expectDroppedGo(error: OpsCrewError, command: string) {
  expect(error.code).toBe("PHASE_PRECONDITION");
  expect(error.message).toContain("Go 1.25");
  expect(error.message).toContain("Nothing was changed.");
  expect(error.hint).toContain(`Then run \`${command}\` again.`);
}

/** Nothing reached a server, asked for an approval or changed the plan. */
async function expectUntouched(w: Awaited<ReturnType<typeof world>>, before: DeployPlan) {
  expect(w.events).toEqual([]);
  expect(w.handler.requests).toEqual([]);
  expect(await w.plan()).toEqual(before);
}

/** The `public-ssh` step's parameters in a host plan. */
function paramsOf(plan: HostPlan) {
  return plan.steps.find((s) => s.id === "public-ssh")?.params;
}

describe("a login to your own server that is root only through Docker (#790)", () => {
  /** The app on a server OpsCrew created, `db` on the user's own server `data`. */
  async function dockerLogin(publicSsh: boolean) {
    const { plan: cloud } = networked({
      network: publicSsh ? {} : { publicSsh: false, publicSshAllowedCidrs: ALLOWED },
    });
    const { servers } = splitPlan({ data: "own" });
    const plan = { ...cloud, servers } as DeployPlan;
    const login = { host: DATA_IPV4, port: 22, user: "ops", agent: true };
    const w = await world({ plan, record: { ownServers: { data: login } } });
    const inspect = w.services.host.inspect;
    w.services.host.inspect = async (remote) => ({
      ...(await inspect(remote)),
      privilege: "docker",
    });
    return { ...w, before: plan };
  }

  it.each([
    ["closing", true, closePublicSsh],
    ["opening", false, openPublicSsh],
  ] as const)("stops %s before any server changes", async (_what, open, run) => {
    const w = await dockerLogin(open);
    const error = await failure(run(w.deps, { services: w.services }));
    expect(error.message).toMatch(/becomes root only through Docker .* Nothing was changed\.$/);
    expect(w.applies).toEqual([]);
    expect(w.events).not.toContain("provision");
    expect(w.handler.requests).toEqual([]);
    expect(await w.plan()).toEqual(w.before);
  });
});

describe("opscrew secure --close-public-ssh", () => {
  it("runs the infrastructure plan, then each server's host plan over the private network, approved by its hash", async () => {
    const { plan, prefix } = networked();
    const w = await world({ plan });

    const result = await closePublicSsh(w.deps, {
      approveHashes: ["b".repeat(64)],
      services: w.services,
    });

    // Provision (the cloud firewalls, the workflow, the check, the pull request) first, with the
    // plan already closed; then the host plans, app first, each reached at its private address.
    expect(w.events).toEqual([
      "provision",
      `inspect ${prefix}.1`,
      `apply ${prefix}.1`,
      `inspect ${prefix}.2`,
      `apply ${prefix}.2`,
    ]);
    expect(w.provisioned[0]?.options).toEqual({ approveHashes: ["b".repeat(64)] });
    expect(w.provisioned[0]?.plan.network?.publicSsh).toBe(false);
    expect(w.provisioned[0]?.plan.security.sshAllowedCidrs).toEqual([]);
    expect(w.handler.requests.map((r) => [r.kind, r.title])).toEqual([
      ["host-apply", "Close public SSH on server app"],
      ["host-apply", "Close public SSH on server data"],
    ]);
    for (const apply of w.applies) {
      expect(paramsOf(apply.plan)).toEqual({
        open: false,
        interface: "wg-opscrew0",
        allowedCidrs: "",
        sshPort: 22,
        cloudServer: true,
      });
    }
    expect(result).toMatchObject({
      open: false,
      hostPlanHashes: w.applies.map((a) => hostPlanHash(a.plan)),
      hostApplied: true,
    });

    // The plan: closed, the allow-list kept for opening, the host plans' approvals recorded.
    const after = await w.plan();
    expect(after.network?.publicSsh).toBe(false);
    expect(after.network?.publicSshAllowedCidrs).toEqual(ALLOWED);
    expect(after.security.sshAllowedCidrs).toEqual([]);
    expect(after.approvals.map((a) => a.planHash)).toEqual(result.hostPlanHashes);

    // The host keys are pinned under the private addresses, and connections go there now.
    const knownHosts = await readFile(w.deps.paths.files.knownHosts, "utf8");
    expect(knownHosts).toContain(`${prefix}.1 ${HOST_KEY.type} ${HOST_KEY.key}`);
    expect(knownHosts).toContain(`${prefix}.2 ${HOST_KEY.type} ${HOST_KEY.key}`);
    expect((await serverRemote(w.deps, after, "data")).host).toBe(`${prefix}.2`);
  });

  it("--plan-only shows every plan, applies none and leaves opscrew/plan.yaml as it was (#750)", async () => {
    const { plan } = networked();
    const w = await world({ plan });
    const file = w.deps.paths.files.plan;
    // The user's own comment stays too: the file is put back byte for byte.
    const before = `# ours\n${await readFile(file, "utf8")}`;
    await writeFile(file, before);

    const result = await closePublicSsh(w.deps, { planOnly: true, services: w.services });

    expect(w.provisioned[0]?.options).toEqual({ planOnly: true });
    expect(w.provisioned[0]?.plan.network?.publicSsh).toBe(false);
    expect(w.applies).toEqual([]);
    expect(w.handler.requests).toEqual([]);
    expect(result).toMatchObject({ open: true, hostApplied: false });
    expect(result.pendingHostPlans?.map(({ server }) => server)).toEqual(["app", "data"]);
    expect(await readFile(file, "utf8")).toBe(before);
    expect(w.deps.reporter.text()).not.toContain("Public SSH is closed:");

    // The hashes it showed are the ones the real run applies.
    await closePublicSsh(w.deps, { services: w.services });
    expect(w.applies.map((a) => hostPlanHash(a.plan))).toEqual(
      result.pendingHostPlans?.map(({ hash }) => hash),
    );
  });

  it("--plan-only puts opscrew/plan.yaml back when it stops with an error (#750)", async () => {
    const { plan } = networked();
    const provisionError = new OpsCrewError("COMMAND_FAILED", "The provider did not answer.");
    const w = await world({ plan, provisionError });
    const before = await readFile(w.deps.paths.files.plan, "utf8");
    await failure(closePublicSsh(w.deps, { planOnly: true, services: w.services }));
    expect(w.events).toEqual(["provision"]);
    expect(await readFile(w.deps.paths.files.plan, "utf8")).toBe(before);
  });

  it("--plan-only that stops says nothing of finishing what it never started (#750)", async () => {
    const { plan } = networked();
    const hint = "Try again.";
    const provisionError = new OpsCrewError("COMMAND_FAILED", "The provider did not answer.", {
      hint,
    });
    const w = await world({ plan, provisionError });
    const planOnly = await failure(
      closePublicSsh(w.deps, { planOnly: true, services: w.services }),
    );
    expect(planOnly.hint).toBe(hint);
    const real = await failure(closePublicSsh(w.deps, { services: w.services }));
    expect(real.hint).toContain("again to finish closing.");
  });

  it.each(["SIGINT", "SIGTERM"] as const)(
    "--plan-only puts opscrew/plan.yaml back when %s ends it (#750)",
    async (signal) => {
      const { plan } = networked();
      const w = await world({ plan });
      const file = w.deps.paths.files.plan;
      const before = await readFile(file, "utf8");
      const ended: unknown[] = [];
      const proc = Object.assign(new EventEmitter(), {
        platform: "linux",
        pid: 7,
        kill: (pid: number, sent: string) => ended.push([pid, sent]) > 0,
        exit: (code: number) => ended.push(code),
      });
      let left = "";
      const provision: typeof w.services.provision = async (deps, options) => {
        expect(await readFile(file, "utf8")).not.toBe(before);
        proc.emit(signal, signal);
        // What the process leaves behind if it ends here.
        left = await readFile(file, "utf8");
        return w.services.provision(deps, options);
      };
      await closePublicSsh(w.deps, {
        planOnly: true,
        services: { ...w.services, provision, process: proc as unknown as StoppableProcess },
      });
      expect(left).toBe(before);
      expect(ended).toEqual([[7, signal]]);
      expect(proc.listenerCount("SIGINT") + proc.listenerCount("SIGTERM")).toBe(0);
    },
  );

  it("--plan-only leaves an edit made to opscrew/plan.yaml during the run, and says so (#750)", async () => {
    const { plan } = networked();
    const w = await world({ plan });
    const file = w.deps.paths.files.plan;
    let edited = "";
    const provision: typeof w.services.provision = async (deps, options) => {
      const result = await w.services.provision(deps, options);
      edited = `# mine\n${await readFile(file, "utf8")}`;
      await writeFile(file, edited);
      return result;
    };
    const result = await closePublicSsh(w.deps, {
      planOnly: true,
      services: { ...w.services, provision },
    });
    expect(await readFile(file, "utf8")).toBe(edited);
    expect(result.planLeft).toBe(true);
    const text = w.deps.reporter.text();
    expect(text).toContain("opscrew/plan.yaml was changed while this run was going");
    expect(text).toContain("`network.publicSsh`");
  });

  it("--open-public-ssh --plan-only does the same the other way (#750)", async () => {
    const { plan } = networked();
    const w = await world({ plan });
    await closePublicSsh(w.deps, { services: w.services });
    const applied = w.applies.length;
    w.handler.requests.length = 0;
    const before = await readFile(w.deps.paths.files.plan, "utf8");

    const result = await openPublicSsh(w.deps, { planOnly: true, services: w.services });

    expect(w.provisioned.at(-1)?.options.planOnly).toBe(true);
    expect(w.provisioned.at(-1)?.plan.network?.publicSsh).toBe(true);
    expect(w.applies).toHaveLength(applied);
    expect(w.handler.requests).toEqual([]);
    expect(result.open).toBe(false);
    expect(result.pendingHostPlans?.map(({ server }) => server)).toEqual(["app", "data"]);
    expect(await readFile(w.deps.paths.files.plan, "utf8")).toBe(before);
    expect(w.deps.reporter.text()).not.toContain("Public SSH is open again");
  });

  it("continues where it stopped: the allow-list it kept stays when it runs again", async () => {
    const { plan } = networked();
    let refuse = true;
    const w = await world({ plan, answer: () => !refuse });
    await expect(closePublicSsh(w.deps, { services: w.services })).rejects.toThrow();
    expect((await w.plan()).network?.publicSshAllowedCidrs).toEqual(ALLOWED);

    refuse = false;
    await closePublicSsh(w.deps, { services: w.services });
    const after = await w.plan();
    expect(after.network?.publicSshAllowedCidrs).toEqual(ALLOWED);
    expect(after.security.sshAllowedCidrs).toEqual([]);
  });

  it("refuses deploys outside the private network, before any change, with the fix", async () => {
    const { plan } = networked({ runner: "github" });
    const w = await world({ plan });
    const before = await readFile(w.deps.paths.files.plan, "utf8");

    const error = await failure(closePublicSsh(w.deps, { services: w.services }));

    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain("the deploys run on GitHub's machines");
    expect(error.message).toContain("Nothing was changed.");
    expect(error.hint).toContain("`opscrew env set prod --runner server`");
    expect(await readFile(w.deps.paths.files.plan, "utf8")).toBe(before);
    expect(w.events).toEqual([]);
  });

  it("refuses when this computer is not a device on the network, with the fix", async () => {
    const { plan } = networked();
    const w = await world({ plan, record: { thisDevice: undefined } });

    const error = await failure(closePublicSsh(w.deps, { services: w.services }));

    expect(error.message).toContain("this computer is not a device on the app's private network");
    expect(error.hint).toContain("`opscrew vpn add <name> --this-computer`");
    expect(w.events).toEqual([]);
  });

  it("refuses when this computer's tunnel had no recent handshake with every server, naming them", async () => {
    const { plan } = networked();
    const w = await world({ plan, ages: { app: 5, data: 200 } });

    const error = await failure(closePublicSsh(w.deps, { services: w.services }));

    expect(error.message).toContain("had no handshake in the last 3 minutes");
    expect(error.message).toContain("server data: last handshake");
    expect(error.message).not.toContain("server app:");
    expect(error.hint).toContain("`opscrew vpn list`");
    expect((await w.plan()).network?.publicSsh).toBe(true);
    expect(w.events).toEqual([]);
  });

  it("refuses before any change when SSH doesn't answer over the private network", async () => {
    const { plan, prefix } = networked();
    // A login at server data's private address times out; every other command succeeds.
    const runner = new ScriptedRunner((command, args) =>
      command === "ssh" && args.some((arg) => arg.endsWith(`@${prefix}.2`))
        ? {
            exitCode: 255,
            stdout: "",
            stderr: `ssh: connect to host ${prefix}.2 port 22: Connection timed out`,
          }
        : { exitCode: 0, stdout: "", stderr: "" },
    );
    const w = await world({ plan, runner });
    const before = await readFile(w.deps.paths.files.plan, "utf8");

    const error = await failure(closePublicSsh(w.deps, { services: w.services }));

    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain(
      "could not log in to server data over the app's private network",
    );
    expect(error.message).toContain("Nothing was changed.");
    expect(error.hint).toContain("`sudo wg show`");
    expect(error.hint).toContain("run `opscrew provision` first");
    expect(await readFile(w.deps.paths.files.plan, "utf8")).toBe(before);
    expect(w.events).toEqual([]);
    // The probes were new logins at the private addresses, with a 30-second limit.
    const logins = runner.calls.filter((c) => c.command === "ssh");
    expect(logins.map((c) => c.args.find((arg) => arg.includes("@")))).toEqual([
      `deploy@${prefix}.1`,
      `deploy@${prefix}.2`,
    ]);
    expect(logins.every((c) => c.args.includes("ControlMaster=no"))).toBe(true);
    expect(logins[0]?.options?.timeoutMs).toBe(30_000);
  });

  it("says to run it again when provision stops", async () => {
    const { plan } = networked();
    const stopped = new OpsCrewError(
      "APPROVAL_REFUSED",
      "The infrastructure plan was not approved.",
    );
    const w = await world({ plan, provisionError: stopped });

    const error = await failure(closePublicSsh(w.deps, { services: w.services }));

    expect(error.message).toBe("The infrastructure plan was not approved.");
    expect(error.hint).toBe("Run `opscrew secure --close-public-ssh` again to finish closing.");
    expect(w.applies).toEqual([]);
  });

  it("refuses before any change while a native game's Steam login is missing (#636)", async () => {
    const w = await world({ plan: withSteamGame(networked().plan) });
    const before = await w.plan();
    const error = await failure(closePublicSsh(w.deps, { services: w.services }));
    expect(error.code).toBe("CREDENTIALS_MISSING");
    await expectUntouched(w, before);
  });

  it("refuses before any change when the Buildpacks builder dropped the app's version", async () => {
    const w = await world({ plan: withDroppedGo(networked().plan) });
    const before = await w.plan();
    const error = await failure(closePublicSsh(w.deps, { services: w.services }));
    expectDroppedGo(error, "opscrew secure --close-public-ssh");
    await expectUntouched(w, before);
  });

  it("names every missing condition at once, each with its fix", async () => {
    const { plan } = networked({ runner: "github" });
    const w = await world({ plan, record: { thisDevice: undefined } });

    const error = await failure(closePublicSsh(w.deps, { services: w.services }));

    expect(error.message).toContain("the deploys run on GitHub's machines");
    expect(error.message).toContain("this computer is not a device");
    expect(error.hint).toContain("--runner server");
    expect(error.hint).toContain("--this-computer");
    expect(error.hint).toContain("`opscrew secure --close-public-ssh` again");
  });
});

describe("opscrew secure --open-public-ssh", () => {
  it("opens SSH on each server over the private network to the kept allow-list, then runs provision", async () => {
    const { plan: open, prefix } = networked();
    const closed = withNetwork(
      { ...open, security: { ...open.security, sshAllowedCidrs: [] } },
      {
        ...(open.network as Network),
        publicSsh: false,
        publicSshAllowedCidrs: ALLOWED,
      },
    );
    const w = await world({ plan: closed, open: false });

    const result = await openPublicSsh(w.deps, { services: w.services });

    expect(w.events).toEqual([
      `inspect ${prefix}.1`,
      `apply ${prefix}.1`,
      `inspect ${prefix}.2`,
      `apply ${prefix}.2`,
      "provision",
    ]);
    for (const apply of w.applies) {
      expect(paramsOf(apply.plan)).toMatchObject({ open: true, allowedCidrs: ALLOWED.join(" ") });
    }
    // Until its apply opens the cloud firewalls, provision reaches the servers over the network.
    expect(w.provisioned[0]?.options).toEqual({ privateSshUntilApply: true });
    // Provision renders the cloud firewalls, the workflow and the check for an open plan.
    const rendered = w.provisioned[0]?.plan;
    expect(rendered?.network?.publicSsh).toBe(true);
    expect(rendered?.network?.publicSshAllowedCidrs).toBeUndefined();
    expect(rendered?.security.sshAllowedCidrs).toEqual(ALLOWED);
    expect((await w.plan()).approvals.map((a) => a.planHash)).toEqual(result.hostPlanHashes);
    expect((await serverRemote(w.deps, await w.plan(), "data")).host).toBe(DATA_IPV4);
    // The audited titles never name an address range; the details do.
    expect(w.handler.requests.map((r) => r.title)).toEqual([
      "Open SSH on server app again",
      "Open SSH on server data again",
    ]);
    expect(w.handler.requests[0]?.details).toContain(ALLOWED[0]);
  });

  it("refuses before any change while a native game's Steam login is missing (#636)", async () => {
    const open = withSteamGame(networked().plan);
    const closed = withNetwork(
      { ...open, security: { ...open.security, sshAllowedCidrs: [] } },
      { ...(open.network as Network), publicSsh: false, publicSshAllowedCidrs: ALLOWED },
    );
    const w = await world({ plan: closed, open: false });
    const before = await w.plan();
    const error = await failure(openPublicSsh(w.deps, { services: w.services }));
    expect(error.code).toBe("CREDENTIALS_MISSING");
    await expectUntouched(w, before);
  });

  it("refuses before any change when the Buildpacks builder dropped the app's version", async () => {
    const open = withDroppedGo(networked().plan);
    const closed = withNetwork(
      { ...open, security: { ...open.security, sshAllowedCidrs: [] } },
      { ...(open.network as Network), publicSsh: false, publicSshAllowedCidrs: ALLOWED },
    );
    // Open already: only provision is left, for the cloud firewalls.
    for (const plan of [closed, open]) {
      const w = await world({ plan, open: false });
      const before = await w.plan();
      const error = await failure(openPublicSsh(w.deps, { services: w.services }));
      expectDroppedGo(error, "opscrew secure --open-public-ssh");
      await expectUntouched(w, before);
    }
  });

  it("says to run provision when it stops before the cloud firewalls opened", async () => {
    const { plan: open } = networked();
    const closed = withNetwork(
      { ...open, security: { ...open.security, sshAllowedCidrs: [] } },
      { ...(open.network as Network), publicSsh: false, publicSshAllowedCidrs: ALLOWED },
    );
    const stopped = new OpsCrewError(
      "APPROVAL_REFUSED",
      "The infrastructure plan was not approved.",
      {
        hint: "Run it again to approve it.",
      },
    );
    const w = await world({ plan: closed, open: false, provisionError: stopped });

    const error = await failure(openPublicSsh(w.deps, { services: w.services }));

    expect(error.code).toBe("APPROVAL_REFUSED");
    expect(error.hint).toBe(
      "Run it again to approve it. Then run `opscrew provision` to open SSH in the cloud firewalls.",
    );
    expect((await w.plan()).network?.publicSsh).toBe(true);
  });

  it("only runs provision for the cloud firewalls while the plan says public SSH is open", async () => {
    const { plan } = networked();
    const w = await world({ plan });
    const result = await openPublicSsh(w.deps, { services: w.services });
    expect(result).toMatchObject({ open: true, hostPlanHashes: [], hostApplied: false });
    expect(w.events).toEqual(["provision"]);
    // This computer on the network reaches the servers there until the cloud firewalls open.
    expect(w.provisioned[0]?.options).toEqual({ privateSshUntilApply: true });
  });

  it("runs a plain provision while the plan says open and this computer is not on the network", async () => {
    const { plan } = networked();
    const runner = new ScriptedRunner(() => ({ exitCode: 0, stdout: "", stderr: "" }));
    const w = await world({ plan, record: { thisDevice: "phone" }, runner });

    await openPublicSsh(w.deps, { services: w.services });

    expect(w.provisioned[0]?.options).toEqual({});
    expect(runner.calls.filter((c) => c.command === "ssh")).toEqual([]);
  });

  describe("after this computer's tunnel is lost", () => {
    /** The plan with public SSH closed, the allow-list kept. */
    function closedPlan() {
      const { plan: open, prefix } = networked();
      const closed = withNetwork(
        { ...open, security: { ...open.security, sshAllowedCidrs: [] } },
        { ...(open.network as Network), publicSsh: false, publicSshAllowedCidrs: ALLOWED },
      );
      return { closed, prefix };
    }

    /** ssh: the private addresses time out; the public ones answer `publicSsh`'s way. */
    function lostTunnel(prefix: string, publicSsh: { exitCode: number; stderr: string }) {
      return new ScriptedRunner((command, args) => {
        const at = args.find((arg) => arg.includes("@")) ?? "";
        if (command === "ssh" && at.includes(`@${prefix}.`)) {
          return {
            exitCode: 255,
            stdout: "",
            stderr: `ssh: connect to host ${at.split("@")[1]} port 22: Connection timed out`,
          };
        }
        return command === "ssh"
          ? { stdout: "", ...publicSsh }
          : { exitCode: 0, stdout: "", stderr: "" };
      });
    }

    /** The host keys pinned under the servers' public addresses in a known_hosts text. */
    function publicPins(knownHosts: string): string[] {
      return knownHosts
        .split("\n")
        .filter((line) => line.startsWith(`${APP_IPV4} `) || line.startsWith(`${DATA_IPV4} `));
    }

    /** The services without the fake shells: connections go where `serverRemote` connects. */
    function withoutShells(services: Awaited<ReturnType<typeof world>>["services"]) {
      const { remote: _, ...rest } = services;
      return rest;
    }

    it("opens SSH over the public address the user opened by hand, with the pinned host key", async () => {
      const { closed, prefix } = closedPlan();
      const runner = lostTunnel(prefix, { exitCode: 0, stderr: "" });
      const w = await world({ plan: closed, open: false, runner });
      const knownHosts = await readFile(w.deps.paths.files.knownHosts, "utf8");

      const result = await openPublicSsh(w.deps, { services: withoutShells(w.services) });

      // The same host plans, approved by their hashes, reached at the public addresses; then the IaC.
      expect(w.events).toEqual([
        `inspect ${APP_IPV4}`,
        `apply ${APP_IPV4}`,
        `inspect ${DATA_IPV4}`,
        `apply ${DATA_IPV4}`,
        "provision",
      ]);
      for (const apply of w.applies) {
        expect(paramsOf(apply.plan)).toMatchObject({ open: true, allowedCidrs: ALLOWED.join(" ") });
      }
      expect(w.provisioned[0]?.plan.security.sshAllowedCidrs).toEqual(ALLOWED);
      // Provision reaches the servers where the user opened SSH, as a plain provision does.
      expect(w.provisioned[0]?.options).toEqual({});
      const after = await w.plan();
      expect(after.network?.publicSsh).toBe(true);
      expect(after.security.sshAllowedCidrs).toEqual(ALLOWED);
      expect(after.approvals.map((a) => a.planHash)).toEqual(result.hostPlanHashes);
      // Every public login checked the key pinned before; none was added.
      const publicLogins = runner.calls.filter(
        (c) => c.command === "ssh" && !c.args.some((arg) => arg.includes(`@${prefix}.`)),
      );
      expect(publicLogins.length).toBeGreaterThan(0);
      for (const login of publicLogins) {
        expect(login.args).toContain("StrictHostKeyChecking=yes");
        expect(login.args).toContain(`UserKnownHostsFile=${w.deps.paths.files.knownHosts}`);
      }
      expect(publicPins(await readFile(w.deps.paths.files.knownHosts, "utf8"))).toEqual(
        publicPins(knownHosts),
      );
      expect(w.deps.reporter.lines.map((l) => l.message).join("\n")).toContain(
        "over its public address",
      );
    });

    it("keeps provision on the private network while the app's server answers there", async () => {
      const { closed, prefix } = closedPlan();
      // Only server data's private address times out; its public one answers.
      const runner = new ScriptedRunner((command, args) => {
        const at = args.find((arg) => arg.includes("@")) ?? "";
        return command === "ssh" && at.endsWith(`@${prefix}.2`)
          ? {
              exitCode: 255,
              stdout: "",
              stderr: `ssh: connect to host ${prefix}.2 port 22: Connection timed out`,
            }
          : { exitCode: 0, stdout: "", stderr: "" };
      });
      const w = await world({ plan: closed, open: false, runner });

      await openPublicSsh(w.deps, { services: withoutShells(w.services) });

      expect(w.events).toEqual([
        `inspect ${prefix}.1`,
        `apply ${prefix}.1`,
        `inspect ${DATA_IPV4}`,
        `apply ${DATA_IPV4}`,
        "provision",
      ]);
      // Every connection provision makes before its apply goes to the app's server.
      expect(w.provisioned[0]?.options).toEqual({ privateSshUntilApply: true });
    });

    it("refuses with both ways back in when neither address answers", async () => {
      const { closed, prefix } = closedPlan();
      const runner = lostTunnel(prefix, {
        exitCode: 255,
        stderr: `ssh: connect to host ${APP_IPV4} port 22: Connection refused`,
      });
      const w = await world({ plan: closed, open: false, runner });
      const before = await readFile(w.deps.paths.files.plan, "utf8");

      const error = await failure(openPublicSsh(w.deps, { services: withoutShells(w.services) }));

      expect(error.code).toBe("PHASE_PRECONDITION");
      expect(error.message).toContain("server app and server data");
      expect(error.message).toContain("Nothing was changed.");
      expect(error.hint).toContain("another device on the network");
      expect(error.hint).toContain("`opscrew vpn add laptop --again`");
      expect(error.hint).toContain("provider's console");
      expect(error.hint).toContain("`sudo ufw allow 22/tcp`");
      expect(error.hint).toContain("`opscrew secure --open-public-ssh`");
      expect(await readFile(w.deps.paths.files.plan, "utf8")).toBe(before);
      expect(w.events).toEqual([]);
    });

    it("refuses a host key at the public address that is not the pinned one", async () => {
      const { closed, prefix } = closedPlan();
      const runner = lostTunnel(prefix, {
        exitCode: 255,
        stderr:
          "@@@@@@@@@@@\n@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\nHost key verification failed.",
      });
      const w = await world({ plan: closed, open: false, runner });
      const before = await readFile(w.deps.paths.files.plan, "utf8");
      const knownHosts = await readFile(w.deps.paths.files.knownHosts, "utf8");

      const error = await failure(openPublicSsh(w.deps, { services: withoutShells(w.services) }));

      expect(error.code).toBe("PHASE_PRECONDITION");
      expect(error.message).toContain("SSH host key of server app");
      expect(error.message).toContain("not the one pinned");
      expect(error.message).toContain("Nothing was changed.");
      expect(await readFile(w.deps.paths.files.plan, "utf8")).toBe(before);
      expect(publicPins(await readFile(w.deps.paths.files.knownHosts, "utf8"))).toEqual(
        publicPins(knownHosts),
      );
      expect(w.events).toEqual([]);
    });
  });

  it("opens to the kept allow-list, else the plan's, else everyone", () => {
    const { plan } = networked();
    const network = plan.network as Network;
    const closed = (kept?: string[]) => ({
      ...plan,
      security: { ...plan.security, sshAllowedCidrs: [] },
      network: { ...network, publicSsh: false, ...(kept ? { publicSshAllowedCidrs: kept } : {}) },
    });
    const opened = reopenedPlan(closed(ALLOWED));
    expect(opened.security.sshAllowedCidrs).toEqual(ALLOWED);
    expect(opened.network).toMatchObject({ publicSsh: true });
    expect(opened.network?.publicSshAllowedCidrs).toBeUndefined();
    expect(reopenedPlan(closed()).security.sshAllowedCidrs).toEqual(["0.0.0.0/0", "::/0"]);
    expect(reopenedPlan(plan).security.sshAllowedCidrs).toEqual(ALLOWED);
  });
});

describe("the outside SSH probe with public SSH closed", () => {
  it("passes when port 22 does not answer, and fails when it still does", async () => {
    const { plan: open } = networked();
    const closed = withNetwork(
      { ...open, security: { ...open.security, sshAllowedCidrs: [] } },
      { ...(open.network as Network), publicSsh: false, publicSshAllowedCidrs: ALLOWED },
    );
    const quiet = await probeExpectedPorts("203.0.113.10", closed, { connect: async () => false });
    expect(quiet.find((c) => c.id === "port-22-open")).toMatchObject({
      status: "pass",
      title: "SSH (port 22) is closed to the internet",
    });
    const answers = await probeExpectedPorts("203.0.113.10", closed, {
      connect: async (_host, port) => port === 22,
    });
    const check = answers.find((c) => c.id === "port-22-open");
    expect(check).toMatchObject({ status: "fail", severity: "high" });
    expect(check?.remediation).toContain("opscrew secure --close-public-ssh");
  });
});

describe("opscrew secure --close-public-ssh beside apps from other repositories (FR-3012)", () => {
  /** The networked world with the app's server holding `records` (or failing to be inspected). */
  async function sharedWorld(look: { records?: AppRecord[]; fails?: Error } = {}) {
    const { plan } = networked();
    const w = await world({ plan });
    const { records = [], ...how } = look;
    const server = await firstAppLook(w.deps.paths, records, how);
    const close = (o: { skipOtherAppsCheck?: boolean } = {}) =>
      closePublicSsh(w.deps, { ...o, services: { ...w.services, otherApps: server } });
    return { ...w, server, close };
  }

  it("refuses while another app runs on the server, before any change", async () => {
    const t = await sharedWorld({ records: [secondAppRecord()] });
    const error = await failure(t.close());
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toBe(
      'The server also runs "inventory" (from github.com/example/inventory), and closing public SSH would break it. Nothing was changed.',
    );
    expect(t.events).toEqual([]);
    expect(t.handler.requests).toEqual([]);
    expect((await t.plan()).network?.publicSsh).toBe(true);
    expect(`${t.deps.reporter.text()} ${error.message} ${error.hint}`).not.toContain(APP_IPV4);
  });

  it("closes as before without one", async () => {
    const t = await sharedWorld();
    await t.close();
    expect(t.server.inspections).toHaveLength(1);
    expect(t.events[0]).toBe("provision");
    expect((await t.plan()).network?.publicSsh).toBe(false);
  });

  it("stops when the server can't be reached, unless --skip-other-apps-check, which provision gets too", async () => {
    const down = await sharedWorld({ fails: new Error("unreachable") });
    const error = await failure(down.close());
    expect(error.message).toContain("OpsCrew couldn't look at the server for other apps");
    expect(down.events).toEqual([]);

    const skipped = await sharedWorld({ fails: new Error("unreachable") });
    await skipped.close({ skipOtherAppsCheck: true });
    expect(skipped.provisioned[0]?.options).toEqual({ skipOtherAppsCheck: true });
    expect(skipped.deps.reporter.text()).toContain("going on as you asked");
  });
});

describe("opscrew secure --close-public-ssh for a second app (FR-3011)", () => {
  it("refuses before any change, naming the first app", async () => {
    const own = ownPlan({ deployed: true });
    const plan = {
      ...own,
      target: { ...own.target, shares: { app: "shop", provider: "hetzner" } },
    } as DeployPlan;
    const w = await world({ plan });
    const error = await failure(closePublicSsh(w.deps, { services: w.services }));
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toBe(
      `This app shares the server OpsCrew created for "shop", whose SSH settings are "shop"'s, and this app's deploys reach that server over public SSH. Nothing was changed.`,
    );
    expect(error.hint).toContain("opscrew retarget");
    expect(w.events).toEqual([]);
  });
});
