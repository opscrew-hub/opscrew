/**
 * `opscrew vpn grant` and `opscrew vpn revoke` (feature 018, US5, FR-1817, FR-1818): a device's own
 * login to one of the app's databases or caches, reached on the service's private address through
 * the app's private network, never the app's own login (research R6a).
 */
import { createHash } from "node:crypto";
import { posix } from "node:path";
import { type GrantParams, GrantParamsSchema, planGrant } from "@opscrew/connector-ssh-host";
import { listText, OpsCrewError } from "@opscrew/core";
import { gitPlatformByCicdProvider } from "@opscrew/git-platforms";
import { hasLogin, publishedOnNetwork, serviceSpec } from "@opscrew/iac-templates";
import {
  CICD_HOSTS,
  type DeployPlan,
  GRANTABLE_KINDS,
  type Network,
  networkMemberAddress,
  type PlanService,
  REDIS_PROTOCOL_KINDS,
  readArtifact,
  releasedByUser,
  serverOfService,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { hasPublicAddress } from "../network";
import { requireNoNetworkBesidePreviews } from "../previews/host";
import { applyNetworkPlans, type NetworkServer } from "../provision/network";
import {
  approveAndApplyHostPlan,
  type HostPlanOutcome,
  outcomeSummary,
  randomPassword,
  readValidJson,
  withApprovals,
  writePlanIfChanged,
} from "../shared";
import {
  GeneratedValuesSchema,
  generatedValuesFile,
  recordGeneratedEntries,
} from "../shared/app-secrets";
import { removeLoginFile, type VpnLoginFile, writeLoginFile } from "./login-file";
import { remainingSteps } from "./remaining-steps";
import { networkServer, requireServers, VPN_PHASE, type VpnServices } from "./servers";

/** A login's access; an admin page's grant has none (`./pages`). */
type Access = Exclude<Network["grants"][number]["access"], "admin">;

/** `opscrew vpn grant <device> <service>`'s flags. */
export interface VpnGrantOptions {
  /** `--full`: read and write access to all of the app's data; read-only otherwise. */
  full?: boolean;
  /** `--yes-full-access`: full access confirmed without a question (a script needs it). */
  yesFullAccess?: boolean;
  /** Asks the user `question` after full access's warning (the CLI's prompt); true goes on. */
  confirmFull?: (question: string) => Promise<boolean>;
  /** `--login-file`: write the read-only login to a file only the user can read (#736). */
  loginFile?: boolean;
  services?: VpnServices;
}

/** How the device signs in with its login. It holds the password: print it once, never log it. */
export interface VpnConnection {
  /** The client's command line, which asks for the password: `psql`, `mysql`, `mongosh` or `redis-cli`. */
  client: string;
  password: string;
  /** The URL with the password, for a graphical client such as DBeaver. */
  url: string;
}

/** What `opscrew vpn grant` did. */
export interface VpnGrantResult {
  device: string;
  service: string;
  access: Access;
  /** The service's private address on the app's network. */
  address: string;
  port: number;
  connection: VpnConnection;
  /** With `loginFile`: the file with the login, and its command. Print these, not `connection`. */
  loginFile?: VpnLoginFile;
  /** The hashes of the host plans shown, on the service's server. */
  hostPlanHashes: string[];
  /** True when this run changed the server. */
  applied: boolean;
}

/** `opscrew vpn revoke <device> <service>`'s options. */
export interface VpnRevokeOptions {
  services?: VpnServices;
}

/** What `opscrew vpn revoke` did. */
export interface VpnRevokeResult {
  device: string;
  service: string;
  hostPlanHashes: string[];
  applied: boolean;
}

const GRANTABLE: ReadonlySet<string> = new Set(GRANTABLE_KINDS);
const DECLARED: ReadonlySet<string> = new Set(REDIS_PROTOCOL_KINDS);

/** True for Valkey, Redis and Dragonfly, whose device logins the service's environment declares. */
export function declared(service: Pick<PlanService, "kind">): boolean {
  return DECLARED.has(service.kind);
}

/** The grant's entry in the generated values' `grants`. */
export function passwordKey(device: string, service: string): string {
  return `${device}/${service}`;
}

/** The private address of the server `server` on the app's network (WireGuard or mesh tailnet). */
export function memberAddress(plan: DeployPlan, server: string): string {
  return networkMemberAddress(plan.network, server) ?? "";
}

/** The network, when `device` is on it. */
export function requireDevice(plan: DeployPlan, device: string, flag: string): Network {
  const network = plan.network;
  if (network?.devices.some((d) => d.name === device) === true) return network;
  throw new OpsCrewError(
    "INVALID_INPUT",
    `Device ${device} is not on the app's private network. Nothing was changed.`,
    { hint: `Add it first with \`opscrew vpn add ${device}${flag}\`, then grant it access.` },
  );
}

/** The enabled service `name`, when a device can have a login of its own to it (FR-1818). */
function grantableService(plan: DeployPlan, name: string): PlanService {
  const grantable = plan.services.filter((s) => s.enabled && GRANTABLE.has(s.kind));
  const hint =
    grantable.length > 0
      ? `Grant ${listText(grantable.map((s) => s.name))} instead.`
      : "The app has no database or cache a device can be given a login to.";
  const service = plan.services.find((s) => s.enabled && s.name === name);
  if (service === undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The app runs no service named ${name}. Nothing was changed.`,
      { hint },
    );
  }
  if (!GRANTABLE.has(service.kind)) {
    const spec = serviceSpec(service.kind);
    const why = !hasLogin(service)
      ? "it has no login: only the app's servers reach it, through the private network"
      : `its one login is the app's: a device can have a login of its own only to ${listText(GRANTABLE_KINDS.map((k) => serviceSpec(k).title))}`;
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${name} is a ${spec.title} service, and ${why}. Nothing was changed.`,
      { hint },
    );
  }
  return service;
}

/**
 * Stops when the device's name is a login a database or the app already uses (the `grant` step's
 * reserved logins). The plan already refuses `default`, Valkey's, Redis's and Dragonfly's own.
 */
function requireOwnLogin(service: PlanService, device: string): void {
  if (declared(service) || GrantParamsSchema.shape.login.safeParse(device).success) return;
  throw new OpsCrewError(
    "INVALID_INPUT",
    `Device ${device} can't have a login of its own to ${service.name}: "${device}" is a login ${serviceSpec(service.kind).title} or the app already uses. Nothing was changed.`,
    {
      hint: "Add the device again under another name (`opscrew vpn add <name>`), grant that one, and remove this one.",
    },
  );
}

/** Stops when no device reaches the service's server: the app's server behind a Cloudflare Tunnel. */
function requireReachable(plan: DeployPlan, server: string, service: string): void {
  if (hasPublicAddress(plan, server)) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${service} runs on the app's server, which has no public address (it is reached through a Cloudflare Tunnel), so no device reaches it. Nothing was changed.`,
    {
      hint: "Devices reach services on servers the internet reaches: place it on a server of its own (`services[].server` in opscrew/plan.yaml), run `opscrew design` and `opscrew provision`, then grant it.",
    },
  );
}

/** Full access's warning, then the user's confirmation: the question, or `--yes-full-access`. */
async function confirmFullAccess(
  deps: Pick<PhaseDeps, "reporter" | "interactive">,
  options: VpnGrantOptions,
  device: string,
  service: PlanService,
  command: string,
): Promise<void> {
  deps.reporter.warn(
    `Full access lets device ${device} change and delete the app's production data in ${service.name} (all of the app's data, never control of the ${serviceSpec(service.kind).title} server), and so can anyone who holds the device. Read-only access is enough to look at the data.`,
  );
  if (options.yesFullAccess === true) return;
  const readOnly = command.replace(" --full", "");
  if (!deps.interactive) {
    throw new OpsCrewError(
      "APPROVAL_REFUSED",
      `Full access to ${service.name} needs your confirmation. Nothing was changed.`,
      {
        hint: `To give it, run \`${command} --yes-full-access\`; for read-only access, run \`${readOnly}\`.`,
      },
    );
  }
  const question = `Give device ${device} full access to ${service.name}?`;
  if ((await options.confirmFull?.(question)) !== true) {
    throw new OpsCrewError(
      "APPROVAL_REFUSED",
      `Full access to ${service.name} was not confirmed. Nothing was changed.`,
      { hint: `For read-only access, run \`${readOnly}\`.` },
    );
  }
}

/**
 * The `grant` host plan on the service's server (`planGrant`), shown, approved by its hash and
 * applied: the login made, updated or (with `remove`) removed. The password goes to the server
 * only on apply, as `grantPassword`. `rewrite` (a password new on this computer) makes the step
 * set it even when the server has the login as planned. `title` is its approval's, when not the
 * grant's own (a rotation's new password).
 */
export function applyGrantPlan(
  deps: PhaseDeps,
  server: NetworkServer,
  plan: DeployPlan,
  grant: GrantParams,
  command: string,
  options: { password?: string; rewrite?: boolean; title?: string } = {},
): Promise<HostPlanOutcome> {
  const { password, rewrite = false, title } = options;
  const hostPlan = planGrant(
    server.facts,
    { app: plan.app.name, grant, secretsChanged: rewrite },
    command,
  );
  const login = `device ${grant.login}'s login`;
  return approveAndApplyHostPlan(deps, {
    plan: hostPlan,
    remote: server.remote,
    apply: server.apply,
    verifyLogin: server.verifyLogin,
    title:
      title ??
      (grant.remove
        ? `Remove ${login} from ${grant.service} on server ${server.name}`
        : `Give ${login} ${grant.access} access to ${grant.service} on server ${server.name}`),
    server: `server ${server.name}`,
    planOf: `server ${server.name}`,
    upToDate: `${login} on ${grant.service} is as planned; nothing on server ${server.name} changes.`,
    command,
    phase: VPN_PHASE,
    secrets: async () => (password === undefined ? {} : { grantPassword: password }),
    applying: grant.remove
      ? `Removing ${login} from ${grant.service}`
      : `Setting up ${login} on ${grant.service}`,
  });
}

/**
 * The client line (which asks for the password) and the URL with it, for `login` on `service` at
 * `host:port`; MongoDB's logins live in `admin` (`authSource=admin`).
 */
export function connection(
  service: PlanService,
  login: string,
  password: string,
  host: string,
  port: number,
): VpnConnection {
  switch (service.kind) {
    case "postgres": {
      const url = (user: string) => `postgresql://${user}@${host}:${port}/app`;
      return { client: `psql "${url(login)}"`, password, url: url(`${login}:${password}`) };
    }
    case "mysql":
    case "mariadb":
      return {
        client: `mysql -h ${host} -P ${port} -u ${login} -p app`,
        password,
        url: `mysql://${login}:${password}@${host}:${port}/app`,
      };
    case "mongodb": {
      const url = (user: string) =>
        `mongodb://${user}@${host}:${port}/app?authSource=admin&directConnection=true`;
      return { client: `mongosh "${url(login)}"`, password, url: url(`${login}:${password}`) };
    }
    default:
      return {
        client: `redis-cli -h ${host} -p ${port} --user ${login} --askpass`,
        password,
        url: `redis://${login}:${password}@${host}:${port}`,
      };
  }
}

/** True when the service is published on its server's private address in `plan`. */
function published(plan: DeployPlan, server: string, service: string): boolean {
  return publishedOnNetwork(plan, server).some((entry) => entry.service === service);
}

/**
 * What the next `opscrew provision` and its deploy must still do after a device's login to
 * `service` was removed, said as a step to run (nothing when the host plans did it all): store a
 * Valkey, Redis or Dragonfly service's environment, and, with `unpublishing`, take the service off
 * its server's private address.
 */
function revokeStep(
  plan: DeployPlan,
  service: PlanService,
  unpublishing: boolean,
  flag: string,
): string | undefined {
  const git = gitPlatformByCicdProvider(plan.cicd.provider);
  const parts = [
    ...(declared(service)
      ? [`stores ${service.name}'s settings in ${git.displayName} without the device's login`]
      : []),
    ...(unpublishing
      ? [
          `opens the ${git.texts.changeRequestNoun} whose ${releasedByUser(plan) ? "release" : "deploy"} stops publishing ${service.name} on its server's private address`,
        ]
      : []),
  ];
  if (parts.length === 0) return undefined;
  const when = unpublishing
    ? releasedByUser(plan)
      ? `once it is merged and you have run \`opscrew release${flag}\``
      : "once that deploy has run"
    : releasedByUser(plan)
      ? `once you run \`opscrew release --again${flag}\``
      : `from the next deploy (run ${posix.basename(plan.cicd.workflowPath)} in ${CICD_HOSTS[plan.cicd.provider].pipeline} to deploy now)`;
  return `Run \`opscrew provision${flag}\`: it ${listText(parts)}. The change takes effect ${when}.`;
}

/**
 * `opscrew vpn grant <device> <service> [--full]`: gives the device its own login to one of the
 * app's databases or caches (FR-1817), read-only or, with `full`, all of the app's data (never
 * control of the server) after a warning and the user's confirmation (`confirmFull`, or
 * `yesFullAccess` in a script).
 * - The login's password is generated once (16 to 128 letters and digits) and kept only in the
 *   generated values' `grants` (`<device>/<service>`); the grant goes into `network.grants` before
 *   any host plan, so a run whose plans were refused is finished with `--approve` and the hashes.
 * - On the service's server: for Postgres, MySQL, MariaDB and MongoDB the `grant` host plan makes
 *   the login, then the private network's host plan admits the device to the service's port
 *   (`applyNetworkPlans`), each shown and approved by its own hash.
 * - Valkey, Redis and Dragonfly declare the login in the service's environment
 *   (`OPSCREW_ACL_USERS`, which provision stores), and a service not yet published on its server's
 *   private address is published by the deploy of provision's pull request. The reporter lists the
 *   steps left, their keys and the service's restart, and the firewall's port while it is closed
 *   ({@link remainingSteps}).
 * - Returns the connection details for the private address and the device's own login, which the
 *   caller prints once; with `loginFile` the read-only login is also in a file ({@link writeLoginFile}).
 * @throws OpsCrewError before any change: a service of another kind (FR-1818), an unknown service
 * or device, a device named like a login the engine uses, a service no device reaches, or full
 * access not confirmed.
 */
export async function vpnGrant(
  deps: PhaseDeps,
  device: string,
  serviceName: string,
  options: VpnGrantOptions = {},
): Promise<VpnGrantResult> {
  const before = await readArtifact("plan", deps.paths.files.plan);
  requireServers(before);
  const flag = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
  const access: Access = options.full === true ? "full" : "read-only";
  // Running it again with `--approve` must plan the same.
  const command = `opscrew vpn grant ${device} ${serviceName}${flag}${access === "full" ? " --full" : ""}${options.loginFile === true ? " --login-file" : ""}`;
  if (options.loginFile === true && access === "full") {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "--login-file writes only a read-only login, so it does not go with --full. Nothing was changed.",
      { hint: `Run \`${command.replace(" --full", "")}\` for a read-only login in a file.` },
    );
  }
  const network = requireDevice(before, device, flag);
  const service = grantableService(before, serviceName);
  requireOwnLogin(service, device);
  const server = serverOfService(before, service.name);
  requireReachable(before, server, service.name);
  // Never beside previews another environment runs on this server: they would reach the service.
  await requireNoNetworkBesidePreviews(deps.paths, before, command, [
    `${service.name} for device ${device}`,
  ]);
  const existing = network.grants.find((g) => g.device === device && g.service === service.name);
  // A grant already made with full access was confirmed then.
  if (access === "full" && existing?.access !== "full") {
    await confirmFullAccess(deps, options, device, service, command);
  }
  // Looked at first: a login that can't change the server stops before anything is written here.
  const target = await networkServer(deps, before, server, options.services ?? {});
  // A file written for a read-only login must never give full access.
  if (access === "full") await removeLoginFile(deps, device, service.name, flag);

  const key = passwordKey(device, service.name);
  // Such a login changes only with a deploy, and until then its password still gives full access:
  // the read-only login gets a new one, which works only once that deploy has run.
  const narrowed = declared(service) && access === "read-only" && existing?.access === "full";
  const kept = narrowed
    ? undefined
    : (await readValidJson(generatedValuesFile(deps), GeneratedValuesSchema))?.grants?.[key];
  const password = kept ?? randomPassword(32);
  deps.redactor.addLiteral(password, "grant-password");
  // A new password is kept once the grant's step has set it, so a run whose plan was refused or
  // failed plans the same again; a declared login reads it from the generated values.
  const keep = () => recordGeneratedEntries(deps, "grants", { [key]: password });
  if (kept === undefined && declared(service)) await keep();
  const grant = { device, service: service.name, access };
  const grants =
    existing === undefined
      ? [...network.grants, grant]
      : network.grants.map((g) => (g === existing ? grant : g));
  let plan: DeployPlan = { ...before, network: { ...network, grants } };
  await writePlanIfChanged(deps, plan);

  const outcomes: HostPlanOutcome[] = [];
  if (!declared(service)) {
    const params = { service: service.name, kind: service.kind, login: device, access };
    const login = GrantParamsSchema.parse({ ...params, remove: false });
    const rewrite = kept === undefined;
    outcomes.push(await applyGrantPlan(deps, target, plan, login, command, { password, rewrite }));
    if (rewrite) await keep();
  }
  const admitted = await applyNetworkPlans(deps, {
    plan,
    servers: [target],
    command,
    phase: VPN_PHASE,
  });
  outcomes.push(...admitted.values());
  plan = withApprovals(plan, outcomes);
  await writePlanIfChanged(deps, plan);

  const address = memberAddress(plan, server);
  const { port, title } = serviceSpec(service.kind);
  deps.reporter.success(
    `Device ${device} has its own ${access} login to ${service.name} (${title}) at ${address}:${port}, through the app's private network. The app's own login stays the app's.`,
  );
  const publishes = publishedOnNetwork(plan, server).find((e) => e.service === service.name);
  // The line `aclUsers` writes for this grant: only the password's SHA-256.
  const hash = createHash("sha256").update(password).digest("hex");
  const next = await remainingSteps(
    deps,
    plan,
    target,
    {
      device,
      name: service.name,
      use:
        existing === undefined ? `sign in to ${service.name}` : `use this login to ${service.name}`,
      restart: `${service.name} (${title}) with its new settings, so the app can't reach it for a moment`,
      ...(declared(service) ? { declared: `${device}:${access}:${hash}` } : {}),
      ...(publishes === undefined ? {} : { publishes }),
    },
    flag,
  );
  if (next !== undefined) deps.reporter.info(next);
  if (narrowed) {
    deps.reporter.warn(
      `The read-only login has a new password, which works from that deploy on. Until then the old password still gives full access to ${service.name}.`,
    );
  }
  const loginFile =
    options.loginFile === true
      ? await writeLoginFile(deps.paths, service, { login: device, password, host: address, port })
      : undefined;
  if (loginFile === undefined) {
    deps.reporter.info(
      `The connection details are shown only now. The password stays on this computer, with OpsCrew's generated values (${generatedValuesFile(deps)}).`,
    );
  }
  return {
    device,
    service: service.name,
    access,
    address,
    port,
    connection: connection(service, device, password, address, port),
    ...(loginFile === undefined ? {} : { loginFile }),
    ...outcomeSummary(outcomes),
  };
}

/**
 * `opscrew vpn revoke <device> <service>`: the reverse of {@link vpnGrant}. On the service's
 * server, the private network's host plan first stops admitting the device to the service's port,
 * then for Postgres, MySQL, MariaDB and MongoDB the `grant` host plan removes its login, each
 * approved by its own hash. Then the grant leaves `network.grants`, and its password the generated
 * values. A Valkey, Redis or Dragonfly login goes with the service's environment at the next
 * deploy, and the deploy of provision's pull request takes a service no device needs any more off
 * the app server's private address: the reporter says so.
 * @throws OpsCrewError before any change when the device has no login to that service.
 */
export async function vpnRevoke(
  deps: PhaseDeps,
  device: string,
  serviceName: string,
  options: VpnRevokeOptions = {},
): Promise<VpnRevokeResult> {
  const before = await readArtifact("plan", deps.paths.files.plan);
  requireServers(before);
  const flag = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
  const command = `opscrew vpn revoke ${device} ${serviceName}${flag}`;
  const network = before.network;
  // An admin page's grant is no login (`vpnRevokePage` takes it back).
  const logins = network?.grants.filter((g) => g.device === device && g.access !== "admin") ?? [];
  const grant = logins.find((g) => g.service === serviceName);
  if (network === undefined || grant === undefined) {
    const others = logins.map((g) => g.service);
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Device ${device} has no login to ${serviceName}. Nothing was changed.`,
      {
        hint:
          others.length > 0
            ? `It has logins to ${listText(others)}.`
            : `It has no logins; \`opscrew status${flag}\` lists the app's grants.`,
      },
    );
  }
  // The plan's rules guarantee the grant names an enabled service of a grantable kind.
  const service = before.services.find((s) => s.name === grant.service) as PlanService;
  const server = serverOfService(before, service.name);
  let plan: DeployPlan = {
    ...before,
    network: { ...network, grants: network.grants.filter((g) => g !== grant) },
  };

  // Looked at first: a login that can't change the server stops before the login's file goes.
  const target = await networkServer(deps, plan, server, options.services ?? {});
  await removeLoginFile(deps, device, service.name, flag);
  const outcomes: HostPlanOutcome[] = [
    ...(
      await applyNetworkPlans(deps, {
        plan,
        servers: [target],
        command,
        phase: VPN_PHASE,
        closing: true,
      })
    ).values(),
  ];
  if (!declared(service)) {
    const params = { service: service.name, kind: service.kind, login: device };
    const login = GrantParamsSchema.parse({ ...params, access: grant.access, remove: true });
    outcomes.push(await applyGrantPlan(deps, target, plan, login, command));
  }
  plan = withApprovals(plan, outcomes);
  await writePlanIfChanged(deps, plan);
  await recordGeneratedEntries(deps, "grants", { [passwordKey(device, service.name)]: undefined });

  deps.reporter.success(
    `Device ${device}'s ${declared(service) ? "grant" : "login"} to ${service.name} is removed, and server ${server}'s filter no longer lists the device for ${service.name}.`,
  );
  const unpublished =
    published(before, server, service.name) && !published(plan, server, service.name);
  const next = revokeStep(plan, service, unpublished, flag);
  if (next !== undefined) deps.reporter.info(next);
  return {
    device,
    service: service.name,
    ...outcomeSummary(outcomes),
  };
}
