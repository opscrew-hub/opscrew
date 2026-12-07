/**
 * `opscrew reboot [--server-name <name>] [--no-wait]` (issue #200): cleanly restarts a cloud
 * server OpsCrew created through its provider's API, after a SHA-256 hash-bound approval, and
 * polls the app's health endpoint until it answers 200 again.
 *
 * Refuses non-cloud targets (own servers, Portainer, localhost, managed hosting, static sites,
 * and shared-server second apps) and refuses while a deploy or move is in progress. Never runs
 * ad-hoc shell mutations and never touches IaC state.
 */
import type {
  ApprovalRequest,
  AppServer,
  CheckResult,
  RemoteExec,
  ServerSnapshotApi,
} from "@opscrew/contracts";
import { canonicalJson, errorText, listText, OpsCrewError, orText, sha256Hex } from "@opscrew/core";
import {
  APP_SERVER,
  type CloudProvider,
  isCloudProvider,
  webProcessOf,
} from "@opscrew/plan-schema";
import { defaultTcpConnect } from "@opscrew/secops";
import type { PhaseDeps } from "../context";
import { destroyTexts } from "../destroy/texts";
import { refusedBeforeChange } from "../previews/host";
import { NOTHING_CHANGED } from "../promote/shared";
import { providerProfile, VPS_PROVIDERS, vpsConnector } from "../providers";
import { missing } from "../provision/credentials";
import type { GitHubApi } from "../provision/types";
import { provisionedElsewhereHint, serverAddress } from "../shared";
import { cloudServerName } from "../shared/servers";
import { pollUntil } from "../shared/wait";
import { type OtherAppsServices, otherAppsOnServer } from "../shares/guard";
import { READ_TIMEOUT_MS } from "../snapshot/hosts";
import { requireNoDeployOrMove, type SnapshotRun, snapshotRun } from "../snapshot/run";
import { serverShell } from "../status/servers";
import { checkHealth, siteUrl, type VerifyCheckContext } from "../verify/checks";
import { defaultDnsResolver, defaultTlsConnect } from "../verify/net";

/** Bumped whenever the reboot plan's canonical hash payload changes. */
export const REBOOT_PLAN_VERSION = 1;

/** Prefix of a server-reboot approval request's title. */
export const REBOOT_TITLE_PREFIX = "Reboot ";

/** Command run read-only over SSH to check whether unattended-upgrades requested a reboot. */
export const REBOOT_REQUIRED_CMD = "test -f /var/run/reboot-required && echo yes || echo no";

/**
 * Brief settle delay after `api.restart()` before the first health check, so providers whose
 * restart call returns asynchronously (Contabo, Scaleway, Vultr) begin shutting down before we
 * poll `/up`.
 */
const REBOOT_SETTLE_MS = 15_000;

/** How long the app may take to answer after a reboot, and how often it is polled. */
const HEALTH_WAIT_MS = 5 * 60_000;
const HEALTH_INTERVAL_MS = 10_000;

/** Default timer for the post-restart settle delay. */
function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * True for a server-reboot approval request (a hash-bound `remote-exec` request whose title starts
 * with {@link REBOOT_TITLE_PREFIX}). Lets `NonInteractiveApprovalHandler` accept `--approve <hash>`
 * in scripts and GitHub Actions without adding a new `ApprovalKind`.
 */
export function isServerRebootRequest(request: ApprovalRequest): boolean {
  return (
    request.kind === "remote-exec" &&
    request.title.startsWith(REBOOT_TITLE_PREFIX) &&
    request.planHash !== undefined &&
    request.allowDestroy !== true &&
    request.confirmPhrase === undefined
  );
}

/** Side effects injectable in tests; each defaults to the real implementation. */
export interface RebootServices {
  /** Provider server API (default: `vpsConnector(provider, deps).servers`). */
  serverSnapshots?: (provider: CloudProvider) => ServerSnapshotApi | undefined;
  /** GitHub client for checking running deploys (default: from user's token; `null` = no token). */
  github?: GitHubApi | null;
  /** Read-only SSH shell for checking `/var/run/reboot-required` (default: deploy key over SSH). */
  remote?: (host: string) => RemoteExec;
  /** Best-effort check for other apps sharing the server (default: SSH + ssh-host inspectHost). */
  otherApps?: OtherAppsServices;
  /** Sleep between settle delay and health checks (default: real timer). */
  sleep?: (ms: number) => Promise<void>;
  /** Monotonic milliseconds for health check polling (default: `Date.now`). */
  now?: () => number;
}

export interface RebootOptions {
  /** `--server-name <name>`: reboot one of the app's extra servers instead of the app's server. */
  serverName?: string;
  /** Wait for the app's health endpoint to return 200 after reboot (default: `true`). */
  wait?: boolean;
  services?: RebootServices;
}

export interface RebootResult {
  server: { provider: CloudProvider; id: string; name: string };
  /** Plan server name (`app` or an extra server's name). */
  serverName: string;
  /** SHA-256 hash of the approved reboot plan. */
  planHash: string;
  /** Whether `/var/run/reboot-required` was present before reboot, when readable over SSH. */
  rebootRequired: "yes" | "no" | "unknown";
  /** True when the app's health endpoint was checked after reboot and passed. */
  checked: boolean;
  /** Plain-English note when the health check was skipped (`--no-wait`, extra server, non-web app, or unknown address). */
  skippedHealthReason?: string;
}

interface FoundRebootServer {
  provider: CloudProvider;
  api: ServerSnapshotApi;
  server: AppServer;
}

/** Refusal when the target is not a cloud server OpsCrew created. */
function refuseNonCloudTarget(run: SnapshotRun, which: string): OpsCrewError {
  const { plan, environment } = run;
  const provider = plan.target.provider;
  const supported = orText(VPS_PROVIDERS.map((id) => providerProfile(id).displayName));
  if (provider === "own") {
    if (plan.target.shares?.app !== undefined) {
      const first = plan.target.shares.app;
      return refusedBeforeChange(
        "PHASE_PRECONDITION",
        `This app shares the server OpsCrew created for "${first}", and \`opscrew reboot\` restarts that whole server, which belongs to "${first}".`,
        `Run \`opscrew reboot\` from "${first}"'s repository to reboot the shared server.`,
      );
    }
    const label = which === APP_SERVER ? "The app's server" : `Server ${which}`;
    return refusedBeforeChange(
      "PHASE_PRECONDITION",
      `${label} of ${environment} is your own server, so OpsCrew has no cloud provider API to reboot it.`,
      "Reboot it during a quiet moment with `sudo reboot` from your own login on the server, or from your hosting provider's console. The app's containers start again on their own.",
    );
  }
  if (provider === "portainer") {
    return refusedBeforeChange(
      "PHASE_PRECONDITION",
      `${environment} runs in your Portainer, so OpsCrew has no cloud provider API to reboot its host.`,
      "Reboot the Docker host yourself during a quiet moment; Portainer and the app's containers start again on their own.",
    );
  }
  if (provider === "localhost") {
    return refusedBeforeChange(
      "PHASE_PRECONDITION",
      `${environment} runs on this computer, so OpsCrew does not reboot it.`,
      "Restart your computer yourself when ready.",
    );
  }
  if (provider === "hosting") {
    return refusedBeforeChange(
      "PHASE_PRECONDITION",
      `${environment} runs on a shared hosting account, which has no cloud server for OpsCrew to reboot.`,
      "Your hosting provider manages OS updates and reboots for shared hosting accounts.",
    );
  }
  return refusedBeforeChange(
    "PHASE_PRECONDITION",
    `${environment} is a site on ${provider === "github-pages" ? "GitHub Pages" : "Cloudflare's hosting"}: it has no server to reboot. \`opscrew reboot\` only works on a server OpsCrew created at ${supported}.`,
    "Nothing to reboot for a static or serverless site.",
  );
}

/** Resolves the cloud server to reboot, checking credentials, API support, and server identity. */
async function resolveRebootServer(
  run: SnapshotRun,
  which: string,
  services: RebootServices,
): Promise<FoundRebootServer> {
  const { deps, plan, environment, flags } = run;
  if (plan.target.provider === "own" && plan.target.shares?.app !== undefined) {
    throw refuseNonCloudTarget(run, which);
  }
  const extra = plan.servers?.find((server) => server.name === which);
  if (which !== APP_SERVER && extra === undefined) {
    const names = (plan.servers ?? []).map((server) => server.name);
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${environment} has no server ${which}. ${NOTHING_CHANGED}`,
      {
        hint:
          names.length === 0
            ? `Leave --server-name out: ${environment} has only the app's server.`
            : `Name one of ${names.join(", ")} with --server-name, or leave it out for the app's server.`,
      },
    );
  }
  const target = extra === undefined ? plan.target : extra.target;
  if (!isCloudProvider(target.provider) || !("serverType" in target)) {
    throw refuseNonCloudTarget(run, which);
  }
  const provider = target.provider;
  const profile = providerProfile(provider);
  const connector = vpsConnector(provider, deps);
  const api =
    services.serverSnapshots === undefined ? connector.servers : services.serverSnapshots(provider);
  if (api === undefined) {
    throw missing(profile.displayName, connector.credentials);
  }
  const { console: where, noun } = destroyTexts(provider);
  if (typeof api.restart !== "function") {
    throw refusedBeforeChange(
      "PHASE_PRECONDITION",
      `${profile.displayName} does not support API-triggered reboots in OpsCrew yet.`,
      `Reboot the ${noun} from ${where} during a quiet moment; the app's containers start again on their own.`,
    );
  }
  const name = which === APP_SERVER ? plan.app.name : cloudServerName(plan, which);
  const named = (await api.findAppServers(plan.app.name, [name])).filter((s) => s.name === name);
  const [server] = named;
  if (server === undefined || named.length > 1) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      server === undefined
        ? `OpsCrew found no ${noun} ${name} of ${environment} at ${profile.displayName}. ${NOTHING_CHANGED}`
        : `Several ${noun}s at ${profile.displayName} are named ${name}, so OpsCrew cannot tell which one to reboot. ${NOTHING_CHANGED}`,
      {
        hint: `Check the ${noun}s in ${where} (\`opscrew drift${flags}\` shows what changed outside OpsCrew), then try again.`,
      },
    );
  }
  return { provider, api, server };
}

/** Best-effort read-only check of `/var/run/reboot-required` over SSH; never blocks reboot. */
async function probeRebootRequired(
  run: SnapshotRun,
  which: string,
  server: AppServer,
  noun: string,
  services: RebootServices,
): Promise<"yes" | "no" | "unknown"> {
  const { deps, plan } = run;
  try {
    const { remote } = await serverShell(
      deps,
      plan,
      which,
      services.remote === undefined ? {} : { remote: services.remote },
    );
    const result = await remote.run(REBOOT_REQUIRED_CMD, { timeoutMs: READ_TIMEOUT_MS });
    const answer = result.stdout.trim();
    const status =
      result.exitCode === 0 && (answer === "yes" || answer === "no") ? answer : "unknown";
    await deps.audit.append({
      kind: "remote-exec",
      actor: "opscrew",
      action: "check reboot-required (read-only)",
      target: `${noun} ${server.name}`,
      decision: "allow",
      detail: `reboot-required: ${status}`,
    });
    return status;
  } catch {
    await deps.audit.append({
      kind: "remote-exec",
      actor: "opscrew",
      action: "check reboot-required (read-only)",
      target: `${noun} ${server.name}`,
      decision: "allow",
      detail: "reboot-required: unknown (SSH unreachable or no deploy login)",
    });
    return "unknown";
  }
}

/** Polls the app's health endpoint until it answers 200 or 5 minutes pass; `undefined` when not web or address unknown. */
async function waitForAppHealth(
  run: SnapshotRun,
  services: RebootServices,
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
      return last.status === "pass" ? true : undefined;
    },
    {
      timeoutMs: HEALTH_WAIT_MS,
      intervalMs: HEALTH_INTERVAL_MS,
      ...(services.sleep === undefined ? {} : { sleep: services.sleep }),
      ...(services.now === undefined ? {} : { now: services.now }),
    },
  );
  return last as CheckResult;
}

/**
 * Cleanly reboots a cloud server OpsCrew created through its provider's API, after a SHA-256
 * hash-bound approval, then waits for the app's health endpoint to answer 200 again (unless
 * `wait: false`, an extra server, a non-web app, or the server's address is unknown on this
 * computer).
 */
export async function rebootServer(
  deps: PhaseDeps,
  options: RebootOptions = {},
): Promise<RebootResult> {
  const services = options.services ?? {};
  const run = await snapshotRun(deps, {
    ...(services.serverSnapshots === undefined
      ? {}
      : { serverSnapshots: services.serverSnapshots }),
    ...(services.github === undefined ? {} : { github: services.github }),
    ...(services.remote === undefined ? {} : { remote: services.remote }),
  });
  const { plan, environment, flags } = run;
  const which = options.serverName?.trim() || APP_SERVER;
  const wait = options.wait !== false;

  const { provider, api, server } = await resolveRebootServer(run, which, services);
  await requireNoDeployOrMove(run, "reboot a server");

  const profile = providerProfile(provider);
  const { noun, console: where } = destroyTexts(provider);
  const rebootRequired = await probeRebootRequired(run, which, server, noun, services);

  const sharedLines: string[] = [];
  if (which === APP_SERVER) {
    const others = await otherAppsOnServer(
      deps,
      plan,
      services.otherApps === undefined ? {} : { services: services.otherApps },
    );
    if (others.reached) {
      const active = [
        ...others.apps.filter((app) => app.state === "active").map((app) => app.app),
        ...others.unreadable,
      ];
      if (active.length > 0) {
        sharedLines.push(
          `- Other apps sharing this ${noun} will also be briefly offline during the reboot: ${listText(active)}.`,
        );
      }
    } else {
      sharedLines.push(
        `- OpsCrew could not check over SSH for other apps sharing this ${noun} (${others.reason}); any other app on it will also be briefly offline.`,
      );
    }
  }

  const planHash = sha256Hex(
    canonicalJson({
      version: REBOOT_PLAN_VERSION,
      action: "server-reboot",
      app: plan.app.name,
      environment,
      serverName: which,
      provider,
      serverId: server.id,
      server: server.name,
    }),
  );

  const pendingLine =
    rebootRequired === "yes"
      ? "- Pending security reboot (/var/run/reboot-required): yes — rebooting will apply pending OS/kernel updates."
      : rebootRequired === "no"
        ? "- Pending security reboot (/var/run/reboot-required): no — no reboot is currently marked as required."
        : "- Pending security reboot (/var/run/reboot-required): unknown (could not read over SSH).";

  const hasWeb = webProcessOf(plan) !== undefined;
  const waitLine = !wait
    ? "- Health check: skipped (--no-wait)."
    : which !== APP_SERVER
      ? `- Health check: skipped (${which} is an extra server; run \`opscrew verify${flags}\` once it is back).`
      : !hasWeb
        ? "- Health check: skipped (this app has no public web endpoint)."
        : "- Health check: OpsCrew will wait up to 5 minutes for the app's health endpoint to return 200.";

  const details = [
    `Reboot the ${noun} ${server.name} of ${environment} at ${profile.displayName} (id ${server.id}):`,
    pendingLine,
    `- ${profile.displayName} performs a clean restart through its API; containers start again on their own.`,
    `- The app is briefly offline while the ${noun} reboots (usually 1–2 minutes).`,
    ...sharedLines,
    waitLine,
    `Plan hash: ${planHash}`,
  ].join("\n");

  const title = `${REBOOT_TITLE_PREFIX}the ${noun} ${server.name} of ${environment} at ${profile.displayName}`;
  const approval = await deps.approvals.request({
    kind: "remote-exec",
    title,
    details,
    planHash,
  });
  await deps.audit.append({
    kind: "approval",
    actor: "user",
    action: "server-reboot",
    target: `${provider} server ${server.id}`,
    decision: approval.approved ? "approved" : "refused",
    detail: deps.redactor.redact(`planHash=${planHash}`),
  });
  if (!approval.approved) {
    const serverFlag = which === APP_SERVER ? "" : ` --server-name ${which}`;
    throw new OpsCrewError(
      "APPROVAL_REFUSED",
      `The ${noun} ${server.name} was not rebooted${approval.reason === undefined ? "" : `: ${approval.reason}`}. ${NOTHING_CHANGED}`,
      {
        hint: `Run \`opscrew reboot${serverFlag}${flags}\` again and approve it, or pass --approve ${planHash} in a script.`,
      },
    );
  }

  const auditCall = (action: string, detail: string) =>
    deps.audit.append({
      kind: "provider-call",
      actor: "opscrew",
      action,
      target: `${provider} server ${server.id}`,
      decision: "approved",
      detail: deps.redactor.redact(detail),
    });

  deps.reporter.step(`Rebooting the ${noun} ${server.name} at ${profile.displayName}`);
  await auditCall("restart server", `${server.name} (${planHash})`);
  try {
    await api.restart?.(server.id);
  } catch (error) {
    await auditCall("restart failed", `${server.name}: ${errorText(error)}`);
    throw new OpsCrewError(
      "PROVIDER_ERROR",
      deps.redactor.redact(
        `OpsCrew could not reboot the ${noun} ${server.name} at ${profile.displayName}: ${errorText(error)}`,
      ),
      { hint: `Check the ${noun}'s state in ${where}, then try again.` },
    );
  }
  await auditCall("server restarted", `${server.name}`);

  const baseResult = {
    server: { provider, id: server.id, name: server.name },
    serverName: which,
    planHash,
    rebootRequired,
  };

  if (!wait) {
    deps.reporter.success(
      `Requested a reboot of the ${noun} ${server.name} of ${environment} at ${profile.displayName} (--no-wait).`,
    );
    return { ...baseResult, checked: false, skippedHealthReason: "Skipped (--no-wait)." };
  }

  if (which !== APP_SERVER) {
    const reason = `Skipped: ${which} is an extra server with no direct web health endpoint.`;
    deps.reporter.success(
      `Requested a reboot of the ${noun} ${server.name} (${which}) of ${environment} at ${profile.displayName}. Run \`opscrew verify${flags}\` once it is back.`,
    );
    return { ...baseResult, checked: false, skippedHealthReason: reason };
  }

  if (!hasWeb) {
    const reason = "Skipped: this app has no public web health endpoint.";
    deps.reporter.success(
      `Requested a reboot of the ${noun} ${server.name} of ${environment} at ${profile.displayName}. Run \`opscrew secure${flags}\` once it is back to confirm no reboot is pending.`,
    );
    return { ...baseResult, checked: false, skippedHealthReason: reason };
  }

  const sleep = services.sleep ?? defaultSleep;
  deps.reporter.step(
    "Waiting for the server to come back and checking that the app answers (up to 5 minutes)",
  );
  await sleep(REBOOT_SETTLE_MS);
  const health = await waitForAppHealth(run, services);
  if (health === undefined) {
    const reason = `Skipped: OpsCrew does not know the server's address on this computer.`;
    deps.reporter.warn(
      `Rebooted the ${noun} ${server.name} of ${environment} at ${profile.displayName}, but OpsCrew does not know the server's address on this computer, so it did not check the app: ${provisionedElsewhereHint(`opscrew verify${flags}`)}.`,
    );
    return { ...baseResult, checked: false, skippedHealthReason: reason };
  }
  if (health.status !== "pass") {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      deps.redactor.redact(
        `Rebooted the ${noun} ${server.name} of ${environment} at ${profile.displayName}, but the app did not answer within 5 minutes: ${health.message}`,
      ),
      health.remediation === undefined ? {} : { hint: deps.redactor.redact(health.remediation) },
    );
  }

  deps.reporter.success(
    deps.redactor.redact(
      `Rebooted the ${noun} ${server.name} of ${environment} at ${profile.displayName}, and the app answers: ${health.message}`,
    ),
  );
  return { ...baseResult, checked: true };
}
