import type { HostFacts } from "@opscrew/connector-ssh-host";
import type { PhaseName } from "@opscrew/contracts";
import { listText, OpsCrewError, plural } from "@opscrew/core";
import {
  APP_SERVER,
  type DeployPlan,
  isMeshOnlyNetwork,
  networkInterface,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import type { NetworkServer } from "../provision/network";
import { GeneratedValuesSchema, generatedValuesFile } from "../shared/app-secrets";
import { readValidJson } from "../shared/files";
import {
  type ApprovedHostPlan,
  applyApprovedHostPlan,
  approveHostPlan,
  type HostPlanOutcome,
  type HostPlanStep,
} from "../shared/host-plan";
import { hasPublicAddress, PREVIOUS_MEMBER, publicEndpoints } from "./endpoints";
import { meshNetworkFilterHostPlan, networkHostPlan } from "./host-plans";
import { serverPeerPresharedKeys } from "./keys";

/** What every server's network host plan reads on this computer. */
export interface NetworkPlanInputs {
  /** The servers' public addresses, by name (`publicEndpoints`). */
  endpoints: Record<string, string>;
  /** The servers' private keys, by name (the generated values' `network`). */
  keys: Record<string, string>;
  /** Per-peer-pair 256-bit preshared keys, keyed by `presharedPairKey(a, b)`. */
  presharedKeys?: Record<string, string>;
}

/** The servers' public addresses, private keys and preshared keys the network's host plans read. */
export async function networkPlanInputs(
  deps: PhaseDeps,
  plan: DeployPlan,
): Promise<NetworkPlanInputs> {
  const values = await readValidJson(generatedValuesFile(deps), GeneratedValuesSchema);
  return {
    endpoints: await publicEndpoints(deps, plan),
    keys: values?.network ?? {},
    presharedKeys: values?.networkPresharedKeys ?? {},
  };
}

/**
 * The names of `server`'s peers on `plan`'s WireGuard network: the other members, `previous` during
 * a move, and the devices when `server` has a public address.
 */
function peerNames(plan: DeployPlan, server: string): string[] {
  const network = plan.network;
  if (network === undefined) return [];
  return [
    ...network.members.filter((m) => m.name !== server).map((m) => m.name),
    ...(server !== APP_SERVER && plan.retarget?.from.member !== undefined ? [PREVIOUS_MEMBER] : []),
    ...(hasPublicAddress(plan, server) ? network.devices.map((d) => d.name) : []),
  ];
}

/**
 * The peers that left `server` on purpose, whose preshared keys it may still hold: those the
 * command takes off (`leaving`), and those this computer still has a preshared key for with
 * `server` (`all`) that `plan` no longer links to it, such as a monitoring server that was turned
 * off. Only a plan without any preshared key needs them: with one, the server drops every other.
 */
export function removedPeers(
  plan: DeployPlan,
  server: string,
  all: Readonly<Record<string, string>> | undefined,
  leaving: readonly string[] = [],
): string[] {
  if (Object.keys(peerPresharedKeys(plan, server, all)).length > 0) return [];
  const recorded = Object.keys(all ?? {}).flatMap((pair) => {
    const names = pair.split(":");
    return names.includes(server) ? names.filter((name) => name !== server) : [];
  });
  const linked = new Set(peerNames(plan, server));
  return [...new Set([...leaving, ...recorded])].filter((name) => !linked.has(name)).sort();
}

/**
 * The preshared keys recorded for `server`'s peers on `plan`'s WireGuard network (including
 * `previous` during a move and devices when `server` has a public address). Returns an empty map
 * when no preshared keys are recorded for any peer of `server`.
 */
export function peerPresharedKeys(
  plan: DeployPlan,
  server: string,
  all: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  if (all === undefined) return {};
  return serverPeerPresharedKeys(server, peerNames(plan, server), all);
}

/**
 * Planned WireGuard peers of `server` that already have a preshared key loaded on the server
 * (`facts.network.interfaces[].presharedPeers`) but have no preshared key recorded locally in
 * `peerPsks`. Returning any peer here means proceeding without local keys would silently strip
 * post-quantum hardening and break active WireGuard handshakes.
 */
export function missingLoadedPresharedPeers(
  plan: DeployPlan,
  server: string,
  facts: HostFacts,
  peerPsks: Readonly<Record<string, string>>,
): string[] {
  const network = plan.network;
  if (network === undefined) return [];
  const member = network.members.find((m) => m.name === server);
  if (member === undefined) return [];
  const held = facts.network?.interfaces.find((i) => i.name === networkInterface(member));
  if (held === undefined || held.presharedPeers === undefined || held.presharedPeers.length === 0) {
    return [];
  }
  const pubToName = new Map<string, string>();
  for (const m of network.members) {
    if (m.name !== server) pubToName.set(m.publicKey, m.name);
  }
  if (server !== APP_SERVER && plan.retarget?.from.member !== undefined) {
    pubToName.set(plan.retarget.from.member.publicKey, PREVIOUS_MEMBER);
  }
  if (hasPublicAddress(plan, server)) {
    for (const d of network.devices) pubToName.set(d.publicKey, d.name);
  }
  const missing: string[] = [];
  for (const pubKey of held.presharedPeers) {
    const peerName = pubToName.get(pubKey);
    if (peerName !== undefined && peerPsks[peerName] === undefined) {
      missing.push(peerName);
    }
  }
  return [...new Set(missing)].sort();
}

/**
 * The private network's host plan of `server` (`networkHostPlan`, as drift plans it, with the
 * endpoints this computer knows) as a step to show, approve by its hash and apply, titled with the
 * server's name. The server's private key is passed only when its facts say it lacks it or holds
 * another, and registered with the redactor.
 * @throws OpsCrewError `PHASE_PRECONDITION` when the server needs its key and this computer does
 * not have it, or when the server already holds preshared keys that this computer lacks; Error
 * when the server is not on the network.
 */
export function networkPlanStep(
  deps: PhaseDeps,
  plan: DeployPlan,
  server: NetworkServer,
  inputs: NetworkPlanInputs,
  run: {
    command: string;
    phase: PhaseName;
    planOnly?: boolean;
    /**
     * The command only takes access away: a firewall that is no good for opening an admin page
     * doesn't stop it, and no page is opened (`planNetwork`).
     */
    closing?: boolean | undefined;
    /** The peers the command takes off the network ({@link removedPeers}). */
    leaving?: readonly string[] | undefined;
  },
): HostPlanStep {
  const { name, facts } = server;
  if (isMeshOnlyNetwork(plan.network)) {
    const hostPlan = meshNetworkFilterHostPlan(
      plan,
      name,
      facts,
      { alone: server.alone },
      run.command,
    );
    const changes = plural(hostPlan.steps.filter((s) => s.state === "change").length, "change");
    return {
      plan: hostPlan,
      remote: server.remote,
      apply: server.apply,
      verifyLogin: server.verifyLogin,
      title: `Apply the mesh network filter on tailscale0 to server ${name} (${changes})`,
      server: `server ${name}`,
      planOf: `server ${name}`,
      upToDate: `The mesh network filter on server ${name} is as planned; nothing on it changes.`,
      command: run.command,
      phase: run.phase,
      ...(run.planOnly === true ? { planOnly: true } : {}),
      secrets: async () => ({}),
      applying: `Setting up the mesh network filter on server ${name}`,
    };
  }
  const member = plan.network?.members.find((m) => m.name === name);
  if (member === undefined) throw new Error(`Server "${name}" is not on the private network.`);
  const peerPsks = peerPresharedKeys(plan, name, inputs.presharedKeys);
  const missingPsks = missingLoadedPresharedPeers(plan, name, facts, peerPsks);
  if (missingPsks.length > 0) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Server ${name} already has WireGuard preshared keys loaded for ${listText(missingPsks)}, and this computer does not have them. Refusing to continue because applying without them would remove the preshared keys and break active tunnels. Nothing on server ${name} was changed.`,
      {
        hint: "Put OpsCrew's generated values back from your recovery copy (`opscrew secrets restore`) or run `opscrew rotate network` to generate fresh preshared keys for every server together.",
      },
    );
  }
  const hasPeerPsks = Object.keys(peerPsks).length > 0;
  for (const psk of Object.values(peerPsks)) deps.redactor.addLiteral(psk, "network-psk");
  const hostPlan = networkHostPlan(
    plan,
    name,
    facts,
    {
      endpoints: inputs.endpoints,
      sshPort: server.sshPort,
      alone: server.alone,
      closing: run.closing,
      ...(hasPeerPsks ? { presharedPeers: new Set(Object.keys(peerPsks)) } : {}),
      removedPeers: removedPeers(plan, name, inputs.presharedKeys, run.leaving),
    },
    run.command,
  );
  const held = facts.network?.interfaces.find((i) => i.name === networkInterface(member));
  const holds = held?.publicKey === member.publicKey;
  const key = holds ? undefined : inputs.keys[name];
  if (!holds && key === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Server ${name} needs its private network key, and this computer does not have it. Nothing on server ${name} was changed.`,
      {
        hint: "Put OpsCrew's generated values back from your recovery copy (`opscrew secrets restore`) or from the computer that ran `opscrew design`, then run the command again.",
      },
    );
  }
  if (key !== undefined) deps.redactor.addLiteral(key, "network-key");
  const changes = plural(hostPlan.steps.filter((s) => s.state === "change").length, "change");
  return {
    plan: hostPlan,
    remote: server.remote,
    apply: server.apply,
    verifyLogin: server.verifyLogin,
    title: `Apply the private network's host plan to server ${name} (${changes})`,
    server: `server ${name}`,
    planOf: `server ${name}`,
    upToDate: `The private network on server ${name} is as planned; nothing on it changes.`,
    command: run.command,
    phase: run.phase,
    ...(run.planOnly === true ? { planOnly: true } : {}),
    secrets: async () => ({
      ...(key === undefined ? {} : { wireguardKey: key }),
      ...(hasPeerPsks ? { wireguardPresharedKeys: peerPsks } : {}),
    }),
    applying: `Setting up the private network on server ${name}`,
  };
}

/**
 * Each server's private network host plan ({@link networkPlanStep}), in `servers`' order, applied
 * together: every plan shown and each approved by its own hash first, then all applied one right
 * after the other, so links between servers that change together drop only for the seconds
 * between two applies. Returns the outcomes by server name.
 * @throws OpsCrewError before any plan is shown when a server needs its key and this computer
 * does not have it; `APPROVAL_REFUSED` when a plan is not approved, with none of them applied.
 */
export async function applyNetworkPlansTogether(
  deps: PhaseDeps,
  input: {
    plan: DeployPlan;
    servers: readonly NetworkServer[];
    command: string;
    phase: PhaseName;
    /** What the command changed on them before, for when a plan is not approved (default: nothing). */
    changed?: string | undefined;
  },
): Promise<Map<string, HostPlanOutcome>> {
  const { plan, command, phase, changed } = input;
  const inputs = await networkPlanInputs(deps, plan);
  const steps = input.servers.map((server) => ({
    name: server.name,
    step: {
      ...networkPlanStep(deps, plan, server, inputs, { command, phase }),
      refused: {
        message: `Server ${server.name}'s private network host plan was not approved, so OpsCrew applied none of the servers' host plans${changed === undefined ? ", and nothing on them was changed" : `. ${changed}`}`,
        hint: `Run \`${command}\` again when you are ready (in a script: with --approve and each host plan's hash shown).`,
      },
    },
  }));
  const approved: { name: string; step: HostPlanStep; approval: ApprovedHostPlan }[] = [];
  for (const { name, step } of steps) {
    approved.push({ name, step, approval: await approveHostPlan(deps, step) });
  }
  const outcomes = new Map<string, HostPlanOutcome>();
  for (const { name, step, approval } of approved) {
    outcomes.set(name, await applyApprovedHostPlan(deps, step, approval));
  }
  return outcomes;
}
