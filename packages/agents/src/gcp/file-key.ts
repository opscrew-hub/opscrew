/**
 * The key of an app whose S3 client reaches its bucket on Google Cloud with one (feature 109,
 * plan.md decision 6). OpsCrew makes it after the approved apply, and its secret goes from Google's
 * answer into Secret Manager alone: no plan, state, record, log or message has it. What is left to
 * do is read from the cloud each time, so a run that stopped anywhere is finished by the next one.
 * One run at a time changes the keys, on whichever computer, and only as its approval had them.
 */
import type {
  ManagedCloudConnector,
  ManagedCloudFileKey,
  ManagedCloudFileKeys,
  PlanSummary,
} from "@opscrew/contracts";
import { errorText, listText, OpsCrewError, realSleep } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { KEY_ID_VARIABLE, storageKeyVariables } from "../shared/cloud-bucket";
import { gcpSecretId } from "./project";

/** The account that has the key, in the infrastructure's outputs and among its resources. */
const ACCOUNT_OUTPUT = "files_key_account";
const ACCOUNT_RESOURCE = "google_service_account.files";
const STORE = "Google Cloud's Secret Manager";

type Connector = Pick<ManagedCloudConnector, "fileKeys" | "storedSecrets" | "writeSecrets">;

/** Whose key it is, where it goes and what reaches both. */
export interface FileKeyPlace {
  plan: DeployPlan;
  connector: Connector;
  region: string;
  /** The app's variables with the key's id, and with its secret. */
  ids: readonly string[];
  secrets: readonly string[];
  account: string;
  keys: ManagedCloudFileKeys;
}

/** The keys there are, by what the app's store says of them. */
export interface FileKeyState {
  /** The key the app has. */
  current?: string;
  /**
   * Keys made after it: a run stopped before it stored all of one, or, while it is busy, still makes
   * it. Its secret may be in the store already, beside the id of `current`.
   */
  unfinished: string[];
  /** Keys from before it: a rotation that stopped before it deleted them. */
  older: string[];
  /** The store has all of the key's variables. */
  complete: boolean;
}

/** The app's place for its key; undefined for an app without one, or before its account is there. */
export function fileKeyPlace(
  deps: Pick<PhaseDeps, "paths">,
  input: {
    plan: DeployPlan;
    connector: Connector;
    region: string;
    outputs: Readonly<Record<string, unknown>>;
  },
): FileKeyPlace | undefined {
  const { plan, connector, region, outputs } = input;
  const variables = storageKeyVariables(plan);
  const account = outputs[ACCOUNT_OUTPUT];
  if (variables === undefined || typeof account !== "string" || account === "") return undefined;
  const keys = connector.fileKeys?.({
    appName: plan.app.name,
    environment: deps.paths.environment,
    account,
    idVariable: KEY_ID_VARIABLE,
  });
  if (keys === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "This version of the Google Cloud package can't make the key of the app's bucket. Nothing was changed.",
      { hint: "Install a newer version of OpsCrew, then run the command again." },
    );
  }
  return { plan, connector, region, ...variables, account, keys };
}

/** What there is, from the cloud. */
export async function readFileKeys(
  deps: Pick<PhaseDeps, "paths">,
  place: FileKeyPlace,
): Promise<FileKeyState> {
  const { plan, connector, region, keys } = place;
  const names = [...place.ids, ...place.secrets];
  const [id, list, stored] = [
    await keys.stored(),
    await keys.list(),
    await connector.storedSecrets?.({
      region,
      appName: plan.app.name,
      environment: deps.paths.environment,
      names,
    }),
  ];
  const at = ({ createdAt }: ManagedCloudFileKey) => Date.parse(createdAt) || 0;
  const sorted = [...list].sort((a, b) => at(a) - at(b));
  const ids = sorted.map((one) => one.id);
  const index = sorted.findIndex((one) => one.id === id && one.active);
  const complete = stored === undefined || names.every((name) => stored.includes(name));
  return index === -1
    ? { unfinished: ids, older: [], complete }
    : {
        current: ids[index] as string,
        unfinished: ids.slice(index + 1),
        older: ids.slice(0, index),
        complete,
      };
}

/** Deletes `ids`, each recorded. */
export async function removeFileKeys(
  deps: Pick<PhaseDeps, "audit" | "clock">,
  place: FileKeyPlace,
  ids: readonly string[],
  hash: string,
  /** Goes on after a key that can't be deleted. */
  failed?: (id: string, error: unknown) => void,
): Promise<void> {
  for (const id of ids) {
    try {
      await place.keys.remove(id);
    } catch (error) {
      if (failed === undefined) throw error;
      failed(id, error);
      continue;
    }
    await record(deps, hash, "gcp-storage-key-delete", `Deleted the key ${id} of ${place.account}`);
  }
}

const record = (
  deps: Pick<PhaseDeps, "audit" | "clock">,
  hash: string,
  action: string,
  detail: string,
) =>
  deps.audit.append({
    at: deps.clock.now().toISOString(),
    kind: "secret-set",
    actor: "opscrew",
    action,
    target: hash,
    decision: "allow",
    detail,
  });

/** Another run has, or changed, the app's keys; this one leaves them as they are. */
export class OtherKeyRunError extends OpsCrewError {}

/**
 * Stops while another run changes the app's keys: what it makes looks unfinished until then.
 * @throws OtherKeyRunError with how long it can take at most.
 */
export async function requireNoOtherRun(place: FileKeyPlace, again: string): Promise<void> {
  const until = await place.keys.busyUntil();
  if (until !== undefined) throw busy(until, again);
}

const busy = (until: string, again: string) =>
  new OtherKeyRunError(
    "PHASE_PRECONDITION",
    `Another run of OpsCrew is changing the key of the app's bucket now, on this computer or another. It has until ${until.slice(11, 16)} UTC at most.`,
    {
      hint: `Let it finish. If it was stopped, such as with Ctrl-C, wait until then. Then run \`${again}\`.`,
    },
  );

/** Whether no other run changed the keys since `then` was read. */
const same = (then: FileKeyState, now: FileKeyState) =>
  then.current === now.current &&
  then.unfinished.join() === now.unfinished.join() &&
  then.older.join() === now.older.join();

/**
 * Runs `change` while no other run can change the app's keys, once they are still `as` they were.
 * @throws OtherKeyRunError before `change`.
 */
export async function withFileKeys<T>(
  deps: Pick<PhaseDeps, "paths">,
  place: FileKeyPlace,
  as: FileKeyState | ((now: FileKeyState) => boolean),
  again: string,
  change: () => Promise<T>,
): Promise<T> {
  const lock = await place.keys.lock();
  if ("busyUntil" in lock) throw busy(lock.busyUntil, again);
  try {
    await requireAs(deps, place, as, again);
    return await change();
  } finally {
    // It ends by itself after some minutes.
    await lock.release().catch(() => undefined);
  }
}

/**
 * Keeps every other run from the app's keys while a destroy deletes them with the rest of the app.
 * @returns what lets them go. @throws OtherKeyRunError while another run has them.
 */
export async function holdFileKeys(
  place: FileKeyPlace | undefined,
  again: string,
): Promise<() => Promise<void>> {
  const none = async () => undefined;
  if (place === undefined) return none;
  const lock = await place.keys.lock().catch(async (error: unknown) => {
    // A destroy that stopped halfway took the store: no run can give the app a key there.
    if ((await place.keys.stored()) === undefined) return undefined;
    throw error;
  });
  if (lock === undefined) return none;
  if ("busyUntil" in lock) throw busy(lock.busyUntil, again);
  return () => lock.release().catch(() => undefined);
}

async function requireAs(
  deps: Pick<PhaseDeps, "paths">,
  place: FileKeyPlace,
  as: FileKeyState | ((now: FileKeyState) => boolean),
  again: string,
  /** A key of `as` that Google has only just made, and may not list yet. */
  made?: { id: string; sleep: (ms: number) => Promise<void> },
): Promise<void> {
  for (const wait of [...(made === undefined ? [] : LIST_WAITS_MS), undefined]) {
    const now = await readFileKeys(deps, place);
    if (typeof as === "function" ? as(now) : same(as, now)) return;
    const unlisted =
      made !== undefined &&
      typeof as !== "function" &&
      same({ ...as, unfinished: as.unfinished.filter((id) => id !== made.id) }, now);
    if (wait === undefined || !unlisted) break;
    await made.sleep(wait);
  }
  throw new OtherKeyRunError(
    "PHASE_PRECONDITION",
    "Another command changed the key of the app's bucket meanwhile, so this one stopped and left the keys as they are.",
    { hint: `Run \`${again}\` to see what is left to do.` },
  );
}

/** The store may have the secret of one key and the id of another. */
export class HalfKeyError extends OpsCrewError {}

/** The same after another run changed the keys: which of them work, this one can't tell. */
export class OverwrittenKeyError extends HalfKeyError {}

/** Between two looks for a key that Google has only just made. */
const LIST_WAITS_MS = [1_000, 2_000, 4_000];
/** Between two tries to write what is left of a key. */
const WRITE_WAITS_MS = [2_000, 5_000];

/**
 * Makes a key in the place of the ones in `state` and writes its halves to the app's store: the
 * secret first and {@link KEY_ID_VARIABLE} last, so a store with halves of two keys names the older
 * one, and the newer stays among the unfinished: the next run makes another. For the same reason
 * the last unfinished key goes only once the store has all of this one. `ready` runs before the
 * write. Only for {@link withFileKeys}: a run that slept past its lock is caught by reading the keys
 * and the store again after the write.
 * @returns its id.
 * @throws HalfKeyError once a part of it may be in the store.
 */
export async function replaceFileKey(
  deps: Pick<PhaseDeps, "audit" | "clock" | "paths" | "redactor" | "reporter">,
  place: FileKeyPlace,
  state: FileKeyState,
  options: {
    hash: string;
    again: string;
    /** `opscrew rotate storage`, as this app takes it. */
    rotate: string;
    sleep: (ms: number) => Promise<void>;
    ready?: () => Promise<void>;
  },
): Promise<string> {
  const { plan, account, keys, region } = place;
  const { hash, again, rotate, sleep, ready } = options;
  const shows = state.unfinished.slice(-1);
  await removeFileKeys(deps, place, state.unfinished.slice(0, -1), hash);
  const { id, secret } = await keys.make();
  deps.redactor.addLiteral(secret, "storage-key");
  await record(deps, hash, "gcp-storage-key-make", `Made the key ${id} of ${account}`);
  try {
    await ready?.();
    await requireAs(deps, place, { ...state, unfinished: [...shows, id] }, again, {
      id,
      sleep,
    });
  } catch (error) {
    // Nobody has its secret, and nobody will; unless the app's store names it, or can't say.
    const named = await keys.stored().catch(() => id);
    if (named !== id) await removeFileKeys(deps, place, [id], hash).catch(() => undefined);
    throw error;
  }
  const ids = [...place.ids.filter((name) => name !== KEY_ID_VARIABLE), KEY_ID_VARIABLE];
  const halves = [
    ...place.secrets.map((name) => ({ name, value: secret })),
    ...ids.map((name) => ({ name, value: id })),
  ].map(({ name, value }) => ({
    store: "secret-manager" as const,
    name: gcpSecretId(plan.app.name, deps.paths.environment, name),
    value,
  }));
  await writeAll(deps, place, { region, secrets: halves }, sleep);
  await record(
    deps,
    hash,
    "gcp-storage-key-store",
    `Wrote the key ${id} to Secret Manager: ${[...place.secrets, ...ids].join(", ")}`,
  );
  await requireStored(deps, place, id, sleep);
  await removeFileKeys(deps, place, shows, hash, (old, error) =>
    deps.reporter.warn(
      `The key ${old} of the app's bucket is still there, and nothing uses it: ${deps.redactor.redact(errorText(error)).replace(/\.$/, "")}. Run \`${rotate}\` later to delete it.`,
    ),
  );
  return id;
}

/** @throws OverwrittenKeyError unless the app's store has `id`, and no run made a key after it. */
async function requireStored(
  deps: Pick<PhaseDeps, "paths">,
  place: FileKeyPlace,
  id: string,
  sleep: (ms: number) => Promise<void>,
): Promise<void> {
  for (const wait of [...LIST_WAITS_MS, undefined]) {
    const { current, unfinished } = await readFileKeys(deps, place);
    if (current === id && unfinished.length === 0) return;
    const unlisted =
      current === undefined && !unfinished.includes(id) && (await place.keys.stored()) === id;
    if (wait === undefined || !unlisted) break;
    await sleep(wait);
  }
  throw new OverwrittenKeyError(
    "COMMAND_FAILED",
    `Another run of OpsCrew changed the key of the app's bucket while this one wrote it. ${STORE} may have parts of two keys now, so new copies of the app may not reach their files until this command has run again`,
  );
}

/** Writes `input` in its order, and what is left of it again when a write fails. */
async function writeAll(
  deps: Pick<PhaseDeps, "redactor">,
  { connector }: FileKeyPlace,
  input: Parameters<Connector["writeSecrets"]>[0],
  sleep: (ms: number) => Promise<void>,
): Promise<void> {
  let { secrets } = input;
  for (const wait of [...WRITE_WAITS_MS, undefined]) {
    try {
      await connector.writeSecrets({ ...input, secrets });
      return;
    } catch (error) {
      const { written = [] } = error as { written?: readonly string[] };
      secrets = secrets.filter(({ name }) => !written.includes(name));
      if (wait === undefined) {
        const text = deps.redactor.redact(errorText(error)).replace(/\.$/, "");
        throw new HalfKeyError(
          "COMMAND_FAILED",
          `${text}. ${STORE} may have only a part of the new key now, so new copies of the app can't reach their files until this command has run again`,
          { cause: error },
        );
      }
      await sleep(wait);
    }
  }
}

/** What this provision has to do for the app's key. */
export interface FileKeyWork {
  due: boolean;
  /** Sentences for the approval, each after a space; empty with nothing to do. */
  text: string;
  /** The keys as the approval has them. */
  state: FileKeyState;
  /** A rotation to finish, with its command. */
  waiting?: string;
}

/** Why there are keys that a run made and didn't finish, for an approval that deletes them. */
export const unfinishedText = (keys: readonly string[]): string =>
  `An earlier run stopped before the app had all of the ${keys.length === 1 ? "key" : "keys"} ${listText(keys)}, so new copies of the app may not reach their files until this is done.`;

/** Reads, before the approval, what the app's key needs. Changes nothing. */
export async function planFileKey(
  deps: Pick<PhaseDeps, "paths">,
  input: Parameters<typeof fileKeyPlace>[1] & {
    changes: PlanSummary["changes"];
    /** `opscrew rotate storage` and `opscrew provision`, as this app takes them. */
    rotate: string;
    again: string;
  },
): Promise<FileKeyWork> {
  const variables = storageKeyVariables(input.plan);
  const none: FileKeyState = { unfinished: [], older: [], complete: false };
  if (variables === undefined) return { due: false, text: "", state: none };
  const place = fileKeyPlace(deps, input);
  // With another account, the keys of the one before go with it.
  const fresh = input.changes.some(
    ({ address, action }) => address === ACCOUNT_RESOURCE && ["create", "replace"].includes(action),
  );
  const state = place === undefined || fresh ? none : await readFileKeys(deps, place);
  const { current, unfinished, older } = state;
  if (current !== undefined && unfinished.length === 0 && state.complete) {
    const one = older.length === 1;
    return {
      due: false,
      text: "",
      state,
      ...(older.length === 0
        ? {}
        : {
            waiting: `The app's bucket still has the old ${one ? "key" : "keys"} ${listText(older)} beside ${current}, which the app gets with its next deploy. Run \`${input.rotate}\` to deploy, check the app and delete ${one ? "it" : "them"}.`,
          }),
    };
  }
  if (place !== undefined && !fresh) await requireNoOtherRun(place, input.again);
  const names = listText([...variables.ids, ...variables.secrets].sort());
  const account = place === undefined || fresh ? "an account of its own" : place.account;
  const many = unfinished.length > 1;
  return {
    due: true,
    state,
    text: `${unfinished.length === 0 ? "" : ` ${unfinishedText(unfinished)} OpsCrew then deletes ${many ? "them" : "it"}.`} OpsCrew then makes a key for the app's S3 client, of ${account}, which reaches the app's bucket alone, and writes it to ${STORE} as ${names}. The key's secret is nowhere else.`,
  };
}

/**
 * Does, after the approved apply, what {@link planFileKey} said.
 * @throws OpsCrewError `COMMAND_FAILED` where it stopped; the next provision finishes it.
 */
export async function writeFileKey(
  deps: PhaseDeps,
  input: Parameters<typeof fileKeyPlace>[1] & {
    work: FileKeyWork;
    hash: string;
    again: string;
    rotate: string;
    sleep?: (ms: number) => Promise<void>;
  },
): Promise<void> {
  const { work, hash, again, rotate, sleep = realSleep } = input;
  if (!work.due) return;
  deps.reporter.step(`Making the key of the app's bucket, for ${STORE} alone`);
  try {
    const place = fileKeyPlace(deps, input);
    if (place === undefined) {
      throw new Error(`the infrastructure's outputs have no ${ACCOUNT_OUTPUT}`);
    }
    const id = await withFileKeys(deps, place, work.state, again, () =>
      replaceFileKey(deps, place, work.state, { hash, again, rotate, sleep }),
    );
    deps.reporter.info(`The app's bucket has the key ${id}.`);
  } catch (error) {
    if (error instanceof OtherKeyRunError) {
      throw new OpsCrewError(error.code, `The infrastructure is applied. ${error.message}`, {
        ...(error.hint === undefined ? {} : { hint: error.hint }),
      });
    }
    const { code, hint } = error as { code?: unknown; hint?: unknown };
    const text = deps.redactor.redact(errorText(error)).replace(/\.$/, "");
    throw new OpsCrewError(
      code === "PHASE_PRECONDITION" ? "PHASE_PRECONDITION" : "COMMAND_FAILED",
      `The infrastructure is applied, but OpsCrew stopped before the app had the key of its bucket: ${text}. The app can't reach its files until it has one.`,
      {
        hint: `${typeof hint === "string" ? `${hint} Then run` : "Run"} \`${again}\` again: it deletes a key that it can't use and makes another.`,
      },
    );
  }
}
