/**
 * The app's servers in the provider's private network behind a managed load balancer (feature 126,
 * D12), for a provider whose declaration says that joining it takes more than the infrastructure
 * plan:
 *
 * - Where joining restarts a running server, `opscrew provision` has one more stage before the
 *   balancer, `join`: one server a run, the copies first and `app` last, each behind the run's own
 *   approved plan, which says what stops and for how long. The next server waits for a run that
 *   finds every other one healthy. A server made from now on is in the network from the start, so
 *   a new app restarts nothing.
 * - Where the provider leaves the new interface to the server, one host plan per server sets its
 *   address up ({@link applyPrivateInterfaces}), and undoes itself unless OpsCrew reaches the
 *   server again over its public address.
 *
 * Which servers joined is in the plan (`deployment.privateNetwork`): they stay in the network when
 * the balancer is turned off (FR-12613).
 */
import {
  planPrivateInterface,
  privateInterfaceCheck,
  probePrivilege,
  readPrivateInterface,
} from "@opscrew/connector-ssh-host";
import {
  type ApprovalRecord,
  type AppServer,
  CLOUD_PROVIDER_DECLARATIONS,
  type PhaseName,
  type RemoteExec,
  type ServerSnapshotApi,
} from "@opscrew/contracts";
import {
  canonicalJson,
  errorText,
  isUserFacingError,
  listText,
  OpsCrewError,
  sha256Hex,
} from "@opscrew/core";
import {
  appDir,
  assignedNetwork,
  existingServersToJoin,
  IMAGES,
  joinedServers,
  PRIVATE_ADDRESSES_OUTPUT,
  PRIVATE_INTERFACES_OUTPUT,
  privateNetworkModule,
  privateNetworkServers,
  serversExist,
  usesManagedLoadBalancer,
} from "@opscrew/iac-templates";
import { APP_SERVER, type DeployPlan, isCloudProvider, webServers } from "@opscrew/plan-schema";
import { z } from "zod";
import type { PhaseDeps } from "../context";
import { isDataEncrypted, runUnlockScript } from "../crypt";
import { destroyTexts } from "../destroy/texts";
import { planProvider, providerProfile, vpsConnector } from "../providers";
import { isAppReady, waitAppReady } from "../retarget/server-ops";
import { scaledInCopies } from "../scaling/copies";
import { approveAndApplyHostPlan, type HostPlanOutcome } from "../shared";
import { cloudServerName, loginShell } from "../shared/servers";
import { pollUntil } from "../shared/wait";
import { serverShell } from "../status/servers";
import { readDataKey } from "./data-encryption";
import { type LoadBalancerStage, resolveLoadBalancerApi } from "./load-balancer";
import { extraServerOutputs, type ServerHostPlansInput, serverForNetwork } from "./servers";
import type { ProvisionServices } from "./types";

/** One running server's turn to join the private network, which restarts it. */
export interface JoinTurn {
  server: string;
  /** The running servers whose turn comes after, in order. */
  after: readonly string[];
  /** What this run puts in the network: this server, and the web servers it makes. */
  joins: readonly string[];
  /** A run before this one stopped while it restarted the server. */
  resumed?: true;
  /** The balancer was turned off since: only the server that run left halfway still joins. */
  last?: true;
  /** Its private address; absent where the provider chooses it, which says so after the apply. */
  privateIp?: string;
  restart: "reboot" | "stop";
}

const facts = (plan: DeployPlan) =>
  CLOUD_PROVIDER_DECLARATIONS.find(({ id }) => id === plan.target.provider)?.loadBalancer?.join;

/**
 * The server whose turn it is in this run, or undefined when none has to restart. A server that a
 * run before this one left halfway gets its turn even without a balancer: nothing else would start
 * it again, and its private address may stand in the infrastructure already. `readOutputs`
 * reads the infrastructure's before this run (undefined without a state here): only servers that
 * exist restart, the others join when they are made.
 * @throws OpsCrewError `PHASE_PRECONDITION` for a running server that should join behind a balancer
 * that already works, which would restart it while it takes traffic.
 */
export async function joinTurn(
  plan: DeployPlan,
  readOutputs: () => Promise<Record<string, unknown> | undefined>,
): Promise<JoinTurn | undefined> {
  const join = facts(plan);
  if (join === undefined || join.restart === "none") return undefined;
  const { joining } = plan.deployment.privateNetwork ?? {};
  const wanted = usesManagedLoadBalancer(plan);
  if (!wanted && joining === undefined) return undefined;
  const outputs = await readOutputs();
  const extra = outputs === undefined ? undefined : extraServerOutputs(outputs);
  const existing =
    extra === undefined
      ? undefined
      : [...(serversExist(plan) ? [APP_SERVER] : []), ...Object.keys(extra)];
  const left = existingServersToJoin(plan, existing);
  const resumed = joining !== undefined && left.includes(joining);
  if (!wanted && !resumed) return undefined;
  const others = wanted ? left.filter((name) => name !== joining) : [];
  const [server, ...after] = resumed ? [joining, ...others] : left;
  if (server === undefined) return undefined;
  if (wanted && plan.deployment.loadBalancer?.id !== undefined) {
    const { displayName } = providerProfile(planProvider(plan));
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Server ${server} already runs and isn't in the private network behind the load balancer. Joining it restarts the server at ${displayName}, so OpsCrew does that only before the load balancer takes traffic. Nothing was changed.`,
      {
        hint: "Give the app's copy a new server instead (it joins when it is made), or turn the load balancer off first and on again with this server.",
      },
    );
  }
  const running = new Set([server, ...after]);
  const made = wanted ? webServers(plan).filter((name) => !running.has(name)) : [];
  const joins = [server, ...made];
  const privateIp = privateNetworkServers(plan, "join", joins)?.servers[server];
  if (privateIp === undefined && assignedNetwork(plan.target.provider) === undefined) {
    throw new OpsCrewError("INTERNAL", `Server ${server} has no private address to join with.`);
  }
  return {
    server,
    after,
    joins,
    ...(resumed ? { resumed } : {}),
    ...(wanted ? {} : { last: true as const }),
    ...(privateIp === undefined ? {} : { privateIp }),
    restart: join.restart,
  };
}

/** What the approval says of a server's turn. */
export function joinApprovalNote(plan: DeployPlan, turn: JoinTurn): string {
  const { displayName, serverNoun: noun } = providerProfile(planProvider(plan));
  const app = turn.server === APP_SERVER;
  const services = plan.services.some((service) => service.enabled);
  return [
    `Private network for the load balancer: the running ${noun} "${turn.server}" joins it, which ${displayName} only does with a restart.`,
    `- What stops: ${
      app
        ? `the app's main ${noun}${services ? ", with its database and other services" : ""}, so the app is offline until it is back`
        : `the app's copy on "${turn.server}". The other servers keep answering`
    }. OpsCrew shuts it down gracefully and starts it again; it never forces it off. Usually a few minutes.`,
    "- OpsCrew then waits until the app on it is healthy again.",
    ...(facts(plan)?.permanent === true
      ? [`- ${displayName} can't take this private address away again: it stays on the ${noun}.`]
      : []),
    turn.last === true
      ? "- The load balancer is turned off, so no other server joins. A run before this one stopped while this server joined, and this run finishes that."
      : turn.after.length === 0
        ? "- It is the last one: the next run creates the load balancer."
        : `- After it, one run each and each with its own approval: ${listText([...turn.after])}. The load balancer comes after them.`,
  ].join("\n");
}

/** Printed after a server joined. */
export function joinNextStepNote(turn: JoinTurn, command: string): string {
  if (turn.last === true) {
    return `Server ${turn.server} is back, and in the private network that a stopped run had started to put it in. The load balancer is turned off, so no other server joins.`;
  }
  return turn.after.length === 0
    ? `Server ${turn.server} is in the private network and healthy, as the last one. Run \`${command}\` again to create the load balancer.`
    : `Server ${turn.server} is in the private network and healthy. Run \`${command}\` again for the next one (${turn.after[0]}).`;
}

/** The private addresses the provider chose, by server, from the infrastructure's `outputs`. */
export function assignedAddresses(outputs: Record<string, unknown>): Record<string, string> {
  const read = z.record(z.string(), z.unknown()).safeParse(outputs[PRIVATE_ADDRESSES_OUTPUT]);
  return Object.fromEntries(
    Object.entries(read.success ? read.data : {}).flatMap(([name, value]) => {
      const address = z.ipv4().safeParse(value);
      return address.success ? [[name, address.data]] : [];
    }),
  );
}

/**
 * `plan` with the servers of `stage` recorded in the provider's private network. Where the provider
 * chose their addresses, those come from `outputs`, and a server without one there isn't recorded.
 */
export function withJoined(
  plan: DeployPlan,
  stage: LoadBalancerStage,
  outputs: Record<string, unknown>,
  joins: readonly string[] = [],
): DeployPlan {
  const placed = privateNetworkServers(plan, stage, joins);
  if (placed === undefined) return plan;
  const assigned = assignedNetwork(placed.provider) === undefined ? {} : assignedAddresses(outputs);
  const servers = Object.fromEntries(
    Object.entries(placed.servers).flatMap(([name, recorded]) => {
      const address = assigned[name] ?? recorded;
      return address === undefined ? [] : [[name, address]];
    }),
  );
  if (Object.keys(servers).length === 0) return plan;
  return {
    ...plan,
    deployment: { ...plan.deployment, privateNetwork: { provider: placed.provider, servers } },
  };
}

/**
 * `plan` with the servers that `outputs` (the infrastructure's before this run) say have a private
 * address of the provider's own choosing, though a run that stopped halfway didn't record them. Such
 * an address may not go away again, so the next plan has to keep asking for it.
 */
export function withAssigned(
  plan: DeployPlan,
  outputs: Record<string, unknown> | undefined,
): DeployPlan {
  const { provider } = plan.target;
  if (!isCloudProvider(provider) || outputs === undefined) return plan;
  const recorded = joinedServers(plan, provider);
  const known = new Set([APP_SERVER, ...(plan.servers ?? []).map(({ name }) => name)]);
  const missing = Object.entries(assignedAddresses(outputs)).filter(
    ([name]) => known.has(name) && recorded[name] === undefined,
  );
  if (missing.length === 0) return plan;
  const servers = { ...recorded, ...Object.fromEntries(missing) };
  return {
    ...plan,
    deployment: { ...plan.deployment, privateNetwork: { provider, servers } },
  };
}

/** `plan` with the turn of a server that restarts now, until {@link withJoined} ends it. */
export function withJoining(plan: DeployPlan, { server }: JoinTurn): DeployPlan {
  const { provider } = plan.target;
  if (!isCloudProvider(provider)) return plan;
  const servers = { ...joinedServers(plan, provider) };
  return {
    ...plan,
    deployment: { ...plan.deployment, privateNetwork: { provider, servers, joining: server } },
  };
}

/** {@link JoinRun}'s input. */
export interface JoinRunInput {
  plan: DeployPlan;
  turn: JoinTurn;
  /**
   * Records {@link withJoining}, right before a server is shut down whose app is healthy or kept
   * stopped by the autoscaler.
   */
  record?: () => Promise<void>;
  services: ProvisionServices;
  command: string;
  phase: PhaseName;
}

const SSH_WAIT_MS = 5 * 60_000;

/** One server's restart around the infrastructure plan that puts it in the private network. */
export interface JoinRun {
  /**
   * Before anything changes: every other web server answers when this one does, so the app stays
   * up while a copy restarts; an encrypted app's key is on this computer; the server is found.
   */
  check(): Promise<void>;
  /** Before anything else changes: brings back a server a run before this one may have left off. */
  resume(): Promise<void>;
  /** Right before the apply: shuts the server down where it has to be off to join. */
  beforeApply(): Promise<void>;
  /**
   * Right after an apply that worked: starts a server {@link beforeApply} shut down and waits until
   * it answers, because the run updates the servers' own firewalls over SSH next.
   */
  afterApply(): Promise<void>;
  /** When the apply failed or stopped: starts a server that is still off. */
  start(): Promise<void>;
  /**
   * Restarts the server where that is what connects it, unless it has its address already. A run
   * that applied nothing (`applied: false`, one before it stopped halfway) asks for it on its own.
   * `outputs` are the infrastructure's after the apply, which name an address the provider chose.
   */
  restart(applied: boolean, outputs: Record<string, unknown>): Promise<ApprovalRecord | undefined>;
  /** Waits until the app on the server is healthy, unless it wasn't before. */
  healthy(): Promise<void>;
}

export function joinRun(deps: PhaseDeps, input: JoinRunInput): JoinRun {
  const { plan, turn, record, services, command, phase } = input;
  const { provider } = plan.target;
  if (!isCloudProvider(provider)) throw new Error(`${provider} creates no servers`);
  const { noun, console: where } = destroyTexts(provider);
  const waits = {
    ...(services.sleep !== undefined ? { sleep: services.sleep } : {}),
    ...(services.now !== undefined ? { now: services.now } : {}),
  };
  const shell = async (name: string): Promise<RemoteExec> =>
    (await loginShell(deps, plan, name, services)).remote;
  let api: ServerSnapshotApi | undefined;
  let server: AppServer | undefined;
  let wasReady = false;
  /** The autoscaler keeps the app's copy on this server stopped. */
  let scaledIn = false;
  let off = false;

  const audit = (action: string, detail: string) =>
    deps.audit.append({
      kind: "provider-call",
      actor: "opscrew",
      action,
      phase,
      target: `${provider} server ${server?.id ?? turn.server}`,
      decision: "approved",
      detail: deps.redactor.redact(detail),
    });
  const powered = () => {
    if (api === undefined || server === undefined) throw new Error("check() comes first");
    return { api, id: server.id, name: server.name };
  };
  const stop = async () => {
    const { api, id, name } = powered();
    deps.reporter.step(`Shutting the ${noun} ${name} down gracefully (up to 5 minutes)`);
    await audit("shut down server", `${name}, to join the private network`);
    if (wasReady || scaledIn) await record?.();
    // Set first: a shutdown that is reported late still gets its start.
    off = true;
    await api.powerOff(id);
  };
  const start = async () => {
    if (!off) return;
    const { api, id, name } = powered();
    deps.reporter.step(`Starting the ${noun} ${name} again`);
    try {
      await api.powerOn(id);
    } catch (error) {
      await audit("start server", `${name}: failed`);
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        deps.redactor.redact(
          `OpsCrew shut the ${noun} ${name} down, but could not start it again: ${errorText(error)}. It may be off${turn.server === APP_SERVER ? ", so the app is offline" : ""}.`,
        ),
        { hint: `Start the ${noun} in ${where}, then run \`${command}\` again.` },
      );
    }
    off = false;
    await audit("start server", `${name}: started`);
  };
  /** SSH answers again, and an encrypted app's data is open. */
  const back = async () => {
    deps.reporter.step(`Waiting until the ${noun} ${turn.server} answers over SSH again`);
    const remote = await pollUntil(
      async () => {
        try {
          const one = await shell(turn.server);
          return (await one.run("true", { timeoutMs: 15_000 })).exitCode === 0 ? one : undefined;
        } catch {
          return undefined;
        }
      },
      { timeoutMs: SSH_WAIT_MS, intervalMs: 5_000, ...waits },
    );
    if (remote === undefined) {
      throw new OpsCrewError(
        "COMMAND_FAILED",
        `The ${noun} ${turn.server} was started again, but it did not answer over SSH within 5 minutes.`,
        { hint: `Check the ${noun} in ${where}, then run \`${command}\` again.` },
      );
    }
    const key =
      turn.server === APP_SERVER && isDataEncrypted(plan) ? await readDataKey(deps) : undefined;
    if (key !== undefined) {
      deps.reporter.step("Unlocking the encrypted data");
      await runUnlockScript(deps, {
        remote,
        app: plan.app.name,
        key: key.key,
        keyId: key.keyId,
        source: "user",
      });
    }
  };
  /** True when the server's own network has the private address. */
  const hasAddress = async (privateIp: string): Promise<boolean> => {
    const remote = await shell(turn.server);
    const read = await remote.run("ip -4 -o addr show", { timeoutMs: 30_000 });
    if (read.exitCode !== 0) return false;
    return read.stdout.includes(` ${privateIp}/`);
  };

  /** A server OpsCrew can't log in to would be shut down without anyone to see how it came back. */
  const requireLogin = async () => {
    let why = "the server refused the command";
    try {
      const answer = await (await shell(turn.server)).run("true", { timeoutMs: 15_000 });
      if (answer.exitCode === 0) return;
    } catch (error) {
      why = deps.redactor.redact(errorText(error));
    }
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Server ${turn.server} has to restart to join the private network, and OpsCrew can't log in to it over SSH now (${why}), so it did not restart it. Nothing was changed.`,
      { hint: `Check in ${where} that the ${noun} is on, then run \`${command}\` again.` },
    );
  };

  return {
    async check() {
      const ready = async (name: string) => {
        try {
          return await isAppReady(await shell(name), plan);
        } catch {
          return false;
        }
      };
      // A server that this run makes isn't there yet, so nobody waits for it.
      const made = new Set(turn.joins.filter((name) => name !== turn.server));
      const silent: string[] = [];
      for (const name of webServers(plan)) {
        if (!made.has(name) && !(await ready(name))) silent.push(name);
      }
      const stopped = silent.length > 0 ? await scaledInCopies(deps, plan, services) : [];
      scaledIn = stopped.includes(turn.server);
      wasReady = turn.resumed === true || !silent.includes(turn.server);
      const down = silent.filter((name) => name !== turn.server && !stopped.includes(name));
      // A server that a run before this one left halfway comes back first, whatever the others do.
      if ((wasReady || scaledIn) && turn.resumed !== true && down.length > 0) {
        throw new OpsCrewError(
          "PHASE_PRECONDITION",
          `Server ${turn.server} has to restart to join the private network, and the app doesn't answer on ${listText(down)} now, so OpsCrew did not restart it. Nothing was changed.`,
          {
            hint: `Bring the app back there first (\`opscrew status\` shows why it doesn't answer), then run \`${command}\` again.`,
          },
        );
      }
      if (turn.resumed !== true) await requireLogin();
      if (turn.server === APP_SERVER && isDataEncrypted(plan) && !(await readDataKey(deps))) {
        throw new OpsCrewError(
          "PHASE_PRECONDITION",
          "The app's server has to restart to join the private network, and the key that unlocks its encrypted data isn't on this computer. Nothing was changed.",
          {
            hint: `Run \`opscrew secrets restore\` to restore the key from the recovery copy, then run \`${command}\` again.`,
          },
        );
      }
      const snapshots = services.provider?.servers ?? vpsConnector(provider, deps).servers;
      const name = turn.server === APP_SERVER ? plan.app.name : cloudServerName(plan, turn.server);
      const later = turn.after.map((one) =>
        one === APP_SERVER ? plan.app.name : cloudServerName(plan, one),
      );
      const all = (await snapshots?.findAppServers(plan.app.name, [name, ...later])) ?? [];
      const found = all.filter((one) => one.name === name);
      if (snapshots === undefined || found[0] === undefined || found.length > 1) {
        throw new OpsCrewError(
          "PHASE_PRECONDITION",
          `OpsCrew could not find the one ${noun} named ${name} to restart. Nothing was changed.`,
          { hint: `Check the ${noun}s in ${where}, then run \`${command}\` again.` },
        );
      }
      // The later ones too: a first restart is for nothing when the last server can't join.
      const loadBalancers = resolveLoadBalancerApi(deps, plan, services);
      for (const one of all.filter((each) => [name, ...later].includes(each.name))) {
        const refusal = await loadBalancers?.joinRefusal?.(one.id);
        if (refusal === undefined) continue;
        throw new OpsCrewError(
          "PHASE_PRECONDITION",
          `The ${noun} ${one.name} can't join the private network behind the load balancer. Nothing was changed.`,
          { hint: refusal },
        );
      }
      api = snapshots;
      server = found[0];
    },
    async resume() {
      if (turn.resumed !== true) return;
      const { api, id, name } = powered();
      deps.reporter.step(
        `Making sure the ${noun} ${name} is on, which a stopped run was restarting`,
      );
      await audit("start server", `${name}, after a run that stopped while it joined`);
      await api.powerOn(id);
      await back();
    },
    async beforeApply() {
      if (turn.restart === "stop") await stop();
    },
    async afterApply() {
      if (!off) return;
      await start();
      await back();
    },
    start,
    async restart(applied, outputs) {
      if (turn.restart === "stop") return undefined;
      const privateIp = turn.privateIp ?? assignedAddresses(outputs)[turn.server];
      if (privateIp === undefined) {
        throw new OpsCrewError(
          "PROVIDER_ERROR",
          `The infrastructure doesn't say which private address the ${noun} ${turn.server} got, so OpsCrew did not restart it.`,
          { hint: `Run \`${command}\` again: it reads the address from the provider again.` },
        );
      }
      if (await hasAddress(privateIp)) return undefined;
      let approval: ApprovalRecord | undefined;
      if (!applied) {
        const { id, name } = powered();
        const planHash = sha256Hex(
          canonicalJson({
            action: "private-network-restart",
            app: plan.app.name,
            provider,
            serverId: id,
            server: name,
            privateIp,
          }),
        );
        approval = await deps.approvals.request({
          kind: "remote-exec",
          title: `Restart the ${noun} ${name} to finish joining the private network`,
          details: `${joinApprovalNote(plan, turn)}\nPlan hash: ${planHash}`,
          planHash,
        });
        if (!approval.approved) {
          throw new OpsCrewError(
            "APPROVAL_REFUSED",
            `The ${noun} ${name} was not restarted, so it is not connected to the private network yet.`,
            { hint: `Run \`${command}\` again when a restart suits you.` },
          );
        }
        await deps.approvals.assertApprovedRemoteExec(planHash);
      }
      try {
        await stop();
      } finally {
        await start();
      }
      await back();
      if (!(await hasAddress(privateIp))) {
        throw new OpsCrewError(
          "COMMAND_FAILED",
          `The ${noun} ${turn.server} restarted, but it has no address in the private network, so OpsCrew stopped before the next one.`,
          { hint: `Check the ${noun}'s network in ${where}, then run \`${command}\` again.` },
        );
      }
      return approval;
    },
    async healthy() {
      if (scaledIn) {
        // Nothing of the app runs there to wait for: the autoscaler needs Docker to start it.
        const answers = await pollUntil(
          async () => {
            try {
              const { docker } = await serverShell(deps, plan, turn.server, services);
              const read = await docker.run("docker ps -q", { timeoutMs: 15_000 });
              return read.exitCode === 0 ? true : undefined;
            } catch {
              return undefined;
            }
          },
          { timeoutMs: SSH_WAIT_MS, intervalMs: 5_000, ...waits },
        );
        if (answers !== true) {
          throw new OpsCrewError(
            "COMMAND_FAILED",
            `Docker on ${turn.server} didn't answer within 5 minutes after the restart, so OpsCrew stopped before the next server.`,
            { hint: `Check the ${noun} in ${where}, then run \`${command}\` again.` },
          );
        }
        deps.reporter.info(
          `The autoscaler keeps the app's copy on ${turn.server} stopped, so OpsCrew checked only that the server and its Docker are back.`,
        );
        return;
      }
      if (!wasReady) {
        deps.reporter.warn(
          `The app didn't answer on ${turn.server} before it joined the private network, so OpsCrew did not wait for it after.`,
        );
        return;
      }
      deps.reporter.step(`Checking that the app answers on ${turn.server} (up to 5 minutes)`);
      await waitAppReady(await shell(turn.server), plan, {
        redact: deps.redactor.redact,
        folder: appDir(plan),
        app: plan.app.name,
        command,
        ...waits,
      });
    },
  };
}

/** The `private_interfaces` output: each joined server's MAC address there. */
const MacAddressSchema = z.string().regex(/^[0-9a-f]{2}(?::[0-9a-f]{2}){5}$/i);

/** True where the provider leaves the private interface to the server. */
export function setsUpInterface(plan: DeployPlan): boolean {
  return facts(plan)?.interface === "host-plan";
}

/**
 * Sets the private interface up on each of `servers` (its private address by name) by a host plan
 * of its own, approved by its hash, for a provider that leaves it to the server; nothing for any
 * other. `outputs` are the infrastructure's after the apply, with each interface's MAC address.
 */
export async function applyPrivateInterfaces(
  deps: PhaseDeps,
  plan: DeployPlan,
  servers: Readonly<Record<string, string>>,
  outputs: Record<string, unknown>,
  input: Pick<
    ServerHostPlansInput,
    "plan" | "services" | "ownRun" | "extraOwn" | "command" | "phase" | "planOnly"
  >,
): Promise<HostPlanOutcome[]> {
  if (!setsUpInterface(plan)) return [];
  const prefix = privateNetworkModule(plan.target.provider)?.range.split("/")[1];
  const read = z.record(z.string(), z.unknown()).safeParse(outputs[PRIVATE_INTERFACES_OUTPUT]);
  const macs = read.success ? read.data : {};
  const outcomes: HostPlanOutcome[] = [];
  for (const [name, privateIp] of Object.entries(servers)) {
    const mac = MacAddressSchema.safeParse(macs[name]).data;
    if (mac === undefined || prefix === undefined) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `The infrastructure state doesn't say which network interface of server ${name} is the private one, so OpsCrew did not set it up.`,
        { hint: `Run \`${input.command}\` again: it reads the servers from the provider again.` },
      );
    }
    const server = await serverForNetwork(deps, input, name);
    const planned = (inPlace: boolean) =>
      planPrivateInterface(
        server.facts,
        { app: plan.app.name, mac, address: `${privateIp}/${prefix}`, inPlace },
        input.command,
      );
    const privilege = await probePrivilege(server.remote);
    const inPlace =
      privilege !== "none" &&
      privilege !== "sudo-password" &&
      (await readPrivateInterface(
        server.remote,
        privilege,
        privateInterfaceCheck(planned(false)),
        IMAGES.caddy.ref,
      ));
    outcomes.push(
      await approveAndApplyHostPlan(deps, {
        plan: planned(inPlace),
        remote: server.remote,
        apply: server.apply,
        verifyLogin: server.verifyLogin,
        secrets: async () => ({}),
        title: `Set up the private network on server ${name}`,
        server: `server ${name}`,
        planOf: `server ${name}`,
        upToDate: `Server ${name}'s private network is already set up.`,
        ...(input.planOnly === true ? { planOnly: true } : {}),
        command: input.command,
        phase: input.phase,
      }),
    );
  }
  return outcomes;
}
