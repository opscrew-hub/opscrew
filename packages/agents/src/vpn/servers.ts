/**
 * The app's servers as `opscrew vpn` changes them (feature 018, US3): the servers a device peers
 * with, and how each one's private network host plan reaches it.
 */
import {
  applyHostPlan,
  type HostFacts,
  inspectHost,
  otherActiveApps,
  type readHeadscalePolicy,
  type readPagePassword,
  type TailscaleStatus,
} from "@opscrew/connector-ssh-host";
import type { PhaseName, RemoteExec } from "@opscrew/contracts";
import { OpsCrewError, orText } from "@opscrew/core";
import { IMAGES } from "@opscrew/iac-templates";
import { APP_SERVER, type DeployPlan, onOneServer } from "@opscrew/plan-schema";
import { CLOUD_TARGET_PROVIDERS } from "@opscrew/providers";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import {
  hasPublicAddress,
  type KeyMaker,
  type PskMaker,
  type ReadNetworkServices,
  type TailscalePolicyApi,
} from "../network";
import { refuseOnOwnSwarm } from "../own/swarm";
import { refusedBeforeChange } from "../previews/host";
import { requireNoMoveInProgress } from "../provision/guard";
import type { NetworkServer } from "../provision/network";
import { type HostAdapterApi, hasDeployment, serverLogin, serverRemote } from "../shared";
import { refuseMailServer } from "../shared/mail-server";
import { networkSshPort } from "../shared/server-address";
import { appServers } from "../shared/servers";
import type { OtherAppsServices } from "../shares/guard";

/** The phase `opscrew vpn` audits its host plans under. */
export const VPN_PHASE: PhaseName = "secure";

/** The services of `opscrew vpn`; each defaults to the real one, fakes in tests. */
export interface VpnServices {
  /** The login's shell on a server, by server name (default `serverRemote`). */
  remote?: (server: string) => Promise<RemoteExec>;
  /** Inspection and apply (default the host adapter's `inspectHost` and `applyHostPlan`). */
  host?: {
    inspect(remote: RemoteExec, options: { rootImage?: string }): Promise<HostFacts>;
    apply: HostAdapterApi["apply"];
  };
  /** Makes WireGuard key pairs (default Node's x25519). */
  keys?: KeyMaker;
  /** Makes WireGuard per-pair preshared keys (default random 256-bit). */
  psk?: PskMaker;
  /** Reads WireGuard on the servers for `vpn list` (default the host adapter's `readWireGuard`). */
  readWireGuard?: ReadNetworkServices["readWireGuard"];
  /** Reads Tailscale/Headscale status on the servers (default `readTailscaleStatus`). */
  readTailscaleStatus?: ReadNetworkServices["readTailscaleStatus"];
  /** Asks a server whether a game's admin page has a password (default `readPagePassword`). */
  readPagePassword?: typeof readPagePassword;
  /** Reads the existing Headscale policy on a server before merging (default `readHeadscalePolicy`). */
  readHeadscalePolicy?: typeof readHeadscalePolicy;
  /** Reads this computer's local Tailscale/Headscale status (default runs `tailscale status --json` locally). */
  readLocalTailscale?: () => Promise<TailscaleStatus | undefined>;
  /** Tailscale Policy API v2 client for merging, validating, and writing ACLs (default OAuth client from env). */
  tailscalePolicy?: TailscalePolicyApi;
  /**
   * The look at the server OpsCrew created for apps from other repositories that share it (default:
   * SSH with the deploy key and ssh-host's `inspectHost`).
   */
  otherApps?: OtherAppsServices;
}

/** Stops `command` for a mail server, which OpsCrew puts on no private network. */
export function refuseMailNetwork(plan: DeployPlan, command = "opscrew vpn"): void {
  refuseMailServer(
    plan,
    command,
    "OpsCrew puts no private network on a mail server, whose firewall mailcow manages",
    "Reach the server over SSH, and mailcow on its web page.",
  );
}

/**
 * Stops before any change unless the app runs on servers that exist: a cloud server or the user's
 * own (devices join no other target's network), deployed; and for a mail server, as `command`.
 * Nor while `opscrew retarget` moves the app: the plan then has the new side's network, while the
 * recorded address is still the old server's, so a change would go to the wrong one and
 * `retarget --abort` would not take it back.
 */
export function requireServers(plan: DeployPlan, command?: string): void {
  refuseMailNetwork(plan, command);
  refuseOnOwnSwarm(
    plan,
    "put a private network beside the app's containers",
    "Reach the Swarm's nodes through a VPN of your own.",
  );
  if (!onOneServer(plan.target.provider)) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Devices join the private network of an app on a cloud server or your own server, and this app runs on ${plan.target.provider}. Nothing was changed.`,
      {
        hint: `Use \`opscrew vpn\` with an app deployed to ${orText([...CLOUD_TARGET_PROVIDERS.map((p) => p.name), "your own server"])}.`,
      },
    );
  }
  requireNoMoveInProgress(plan, { allowCloudflareMove: true });
  if (!hasDeployment(plan)) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "The app has no servers yet, so no device can join their private network. Nothing was changed.",
      { hint: "Run `opscrew provision` first, then add the device." },
    );
  }
}

/** The app's servers a device peers with: those with a public address, `app` first. */
export function deviceServers(plan: DeployPlan): string[] {
  return appServers(plan).filter((name) => hasPublicAddress(plan, name));
}

/**
 * How the private network's host plan reaches the server `name`, inspected read-only now (audited
 * under `phase`): the login's shell (the admin login on the user's own server, `deploy` on one
 * OpsCrew created, which becomes root through Docker in the pinned Caddy image, bound into its
 * apply), with the port sshd listens on. The server hosts this app alone when OpsCrew created it,
 * or when no other OpsCrew app is active on it.
 *
 * The admin login of the user's own server that lost its sudo and is only in the docker group stops
 * here, before any approval, as `opscrew provision` stops it: its inspection misses what only root
 * reads through sudo (sshd's ports, and the record that says whose each network and add-on is), and
 * a change planned without them could lock the user out or touch another app's.
 * @throws OpsCrewError `PHASE_PRECONDITION` for such a login.
 */
export async function networkServer(
  deps: PhaseDeps,
  plan: DeployPlan,
  name: string,
  services: Pick<VpnServices, "remote" | "host">,
  phase: PhaseName = VPN_PHASE,
): Promise<NetworkServer> {
  const login = await serverLogin(deps, plan, name);
  const remote = (await services.remote?.(name)) ?? (await serverRemote(deps, plan, name));
  const host = services.host ?? { inspect: inspectHost, apply: applyHostPlan };
  const rootImage = IMAGES.caddy.ref;
  deps.reporter.step(`Inspecting server ${name} (read-only)`);
  const facts = await host.inspect(remote, { rootImage });
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: `inspect host as ${login.own ? "the admin login" : "deploy"} (read-only)`,
    phase,
    target: `server ${name}`,
    decision: "allow",
  });
  const shared = plan.target.provider === "own" && plan.target.shares !== undefined;
  if (login.own && !shared && facts.privilege === "docker") {
    // The shared monitoring server's login is its owner's, whose `deps` these are then.
    const flags = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
    throw refusedBeforeChange(
      "PHASE_PRECONDITION",
      `The login ${facts.user} on server ${name} becomes root only through Docker (it is in the docker group, without passwordless sudo), so OpsCrew could not read this server's settings: it reads them as root.`,
      `Give ${facts.user} passwordless sudo again, or connect as root or another user with passwordless sudo (\`${name === APP_SERVER ? "opscrew interview" : "opscrew design"}${flags}\` records the login), then run the command again.`,
    );
  }
  return {
    name,
    remote,
    facts,
    apply: (remote, applied, options) => host.apply(remote, applied, { ...options, rootImage }),
    // The network's steps change no SSH setting the host adapter guards.
    verifyLogin: async () => true,
    sshPort: networkSshPort(facts, login.port),
    alone: !login.own || otherActiveApps(facts.apps, plan.app.name).length === 0,
  };
}
