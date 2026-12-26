import {
  type HostFacts,
  inspectHost,
  inspectSwap,
  planHost,
  readableRecords,
  type SwapDeviceFact,
  tunnelOf,
} from "@opscrew/connector-ssh-host";
import type { ComputeOffer } from "@opscrew/contracts";
import { listText } from "@opscrew/core";
import { edgeProxy, IMAGES } from "@opscrew/iac-templates";
import {
  type DeployPlan,
  isCloudTarget,
  linuxGsmOf,
  readOptionalArtifact,
} from "@opscrew/plan-schema";
import { setsUpByHostPlan } from "@opscrew/providers";
import type { PhaseDeps } from "../context";
import { type FitApp, gameServerFit } from "../design/game-capacity";
import { onAppServer } from "../design/placement";
import {
  type GameHostFacts,
  type OwnServerDesignInput,
  resolveCatalog,
  type SharedServerFitInput,
} from "../design/run";
import { commandFlags } from "../environments/choice";
import {
  hostDeployLogin,
  type PreviewServer,
  previewServer,
  refusedBeforeChange,
} from "../previews/host";
import type { CloudflareApi, OwnServerServices } from "../provision";
import { readEdgeOver } from "../provision/origin-tls";
import { desiredHost, hostPlanOptions, ownTarget, ownWebSources } from "../provision/own";
import { firstAppView, hostDescription, servesWeb } from "../shares/first-app";
import { otherAppsMemory } from "../shares/guard";
import { secondAppLogin } from "../shares/login";
import { servingThere } from "../shares/serving";
import { boundHostAdapter } from "./host-plan";
import { appMemoryMb } from "./memory";
import {
  connectOwnServer,
  inspectOwnServer,
  type OwnServerDeps,
  ownServerFacts,
  SECOND_APP_ROOT_IMAGE,
} from "./own-server";
import { appServerShell } from "./server-address";
import {
  type OwnServerConnection,
  type OwnShares,
  readOwnServer,
  type ServerRecordPaths,
} from "./server-record";
import { ensureDeployKey } from "./ssh-keys";

/** Options of {@link inspectOwnServerForDesign}. */
interface DesignInspectOptions {
  hostKey?: string;
  services?: OwnServerServices;
  /** Explicit `--encrypt-data` / `--no-encrypt-data` flag from `opscrew design` (feature 081). */
  encryptData?: boolean;
}

/** What design reads a server with: a second app's login also needs the clock. */
type DesignInspectDeps = OwnServerDeps & Pick<PhaseDeps, "clock" | "audit">;

/**
 * Whether design inspects the server ({@link inspectOwnServerForDesign}) for requirements naming
 * `provider`: the user's own server, and a server OpsCrew creates (ADR 0029, D15) once provision
 * recorded its login, so design reads its home network as on any server at home.
 */
export async function designInspectsServer(
  paths: ServerRecordPaths,
  provider: string | undefined,
): Promise<boolean> {
  if (provider === "own") return true;
  return (
    provider !== undefined &&
    setsUpByHostPlan(provider) &&
    (await readOwnServer(paths)) !== undefined
  );
}

/**
 * What design needs from the user's own server: connects with the login the interview recorded
 * (confirming and pinning the host key on the first connection, see {@link connectOwnServer}) and
 * inspects the server read-only: its size, whether its CPU has AVX, the OpsCrew apps set up there
 * with their memory limits, its WireGuard interfaces and UDP ports in use (the port of the app's
 * private network there), and its board and the devices of its data (the Raspberry Pi warning).
 * For a server at home (`own.home`) it then reads the home's network in the same session, through
 * the host adapter's `detectHomeNetwork`. A preview environment on another environment's server
 * (`previews.server`) gets that server's ({@link sharedServerDesign}), and a second app on the
 * server OpsCrew created for another app (`own.shares`) that one's ({@link secondAppDesign}).
 * Design itself never connects.
 */
export async function inspectOwnServerForDesign(
  deps: DesignInspectDeps,
  options: DesignInspectOptions = {},
): Promise<OwnServerDesignInput> {
  const plan = await readOptionalArtifact("plan", deps.paths.files.plan);
  if (plan?.environment?.previews?.server !== undefined) {
    return sharedServerDesign(await previewServer(deps, plan), options);
  }
  const own = await readOwnServer(deps.paths);
  if (own?.shares !== undefined) return secondAppDesign(deps, own, own.shares, plan, options);
  const host = options.services?.host;
  deps.reporter.step("Connecting to your server to read its size (read-only)");
  const session = await connectOwnServer(deps, options);
  const inspected = await inspectOwnServer(
    session,
    host === undefined ? {} : { inspect: (shell) => host.inspect(shell) },
  );
  const { facts } = inspected;
  // A server at home: what it sees of its network, read again on every run and never persisted.
  const homeNetwork =
    session.connection.home === undefined
      ? undefined
      : await boundHostAdapter(host).detectHomeNetwork(session.remote);
  // Encryption at rest (feature 081, FR-8113): read active swap devices on the own server when
  // encryption is requested so design can refuse unencrypted swap before writing plan.yaml.
  const requirements = await readOptionalArtifact(
    "requirements",
    deps.paths.files.requirements,
  ).catch(() => undefined);
  const wantsCrypt =
    options.encryptData ??
    (plan !== undefined ? plan.dataEncryption !== undefined : requirements?.encryptData === true);
  let swap: SwapDeviceFact[] | undefined;
  if (wantsCrypt) {
    swap = await inspectSwap(session.remote, { rootImage: IMAGES.caddy.ref }).catch(
      () => undefined,
    );
  }
  return {
    facts: inspected.server,
    apps: activeApps(facts),
    avx: facts.avx,
    network: { udpPortsInUse: facts.udpPortsInUse, wireguardInterfaces: facts.wireguardInterfaces },
    board: facts.board,
    storage: facts.storage,
    gameHost: gameHostFacts(facts),
    ...(homeNetwork === undefined ? {} : { homeNetwork }),
    ...(swap === undefined ? {} : { swap }),
  };
}

/**
 * The topology of the inspected server design moves a native game's ports by (094, US2): its
 * SSH ports, listeners, containers, apps, add-ons, networks and installed games, never a credential
 * (constitution IV).
 */
function gameHostFacts(facts: HostFacts): GameHostFacts {
  return {
    sshd: facts.sshd,
    listeners: facts.listeners,
    wireguardInterfaces: facts.wireguardInterfaces,
    record: facts.record,
    portainer: facts.portainer,
    addons: facts.addons,
    tunnels: facts.tunnels,
    containers: facts.containers,
    apps: facts.apps,
    ...(facts.linuxGsm === undefined ? {} : { linuxGsm: facts.linuxGsm }),
  };
}

/** The OpsCrew apps set up on a server, with their memory limits, from its inspected facts. */
function activeApps(
  facts: Pick<HostFacts, "apps" | "tunnels">,
): NonNullable<OwnServerDesignInput["apps"]> {
  return readableRecords(facts.apps)
    .filter((record) => record.state === "active")
    .map((record) => ({
      name: record.app,
      memoryMb: record.memoryMb,
      tunnel: tunnelOf(facts, record.app).installed,
      // An app without web runs no proxy of its own (feature 094).
      ...(record.web === false ? { proxy: false } : {}),
    }));
}

/**
 * What design needs from the server previews share with another environment (spec.md US9), reached
 * as `server` reaches it: inspected read-only (the user's own through the host's recorded admin
 * login, as {@link inspectOwnServerForDesign} does; one OpsCrew created as the host's `deploy`,
 * root through Docker in the pinned image), served behind Cloudflare's proxy, and the host
 * environment's own needs (its plan's memory limits on its server) in place of its record among
 * the apps, so design fits the previews into what is left.
 * @throws OpsCrewError `PHASE_PRECONDITION` when this computer has no deploy login there.
 */
export async function sharedServerDesign(
  server: PreviewServer<DesignInspectDeps>,
  options: DesignInspectOptions = {},
): Promise<OwnServerDesignInput> {
  const { deps, plan, host } = server;
  let input: OwnServerDesignInput;
  if (plan.target.provider === "own") {
    input = await inspectOwnServerForDesign(deps, options);
  } else {
    deps.reporter.step(`Connecting to ${host}'s server to read its size (read-only)`);
    const remote = await appServerShell(deps, plan, await hostDeployLogin(server));
    const adapter = options.services?.host;
    const facts =
      adapter === undefined
        ? await inspectHost(remote, { rootImage: IMAGES.caddy.ref })
        : await adapter.inspect(remote);
    input = { facts: ownServerFacts(facts), apps: activeApps(facts), avx: facts.avx };
  }
  const app = plan.app.name;
  return {
    ...input,
    apps: [
      { name: app, memoryMb: appMemoryMb(onAppServer(plan)), tunnel: false },
      ...(input.apps ?? []).filter((other) => other.name !== app),
    ],
    access: "public",
    serving: "proxy",
  };
}

/**
 * What design needs from the server a second app shares with the first app, the one OpsCrew
 * created it for (`own.shares`, plan 7.): the first app as its folder on this computer describes
 * it (`firstApp`, which refuses a server that can't take another app) or the server's facts do
 * (`firstAppView`), and the server read-only through the deploy login (`secondAppLogin`: the first
 * app's deploy key until this app's own is installed), root through Docker in the pinned image, so
 * the other apps' records are read too.
 * The first app's memory limits (from its plan) and the other apps' (from their records, without
 * this app's own on a later design, `plan`) are the apps design fits this one beside, and a site
 * is served as the websites there are, or with DNS only next to public ports (`servingThere`); with
 * neither, `serving` is left out and design serves it as on a server of its own (feature 108). The
 * reverse proxy there is the first app's, or without a website of its own the one that runs, read
 * from the server.
 * @throws OpsCrewError `PHASE_PRECONDITION` from `firstApp` or the login, and when a record there
 * can't be read (that app's memory and hostnames are unknown), each before anything is written.
 */
async function secondAppDesign(
  deps: DesignInspectDeps,
  own: OwnServerConnection,
  ref: OwnShares,
  plan: DeployPlan | undefined,
  options: DesignInspectOptions,
): Promise<OwnServerDesignInput> {
  deps.reporter.step("Connecting to the server this app shares to read its size (read-only)");
  const login = await secondAppLogin(
    deps,
    ref,
    own,
    options.services === undefined ? {} : { services: options.services },
  );
  const first = login.first ?? (await firstAppView(deps, ref));
  const adapter = options.services?.host;
  const { remote } = login.session;
  const facts =
    adapter === undefined
      ? await inspectHost(remote, { rootImage: SECOND_APP_ROOT_IMAGE })
      : await adapter.inspect(remote);
  const name = first.plan.app.name;
  const flags = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
  requireReadableRecords(facts, name, `opscrew design${flags}`);
  const described = hostDescription(first.plan);
  const there = servingThere(first.plan, readableRecords(facts.apps), plan?.app.name);
  const edge = servesWeb(first.plan)
    ? edgeProxy(first.plan)
    : (await readEdgeOver(deps, remote, plan?.app.name ?? name))?.proxy;
  const dnsOnly = plan?.dns.provider === "cloudflare" && !plan.dns.proxied;
  return {
    facts: ownServerFacts(facts),
    apps: [
      {
        name,
        memoryMb: described.memoryMb,
        tunnel: false,
        ...(described.web === false ? { proxy: false } : {}),
      },
      ...otherAppsMemory(facts).filter((app) => app.name !== plan?.app.name),
    ],
    avx: facts.avx,
    access: "public",
    ...(there === undefined ? {} : { serving: there.proxied ? "proxy" : "dns-only" }),
    shares: {
      first: first.plan,
      facts,
      session: login.session,
      ...(there === undefined ? {} : { there }),
      ...(dnsOnly ? { dnsOnly } : {}),
      ...(edge === undefined ? {} : { edge }),
    },
  };
}

/**
 * Stops before anything is written when the server of the first app (`first`) holds a record
 * OpsCrew can't read (written by a newer OpsCrew, or damaged): that app's memory and hostnames are
 * unknown, so a second app can't be fitted beside it. The hint ends with running `again` again.
 * @throws OpsCrewError `PHASE_PRECONDITION`.
 */
export function requireReadableRecords(
  facts: Pick<HostFacts, "apps">,
  first: string,
  again: string,
): void {
  const unreadable = facts.apps.filter((app) => app.record === null).map((app) => `"${app.name}"`);
  if (unreadable.length === 0) return;
  const one = unreadable.length === 1;
  throw refusedBeforeChange(
    "PHASE_PRECONDITION",
    `The server of "${first}" also runs ${listText(unreadable)}, whose record there OpsCrew can't read (written by a newer OpsCrew, or damaged), so OpsCrew doesn't know the memory ${one ? "it takes" : "they take"} or the hostnames ${one ? "it serves" : "they serve"}.`,
    `Run \`opscrew provision\` with a current OpsCrew in the repository of ${one ? "that app" : "each of them"}, which writes ${one ? "its" : "their"} record again, then run \`${again}\` here again.`,
  );
}

/**
 * Design's look ahead at a second app's host plan (plan 7., step 7): the plan its provision would
 * make over the server as design read it (`shares`), in the second-app mode, whose blocking
 * findings stop design before plan.yaml is written: a name or hostname another app there holds,
 * a name read as another app's preview, a kernel setting only the first app's setup may change,
 * a login that can't write the app's record. Nothing is applied or saved. The plan describes this
 * app's deploy key, made now when it has none (provision uses the same one), and behind
 * Cloudflare's proxy Cloudflare's IP ranges, read as provision reads them.
 *
 * A native game ({@link requireGameFits}) must fit the server first, beside the first app and every
 * other active app there.
 *
 * Another command than design (a move onto the server, `opscrew retarget`) gives the command its
 * findings' hints name (`command`), the app's deploy key it already has (`deployPublicKey`) and
 * its Cloudflare client (`cloudflare`).
 * @throws OpsCrewError `PHASE_PRECONDITION` naming each finding, or the game's fit, before anything
 * is written.
 */
export async function requireSecondAppFits(
  deps: PhaseDeps,
  shares: SharedServerFitInput,
  plan: DeployPlan,
  options: {
    command?: string;
    deployPublicKey?: string;
    cloudflare?: Pick<CloudflareApi, "getIpRanges"> | null;
  } = {},
): Promise<void> {
  await requireGameFits(deps, shares, plan);
  const { session, facts, first } = shares;
  const deployPublicKey =
    options.deployPublicKey ?? (await ensureDeployKey(deps.paths, deps.redactor)).publicKeyOpenSsh;
  const webSources = await ownWebSources(deps, plan, options.cloudflare);
  const desired = await desiredHost(
    deps,
    {
      session,
      facts,
      target: ownTarget(plan),
      first: { plan: first },
      ...(webSources === undefined ? {} : { webSources }),
    },
    { plan, deployPublicKey },
  );
  const command =
    options.command ??
    `opscrew design${await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app)}`;
  const host = planHost(facts, desired, command, hostPlanOptions(plan));
  const blocked = host.steps.filter((step) => step.state === "blocked");
  if (host.findings.length === 0 && blocked.length === 0) return;
  const reasons =
    host.findings.length > 0
      ? host.findings.map((finding) => finding.message)
      : blocked.map((step) => `${step.title}: ${step.reason ?? "blocked"}.`);
  const hints = [...new Set(host.findings.map((finding) => finding.hint))];
  throw refusedBeforeChange(
    "PHASE_PRECONDITION",
    `This app can't run beside "${first.app.name}" on its server: ${reasons.join(" ")}`,
    hints.length > 0
      ? hints.join(" ")
      : `Fix what blocks it on the server, then run \`${command}\` again.`,
  );
}

/**
 * Stops a native game (`plan`) its shared server can't hold (feature 094, spec FR-9431 to FR-9433,
 * `gameServerFit`): its memory beside the first app's (from its plan) and every other active
 * record's (the game's own left out), the edge's and the system's, and its disk until it is
 * installed there. The refusal names
 * the cheapest size of the first app's provider at its location that holds every app; its prices
 * are read only then. Any other app passes.
 * @throws OpsCrewError `PHASE_PRECONDITION`, before anything is written.
 */
async function requireGameFits(
  deps: PhaseDeps,
  shares: SharedServerFitInput,
  plan: DeployPlan,
): Promise<void> {
  const { first, facts } = shares;
  if (linuxGsmOf(plan) === undefined || !isCloudTarget(first.target)) return;
  const described = hostDescription(first);
  const others: FitApp[] = [
    { name: first.app.name, memoryMb: described.memoryMb, web: described.web !== false },
    ...readableRecords(facts.apps)
      .filter((record) => record.state === "active" && record.app !== plan.app.name)
      .map((record) => ({
        name: record.app,
        memoryMb: record.memoryMb,
        web: record.web !== false,
      })),
  ];
  // An installed game's files already take their disk, as provision counts it.
  const installed = (facts.linuxGsm ?? []).some((game) => game.app === plan.app.name && game.home);
  const { provider, location, serverType } = first.target;
  const fit = (offers: readonly ComputeOffer[]) =>
    gameServerFit({
      plan,
      server: ownServerFacts(facts),
      others,
      installed,
      created: { first: first.app.name, provider, location, serverType, offers },
    });
  const short = fit([]);
  if (short === undefined) return;
  const { catalog } = await resolveCatalog(deps, provider, location);
  const refusal = fit(await catalog.listOffers(location)) ?? short;
  throw refusedBeforeChange("PHASE_PRECONDITION", refusal.message, refusal.hint);
}
