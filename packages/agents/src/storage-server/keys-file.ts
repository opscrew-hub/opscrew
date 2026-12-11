/**
 * The links' keys file on the storage server (feature 076, plan design 9 and 11):
 * `keys/links.keys` in the storage edge's folder, which the verifier re-reads when it changes.
 */
import { STORAGE_EDGE_DIR, STORAGE_KEYS_FOLDER } from "@opscrew/connector-ssh-host";
import { OpsCrewError } from "@opscrew/core";
import { shellQuote } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import type { ProvisionServices } from "../provision/types";
import { appServerShell, serverLogin } from "../shared/server-address";
import { linksServer } from "./values";

/** The deploy login's folder for the keys file, its lock and its temporary file (0700). */
const KEYS_DIR = `${STORAGE_EDGE_DIR}/${STORAGE_KEYS_FOLDER}`;

/** The keys file on the storage server. */
export const LINK_KEYS_FILE = `${KEYS_DIR}/links.keys`;

/** A key the links may be signed with; `until` (Unix seconds) ends an old key after a rotation. */
export interface LinkKey {
  /** `k1`, `k2`, …. */
  id: string;
  /** 64 lower-case hex characters. */
  secret: string;
  until?: number;
}

/** The keys file's text: a `<id> <secret>` or `<id> <secret> <until>` line for each key. */
export function linkKeysText(lines: readonly LinkKey[]): string {
  return lines
    .map(
      ({ id, secret, until }) =>
        `${[id, secret, ...(until === undefined ? [] : [until])].join(" ")}\n`,
    )
    .join("");
}

/**
 * Writes `lines` as the keys file of the plan's storage server of kind `sftp-links`, over the
 * deploy login: the keys go on standard input, never in the command, into a temporary file made
 * under `umask 077` (0600), which replaces the keys file in one rename, all under the folder's
 * lock. Audited with the keys' ids only.
 * @throws OpsCrewError `COMMAND_FAILED` when the server didn't write it.
 */
export async function writeLinkKeys(
  deps: PhaseDeps,
  plan: DeployPlan,
  lines: readonly LinkKey[],
  services: Pick<ProvisionServices, "remote"> = {},
): Promise<void> {
  const server = linksServer(plan);
  if (server === undefined) throw new Error("The plan has no storage server of kind sftp-links.");
  const login = await serverLogin(deps, plan, server.name);
  const remote = await appServerShell(deps, plan, login, services, server.name);
  const next = `${LINK_KEYS_FILE}.new`;
  const command = [
    "set -eu",
    "umask 077",
    "(",
    "  flock 9",
    `  rm -f ${shellQuote(next)}`,
    `  cat > ${shellQuote(next)}`,
    `  mv -f ${shellQuote(next)} ${shellQuote(LINK_KEYS_FILE)}`,
    `) 9> ${shellQuote(`${KEYS_DIR}/.lock`)}`,
  ].join("\n");
  const result = await remote.run(command, { input: linkKeysText(lines), timeoutMs: 60_000 });
  const ids = lines.map((line) => line.id).join(", ");
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: "write the storage links' keys",
    target: `server ${server.name}`,
    detail: `${LINK_KEYS_FILE} with keys ${ids}: ${result.exitCode === 0 ? "done" : `exit code ${result.exitCode}`}`,
  });
  if (result.exitCode !== 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `OpsCrew could not write the keys of the app's signed links on server ${server.name} (exit code ${result.exitCode}).`,
      {
        hint: `Check that server ${server.name} is reachable over SSH, then run the command again.`,
      },
    );
  }
}
