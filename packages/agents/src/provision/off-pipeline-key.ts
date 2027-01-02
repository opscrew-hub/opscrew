/**
 * The deploy key an environment's old pipeline had or could open (feature 123, FR-12302): noted on the
 * app's server before anything of the pipeline goes, and held against the keys that server takes now.
 * What this computer expects of its own rotation says nothing of a server that still has the old key.
 */
import { keyFingerprint } from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { OpsCrewError, readTextIfExists } from "@opscrew/core";
import {
  forgetPipelineKeyScript,
  notePipelineKeyScript,
  serverLoginsScript,
} from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { onlyRemovalLeft } from "../rotate/keys-files";

export interface PipelineKey {
  /** The server has the note, so the move began there once. */
  noted: boolean;
  /** The noted key still opens the server, or its replacement isn't over on this computer. */
  held: boolean;
  /** The fingerprints of other keys than this computer's that open a shell there. */
  others: string[];
}

/** A public key within a line of authorized_keys, after its options. */
const KEY = /(?:^|\s)((?:ssh|ecdsa|sk)-[A-Za-z0-9@.-]+\s+[A-Za-z0-9+/]+=*)(?:\s|$)/;

/** The fingerprint of a line's key; `undefined` for one that runs only its own command, or has none. */
function opens(line: string): string | undefined {
  const found = KEY.exec(line);
  if (found === null || /(?:^|,)command="/i.test(line.slice(0, found.index))) return undefined;
  return keyFingerprint(found[1] ?? "");
}

const unreadKeys = (hint: string) =>
  new OpsCrewError(
    "COMMAND_FAILED",
    "OpsCrew couldn't read which keys log in to the app's server.",
    { hint },
  );

/** What the server says, by each line's name. @throws OpsCrewError when it doesn't. */
async function readLogins(
  plan: DeployPlan,
  shell: RemoteExec,
): Promise<(name: "pipeline" | "login") => string[]> {
  const result = await shell.run(serverLoginsScript(plan), { timeoutMs: 60_000 });
  const lines = result.stdout.split("\n").map((line) => line.trimEnd());
  if (result.exitCode !== 0 || !lines.includes("read=yes")) {
    throw unreadKeys("Check that the server answers (`opscrew status`), then try again.");
  }
  return (name) =>
    lines.flatMap((line) => (line.startsWith(`${name}=`) ? [line.slice(name.length + 1)] : []));
}

/** The fingerprint of the key the old pipeline had, as noted there; `undefined` without a note. */
export const notedPipelineKey = async (
  plan: DeployPlan,
  shell: RemoteExec,
): Promise<string | undefined> => (await readLogins(plan, shell))("pipeline")[0];

/** Reads them over the deploy user's `shell`. @throws OpsCrewError when the server doesn't say. */
export async function pipelineKey(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
  shell: RemoteExec,
): Promise<PipelineKey> {
  const values = await readLogins(plan, shell);
  const [note] = values("pipeline");
  const logins = new Set(values("login").flatMap((line) => opens(line) ?? []));
  const own = await readTextIfExists(deps.paths.files.deployKeyPub);
  const ours = own === undefined ? undefined : keyFingerprint(own);
  if (ours !== undefined && !logins.has(ours)) {
    // It opened this very shell, so this server's sshd takes keys from somewhere else too.
    throw unreadKeys(
      "The key OpsCrew logged in with isn't in the deploy user's ~/.ssh/authorized_keys: look at AuthorizedKeysFile and AuthorizedKeysCommand in the server's SSH settings.",
    );
  }
  return {
    noted: note !== undefined,
    held:
      note !== undefined && (logins.has(note) || (await onlyRemovalLeft(deps.paths, "deploy-key"))),
    others: [...logins].filter((login) => login !== ours && login !== note).sort(),
  };
}

/** Notes this computer's deploy key as the pipeline's. @throws OpsCrewError when the server can't. */
export async function notePipelineKey(
  deps: Pick<PhaseDeps, "paths" | "audit">,
  plan: DeployPlan,
  shell: RemoteExec,
): Promise<void> {
  const key = await readTextIfExists(deps.paths.files.deployKeyPub);
  if (key === undefined) return;
  const noted = await shell.run(notePipelineKeyScript(plan, keyFingerprint(key)));
  if (noted.exitCode !== 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      "OpsCrew couldn't note on the app's server which deploy key its pipeline has.",
      { hint: "Check that the server's disk isn't full." },
    );
  }
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: "note which deploy key the pipeline has",
    target: "server",
    decision: "allow",
  });
}

/** The environment has a pipeline again, which gets the deploy key or can open it. */
export async function forgetPipelineKey(plan: DeployPlan, shell: RemoteExec): Promise<void> {
  await shell.run(forgetPipelineKeyScript(plan));
}
