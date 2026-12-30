/**
 * `opscrew reboot [--server-name <name>] [--no-wait]` (issue #200): reboots a cloud server OpsCrew
 * created through its provider's API, after an approval bound to the plan's SHA-256 hash, then
 * waits for the app's health endpoint to answer 200 again. The reboot is a graceful shutdown
 * (never forced) followed by a start. The hash covers the server's boot ID and the other apps on
 * it, so an `--approve <hash>` works once: after the reboot, or once another app joins, it no
 * longer matches. Refuses every target where OpsCrew created no server, while a deploy or a move
 * runs, and while a restore holds the app: its data may be partly changed.
 */
import { UNLOCKED_BUT_HELD } from "@opscrew/connector-ssh-host";
import type { ApprovalRequest, AppServer, ServerSnapshotApi } from "@opscrew/contracts";
import {
  canonicalJson,
  describeHold,
  errorText,
  isPlanHash,
  listText,
  OpsCrewError,
  parseHold,
  sha256Hex,
} from "@opscrew/core";
import {
  APP_SERVER,
  type CloudProvider,
  isServerlessProvider,
  readArtifact,
  webProcessOf,
} from "@opscrew/plan-schema";
import { formatUtc } from "@opscrew/secops";
import { z } from "zod";
import type { PhaseDeps } from "../context";
import { isDataEncrypted, lockedSentenceForPlan, runUnlockScript, type UnlockHold } from "../crypt";
import { destroyTexts } from "../destroy/texts";
import { refusedBeforeChange } from "../previews/host";
import { NOTHING_CHANGED } from "../promote/shared";
import { providerProfile } from "../providers";
import { type DataEncryptionKey, readDataKey } from "../provision/data-encryption";
import { provisionedElsewhereHint } from "../shared";
import { parseClosedReading } from "../shared/closed";
import { holdUnit } from "../shared/hold-unit";
import { pollUntil } from "../shared/wait";
import { otherAppsOnServer } from "../shares/guard";
import { requireNoDeployAtWork } from "../snapshot/deploy-at-work";
import { READ_TIMEOUT_MS, serverHost } from "../snapshot/hosts";
import { readHold } from "../snapshot/other-hold";
import {
  requireNoDeployOrMove,
  type SnapshotRun,
  snapshotRun,
  unseenDeployLines,
} from "../snapshot/run";
import {
  appHealth,
  type ServerSnapshotServices,
  serverToSnapshot,
  unaskedApp,
} from "../snapshot/server";
import { serverShell } from "../status/servers";
import {
  parseStoppedReadOutput,
  type ServerStoppedReading,
  stoppedReadCommand,
} from "../status/stopped";

/** Read-only over SSH as the deploy user: the kernel's id of the server's current boot. */
export const BOOT_ID_CMD = "cat /proc/sys/kernel/random/boot_id";

const REBOOT_TITLE = "Reboot ";

/** A boot ID as the kernel writes it: a UUID in lower case. */
const BOOT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The approval's line that binds it to one boot of the server, in its one fixed place: the line
 * before the plan hash at the end of the text. A provider's status or an inspection error elsewhere
 * in the text can't pass for it.
 */
const BOOT_TAIL =
  /\n- Boot ID: [0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\. [^\n]*\nPlan hash: ([0-9a-f]{64})$/;

/**
 * True for a server reboot's approval that works once: a hash-bound `remote-exec` request titled
 * `Reboot …` whose details bind it to the server's current boot ID. `--approve <hash>` grants it;
 * any other `remote-exec` request, one without that binding (the boot ID could not be read), or
 * one that deletes something or needs a typed name, is left to the terminal.
 */
export function isServerRebootRequest(request: ApprovalRequest): boolean {
  return (
    request.kind === "remote-exec" &&
    request.title.startsWith(REBOOT_TITLE) &&
    isPlanHash(request.planHash) &&
    BOOT_TAIL.exec(request.details)?.[1] === request.planHash &&
    request.allowDestroy !== true &&
    request.confirmPhrase === undefined
  );
}

/** Stand-ins in tests; each defaults to the real one, as for `opscrew snapshot --server`. */
export type RebootServices = Pick<
  ServerSnapshotServices,
  "serverSnapshots" | "github" | "remote" | "otherApps" | "sleep" | "now"
> & {
  /** Test seam to supply the local data key for an encrypted environment. */
  readDataKey?: () => Promise<DataEncryptionKey | undefined>;
};

export interface RebootOptions {
  /** `--server-name <name>`: one of the app's extra servers instead of the app's server. */
  serverName?: string;
  /** `--no-wait`: return once the server is started again, without the health check. */
  wait?: boolean;
  services?: RebootServices;
}

export interface RebootResult {
  server: { provider: CloudProvider; id: string; name: string };
  /** True when the app's health endpoint answered after the reboot. */
  checked: boolean;
  /** True when an encrypted environment's data was unlocked after the reboot. */
  unlocked?: boolean;
}

/** The refusal where OpsCrew created no server (`which`: `app` or an extra server's name). */
function noServerToReboot(run: SnapshotRun, which: string): OpsCrewError {
  const { plan, environment } = run;
  if (plan.target.provider === "own" && plan.target.shares !== undefined) {
    const first = plan.target.shares.app;
    return refusedBeforeChange(
      "PHASE_PRECONDITION",
      `This app shares the server OpsCrew created for "${first}", and \`opscrew reboot\` reboots that whole server, which is "${first}"'s.`,
      `Run \`opscrew reboot\` from "${first}"'s repository to reboot the shared server.`,
    );
  }
  const extra = plan.servers?.find((server) => server.name === which);
  const target = (extra?.target ?? plan.target).provider;
  if (target === "own") {
    const label = which === APP_SERVER ? "The app's server" : `Server ${which}`;
    return refusedBeforeChange(
      "PHASE_PRECONDITION",
      `${label} of ${environment} is your own server, so OpsCrew has no provider API to reboot it.`,
      "Reboot it during a quiet moment with `sudo reboot` from your own login on it, or from your hosting provider's console. The app's containers start again on their own.",
    );
  }
  if (target === "portainer") {
    return refusedBeforeChange(
      "PHASE_PRECONDITION",
      `${environment} runs in your Portainer, so OpsCrew has no provider API to reboot its host.`,
      "Reboot the Docker host yourself during a quiet moment; Portainer and the app's containers start again on their own.",
    );
  }
  if (target === "localhost") {
    return refusedBeforeChange(
      "PHASE_PRECONDITION",
      `${environment} runs on this computer, so OpsCrew does not reboot it.`,
      "Restart your computer yourself when it suits you.",
    );
  }
  if (isServerlessProvider(target)) {
    return refusedBeforeChange(
      "PHASE_PRECONDITION",
      `${environment} is a site on ${target === "github-pages" ? "GitHub Pages" : "Cloudflare's hosting"}, which has no server to reboot.`,
      "Nothing to reboot for a static or serverless site.",
    );
  }
  return refusedBeforeChange(
    "PHASE_PRECONDITION",
    `${environment} runs on a managed cloud target, and \`opscrew reboot\` reboots only a server OpsCrew created at a cloud server provider.`,
    "If OpsCrew created a virtual machine there for the app (an EC2 instance, an Azure VM or a Compute Engine VM), reboot it from the provider's console during a quiet moment. Managed services such as containers and functions are updated by the provider and need no reboot.",
  );
}

/**
 * Refuses while a restore holds the app, running or unfinished: a reboot would cut it off, or start
 * something on data that may be partly changed. A server that doesn't answer refuses nothing, as
 * the reboot may be what repairs it.
 * @throws OpsCrewError `PHASE_PRECONDITION` with the commands that finish the restore.
 */
async function requireNoRestore(run: SnapshotRun, noun: string): Promise<void> {
  const text = await serverHost(run, APP_SERVER)
    .then((app) => readHold(run, app))
    .catch(() => undefined);
  const hold = text === undefined ? undefined : parseHold(text);
  if (hold?.by !== "restore") return;
  throw refusedBeforeChange(
    "PHASE_PRECONDITION",
    `A restore holds the app of ${run.environment}: it runs now, or it didn't finish and the data may be partly changed. So OpsCrew does not reboot the ${noun}.`,
    `If a restore runs now, wait until it ends. ${describeHold(hold, run.flags, holdUnit(run.plan)).end}`,
  );
}

/** The server's boot ID and stopped marker, read-only over SSH as the deploy user. */
async function readServerState(
  run: SnapshotRun,
  which: string,
  server: AppServer,
  noun: string,
  services: RebootServices,
): Promise<{ bootId: string | undefined; stopped: ServerStoppedReading; closed: boolean }> {
  const { deps, plan } = run;
  let bootId: string | undefined;
  let stopped: ServerStoppedReading = { kind: "absent" };
  let closed = false;
  try {
    const { remote } = await serverShell(
      deps,
      plan,
      which,
      services.remote === undefined ? {} : { remote: services.remote },
    );
    const result = await remote.run(BOOT_ID_CMD, { timeoutMs: READ_TIMEOUT_MS });
    const parsed = z.string().regex(BOOT_ID).safeParse(result.stdout.trim());
    if (result.exitCode === 0 && parsed.success) bootId = parsed.data;
    const stopRead = await remote
      .run(stoppedReadCommand(plan.app.name), { timeoutMs: READ_TIMEOUT_MS })
      .catch(() => undefined);
    if (stopRead !== undefined && stopRead.exitCode === 0) {
      stopped = parseStoppedReadOutput(stopRead.stdout);
      closed = parseClosedReading(stopRead.stdout) !== undefined;
    }
  } catch {
    // Unreachable or no deploy login here: the approval is left to the terminal.
  }
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: "read boot id (read-only)",
    target: `${noun} ${server.name}`,
    decision: "allow",
    detail: bootId === undefined ? "boot id: not read" : `boot id: ${bootId}`,
  });
  return { bootId, stopped, closed };
}

/** The other OpsCrew apps on the app's server, sorted, or why they could not be looked for. */
async function appsBeside(
  run: SnapshotRun,
  which: string,
  services: RebootServices,
): Promise<{ apps: string[] } | { reason: string }> {
  // Other apps share only the app's server.
  if (which !== APP_SERVER) return { apps: [] };
  const others = await otherAppsOnServer(
    run.deps,
    run.plan,
    services.otherApps === undefined ? {} : { services: services.otherApps },
  );
  if (!others.reached) return { reason: others.reason };
  const names = [...others.apps.map((app) => app.app), ...others.unreadable];
  return { apps: [...new Set(names)].sort() };
}

/**
 * Starts the server whatever its shutdown did, as `opscrew snapshot --server --stop` does, and
 * throws with the server's state and the provider's console when either step failed.
 */
async function powerCycle(
  run: SnapshotRun,
  provider: CloudProvider,
  api: ServerSnapshotApi,
  server: AppServer,
  planHash: string,
): Promise<void> {
  const { deps, flags } = run;
  const { noun, console: where } = destroyTexts(provider);
  const audit = (action: string, detail: string) =>
    deps.audit.append({
      kind: "provider-call",
      actor: "opscrew",
      action,
      target: `${provider} server ${server.id}`,
      decision: "approved",
      detail: deps.redactor.redact(detail),
    });
  let failure: unknown;
  let off = false;
  try {
    deps.reporter.step(`Shutting the ${noun} ${server.name} down gracefully (up to 5 minutes)`);
    await audit("shut down server", `${server.name}, for a reboot (${planHash})`);
    await api.powerOff(server.id);
    off = true;
  } catch (error) {
    failure = error;
  }
  deps.reporter.step(`Starting the ${noun} ${server.name} again`);
  const started = await api.powerOn(server.id).then(
    () => undefined,
    (error: unknown) => error,
  );
  await audit("start server", `${server.name}: ${started === undefined ? "started" : "failed"}`);
  if (failure !== undefined) {
    const startedText =
      started === undefined
        ? off
          ? `The ${noun} was started again.`
          : `OpsCrew asked the ${noun} to start again, in case its shutdown went on.`
        : `Starting the ${noun} again failed too (${errorText(started)}), so it may be off and the app offline: check it in ${where} and start it there.`;
    throw new OpsCrewError(
      "PROVIDER_ERROR",
      deps.redactor.redact(
        `OpsCrew could not shut the ${noun} ${server.name} down gracefully: ${errorText(failure)}. ${startedText}`,
      ),
      { hint: `Check the ${noun}'s state in ${where}, then try again.` },
    );
  }
  if (started !== undefined) {
    throw new OpsCrewError(
      "PROVIDER_ERROR",
      deps.redactor.redact(
        `OpsCrew shut the ${noun} ${server.name} down, but could not start it again: ${errorText(started)}. It is off, so the app is offline.`,
      ),
      { hint: `Start the ${noun} in ${where}, then run \`opscrew verify${flags}\`.` },
    );
  }
}

/**
 * `opscrew reboot` on the environment `deps` belong to: finds the app's server (or
 * `--server-name`'s) at its provider, reads its boot ID and the other apps on it, asks for an
 * approval bound to them, then shuts it down gracefully and starts it again, and waits for the
 * app's health endpoint (not for an extra server, a non-web app, or with `wait: false`).
 * @throws OpsCrewError `PHASE_PRECONDITION` where OpsCrew created no server and while a deploy, a
 * move or a restore runs or a restore is unfinished, `INVALID_INPUT` for an unknown `--server-name`, `CREDENTIALS_MISSING` without the
 * provider's token, `APPROVAL_REFUSED` when not approved, `PROVIDER_ERROR` when the provider
 * fails, `COMMAND_FAILED` when the app does not answer after.
 */
export async function rebootServer(
  deps: PhaseDeps,
  options: RebootOptions = {},
): Promise<RebootResult> {
  const services = options.services ?? {};
  const planned = await readArtifact("plan", deps.paths.files.plan);
  if (planned.target.provider === "kubernetes") {
    throw refusedBeforeChange(
      "PHASE_PRECONDITION",
      `${deps.paths.environment} runs in your Kubernetes cluster, whose nodes OpsCrew never manages.`,
      "Reboot a node yourself after `kubectl drain`; the cluster moves the app to another one.",
    );
  }
  const run = await snapshotRun(deps, services);
  const { plan, environment, flags } = run;
  const which = options.serverName?.trim() || APP_SERVER;
  const wait = options.wait !== false;
  const { provider, api, server } = await serverToSnapshot(run, which, {
    verb: "reboot",
    nothing: NOTHING_CHANGED,
    noServer: noServerToReboot,
  });
  await requireNoDeployOrMove(run, "reboot a server");
  const profile = providerProfile(provider);
  const { noun, console: where } = destroyTexts(provider);

  const command = `opscrew reboot${which === APP_SERVER ? "" : ` --server-name ${which}`}${flags}`;
  await requireNoDeployAtWork(run, [APP_SERVER, which], command);
  await requireNoRestore(run, noun);
  const { bootId, stopped, closed } = await readServerState(run, which, server, noun, services);
  const beside = await appsBeside(run, which, services);
  const others = "apps" in beside ? beside.apps : undefined;
  const bound = bootId !== undefined && others !== undefined;
  // Under a promotion's marker the app runs on, and its containers start again on their own.
  const appStopped = stopped.kind === "stopped" && stopped.by !== "promotion";
  const encrypted = which === APP_SERVER && isDataEncrypted(plan);
  let dataKey: DataEncryptionKey | undefined;
  if (encrypted) {
    dataKey =
      services.readDataKey !== undefined ? await services.readDataKey() : await readDataKey(deps);
    if (dataKey === undefined) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `OpsCrew does not have the encryption key for ${environment} on this computer, so it cannot unlock the data after rebooting the ${noun}. ${NOTHING_CHANGED}`,
        {
          hint: `Run \`opscrew secrets restore${flags}\` to restore the key from your SOPS recovery copy, or run \`opscrew reboot${flags}\` from the computer that provisioned ${environment}.`,
        },
      );
    }
  }
  const planHash = sha256Hex(
    canonicalJson({
      action: "server-reboot",
      app: plan.app.name,
      environment,
      serverName: which,
      provider,
      serverId: server.id,
      server: server.name,
      bootId: bootId ?? null,
      otherApps: others ?? null,
      ...(encrypted ? { encrypted: true, dataKeyId: dataKey?.keyId ?? null } : {}),
    }),
  );
  const checksApp = wait && which === APP_SERVER && webProcessOf(plan) !== undefined && !appStopped;
  const details = [
    `Reboot the ${noun} ${server.name} of ${environment} at ${profile.displayName} (id ${server.id}):`,
    `- ${profile.displayName} reports the ${noun} as "${server.status}".`,
    appStopped
      ? `- OpsCrew shuts it down gracefully, as its power button would, waits until ${profile.displayName} reports it off (up to 5 minutes), then starts it again. It never forces it off. The app is stopped (since ${formatUtc(stopped.since)}) and stays stopped.`
      : encrypted
        ? `- OpsCrew shuts it down gracefully, as its power button would, waits until ${profile.displayName} reports it off (up to 5 minutes), then starts it again. It never forces it off. ${lockedSentenceForPlan(plan)} OpsCrew unlocks the encrypted data automatically once the ${noun} is back.`
        : `- OpsCrew shuts it down gracefully, as its power button would, waits until ${profile.displayName} reports it off (up to 5 minutes), then starts it again. It never forces it off. The app's containers start again on their own.`,
    ...(encrypted && appStopped
      ? [
          `- ${lockedSentenceForPlan(plan)} OpsCrew unlocks the encrypted data once the ${noun} is back, and the app stays stopped.`,
        ]
      : []),
    ...(appStopped
      ? []
      : [`- The app is offline until the ${noun} is back, usually a few minutes.`]),
    ...("apps" in beside
      ? beside.apps.length === 0
        ? []
        : [
            `- Other apps on this ${noun}, offline with it during the reboot: ${listText(beside.apps)}.`,
          ]
      : [
          `- OpsCrew could not look for other apps on this ${noun} (${beside.reason}); any app on it is offline with it.`,
        ]),
    checksApp
      ? closed
        ? "- The app is closed for maintenance and stays closed: OpsCrew waits up to 5 minutes for its maintenance page."
        : "- OpsCrew then waits up to 5 minutes for the app's health endpoint to answer."
      : appStopped
        ? "- The app's health is not checked: the app is stopped and stays stopped."
        : !wait
          ? "- The app's health is not checked (--no-wait)."
          : which !== APP_SERVER
            ? `- The app's health is not checked on an extra server: run \`opscrew verify${flags}\` once it is back.`
            : "- The app's health is not checked: it has no public web endpoint.",
    ...unseenDeployLines(run).map((line) => `- ${line}`),
    bound
      ? `- Boot ID: ${bootId}. This approval works once: after the reboot, or once another app joins the ${noun}, its hash no longer matches.`
      : `- OpsCrew could not read ${bootId === undefined ? `the ${noun}'s boot ID` : `which apps are on the ${noun}`} over SSH, so only a terminal can approve this reboot: --approve does not work for it.`,
    `Plan hash: ${planHash}`,
  ];

  const approval = await deps.approvals.request({
    kind: "remote-exec",
    title: `${REBOOT_TITLE}the ${noun} ${server.name} of ${environment} at ${profile.displayName}`,
    details: details.join("\n"),
    planHash,
  });
  if (!approval.approved) {
    throw new OpsCrewError(
      "APPROVAL_REFUSED",
      `The ${noun} ${server.name} was not rebooted${approval.reason === undefined ? "" : `: ${approval.reason}`}. ${NOTHING_CHANGED}`,
      {
        hint: bound
          ? `Run \`${command}\` again and approve it, or pass --approve ${planHash} in a script (it works once).`
          : `Run \`${command}\` in a terminal and approve it there: without the ${noun}'s boot ID and the apps on it, a hash can't be limited to one reboot.`,
      },
    );
  }
  await deps.approvals.assertApprovedRemoteExec(planHash);
  // Again after the wait for an answer: a restore may have begun.
  await requireNoRestore(run, noun);
  await requireNoDeployAtWork(run, [APP_SERVER, which], command, { last: true });

  await powerCycle(run, provider, api, server, planHash);
  let unlocked = false;
  let hold: UnlockHold | undefined;
  if (encrypted && dataKey !== undefined) {
    deps.reporter.step("Waiting for SSH and unlocking the encrypted data (up to 5 minutes)");
    const remote = await pollUntil(
      async () => {
        try {
          const shell = await serverShell(
            deps,
            plan,
            which,
            services.remote === undefined ? {} : { remote: services.remote },
          );
          const probe = await shell.remote.run(BOOT_ID_CMD, { timeoutMs: READ_TIMEOUT_MS });
          return probe.exitCode === 0 ? shell.remote : undefined;
        } catch {
          return undefined;
        }
      },
      {
        timeoutMs: 5 * 60_000,
        intervalMs: 5_000,
        ...(services.sleep !== undefined ? { sleep: services.sleep } : {}),
        ...(services.now !== undefined ? { now: services.now } : {}),
      },
    );
    if (remote === undefined) {
      throw new OpsCrewError(
        "COMMAND_FAILED",
        `Rebooted the ${noun} ${server.name}, but SSH did not answer within 5 minutes, so the encrypted data is still locked.`,
        {
          hint: `Check the ${noun} in ${where}, then run \`opscrew unlock${flags}\`.`,
        },
      );
    }
    const { held } = await runUnlockScript(deps, {
      remote,
      app: plan.app.name,
      key: dataKey.key,
      keyId: dataKey.keyId,
      source: "user",
      flags,
    });
    unlocked = true;
    hold = held;
  }
  const result = {
    server: { provider, id: server.id, name: server.name },
    ...(encrypted ? { unlocked } : {}),
  };
  const rebooted = `Rebooted the ${noun} ${server.name} of ${environment} at ${profile.displayName}`;
  if (hold !== undefined) {
    deps.reporter.warn(
      `${rebooted} and unlocked the encrypted data. ${hold.who}${UNLOCKED_BUT_HELD} ${hold.end}`,
    );
    return { ...result, checked: false };
  }
  if (!checksApp) {
    deps.reporter.success(
      encrypted && appStopped
        ? `${rebooted}, unlocked the encrypted data, and kept the app stopped.`
        : `${rebooted}.`,
    );
    return { ...result, checked: false };
  }
  deps.reporter.step("Checking that the app answers (up to 5 minutes)");
  const health = await appHealth(run, services);
  if (health === undefined) {
    deps.reporter.warn(
      `${rebooted}, but OpsCrew does not know the server's address on this computer, so it did not check the app: ${provisionedElsewhereHint(`opscrew verify${flags}`)}.`,
    );
    return { ...result, checked: false };
  }
  const unasked = unaskedApp(health);
  if (unasked !== undefined) {
    deps.reporter.success(deps.redactor.redact(`${rebooted}. ${unasked}`));
    return { ...result, checked: false };
  }
  if (health.status !== "pass") {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      deps.redactor.redact(
        `${rebooted}, but the app did not answer within 5 minutes: ${health.message}`,
      ),
      {
        hint: deps.redactor.redact(
          `${health.remediation === undefined ? "" : `${health.remediation} `}Check the ${noun} in ${where}: its console shows whether it started and how its boot went.`,
        ),
      },
    );
  }
  deps.reporter.success(
    deps.redactor.redact(`${rebooted}, and the app answers: ${health.message}`),
  );
  return { ...result, checked: true };
}
