/**
 * Advise's readings (feature 021, plan.md "5."): what its rules read about one environment,
 * gathered once per run, read-only, the independent sources at once. Each source is optional: what
 * can't be read is listed in `notRead` in plain words, never with an address, a token or a secret,
 * and the rest goes on.
 */
import { type CloudflareClient, cloudflareConnector } from "@opscrew/connector-cloudflare";
import type { GitHubClient } from "@opscrew/connector-github";
import { readCanaryStatus } from "@opscrew/connector-ssh-host";
import type { CheckResult, UserFacingError } from "@opscrew/contracts";
import { errorText, isUserFacingError, listText, OpsCrewError } from "@opscrew/core";
import { CHECK_LABEL } from "@opscrew/iac-templates";
import {
  APP_SERVER,
  type CloudProvider,
  canaryEnabled,
  type DeployPlan,
  isCloudProvider,
  isCloudTarget,
  isHostingTarget,
  isServerlessProvider,
  onGitHub,
  type Requirements,
  readOptionalArtifact,
} from "@opscrew/plan-schema";
import { couldNotRun, runHostChecks } from "@opscrew/secops";
import { knownReport } from "../benchmark/known";
import { benchmarkServer, readBenchmarkFacts } from "../benchmark/look";
import type { BenchmarkReport } from "../benchmark/report";
import { readBenchmarkStore } from "../benchmark/store";
import type { PhaseDeps } from "../context";
import { extraCatalogs } from "../design/run";
import { readEnvironmentRequirements } from "../environments/requirements";
import { ENGINE_NAMES } from "../hosting/facts";
import { sharedPreviewsLimit } from "../previews/host";
import { providerProfile, VPS_PROVIDERS } from "../providers";
import { renderedServers } from "../provision/disk-guard";
import type { ProvisionServices } from "../provision/types";
import { credentialInventory } from "../rotate/inventory";
import { canaryTrouble } from "../scaling/canary";
import { planScalesCopies, readAutoscalerLog, workerOf } from "../scaling/copies";
import { type EmailDnsReading, inspectEmailDns, type TxtResolver } from "../secure/email-dns";
import { ownServerHardening } from "../secure/own";
import { plannedWebSources } from "../secure/server-firewall";
import { hostChecksFor } from "../secure/servers";
import {
  gitClient,
  githubClientFromToken,
  githubCoordinates,
  hasDeployment,
  lastHostSetup,
  lastServerSetup,
  serverWords,
} from "../shared";
import { appServers } from "../shared/servers";
import { otherAppsOnServer } from "../shares/guard";
import type { ControllerActionEntry } from "../status/controllers";
import { readReplica, replicatedServices, streamingRecorded } from "../status/replica";
import { type ResourceReading, readResources, readServerResources } from "../status/resources";
import { serverShell } from "../status/servers";
import { readTuningNeeds, tunable } from "../tuning";
import { databaseWords, readDatabase } from "./database";
import { readHistory } from "./history";
import {
  type AutoscalerReading,
  type CanaryReading,
  type DatabaseReading,
  type PriceList,
  type Readings,
  type ReplicaReading,
  type ServerHistory,
  type ServerReadings,
  THRESHOLDS,
} from "./types";

/** GitHub's reads advise makes (a `GitHubClient`, or a fake in tests). */
export type AdviseGitHub = Pick<
  GitHubClient,
  "dependabotAlerts" | "dependabotPulls" | "issuesSince" | "tokenExpiry"
>;

/** What advise reads through besides `deps`: fakes in tests. */
export interface ReadingsOptions {
  /** The servers' shells by address, the user's own server and Portainer, as `status` reads them. */
  services?: Pick<ProvisionServices, "remote" | "own" | "portainer" | "otherApps" | "engine">;
  /** GitHub's reads (default: the client of the user's token; `null`: no token). */
  github?: AdviseGitHub | null;
  /** The Cloudflare token's check (default: `CLOUDFLARE_API_TOKEN`'s client; `null`: none set). */
  cloudflare?: Pick<CloudflareClient, "verifyToken"> | null;
  /** DNS TXT lookup for email authentication checks (default: `node:dns/promises`). */
  resolveTxt?: TxtResolver;
  /** `--benchmark`: a report fetched elsewhere, beside those kept on this computer. */
  benchmark?: BenchmarkReport;
}

/** One source's lines for the report: what was read, and what couldn't be, with why. */
interface Lines {
  checked: string[];
  notRead: string[];
}

/** A source's value, when it could be read, with its lines. */
type Read<T> = Lines & { value?: T };

const DAY_MS = 86_400_000;

/** What a user-facing error says, with its next step, redacted. */
function told(deps: Pick<PhaseDeps, "redactor">): (error: UserFacingError) => string {
  return (error) => deps.redactor.redact(errorText(error));
}

/**
 * `read`'s value with `what` checked; when it fails as OpsCrew tells users (a missing login, a
 * refusal, a server out of reach), `what` not read with `why` it failed (by default what the error
 * says, redacted). Anything else is a bug and stops the run.
 */
async function attempt<T>(
  deps: Pick<PhaseDeps, "redactor">,
  what: string,
  read: () => Promise<T>,
  why: (error: UserFacingError) => string = told(deps),
): Promise<Read<T>> {
  try {
    return { value: await read(), checked: [what], notRead: [] };
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    return { checked: [], notRead: [`${what}: ${why(error)}`] };
  }
}

/**
 * Why a server couldn't be read, without the error's own text (it can name the server's address),
 * and the `command` that says more.
 */
function unreachable(command: string): (error: UserFacingError) => string {
  return (error) =>
    error.code === "PHASE_PRECONDITION"
      ? `OpsCrew could not log in to it, or this computer lacks its login or address (\`${command}\` says which)`
      : `OpsCrew could not reach it (\`${command}\` says why)`;
}

/** The figures of server `name` now, as `status` reads them. */
async function serverFigures(
  deps: PhaseDeps,
  plan: DeployPlan,
  name: string,
  services: ReadingsOptions["services"],
): Promise<ResourceReading> {
  if (name === APP_SERVER) return readResources(deps, plan, { services });
  const { remote, login } = await serverShell(deps, plan, name, services);
  return readServerResources(deps, plan, name, remote, login.own);
}

/**
 * `secure`'s host checks on server `name` over its login's shell, as `secure` runs them there (on a
 * server the user owns, with what its last setup accepts), audited as `remote-exec` without the
 * address. The results leave out their target, which is the address.
 */
async function hostChecks(
  deps: PhaseDeps,
  plan: DeployPlan,
  name: string,
  services: ReadingsOptions["services"],
): Promise<CheckResult[]> {
  const { login, docker } = await serverShell(deps, plan, name, services);
  const hardening = login.own
    ? ownServerHardening(
        await (name === APP_SERVER ? lastHostSetup(deps, plan) : lastServerSetup(deps, name)),
        login,
      )
    : undefined;
  deps.reporter.step(`Running secure's host checks on server ${name} (read-only)`);
  // The web ports' networks the plan applied, which a server's own firewall is held to.
  const web = name === APP_SERVER ? await plannedWebSources(deps.paths.root, plan) : undefined;
  const results = await runHostChecks(docker, hostChecksFor(plan, name, hardening, web));
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: "run secure's host checks (read-only)",
    target: `server ${name}`,
    decision: "allow",
  });
  return results.map(({ target: _address, ...result }) => result);
}

/** True when OpsCrew reaches server `name` over SSH: not a Portainer, this computer or a site. */
function overSsh(plan: DeployPlan, name: string): boolean {
  const { provider } = plan.target;
  return name !== APP_SERVER || isCloudProvider(provider) || provider === "own";
}

/**
 * Server `name`'s figures now and `secure`'s host checks on it, at once; a host check whose
 * command could not run is not read (without its message, which can hold the address).
 */
async function readServer(
  deps: PhaseDeps,
  plan: DeployPlan,
  name: string,
  services: ReadingsOptions["services"],
  flags: string,
): Promise<Lines & { now?: ResourceReading; checks?: CheckResult[] }> {
  const [figures, checked] = await Promise.all([
    attempt(
      deps,
      `server ${name}'s figures`,
      () => serverFigures(deps, plan, name, services),
      unreachable(`opscrew status${flags}`),
    ),
    overSsh(plan, name)
      ? attempt(
          deps,
          `secure's host checks on server ${name}`,
          () => hostChecks(deps, plan, name, services),
          unreachable(`opscrew secure${flags}`),
        )
      : Promise.resolve<Read<CheckResult[]>>({ checked: [], notRead: [] }),
  ]);
  const now = figures.value;
  const results = checked.value;
  return {
    ...(now === undefined ? {} : { now }),
    ...(results === undefined ? {} : { checks: results.filter((r) => !couldNotRun(r)) }),
    checked: [...figures.checked, ...checked.checked],
    notRead: [
      ...figures.notRead,
      ...(now?.unavailable ?? []).map((entry) => `server ${name}: ${entry}`),
      ...checked.notRead,
      ...(results ?? [])
        .filter(couldNotRun)
        .map((r) => `server ${name}'s host check "${r.title}": its command could not run`),
    ],
  };
}

/** Advise reads a database only where it has a shell. */
const ONLY_OVER_SSH = "advise reads a database only on a server it reaches over SSH";

/**
 * The statistics of each PostgreSQL service in `plan` (research R20), on the server it runs on
 * (the app's or an extra one), over the shell that reaches Docker there, audited as `remote-exec`
 * without the address. In a Portainer, on this computer and a hosting account's own database:
 * not read, with the reason.
 */
async function readDatabases(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: ReadingsOptions["services"],
  flags: string,
): Promise<Lines & { databases: DatabaseReading[] }> {
  const { target } = plan;
  if (isHostingTarget(target)) {
    const engine = target.database?.engine;
    return {
      databases: [],
      checked: [],
      notRead:
        engine === undefined
          ? []
          : [
              `the statistics of the hosting account's ${ENGINE_NAMES[engine]} database: ${ONLY_OVER_SSH}${engine === "postgres" ? "" : ", and only PostgreSQL"}`,
            ],
    };
  }
  const postgres = plan.services.filter((s) => s.kind === "postgres" && s.enabled);
  const read = await Promise.all(
    postgres.map(async (service): Promise<Read<DatabaseReading>> => {
      const server = service.server ?? APP_SERVER;
      const what = `the statistics of ${databaseWords(server, service.name)}`;
      if (!overSsh(plan, server)) {
        const where =
          target.provider === "portainer"
            ? "and it reaches your Portainer through its API"
            : "not on this computer";
        return { checked: [], notRead: [`${what}: ${ONLY_OVER_SSH}, ${where}`] };
      }
      const { value, checked, notRead } = await attempt(
        deps,
        what,
        async () => {
          const { docker } = await serverShell(deps, plan, server, services);
          deps.reporter.step(`Reading ${what} (read-only)`);
          const result = await readDatabase(docker, {
            app: plan.app.name,
            server,
            service: service.name,
            major: Number.parseInt(service.version, 10),
            granted: plan.network?.grants.some((g) => g.service === service.name) === true,
            now: () => deps.clock.now(),
            redact: (text) => deps.redactor.redact(text),
          });
          await deps.audit.append({
            kind: "remote-exec",
            actor: "opscrew",
            action: `read the statistics of PostgreSQL ${service.name} (read-only)`,
            target: `server ${server}`,
            decision: "allow",
          });
          return result;
        },
        unreachable(`opscrew status${flags}`),
      );
      // A check whose first query failed read nothing.
      const anything = value?.reading.blocked !== undefined || value?.reading.timedOut === true;
      return {
        ...(value === undefined ? {} : { value: value.reading }),
        checked: anything ? checked : [],
        notRead: [...notRead, ...(value?.notRead ?? [])],
      };
    }),
  );
  return {
    databases: read.flatMap((r) => (r.value === undefined ? [] : [r.value])),
    checked: read.flatMap((r) => r.checked),
    notRead: read.flatMap((r) => r.notRead),
  };
}

/**
 * Each streaming standby (057: recorded, not fenced) as its primary reports it, read once on the
 * primary's server with the fixed `SELECT`s (`readReplica`, audited as `remote-exec` without the
 * address). One that can't be read is in `notRead`, and the rest goes on.
 */
async function readReplicas(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: ReadingsOptions["services"],
  flags: string,
): Promise<Lines & { replicas: ReplicaReading[] }> {
  const read = await Promise.all(
    replicatedServices(plan)
      .filter((service) => streamingRecorded(plan, service))
      .map(async (service): Promise<Read<ReplicaReading>> => {
        const server = service.server ?? APP_SERVER;
        return attempt(
          deps,
          `the replication state of ${databaseWords(server, service.name)}`,
          async () => {
            const { slot, standby } = await readReplica(deps, plan, service, services);
            return {
              server,
              service: service.name,
              standby: service.replica?.server ?? APP_SERVER,
              at: deps.clock.now().toISOString(),
              state: standby.state,
              ...(slot === undefined ? {} : { slot }),
            };
          },
          unreachable(`opscrew status${flags}`),
        );
      }),
  );
  return {
    replicas: read.flatMap((r) => (r.value === undefined ? [] : [r.value])),
    checked: read.flatMap((r) => r.checked),
    notRead: read.flatMap((r) => r.notRead),
  };
}

/** Refusals further apart than this belong to two different troubles. */
const REFUSAL_GAP_MS = 15 * 60_000;
/** A last refusal older than this is over: the autoscaler, which runs each minute, went on. */
const REFUSAL_NOW_MS = 30 * 60_000;

/** How a worker's refusal is said again after another line, without its reason. */
const SAID_BEFORE = /is still held back, as said before\.$/;

/**
 * Since when the autoscaler has refused every time up to now, from its log's `entries` (oldest
 * first). `undefined` when it isn't refusing.
 * - The web copies' refusal is written on every run: the refusals at the log's end, each close to
 *   the next one.
 * - A `worker`'s is written once and stands until another line of that worker, so it counts from
 *   the first of its refusals in a row, while the log's last line, its open alert, is one.
 */
export function refusingSince(
  entries: readonly ControllerActionEntry[],
  now: Date,
): { since: string; reason: string; worker?: string } | undefined {
  const refused = (entry: ControllerActionEntry) => entry.action.startsWith("refused");
  const last = entries.at(-1);
  if (last === undefined || !refused(last)) return undefined;
  const worker = workerOf(last);
  if (worker !== undefined) {
    const own = entries.filter((entry) => workerOf(entry) === worker);
    const row = own.slice(own.findLastIndex((entry) => !refused(entry)) + 1);
    const said = row.findLast((entry) => !SAID_BEFORE.test(entry.reason)) ?? last;
    return { since: (row[0] ?? last).time, reason: said.reason, worker };
  }
  if (now.getTime() - Date.parse(last.time) > REFUSAL_NOW_MS) return undefined;
  let since = last.time;
  for (const entry of [...entries].reverse()) {
    if (!refused(entry)) break;
    if (Date.parse(since) - Date.parse(entry.time) > REFUSAL_GAP_MS) break;
    since = entry.time;
  }
  return { since, reason: last.reason };
}

/**
 * What the autoscaler left on the app's server (feature 100): its state, when its recipe was
 * installed and whether it keeps refusing. Nothing is read when the plan scales no copies.
 */
async function readScaling(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: ReadingsOptions["services"],
  flags: string,
): Promise<Read<AutoscalerReading>> {
  if (!planScalesCopies(plan)) return { checked: [], notRead: [] };
  const what = "the autoscaler's state";
  const read = await attempt(
    deps,
    what,
    async (): Promise<AutoscalerReading> => {
      const { docker } = await serverShell(deps, plan, APP_SERVER, services);
      deps.reporter.step("Reading the autoscaler's state (read-only)");
      const { controller, entries, installedAt } = await readAutoscalerLog(deps, plan, docker);
      await deps.audit.append({
        kind: "remote-exec",
        actor: "opscrew",
        action: "read the autoscaler's state (read-only)",
        target: `server ${APP_SERVER}`,
        decision: "allow",
      });
      const now = deps.clock.now();
      // An alert of a recipe that is gone stands for nothing.
      const installed = controller?.installedRecipeHash ?? installedAt;
      const refusing = installed === undefined ? undefined : refusingSince(entries, now);
      return {
        at: now.toISOString(),
        ...(controller === undefined ? {} : { controller }),
        ...(installedAt === undefined ? {} : { installedAt }),
        ...(refusing === undefined
          ? {}
          : { refusing: { ...refusing, reason: deps.redactor.redact(refusing.reason) } }),
      };
    },
    unreachable(`opscrew status${flags}`),
  );
  if (read.value === undefined || read.value.controller !== undefined) return read;
  return {
    value: read.value,
    checked: [],
    notRead: [
      `${what}: it has left none on the server yet, so advise can't say how it does (\`opscrew status${flags}\` says whether it is on)`,
    ],
  };
}

/**
 * The canary that takes a share of the visitors on the app's server, read as `opscrew canary
 * status` reads it. Nothing is read when the plan has no canary.
 */
async function readCanary(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: ReadingsOptions["services"],
  flags: string,
): Promise<Read<CanaryReading>> {
  if (!canaryEnabled(plan)) return { checked: [], notRead: [] };
  const what = "the canary release";
  const read = await attempt(
    deps,
    what,
    async () => {
      const { remote, login } = await serverShell(deps, plan, APP_SERVER, services);
      deps.reporter.step("Reading the canary release (read-only)");
      const status = await readCanaryStatus(
        remote,
        plan.app.name,
        login.own ? {} : { runAs: "login" },
      );
      await deps.audit.append({
        kind: "remote-exec",
        actor: "opscrew",
        action: "read the canary release (read-only)",
        target: `server ${APP_SERVER}`,
        decision: "allow",
      });
      return status;
    },
    unreachable(`opscrew canary status${flags}`),
  );
  const status = read.value;
  if (status === undefined) return { checked: [], notRead: read.notRead };
  const runs = status.canaryRunning || status.canaryRestarting === true;
  if (!status.rolloutEnabled || !runs) return { checked: read.checked, notRead: [] };
  if (status.canaryCreatedAt === undefined) {
    return { checked: [], notRead: [`${what}: the server didn't say since when it runs`] };
  }
  const trouble = canaryTrouble(status);
  return {
    value: {
      at: deps.clock.now().toISOString(),
      percent: status.rolloutPercentage,
      startedAt: status.canaryCreatedAt,
      ...(trouble === undefined ? {} : { trouble }),
    },
    checked: read.checked,
    notRead: [],
  };
}

/**
 * `plan` with each server OpsCrew created at the location and type provision last rendered for it
 * (`renderedServers`, as provision's disk guard reads them): the servers that run. The rules size
 * and price those, so a type `--apply` wrote that provision hasn't applied yet is a proposal the
 * plan already holds.
 */
async function asDeployed(deps: PhaseDeps, plan: DeployPlan): Promise<DeployPlan> {
  const rendered = await renderedServers(deps.paths.root, plan);
  const { target } = plan;
  const app = rendered.get(APP_SERVER);
  const servers = plan.servers?.map((server) => {
    const was = rendered.get(server.name);
    return was === undefined || server.target.provider === "own"
      ? server
      : { ...server, target: { ...server.target, ...was } };
  });
  return {
    ...plan,
    target: app !== undefined && isCloudTarget(target) ? { ...target, ...app } : target,
    ...(servers === undefined ? {} : { servers }),
  };
}

/**
 * The price lists of each server OpsCrew created in `plan` (where it runs) and, for the cost rule's
 * comparison, of the other providers in the interview's region; the catalogue of each provider is
 * read once, live with its token or the dated static list (said in `notRead`).
 */
async function priceLists(
  deps: PhaseDeps,
  plan: DeployPlan,
  requirements: Requirements | undefined,
): Promise<Lines & { lists: PriceList[] }> {
  const warnings: string[] = [];
  const catalogFor = extraCatalogs(deps, undefined, (warning) => warnings.push(warning));
  const wanted = new Map<string, { provider: CloudProvider; location: string }>();
  const want = (provider: CloudProvider, location: string) =>
    wanted.set(`${provider} ${location}`, { provider, location });
  for (const { target } of [{ target: plan.target }, ...(plan.servers ?? [])]) {
    if (isCloudTarget(target)) want(target.provider, target.location);
  }
  const { provider } = plan.target;
  const region = requirements?.region;
  if (isCloudProvider(provider) && region) {
    for (const other of VPS_PROVIDERS.filter((id) => id !== provider)) {
      for (const location of providerProfile(other).regionLocations[region]) want(other, location);
    }
  }
  if (wanted.size > 0) deps.reporter.step("Reading the providers' prices (read-only)");
  const read = await Promise.all(
    [...wanted.values()].map(({ provider, location }) =>
      attempt(
        deps,
        `${providerProfile(provider).displayName}'s prices in ${location}`,
        async (): Promise<PriceList> => {
          const catalog = await catalogFor(provider, location);
          const [offers, extras] = await Promise.all([
            catalog.listOffers(location),
            catalog.extras(location),
          ]);
          return { provider, location, offers, extras };
        },
      ),
    ),
  );
  return {
    lists: read.flatMap((r) => (r.value === undefined ? [] : [r.value])),
    checked: read.flatMap((r) => r.checked),
    notRead: [
      ...[...new Set(warnings)]
        .sort()
        .map((warning) => deps.redactor.redact(`live prices: ${warning}`)),
      ...read.flatMap((r) => r.notRead),
    ],
  };
}

/** What GitHub tells advise: Dependabot, the token's expiry, the check's issues. */
type GitHubReadings = Pick<Readings, "check"> &
  Pick<Readings["upkeep"], "dependabot" | "pulls" | "tokens">;

/**
 * Dependabot's alerts and pull requests, the GitHub token's expiry and, with the scheduled check
 * on, its issues opened since `since`, at once. A token without "Dependabot alerts: Read" is a
 * line in `notRead`, not a failure.
 */
async function readGitHub(
  deps: PhaseDeps,
  plan: DeployPlan,
  github: ReadingsOptions["github"],
  since: string,
): Promise<Lines & GitHubReadings> {
  const checkOn = plan.observability?.check?.enabled === true && onGitHub(plan.cicd);
  const what = listText([
    "Dependabot alerts",
    "Dependabot's open pull requests",
    "the GitHub token's expiry",
    ...(checkOn ? ["the scheduled check's issues"] : []),
  ]);
  const api = github === undefined ? await githubClientFromToken(deps) : github;
  if (api === null || api === undefined) {
    return {
      pulls: [],
      tokens: [],
      checked: [],
      notRead: [
        `${what}: no GitHub token is available (set GITHUB_TOKEN or run \`gh auth login\`)`,
      ],
    };
  }
  const where = await attempt(deps, what, () => githubCoordinates(gitClient(deps), deps.env));
  if (where.value === undefined) {
    return { pulls: [], tokens: [], checked: [], notRead: where.notRead };
  }
  const { owner, repo } = where.value;
  deps.reporter.step("Reading Dependabot's alerts and pull requests at GitHub (read-only)");
  const [alerts, pulls, expiry, issues] = await Promise.all([
    attempt(
      deps,
      "Dependabot alerts",
      () => api.dependabotAlerts(owner, repo),
      (error) =>
        error.code === "CREDENTIALS_INVALID"
          ? 'the GitHub token lacks the permission "Dependabot alerts: Read"; add it to the token to have them read'
          : told(deps)(error),
    ),
    attempt(deps, "Dependabot's open pull requests", () => api.dependabotPulls(owner, repo)),
    attempt(deps, "the GitHub token's expiry", () => api.tokenExpiry()),
    checkOn
      ? attempt(
          deps,
          `the scheduled check's issues of the last ${THRESHOLDS.historyDays} days`,
          () => api.issuesSince(owner, repo, CHECK_LABEL, since),
        )
      : Promise.resolve(undefined),
  ]);
  const sources = [alerts, pulls, expiry, ...(issues === undefined ? [] : [issues])];
  return {
    ...(alerts.value === undefined ? {} : { dependabot: alerts.value }),
    pulls: pulls.value ?? [],
    tokens: expiry.value === undefined ? [] : [{ service: "github", expiresAt: expiry.value }],
    ...(issues?.value === undefined ? {} : { check: issues.value }),
    checked: sources.flatMap((s) => s.checked),
    notRead: sources.flatMap((s) => s.notRead),
  };
}

/**
 * The Cloudflare token's expiry, when one is configured: Cloudflare's verify answer gives it when
 * one is set; an account-owned token, verified through the zone list, has none to read.
 */
async function readCloudflare(
  deps: PhaseDeps,
  cloudflare: ReadingsOptions["cloudflare"],
): Promise<Lines & Pick<Readings["upkeep"], "tokens">> {
  const client = cloudflare === undefined ? cloudflareConnector(deps).client : cloudflare;
  if (client === null || client === undefined) return { tokens: [], checked: [], notRead: [] };
  const what = "the Cloudflare token's expiry";
  const { value: check, checked, notRead } = await attempt(deps, what, () => client.verifyToken());
  if (check === undefined) return { tokens: [], checked, notRead };
  if (!check.ok) {
    return {
      tokens: [],
      checked: [],
      notRead: [`${what}: ${deps.redactor.redact(check.message)}`],
    };
  }
  if (check.expiresOn !== undefined) {
    return { tokens: [{ service: "cloudflare", expiresAt: check.expiresOn }], checked, notRead };
  }
  if (check.identity === "account API token") {
    return {
      tokens: [],
      checked: [],
      notRead: [`${what}: Cloudflare gives none for an account-owned token`],
    };
  }
  return { tokens: [], checked, notRead };
}

/**
 * The 14 days of each server from the self-hosted stack, when monitoring is on; what a query
 * didn't answer is listed with the server's name.
 */
async function readServerHistory(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: ReadingsOptions["services"],
  flags: string,
): Promise<Lines & { histories?: Record<string, ServerHistory> }> {
  const read = await attempt(
    deps,
    `the monitoring stack's ${THRESHOLDS.historyDays} days of figures`,
    () => readHistory(deps, plan, services),
    unreachable(`opscrew status${flags}`),
  );
  const histories = read.value;
  if (histories === undefined) return { checked: [], notRead: read.notRead };
  return {
    histories,
    checked: read.checked,
    notRead: Object.entries(histories).flatMap(([name, history]) =>
      (history.notRead ?? []).map((entry) => `server ${name}'s history: ${entry}`),
    ),
  };
}

/**
 * The memory limits of the apps from other repositories that run on the app's server OpsCrew
 * created (FR-3016), read through its deploy login as the first app's guards read them: the size
 * rules count them beside the app's. When OpsCrew couldn't look, or can't read an app's record,
 * a line in `notRead` says so, and its memory isn't counted. What was counted is checked.
 */
async function readOtherApps(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: ReadingsOptions["services"],
): Promise<Lines & { memoryMb: number }> {
  if (!isCloudTarget(plan.target) || !hasDeployment(plan)) {
    return { memoryMb: 0, checked: [], notRead: [] };
  }
  const what = "the other apps on the server";
  const found = await otherAppsOnServer(deps, plan, { services: services?.otherApps });
  if (!found.reached) {
    return {
      memoryMb: 0,
      checked: [],
      notRead: [`${what}: OpsCrew couldn't look (${found.reason})`],
    };
  }
  const active = found.apps.filter((record) => record.state === "active");
  return {
    memoryMb: active.reduce((sum, record) => sum + record.memoryMb, 0),
    checked:
      active.length === 0
        ? []
        : [
            `the memory limits of ${listText(active.map((record) => `"${record.app}"`))} on the server`,
          ],
    notRead: found.unreadable.map(
      (app) =>
        `the memory of "${app}" on the server: OpsCrew can't read its record, so the size advice doesn't count it`,
    ),
  };
}

/** Read-only SPF/DMARC lookup when the app records a sending email address on its DNS zone. */
async function readEmailDns(
  deps: PhaseDeps,
  plan: DeployPlan,
  resolveTxt: TxtResolver | undefined,
): Promise<Read<EmailDnsReading>> {
  const what = "email authentication DNS (SPF and DMARC)";
  try {
    const value = await inspectEmailDns(deps, plan, resolveTxt !== undefined ? { resolveTxt } : {});
    if (value === undefined) return { checked: [], notRead: [] };
    return { value, checked: [`${what} for ${value.domain}`], notRead: [] };
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    return { checked: [], notRead: [`${what}: ${told(deps)(error)}`] };
  }
}

/**
 * Each server's benchmark of the last year, kept on this computer or given with `--benchmark`,
 * while the server is the one it measured, and where a benchmark that was cut off left something:
 * only a server with such a report, or with a run this computer has no report of yet, is looked at.
 * @throws OpsCrewError `INVALID_INPUT` when the report given is of none of the servers.
 */
async function readBenchmarks(
  deps: PhaseDeps,
  names: readonly string[],
  options: ReadingsOptions,
): Promise<Lines & { benchmarks: Record<string, BenchmarkReport>; leftovers: string[] }> {
  const { benchmark: given, services } = options;
  const { pending, reports } = await readBenchmarkStore(deps.paths);
  const benchmarks: Record<string, BenchmarkReport> = {};
  const leftovers: string[] = [];
  const lines: Lines = { checked: [], notRead: [] };
  for (const name of names) {
    const known = [
      ...reports.filter((report) => report.server === name),
      ...(given === undefined ? [] : [given]),
    ];
    if (known.length === 0 && !pending.some((run) => run.server === name)) continue;
    const what = `the benchmark of ${serverWords(name)}`;
    const { value: facts, notRead } = await attempt(deps, what, async () =>
      readBenchmarkFacts(deps, await benchmarkServer(deps, name, services)),
    );
    lines.notRead.push(...notRead);
    if (facts !== undefined && facts.leftovers.length > 0) leftovers.push(name);
    if (facts?.serverId === undefined) continue;
    const report = knownReport(
      known,
      {
        serverId: facts.serverId,
        cpu: facts.cpu.model,
        cores: facts.cpu.cores,
        memoryMb: facts.memory.totalBytes / 1024 ** 2,
      },
      deps.clock.now(),
    );
    if (report === undefined) continue;
    benchmarks[name] = report;
    lines.checked.push(`${what} of ${report.startedAt.slice(0, 10)}`);
  }
  if (
    given !== undefined &&
    lines.notRead.length === 0 &&
    !Object.values(benchmarks).some((report) => report.runId === given.runId)
  ) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "The report given with --benchmark is of none of this app's servers as they are now, or it is more than a year old.",
      { hint: "Leave --benchmark out, or run `opscrew benchmark` for a new report." },
    );
  }
  return { ...lines, benchmarks, leftovers };
}

/**
 * Each server's kernel settings, its counters of lost work watched for some seconds and the limits
 * nearly reached (feature 106); nothing where OpsCrew can't set them.
 */
async function readTuningOf(
  deps: PhaseDeps,
  plan: DeployPlan,
  names: readonly string[],
  services: ReadingsOptions["services"],
  flags: string,
): Promise<Lines & { tuning: NonNullable<Readings["tuning"]> }> {
  if (!tunable(plan)) return { tuning: {}, checked: [], notRead: [] };
  const read = await Promise.all(
    names.map((name) =>
      attempt(
        deps,
        `the kernel settings and counters of ${serverWords(name)}`,
        () => readTuningNeeds(deps, plan, name, services ?? {}),
        // Past the login, what fails says so itself, in fixed words without the server's address.
        (error) =>
          error.code === "COMMAND_FAILED"
            ? deps.redactor.redact(error.message)
            : unreachable(`opscrew status${flags}`)(error),
      ),
    ),
  );
  return {
    tuning: Object.fromEntries(
      names.flatMap((name, i) => {
        const value = read[i]?.value;
        return value === undefined ? [] : [[name, value]];
      }),
    ),
    checked: read.flatMap((r) => r.checked),
    notRead: read.flatMap((r) => r.notRead),
  };
}

/**
 * Everything advise's rules read about `plan`'s environment, read-only: per server its figures now
 * (as `status` reads them) and its 14 days from the self-hosted stack, `secure`'s host checks, the
 * plan (each server OpsCrew created as provision last rendered it), the interview's answers, the
 * providers' prices, Dependabot's alerts and pull requests, the GitHub and Cloudflare tokens' expiry,
 * the scheduled check's issues, the credentials' dates (names and dates only, nothing
 * recorded) and each PostgreSQL service's statistics, the autoscaler's state, the canary and each server's kernel settings and counters; with what was read (`checked`). Every
 * remote command is fixed and read-only, audited by its reader as `remote-exec`. `flags` are the environment's ` --app …`/
 * ` --env …` for the commands it names.
 */
export async function readAdvice(
  deps: PhaseDeps,
  plan: DeployPlan,
  flags: string,
  options: ReadingsOptions = {},
): Promise<{ readings: Readings; checked: string[] }> {
  const at = deps.clock.now();
  const since = new Date(at.getTime() - THRESHOLDS.historyDays * DAY_MS).toISOString();
  const { services } = options;
  const names = isServerlessProvider(plan.target.provider) ? [] : appServers(plan);
  const [requirements, deployedPlan, sharedPreviews, architecture, look] = await Promise.all([
    attempt(deps, "the interview's answers", () => readEnvironmentRequirements(deps.paths)),
    asDeployed(deps, plan),
    sharedPreviewsLimit(deps.paths),
    readOptionalArtifact("architecture", deps.paths.files.architecture).catch(() => undefined),
    // A look that fails as OpsCrew tells users is not read, and the rest goes on.
    attempt(deps, "the other apps on the server", () => readOtherApps(deps, plan, services)),
  ]);
  const others: Lines & { memoryMb: number } = {
    memoryMb: look.value?.memoryMb ?? 0,
    checked: look.value?.checked ?? [],
    notRead: [...look.notRead, ...(look.value?.notRead ?? [])],
  };
  // Beside the app on its server: the previews another environment runs there, or the apps from
  // other repositories (a server with those takes no previews).
  const besideMb = (sharedPreviews?.memoryMb ?? 0) + others.memoryMb;
  const [
    prices,
    servers,
    history,
    github,
    cloudflare,
    credentials,
    databases,
    replicas,
    emailDns,
    autoscaler,
    canary,
    benchmarks,
    tuning,
  ] = await Promise.all([
    priceLists(deps, deployedPlan, requirements.value),
    Promise.all(names.map((name) => readServer(deps, plan, name, services, flags))),
    readServerHistory(deps, plan, services, flags),
    readGitHub(deps, plan, options.github, since),
    readCloudflare(deps, options.cloudflare),
    // Read only: the listing never records a token seen for the first time.
    attempt(deps, "the credentials' dates", () => credentialInventory(deps, plan)),
    // Cloudflare's hosting and GitHub Pages run no database of the plan.
    names.length === 0 ? undefined : readDatabases(deps, plan, services, flags),
    readReplicas(deps, plan, services, flags),
    readEmailDns(deps, deployedPlan, options.resolveTxt),
    readScaling(deps, plan, services, flags),
    readCanary(deps, plan, services, flags),
    readBenchmarks(deps, names, options),
    readTuningOf(deps, plan, names, services, flags),
  ]);
  const read: Lines[] = [
    requirements,
    others,
    ...servers,
    history,
    prices,
    github,
    cloudflare,
    credentials,
    ...(databases === undefined ? [] : [databases]),
    replicas,
    emailDns,
    autoscaler,
    canary,
    benchmarks,
    tuning,
  ];
  const readings: Readings = {
    at: at.toISOString(),
    servers: Object.fromEntries(
      names.flatMap((name, i): [string, ServerReadings][] => {
        const now = servers[i]?.now;
        const past = history.histories?.[name];
        return now === undefined
          ? []
          : [[name, past === undefined ? { now } : { now, history: past }]];
      }),
    ),
    plan: deployedPlan,
    ...(sharedPreviews === undefined && others.memoryMb === 0 ? {} : { besideAppMb: besideMb }),
    ...(requirements.value === undefined ? {} : { requirements: requirements.value }),
    ...(architecture === undefined ? {} : { facts: architecture.facts }),
    prices: prices.lists,
    upkeep: {
      ...(github.dependabot === undefined ? {} : { dependabot: github.dependabot }),
      pulls: github.pulls,
      tokens: [...github.tokens, ...cloudflare.tokens],
      ...(credentials.value === undefined ? {} : { credentials: credentials.value }),
      hostChecks: Object.fromEntries(
        names.flatMap((name, i) => {
          const checks = servers[i]?.checks;
          return checks === undefined ? [] : [[name, checks]];
        }),
      ),
      ...(emailDns.value === undefined ? {} : { emailDns: emailDns.value }),
    },
    ...(github.check === undefined ? {} : { check: github.check }),
    ...(databases === undefined || databases.databases.length === 0
      ? {}
      : { databases: databases.databases }),
    ...(replicas.replicas.length === 0 ? {} : { replicas: replicas.replicas }),
    ...(autoscaler.value === undefined ? {} : { autoscaler: autoscaler.value }),
    ...(canary.value === undefined ? {} : { canary: canary.value }),
    ...(Object.keys(benchmarks.benchmarks).length === 0
      ? {}
      : { benchmarks: benchmarks.benchmarks }),
    ...(Object.keys(tuning.tuning).length === 0 ? {} : { tuning: tuning.tuning }),
    ...(benchmarks.leftovers.length === 0 ? {} : { benchmarkLeftovers: benchmarks.leftovers }),
    notRead: read.flatMap((r) => r.notRead),
    flags,
  };
  return { readings, checked: ["the plan", ...read.flatMap((r) => r.checked)] };
}
