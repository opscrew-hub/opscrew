import type { NamespaceStatusSnapshot } from "@opscrew/connector-kubernetes";
import type { HostFacts } from "@opscrew/connector-ssh-host";
import type { ManagedCloudStatusSummary, RemoteExec } from "@opscrew/contracts";
import { errorText, isUserFacingError, OpsCrewError } from "@opscrew/core";
import {
  hasPreviewGate,
  homeMode,
  isOwnSwarmPlan,
  onSwarm,
  portainerStackName,
  portainerTarget,
  previewGateStackName,
  publishedOnNetwork,
  publishedPages,
  renderSwarmScalerRecipe,
  swarmScalerStackName,
} from "@opscrew/iac-templates";
import {
  APP_SERVER,
  type DeployPlan,
  dockerChecksApp,
  isCloudTarget,
  isManagedCloudTarget,
  isServerlessProvider,
  linuxGsmOf,
  type Network,
} from "@opscrew/plan-schema";
import { readSwarmAddons, swarmAddonStatusLines } from "../addons/swarm";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { hostingStatusReport } from "../hosting/status";
import { localComponentStatus } from "../localhost/status";
import type { MonitoringReading } from "../monitoring/status";
import type { NetworkLink, ReadNetworkServices } from "../network";
import { listPreviews, previewListLines } from "../previews/list";
import { previewPlace, previewShell } from "../previews/remote";
import type { PromoteGitHubApi } from "../promote/types";
import { requirePortainerConnection, requirePortainerToken } from "../provision/portainer";
import type { ProvisionServices } from "../provision/types";
import { runnerStatusLines } from "../runners";
import type { CanaryState, UnfinishedPromotion } from "../scaling/canary";
import { readReleases, releaseLines } from "../scaling/copies";
import {
  appServerShell,
  hasDeployment,
  localhostNotSupported,
  portainerClientFor,
  publicPortsStatusLines,
  serverAddress,
  serverlessNotSupported,
} from "../shared";
import { HostKeyStop, withHostKey } from "../shared/host-keys";
import { hostView, isCloudHost } from "../shared/managed-cloud";
import { connectAndInspectOwnServer, readOwnServerRecord } from "../shared/own-server";
import { appServers, extraServers } from "../shared/servers";
import { siteWebPorts } from "../shares/web-ports";
import { readStorageServerStatus, storageServerStatusLines } from "../storage-server/status";
import { tuningStatusLines } from "../tuning";
import { appProcessCheck, readAppProcessState } from "../verify/process";
import { closedWireGuardPorts } from "../vpn/closed-ports";
import { type AgentState, agentState, agentStatusLines } from "./agent";
import { deployShell } from "./certificates";
import { type CheckState, checkStateReport } from "./check-state";
import { cloudStatusReport } from "./cloud";
import {
  type AppContainer,
  type ComponentStatus,
  type ContainerHealth,
  componentStatus,
  componentStatusLines,
  containerService,
  plannedComponents,
  readAppContainers,
  type ServiceContainer,
  serviceContainers,
} from "./components";
import type { ControllersStatus } from "./controllers";
import { controllerStatusReport, unreadPoolReport } from "./controllers-report";
import { type CryptStatus, cryptStatusReport } from "./crypt";
import { type DeployState, deployStateReport } from "./deploys";
import { drillStatusReport } from "./drill";
import { type GameMigrationStatus, gameMigrationStatusReport } from "./game-migrate";
import { type HomeRead, hideHomeAddresses, homeStatusLines, readHomeServer } from "./home";
import { kubernetesStatusReport } from "./kubernetes";
import { mailServerStatusLines } from "./mailcow";
import { monitoringStatusReport } from "./monitoring";
import { networkStatusLines, type UnpublishedPort } from "./network";
import { readOriginRenewal } from "./origin-renewal";
import { otherAppsLines, secondAppPortsLines } from "./other-apps";
import {
  formatSwarmAutoscaleStatusLines,
  ownSwarmStatusReport,
  type SwarmAutoscaleStatusSnapshot,
} from "./own-swarm";
import { promotionStatusReport } from "./promotion";
import { replicaStatusLines } from "./replica";
import {
  type ResourceReading,
  readResources,
  readServerResources,
  resourceLines,
} from "./resources";
import { deploySecretsStatusLines, protectionStatusLines } from "./server-secrets";
import { readLinks, readPublishedPorts, serverShell, unpublishedOnNetwork } from "./servers";
import { siteStatusReport } from "./site";
import { type SnapshotStatus, snapshotStatusReport } from "./snapshots";
import { readStartScriptStatus } from "./start-script";
import { type AppClosedStatus, type AppStoppedOnPurpose, appStoppedReport } from "./stopped";
import { emailTerminationStatusReport, type PendingEmailTermination } from "./termination";

/** Options of {@link readServerContainers} and {@link readComponentStatus}. */
export interface ComponentStatusOptions {
  /** A server the user owns: `--host-key SHA256:…` for the first connection from this computer. */
  hostKey?: string;
  /**
   * The deploy user's shell on a server OpsCrew created, own-server and Portainer fakes, and
   * Cloudflare's clients for a site on its hosting, and GitHub's client for the scheduled check's
   * state (tests). On a server the user owns, `remote` is the deploy user's shell, which reads the
   * resource figures.
   */
  services?: Pick<
    ProvisionServices,
    | "remote"
    | "own"
    | "portainer"
    | "runnerGitHub"
    | "gitPlatform"
    | "cloudflare"
    | "sharedCloudflare"
    | "github"
    | "otherApps"
    | "serverPool"
    | "provider"
    | "engine"
    | "kubernetes"
  > & {
    /**
     * GitHub's API and registry the deploys' section reads (default: the client of the user's
     * token; `null`: no token).
     */
    deploys?: PromoteGitHubApi | null;
  };
  /** The private network's WireGuard read (tests; default the host adapter's). */
  network?: ReadNetworkServices;
  /** A server at home: the facts its section already read, so it is inspected only once. */
  inspected?: HostFacts;
}

/**
 * True when the app was deployed and the deployment still exists: the deploy workflow ran and
 * `opscrew verify` saw it, so the server holds the app's containers.
 */
export function appDeployed(plan: Pick<DeployPlan, "deployment">): boolean {
  return plan.deployment.firstDeployAt !== undefined && plan.deployment.destroyedAt === undefined;
}

function missingServerLogin(message: string): OpsCrewError {
  return new OpsCrewError("PHASE_PRECONDITION", message, {
    hint: "Run the command on the computer that ran `opscrew provision` (the address is kept there, in .opscrew/server.json).",
  });
}

/**
 * The app's containers on its server, read-only (FR-1331): on a server the user owns through the
 * host adapter's inspection, with the pinned host key; on a server OpsCrew created with `docker ps`
 * as the deploy user, with the project's deploy key and the pinned host key, at the address
 * OpsCrew keeps on this computer. Audited without the address.
 * @throws OpsCrewError `PHASE_PRECONDITION` when the server's address is not known here, or when
 * the deployment is in the user's Portainer (no server to log in to).
 */
export async function readServerContainers(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: ComponentStatusOptions = {},
  openedShells?: Map<string, RemoteExec>,
): Promise<AppContainer[]> {
  const app = plan.app.name;
  const services = options.services ?? {};
  if (plan.target.provider === "portainer") {
    throw new Error("A Portainer deployment has no server for OpsCrew to log in to.");
  }
  if (plan.target.provider === "localhost") {
    throw localhostNotSupported("Reading the app's containers");
  }
  if (isServerlessProvider(plan.target.provider)) {
    throw serverlessNotSupported("Reading the app's containers", plan.target.provider);
  }
  const includeHealth = dockerChecksApp(plan);
  if (plan.target.provider === "own") {
    const facts =
      options.inspected ??
      (
        await connectAndInspectOwnServer(deps, {
          hostKey: options.hostKey,
          services: services.own,
          detail: "the app's components",
        })
      ).facts;
    const mapped: AppContainer[] = facts.containers
      .filter((container) => container.project === app)
      .map(({ name, running, networks }) => ({
        name,
        running,
        ...(networks !== undefined ? { networks } : {}),
      }));
    if (includeHealth && mapped.some((c) => c.running && containerService(app, c.name) === "app")) {
      const shell = await deployShell(deps, plan, services).catch(() => undefined);
      if (shell !== undefined) {
        const read = await readAppProcessState(shell, app);
        await deps.audit.append({
          kind: "remote-exec",
          actor: "opscrew",
          action: "check the app's container health (read-only)",
          target: "own server",
          decision: "allow",
        });
        const h = read.ok ? read.state.health : undefined;
        if (h === "healthy" || h === "unhealthy" || h === "starting") {
          const health: ContainerHealth = h;
          return mapped.map((c) =>
            c.running && containerService(app, c.name) === "app" ? { ...c, health } : c,
          );
        }
      }
    }
    return mapped;
  }
  const address = await serverAddress(deps, plan);
  if (address === undefined) {
    throw missingServerLogin(
      "OpsCrew does not know the server's address on this computer, so it could not read the app's containers.",
    );
  }
  const remote = await appServerShell(deps, plan, { host: address.ipv4, port: 22 }, services);
  openedShells?.set(APP_SERVER, remote);
  deps.reporter.step("Reading the app's containers on the server (read-only)");
  const containers = await readAppContainers(remote, app, { includeHealth });
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: "read the app's containers (read-only)",
    target: "server",
    decision: "allow",
  });
  return containers;
}

/**
 * The containers of the app's stack in the user's Portainer that are components of the plan, by
 * their Compose service, read through Portainer's API with the confirmed certificate and
 * `PORTAINER_API_KEY` (listing containers needs an administrator's token). The stack's own parts
 * (the release command, the setup one-shots, Caddy, the tunnel connector) are left out. Audited
 * without Portainer's address.
 */
async function readStackContainers(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: ComponentStatusOptions["services"],
): Promise<ServiceContainer[]> {
  const client = portainerClientFor(deps, {
    connection: await requirePortainerConnection(deps, plan),
    token: requirePortainerToken(deps),
    client: services?.portainer?.client,
  });
  deps.reporter.step("Reading the app's containers in your Portainer (read-only)");
  const stack = portainerStackName(plan);
  const planned = new Set(plannedComponents(plan).map((component) => component.service));
  const containers = await client.listContainers(portainerTarget(plan.target).environmentId);
  await deps.audit.append({
    kind: "provider-call",
    actor: "opscrew",
    action: "list the app's containers (read-only)",
    target: "portainer",
    decision: "allow",
  });
  return containers.flatMap(({ project, service, running }) =>
    project === stack && service !== undefined && planned.has(service)
      ? [{ service, running }]
      : [],
  );
}

async function portainerSwarmAutoscaleLines(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: ComponentStatusOptions["services"],
  components: readonly { readonly service: string; readonly running: number }[] | undefined,
): Promise<string[]> {
  if (
    plan.target.provider !== "portainer" ||
    plan.target.swarm !== true ||
    plan.scaling?.swarmAutoscale === undefined
  ) {
    return [];
  }
  const policy = plan.scaling.swarmAutoscale;
  const approvedRecipe = renderSwarmScalerRecipe(plan, {
    billing: "kept",
    monthlyTotal: plan.cost.monthly.amount,
    currency: policy.monthlyBudgetCap.currency,
  });
  const target = portainerTarget(plan.target);
  const scalerName = swarmScalerStackName(plan.app.name);
  let state: SwarmAutoscaleStatusSnapshot["state"] = "paused";
  let pauseReason: string | undefined = `static stack ${scalerName} is not installed in Portainer`;
  let installedRecipeHash: string | undefined;
  let recipeUnread: string | undefined;
  try {
    const client = portainerClientFor(deps, {
      connection: await requirePortainerConnection(deps, plan),
      token: requirePortainerToken(deps),
      client: services?.portainer?.client,
    });
    const stacks = await client.listStacks(target.environmentId);
    const scaler = stacks.find((s) => s.name === scalerName);
    if (scaler !== undefined) {
      if (scaler.status === 1) {
        state = "armed";
        pauseReason = undefined;
      } else {
        pauseReason = `static stack ${scalerName} is stopped in Portainer (status ${scaler.status})`;
      }
      const compose = await client.getStackFile(scaler.id).catch((error: unknown) => {
        recipeUnread = errorText(error);
        return "";
      });
      const match = /OPSCREW_RECIPE_SHA256:\s*["']?([0-9a-f]{64})["']?/.exec(compose);
      if (match?.[1]) installedRecipeHash = match[1];
    }
  } catch (error) {
    // Nobody knows then whether it runs: it may well go on scaling.
    recipeUnread = errorText(error);
    state = "unknown";
    pauseReason = `could not inspect ${scalerName} in Portainer (${recipeUnread})`;
  }
  const byService = new Map((components ?? []).map((c) => [c.service, c.running]));
  const svcStatuses: SwarmAutoscaleStatusSnapshot["services"][number][] = [
    ...(policy.web === undefined
      ? []
      : [
          {
            service: "app",
            currentCopies: byService.get("app") ?? policy.web.minCopies,
            minCopies: policy.web.minCopies,
            maxCopies: policy.web.maxCopies,
          },
        ]),
    ...(policy.workers ?? []).map((w) => ({
      service: w.worker,
      currentCopies: byService.get(w.worker) ?? w.minCopies,
      minCopies: w.minCopies,
      maxCopies: w.maxCopies,
    })),
  ];
  return formatSwarmAutoscaleStatusLines({
    state,
    ...(pauseReason === undefined ? {} : { pauseReason }),
    approvedRecipeHash: approvedRecipe.recipeSha256,
    ...(installedRecipeHash === undefined ? {} : { installedRecipeHash }),
    ...(recipeUnread === undefined ? {} : { recipeUnread }),
    services: svcStatuses,
    actions: [],
  });
}

/** What {@link componentStatusReport} read, with its lines. */
export interface ComponentStatusReport {
  lines: string[];
  status?: ComponentStatus;
  /** What the cloud answered, for an app on AWS, Azure or Google Cloud whose state it reads. */
  cloud?: ManagedCloudStatusSummary;
  /** The resource figures, once the app was deployed and its components could be read. */
  resources?: ResourceReading;
  /** The scheduled check's state, when the plan has it on and GitHub could be read. */
  check?: CheckState;
  /** The version running, the one before and the pause, once provision ran (FR-1913). */
  deploys?: DeployState;
  /** With a private network (feature 018): every server, `app` first, as it was read. */
  servers?: ServerStatus[];
  /** The private network's links, read now. */
  links?: NetworkLink[];
  /** The network's devices, by name and address only. */
  devices?: { name: string; address: string }[];
  /** Which device may reach which service, and how. */
  grants?: Network["grants"];
  /** Self-hosted monitoring's stack as read now, once provision ran (feature 020). */
  monitoring?: MonitoringReading;
  /** The last snapshot and the scheduled ones that failed, once the app was deployed (024). */
  snapshot?: SnapshotStatus;
  /** Scaling controllers (crash-loop rollback, autoscaler) on the app's server (058, ADR 0042). */
  controllers?: ControllersStatus;
  /** `opscrew stop` stopped the app, and it is still down since then: when and where (079, #590). */
  stopped?: AppStoppedOnPurpose;
  /** `opscrew maintenance on` closed the app: since when, why and on which servers (107). */
  closed?: AppClosedStatus;
  /** The canary on each server that has one: whether it runs or restarts, and how often (#611). */
  canary?: CanaryState[];
  /** A canary's promotion that never finished: where it is done, and what to run (#605). */
  unfinishedPromotion?: UnfinishedPromotion;
  /** Servers at a `confirm-by-email` provider still awaiting email confirmation of termination. */
  awaitingTermination?: PendingEmailTermination[];
  /** Encryption at rest container state when `plan.dataEncryption` is enabled (081, FR-8119). */
  crypt?: CryptStatus;
  /** Active game-server runtime migration step and any leftover aborted copies (092, FR-9270). */
  gameMigration?: GameMigrationStatus;
  /** Kubernetes namespace observation (Deployments, Pods, HPA, CronJobs, Warning events; Feature 111). */
  kubernetes?: NamespaceStatusSnapshot;
}

/** One of the app's servers as `status` read it (feature 018). */
export interface ServerStatus {
  /** `app` or an extra server's name. */
  name: string;
  /** Its components and whether each runs; absent when it could not be read. */
  status?: ComponentStatus;
  /** Its figures; absent when they could not be read. */
  resources?: ResourceReading;
  /** What it should publish on its private address and does not. */
  unpublished: Omit<UnpublishedPort, "server">[];
  /** The digest of the app's release it holds (100); only with copies on several servers. */
  release?: string;
}

/** `blocks` joined with an empty line between them, empty ones left out. */
function joinBlocks(...blocks: string[][]): string[] {
  return blocks
    .filter((block) => block.length > 0)
    .flatMap((block, i) => (i === 0 ? block : ["", ...block]));
}

/** The status lines of `reading` (of `server`, default the app's), redacted. */
function readingLines(
  deps: PhaseDeps,
  plan: DeployPlan,
  reading: ResourceReading,
  server = APP_SERVER,
): string[] {
  return resourceLines(plan, reading, deps.clock.now(), server).map((line) =>
    deps.redactor.redact(line),
  );
}

/**
 * What `status` shows of the plan's components (FR-1331): before a deploy was seen, the plan's
 * list; then each one and whether it runs ({@link readComponentStatus}) and the resource figures
 * ({@link readResources}, FR-1704), with the list and a note (redacted) instead when the
 * deployment cannot be read. `check` runs first and may stop the read the same way (the MCP
 * server's host-key check). With extra servers (feature 018, FR-1811), each server's components
 * and figures follow under its name, and with a private network its section
 * (`networkStatusLines`). A server at home's section follows the components (`homeReport`: SSH's
 * sources, the address updater, the last outside check). A self-hosted runner's state follows (FR-1530), then with self-hosted
 * monitoring one line on this environment's servers sending to the stack (FR-2021), then the version
 * running, the one before and whether deploys are paused once provision ran, whether or not
 * `verify` did (`deployStateReport`, FR-1913), then once the app was deployed the last snapshot and
 * a scheduled one that failed (`snapshotStatusReport`, 024), then the scheduled check's state and open alerts when the plan
 * has it on (FR-1708). A site on Cloudflare's hosting
 * or GitHub Pages has no components: its running version, custom domains or Pages site instead
 * (`siteStatusReport`), and the figures it cannot give. A preview environment shows its server's
 * figures and its previews instead (`previewStatusReport`). An app on a hosting account shows its
 * releases, certificate and disk instead (`hostingStatusReport`). An app on AWS, Azure or Google
 * Cloud shows what the cloud says of it (`cloudStatusReport`), and on an EC2 host of ours
 * (`ec2-compose`) the host's own lines after that.
 */
export async function componentStatusReport(
  given: PhaseDeps,
  plan: DeployPlan,
  options: ComponentStatusOptions & { check?: () => Promise<void> } = {},
): Promise<ComponentStatusReport> {
  const deps = await withHostKey(given, options.hostKey);
  if (plan.environment?.previews !== undefined) return previewStatusReport(deps, plan, options);
  if (plan.target.provider === "hosting") return hostingStatusReport(deps, plan);
  if (plan.target.provider === "kubernetes") return kubernetesStatusReport(deps, plan, options);
  if (plan.mailServer !== undefined) {
    // mailcow's containers are its own, and no workflow deploys them.
    const flag = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
    const { services, check } = options;
    const lines = await mailServerStatusLines(deps, plan, plan.mailServer, {
      services,
      check,
      flag,
    });
    if (!hasDeployment(plan)) return { lines };
    const remote = services?.remote;
    const snapshots = await snapshotStatusReport(deps, plan, remote ? { remote } : {});
    const tuning = await tuningStatusLines(deps, plan, remote ? { remote } : {});
    return {
      lines: joinBlocks(lines, tuning, snapshots.lines),
      ...(snapshots.snapshot === undefined ? {} : { snapshot: snapshots.snapshot }),
    };
  }
  if (isManagedCloudTarget(plan.target)) {
    const engine = await options.services?.engine?.(plan.infra.engine);
    const cloud = await cloudStatusReport(deps, plan, engine);
    const rest = isCloudHost(plan)
      ? await serverStatusReport(deps, await hostView(deps, plan), options)
      : await checkStateReport(deps, plan, options.services?.github);
    return { ...rest, ...cloud, lines: joinBlocks(cloud.lines, rest.lines) };
  }
  if (isOwnSwarmPlan(plan)) return ownSwarmStatusReport(deps, plan, options);
  return serverStatusReport(deps, plan, options);
}

/** {@link componentStatusReport} of an app on a server, in a Portainer, or a site. */
async function serverStatusReport(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: ComponentStatusOptions & { check?: () => Promise<void> },
): Promise<ComponentStatusReport> {
  let report: Omit<ComponentStatusReport, "check" | "deploys">;
  let versions: Pick<DeployState, "running" | "previous"> = {};
  let deploys: Awaited<ReturnType<typeof deployStateReport>> = { lines: [] };
  const serverless = isServerlessProvider(plan.target.provider);
  if (serverless) {
    // Read first: the pause tells which GitHub Pages run is running.
    deploys = await deployStateReport(deps, plan, options);
    const pause = deploys.deploys?.paused;
    const site = await siteStatusReport(deps, plan, {
      ...(options.services ? { services: options.services } : {}),
      ...(pause !== undefined ? { pause } : {}),
    });
    versions = site.versions;
    try {
      const resources = await readResources(
        deps,
        plan,
        options.services ? { services: options.services } : {},
      );
      report = { lines: joinBlocks(site.lines, readingLines(deps, plan, resources)), resources };
    } catch (error) {
      if (!isUserFacingError(error)) throw error;
      const note = `OpsCrew could not read the resource figures. ${errorText(error)}`;
      report = { lines: joinBlocks(site.lines, [deps.redactor.redact(note)]) };
    }
  } else {
    const home = await homeReport(deps, plan, options);
    const openedShells = new Map<string, RemoteExec>();
    const components = await componentsReport(deps, plan, home.options, openedShells);
    const stopped =
      components.status !== undefined && linuxGsmOf(plan) === undefined
        ? await appStoppedReport(deps, plan, home.options, openedShells, components.status)
        : undefined;
    const promotion =
      components.status !== undefined && appDeployed(plan)
        ? await promotionStatusReport(deps, plan, home.options.services)
        : { lines: [], canary: undefined, unfinishedPromotion: undefined };
    // The apps from other repositories on a server OpsCrew created, once it could be read (FR-3015).
    const others =
      isCloudTarget(plan.target) && components.status !== undefined
        ? await otherAppsLines(deps, plan, options.services?.otherApps ?? {})
        : [];
    // A second app's public ports its first app's plan doesn't open in the firewall yet (094).
    const sharedPorts = await secondAppPortsLines(deps, plan);
    // Its website, while the first app's firewall doesn't fit how it is served (108).
    const web = (await siteWebPorts(deps, plan))?.notice;
    if (web !== undefined) sharedPorts.push(`${web.message} ${web.step}`);
    const appShell = openedShells.get(APP_SERVER);
    const runner = await runnerStatusLines(deps, plan, {
      ...options.services,
      ...(appShell === undefined ? {} : { runnerShell: appShell }),
    });
    const remote = options.services?.remote;
    // Self-hosted monitoring's line (feature 020): this environment's servers still sending.
    const monitoring = await monitoringStatusReport(deps, plan, remote ? { remote } : {});
    report = {
      ...components,
      lines: joinBlocks(
        stopped?.lines ?? [],
        components.lines,
        promotion.lines,
        others.map((line) => deps.redactor.redact(line)),
        sharedPorts.map((line) => deps.redactor.redact(line)),
        home.lines,
        runner,
        monitoring.lines,
      ),
      ...(monitoring.monitoring !== undefined ? { monitoring: monitoring.monitoring } : {}),
      ...(stopped?.stopped === undefined ? {} : { stopped: stopped.stopped }),
      ...(stopped?.closed === undefined ? {} : { closed: stopped.closed }),
      ...(promotion.canary === undefined ? {} : { canary: promotion.canary }),
      ...(promotion.unfinishedPromotion === undefined
        ? {}
        : { unfinishedPromotion: promotion.unfinishedPromotion }),
    };
    // Nothing runs on a server, in Portainer or on this computer before provision ran.
    if (hasDeployment(plan) && linuxGsmOf(plan) === undefined) {
      const read = !appDeployed(plan)
        ? "not-read"
        : report.status !== undefined
          ? "read"
          : "failed";
      deploys = await deployStateReport(deps, plan, options, read);
    }
  }
  // The last snapshot and a scheduled one that failed, then the last restore drill (029), once
  // the app's components were read: a server that could not be read is not read again (024 US5 #2),
  // nor for its drill when its snapshots could not be read (this computer has no snapshot section).
  const snapshotServices = {
    ...(options.services?.remote !== undefined ? { remote: options.services.remote } : {}),
    ...(options.services?.portainer !== undefined ? { portainer: options.services.portainer } : {}),
  };
  const snapshots: Awaited<ReturnType<typeof snapshotStatusReport>> =
    serverless || report.status === undefined
      ? { lines: [] }
      : await snapshotStatusReport(deps, plan, snapshotServices);
  const drills =
    serverless ||
    report.status === undefined ||
    (plan.target.provider !== "localhost" && snapshots.snapshot === undefined)
      ? { lines: [] }
      : await drillStatusReport(deps, plan, snapshots.drillLog, snapshotServices);
  const pool = options.services?.serverPool;
  const controllers = serverless
    ? { lines: [] }
    : report.status === undefined || deploys.controllersOutput === undefined
      ? await unreadPoolReport(deps, plan, { pool })
      : await controllerStatusReport(deps, plan, deploys.controllersOutput, { pool });
  const portainerScalerLines = await portainerSwarmAutoscaleLines(
    deps,
    plan,
    options.services,
    report.status?.components,
  );
  // The add-ons run from provision on, before the app's first deploy.
  const addonLines =
    onSwarm(plan) && (report.status !== undefined || (hasDeployment(plan) && !appDeployed(plan)))
      ? await swarmAddonStatusLines(deps, plan, () =>
          readSwarmAddons(deps, plan, { services: options.services }),
        )
      : [];
  const state = await checkStateReport(deps, plan, options.services?.github);
  const termination = await emailTerminationStatusReport(
    deps,
    plan,
    options.services?.provider?.servers,
  );
  const crypt = serverless ? { lines: [] } : await cryptStatusReport(deps, plan, options);
  const remoteOnly =
    options.services?.remote === undefined ? undefined : { remote: options.services.remote };
  const deploySecrets = serverless
    ? []
    : [
        ...(await deploySecretsStatusLines(deps, plan, remoteOnly)),
        ...(await protectionStatusLines(deps, plan, remoteOnly)),
      ];
  const tuning = await tuningStatusLines(
    deps,
    plan,
    report.status === undefined ? null : snapshotServices,
  );
  const gameMigration = serverless
    ? { lines: [] }
    : await gameMigrationStatusReport(deps, plan, {
        ...options,
        checkServer: report.status !== undefined,
      });
  return {
    ...report,
    lines: joinBlocks(
      report.lines,
      termination.lines,
      crypt.lines,
      deploySecrets,
      tuning,
      gameMigration.lines,
      deploys.lines,
      [...snapshots.lines, ...drills.lines],
      [...controllers.lines, ...portainerScalerLines],
      addonLines,
      state.lines,
    ),
    ...(deploys.deploys !== undefined ? { deploys: { ...versions, ...deploys.deploys } } : {}),
    ...(snapshots.snapshot !== undefined ? { snapshot: snapshots.snapshot } : {}),
    ...(controllers.controllers !== undefined ? { controllers: controllers.controllers } : {}),
    ...(state.check !== undefined ? { check: state.check } : {}),
    ...(termination.awaiting.length > 0 ? { awaitingTermination: termination.awaiting } : {}),
    ...(crypt.crypt !== undefined ? { crypt: crypt.crypt } : {}),
    ...(gameMigration.gameMigration !== undefined
      ? { gameMigration: gameMigration.gameMigration }
      : {}),
  };
}

/**
 * A server at home (plan 13.), once provision ran: it is read once (`readHomeServer`), its section
 * follows the components (`homeStatusLines`, redacted, a proxied app's addresses registered as
 * names first), and the components are read from the same facts. When it could not be read, the
 * components' read stops with the same reason, so a server away from home is tried only once.
 */
async function homeReport(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: ComponentStatusOptions & { check?: () => Promise<void> },
): Promise<{ lines: string[]; options: ComponentStatusOptions & { check?: () => Promise<void> } }> {
  if (!homeMode(plan) || !hasDeployment(plan)) return { lines: [], options };
  const { check, ...rest } = options;
  const read: HomeRead = await readHomeServer(deps, {
    hostKey: options.hostKey,
    services: options.services?.own,
    check,
  });
  if ("facts" in read) hideHomeAddresses(deps, plan, read.facts);
  const home = (await readOwnServerRecord(deps.paths).catch(() => undefined))?.home;
  const flags = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
  const lines = homeStatusLines({ plan, home, read, now: deps.clock.now(), flags }).map((line) =>
    deps.redactor.redact(line),
  );
  if ("facts" in read) return { lines, options: { ...rest, inspected: read.facts } };
  const failed = "away" in read ? read.away : read.unread;
  return {
    lines,
    options: {
      ...rest,
      check: async () => {
        throw failed;
      },
    },
  };
}

/**
 * What `status` shows of a preview environment (spec.md US6), read-only: the preview server's
 * figures and its previews, each with its address and state. A preview environment has no app of
 * its own, so there is no component list, health check, deploy state or scheduled check. A part
 * that cannot be read says why in its place.
 */
async function previewStatusReport(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: ComponentStatusOptions & { check?: () => Promise<void> },
): Promise<ComponentStatusReport> {
  if (!hasDeployment(plan)) {
    const flag = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
    return {
      lines: [
        `The ${previewPlace(plan)} is not set up yet: \`opscrew provision${flag}\` sets it up.`,
      ],
    };
  }
  const { check, ...read } = options;
  const note = (what: string, error: unknown) => {
    if (!isUserFacingError(error) || error instanceof HostKeyStop) throw error;
    return [deps.redactor.redact(`OpsCrew could not read ${what}. ${errorText(error)}`)];
  };
  // On a Docker Swarm in the user's Portainer: the gate, which has no server's figures to show.
  if (hasPreviewGate(plan)) {
    const { portainer } = read.services ?? {};
    try {
      await check?.();
      const list = await listPreviews(deps, plan, {
        services: portainer === undefined ? {} : { portainer },
      });
      const gate = `The preview gate runs in your Portainer (stack ${previewGateStackName(plan.app.name)}).`;
      const lines = previewListLines(list, deps.clock.now());
      return { lines: joinBlocks([gate], lines).map((line) => deps.redactor.redact(line)) };
    } catch (error) {
      return { lines: note("the previews", error) };
    }
  }
  let resources: ResourceReading | undefined;
  let figures: string[];
  try {
    await check?.();
    resources = await readResources(deps, plan, read);
    figures = readingLines(deps, plan, resources);
  } catch (error) {
    return { lines: note("the preview server", error) };
  }
  let previews: string[];
  try {
    const list = await listPreviews(deps, plan, {
      ...(read.services?.remote !== undefined
        ? { services: { remote: read.services.remote } }
        : {}),
    });
    previews = previewListLines(list, deps.clock.now()).map((line) => deps.redactor.redact(line));
  } catch (error) {
    previews = note("the previews", error);
  }
  // The wildcard certificate the preview server renews itself (OpsCrew Managed DNS, #607).
  const flag = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
  const renewal = await readOriginRenewal(
    deps,
    plan,
    () =>
      previewShell(
        deps,
        plan,
        read.services?.remote === undefined ? {} : { remote: read.services.remote },
      ),
    flag,
  );
  if (renewal !== undefined) {
    const { line, problem, fix } = renewal;
    previews = [
      ...previews,
      ...[
        "Certificates:",
        line,
        ...(problem === undefined ? [] : [`  Warning: ${problem} ${fix}`]),
      ],
    ].map((text) => deps.redactor.redact(text));
  }
  return { lines: joinBlocks(figures, previews), resources };
}

/** {@link componentStatusReport} without the runner and the check. */
async function componentsReport(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: ComponentStatusOptions & { check?: () => Promise<void> },
  openedShells?: Map<string, RemoteExec>,
): Promise<Omit<ComponentStatusReport, "check">> {
  const publicPortLines = publicPortsStatusLines(plan).map((line) => deps.redactor.redact(line));
  // The approved LinuxGSM host step starts the game during provision.
  if (!appDeployed(plan) && !(linuxGsmOf(plan) !== undefined && hasDeployment(plan))) {
    return {
      lines: joinBlocks(
        ...appServers(plan).map((server) => componentStatusLines(plan, undefined, server)),
        publicPortLines,
      ),
    };
  }
  // Each database's replica (057), under its line on its primary's server.
  const below = await replicaStatusLines(deps, plan, {
    ...(options.services !== undefined ? { services: options.services } : {}),
    ...(options.check !== undefined ? { check: options.check } : {}),
  });
  const app = await appServerReport(deps, plan, options, below, openedShells);
  const network = plan.network;
  if (network === undefined) {
    return publicPortLines.length === 0
      ? app
      : { ...app, lines: joinBlocks(app.lines, publicPortLines) };
  }
  const extras: { reading: ServerStatus; lines: string[] }[] = [];
  for (const name of extraServers(plan)) {
    extras.push(await extraServerReport(deps, plan, name, options, below, openedShells));
  }
  const ports = await appServerPorts(deps, plan, options);
  const servers: ServerStatus[] = [
    {
      name: APP_SERVER,
      ...(app.status !== undefined ? { status: app.status } : {}),
      ...(app.resources !== undefined ? { resources: app.resources } : {}),
      unpublished: ports.unpublished,
    },
    ...extras.map((extra) => extra.reading),
  ];
  const links = await readLinks(deps, plan, options.services, options.network);
  const releases = await readReleases(deps, plan, options.services);
  for (const server of servers) {
    const release = releases.get(server.name);
    if (release !== undefined) server.release = release;
  }
  const flag = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
  const unpublished = servers.flatMap((server) =>
    server.unpublished.map((port) => ({ server: server.name, ...port })),
  );
  const closed = await closedWireGuardPorts(deps, plan, {
    links,
    remote: async (server) =>
      (await options.network?.remote?.(server)) ??
      (await serverShell(deps, plan, server, options.services)).remote,
  });
  const section = [...networkStatusLines(plan, links, unpublished, flag, closed), ...ports.note];
  return {
    ...app,
    lines: joinBlocks(
      app.lines,
      publicPortLines,
      ...extras.map((extra) => extra.lines),
      releaseLines(releases).map((line) => deps.redactor.redact(line)),
      section.map((line) => deps.redactor.redact(line)),
    ),
    servers,
    links,
    devices: network.devices.map(({ name, address }) => ({ name, address })),
    grants: network.grants,
  };
}

/**
 * The extra server `name`'s components and figures (FR-1811), and what it should publish on its
 * private address and does not, read over its shell as `deploy` (or the admin login of a server
 * the user owns), read-only; a note under its components when it cannot be read.
 */
async function extraServerReport(
  deps: PhaseDeps,
  plan: DeployPlan,
  name: string,
  options: ComponentStatusOptions,
  below: ReadonlyMap<string, readonly string[]>,
  openedShells?: Map<string, RemoteExec>,
): Promise<{ reading: ServerStatus; lines: string[] }> {
  const app = plan.app.name;
  try {
    const { remote, login, docker } = await serverShell(deps, plan, name, options.services);
    openedShells?.set(name, remote);
    deps.reporter.step(`Reading the app's containers on server ${name} (read-only)`);
    const containers = await readAppContainers(docker, app);
    const published = await readPublishedPorts(docker, app);
    await deps.audit.append({
      kind: "remote-exec",
      actor: "opscrew",
      action: "read the app's containers (read-only)",
      target: `server ${name}`,
      decision: "allow",
    });
    const status = componentStatus(plan, serviceContainers(app, containers), name);
    const reading: ServerStatus = {
      name,
      status,
      unpublished: unpublishedOnNetwork(plan, name, published),
    };
    const lines = componentStatusLines(plan, status, name, below);
    const isStorage =
      plan.servers?.some((s) => s.name === name && s.storage !== undefined) ?? false;
    let storageLines: string[] = [];
    if (isStorage) {
      try {
        const storage = await readStorageServerStatus(plan, remote);
        if (storage !== undefined) storageLines = storageServerStatusLines(storage);
      } catch (error) {
        if (!isUserFacingError(error)) throw error;
        storageLines = [
          deps.redactor.redact(
            `OpsCrew could not read the storage status of server ${name}. ${errorText(error)}`,
          ),
        ];
      }
    }
    try {
      const resources = await readServerResources(deps, plan, name, remote, login.own);
      return {
        reading: { ...reading, resources },
        lines: joinBlocks(lines, storageLines, readingLines(deps, plan, resources, name)),
      };
    } catch (error) {
      if (!isUserFacingError(error)) throw error;
      const note = `OpsCrew could not read the resource figures of server ${name}. ${errorText(error)}`;
      return { reading, lines: joinBlocks(lines, storageLines, [deps.redactor.redact(note)]) };
    }
  } catch (error) {
    if (!isUserFacingError(error) || error instanceof HostKeyStop) throw error;
    // A command that failed on the server gets this server's next step; a missing login its own.
    const why =
      error.code === "COMMAND_FAILED"
        ? `${error.message} Check that server ${name} is on and that this computer reaches it over SSH, then run \`opscrew status\` again.`
        : errorText(error);
    return {
      reading: { name, unpublished: [] },
      lines: [
        ...componentStatusLines(plan, undefined, name, below),
        deps.redactor.redact(`OpsCrew could not read server ${name}. ${why}`),
      ],
    };
  }
}

/**
 * What the app's server should publish on its private address (the services and the containers'
 * admin pages a device was granted) and does not, read over its shell; nothing to read without
 * one, and a note when it cannot be read.
 */
async function appServerPorts(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: ComponentStatusOptions,
): Promise<{ unpublished: ServerStatus["unpublished"]; note: string[] }> {
  if (publishedOnNetwork(plan, APP_SERVER).length === 0 && publishedPages(plan).length === 0) {
    return { unpublished: [], note: [] };
  }
  try {
    const { docker } = await serverShell(deps, plan, APP_SERVER, options.services);
    const published = await readPublishedPorts(docker, plan.app.name);
    return { unpublished: unpublishedOnNetwork(plan, APP_SERVER, published), note: [] };
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    return {
      unpublished: [],
      note: [
        `  OpsCrew could not read the ports server ${APP_SERVER} publishes on the private network. ${errorText(error)}`,
      ],
    };
  }
}

/** The app's server's components and figures, as `status` read them before extra servers. */
async function appServerReport(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: ComponentStatusOptions & { check?: () => Promise<void> },
  below: ReadonlyMap<string, readonly string[]>,
  openedShells?: Map<string, RemoteExec>,
): Promise<Omit<ComponentStatusReport, "check">> {
  const { check, ...read } = options;
  const move = plan.retarget;
  if (move?.lost !== undefined && (move.step === "started" || move.step === "renamed")) {
    const flags = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
    return {
      lines: [
        ...componentStatusLines(plan, undefined, APP_SERVER, below),
        `The server ${plan.app.name} ran on is lost, and the new one isn't there yet, so none of them runs. Run \`opscrew retarget${flags}\` to go on with the move.`,
      ],
    };
  }
  let status: ComponentStatus & { agent?: AgentState };
  try {
    await check?.();
    status = await readComponentStatus(deps, plan, read, openedShells);
  } catch (error) {
    if (!isUserFacingError(error) || error instanceof HostKeyStop) throw error;
    return {
      lines: [
        ...componentStatusLines(plan, undefined, APP_SERVER, below),
        deps.redactor.redact(`OpsCrew could not check whether they run. ${errorText(error)}`),
      ],
    };
  }
  // OpsCrew's agent's line follows the components; stopped, it names the command to run.
  const flags =
    status.agent === "stopped"
      ? await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app)
      : "";
  const lines = [
    ...componentStatusLines(plan, status, APP_SERVER, below),
    ...agentStatusLines(status.agent, `opscrew provision${flags}`),
  ];
  if (status.linuxGsm !== undefined && status.components.length === 0) return { lines, status };
  try {
    const resources = await readResources(deps, plan, read);
    return { lines: joinBlocks(lines, readingLines(deps, plan, resources)), status, resources };
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    const note = `OpsCrew could not read the resource figures. ${errorText(error)}`;
    return { lines: joinBlocks(lines, [deps.redactor.redact(note)]), status };
  }
}

/**
 * Each of the plan's components and whether it runs (FR-1331): on a server, from its containers
 * ({@link readServerContainers}); in the user's Portainer, from the app's stack through its API;
 * on this computer, from the app's Compose project in its Docker. On a server, OpsCrew's agent's
 * containers are no component: `agent` says whether they run, absent without them.
 */
export async function readComponentStatus(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: ComponentStatusOptions = {},
  openedShells?: Map<string, RemoteExec>,
): Promise<ComponentStatus & { agent?: AgentState }> {
  if (plan.target.provider === "portainer") {
    return componentStatus(plan, await readStackContainers(deps, plan, options.services));
  }
  if (plan.target.provider === "localhost") return localComponentStatus(deps, plan);
  if (linuxGsmOf(plan) !== undefined) {
    const shell = await deployShell(deps, plan, options.services);
    if (shell === undefined) {
      throw missingServerLogin(
        "OpsCrew has no deploy SSH login on this computer, so it could not check the LinuxGSM service.",
      );
    }
    openedShells?.set(APP_SERVER, shell);
    const game = await appProcessCheck(shell, plan);
    await deps.audit.append({
      kind: "remote-exec",
      actor: "opscrew",
      action: "check the LinuxGSM systemd service and live tasks (read-only)",
      target: plan.target.provider === "own" ? "own server" : "server",
      decision: "allow",
    });
    const startScript = await readStartScriptStatus(shell, plan, deps.redactor.redact);
    const supporting = componentStatus(plan, []);
    const status =
      supporting.components.length === 0
        ? supporting
        : componentStatus(
            plan,
            serviceContainers(
              plan.app.name,
              await readServerContainers(deps, plan, options, openedShells),
            ),
          );
    return {
      ...status,
      linuxGsm: game.status === "pass" ? "running" : "unconfirmed",
      linuxGsmDetail: deps.redactor.redact(
        [game.message, game.remediation].filter(Boolean).join(" "),
      ),
      ...startScript,
    };
  }
  const containers = await readServerContainers(deps, plan, options, openedShells);
  const app = serviceContainers(plan.app.name, containers);
  const agent = agentState(app);
  return { ...componentStatus(plan, app), ...(agent !== undefined ? { agent } : {}) };
}
