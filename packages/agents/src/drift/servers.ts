/**
 * `drift` across an app's servers (feature 018, US2 #4, FR-1811): each server's private network
 * (its `network` and `network-filter` host steps) and each extra server's Compose file, env files
 * and containers, compared with what OpsCrew sets up now. Every difference names its server, and
 * never its address. Read-only.
 */
import {
  adminPortRules,
  adminPortRulesOn,
  type DataVolumeFacts,
  type HostFacts,
  type HostStep,
  inspectDataVolume,
  inspectHost,
  otherActiveApps,
} from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { errorText, isUserFacingError, sha256Hex } from "@opscrew/core";
import {
  copyServerEnvSecrets,
  hasWorkerDbEnv,
  IMAGES,
  keepNewerPins,
  processServices,
  renderServerCompose,
  STORAGE_MOUNT,
  serviceEnvSecret,
  serviceSpec,
  storageFolder,
  WORKER_DB_ENV,
} from "@opscrew/iac-templates";
import {
  APP_SERVER,
  adminPortsOf,
  appCopyServers,
  type DeployPlan,
  isMeshOnlyNetwork,
  networkInterface,
  replicasOn,
  servicesOn,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import {
  hasPublicAddress,
  meshNetworkFilterHostPlan,
  missingLoadedPresharedPeers,
  nativePageRules,
  networkHostPlan,
  peerPresharedKeys,
  publicEndpoints,
  tailscaleMeshHostPlan,
} from "../network";
import type { ProvisionServices } from "../provision/types";
import { committedText, readValidJson } from "../shared";
import { GeneratedValuesSchema, generatedValuesFile } from "../shared/app-secrets";
import { HostKeyStop } from "../shared/host-keys";
import { networkSshPort } from "../shared/server-address";
import { appServers, hasExtraServers } from "../shared/servers";
import { serverShell } from "../status/servers";
import { storageHostDrift } from "../storage-server/status";
import {
  AREA_TITLES,
  containerDifferences,
  type ExpectedRuntimeFiles,
  type HostDifference,
  runtimeFileDetails,
  tailscaleMeshDetails,
} from "./host";

/** What {@link serversDrift} reads the servers with (fakes in tests). */
export interface ServersDriftOptions {
  /** The shell on a server by its address (default `serverRemote`). */
  services?: Pick<ProvisionServices, "remote">;
  /** Inspects a server read-only (default ssh-host's `inspectHost`). */
  inspect?: (remote: RemoteExec, options: { rootImage?: string }) => Promise<HostFacts>;
  /** Inspects a storage server's data volume read-only (default ssh-host's `inspectDataVolume`). */
  inspectDataVolume?: (remote: RemoteExec, dir: string) => Promise<DataVolumeFacts>;
}

/**
 * `items` about the server `server`, each title naming it (`Server data: …`) when the app has
 * extra servers.
 */
export function namedDifferences(
  plan: Pick<DeployPlan, "servers">,
  server: string,
  items: readonly HostDifference[],
): HostDifference[] {
  if (!hasExtraServers(plan)) return [...items];
  return items.map((item) => ({ ...item, title: `Server ${server}: ${item.title}` }));
}

/** What differs in the `network` or `network-filter` step on a server, from its facts. */
function networkDetail(facts: HostFacts, step: HostStep): string {
  const iface = String(step.params.interface);
  if (step.id === "network") {
    const found = facts.network?.interfaces.find((item) => item.name === iface);
    return found === undefined
      ? `The WireGuard interface ${iface} is missing, so this server is not on the private network.`
      : `The WireGuard interface ${iface} differs from the plan: its configuration, key, peers, unit or firewall rules were changed, or the plan changed since the last provision.`;
  }
  const filter = facts.network?.filters.find((item) => item.name === iface);
  return filter === undefined || !filter.jump
    ? `The private network's filter on ${iface} is missing, so any address that reaches the network can open the ports published on it.`
    : `The private network's filter on ${iface} differs from the plan: its rules, unit or Docker's drop-in were changed, or the plan's grants changed since the last provision.`;
}

/** The admin pages whose firewall rules on `facts` differ from the plan's, by name (feature 120). */
function adminPagesDetail(plan: DeployPlan, name: string, facts: HostFacts, iface: string): string {
  const address = plan.network?.members.find((m) => m.name === name)?.address ?? "";
  const planned = adminPortRules({
    interface: iface,
    address,
    rules: nativePageRules(plan, name) ?? [],
  });
  const found = adminPortRulesOn(facts, iface);
  const portOf = (rule: string) => Number(/ port (\d+)/.exec(rule)?.[1]);
  const missing = new Set(planned.filter((rule) => !found.includes(rule)).map(portOf));
  const extra = new Set(found.filter((rule) => !planned.includes(rule)).map(portOf));
  // The plan's own pages first, in its order: their rules may let someone in who has no grant.
  const pages = adminPortsOf(plan).map((page) => page.port);
  const unowned = [...extra].filter((port) => !pages.includes(port)).sort((a, b) => a - b);
  const ports = [...pages.filter((port) => missing.has(port) || extra.has(port)), ...unowned];
  const sentences = ports.map((port) => {
    const page = adminPortsOf(plan).find((one) => one.port === port);
    if (page === undefined) {
      return `OpsCrew's firewall rule for TCP port ${port} belongs to no admin page of the plan.`;
    }
    const what = `the admin page ${page.name} (TCP port ${port})`;
    if (!extra.has(port)) {
      return `A firewall rule for ${what} is missing, so a device granted it can't open it.`;
    }
    return missing.has(port)
      ? `A firewall rule for ${what} was changed: a device granted it can't open it, and the rule there isn't in the plan.`
      : `The firewall has a rule for ${what} that isn't in the plan, so a device without a grant may open it.`;
  });
  return `${sentences.join(" ")} Run \`opscrew provision\` to put back the plan's rules.`;
}

/**
 * The private network's host steps on the server `name`, as provision plans them from the same
 * plan and facts (`networkHostPlan` with the endpoints and its SSH port; alone on a server OpsCrew
 * created, on the user's `own` when no other OpsCrew app is active there), each one not in place
 * as a difference, and what blocks them as found.
 */
function networkDifferences(
  plan: DeployPlan,
  name: string,
  facts: HostFacts,
  input: {
    endpoints: Readonly<Record<string, string>>;
    presharedKeys: Readonly<Record<string, string>>;
    sshPort: number;
    own: boolean;
  },
): HostDifference[] {
  const network = plan.network;
  if (network === undefined || !network.members.some((m) => m.name === name)) return [];
  const alone = !input.own || otherActiveApps(facts.apps, plan.app.name).length === 0;
  const peerPsks = peerPresharedKeys(plan, name, input.presharedKeys);
  const missingPsks = missingLoadedPresharedPeers(plan, name, facts, peerPsks);
  const effectivePskPeers = new Set([...Object.keys(peerPsks), ...missingPsks]);
  const hostPlan = networkHostPlan(
    plan,
    name,
    facts,
    {
      endpoints: input.endpoints,
      sshPort: input.sshPort,
      alone,
      ...(effectivePskPeers.size > 0 ? { presharedPeers: effectivePskPeers } : {}),
    },
    "opscrew provision",
  );
  return [
    ...hostPlan.steps
      .filter((step) => step.state === "change")
      .map((step) => ({
        area: step.id,
        title: AREA_TITLES[step.id],
        detail:
          step.id === "admin-ports"
            ? adminPagesDetail(plan, name, facts, String(step.params.interface))
            : networkDetail(facts, step),
        restoredByProvision: true,
      })),
    ...(missingPsks.length > 0
      ? [
          {
            area: "network" as const,
            title: AREA_TITLES.network,
            detail: `Server ${name} has WireGuard preshared keys loaded for ${missingPsks.join(", ")}, which are missing from this computer's generated values. Restore your recovery copy (\`opscrew secrets restore\`) before running \`opscrew provision\`, or run \`opscrew rotate network\` to generate fresh preshared keys for every server together.`,
            restoredByProvision: false,
          },
        ]
      : []),
    ...hostPlan.findings.map((finding) => ({
      area: "server" as const,
      title: "What OpsCrew found",
      detail: `${finding.message} ${finding.hint}`,
      restoredByProvision: false,
    })),
  ];
}

function meshDifferences(
  plan: DeployPlan,
  name: string,
  facts: HostFacts,
  input: { sshPort: number; own: boolean },
): HostDifference[] {
  const mesh = plan.network?.mesh;
  if (mesh === undefined) return [];
  const hostPlan = tailscaleMeshHostPlan(
    plan,
    name,
    facts,
    { sshPort: input.sshPort },
    `opscrew vpn mesh ${mesh.provider}`,
  );
  const out: HostDifference[] = [];
  for (const step of hostPlan.steps) {
    if (step.state !== "change") continue;
    const details = tailscaleMeshDetails(facts, step);
    const shown = details.length > 0 ? details : [step.reason ?? "differs from the planned mesh."];
    for (const detail of shown) {
      out.push({
        area: step.id,
        title: AREA_TITLES[step.id],
        detail,
        restoredByProvision: false,
      });
    }
  }
  for (const finding of hostPlan.findings) {
    out.push({
      area: "server" as const,
      title: "What OpsCrew found",
      detail: `${finding.message} ${finding.hint}`,
      restoredByProvision: false,
    });
  }
  // In mesh-only mode, also compare the host-side `network-filter` on `tailscale0` whenever the
  // server's mesh node is recorded and we could inspect root network state.
  if (
    isMeshOnlyNetwork(plan.network) &&
    facts.network !== null &&
    mesh.nodes.some((n) => n.name === name)
  ) {
    const alone = !input.own || otherActiveApps(facts.apps, plan.app.name).length === 0;
    const filterPlan = meshNetworkFilterHostPlan(plan, name, facts, { alone }, "opscrew provision");
    for (const step of filterPlan.steps) {
      if (step.state !== "change") continue;
      out.push({
        area: step.id,
        title: AREA_TITLES[step.id],
        detail: networkDetail(facts, step),
        restoredByProvision: true,
      });
    }
    for (const finding of filterPlan.findings) {
      out.push({
        area: "server" as const,
        title: "What OpsCrew found",
        detail: `${finding.message} ${finding.hint}`,
        restoredByProvision: false,
      });
    }
  }
  return out;
}

/**
 * The extra server `name`'s runtime files and containers: its Compose file (as
 * `renderServerCompose` renders it now, keeping the newer pins of its committed copy), its
 * services' env files (present, deploy's, not readable by others) and its services' containers.
 */
async function extraServerFiles(
  deps: PhaseDeps,
  plan: DeployPlan,
  name: string,
  facts: HostFacts,
): Promise<HostDifference[]> {
  const compose = renderServerCompose(plan, name);
  const committed = await committedText(deps.paths.root, [compose.path]);
  const isCopy = appCopyServers(plan).includes(name);
  const copySecrets = isCopy ? copyServerEnvSecrets(name) : undefined;
  const copyEnvEntries: [string, { title: string; secret: string }][] =
    copySecrets === undefined
      ? []
      : [
          ["app.env", { title: "the app", secret: copySecrets.appEnv }],
          ...(hasWorkerDbEnv(plan) && processServices(plan, name).length > 0
            ? [
                [
                  WORKER_DB_ENV.file,
                  { title: "the workers' database", secret: copySecrets.workerDbEnv },
                ] as [string, { title: string; secret: string }],
              ]
            : []),
        ];
  const expected: ExpectedRuntimeFiles = {
    rendered: { "compose.yaml": sha256Hex(keepNewerPins(committed, compose.content)) },
    sitePath: "",
    serviceEnvFiles: Object.fromEntries([
      ...[...servicesOn(plan, name), ...replicasOn(plan, name)].map((service) => [
        `${service.name}.env`,
        { title: serviceSpec(service.kind).title, secret: serviceEnvSecret(service.name) },
      ]),
      ...copyEnvEntries,
    ]),
  };
  // Only the files the deploy writes on an extra server: its Compose file and its env files, with
  // a copy's app.env.previous (the values its rollback puts back).
  const wanted = new Set([
    "compose.yaml",
    ...Object.keys(expected.serviceEnvFiles),
    ...(isCopy ? ["app.env.previous"] : []),
  ]);
  const own = { ...facts, runtimeFiles: facts.runtimeFiles.filter((f) => wanted.has(f.name)) };
  const deployed = plan.deployment.firstDeployAt !== undefined;
  const app = plan.app.name;
  return [
    ...runtimeFileDetails(own, app, expected, deployed, plan).map((detail) => ({
      area: "app" as const,
      title: "OpsCrew's runtime files of the app",
      detail,
      restoredByProvision: false,
    })),
    ...containerDifferences(
      plan,
      facts.containers.filter((container) => container.project === app),
      deployed,
      name,
    ),
  ];
}

/**
 * How each of the app's servers differs from what OpsCrew sets up, for a plan with a private
 * network: every server's `network` and `network-filter` steps (inspected read-only, as root the
 * way the host adapter becomes root, through Docker on the servers OpsCrew created), and each
 * extra server's Compose file, env files and containers. With extra servers each difference's
 * title names its server. A server OpsCrew cannot reach adds a note to `notes` and the rest of
 * the report stands. None without a network.
 */
/**
 * True when `facts` reports live WireGuard peers for `name` that have no preshared key loaded and
 * have no preshared key recorded locally (a pre-PSK legacy deployment).
 */
function hasLegacyPeersWithoutPsk(
  plan: DeployPlan,
  name: string,
  facts: HostFacts,
  presharedKeys: Readonly<Record<string, string>>,
): boolean {
  const network = plan.network;
  const member = network?.members.find((m) => m.name === name);
  if (network === undefined || member === undefined || facts.network === null) return false;
  const held = facts.network.interfaces.find((item) => item.name === networkInterface(member));
  if (held === undefined || held.presharedPeers === undefined) return false;
  const livePeers = new Set(held.peers);
  const loadedPsk = new Set(held.presharedPeers);
  const recorded = peerPresharedKeys(plan, name, presharedKeys);
  const plannedPeers = [
    ...network.members.filter((m) => m.name !== name),
    ...(hasPublicAddress(plan, name) ? network.devices : []),
  ];
  return plannedPeers.some(
    (peer) =>
      livePeers.has(peer.publicKey) && !loadedPsk.has(peer.publicKey) && !(peer.name in recorded),
  );
}

export async function serversDrift(
  deps: PhaseDeps,
  plan: DeployPlan,
  notes: string[],
  options: ServersDriftOptions = {},
): Promise<HostDifference[]> {
  if (plan.network === undefined) return [];
  const inspect = options.inspect ?? inspectHost;
  const hasWireGuard = plan.network.members.length > 0;
  let endpoints: Record<string, string> = {};
  let presharedKeys: Record<string, string> = {};
  if (hasWireGuard) {
    try {
      endpoints = await publicEndpoints(deps, plan);
    } catch (error) {
      if (!isUserFacingError(error)) throw error;
      notes.push(`OpsCrew could not compare the app's servers. ${errorText(error)}`);
      return [];
    }
    presharedKeys =
      (await readValidJson(generatedValuesFile(deps), GeneratedValuesSchema))
        ?.networkPresharedKeys ?? {};
  }
  const differences: HostDifference[] = [];
  let legacyWithoutPsk = false;
  for (const name of appServers(plan)) {
    try {
      const shell = await serverShell(deps, plan, name, options.services ?? {});
      deps.reporter.step(`Comparing server ${name} with what OpsCrew set up`);
      const own = shell.login.own;
      const facts = await inspect(shell.remote, own ? {} : { rootImage: IMAGES.caddy.ref });
      const sshPort = networkSshPort(facts, shell.login.port);
      if ((hasWireGuard || isMeshOnlyNetwork(plan.network)) && facts.network === null) {
        notes.push(
          hasWireGuard
            ? `OpsCrew could not read the private network's state on server ${name} (its login does not become root without a password), so its WireGuard interface and filter were not compared.`
            : `OpsCrew could not read the private network's state on server ${name} (its login does not become root without a password), so its tailscale0 filter was not compared.`,
        );
      }
      if (hasWireGuard && hasLegacyPeersWithoutPsk(plan, name, facts, presharedKeys)) {
        legacyWithoutPsk = true;
      }
      const found = [
        ...(hasWireGuard && facts.network !== null
          ? networkDifferences(plan, name, facts, {
              endpoints,
              presharedKeys,
              sshPort,
              own,
            })
          : []),
        ...meshDifferences(plan, name, facts, { sshPort, own }),
        ...(name === APP_SERVER ? [] : await extraServerFiles(deps, plan, name, facts)),
        ...(plan.servers?.some((s) => s.name === name && s.storage !== undefined)
          ? storageHostDrift(
              plan,
              name,
              await (options.inspectDataVolume ?? inspectDataVolume)(
                shell.remote,
                storageFolder(plan, name)?.root ?? STORAGE_MOUNT,
              ),
            ).map((item) => ({
              area: "data-volume" as const,
              title: `Storage volume (${item.kind})`,
              detail: `${item.message} ${item.fix}`,
              restoredByProvision: true,
            }))
          : []),
      ];
      differences.push(...namedDifferences(plan, name, found));
    } catch (error) {
      if (!isUserFacingError(error) || error instanceof HostKeyStop) throw error;
      notes.push(`OpsCrew could not compare server ${name}. ${errorText(error)}`);
    }
  }
  if (legacyWithoutPsk) {
    notes.push(
      "Some WireGuard peers on the private network have no preshared key yet (post-quantum hardening). Run `opscrew rotate network` to generate and install per-peer preshared keys.",
    );
  }
  return differences;
}
