/**
 * When GitHub last got each secret from this computer (#580), kept beside the app's values and
 * carried by the recovery copy: by GitHub's own clock, so no two computers' clocks are compared,
 * with the SHA-256 of the value, never the value. A date that differs from GitHub's says that
 * something else stored the secret since; an equal one, with the same value, that there is nothing
 * to store. So a date changes only when a value was stored anew.
 */
import { join } from "node:path";
import type { GitHubClient } from "@opscrew/connector-github";
import { type ProjectPaths, sha256Hex, writeFileAtomic } from "@opscrew/core";
import { z } from "zod";
import { readValidJson } from "./files";

/** The file's name in the app's private folder (`home/` in the recovery copy). */
export const SECRET_DATES_FILE = "secret_dates.json";

const SecretDateSchema = z.strictObject({
  updatedAt: z.string().min(1),
  /** Of a secret at GitHub: its value's. */
  sha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  /** Of the set on the app's server ({@link keptStoreVersion}): its version id. */
  version: z.string().optional(),
});

/** By repository (`owner/repo` in lower case), then secret (`<environment>/<name>` in a GitHub environment). */
const SecretDatesSchema = z.record(z.string(), z.record(z.string(), SecretDateSchema));

export type SecretDates = z.infer<typeof SecretDatesSchema>;

type Paths = Pick<ProjectPaths, "projectHomeDir">;

/** Where GitHub holds a secret. */
interface Place {
  name: string;
  environment?: string;
}

/** The repository, with the calls that say when a secret was stored (a fake may have none). */
export interface DatedRepository {
  api: Partial<Pick<GitHubClient, "actionsSecretUpdatedAt" | "environmentSecretUpdatedAt">>;
  owner: string;
  repo: string;
}

const keyOf = ({ name, environment }: Place) =>
  environment === undefined ? name : `${environment}/${name}`;

/** GitHub takes a repository's name in any letter case. */
const repositoryKey = ({ owner, repo }: Pick<DatedRepository, "owner" | "repo">) =>
  `${owner}/${repo}`.toLowerCase();

/** The dates this computer keeps; `undefined` without the file (from before OpsCrew kept them). */
export function readSecretDates(paths: Paths): Promise<SecretDates | undefined> {
  return readValidJson(join(paths.projectHomeDir, SECRET_DATES_FILE), SecretDatesSchema);
}

function secretDatesText(dates: SecretDates): string {
  return `${JSON.stringify(dates)}\n`;
}

/** The date kept of the secret at `place`, if any. */
export function keptSecretDate(
  dates: SecretDates | undefined,
  github: Pick<DatedRepository, "owner" | "repo">,
  place: Place,
): z.infer<typeof SecretDateSchema> | undefined {
  return dates?.[repositoryKey(github)]?.[keyOf(place)];
}

/** When GitHub last got the secret; `undefined` where it has none, or the API can't say. */
export async function secretUpdatedAt(
  { api, owner, repo }: DatedRepository,
  { name, environment }: Place,
): Promise<string | undefined> {
  return environment === undefined
    ? api.actionsSecretUpdatedAt?.(owner, repo, name)
    : api.environmentSecretUpdatedAt?.(owner, repo, environment, name);
}

/** Keeps the date of the secret at `place`, or forgets it (`undefined`). */
export async function keepSecretDate(
  paths: Paths,
  github: Pick<DatedRepository, "owner" | "repo">,
  place: Place,
  date: z.infer<typeof SecretDateSchema> | undefined,
): Promise<void> {
  const dates = (await readSecretDates(paths)) ?? {};
  const repository = repositoryKey(github);
  const { [keyOf(place)]: _old, ...others } = dates[repository] ?? {};
  const next = {
    ...dates,
    [repository]: { ...others, ...(date === undefined ? {} : { [keyOf(place)]: date }) },
  };
  await writeFileAtomic(join(paths.projectHomeDir, SECRET_DATES_FILE), secretDatesText(next), {
    mode: 0o600,
  });
}

/** Forgets the date of a secret that was deleted, under every name the repository had. */
export async function forgetSecretDate(paths: Paths, place: Place): Promise<void> {
  const dates = (await readSecretDates(paths)) ?? {};
  const key = keyOf(place);
  if (!Object.values(dates).some((secrets) => Object.hasOwn(secrets, key))) return;
  const next = Object.entries(dates).map(([repository, { [key]: _gone, ...others }]) => [
    repository,
    others,
  ]);
  await writeFileAtomic(
    join(paths.projectHomeDir, SECRET_DATES_FILE),
    secretDatesText(Object.fromEntries(next)),
    { mode: 0o600 },
  );
}

/**
 * True when GitHub still holds exactly `value` at `place`: this computer (or the one its recovery
 * copy is from) stored it, and nothing stored the secret since. A secret deleted or set by hand on
 * GitHub, an unknown date and a failing read are all `false`: the secret is written.
 */
export async function secretStored(
  paths: Paths,
  github: DatedRepository,
  place: Place,
  value: string,
): Promise<boolean> {
  const kept = keptSecretDate(await readSecretDates(paths), github, place);
  if (kept === undefined || kept.sha256 !== sha256Hex(value)) return false;
  const now = await secretUpdatedAt(github, place).catch(() => undefined);
  return now === kept.updatedAt;
}

/**
 * Stores a secret with `write`, then keeps when GitHub says it got it. A date GitHub can't give, or
 * still the one from before the write, is kept as none: unknown, which stops nothing later. With
 * `fromServer` (the value isn't from this computer's record), a secret something else stored since
 * keeps the date it had here, so a later run still stops at this computer's older values, and one
 * without a date here stays without: nobody knows how old this computer's values are.
 */
export async function storeDated(
  paths: Paths,
  github: DatedRepository,
  place: Place,
  value: string,
  write: () => Promise<void>,
  options: { fromServer?: true } = {},
): Promise<void> {
  const before = await secretUpdatedAt(github, place).catch(() => undefined);
  await write();
  const kept = keptSecretDate(await readSecretDates(paths), github, place);
  const current = kept !== undefined && (before === undefined || before === kept.updatedAt);
  if (options.fromServer === true && !current) return;
  const updatedAt = await secretUpdatedAt(github, place).catch(() => undefined);
  await keepSecretDate(
    paths,
    github,
    place,
    updatedAt === undefined || updatedAt === before
      ? undefined
      : { updatedAt, sha256: sha256Hex(value) },
  );
}

/**
 * The dates after a restore whose copy has the same values as this computer (`copy` and `local`:
 * the file in each): each secret keeps the later of the two dates. One the copy has no date of has
 * none here either, since the user says with the restore that its values are the ones to go on with.
 * The next run compares them with GitHub's, so a copy older than what is stored there still stops it.
 */
export function laterSecretDates(copy: string, local: string | undefined): string {
  const [theirs, mine] = [parseDates(copy), parseDates(local)];
  return secretDatesText(
    Object.fromEntries(
      Object.entries(theirs).map(([repo, secrets]) => {
        const here = mine[repo] ?? {};
        // A move's two versions belong together: one of them alone names no server.
        if (repo === APP_SERVER_KEY) return [repo, latest(here) > latest(secrets) ? here : secrets];
        return [
          repo,
          Object.fromEntries(
            Object.entries(secrets).map(([key, date]) => {
              const own = here[key];
              const newer =
                own !== undefined && Date.parse(own.updatedAt) > Date.parse(date.updatedAt);
              return [key, newer ? own : date];
            }),
          ),
        ];
      }),
    ),
  );
}

/** When the latest of `dates` was, in milliseconds; 0 without one. */
const latest = (dates: SecretDates[string]): number =>
  Math.max(0, ...Object.values(dates).map(({ updatedAt }) => Date.parse(updatedAt) || 0));

function parseDates(text: string | undefined): SecretDates {
  try {
    return SecretDatesSchema.catch({}).parse(JSON.parse(text ?? "{}"));
  } catch {
    return {};
  }
}

/** Under what the file keeps the set of deploy secrets on the app's own server: no repository's name. */
const APP_SERVER_KEY = "app-server";
const STORE_KEY = "deploy-secrets";
/** While the app moves to another server: of the one it leaves. */
const OLD_STORE_KEY = "deploy-secrets-old-server";

const storeDates = async (paths: Paths) => (await readSecretDates(paths))?.[APP_SERVER_KEY] ?? {};

/**
 * The version id of the set of deploy secrets this computer last wrote on the app's own server
 * (`environment.secrets: server`, feature 122), if any: during a move, on the new one. Another one
 * there says that something else wrote them since.
 */
export async function keptStoreVersion(paths: Paths): Promise<string | undefined> {
  return (await storeDates(paths))[STORE_KEY]?.version;
}

/** {@link keptStoreVersion}, and during a move that of the server the app leaves. */
export async function keptStoreVersions(paths: Paths): Promise<string[]> {
  const { [STORE_KEY]: store, [OLD_STORE_KEY]: old } = await storeDates(paths);
  return [store?.version, old?.version].filter((version) => version !== undefined);
}

/**
 * Keeps the version on the app's server, with its time by the server's clock; `undefined` forgets it.
 * With `onNewServer` the app moves there: the version of the server it leaves is kept beside it until
 * {@link endStoreMove}.
 */
export async function keepStoreVersion(
  paths: Paths,
  store: { version: string; updatedAt: string } | undefined,
  options: { onNewServer?: boolean } = {},
): Promise<void> {
  const { [STORE_KEY]: before, [OLD_STORE_KEY]: old } = await storeDates(paths);
  await writeStoreDates(
    paths,
    store === undefined ? undefined : { updatedAt: store.updatedAt, version: store.version },
    // Without a version of the server it leaves, that is kept too: an abort then forgets this one.
    options.onNewServer === true && store !== undefined
      ? (old ?? before ?? { updatedAt: store.updatedAt })
      : old,
  );
}

/**
 * The app stays on the server it was leaving (`old`, an abort), whose version counts again, or left it
 * (`new`, a finish). Nothing to do without a version of a server it leaves.
 */
export async function endStoreMove(paths: Paths, stays: "old" | "new"): Promise<void> {
  const { [STORE_KEY]: store, [OLD_STORE_KEY]: old } = await storeDates(paths);
  if (old === undefined) return;
  const left = old.version === undefined ? undefined : old;
  await writeStoreDates(paths, stays === "old" ? left : store, undefined);
}

async function writeStoreDates(
  paths: Paths,
  store: z.infer<typeof SecretDateSchema> | undefined,
  old: z.infer<typeof SecretDateSchema> | undefined,
): Promise<void> {
  const { [APP_SERVER_KEY]: before, ...others } = (await readSecretDates(paths)) ?? {};
  if (store === undefined && old === undefined && before === undefined) return;
  const next = {
    ...others,
    ...(store === undefined && old === undefined
      ? {}
      : {
          [APP_SERVER_KEY]: {
            ...(store === undefined ? {} : { [STORE_KEY]: store }),
            ...(old === undefined ? {} : { [OLD_STORE_KEY]: old }),
          },
        }),
  };
  await writeFileAtomic(join(paths.projectHomeDir, SECRET_DATES_FILE), secretDatesText(next), {
    mode: 0o600,
  });
}
