/**
 * `opscrew snapshot --server [--stop] [--server-name <name>]` and `opscrew restore --server <id>`
 * (024 US4, FR-2405, plan.md 5., D5): the provider's snapshot of a whole server OpsCrew created at
 * a cloud server provider (an own server OpsCrew created, at the provider that created it: ADR
 * 0029, D15), and a rebuild of that server from one in place, keeping its id, addresses and
 * firewall. Both go through the connectors only, never `tofu apply`; the server modules ignore the
 * image, so the next provision plans no replacement. A restore is destroy-grade (`allowDestroy`
 * and the server's name typed) and ends with the app's health check `opscrew verify` runs. Own
 * servers OpsCrew did not create, Portainer and this computer are refused, naming the data
 * snapshot instead.
 */
import type {
  AppServer,
  CheckResult,
  ComputeCatalog,
  Money,
  ProviderExtras,
  ServerSnapshotApi,
} from "@opscrew/contracts";
import {
  errorText,
  formatMoney,
  isUserFacingError,
  listText,
  OpsCrewError,
  orText,
  plural,
  sha256Hex,
  taxLabel,
} from "@opscrew/core";
import { gitPlatformByCicdProvider } from "@opscrew/git-platforms";
import {
  CLOSED_PAGE_HTML,
  canClose,
  DEPLOY_PAUSED_VARIABLE,
  maintenanceServers,
} from "@opscrew/iac-templates";
import {
  APP_SERVER,
  type CloudProvider,
  type DeployPlan,
  isCloudProvider,
  onGitHub,
  postgresReplica,
  releasedByUser,
} from "@opscrew/plan-schema";
import { cloudProvider } from "@opscrew/providers";
import { defaultTcpConnect, formatUtc } from "@opscrew/secops";
import { closeAgain } from "../app-control/maintenance";
import { readMaintenancePage } from "../app-control/maintenance-page";
import type { PhaseDeps } from "../context";
import { destroyTexts } from "../destroy/texts";
import { requirePipeline } from "../environments/no-runner";
import { requireNoUnmigratedRuntimeSwitch } from "../game-migrate";
import { requireNoOtherPause, withDeploysPausedUntilDone } from "../move/deploys";
import { refusedBeforeChange } from "../previews/host";
import { NOTHING_CHANGED } from "../promote/shared";
import { CLOUD_SERVER_PROVIDERS, providerProfile, vpsConnector } from "../providers";
import { createdTarget } from "../provision/created";
import { missing } from "../provision/credentials";
import type { GitHubApi } from "../provision/types";
import { primaryServer, type ReplicatedService } from "../replica/bootstrap";
import { REBUILD_COMMAND } from "../replica/commands";
import { planRebuild, type RebuildPlan, rebuildSteps, runRebuild } from "../replica/rebuild";
import { MAINTENANCE_WINDOW_TITLE } from "../retarget/texts";
import {
  gitClient,
  githubClientFromToken,
  githubCoordinates,
  provisionedElsewhereHint,
  serverAddress,
} from "../shared";
import { askClosed, type ServerClosedReading } from "../shared/closed";
import { codeOf } from "../shared/errors";
import { refuseOnCloud } from "../shared/managed-cloud";
import { cloudServerName } from "../shared/servers";
import { pollUntil } from "../shared/wait";
import { type OtherAppsServices, requireNoOtherApps } from "../shares/guard";
import { serverShell } from "../status/servers";
import { checkHealth, siteUrl, type VerifyCheckContext } from "../verify/checks";
import { defaultDnsResolver, defaultTlsConnect } from "../verify/net";
import { requireNoDeployAtWork } from "./deploy-at-work";
import { READ_TIMEOUT_MS } from "./hosts";
import { requireNoOtherChange } from "./other-hold";
import { cloudProviders, type ProviderSnapshot, providerSnapshots, serverApi } from "./provider";
import {
  NOTHING_TAKEN,
  requireNoDeployOrMove,
  type SnapshotRun,
  snapshotRun,
  snapshotTarget,
  unseenDeployLines,
} from "./run";
import {
  plannedRelogin,
  REBUILT,
  reloginBinding,
  reloginRestoredServer,
  restoredKeyLines,
  restoredKeys,
  restoredKeysNote,
  serverReloginLines,
} from "./server-relogin";
import { SERVER_SNAPSHOT_ID, snapshotIdAt } from "./store";
import type { SnapshotEntry, SnapshotServices } from "./types";

/** How long the app may take to answer after a rebuild, and how often it is asked. */
const HEALTH_WAIT_MS = 5 * 60_000;

/** {@link HEALTH_WAIT_MS}, or the plan's `deploy.healthTimeoutSeconds` when that is longer. */
function healthWaitMs(plan: DeployPlan): number {
  return Math.max(HEALTH_WAIT_MS, (plan.deploy.healthTimeoutSeconds ?? 0) * 1000);
}
const HEALTH_INTERVAL_MS = 10_000;

/**
 * Collaborators of the whole-server commands: the snapshot commands' ones, a provider's price
 * catalogue, and the waits between the app's health checks after a restore. Each defaults to
 * the real one.
 */
export interface ServerSnapshotServices extends SnapshotServices {
  /**
   * The repository's deploy runs and deploy pause, which a restore after a rotation holds (default:
   * a client with the user's token; `null` means no token).
   */
  github?: GitHubApi | null;
  /** A provider's prices (default: its connector's catalogue, live with a token). */
  catalog?: (provider: CloudProvider) => ComputeCatalog;
  /** Waits between health checks (default: real time). */
  sleep?: (ms: number) => Promise<void>;
  /** Monotonic milliseconds for the health checks' wait (default `Date.now`). */
  now?: () => number;
  /**
   * The look at the app's server for apps from other repositories before a restore (default: SSH
   * with the deploy key and ssh-host's `inspectHost`).
   */
  otherApps?: OtherAppsServices;
}

export interface TakeServerSnapshotOptions {
  /** `--server-name <name>`: one of the app's extra servers (018) instead of the app's server. */
  serverName?: string;
  /** `--stop`: shut the server down for the snapshot and start it again, approved first. */
  stop?: boolean;
  services?: ServerSnapshotServices;
}

export interface RestoreServerOptions {
  /**
   * `--skip-other-apps-check`: go on when OpsCrew can't look at the server for other apps that
   * share it, or when only their kept data is there. It never covers an app that runs there, and
   * approves nothing.
   */
  skipOtherAppsCheck?: boolean;
  services?: ServerSnapshotServices;
}

/** A whole server's snapshot at its provider. */
export interface ServerSnapshotResult {
  /** The provider's id of the snapshot. */
  id: string;
  /** Where it is, in words: `at Hetzner Cloud (server shop-staging)`. */
  where: string;
  server: NonNullable<SnapshotEntry["server"]>;
}

/** A snapshot `opscrew snapshot --server` took. */
export interface TakenServerSnapshot extends ServerSnapshotResult {
  /** Its billed size in GB, once the provider reports it. */
  sizeGb?: number;
  /** Its monthly price at the provider's rate (excluding VAT or tax), when both are known. */
  monthly?: Money;
}

/** A server `opscrew restore --server` rebuilt; it throws when the app does not answer after. */
export interface RestoredServer extends ServerSnapshotResult {
  /** False when this computer does not know the server's address, so the app was not checked. */
  checked: boolean;
  /** Non-fatal post-restore cleanup warnings reported by the provider connector. */
  warnings?: readonly string[];
}

/**
 * `--server` refused for a second app (FR-3011): the server is the one OpsCrew created for `first`,
 * whose whole-server snapshots and restores are that app's; this app's data has its own.
 */
function sharedServer(run: SnapshotRun, first: string, command: string): OpsCrewError {
  const { flags } = run;
  return refusedBeforeChange(
    "PHASE_PRECONDITION",
    `This app shares the server OpsCrew created for "${first}", and \`${command}\` works on that whole server, which is "${first}"'s.`,
    `\`opscrew snapshot${flags}\` takes a snapshot of this app's data, \`opscrew snapshot list${flags}\` shows them and \`opscrew restore <id>${flags}\` restores one.`,
  );
}

/** The first app whose server `run`'s app shares, when it is a second app. */
function firstAppOf(run: SnapshotRun): string | undefined {
  const { target } = run.plan;
  return target.provider === "own" ? target.shares?.app : undefined;
}

/** `--server` refused where OpsCrew created no server, naming the data snapshot instead. */
function noProviderServer(run: SnapshotRun, which: string, command: string): OpsCrewError {
  const { plan, environment, flags } = run;
  const app = plan.target.provider;
  const place =
    app === "portainer"
      ? `${environment} runs in your Portainer`
      : app === "localhost"
        ? `${environment} runs on this computer`
        : `${which === APP_SERVER ? "The app's server" : `Server ${which}`} of ${environment} is your own server`;
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `${place}, and \`${command}\` only works on a server OpsCrew created at ${orText(CLOUD_SERVER_PROVIDERS.map((id) => providerProfile(id).displayName))}, whose provider snapshots and rebuilds it. ${NOTHING_CHANGED}`,
    {
      hint: `\`opscrew snapshot${flags}\` takes a snapshot of the app's data there, \`opscrew snapshot list${flags}\` shows them and \`opscrew restore <id>${flags}\` restores one.`,
    },
  );
}

/** `CREDENTIALS_MISSING` for `provider`'s token. */
function noToken(run: SnapshotRun, provider: CloudProvider): OpsCrewError {
  return missing(
    providerProfile(provider).displayName,
    vpsConnector(provider, run.deps).credentials,
  );
}

/** A server OpsCrew created, found at its provider. */
interface FoundServer {
  provider: CloudProvider;
  api: ServerSnapshotApi;
  server: AppServer;
  /**
   * Its location and size in the plan; absent for an own server OpsCrew created, which the user
   * owns and whose snapshots have no price.
   */
  target?: { location: string; serverType: string };
}

/** What a whole-server command does to the server it finds, for {@link serverToSnapshot}'s refusals. */
export interface ServerAction {
  /** The verb: `snapshot`, `reboot`. */
  verb: string;
  /** The sentence that says nothing changed: {@link NOTHING_TAKEN}. */
  nothing: string;
  /** The refusal where OpsCrew created no server (`which`: `app` or an extra server's name). */
  noServer: (run: SnapshotRun, which: string) => OpsCrewError;
}

const SNAPSHOT_ACTION: ServerAction = {
  verb: "snapshot",
  nothing: NOTHING_TAKEN,
  noServer: (run, which) => noProviderServer(run, which, "opscrew snapshot --server"),
};

/**
 * The server `--server-name` names (default the app's) with its provider and API, found there;
 * `action` words the refusals (default the snapshot's).
 */
export async function serverToSnapshot(
  run: SnapshotRun,
  which: string,
  action: ServerAction = SNAPSHOT_ACTION,
): Promise<FoundServer> {
  const { plan, environment, flags } = run;
  const extra = plan.servers?.find((server) => server.name === which);
  if (which !== APP_SERVER && extra === undefined) {
    const names = (plan.servers ?? []).map((server) => server.name);
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${environment} has no server ${which}. ${action.nothing}`,
      {
        hint:
          names.length === 0
            ? `Leave --server-name out: ${environment} has only the app's server.`
            : `Name one of ${names.join(", ")} with --server-name, or leave it out for the app's server.`,
      },
    );
  }
  const target = extra === undefined ? plan.target : extra.target;
  // The app's own server OpsCrew created goes through the provider that created it (ADR 0029, D15).
  const created = extra === undefined ? createdTarget(plan) : undefined;
  const cloud = isCloudProvider(target.provider) && "serverType" in target ? target : undefined;
  const provider = created?.provider ?? cloud?.provider;
  if (provider === undefined) throw action.noServer(run, which);
  const profile = providerProfile(provider);
  const api = serverApi(run, provider);
  if (api === undefined) throw noToken(run, provider);
  const name = which === APP_SERVER ? plan.app.name : cloudServerName(plan, which);
  const named = (await api.findAppServers(plan.app.name, [name])).filter((s) => s.name === name);
  const [server] = named;
  if (server === undefined || named.length > 1) {
    const { console: where, noun } = destroyTexts(provider);
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      server === undefined
        ? `OpsCrew found no ${noun} ${name} of ${environment} at ${profile.displayName}. ${action.nothing}`
        : `Several ${noun}s at ${profile.displayName} are named ${name}, so OpsCrew cannot tell which one to ${action.verb}. ${action.nothing}`,
      {
        hint: `Check the ${noun}s in ${where} (\`opscrew drift${flags}\` shows what changed outside OpsCrew), then try again.`,
      },
    );
  }
  return { provider, api, server, ...(cloud === undefined ? {} : { target: cloud }) };
}

/** `€0.011`: a rate with the digits it has, unlike {@link formatMoney}'s two. */
function rateText(rate: Money): string {
  return `${rate.currency === "EUR" ? "€" : "$"}${rate.amount}`;
}

/** `sizeGb` at `rate` a month. */
function priceOf(sizeGb: number, rate: Money): Money {
  return { amount: sizeGb * rate.amount, currency: rate.currency };
}

/** `€0.44`, or `under €0.01` for an amount two decimals would show as nothing. */
function priceText(price: Money): string {
  return price.amount < 0.005
    ? `under ${formatMoney({ ...price, amount: 0.01 })}`
    : formatMoney(price);
}

/**
 * The provider's snapshot rate, the server's disk size and the snapshots its price includes (where
 * the provider includes them), from its price catalogue.
 */
async function prices(
  deps: PhaseDeps,
  services: ServerSnapshotServices,
  { provider, target }: FoundServer & { target: NonNullable<FoundServer["target"]> },
): Promise<{ extras: ProviderExtras; diskGb?: number; includedSnapshots?: number }> {
  const catalog = services.catalog?.(provider) ?? vpsConnector(provider, deps).catalog();
  const offer = (await catalog.listOffers(target.location)).find(
    (candidate) => candidate.id === target.serverType,
  );
  const extras = await catalog.extras(target.location);
  return {
    extras,
    ...(offer === undefined ? {} : { diskGb: offer.diskGb }),
    ...(offer?.includedSnapshots === undefined
      ? {}
      : { includedSnapshots: offer.includedSnapshots }),
  };
}

/**
 * Refuses (`PHASE_PRECONDITION`) a snapshot of `found`'s server at a provider whose snapshots are
 * included in the price up to the offer's count (`snapshots.kind: "included"`) when it already has
 * that many, naming the oldest to delete; snapshots taken by hand count too, though OpsCrew lists
 * only its own.
 */
async function requireSnapshotRoom(
  run: SnapshotRun,
  { provider, api, server }: FoundServer,
  included: number | undefined,
): Promise<void> {
  if (cloudProvider(provider).offering.snapshots.kind !== "included" || included === undefined) {
    return;
  }
  const taken = await api.listSnapshots(server.id);
  const [oldest] = [...taken].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  if (taken.length < included || oldest === undefined) return;
  const { displayName } = providerProfile(provider);
  const { noun, console: where } = destroyTexts(provider);
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `The ${noun} ${server.name} already has ${plural(taken.length, "snapshot")} at ${displayName}, as many as its price includes (${included}). ${NOTHING_TAKEN}`,
    {
      hint: `Delete the oldest, ${oldest.id} taken ${formatUtc(oldest.createdAt)}, with \`opscrew snapshot delete ${oldest.id}${run.flags}\`, then try again. Snapshots taken by hand in ${where} count too.`,
    },
  );
}

/** The summary's price line before the snapshot: at most the server's whole disk. */
function priceLine(
  provider: CloudProvider,
  extras: ProviderExtras,
  diskGb?: number,
  includedSnapshots?: number,
): string {
  const { noun } = destroyTexts(provider);
  if (extras.snapshotsIncluded === true) {
    return includedSnapshots === undefined
      ? `It is included in the ${noun}'s price, up to the number its plan includes.`
      : `It is included in the ${noun}'s price, up to ${plural(includedSnapshots, "snapshot")}.`;
  }
  const rate = extras.snapshotPerGbMonth;
  if (rate === undefined) return `It is ${destroyTexts(provider).snapshotBilled}.`;
  const tax = taxLabel(rate.currency, extras.pricesIncludeVat);
  const published =
    extras.snapshotRateAsOf === undefined
      ? ""
      : ` (the published rate of ${extras.snapshotRateAsOf.slice(0, 10)})`;
  const per = `${rateText(rate)} per GB per month, ${tax}${published}`;
  return diskGb === undefined
    ? `It costs ${per}, for the size the provider bills once it is taken.`
    : `It costs up to ${priceText(priceOf(diskGb, rate))} a month: the ${noun}'s ${diskGb} GB disk at ${per}. The provider bills the snapshot's size, shown once it is taken.`;
}

/**
 * Writes what the server `which` holds in memory to its disk (`sync`) before its live snapshot: a
 * provider whose snapshot is instant (Contabo's) keeps only what reached the disk, and the data
 * the app saved in the last seconds may not have (026 research R8). A failure is said, and the
 * snapshot is taken anyway.
 */
async function writeToDisk(
  run: SnapshotRun,
  which: string,
  server: AppServer,
  noun: string,
): Promise<void> {
  const { deps, plan } = run;
  const failed = (reason: string) =>
    deps.reporter.warn(
      `OpsCrew could not write what the ${noun} ${server.name} holds in memory to its disk first (${reason}): the snapshot may miss the data the app saved in the last seconds.`,
    );
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: "write data to disk",
    target: `${noun} ${server.name}`,
    detail: `sync on ${server.name}, before its snapshot`,
  });
  try {
    const { remote } = await serverShell(deps, plan, which, run.services);
    const result = await remote.run("sync", { timeoutMs: READ_TIMEOUT_MS });
    if (result.exitCode !== 0) failed(`exit code ${result.exitCode}`);
  } catch (error) {
    failed(deps.redactor.redact(errorText(error)));
  }
}

/**
 * Takes the snapshot, shutting the server down first and starting it again after with `stop`.
 * The start is tried whatever happened before it; a failure says what state the server is in.
 */
async function snapshotWith(
  run: SnapshotRun,
  input: {
    provider: CloudProvider;
    api: ServerSnapshotApi;
    server: AppServer;
    /** Its name in the plan: `app` or an extra server's. */
    which: string;
    stop: boolean;
  },
): Promise<string> {
  const { deps, plan, environment } = run;
  const { provider, api, server, which, stop } = input;
  const { noun, console: where } = destroyTexts(provider);
  const stamp = snapshotIdAt(deps.clock.now());
  const request = {
    name: `opscrew-${plan.app.name}-${stamp}`,
    description: `OpsCrew snapshot of ${server.name} (${environment}), ${stamp}`,
    // Never `managed-by`, so that cleanups by that label keep the snapshot.
    labels: { "created-by": "opscrew", app: plan.app.name, env: environment, "taken-at": stamp },
  };
  const audit = (action: string, detail: string) =>
    deps.audit.append({
      kind: "provider-call",
      actor: "opscrew",
      action,
      target: `${provider} server ${server.id}`,
      ...(stop ? { decision: "approved" as const } : {}),
      detail: deps.redactor.redact(detail),
    });
  if (!stop) {
    deps.reporter.step(`Writing what the ${noun} ${server.name} holds in memory to its disk`);
    await writeToDisk(run, which, server, noun);
    deps.reporter.step(`Taking the snapshot of the ${noun} ${server.name} while it runs`);
    await audit("create snapshot", `snapshot ${request.name} of ${server.name}, live`);
    const { snapshotId } = await api.snapshotServer(server.id, request);
    await audit("snapshot ready", `snapshot ${snapshotId} of ${server.name}`);
    return snapshotId;
  }
  let snapshotId: string | undefined;
  let failure: unknown;
  let off = false;
  try {
    deps.reporter.step(`Shutting the ${noun} ${server.name} down (up to 5 minutes)`);
    await audit("shut down server", `${server.name}, for a snapshot`);
    await api.powerOff(server.id);
    off = true;
    deps.reporter.step(`Taking the snapshot of the ${noun} ${server.name}`);
    await audit("create snapshot", `snapshot ${request.name} of ${server.name}, shut down`);
    snapshotId = (await api.snapshotServer(server.id, request)).snapshotId;
    await audit("snapshot ready", `snapshot ${snapshotId} of ${server.name}`);
  } catch (error) {
    failure = error;
  }
  deps.reporter.step(`Starting the ${noun} ${server.name} again`);
  const started = await api.powerOn(server.id).then(
    () => undefined,
    (error: unknown) => error,
  );
  await audit("start server", `${server.name}: ${started === undefined ? "started" : "failed"}`);
  const startedText =
    started === undefined
      ? off
        ? `The ${noun} was started again.`
        : `OpsCrew asked the ${noun} to start again, in case its shutdown went on.`
      : `Starting the ${noun} again failed too (${errorText(started)}), so it may be off and the app offline: check it in ${where} and start it there.`;
  if (failure !== undefined) {
    throw new OpsCrewError(
      "PROVIDER_ERROR",
      deps.redactor.redact(
        `OpsCrew could not take the snapshot of the ${noun} ${server.name}: ${errorText(failure)}. ${startedText}`,
      ),
      { hint: `Check its snapshots in ${where}, then try again.` },
    );
  }
  if (started !== undefined) {
    throw new OpsCrewError(
      "PROVIDER_ERROR",
      deps.redactor.redact(
        `OpsCrew took the snapshot ${snapshotId} of the ${noun} ${server.name}, but could not start the ${noun} again: ${errorText(started)}. It is off, so the app is offline.`,
      ),
      { hint: `Start the ${noun} in ${where}, then run \`opscrew verify${run.flags}\`.` },
    );
  }
  return snapshotId as string;
}

/** Refuses a whole-server snapshot at AWS, Azure or Google Cloud (feature 104, FR-10411). */
function refuseServerDisk({ plan, flags }: SnapshotRun): void {
  refuseOnCloud(
    plan,
    "snapshot or restore the disk of a server",
    `\`opscrew snapshot${flags}\` backs up the app's database there, and the app itself is deployed again from its image.`,
  );
}

/**
 * `opscrew snapshot --server` on the environment `deps` belong to: refused on own servers OpsCrew
 * did not create, Portainer, this computer and while a deploy or a move runs; otherwise shows what
 * it costs (at most the server's disk at the provider's snapshot rate) and that attached volumes
 * are not in it, or, for an own server OpsCrew created, that its snapshot has no price and lives
 * and dies with it, then takes the provider's snapshot of the app's server (or `--server-name`'s),
 * while it runs after writing its memory to its disk, or with `--stop` shut down after approving
 * that downtime and started again. The result has its billed size and monthly price, once known
 * (never for an own server OpsCrew created).
 * @throws OpsCrewError `PHASE_PRECONDITION` for each refusal, `INVALID_INPUT` for an unknown
 * `--server-name`, `CREDENTIALS_MISSING` without the provider's token, `APPROVAL_REFUSED` when the
 * downtime is not approved, `PROVIDER_ERROR` when the provider fails.
 */
export async function takeServerSnapshot(
  deps: PhaseDeps,
  options: TakeServerSnapshotOptions = {},
): Promise<TakenServerSnapshot> {
  const run = await snapshotRun(deps, options.services);
  const { environment, flags } = run;
  await requireNoUnmigratedRuntimeSwitch(deps, run.plan, `opscrew snapshot --server${flags}`, {
    flags,
  });
  refuseServerDisk(run);
  const which = options.serverName ?? APP_SERVER;
  const stop = options.stop === true;
  const first = firstAppOf(run);
  if (first !== undefined) throw sharedServer(run, first, "opscrew snapshot --server");
  if (snapshotTarget(run) !== "servers") {
    throw noProviderServer(run, which, "opscrew snapshot --server");
  }
  const found = await serverToSnapshot(run, which);
  const { provider, api, server } = found;
  await requireNoDeployOrMove(run, "take a snapshot of a server");
  // Only shutting the server down can cut a deploy off.
  const requireIdle = async (last = false) => {
    if (!stop) return;
    await requireNoDeployAtWork(
      run,
      [APP_SERVER, which],
      `opscrew snapshot --server --stop${which === APP_SERVER ? "" : ` --server-name ${which}`}${flags}`,
      { last },
    );
  };
  await requireIdle();
  const profile = providerProfile(provider);
  const { noun, console: where } = destroyTexts(provider);
  // An own server OpsCrew created (no location or size in the plan) is the user's: no price.
  const priced =
    found.target === undefined
      ? undefined
      : await prices(deps, options.services ?? {}, { ...found, target: found.target });
  if (priced !== undefined) await requireSnapshotRoom(run, found, priced.includedSnapshots);
  const lines = [
    `A snapshot of the whole ${noun} ${server.name} of ${environment} at ${profile.displayName}:`,
    stop
      ? `- The ${noun} is shut down for it and started again after: the app is offline meanwhile, usually a few minutes (up to 5 minutes to shut down cleanly, then as long as the snapshot takes).`
      : `- It is taken while the ${noun} runs. OpsCrew first writes what the ${noun} holds in memory to its disk, so the data the app saved is in it; data being written at that very moment can still be incomplete. \`opscrew snapshot --server --stop${flags}\` shuts the ${noun} down for it instead.`,
    ...(priced === undefined
      ? []
      : [`- ${priceLine(provider, priced.extras, priced.diskGb, priced.includedSnapshots)}`]),
    ...(priced === undefined
      ? [
          `- It is kept on the ${noun}'s own storage, so it lives and dies with the ${noun}: deleting the ${noun} deletes it too. OpsCrew's encrypted off-server snapshots (\`opscrew snapshot${flags}\`) stay the durable backup.`,
        ]
      : [
          `- It holds the ${noun}'s own disk only: volumes attached to it at ${profile.displayName} are not included.`,
          `- It stays at ${profile.displayName} until you delete it (\`opscrew snapshot delete <id>${flags}\`).`,
        ]),
    ...unseenDeployLines(run).map((line) => `- ${line}`),
  ];
  deps.reporter.info(lines.join("\n"));
  if (stop) {
    const approval = await deps.approvals.request({
      kind: "remote-exec",
      title: `${MAINTENANCE_WINDOW_TITLE} shut down the ${noun} ${server.name} of ${environment} for a snapshot`,
      details: lines.join("\n"),
    });
    if (!approval.approved) {
      throw new OpsCrewError("APPROVAL_REFUSED", `Nothing was stopped. ${NOTHING_TAKEN}`, {
        hint: `Run \`opscrew snapshot --server --stop${flags}\` again and approve it, or leave --stop out to take it while the ${noun} runs.`,
      });
    }
  }
  await requireIdle(true);
  const id = await snapshotWith(run, { provider, api, server, which, stop });
  const result = {
    id,
    where: `at ${profile.displayName} (${noun} ${server.name})`,
    server: { provider, id: server.id, name: server.name },
  };
  if (priced === undefined) {
    deps.reporter.success(
      `Took the snapshot ${id} of the ${noun} ${server.name} of ${environment} at ${profile.displayName}, on the ${noun}'s own storage. Delete it with \`opscrew snapshot delete ${id}${flags}\` when you no longer need it.`,
    );
    return result;
  }
  const { extras } = priced;
  const sizeGb = (await api.listSnapshots(server.id)).find((s) => s.id === id)?.sizeGb;
  const rate = extras.snapshotPerGbMonth;
  const monthly = sizeGb === undefined || rate === undefined ? undefined : priceOf(sizeGb, rate);
  const billed =
    extras.snapshotsIncluded === true
      ? `included in the ${noun}'s price`
      : sizeGb === undefined
        ? `${profile.displayName} does not report its size yet; \`opscrew snapshot list${flags}\` shows it later`
        : monthly === undefined
          ? `${sizeGb} GB, ${destroyTexts(provider).snapshotBilled}`
          : `${sizeGb} GB, ${priceText(monthly)} a month ${taxLabel(monthly.currency, extras.pricesIncludeVat)}`;
  deps.reporter.success(
    `Took the snapshot ${id} of the ${noun} ${server.name} of ${environment} at ${profile.displayName} (${billed}). Delete it in ${where} or with \`opscrew snapshot delete ${id}${flags}\` when you no longer need it.`,
  );
  return {
    ...result,
    ...(sizeGb === undefined ? {} : { sizeGb }),
    ...(monthly === undefined ? {} : { monthly }),
  };
}

/**
 * The restore's approval text: what is lost, what stays, the protection's lift, and `more` (what
 * follows the rebuild) before the typed name. At a provider whose snapshots are included in the
 * price (`snapshots.kind: "included"`), it says first that the rebuild deletes the snapshots of the
 * server taken after this one (`snapshots`: those OpsCrew lists, of every server). The snapshot of
 * an own server OpsCrew created (`created`) holds every disk the server has, and its rollback keeps
 * the snapshots taken after it.
 */
function restoreLines(
  found: ProviderSnapshot,
  snapshots: readonly ProviderSnapshot[],
  more: readonly string[],
  created: boolean,
): string[] {
  const { entry } = found;
  const server = entry.server as NonNullable<SnapshotEntry["server"]>;
  const profile = providerProfile(server.provider);
  const noun = profile.serverNoun;
  // A created server's rollback keeps the snapshots taken after it.
  const newer =
    !created && cloudProvider(server.provider).offering.snapshots.kind === "included"
      ? snapshots
          .map((other) => other.entry)
          .filter(
            (other) =>
              other.server?.provider === server.provider &&
              other.server.id === server.id &&
              Date.parse(other.taken) > Date.parse(entry.taken),
          )
      : [];
  return [
    `The snapshot ${entry.id} of the ${noun} ${server.name}, taken ${formatUtc(entry.taken)}, ${entry.where}.`,
    ...(newer.length === 0
      ? []
      : [
          `It is not the newest: ${profile.displayName} deletes the ${noun}'s snapshots taken after it when it rebuilds from it, ${listText(newer.map((other) => other.id))} and any taken by hand.`,
        ]),
    `${profile.displayName} rebuilds the ${noun} from it in place: its disk is replaced by the snapshot's, so everything written on it since, the app's data, version and settings included, is lost for good. Its addresses and firewall stay.`,
    ...(profile.deleteProtection
      ? [
          `The ${noun}'s delete and rebuild protection is lifted for the rebuild and set again right after it, whether it succeeds or fails.`,
        ]
      : []),
    created
      ? `Every disk of the ${noun} goes back to the snapshot.`
      : `Volumes attached to the ${noun} are not in the snapshot and are not changed.`,
    `The app is offline until the ${noun} has started from the snapshot; OpsCrew then checks that it answers.`,
    ...more,
    `Typing ${server.name} approves it.`,
  ];
}

/**
 * What {@link appHealth} says when the answer wasn't the app's own, in sentences; undefined when the
 * app answered or failed to.
 */
export function unaskedApp(health: CheckResult): string | undefined {
  if (health.status !== "skip" && health.status !== "warn") return undefined;
  return [health.message, health.remediation].filter((text) => text !== undefined).join(" ");
}

/**
 * The app's health endpoint, as `opscrew verify` checks it, polled until it answers 200 or 5
 * minutes have passed. `skip` or `warn`: nobody asked the app itself, as its maintenance page (feature
 * 107) or Cloudflare Access's login page answers there ({@link unaskedApp}).
 * `undefined` when this computer does not know where the app is.
 */
export async function appHealth(
  run: SnapshotRun,
  services: Pick<ServerSnapshotServices, "sleep" | "now">,
): Promise<CheckResult | undefined> {
  const { deps, plan, flags } = run;
  let url = siteUrl(plan);
  if (url === undefined) {
    const address = await serverAddress(deps, plan);
    if (address !== undefined) {
      deps.redactor.addName(address.ipv4, "server-address");
      if (address.ipv6 !== undefined) deps.redactor.addName(address.ipv6, "server-address");
    }
    url = siteUrl(plan, address);
  }
  if (url === undefined) return undefined;
  const ctx: VerifyCheckContext = {
    plan,
    resolver: defaultDnsResolver,
    fetch: deps.fetch,
    tlsConnect: defaultTlsConnect,
    tcpConnect: defaultTcpConnect,
    now: deps.clock.now(),
    deployRuns: async () => undefined,
    flag: flags,
  };
  let last: CheckResult | undefined;
  await pollUntil(
    async () => {
      last = await checkHealth(url, ctx);
      return last.status === "fail" ? undefined : true;
    },
    {
      timeoutMs: healthWaitMs(plan),
      intervalMs: HEALTH_INTERVAL_MS,
      ...(services.sleep === undefined ? {} : { sleep: services.sleep }),
      ...(services.now === undefined ? {} : { now: services.now }),
    },
  );
  // pollUntil checks at least once.
  return last as CheckResult;
}

/**
 * `opscrew restore --server <id>` on the environment `deps` belong to: refused on own servers
 * OpsCrew did not create, Portainer, this computer and while a deploy or a move runs, or a
 * promotion or anything else holds the app ({@link requireNoOtherChange}); otherwise
 * finds the whole-server snapshot `id` among those OpsCrew took of the app's servers, asks the
 * destroy-grade approval (`allowDestroy`, the server's name typed, `--confirm <name>` in a script;
 * its hash covers the snapshot, the server and the text), rebuilds that server from it in place through its
 * connector, and checks that the app answers, as `opscrew verify` does. A PostgreSQL standby whose
 * primary or standby runs on that server (057) is copied again within the same plan once the
 * server is back, before that check ({@link restoredStandbys}). When the rotation record
 * says a service on that server was rotated after the snapshot was taken (025, T2520), the restore
 * also pauses the app's deploys in GitHub from before the rebuild (refused while another pause
 * holds them) and, once the server is back, gives each service behind its current values again
 * ({@link reloginRestoredServer}); a failure from the rebuild on keeps the deploys paused until the
 * restore is run again to its end.
 * @throws OpsCrewError `INVALID_INPUT` for an id that isn't a provider's, `PHASE_PRECONDITION`
 * for each refusal and an unknown id, `APPROVAL_REFUSED` when the name is not typed,
 * `PROVIDER_ERROR` when the rebuild fails, `COMMAND_FAILED` when the app does not answer after,
 * and the failed step's error of giving the services their current values.
 */
export async function restoreServerSnapshot(
  deps: PhaseDeps,
  id: string,
  options: RestoreServerOptions = {},
): Promise<RestoredServer> {
  if (!SERVER_SNAPSHOT_ID.test(id)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${id} is no whole-server snapshot's id. ${NOTHING_CHANGED}`,
      { hint: "`opscrew snapshot list` shows each snapshot's id and kind." },
    );
  }
  const run = await snapshotRun(deps, options.services);
  const { environment, flags } = run;
  await requireNoUnmigratedRuntimeSwitch(deps, run.plan, `opscrew restore --server${flags}`, {
    flags,
  });
  refuseServerDisk(run);
  const first = firstAppOf(run);
  if (first !== undefined) throw sharedServer(run, first, "opscrew restore --server");
  const providers = snapshotTarget(run) === "servers" ? cloudProviders(run) : [];
  if (providers.length === 0) throw noProviderServer(run, APP_SERVER, "opscrew restore --server");
  const tokenless = providers.find((provider) => serverApi(run, provider) === undefined);
  if (tokenless !== undefined) throw noToken(run, tokenless);
  await requireNoDeployOrMove(run, "restore a server from a snapshot");
  const snapshots = await providerSnapshots(run);
  const found = snapshots.find((candidate) => candidate.entry.id === id);
  if (found === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${environment} has no whole-server snapshot ${id} that OpsCrew took. ${NOTHING_CHANGED}`,
      {
        hint: `\`opscrew snapshot list${flags}\` shows its snapshots; the whole-server ones are of kind server.`,
      },
    );
  }
  const server = found.entry.server as NonNullable<SnapshotEntry["server"]>;
  const profile = providerProfile(server.provider);
  const noun = profile.serverNoun;
  const services = options.services ?? {};
  const again = `opscrew restore --server ${id}${flags}`;
  // The app's server, by whatever name it has now (only an extra server's name leaves the look
  // out): not while apps from other repositories share it (FR-3012).
  const extra = (run.plan.servers ?? []).find(
    (candidate) => cloudServerName(run.plan, candidate.name) === server.name,
  );
  if (extra === undefined) {
    await requireNoOtherApps(deps, run.plan, "restoring the whole server", again, {
      skip: options.skipOtherAppsCheck,
      services: services.otherApps,
    });
  }
  const keys = await restoredKeys(run, found.entry);
  // Elsewhere than on GitHub OpsCrew never pauses the deploys, so there is no pause to respect; nor
  // where the user releases the app, whose server's own lock was looked at above.
  const repository = async () => {
    await requirePipeline(
      deps.paths,
      run.plan,
      `restore the whole server to ${id}, from before a credential on it was rotated,`,
    );
    if (!onGitHub(run.plan.cicd)) {
      const { displayName } = gitPlatformByCicdProvider(run.plan.cicd.provider);
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `A credential on this server was rotated after the snapshot ${id} was taken, so the restore would have to pause the app's deploys while it gives the services their current values again, and OpsCrew can't pause them on ${displayName}. ${NOTHING_CHANGED}`,
        {
          hint: `Restore a data snapshot instead (\`opscrew snapshot list${flags}\`, then \`opscrew restore <id>${flags}\`), or a whole-server one taken after the rotation.`,
        },
      );
    }
    const api = services.github === undefined ? await githubClientFromToken(deps) : services.github;
    if (!api) throw new Error("requireNoDeployOrMove checks the GitHub token first.");
    return { api, ...(await githubCoordinates(gitClient(deps), deps.env)) };
  };
  const relogin = await plannedRelogin(run, found.entry, repository);
  const standbys = restoredStandbys(run.plan, extra?.name ?? APP_SERVER, flags);
  // The snapshot may be from before the app closed for maintenance (107).
  const closed = await closedApp(run, extra?.name ?? APP_SERVER, services);
  // Read now: the approval names it, and nothing about it can fail once the server is rebuilt.
  const page = closed === undefined || closed === "open" ? undefined : await pageFor(run);
  const lines = restoreLines(
    found,
    snapshots,
    [
      ...(relogin === undefined ? [] : serverReloginLines(relogin)),
      ...restoredKeyLines(keys, flags),
      ...standbys.flatMap((standby) => [
        `Then OpsCrew copies the standby of ${standby.service.name} again (\`opscrew db replica rebuild\`), since the restore replaced a data folder that replication can't follow:`,
        ...standby.lines,
      ]),
      ...(closed === undefined
        ? [
            `OpsCrew can't tell now whether the app is closed for maintenance, since its servers don't answer. If it is, the rebuild may open it: close it again with \`opscrew maintenance on${flags}\` once the ${noun} is back.`,
          ]
        : closed === "open"
          ? []
          : [
              `The app is closed for maintenance, and this snapshot may be from before it closed: the ${noun} may let visitors in and run the app's workers from its start until OpsCrew closes the app there again, right after the rebuild. It closes with ${page?.words}.`,
            ]),
    ],
    // Only the app's server is ever one OpsCrew created for an own target (ADR 0029, D15).
    extra === undefined && createdTarget(run.plan)?.provider === server.provider,
  );
  const hash = sha256Hex(
    JSON.stringify({
      provider: server.provider,
      server: server.id,
      name: server.name,
      snapshot: id,
      lines,
      ...(relogin === undefined ? {} : { relogin: reloginBinding(relogin) }),
    }),
  );
  if (relogin !== undefined) {
    await requireNoOtherPause(deps, relogin.github, run.plan, { own: hash, again, flags });
  }
  const github =
    onGitHub(run.plan.cicd) && !releasedByUser(run.plan) ? await repository() : undefined;
  const unread = new Set<string>();
  const requireAlone = async (last = false) => {
    await requireNoDeployAtWork(run, [APP_SERVER, extra?.name ?? APP_SERVER], again, { last });
    await requireNoOtherChange(run, github, {
      server: extra?.name ?? APP_SERVER,
      own: hash,
      again,
      unread,
    });
  };
  await requireAlone();
  const approval = await deps.approvals.request({
    kind: "remote-exec",
    title: `Rebuild the ${noun} ${server.name} of ${environment} from the snapshot ${id}`,
    details: [...lines, ...unseenDeployLines(run), `Restore hash: ${hash}`].join("\n"),
    planHash: hash,
    allowDestroy: true,
    confirmPhrase: server.name,
  });
  if (!approval.approved) {
    throw new OpsCrewError(
      "APPROVAL_REFUSED",
      `The ${noun} ${server.name} was not rebuilt${approval.reason === undefined ? "" : `: ${approval.reason}`}. ${NOTHING_CHANGED}`,
      {
        hint: `Run \`${again}\` again and type ${server.name} (in a script: --confirm ${server.name} --approve ${hash}).`,
      },
    );
  }
  const audit = (action: string, detail: string) =>
    deps.audit.append({
      kind: "provider-call",
      actor: "opscrew",
      action,
      target: `${server.provider} server ${server.id}`,
      decision: "approved",
      detail: deps.redactor.redact(detail),
    });
  const rebuild = async (): Promise<RestoredServer> => {
    // Again, since the approval, and the wait for a running deploy, may have taken long.
    await requireAlone(true);
    deps.reporter.step(
      `Rebuilding the ${noun} ${server.name} from the snapshot ${id} (this can take several minutes)`,
    );
    await audit("rebuild server", `${server.name} from snapshot ${id} (${hash})`);
    let rebuildWarnings: readonly string[] = [];
    try {
      const rebuilt = await found.api.rebuild(server.id, id);
      rebuildWarnings = rebuilt?.warnings ?? [];
    } catch (error) {
      await audit("rebuild failed", `${server.name} from snapshot ${id}: ${errorText(error)}`);
      throw error;
    }
    await audit("server rebuilt", `${server.name} from snapshot ${id}`);
    for (const warning of rebuildWarnings) {
      deps.reporter.warn(deps.redactor.redact(warning));
      await audit("rebuild warning", `${server.name}: ${warning}`);
    }
    const result = {
      id,
      where: found.entry.where,
      server,
      ...(rebuildWarnings.length > 0 ? { warnings: rebuildWarnings } : {}),
    };
    if (page !== undefined && closed !== undefined && closed !== "open") {
      deps.reporter.step(`Closing the app again on the ${noun} ${server.name}`);
      try {
        const keeps = await closeAgain(deps, run.plan, extra?.name ?? APP_SERVER, closed, page, {
          ...(services.remote === undefined ? {} : { remote: services.remote }),
          ...(services.sleep === undefined ? {} : { sleep: services.sleep }),
          ...(services.now === undefined ? {} : { now: services.now }),
        });
        await audit("app closed again", server.name);
        if (keeps === false) {
          deps.reporter.warn(
            `The snapshot ${id} brought back OpsCrew's programs or the app's site from a version that can't keep an app closed, so visitors may not get the maintenance page, and a restart of the ${noun} may start the app. Run \`opscrew provision${flags}\` now: it updates them, and the app stays closed.`,
          );
        }
      } catch (error) {
        throw new OpsCrewError(
          "COMMAND_FAILED",
          deps.redactor.redact(
            `Rebuilt the ${noun} ${server.name} from the snapshot ${id}, but could not close the app there again, so it may be open: ${errorText(error)}`,
          ),
          { hint: `Close it with \`opscrew maintenance on${flags}\`.` },
        );
      }
    }
    // The services first: the app may not answer before they take its current values again.
    const given =
      relogin === undefined
        ? []
        : await reloginRestoredServer(run, relogin, { id, hash, again }, services);
    let plan = run.plan;
    for (const standby of standbys) {
      plan = await runRebuild(deps, plan, standby, rebuildSteps(deps, plan, services));
    }
    const minutes = Math.ceil(healthWaitMs(plan) / 60_000);
    deps.reporter.step(`Checking that the app answers (up to ${minutes} minutes)`);
    const health = await appHealth(run, services);
    if (health?.status === "fail") {
      throw new OpsCrewError(
        "COMMAND_FAILED",
        deps.redactor.redact(
          `Rebuilt the ${noun} ${server.name} from the snapshot ${id}, but the app did not answer within ${minutes} minutes: ${health.message}`,
        ),
        health.remediation === undefined ? {} : { hint: deps.redactor.redact(health.remediation) },
      );
    }
    const note =
      given.length === 0
        ? ""
        : `, gave ${listText(given)} ${given.length === 1 ? "its" : "their"} current values again`;
    if (health === undefined) {
      deps.reporter.warn(
        `Rebuilt the ${noun} ${server.name} from the snapshot ${id}${note}, but OpsCrew does not know the server's address on this computer, so it did not check the app: ${provisionedElsewhereHint(`opscrew verify${flags}`)}.`,
      );
      const provision = restoredKeysNote(keys, flags);
      if (provision !== undefined) deps.reporter.info(provision);
      return { ...result, checked: false };
    }
    deps.reporter.success(
      deps.redactor.redact(
        `Rebuilt the ${noun} ${server.name} of ${environment} from the snapshot ${id}${note}${unaskedApp(health) === undefined ? `, and the app answers: ${health.message}` : `. ${unaskedApp(health)}`}`,
      ),
    );
    const provision = restoredKeysNote(keys, flags);
    if (provision !== undefined) deps.reporter.info(provision);
    return { ...result, checked: health.status === "pass" };
  };
  if (relogin === undefined) return rebuild();
  // Pausing the deploys replaces the pause there now.
  await requireAlone();
  return withDeploysPausedUntilDone(
    deps,
    relogin.github,
    run.plan,
    {
      ...(services.sleep === undefined ? {} : { sleep: services.sleep }),
      ...(services.now === undefined ? {} : { now: services.now }),
    },
    { command: again, hash, restore: { server: id } },
    () =>
      rebuild().catch((error: unknown) => {
        throw keptPaused(error, again);
      }),
  );
}

/**
 * How the app is closed for maintenance (107), as its servers say before `server` is rebuilt: `open`
 * too for a server without a copy of the app, undefined when none of them answers.
 */
async function closedApp(
  { deps, plan }: SnapshotRun,
  server: string,
  services: ServerSnapshotServices,
): Promise<ServerClosedReading | "open" | undefined> {
  const names = maintenanceServers(plan).map(({ name }) => name);
  if (!canClose(plan) || !names.includes(server)) return "open";
  const said = await Promise.all(
    names.map(async (name) => {
      const shell = await serverShell(
        deps,
        plan,
        name,
        services.remote === undefined ? {} : { remote: services.remote },
      ).catch(() => undefined);
      return shell === undefined ? undefined : askClosed(shell.remote, plan.app.name);
    }),
  );
  const closed = said.filter(
    (each): each is ServerClosedReading => each !== undefined && each !== "open",
  );
  return closed.find((each) => each !== "unreadable") ?? closed[0] ?? said.find((each) => each);
}

/**
 * The page the rebuilt server closes the app with, and the approval's words for it: OpsCrew's when the
 * user's own can't be used, so that the app closes all the same.
 */
async function pageFor({
  deps,
  plan,
}: SnapshotRun): Promise<{ html: string; sha256: string; words: string }> {
  const own = { html: CLOSED_PAGE_HTML, sha256: sha256Hex(CLOSED_PAGE_HTML) };
  try {
    const { html, sha256, file } = await readMaintenancePage(deps.paths, plan);
    return { html, sha256, words: `${file ?? "OpsCrew's page"} (SHA-256 ${sha256})` };
  } catch (error) {
    if (!(error instanceof OpsCrewError)) throw error;
    const why = error.message.replace(NOTHING_CHANGED, "").replace(/[.\s]+$/, "");
    return { ...own, words: `OpsCrew's page (SHA-256 ${own.sha256}), since ${why}` };
  }
}

/**
 * The standbys a whole-server restore of `server` (`app` or an extra server's name) copies again
 * (plan 22.): each recorded one whose primary or standby runs there, since the restore replaces a
 * data folder that replication can't follow. Each passes the rebuild's guard before anything
 * changes.
 * @throws OpsCrewError `PHASE_PRECONDITION` when a standby's record fails the guard.
 */
function restoredStandbys(plan: DeployPlan, server: string, flags: string): RebuildPlan[] {
  return plan.services
    .filter(
      (service): service is ReplicatedService =>
        service.enabled &&
        plan.deployment.replicas?.[service.name] !== undefined &&
        (primaryServer(service) === server || postgresReplica(service)?.server === server),
    )
    .map((service) => planRebuild(plan, service, `${REBUILD_COMMAND} ${service.name}${flags}`));
}

/**
 * `error` of a restore after a rotation, once the rebuild began: the app's deploys stay paused (a
 * deploy would give the app values the restored data does not accept yet) until the restore is run
 * again to its end.
 */
function keptPaused(error: unknown, again: string): unknown {
  if (!isUserFacingError(error)) return error;
  // A message from before the rebuild's point of view (the app's settings, rotate.sh's input).
  const said = error.message.replace(/\s+$/, "").replace(/ ?Nothing was changed\.$/, ` ${REBUILT}`);
  return new OpsCrewError(
    codeOf(error),
    `${said} The app's deploys stay paused (${DEPLOY_PAUSED_VARIABLE}) until \`${again}\` runs to its end: a deploy would give the app current values that the restored data does not accept yet.`,
    {
      hint: `${error.hint ?? "Fix what it names."} Then run \`${again}\` again: it rebuilds the server from the snapshot again and gives the services their current values.`,
      cause: error,
    },
  );
}
