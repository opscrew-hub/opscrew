/**
 * Feature 081 (T8116; FR-8119): reads an encrypted environment's LUKS2 container state read-only
 * and formats the `opscrew status` Data line and last five unlock log lines. Produces nothing for
 * environments without `plan.dataEncryption`.
 */
import {
  type CryptFacts,
  cryptInspectScript,
  inspectCryptMoveInventory,
  parseCryptFacts,
} from "@opscrew/connector-ssh-host";
import { errorText, isUserFacingError } from "@opscrew/core";
import { IMAGES } from "@opscrew/iac-templates";
import { APP_SERVER, type DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { copiesText, type DataCopy, dataCopies, isDataEncrypted, staleCopies } from "../crypt";
import { commandFlags } from "../environments/choice";
import { hasDeployment } from "../shared";
import { READ_TIMEOUT_MS } from "../snapshot/hosts";
import type { ComponentStatusOptions } from "./run";
import { serverShell } from "./servers";

/** Parsed state of an encrypted environment's data container for `opscrew status`. */
export interface CryptStatus {
  backing: "file" | "volume";
  sizeGb: number;
  usedPercent?: number;
  unlocked: boolean;
  unlockedAt?: string;
  unlockedBy?: string;
  bootAt?: string;
  unlockLog: string[];
  /** The app's data that is still unencrypted on the server's disk, when there is any. */
  unencrypted?: DataCopy[];
  /** A move of the app's data was interrupted, and what it left beside the data. */
  interruptedMove?: { leftOver: DataCopy[] };
  /** `opscrew provision` for this environment, which finishes the move of the data. */
  finishWith?: string;
}

const SOURCE_LABELS: Readonly<Record<string, string>> = {
  check: "the scheduled check",
  deploy: "a deploy",
  user: "opscrew unlock",
};

function sourceLabel(source: string): string {
  return SOURCE_LABELS[source] ?? source;
}

function parseUnlockedMarker(marker: string | null): { at: string; source: string } | undefined {
  if (marker === null) return undefined;
  const parts = marker.trim().split(/\s+/);
  if (parts.length !== 2 || !parts[0] || !parts[1]) return undefined;
  return { at: parts[0], source: parts[1] };
}

function formatEpochUtc(seconds: number): string {
  return new Date(seconds * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/**
 * Formats the `Data:` line and (when present) the last five unlock log lines for an encrypted
 * environment (FR-8119).
 */
export function cryptStatusLines(status: CryptStatus): string[] {
  const usedPart =
    status.unlocked && status.usedPercent !== undefined ? `, ${status.usedPercent}% used` : "";
  const descriptor = `${status.backing}, ${status.sizeGb} GB${usedPart}`;
  let dataLine: string;
  if (status.unlocked) {
    const when = status.unlockedAt !== undefined ? ` at ${status.unlockedAt}` : "";
    const by = status.unlockedBy !== undefined ? ` by ${sourceLabel(status.unlockedBy)}` : "";
    dataLine = `Data: encrypted (${descriptor}), unlocked${when}${by}`;
  } else {
    const since =
      status.bootAt !== undefined
        ? `locked since the server started at ${status.bootAt}`
        : "locked since the server started";
    dataLine = `Data: encrypted (${descriptor}), ${since}`;
  }
  if (status.unencrypted !== undefined && status.unencrypted.length > 0) {
    dataLine += `. But unencrypted data is still on the server's disk: ${copiesText(status.unencrypted)}. Run \`${status.finishWith ?? "opscrew provision"}\` to finish: it moves the data in, or says how to go on when the encrypted volume holds data too`;
  }
  if (status.interruptedMove !== undefined) {
    const { leftOver } = status.interruptedMove;
    dataLine += `. A move of the app's data was interrupted${leftOver.length === 0 ? "" : `, and left on the server's disk: ${copiesText(leftOver)}`}. Run \`${status.finishWith ?? "opscrew provision"}\` to finish it`;
  }
  if (status.unlockLog.length === 0) return [dataLine];
  return [dataLine, "Recent unlocks:", ...status.unlockLog.slice(-5).map((line) => `  ${line}`)];
}

/** Converts read-only {@link CryptFacts} and optional boot epoch seconds into {@link CryptStatus}. */
export function toCryptStatus(
  plan: Pick<DeployPlan, "dataEncryption">,
  facts: CryptFacts,
  bootEpochSeconds?: number,
): CryptStatus {
  const backing = facts.backing ?? plan.dataEncryption?.backing ?? "file";
  const gib = 1024 ** 3;
  const sizeGb =
    facts.sizeBytes !== null && facts.sizeBytes > 0
      ? Math.round(facts.sizeBytes / gib)
      : (plan.dataEncryption?.sizeGb ?? 0);
  const unlocked = facts.unlockedMarker !== null && facts.mounted;
  const parsed = parseUnlockedMarker(facts.unlockedMarker);
  const usedPercent =
    unlocked && facts.sizeBytes !== null && facts.sizeBytes > 0 && facts.usedBytes !== null
      ? Math.round((facts.usedBytes / facts.sizeBytes) * 100)
      : undefined;
  const bootAt =
    bootEpochSeconds !== undefined && Number.isFinite(bootEpochSeconds) && bootEpochSeconds > 0
      ? formatEpochUtc(bootEpochSeconds)
      : undefined;
  return {
    backing,
    sizeGb,
    ...(usedPercent !== undefined ? { usedPercent } : {}),
    unlocked,
    ...(parsed !== undefined ? { unlockedAt: parsed.at, unlockedBy: parsed.source } : {}),
    ...(bootAt !== undefined ? { bootAt } : {}),
    unlockLog: facts.unlockLog.slice(-5),
  };
}

/**
 * Reads an encrypted environment's container state over SSH (read-only) and returns its status
 * lines. Returns empty lines for environments without `plan.dataEncryption` or before provision.
 */
export async function cryptStatusReport(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: ComponentStatusOptions = {},
): Promise<{ lines: string[]; crypt?: CryptStatus }> {
  if (!isDataEncrypted(plan) || !hasDeployment(plan)) return { lines: [] };
  try {
    const { remote } = await serverShell(
      deps,
      plan,
      APP_SERVER,
      options.services?.remote === undefined ? {} : { remote: options.services.remote },
    );
    const inspected = await remote.run(cryptInspectScript(plan.app.name), {
      timeoutMs: READ_TIMEOUT_MS,
    });
    if (inspected.exitCode !== 0) {
      return {
        lines: [
          deps.redactor.redact(
            `Data: encrypted (could not inspect container: ${inspected.stderr.trim() || `exit code ${inspected.exitCode}`}).`,
          ),
        ],
      };
    }
    const facts = parseCryptFacts(inspected.stdout);
    let bootEpoch: number | undefined;
    if (facts.unlockedMarker === null || !facts.mounted) {
      const btime = await remote
        .run("awk '/^btime /{print $2; exit}' /proc/stat 2>/dev/null || true", {
          timeoutMs: READ_TIMEOUT_MS,
        })
        .catch(() => undefined);
      const raw = btime?.exitCode === 0 ? btime.stdout.trim() : "";
      if (/^\d+$/.test(raw)) bootEpoch = Number(raw);
    }
    await deps.audit.append({
      kind: "remote-exec",
      actor: "opscrew",
      action: "read encrypted data status (read-only)",
      target: "server",
      decision: "allow",
    });
    const crypt = toCryptStatus(plan, facts, bootEpoch);
    // The folders and volumes left on the disk are root's.
    const left = await inspectCryptMoveInventory(remote, plan.app.name, "in", {
      rootImage: IMAGES.caddy.ref,
    }).catch(() => undefined);
    const unencrypted = left === undefined ? [] : dataCopies(left);
    const leftOver = left === undefined ? [] : staleCopies(left);
    const interrupted = leftOver.length > 0 || left?.marker !== undefined;
    if (unencrypted.length > 0 || interrupted) {
      const { root, environment, app } = deps.paths;
      if (unencrypted.length > 0) crypt.unencrypted = unencrypted;
      if (interrupted) crypt.interruptedMove = { leftOver };
      crypt.finishWith = `opscrew provision${await commandFlags(root, environment, app)}`;
    }
    return {
      lines: [
        ...cryptStatusLines(crypt),
        ...(left === undefined
          ? ["  OpsCrew could not check whether unencrypted data is left on the server's disk."]
          : []),
      ].map((line) => deps.redactor.redact(line)),
      crypt,
    };
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    return {
      lines: [
        deps.redactor.redact(
          `Data: encrypted (could not check container state: ${errorText(error)}).`,
        ),
      ],
    };
  }
}
