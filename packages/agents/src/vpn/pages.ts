/**
 * `opscrew vpn grant` and `opscrew vpn revoke` for an admin page (feature 120, FR-12003 to
 * FR-12006): one device may open one page's port on the app's server, through the private network.
 * The page has its own login: OpsCrew makes none, and refuses while the page has no password.
 */
import { adminPageExposed, pagePasswordOf, readPagePassword } from "@opscrew/connector-ssh-host";
import { OpsCrewError } from "@opscrew/core";
import { checkAdminPagePorts, IMAGES, publishedPages } from "@opscrew/iac-templates";
import {
  type AdminPort,
  APP_SERVER,
  adminPortsOf,
  type DeployPlan,
  isMeshOnlyNetwork,
  isNativeGamePage,
  linuxGsmOf,
  type Network,
  readArtifact,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { hasPublicAddress, networkPlanInputs, networkPlanStep } from "../network";
import { requireNoNetworkBesidePreviews } from "../previews/host";
import type { NetworkServer } from "../provision/network";
import {
  applyApprovedHostPlan,
  approveAndApplyHostPlan,
  approveHostPlan,
  type HostPlanStep,
  outcomeSummary,
  withApprovals,
  writePlanIfChanged,
} from "../shared";
import {
  memberAddress,
  requireDevice,
  type VpnRevokeOptions,
  type VpnRevokeResult,
} from "./grants";
import { remainingSteps } from "./remaining-steps";
import { networkServer, requireServers, VPN_PHASE, type VpnServices } from "./servers";

/** `opscrew vpn grant <device> <page>`'s flags. */
export interface VpnPageGrantOptions {
  /** `--full`, which a page has no use for: refused. */
  full?: boolean;
  /** `--password-set`: the page's admin password is set, for a page OpsCrew can't check. */
  passwordSet?: boolean;
  /** Asks the user `question` about a page OpsCrew can't check; true goes on. */
  confirmPasswordSet?: (question: string) => Promise<boolean>;
  services?: VpnServices;
}

/** What `opscrew vpn grant` did for an admin page. */
export interface VpnPageGrantResult {
  device: string;
  page: string;
  /** What to open in the device's browser. */
  url: string;
  hostPlanHashes: string[];
  /** True when this run changed the server. */
  applied: boolean;
}

/** The plan's admin page `name`, if it lists one. */
export function adminPageNamed(plan: DeployPlan, name: string): AdminPort | undefined {
  return adminPortsOf(plan).find((page) => page.name === name);
}

function requirePage(plan: DeployPlan, name: string): AdminPort {
  const page = adminPageNamed(plan, name);
  if (page !== undefined) return page;
  throw new OpsCrewError(
    "INVALID_INPUT",
    `The plan lists no admin page named ${name}. Nothing was changed.`,
    { hint: "List it in adminPorts in opscrew/plan.yaml with its name and TCP port." },
  );
}

/** `the admin page dashboard (TCP port 8080) on server app`. */
function pageText(page: AdminPort): string {
  return `the admin page ${page.name} (TCP port ${page.port}) on server ${APP_SERVER}`;
}

/** Where the game that runs without Docker keeps `page`'s password, when OpsCrew knows it (D8). */
function knownPassword(plan: DeployPlan, page: AdminPort) {
  const game = isNativeGamePage(plan, page) ? linuxGsmOf(plan)?.serverScript : undefined;
  return game === undefined ? undefined : pagePasswordOf(game);
}

/** Where the page's first login comes from (FR-12004). */
function firstLogin(plan: DeployPlan, page: AdminPort): string {
  const known = knownPassword(plan, page);
  if (known !== undefined) {
    return `Sign in with the admin name and the ${known.key} the game keeps in serverfiles/${known.file}.`;
  }
  if (isNativeGamePage(plan, page) && linuxGsmOf(plan)?.serverScript === "sdtdserver") {
    return "Its first user is made in the game: join the server and enter createwebuser in the game's console.";
  }
  return `Sign in with ${page.companion === undefined ? "the app's" : `${page.companion}'s`} own admin login.`;
}

/** Stops when no device reaches the app's server over OpsCrew's WireGuard network (FR-12006). */
function requireNetwork(plan: DeployPlan, page: AdminPort, device: string, flag: string): Network {
  if (isMeshOnlyNetwork(plan.network)) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "An admin page opens only over OpsCrew's own WireGuard network, and this app has only a mesh. Nothing was changed.",
      {
        hint: `Put the device on OpsCrew's network beside the mesh with \`opscrew vpn add ${device}${flag}\`, then grant it ${page.name}.`,
      },
    );
  }
  if (!hasPublicAddress(plan, APP_SERVER)) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${page.name} is on the app's server, which has no public address (it is reached through a Cloudflare Tunnel), so no device reaches it. Nothing was changed.`,
      {
        hint: "An admin page opens only on a server the internet reaches: run `opscrew design` and choose public access for the server, run `opscrew provision`, then grant it.",
      },
    );
  }
  return requireDevice(plan, device, flag);
}

/** The user's word that a page OpsCrew can't check has its admin password set (FR-12005). */
async function confirmPassword(
  deps: Pick<PhaseDeps, "interactive">,
  options: VpnPageGrantOptions,
  plan: DeployPlan,
  page: AdminPort,
  command: string,
): Promise<void> {
  if (options.passwordSet === true) return;
  const hint = `${firstLogin(plan, page)} Once its admin password is set, run \`${command} --password-set\`.`;
  if (!deps.interactive) {
    throw new OpsCrewError(
      "APPROVAL_REFUSED",
      `OpsCrew can't check whether ${page.name} has an admin password, so it needs your word. Nothing was changed.`,
      { hint },
    );
  }
  const question = `Does ${page.name} have an admin password of your own, not an empty or a shipped one?`;
  if ((await options.confirmPasswordSet?.(question)) !== true) {
    throw new OpsCrewError(
      "APPROVAL_REFUSED",
      `The admin password of ${page.name} was not confirmed. Nothing was changed.`,
      { hint },
    );
  }
}

/** Stops while the game's settings on the server have no password of the user's (FR-12005, D8). */
async function requirePassword(
  deps: Pick<PhaseDeps, "audit" | "reporter">,
  server: NetworkServer,
  plan: DeployPlan,
  page: AdminPort,
  at: NonNullable<ReturnType<typeof knownPassword>>,
  command: string,
  services: VpnServices,
): Promise<void> {
  const { privilege } = server.facts;
  // Without root the network's host plan is blocked too, and says what to do.
  if (privilege !== "root" && privilege !== "sudo" && privilege !== "docker") return;
  deps.reporter.step(`Checking that ${page.name} has a password (read-only)`);
  const read = services.readPagePassword ?? readPagePassword;
  const answer = await read(server.remote, plan.app.name, at, privilege, IMAGES.caddy.ref);
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: `check whether the admin page ${page.name} has a password (read-only)`,
    phase: VPN_PHASE,
    target: `server ${server.name}`,
    decision: "allow",
    detail: answer,
  });
  if (answer === "set") return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `The admin password of ${page.name} is empty or the one the game ships with, so whoever opens the page controls the game. Nothing was changed.`,
    {
      hint: `Set ${at.key} under [${at.section}] in serverfiles/${at.file} to a password of your own (\`opscrew game settings ${at.file}\` gives OpsCrew's config edits that file, or change it on the server), restart the game, then run \`${command}\` again.`,
    },
  );
}

/** The app's server's private network host plan with `plan`'s grants, titled for the page. */
async function pageStep(
  deps: PhaseDeps,
  plan: DeployPlan,
  server: NetworkServer,
  command: string,
  text: { title: string; applying: string },
  closing = false,
): Promise<HostPlanStep> {
  const inputs = await networkPlanInputs(deps, plan);
  return {
    ...networkPlanStep(deps, plan, server, inputs, { command, phase: VPN_PHASE, closing }),
    ...text,
  };
}

/** True when `page` is a container's and `plan` publishes it on the server's private address. */
function published(plan: DeployPlan, page: AdminPort): boolean {
  return publishedPages(plan).some((entry) => entry.page === page.name);
}

/**
 * `opscrew vpn grant <device> <page>`: lets the device open the admin page `pageName`, and nothing
 * else of the network (FR-12003).
 * - The page must have a password (FR-12005): of a game OpsCrew knows, the server answers whether
 *   one is set; of any other page the user confirms it (`confirmPasswordSet`, or `passwordSet` in
 *   a script).
 * - One host plan on the app's server, which names the page and the device, is approved by its
 *   hash. The grant goes into `network.grants` once it is, before the server changes, so a run
 *   that stopped is finished by running the command again.
 * - A page in Docker is published on the server's private address by the next deploy, which the
 *   reporter says; a game's page without Docker is open at once.
 * @throws OpsCrewError before any change: no such page or device, no WireGuard network, a port a
 * service has, `full`, no password, or a firewall that doesn't keep everyone else out.
 */
export async function vpnGrantPage(
  deps: PhaseDeps,
  device: string,
  pageName: string,
  options: VpnPageGrantOptions = {},
): Promise<VpnPageGrantResult> {
  const before = await readArtifact("plan", deps.paths.files.plan);
  requireServers(before);
  const page = requirePage(before, pageName);
  const flag = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
  const command = `opscrew vpn grant ${device} ${page.name}${flag}`;
  if (options.full === true) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${page.name} is an admin page with a login of its own, so --full means nothing for it. Nothing was changed.`,
      { hint: `Run \`${command}\`.` },
    );
  }
  const network = requireNetwork(before, page, device, flag);
  checkAdminPagePorts(before);
  await requireNoNetworkBesidePreviews(deps.paths, before, command, [
    `the admin page ${page.name} for device ${device}`,
  ]);
  const known = knownPassword(before, page);
  const granted = network.grants.some((g) => g.device === device && g.service === page.name);
  if (known === undefined && !granted) {
    await confirmPassword(deps, options, before, page, command);
  }

  const services = options.services ?? {};
  const server = await networkServer(deps, before, APP_SERVER, services);
  if (known !== undefined) {
    await requirePassword(deps, server, before, page, known, command, services);
  }
  const plan: DeployPlan = granted
    ? before
    : {
        ...before,
        network: {
          ...network,
          grants: [...network.grants, { device, service: page.name, access: "admin" }],
        },
      };
  const step: HostPlanStep = {
    ...(await pageStep(deps, plan, server, command, {
      title: `Let device ${device} open ${pageText(page)}`,
      applying: `Opening ${pageText(page)} to device ${device}`,
    })),
    ...(known === undefined ? { approveCommand: `${command} --password-set` } : {}),
  };
  const approved = await approveHostPlan(deps, step);
  await writePlanIfChanged(deps, plan);
  const outcome = await applyApprovedHostPlan(deps, step, approved);
  await writePlanIfChanged(deps, withApprovals(plan, [outcome]));

  const url = `http://${memberAddress(plan, APP_SERVER)}:${page.port}`;
  deps.reporter.success(
    `Device ${device} may open the admin page ${page.name} at ${url}, with its WireGuard tunnel on. Only the devices you grant reach it.`,
  );
  // Published before this device's grant, so a re-run after a stop still says so.
  const others = network.grants.filter((g) => g.device !== device || g.service !== page.name);
  const without: DeployPlan = { ...before, network: { ...network, grants: others } };
  const next = await remainingSteps(
    deps,
    plan,
    server,
    {
      device,
      name: page.name,
      use: `open ${page.name}`,
      restart: "the app's container that serves the page, so the app may not answer for a moment",
      publishing: published(plan, page) && !published(without, page),
    },
    flag,
  );
  if (next !== undefined) deps.reporter.info(next);
  deps.reporter.info(
    `The browser says "not secure" because the address is plain HTTP; the VPN encrypts it all the way to the server.`,
  );
  deps.reporter.info(`OpsCrew made no login for this page. ${firstLogin(plan, page)}`);
  return { device, page: page.name, url, ...outcomeSummary([outcome]) };
}

/**
 * `opscrew vpn revoke <device> <page>`: the reverse of {@link vpnGrantPage}. The app's server's
 * host plan stops admitting the device to the page's port, approved by its hash, and then the
 * grant leaves `network.grants`. A page in Docker that no device may open any more is taken off
 * the server's private address by the next deploy, which the reporter says. A native game's page
 * the server's firewall leaves open is closed all the same, with a warning that says why.
 * @throws OpsCrewError before any change when the device may not open the page.
 */
export async function vpnRevokePage(
  deps: PhaseDeps,
  device: string,
  pageName: string,
  options: VpnRevokeOptions = {},
): Promise<VpnRevokeResult> {
  const before = await readArtifact("plan", deps.paths.files.plan);
  requireServers(before);
  const page = requirePage(before, pageName);
  const flag = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
  const command = `opscrew vpn revoke ${device} ${page.name}${flag}`;
  const network = before.network;
  const grant = network?.grants.find((g) => g.device === device && g.service === page.name);
  if (network === undefined || grant === undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Device ${device} may not open the admin page ${page.name}. Nothing was changed.`,
      { hint: `\`opscrew status${flag}\` lists the app's grants.` },
    );
  }
  const plan: DeployPlan = {
    ...before,
    network: { ...network, grants: network.grants.filter((g) => g !== grant) },
  };
  const server = await networkServer(deps, plan, APP_SERVER, options.services ?? {});
  const step = await pageStep(
    deps,
    plan,
    server,
    command,
    {
      title: `Close ${pageText(page)} to device ${device}`,
      applying: `Closing ${pageText(page)} to device ${device}`,
    },
    true,
  );
  // The server's own word that ufw is off, where inspection can't see it; shown as a warning.
  let noted = false;
  const outcome = await approveAndApplyHostPlan(deps, {
    ...step,
    apply: async (remote, hostPlan, applyOptions) => {
      const result = await step.apply(remote, hostPlan, applyOptions);
      noted = (result.notes ?? []).length > 0;
      return result;
    },
  });
  await writePlanIfChanged(deps, withApprovals(plan, [outcome]));
  const exposed = isNativeGamePage(before, page)
    ? adminPageExposed(server.facts, page, command)
    : undefined;
  if (exposed === undefined && !noted) {
    deps.reporter.success(`Device ${device} may no longer open the admin page ${page.name}.`);
  } else {
    deps.reporter.warn(
      `OpsCrew's own firewall rule for device ${device} is gone, but the admin page ${page.name} may still be open to it and to others.${exposed === undefined ? "" : ` ${exposed.message} ${exposed.hint}`}`,
    );
  }
  deps.reporter.info(
    `A connection it already has open goes on until it closes. \`opscrew vpn remove ${device}${flag}\` takes the device off the network and ends it at once.`,
  );
  if (published(before, page) && !published(plan, page)) {
    deps.reporter.info(
      `No device may open ${page.name} now. Run \`opscrew provision${flag}\`: it opens the pull request whose deploy takes it off the server's private address.`,
    );
  }
  return { device, service: page.name, ...outcomeSummary([outcome]) };
}
