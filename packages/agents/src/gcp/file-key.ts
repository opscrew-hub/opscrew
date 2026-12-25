/**
 * The key of an app whose S3 client reaches its bucket on Google Cloud with one (feature 109,
 * plan.md decision 6). OpsCrew makes it after the approved apply, and its secret goes from Google's
 * answer into Secret Manager alone: no plan, state, record, log or message has it. What is left to
 * do is read from the cloud each time, so a run that stopped anywhere is finished by the next one.
 */
import type {
  ManagedCloudConnector,
  ManagedCloudFileKey,
  ManagedCloudFileKeys,
  PlanSummary,
} from "@opscrew/contracts";
import { errorText, listText, OpsCrewError } from "@opscrew/core";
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
  /** Keys made after it, whose secret nobody has: a run stopped before it stored one. */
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
): Promise<void> {
  for (const id of ids) {
    await place.keys.remove(id);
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

/**
 * Makes a key and writes its halves to the app's store: the secret first and {@link KEY_ID_VARIABLE}
 * last, so the store names a key only once it has all of it. `ready` runs in between.
 * @returns its id.
 */
export async function makeFileKey(
  deps: Pick<PhaseDeps, "audit" | "clock" | "paths" | "redactor">,
  place: FileKeyPlace,
  hash: string,
  ready: () => Promise<void> = async () => undefined,
): Promise<string> {
  const { plan, account, keys, connector, region } = place;
  const { id, secret } = await keys.make();
  deps.redactor.addLiteral(secret, "storage-key");
  await record(deps, hash, "gcp-storage-key-make", `Made the key ${id} of ${account}`);
  await ready();
  const ids = [...place.ids.filter((name) => name !== KEY_ID_VARIABLE), KEY_ID_VARIABLE];
  await connector.writeSecrets({
    region,
    secrets: [
      ...place.secrets.map((name) => ({ name, value: secret })),
      ...ids.map((name) => ({ name, value: id })),
    ].map(({ name, value }) => ({
      store: "secret-manager" as const,
      name: gcpSecretId(plan.app.name, deps.paths.environment, name),
      value,
    })),
  });
  await record(
    deps,
    hash,
    "gcp-storage-key-store",
    `Wrote the key ${id} to Secret Manager: ${[...place.secrets, ...ids].join(", ")}`,
  );
  return id;
}

/** What this provision has to do for the app's key. */
export interface FileKeyWork {
  due: boolean;
  /** Sentences for the approval, each after a space; empty with nothing to do. */
  text: string;
  /** What the approval says will be deleted. */
  deletes: readonly string[];
  /** A rotation to finish, with its command. */
  waiting?: string;
}

/** Reads, before the approval, what the app's key needs. Changes nothing. */
export async function planFileKey(
  deps: Pick<PhaseDeps, "paths">,
  input: Parameters<typeof fileKeyPlace>[1] & {
    changes: PlanSummary["changes"];
    /** `opscrew rotate storage`, as this app takes it. */
    rotate: string;
  },
): Promise<FileKeyWork> {
  const variables = storageKeyVariables(input.plan);
  if (variables === undefined) return { due: false, text: "", deletes: [] };
  const place = fileKeyPlace(deps, input);
  // With another account, the keys of the one before go with it.
  const fresh = input.changes.some(
    ({ address, action }) => address === ACCOUNT_RESOURCE && ["create", "replace"].includes(action),
  );
  const state: FileKeyState =
    place === undefined || fresh
      ? { unfinished: [], older: [], complete: false }
      : await readFileKeys(deps, place);
  const { current, unfinished, older } = state;
  if (current !== undefined && unfinished.length === 0 && state.complete) {
    const one = older.length === 1;
    return {
      due: false,
      text: "",
      deletes: [],
      ...(older.length === 0
        ? {}
        : {
            waiting: `The app's bucket still has the old ${one ? "key" : "keys"} ${listText(older)} beside ${current}, which the app gets with its next deploy. Run \`${input.rotate}\` to deploy, check the app and delete ${one ? "it" : "them"}.`,
          }),
    };
  }
  const names = listText([...variables.ids, ...variables.secrets].sort());
  const account = place === undefined || fresh ? "an account of its own" : place.account;
  const many = unfinished.length > 1;
  return {
    due: true,
    deletes: unfinished,
    text: `${unfinished.length === 0 ? "" : ` OpsCrew then deletes the bucket's ${many ? "keys" : "key"} ${listText(unfinished)}, whose ${many ? "secrets" : "secret"} the app doesn't have.`} OpsCrew then makes a key for the app's S3 client, of ${account}, which reaches the app's bucket alone, and writes it to ${STORE} as ${names}. The key's secret is nowhere else.`,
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
  },
): Promise<void> {
  const { work, hash, again } = input;
  if (!work.due) return;
  deps.reporter.step(`Making the key of the app's bucket, for ${STORE} alone`);
  try {
    const place = fileKeyPlace(deps, input);
    if (place === undefined) {
      throw new Error(`the infrastructure's outputs have no ${ACCOUNT_OUTPUT}`);
    }
    await removeFileKeys(deps, place, work.deletes, hash);
    const id = await makeFileKey(deps, place, hash);
    deps.reporter.info(`The app's bucket has the key ${id}.`);
  } catch (error) {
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
