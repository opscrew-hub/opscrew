/**
 * Feature 081 (T8116; FR-8119): read-only drift checks for an encrypted environment's LUKS2
 * container setup — `.opscrew-crypt` marker, mount point immutable attribute, systemd unit hash,
 * and unlock/header script hashes.
 */
import {
  CRYPT_MARKER_FILE,
  cryptMarkerText,
  cryptMountPoint,
  cryptUnitPath,
  cryptUnitSha256,
  HEADER_SCRIPT,
  headerScriptSha256,
  UNLOCK_SCRIPT,
  unlockScriptSha256,
} from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { errorText, isUserFacingError } from "@opscrew/core";
import { APP_SERVER, type DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { isDataEncrypted } from "../crypt";
import { READ_TIMEOUT_MS } from "../snapshot/hosts";
import type { ComponentStatusOptions } from "../status/run";
import { serverShell } from "../status/servers";
import { AREA_TITLES, type HostDifference } from "./host";

/** Parsed read-only output of {@link cryptDriftCommand}. */
export interface CryptDriftReading {
  mounted: boolean;
  marker: string | null;
  mountAttr: string | null;
  unitSha: string | null;
  unlockSha: string | null;
  headerSha: string | null;
}

/**
 * Read-only POSIX sh command checking mount state, `.opscrew-crypt` marker, mount point attributes
 * (`lsattr -d`), systemd unit SHA-256, and unlock/header script SHA-256s.
 */
export function cryptDriftCommand(app: string): string {
  const mount = cryptMountPoint(app);
  const markerFile = `${mount}/${CRYPT_MARKER_FILE}`;
  const unit = cryptUnitPath(app);
  return [
    "set -u",
    `if mountpoint -q '${mount}' 2>/dev/null; then printf 'mounted=yes\\n'; else printf 'mounted=no\\n'; fi`,
    `if [ -f '${markerFile}' ] && [ ! -L '${markerFile}' ]; then IFS= read -r m < '${markerFile}' 2>/dev/null || m=''; printf 'marker=%s\\n' "$m"; else printf 'marker=\\n'; fi`,
    `attr=$(lsattr -d '${mount}' 2>/dev/null | awk 'NR==1{print $1}' || true); printf 'mountAttr=%s\\n' "$attr"`,
    `u=$(sha256sum '${unit}' 2>/dev/null | awk '{print $1}' || true); printf 'unitSha=%s\\n' "$u"`,
    `k=$(sha256sum '${UNLOCK_SCRIPT}' 2>/dev/null | awk '{print $1}' || true); printf 'unlockSha=%s\\n' "$k"`,
    `h=$(sha256sum '${HEADER_SCRIPT}' 2>/dev/null | awk '{print $1}' || true); printf 'headerSha=%s\\n' "$h"`,
  ].join("\n");
}

/** Parses stdout of {@link cryptDriftCommand}. */
export function parseCryptDriftOutput(stdout: string): CryptDriftReading {
  let mounted = false;
  let marker: string | null = null;
  let mountAttr: string | null = null;
  let unitSha: string | null = null;
  let unlockSha: string | null = null;
  let headerSha: string | null = null;
  const sha = (v: string) => (/^[0-9a-f]{64}$/.test(v) ? v : null);
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const k = line.slice(0, eq);
    const v = line.slice(eq + 1);
    switch (k) {
      case "mounted":
        mounted = v === "yes";
        break;
      case "marker":
        marker = v === "" ? null : v;
        break;
      case "mountAttr":
        mountAttr = v === "" ? null : v;
        break;
      case "unitSha":
        unitSha = sha(v);
        break;
      case "unlockSha":
        unlockSha = sha(v);
        break;
      case "headerSha":
        headerSha = sha(v);
        break;
    }
  }
  return { mounted, marker, mountAttr, unitSha, unlockSha, headerSha };
}

/**
 * Compares a server's {@link CryptDriftReading} against OpsCrew's expected marker, mount point
 * immutable attribute (when unmounted), unit hash, and unlock/header script hashes.
 */
export function evaluateCryptDrift(app: string, reading: CryptDriftReading): HostDifference[] {
  const title = AREA_TITLES["data-crypt"];
  const diffs: HostDifference[] = [];
  const push = (detail: string) =>
    diffs.push({ area: "data-crypt", title, detail, restoredByProvision: true });

  const mount = cryptMountPoint(app);
  const expectedMarker = cryptMarkerText(app);
  if (reading.mounted) {
    if (reading.marker === null) {
      push(
        `The encrypted data marker (${mount}/${CRYPT_MARKER_FILE}) is missing from the mounted container.`,
      );
    } else if (reading.marker !== expectedMarker) {
      push(
        `The encrypted data marker (${mount}/${CRYPT_MARKER_FILE}) does not match "${expectedMarker}".`,
      );
    }
  } else {
    if (reading.mountAttr === null || !reading.mountAttr.includes("i")) {
      push(
        `The unmounted mount point (${mount}) is missing its immutable (i) attribute; without it, Docker could write unencrypted data to the root disk while locked.`,
      );
    }
  }

  const expectedUnitSha = cryptUnitSha256(app);
  if (reading.unitSha === null) {
    push(`The systemd unit (${cryptUnitPath(app)}) is missing.`);
  } else if (reading.unitSha !== expectedUnitSha) {
    push(`The systemd unit (${cryptUnitPath(app)}) SHA-256 differs from OpsCrew's expected unit.`);
  }

  const expectedUnlockSha = unlockScriptSha256();
  if (reading.unlockSha === null) {
    push(`The unlock script (${UNLOCK_SCRIPT}) is missing.`);
  } else if (reading.unlockSha !== expectedUnlockSha) {
    push(`The unlock script (${UNLOCK_SCRIPT}) SHA-256 differs from OpsCrew's expected script.`);
  }

  const expectedHeaderSha = headerScriptSha256();
  if (reading.headerSha === null) {
    push(`The header backup script (${HEADER_SCRIPT}) is missing.`);
  } else if (reading.headerSha !== expectedHeaderSha) {
    push(
      `The header backup script (${HEADER_SCRIPT}) SHA-256 differs from OpsCrew's expected script.`,
    );
  }

  return diffs;
}

/** Runs {@link cryptDriftCommand} over `remote` and returns every drift finding. */
export async function checkCryptDriftOnRemote(
  app: string,
  remote: RemoteExec,
): Promise<HostDifference[]> {
  const res = await remote.run(cryptDriftCommand(app), { timeoutMs: READ_TIMEOUT_MS });
  if (res.exitCode !== 0) {
    throw new Error(res.stderr.trim() || `exit code ${res.exitCode}`);
  }
  return evaluateCryptDrift(app, parseCryptDriftOutput(res.stdout));
}

/**
 * Checks encryption-at-rest drift on the app's server (`data-crypt`), read-only. Returns `[]`
 * immediately for environments without `plan.dataEncryption`.
 */
export async function dataCryptDrift(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: ComponentStatusOptions["services"],
  notes: string[],
): Promise<HostDifference[]> {
  if (!isDataEncrypted(plan)) return [];
  try {
    const { remote } = await serverShell(
      deps,
      plan,
      APP_SERVER,
      services?.remote === undefined ? {} : { remote: services.remote },
    );
    return await checkCryptDriftOnRemote(plan.app.name, remote);
  } catch (error) {
    if (!isUserFacingError(error)) {
      notes.push(
        `OpsCrew could not check encryption-at-rest files on the server. ${errorText(error)}`,
      );
      return [];
    }
    notes.push(
      `OpsCrew could not check encryption-at-rest files on the server. ${errorText(error)}`,
    );
    return [];
  }
}
