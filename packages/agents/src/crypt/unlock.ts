/**
 * `opscrew unlock [--env <name>] [--approve <hash>]` (feature 081, T8115; Plan design 10;
 * FR-8117, SC-8105): opens an encrypted environment's LUKS2 data container after a server restart
 * through a hash-bound approval tied to the server's current boot ID. The key comes from the
 * local SOPS/age recovery copy and is sent ONLY on standard input to
 * `sudo -n /usr/local/sbin/opscrew-unlock <app> user` — never in argv, environment, plans, logs,
 * messages or audit entries.
 */
import {
  type CryptFacts,
  cryptInspectScript,
  cryptLogPath,
  parseCryptFacts,
  UNLOCK_SCRIPT,
  UNLOCKED_BUT_HELD,
} from "@opscrew/connector-ssh-host";
import type { ApprovalRequest, RemoteExec } from "@opscrew/contracts";
import {
  canonicalJson,
  describeHold,
  errorText,
  HOLD_FILE,
  isPlanHash,
  OpsCrewError,
  parseHold,
  sha256Hex,
} from "@opscrew/core";
import { APPS_DIR, shellQuote } from "@opscrew/iac-templates";
import { APP_SERVER, type DeployPlan, readArtifact } from "@opscrew/plan-schema";
import { formatUtc } from "@opscrew/secops";
import { z } from "zod";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { NOTHING_CHANGED } from "../promote/shared";
import { type DataEncryptionKey, readDataKey, registerDataKey } from "../provision/data-encryption";
import type { ProvisionServices } from "../provision/types";
import { parseClosedReading } from "../shared/closed";
import { refuseOnCloud } from "../shared/managed-cloud";
import { hasDeployment } from "../shared/server-address";
import { READ_TIMEOUT_MS } from "../snapshot/hosts";
import { serverShell } from "../status/servers";
import {
  parseStoppedReadOutput,
  type ServerStoppedReading,
  stoppedReadCommand,
} from "../status/stopped";
import { isDataEncrypted } from "./guard";

/** Read-only command for the server's current kernel boot ID. */
const BOOT_ID_CMD = "cat /proc/sys/kernel/random/boot_id";

/** Lowercase UUID shape of `/proc/sys/kernel/random/boot_id`. */
const BOOT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const UNLOCK_TITLE = "Unlock ";

const UNLOCK_BOOT_TAIL =
  /\n- Boot ID: [0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\. [^\n]*\nPlan hash: ([0-9a-f]{64})$/;

/**
 * True for a hash-bound `opscrew unlock` approval tied to the server's current boot ID.
 * `--approve <hash>` grants it once for that boot; any other boot's hash is refused.
 */
export function isCryptUnlockRequest(request: ApprovalRequest): boolean {
  return (
    request.kind === "remote-exec" &&
    request.title.startsWith(UNLOCK_TITLE) &&
    isPlanHash(request.planHash) &&
    UNLOCK_BOOT_TAIL.exec(request.details)?.[1] === request.planHash &&
    request.allowDestroy !== true &&
    request.confirmPhrase === undefined
  );
}

/** Exact sudoers-permitted command to invoke `/usr/local/sbin/opscrew-unlock`. */
export function unlockCommand(app: string, source: "user" | "deploy" | "check"): string {
  return `sudo -n ${UNLOCK_SCRIPT} ${app} ${source}`;
}

export interface UnlockServices {
  remote?: ProvisionServices["remote"];
  /** Test seam to supply the local data key without writing to disk. */
  readDataKey?: () => Promise<DataEncryptionKey | undefined>;
}

export interface UnlockOptions {
  services?: UnlockServices;
}

export type UnlockOutcome = "unlocked" | "already";

/** What holds an app whose data was unlocked, so nothing was started, and how that ends. */
export interface UnlockHold {
  who: string;
  end: string;
}

export interface UnlockResult {
  outcome: UnlockOutcome;
  alreadyUnlocked: boolean;
  keyId?: string;
  bootId?: string;
  planHash?: string;
  stopped: boolean;
  /** Something holds the app, so it was not started. */
  held?: true;
}

/** Who holds `app`, once the unlock script said that it started nothing because of it. */
async function readHold(remote: RemoteExec, app: string, flags: string): Promise<UnlockHold> {
  const file = shellQuote(`${APPS_DIR}/${app}/${HOLD_FILE}`);
  const read = await remote
    .run(`head -n 1 ${file}`, { timeoutMs: READ_TIMEOUT_MS })
    .catch(() => undefined);
  const { who, end } = describeHold(parseHold(read?.exitCode === 0 ? read.stdout : "?"), flags);
  return {
    who,
    end: `${end} If that finds a database that isn't running, start only that one first: as the deploy user on the app's server, run \`cd ${APPS_DIR}/${app} && docker compose start <its service>\`.`,
  };
}

/**
 * Invokes `sudo -n /usr/local/sbin/opscrew-unlock <app> <source>` with `key` ONLY on stdin,
 * interprets every exit code into a plain-English message, and appends a redacted audit entry
 * recording `keyId` and `outcome` (never the key itself). `held` says what holds the app when the
 * script started nothing because of it. Shared by `opscrew unlock` and
 * `opscrew reboot`.
 */
export async function runUnlockScript(
  deps: Pick<PhaseDeps, "redactor" | "audit">,
  input: {
    remote: RemoteExec;
    app: string;
    key: string;
    keyId: string;
    source: "user" | "deploy" | "check";
    flags?: string;
  },
): Promise<{ outcome: UnlockOutcome; held?: UnlockHold }> {
  registerDataKey(deps.redactor, input.key);
  const flags = input.flags ?? "";
  const result = await input.remote.run(unlockCommand(input.app, input.source), {
    input: `${input.key}\n`,
    timeoutMs: 120_000,
  });

  if (result.exitCode === 0) {
    // Check whether a concurrent unlock (e.g., scheduled check or another CLI run) won the flock.
    const logPath = cryptLogPath(input.app);
    const tail = await input.remote
      .run(`tail -n 1 '${logPath}' 2>/dev/null || true`, { timeoutMs: READ_TIMEOUT_MS })
      .catch(() => undefined);
    const lastLine = tail?.exitCode === 0 ? tail.stdout.trim() : "";
    const outcome: UnlockOutcome = /\s+already$/.test(lastLine) ? "already" : "unlocked";
    await deps.audit.append({
      kind: "remote-exec",
      actor: "opscrew",
      action: `unlock encrypted data (${input.source})`,
      target: input.app,
      decision: "approved",
      detail: `keyId=${input.keyId} outcome=${outcome}`,
    });
    return result.stdout.includes(UNLOCKED_BUT_HELD)
      ? { outcome, held: await readHold(input.remote, input.app, flags) }
      : { outcome };
  }

  if (result.exitCode === 2) {
    await deps.audit.append({
      kind: "remote-exec",
      actor: "opscrew",
      action: `unlock encrypted data (${input.source})`,
      target: input.app,
      decision: "approved",
      detail: `keyId=${input.keyId} outcome=wrong-key`,
    });
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "The key in your secrets doesn't open this data; if you rotated it, restore the current key from your SOPS recovery copy or run from the computer that rotated it.",
      {
        hint: `Run \`opscrew secrets restore${flags}\` to pull the current key from your SOPS recovery copy, then run \`opscrew unlock${flags}\` again.`,
      },
    );
  }

  if (result.exitCode === 3) {
    await deps.audit.append({
      kind: "remote-exec",
      actor: "opscrew",
      action: `unlock encrypted data (${input.source})`,
      target: input.app,
      decision: "approved",
      detail: `keyId=${input.keyId} outcome=wrong-volume`,
    });
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The volume opened with key ${input.keyId} does not carry the marker for "${input.app}" (wrong volume). OpsCrew closed and unmounted it without starting the app.`,
      {
        hint: "Check `/etc/opscrew/crypt/<app>.conf` and the attached disk in your provider's console before unlocking again.",
      },
    );
  }

  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: `unlock encrypted data (${input.source})`,
    target: input.app,
    decision: "approved",
    detail: `keyId=${input.keyId} outcome=failed exit=${result.exitCode}`,
  });
  const detail = deps.redactor.redact(
    (result.stderr || result.stdout).trim() || `exit code ${result.exitCode}`,
  );
  throw new OpsCrewError(
    "COMMAND_FAILED",
    `OpsCrew could not unlock the encrypted data for "${input.app}": ${detail}.`,
    {
      hint: `Check \`opscrew status${flags}\` and the server's journal, then run \`opscrew unlock${flags}\` again.`,
    },
  );
}

async function readBootId(remote: RemoteExec): Promise<string | undefined> {
  try {
    const res = await remote.run(BOOT_ID_CMD, { timeoutMs: READ_TIMEOUT_MS });
    const parsed = z.string().regex(BOOT_ID_RE).safeParse(res.stdout.trim());
    return res.exitCode === 0 && parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

async function readStopped(
  remote: RemoteExec,
  app: string,
): Promise<{ stopped: ServerStoppedReading; closed: boolean }> {
  try {
    const res = await remote.run(stoppedReadCommand(app), { timeoutMs: READ_TIMEOUT_MS });
    if (res.exitCode === 0) {
      return {
        stopped: parseStoppedReadOutput(res.stdout),
        closed: parseClosedReading(res.stdout) !== undefined,
      };
    }
  } catch {
    // Not read: the unlock script looks at the markers itself.
  }
  return { stopped: { kind: "absent" }, closed: false };
}

async function readCryptFacts(remote: RemoteExec, app: string): Promise<CryptFacts> {
  const res = await remote.run(cryptInspectScript(app), { timeoutMs: READ_TIMEOUT_MS });
  if (res.exitCode !== 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `Could not inspect the encrypted data on the server: ${res.stderr.trim() || `exit code ${res.exitCode}`}. ${NOTHING_CHANGED}`,
    );
  }
  return parseCryptFacts(res.stdout);
}

/**
 * Unlocks an encrypted environment's data container after a server restart (FR-8117).
 * - Already unlocked → reports it and asks nothing.
 * - Locked → reads the data key from the local SOPS/recovery store, asks for a hash-bound
 *   approval naming the server, backing, what starts, key id and boot ID, and pipes the key
 *   straight to `sudo -n /usr/local/sbin/opscrew-unlock <app> user` on standard input.
 */
export async function unlockData(
  deps: PhaseDeps,
  options: UnlockOptions = {},
): Promise<UnlockResult> {
  const plan: DeployPlan = await readArtifact("plan", deps.paths.files.plan);
  const environment = deps.paths.environment;
  const flags = await commandFlags(deps.paths.root, environment, deps.paths.app);
  refuseOnCloud(
    plan,
    "unlock an app's data",
    "There is nothing to unlock: the cloud encrypts the disks and databases it runs with keys it keeps, and opens them itself after a restart.",
  );
  const notEnabled = () =>
    new OpsCrewError(
      "PHASE_PRECONDITION",
      `Encryption at rest is not enabled for ${environment}. ${NOTHING_CHANGED}`,
      {
        hint: "Enable `dataEncryption` in `opscrew/plan.yaml` (or run `opscrew design --encrypt-data`) and run `opscrew provision` first.",
      },
    );
  // While encryption is being turned off the plan has none any more, and the server still does:
  // the data can only be moved out of an open volume.
  const enabled = isDataEncrypted(plan);
  if (!enabled && !hasDeployment(plan)) throw notEnabled();
  const services = options.services ?? {};
  const { remote } = await serverShell(
    deps,
    plan,
    APP_SERVER,
    services.remote === undefined ? {} : { remote: services.remote },
  ).catch((error: unknown) => {
    throw enabled ? error : notEnabled();
  });

  let facts: CryptFacts;
  try {
    facts = await readCryptFacts(remote, plan.app.name);
  } catch (error) {
    if (!enabled) throw notEnabled();
    if (error instanceof OpsCrewError) throw error;
    throw new OpsCrewError(
      "COMMAND_FAILED",
      deps.redactor.redact(
        `Could not inspect the encrypted data on the server: ${errorText(error)}. ${NOTHING_CHANGED}`,
      ),
    );
  }

  if (!enabled && !facts.backingPresent) throw notEnabled();

  const { stopped, closed } = await readStopped(remote, plan.app.name);
  // Under a promotion's marker the app runs on; its hold says whether anything is started.
  const appStopped = stopped.kind === "stopped" && stopped.by === undefined;

  if (facts.unlockedMarker !== null && facts.mounted) {
    deps.reporter.info(`The encrypted data for ${environment} is already unlocked.`);
    return { outcome: "already", alreadyUnlocked: true, stopped: appStopped };
  }

  const dataKey =
    services.readDataKey !== undefined ? await services.readDataKey() : await readDataKey(deps);
  if (dataKey === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew does not have the encryption key for ${environment} on this computer. ${NOTHING_CHANGED}`,
      {
        hint: `Run \`opscrew secrets restore${flags}\` to restore it from your SOPS recovery copy, or run \`opscrew unlock${flags}\` on the computer that provisioned ${environment}.`,
      },
    );
  }
  registerDataKey(deps.redactor, dataKey.key);

  const bootId = await readBootId(remote);
  const backing = facts.backing ?? plan.dataEncryption?.backing ?? "file";
  const serverLabel =
    plan.target.provider === "own"
      ? "your own server"
      : `${plan.target.provider} server (${plan.app.name})`;

  const planHash = sha256Hex(
    canonicalJson({
      action: "crypt-unlock",
      app: plan.app.name,
      environment,
      backing,
      keyId: dataKey.keyId,
      bootId: bootId ?? null,
      startsApp: !appStopped && !closed,
    }),
  );

  const details = [
    `Unlock encrypted data for ${environment} (${plan.app.name}) on ${serverLabel}:`,
    `- Backing: ${backing === "volume" ? "attached provider volume (LUKS2)" : "encrypted container file (LUKS2)"}`,
    `- Key ID: ${dataKey.keyId} (sent only on standard input to \`opscrew-unlock ${plan.app.name} user\`; never written to disk or logs)`,
    appStopped
      ? `- Starts: mounts the encrypted data only (the app is stopped since ${formatUtc(stopped.since)} and stays stopped).`
      : closed
        ? "- Starts: opens and mounts the encrypted data, then starts the app's databases, caches and queues. The app is closed for maintenance and stays closed."
        : `- Starts: opens and mounts the encrypted data, then starts \`opscrew-crypt-${plan.app.name}.service\` and the app's containers, unless a restore, a rotation, a move or a promotion holds the app.`,
    bootId !== undefined
      ? `- Boot ID: ${bootId}. This approval works once for this boot: after a restart its hash no longer matches.`
      : "- OpsCrew could not read the server's boot ID over SSH, so only a terminal can approve this unlock: --approve does not work for it.",
    `Plan hash: ${planHash}`,
  ];

  const approval = await deps.approvals.request({
    kind: "remote-exec",
    title: `${UNLOCK_TITLE}encrypted data for ${environment} (${plan.app.name})`,
    details: details.join("\n"),
    planHash,
  });

  if (!approval.approved) {
    const again = `opscrew unlock${flags}`;
    throw new OpsCrewError(
      "APPROVAL_REFUSED",
      `The encrypted data for ${environment} was not unlocked${approval.reason === undefined ? "" : `: ${approval.reason}`}. ${NOTHING_CHANGED}`,
      {
        hint:
          bootId !== undefined
            ? `Run \`${again}\` again and approve it, or pass --approve ${planHash} in a script (valid for this boot only).`
            : `Run \`${again}\` in a terminal and approve it there.`,
      },
    );
  }
  await deps.approvals.assertApprovedRemoteExec(planHash);

  const { outcome, held } = await runUnlockScript(deps, {
    remote,
    app: plan.app.name,
    key: dataKey.key,
    keyId: dataKey.keyId,
    source: "user",
    flags,
  });

  if (held !== undefined) {
    deps.reporter.warn(
      `The encrypted data for ${environment} is unlocked. ${held.who}${UNLOCKED_BUT_HELD} ${held.end}`,
    );
  } else if (outcome === "already") {
    deps.reporter.info(`The encrypted data for ${environment} was already unlocked.`);
  } else if (appStopped) {
    deps.reporter.success(
      `Unlocked the encrypted data for ${environment} (the app stays stopped).`,
    );
  } else if (closed) {
    deps.reporter.success(
      `Unlocked the encrypted data for ${environment} (the app stays closed for maintenance).`,
    );
  } else {
    deps.reporter.success(`Unlocked the encrypted data for ${environment} and started the app.`);
  }

  return {
    outcome,
    alreadyUnlocked: false,
    keyId: dataKey.keyId,
    ...(bootId !== undefined ? { bootId } : {}),
    planHash,
    stopped: appStopped,
    ...(held === undefined ? {} : { held: true }),
  };
}
