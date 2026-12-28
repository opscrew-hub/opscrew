/**
 * `secure` across an app's servers (feature 018, US2, US5, FR-1811, FR-1817): each extra server
 * checked as the app's is, each service published on a private address held to that address and
 * the network's filter, and the grants and public SSH's state listed. Every result about a server
 * names it, and never its address (the report is committed). Read-only.
 */

import { probePrivilege } from "@opscrew/connector-ssh-host";
import type { CheckResult, RemoteExec } from "@opscrew/contracts";
import { errorText, isUserFacingError, listText, upperFirst } from "@opscrew/core";
import {
  createsServers,
  IMAGES,
  NATIVE_GAME_LOOPBACK,
  nativeLocalServices,
  publishedOnNetwork,
  publishedPages,
} from "@opscrew/iac-templates";
import {
  APP_SERVER,
  adminPortsOf,
  allPublicPortsOf,
  type DeployPlan,
  networkInterface,
  poolerName,
  postgresPooler,
} from "@opscrew/plan-schema";
import {
  cloudHostChecks,
  type HostCheck,
  type OwnServerHardening,
  ownServerHostChecks,
  probePorts,
  probeSshPasswordAuth,
  runHostChecks,
  type TcpConnect,
} from "@opscrew/secops";
import type { PhaseDeps } from "../context";
import { networkFilterRules, type serverNetworkInputs } from "../network";
import { providerProfile } from "../providers";

import { checkResult } from "../shared";
import { lastServerSetup } from "../shared/host-plan";
import { type ServerLogin, serverLogin } from "../shared/server-address";
import { extraServers } from "../shared/servers";
import { grantWords, pageWords, serviceWords } from "../status/network";
import { readPublishedPorts, serverShell } from "../status/servers";
import { storageServerSecurityChecks } from "../storage-server/status";
import { ownServerHardening } from "./own";
import { serverFirewallCheck } from "./server-firewall";
import { serverServiceChecks, servicePorts } from "./services";

/** mailcow manages the server's firewall rules itself and does not work beside ufw (103). */
function besideMailcow(check: HostCheck): HostCheck {
  if (check.id !== "ufw") return check;
  const title = "ufw is off beside mailcow";
  return {
    ...check,
    title,
    evaluate: (result) =>
      result.exitCode === 0
        ? checkResult(
            check.id,
            title,
            check.severity,
            "fail",
            "ufw is on, and mailcow does not work beside it.",
            {
              remediation:
                "Turn it off on the server with `sudo ufw disable`; a firewall of your provider can stay.",
            },
          )
        : checkResult(
            check.id,
            title,
            check.severity,
            "pass",
            "ufw is off: mailcow manages the server's firewall rules itself.",
          ),
  };
}

/**
 * `secure`'s host checks on server `server` of `plan`: the hardening checks (on a server the user
 * owns, with what its last setup accepts, `hardening`), on a server whose provider has no cloud
 * firewall its own firewall's (held to `httpAllowedCidrs`, the plan's web networks from
 * `plannedWebSources`, on the app's server), then those of the services it runs; on a preview
 * server those are checked per preview instead (`previewServiceChecks`).
 */
export function hostChecksFor(
  plan: DeployPlan,
  server: string,
  hardening: OwnServerHardening | undefined,
  httpAllowedCidrs?: readonly string[],
): HostCheck[] {
  const firewall =
    hardening === undefined ? serverFirewallCheck(plan, server, httpAllowedCidrs) : undefined;
  const publicTcpPorts =
    server === APP_SERVER
      ? allPublicPortsOf(plan)
          .filter((entry) => entry.protocol === "tcp")
          .map((entry) => entry.port)
      : [];
  const hardeningChecks =
    hardening === undefined
      ? cloudHostChecks(publicTcpPorts)
      : ownServerHostChecks(
          publicTcpPorts.length > 0 ? { ...hardening, publicTcpPorts } : hardening,
        );
  return [
    ...(plan.mailServer === undefined ? hardeningChecks : hardeningChecks.map(besideMailcow)),
    ...(firewall === undefined ? [] : [firewall]),
    ...(plan.environment?.previews === undefined ? serverServiceChecks(plan, server) : []),
  ];
}

/**
 * Reads the rules of the network's filter (`OPSCREW-<if>`) on a server as root the way
 * `privilege` says, each port with its admitted sources; undefined when the chain is missing.
 */
export type NetworkFilterReader = (
  remote: RemoteExec,
  iface: string,
  privilege: "root" | "sudo" | "docker",
  rootImage?: string,
) => Promise<{ port: number; sources: string[] }[] | undefined>;

/** What the checks of {@link serverSecurityChecks} take: fakes in tests. */
export interface ServerSecurityOptions {
  /** The shell on a server by its address (default `serverRemote`). */
  remote?: (host: string) => RemoteExec;
  /**
   * False when the app's server's checks were skipped (the deploy key is not on this computer):
   * the extra servers' host checks are skipped too, and only the outside probes run.
   */
  hostChecks: boolean;
  /** The app's server's shell, when the app's checks reached it. */
  appRemote?: RemoteExec;
  /** Reads the network's filter (ssh-host's `readNetworkFilter`, or a fake in tests). */
  readNetworkFilter: NetworkFilterReader;
  connect: TcpConnect;
  timeoutMs: number;
}

/** `check` about the extra server `server`: its id, title and message name it, its target too. */
function onExtraServer(check: CheckResult, server: string): CheckResult {
  return {
    ...check,
    id: `server-${server}-${check.id}`,
    title: `Server ${server}: ${check.title}`,
    message: `On server ${server}: ${check.message}`,
    target: `server ${server}`,
  };
}

/**
 * The hardening checks and outside probes of each extra server, as the app's server gets them: its
 * host checks over its shell (as `deploy` on a server OpsCrew created, through the recorded admin
 * login on the user's own), then, from this computer, that no web port and no sensitive or service
 * port answers (an extra server serves no web traffic), and that SSH refuses passwords. `hosts` are
 * the addresses the checks reached, which the committed report must not contain.
 */
export async function extraServerChecks(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: ServerSecurityOptions,
): Promise<{
  hostChecks: CheckResult[];
  probes: CheckResult[];
  hosts: { server: string; host: string }[];
}> {
  const hostChecks: CheckResult[] = [];
  const probes: CheckResult[] = [];
  const hosts: { server: string; host: string }[] = [];
  for (const server of extraServers(plan)) {
    let login: ServerLogin;
    let hardening: OwnServerHardening | undefined;
    try {
      login = await serverLogin(deps, plan, server);
      // An extra own server's SSH ports and password choice, from its own last setup plan.
      hardening = login.own
        ? ownServerHardening(await lastServerSetup(deps, server), login)
        : undefined;
      if (options.hostChecks) {
        const shell = await serverShell(deps, plan, server, options);
        deps.reporter.step(`Checking server ${server}'s hardening over SSH`);
        const results = await runHostChecks(shell.docker, hostChecksFor(plan, server, hardening));
        hostChecks.push(...results.map((check) => onExtraServer(check, server)));
        const storageChecks = await storageServerSecurityChecks(plan, server, shell.docker);
        hostChecks.push(...storageChecks);
      }
    } catch (error) {
      if (!isUserFacingError(error)) throw error;
      hostChecks.push(
        checkResult(
          `server-${server}-reachable`,
          `Server ${server} can be checked`,
          "high",
          "fail",
          `OpsCrew could not reach server ${server}. ${errorText(error)}`,
          { target: `server ${server}` },
        ),
      );
      continue;
    }
    hosts.push({ server, host: login.host });
    deps.reporter.step(`Probing server ${server} from outside`);
    const serverSpec = plan.servers?.find((s) => s.name === server);
    const target = serverSpec?.target;
    const isStorageServer = serverSpec?.storage !== undefined;
    const providerName =
      target === undefined || target.provider === "own"
        ? "ufw"
        : providerProfile(target.provider).displayName;
    const outside = [
      ...(await probePorts(login.host, {
        // The sensitive ports, the server's services' and the web's (except a storage server,
        // whose Caddy serves https://<hostname> on 80 and 443).
        services: isStorageServer
          ? { ...servicePorts(plan, server) }
          : { ...servicePorts(plan, server), 80: "HTTP", 443: "HTTPS" },
        connect: options.connect,
        timeoutMs: options.timeoutMs,
        providerName,
      })),
      await probeSshPasswordAuth(login.host, {
        runner: deps.runner,
        knownHostsFile: deps.paths.files.knownHosts,
        port: login.port,
        ...(hardening !== undefined ? { passwordsKept: hardening.passwordsKept } : {}),
      }),
    ];
    probes.push(...outside.map((check) => onExtraServer(check, server)));
  }
  return { hostChecks, probes, hosts };
}

/**
 * What `secure` says of the servers autoscaling creates (feature 100, `poolMode: "on-demand"`): it
 * doesn't look at them, and why. Nothing for a plan without such a pool.
 */
export function onDemandServersNote(plan: Pick<DeployPlan, "scaling">): CheckResult[] {
  if (!createsServers(plan)) return [];
  return [
    checkResult(
      "servers-on-demand",
      "Servers on demand",
      "info",
      "skip",
      "`opscrew secure` doesn't look at the servers autoscaling creates: they come and go with the load, hold no data, and autoscaling deletes each one and makes a new one instead. `opscrew status` shows how many run now.",
    ),
  ];
}

/** A private address with the member it is: `server app (10.200.4.1)`, `device laptop (…)`. */
export function memberName(network: NonNullable<DeployPlan["network"]>, address: string): string {
  const server = network.members.find((m) => m.address === address);
  if (server !== undefined) return `server ${server.name} (${address})`;
  const device = network.devices.find((d) => d.address === address);
  return device === undefined ? address : `device ${device.name} (${address})`;
}

/**
 * Compose service names on `APP_SERVER` that publish on `127.0.0.1` for a native LinuxGSM game
 * (#423): the pooler (`<name>-pooler`) when PgBouncer fronts PostgreSQL, else the service itself.
 */
function nativeLoopbackServiceNames(plan: DeployPlan): Set<string> {
  return new Set(
    nativeLocalServices(plan).map(({ service }) => {
      const planService = plan.services.find((s) => s.name === service);
      return planService !== undefined && postgresPooler(planService)
        ? poolerName(planService)
        : service;
    }),
  );
}

/**
 * {@link privateAddressChecks} on the server `member` of the network, for the services and admin
 * pages `expected` on its private address: its shell reads what the app's containers publish there and, as root,
 * the network's filter.
 */
async function privateAddressChecksOn(
  deps: PhaseDeps,
  plan: DeployPlan,
  member: NonNullable<DeployPlan["network"]>["members"][number],
  expected: ReturnType<typeof serverNetworkInputs>["published"],
  options: ServerSecurityOptions,
): Promise<CheckResult[]> {
  const network = plan.network as NonNullable<DeployPlan["network"]>;
  const server = member.name;
  const named = (address: string) => memberName(network, address);
  const shell =
    options.appRemote !== undefined && server === APP_SERVER
      ? { remote: options.appRemote, docker: options.appRemote }
      : await serverShell(deps, plan, server, options);
  const { remote } = shell;
  const published = await readPublishedPorts(shell.docker, plan.app.name);
  // The sources the filter should admit per port: the app's server, and the granted devices.
  const wanted = networkFilterRules(plan, server, expected);
  const privilege = await probePrivilege(remote);
  const root = privilege === "root" || privilege === "sudo" || privilege === "docker";
  const rules = root
    ? await options.readNetworkFilter(remote, networkInterface(member), privilege, IMAGES.caddy.ref)
    : undefined;
  const loopbackServices = server === APP_SERVER ? nativeLoopbackServiceNames(plan) : new Set();
  return expected.map((entry) => {
    const { page } = entry;
    const name =
      page === undefined
        ? serviceWords(plan, entry.service)
        : upperFirst(pageWords({ name: page, port: entry.port }));
    const what = `${name} on server ${server}`;
    const where = `${entry.address}:${entry.port}`;
    // A page shares its container with the app's public ports, which may answer everywhere.
    const bindings = published.filter(
      (p) => p.service === entry.service && (page === undefined || p.port === entry.port),
    );
    const allowLoopback = loopbackServices.has(entry.service);
    const elsewhere = bindings.filter(
      (p) =>
        p.address !== entry.address &&
        !(allowLoopback && p.address === NATIVE_GAME_LOOPBACK && p.port === entry.port),
    );
    const check = (status: CheckResult["status"], message: string, remediation?: string) =>
      checkResult(
        page === undefined ? `service-${entry.service}-private` : `admin-page-${page}-private`,
        `${what} answers only on the private network`,
        "critical",
        status,
        message,
        {
          target: `server ${server}`,
          ...(remediation !== undefined ? { remediation } : {}),
        },
      );
    const provision = `Run \`opscrew provision\`: it shows the host plans for server ${server} and the files that publish ${page ?? entry.service} only on ${where}.`;
    if (elsewhere.length > 0) {
      const list = listText(elsewhere.map((p) => `${p.address}:${p.port}`));
      return check(
        "fail",
        `${what} is published on ${list}, so it can be reached outside the private network.`,
        provision,
      );
    }
    if (bindings.length === 0) {
      return check(
        "warn",
        `${what} is not published on its private address ${where}, so ${server === APP_SERVER ? "the devices granted it" : "the app"} can't reach it.`,
        provision,
      );
    }
    if (!root) {
      return check(
        "warn",
        `${what} is published only on ${where}, but OpsCrew can't read the network's filter on server ${server} without root, so it was not checked.`,
        `Give the login OpsCrew uses on server ${server} passwordless sudo, then run \`opscrew secure\` again.`,
      );
    }
    const filterFix = `Run \`opscrew provision\`: it shows the network-filter host plan for server ${server}.`;
    const rule = rules?.find((r) => r.port === entry.port);
    if (rule === undefined) {
      return check(
        "fail",
        `${what} is published only on ${where}, but the network's filter has no rule for port ${entry.port}, so any address that reaches the private network can connect to it.`,
        filterFix,
      );
    }
    const sources = wanted.find((r) => r.port === entry.port)?.sources ?? [];
    const others = rule.sources.filter((source) => !sources.includes(source));
    if (others.length > 0) {
      return check(
        "fail",
        `${what} is published only on ${where}, but the network's filter also admits ${listText(others.map(named))} on port ${entry.port}.`,
        filterFix,
      );
    }
    const missing = sources.filter((source) => !rule.sources.includes(source));
    if (missing.length > 0) {
      return check(
        "warn",
        `${what} is published only on ${where}, but the network's filter does not admit ${listText(missing.map(named))}, so ${missing.length === 1 ? "it" : "they"} can't reach it.`,
        filterFix,
      );
    }
    return check(
      "pass",
      `${what} is published only on ${where}, and the network's filter admits only ${listText(sources.map(named))}.`,
    );
  });
}

/**
 * For each service published on a server's private address (`publishedOnNetwork`), that it answers
 * only there (FR-1805): its container's every published address is that address, and the
 * network's filter admits on its port exactly the app's server and the devices granted it
 * (`networkFilterRules`). The same for each granted admin page of a container (`publishedPages`,
 * 120), by its own port and with its granted devices alone. A finding for each that does not.
 */
export async function privateAddressChecks(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: ServerSecurityOptions,
): Promise<CheckResult[]> {
  const network = plan.network;
  if (network === undefined) return [];
  const checks: CheckResult[] = [];
  for (const member of network.members) {
    const server = member.name;
    const expected = [
      ...publishedOnNetwork(plan, server),
      ...(server === APP_SERVER ? publishedPages(plan) : []),
    ];
    if (expected.length === 0) continue;
    try {
      checks.push(...(await privateAddressChecksOn(deps, plan, member, expected, options)));
    } catch (error) {
      if (!isUserFacingError(error)) throw error;
      checks.push(
        checkResult(
          `server-${server}-private-ports`,
          `The services on server ${server} answer only on the private network`,
          "high",
          "warn",
          `OpsCrew could not read the ports server ${server} publishes. ${errorText(error)}`,
          { target: `server ${server}` },
        ),
      );
    }
  }
  return checks;
}

/**
 * For each supporting service on a native LinuxGSM game host (`nativeLocalServices`, #423),
 * verifies that every live port binding for that service (and its PgBouncer pooler, when enabled)
 * stays on `127.0.0.1` (or an expected private-network address) and never binds `0.0.0.0`, `::`,
 * or any other address. Runs even when no private network, device grant, or standby exists.
 */
export async function nativeLoopbackChecks(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: Pick<ServerSecurityOptions, "appRemote" | "remote">,
): Promise<CheckResult[]> {
  const local = nativeLocalServices(plan);
  if (local.length === 0) return [];
  let published: Awaited<ReturnType<typeof readPublishedPorts>>;
  try {
    const shell =
      options.appRemote !== undefined
        ? { remote: options.appRemote, docker: options.appRemote }
        : await serverShell(deps, plan, APP_SERVER, options);
    published = await readPublishedPorts(shell.docker, plan.app.name);
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    return [
      checkResult(
        "server-app-loopback-ports",
        "Supporting services on the game server answer on loopback only",
        "high",
        "warn",
        `OpsCrew could not read the ports the game server publishes. ${errorText(error)}`,
      ),
    ];
  }
  const onNetwork = publishedOnNetwork(plan, APP_SERVER);
  const expectedPrivateFor = (name: string) =>
    onNetwork
      .filter((entry) => entry.service === name)
      .map((entry) => `${entry.address}:${entry.port}`);
  return local.map(({ service, address, port }) => {
    const planService = plan.services.find((s) => s.name === service);
    const pooled = planService !== undefined && postgresPooler(planService);
    const loopbackService = pooled ? poolerName(planService) : service;
    const checkedServices = pooled ? [service, loopbackService] : [service];
    const what = serviceWords(plan, service);
    const where = `${address}:${port}`;
    const provision = `Run \`opscrew provision\` to regenerate opscrew/runtime/compose.yaml so ${service} publishes only on ${where}, then deploy again.`;
    const check = (status: CheckResult["status"], message: string, remediation?: string) =>
      checkResult(
        `service-${service}-loopback`,
        `${what} answers on loopback (${NATIVE_GAME_LOOPBACK}) only`,
        "critical",
        status,
        message,
        remediation === undefined ? {} : { remediation },
      );
    const unexpected = checkedServices.flatMap((name) => {
      const allowed = new Set([
        ...(name === loopbackService ? [where] : []),
        ...expectedPrivateFor(name),
      ]);
      return published.filter((p) => p.service === name && !allowed.has(`${p.address}:${p.port}`));
    });
    if (unexpected.length > 0) {
      const list = listText(unexpected.map((p) => `${p.address}:${p.port}`));
      return check(
        "fail",
        `${what} is published on ${list}, outside loopback (${where}).`,
        provision,
      );
    }
    const hasLoopback = published.some(
      (p) => p.service === loopbackService && p.address === address && p.port === port,
    );
    if (!hasLoopback) {
      return check(
        "warn",
        `${what} is not published on ${where}, so the game on the server can't reach it.`,
        provision,
      );
    }
    const hasPrivate = checkedServices.some((name) => expectedPrivateFor(name).length > 0);
    return check(
      "pass",
      hasPrivate
        ? `${what} is published on ${where} (loopback) and its expected private address only.`
        : `${what} is published on ${where} (loopback only).`,
    );
  });
}

/**
 * The private network's grants and public SSH's state (FR-1817, US4), listed as information: each
 * grant by device, service and access, and whether SSH answers on every server's public address.
 */
export function networkListing(plan: DeployPlan): CheckResult[] {
  const network = plan.network;
  if (network === undefined) return [];
  const grants = network.grants.map((grant) => grantWords(plan, grant));
  const pages = adminPortsOf(plan).length > 0;
  return [
    checkResult(
      "network-grants",
      pages
        ? "Device access to the app's databases, caches and admin pages"
        : "Device access to the app's databases and caches",
      "info",
      "pass",
      grants.length === 0
        ? `No device has access to a database${pages ? ", cache or admin page" : " or cache"}.`
        : `${grants.join("; ")}.`,
    ),
    checkResult(
      "public-ssh",
      "Public SSH",
      "info",
      "pass",
      network.publicSsh
        ? "SSH is open on every server's public address, as `security.sshAllowedCidrs` allows."
        : "SSH is closed on every server's public address and answers only on the private network.",
    ),
  ];
}
