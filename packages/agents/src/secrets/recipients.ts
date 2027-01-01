/**
 * Whose age keys the app's secrets are encrypted to. `opscrew/.sops.yaml` is committed, so its keys
 * may be someone else's: before OpsCrew seals anything to them, this computer must have a reason to
 * know them, or the user says so.
 */
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  ageIdentities,
  ageRecipientOf,
  ensureStateDir,
  listText,
  OpsCrewError,
  type ProjectPaths,
  sha256Hex,
  shortAgeRecipient,
} from "@opscrew/core";
import type { PhaseDeps } from "../context";
import { copyPath } from "./files";
import {
  type RecoveryRecord,
  readCopyRule,
  readRecord,
  readRepositoryCopy,
  requireOwnCopy,
  SOPS_CONFIG_PATH,
  sealedTo,
  writeRecord,
} from "./store";

/** What {@link sealingRecipients} reads and asks with. */
export type SealingDeps = Pick<PhaseDeps, "paths" | "env" | "interactive" | "approvals">;

/** The recovery records of the app kept in `stateDir`: prod's and its other environments'. */
async function recordsOf(stateDir: string): Promise<RecoveryRecord[]> {
  const folder = join(stateDir, "environments");
  const names = await readdir(folder).catch(() => [] as string[]);
  return Promise.all(
    [stateDir, ...names.map((name) => join(folder, name))].map((dir) =>
      readRecord({ stateDir: dir }),
    ),
  );
}

/** The recipients of the age keys in `text`. */
function keyRecipients(text: string | undefined): string[] {
  if (!text?.trim()) return [];
  try {
    return ageIdentities(text.trim()).map(ageRecipientOf);
  } catch {
    return []; // Not a key this Node.js can read: the restore says what is wrong with it.
  }
}

/**
 * The keys the app's records on this computer name, every environment's together: those its copies
 * went to, and those the user approved. After an earlier OpsCrew's restore, whose record names none or
 * older ones, the copy's own list counts too while it is that very copy.
 */
async function knownKeys(
  paths: Pick<ProjectPaths, "root" | "app" | "artefactsDir" | "stateDir">,
): Promise<ReadonlySet<string>> {
  const copy = await readRepositoryCopy(paths);
  const state = join(paths.root, ".opscrew");
  const records = await recordsOf(paths.app === undefined ? state : join(state, "apps", paths.app));
  // A further app with no keys of its own yet follows the first app's.
  if (paths.app !== undefined && copy === undefined && (await readCopyRule(paths))?.own !== true) {
    records.push(...(await recordsOf(state)));
  }
  const { copySha256, namesKeys } = await readRecord(paths);
  const mine =
    namesKeys !== true && copy !== undefined && sha256Hex(copy) === copySha256
      ? sealedTo(copy)
      : undefined;
  return new Set([
    ...records.flatMap((record) => [
      ...(record.recipients ?? []),
      ...(record.confirmedRecipients ?? []),
    ]),
    ...(mine ?? []),
  ]);
}

/**
 * The keys a restore of `encrypted` teaches this computer: all it is sealed to where nothing was
 * known yet, else the user's own (of the keys in `identity`) and those known before. Anyone who can
 * write to the repository can add a key to a copy's list, so another new one stays unknown.
 */
export async function restoredRecipients(
  paths: Parameters<typeof knownKeys>[0],
  encrypted: string,
  identity: string,
): Promise<string[] | undefined> {
  const sealed = sealedTo(encrypted);
  const known = await knownKeys(paths);
  if (sealed === undefined || known.size === 0) return sealed;
  const own = keyRecipients(identity);
  const learnt = sealed.filter((recipient) => own.includes(recipient) || known.has(recipient));
  return learnt.length === 0 ? undefined : learnt;
}

/** Stops, or asks once in a terminal, unless `recipients` are known: {@link sealingRecipients}. */
async function requireKnown(
  deps: SealingDeps,
  recipients: readonly string[],
  given: readonly string[],
): Promise<void> {
  const { paths } = deps;
  const known = await knownKeys(paths);
  // As a run in Actions has it.
  const held = keyRecipients(deps.env.OPSCREW_RECOVERY_KEY);
  const unknown = recipients.filter((one) => !known.has(one) && !held.includes(one));
  if (unknown.length === 0) return;

  const confirm = async () => {
    await ensureStateDir(paths);
    await writeRecord(paths, {
      ...(await readRecord(paths)),
      confirmedRecipients: [...recipients],
    });
  };
  if (unknown.every((one) => given.includes(one))) return confirm();

  const copy = await readRepositoryCopy(paths);
  const own = (await readCopyRule(paths))?.own === true;
  const from = !own && copy !== undefined ? copyPath(paths) : SOPS_CONFIG_PATH;
  const one = unknown.length === 1;
  const it = one ? "it" : "them";
  const keys = `the age ${one ? "key" : "keys"} ${listText(unknown.map(shortAgeRecipient))}`;
  // The app has keys here already: the file changed since.
  const changed = known.size > 0;
  const says = changed
    ? `${from} now names ${keys}, which this computer doesn't know`
    : `${from} in this repository names ${keys}, and nothing on this computer says ${one ? "it is" : "they are"} yours`;
  const notYours = changed
    ? `If you don't know ${one ? "the key" : "every one of them"}, put ${from} back as it was (\`git log -p -- ${from}\` shows each change and who made it), then run \`opscrew provision\` again.`
    : `If you don't know ${one ? "the key" : "every one of them"}, delete ${SOPS_CONFIG_PATH}${copy === undefined ? "" : ` and ${copyPath(paths)}`}, then run \`opscrew provision\` again: OpsCrew then encrypts to your own age key, or makes one.`;
  if (!deps.interactive) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${says}. OpsCrew stopped before it encrypted this app's secrets to ${it}.`,
      {
        hint: `If ${one ? "it is" : "they are"} yours, run \`opscrew provision --recipient <key>\` once${one ? "" : " (with every one of them, each with its own `--recipient`)"}, or \`opscrew provision\` in a terminal, which asks, then run this command again. ${changed ? "" : "If the repository has a recovery copy, `opscrew secrets restore` with your key is enough too. "}${notYours}`,
      },
    );
  }
  const decision = await deps.approvals.request({
    kind: "repo-write",
    title: changed
      ? `Encrypt this app's secrets to ${one ? "an age key" : "age keys"} this computer doesn't know`
      : `Encrypt this app's secrets to ${one ? "an age key" : "age keys"} that came with this repository`,
    details: `${says}. Whoever has ${one ? "this key" : "one of these keys"} can read the app's recovery copy: its passwords, its deploy key and its infrastructure state. Approve only if you know whose ${one ? "it is" : "they are"}.`,
  });
  if (!decision.approved) {
    throw new OpsCrewError(
      "APPROVAL_REFUSED",
      `OpsCrew does not encrypt this app's secrets to ${keys}, which ${from} names. Nothing was encrypted to ${it}.`,
      { hint: notYours },
    );
  }
  await confirm();
}

/**
 * The age recipients the app's secrets may be encrypted to now, the main key's first; `undefined`
 * while there are none yet. One the repository names counts when this computer wrote or restored a
 * copy of the app sealed to it ({@link knownKeys}), when it holds its key (`OPSCREW_RECOVERY_KEY`),
 * or when the user names it (`given`, `--recipient`) or approves it, which is kept in
 * `.opscrew/recovery.json`.
 * @throws OpsCrewError `PHASE_PRECONDITION` without a terminal to ask in, `APPROVAL_REFUSED` on a
 * "no": nothing was encrypted to them.
 */
export async function sealingRecipients(
  deps: SealingDeps,
  given: readonly string[] = [],
): Promise<string[] | undefined> {
  const named = (await readCopyRule(deps.paths))?.recipients;
  if (named === undefined) return (await readRecord(deps.paths)).recipients;
  await requireKnown(deps, named, given);
  return named;
}

/**
 * What would stop the recovery copy's update after a change, settled before it: whose copy the
 * repository has (`requireOwnCopy`), then whose keys it goes to ({@link sealingRecipients}).
 */
export async function settleRecoveryKeys(
  deps: SealingDeps,
  given: readonly string[] = [],
): Promise<void> {
  requireOwnCopy(deps.paths, await readRepositoryCopy(deps.paths), await readRecord(deps.paths), {
    nothingYet: true,
  });
  await sealingRecipients(deps, given);
}
