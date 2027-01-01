/**
 * The files of the recovery copy: what OpsCrew keeps on this computer for the app and cannot
 * rebuild (FR-1410), each one value under its path in the copy (`home/<name>`, `state/<path>`).
 */
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  isRecord,
  PROJECT_ID_MARKER,
  type ProjectPaths,
  projectHomeFolderId,
  type Redactor,
  readTextIfExists,
  toPosixRelative,
} from "@opscrew/core";
import { publicServiceVariableNames, readOptionalArtifact } from "@opscrew/plan-schema";
import { AGENT_VALUES_FILE } from "../shared/agent-values-file";
import { previousEntries, registerNamedValues } from "../shared/app-secrets";
import { SECRET_DATES_FILE } from "../shared/secret-dates";

/** Prod's copy in the repository (committed); {@link copyPath} gives each environment's. */
export const COPY_PATH = "opscrew/secrets.sops.json";

/**
 * The environment's copy in the repository, relative to its root: {@link COPY_PATH} for prod,
 * `opscrew/environments/<env>/secrets.sops.json` for another, beside its plan.
 */
export function copyPath(paths: Pick<ProjectPaths, "root" | "artefactsDir">): string {
  return toPosixRelative(paths.root, join(paths.artefactsDir, "secrets.sops.json"));
}

/** From the project's folder in OpsCrew's home (`~/.opscrew/projects/<id>/`). */
const HOME_FILES = [
  "generated_values.json",
  "app_values.json",
  "deploy_key",
  "deploy_key.pub",
  "known_hosts",
  "state_passphrase",
  "deploy_secrets.json",
  // When GitHub got each of them, so another computer knows whether the copy's values are the ones
  // GitHub has (#580).
  SECRET_DATES_FILE,
  "portainer-env.key",
  "portainer-webhook",
  "portainer_password",
  // The key of the fingerprints OpsCrew compares a cluster's secrets by (feature 111).
  "kubernetes-env.key",
  "check_key",
  "preview_key",
  "preview_key.pub",
  // What GitHub sends the preview gate (feature 113), of which the gate has only the hash.
  "preview-gate-token",
  "beszel_secrets.json",
  "gitea_secrets.json",
  // mailcow's database, Redis and API secrets and its admin password (feature 103).
  "mailcow_secrets.json",
  // The Steam login of a native game whose files need one (#636).
  "steam_login.json",
  // The dashboard's agents' addresses and tokens, with the deploy secrets on the app's server (122).
  AGENT_VALUES_FILE,
  "grafana_cloud_token",
  // The uptime Worker's report key (feature 046), which the entry's secret and the servers hold.
  "uptime_report_key",
  // Encryption at rest (feature 081): the 32-byte LUKS2 data key and the unlock SSH private key.
  "OPSCREW_DATA_KEY",
  "OPSCREW_UNLOCK_SSH_KEY",
  // Preserved legacy project id marker (#274 L5), restored on a new computer so server records match.
  PROJECT_ID_MARKER,
] as const;

/** Copy paths that are home metadata rather than secret/state payloads (ignored by noLocalFiles and behind). */
export const METADATA_COPY_PATHS: ReadonlySet<string> = new Set([`home/${PROJECT_ID_MARKER}`]);

/** True when `path` is a metadata file rather than a secret/state payload. */
export function isMetadataCopyPath(path: string): boolean {
  return METADATA_COPY_PATHS.has(path);
}

/**
 * From the project's `.opscrew/`, besides `tfstate/*.tfstate`. Not `state.json`: it only records
 * phase outcomes and times, and would change the copy on every run.
 */
const STATE_FILES = [
  "server.json",
  "cloudflare.json",
  "hosting.json",
  "uptime.json",
  // The kubeconfig context and the interview's answers about the user's cluster (feature 111).
  "kubernetes.json",
] as const;

/**
 * An environment's record of its cluster, `kubernetes.<env>.json`: which cluster the app is in, so
 * a command never reaches for another one, and the images to go back to.
 */
const CLUSTER_RECORD = /^kubernetes\.[a-z0-9][a-z0-9-]*\.json$/;

const TFSTATE = /^[A-Za-z0-9][A-Za-z0-9_.-]*\.tfstate$/;

/** The copy's path of GitHub's dates of the secrets: no value, and never a conflict of its own. */
export const SECRET_DATES_PATH = `home/${SECRET_DATES_FILE}`;

/** The copy's path of the generated values, whose values are registered one by one. */
const GENERATED_VALUES = "home/generated_values.json";

/** The copy's path of the app's recorded values (048), registered as provision registers them. */
const APP_VALUES = "home/app_values.json";

/**
 * True for a path the copy may hold: `home/` and a name of the list, `state/` and a record of the
 * list or `tfstate/<name>.tfstate`. Never `..`, a backslash or an absolute path.
 */
export function isCopyPath(path: string): boolean {
  if (path.includes("..")) return false;
  if (path.startsWith("home/")) return (HOME_FILES as readonly string[]).includes(path.slice(5));
  if (!path.startsWith("state/")) return false;
  const rest = path.slice(6);
  if ((STATE_FILES as readonly string[]).includes(rest) || CLUSTER_RECORD.test(rest)) return true;
  return rest.startsWith("tfstate/") && TFSTATE.test(rest.slice(8));
}

/** Where a copy path (checked with {@link isCopyPath}) lives on this computer. */
export function localPath(
  paths: Pick<ProjectPaths, "homeDir" | "projectHomeDir" | "stateDir">,
  path: string,
) {
  // The project-id marker lives once at `<homeDir>/projects/<folderId>/project-id`, never inside
  // per-environment or per-app subfolders (#274 NL2).
  if (path === `home/${PROJECT_ID_MARKER}`) {
    const folderId = projectHomeFolderId(paths);
    if (folderId !== undefined) {
      return join(paths.homeDir, "projects", folderId, PROJECT_ID_MARKER);
    }
  }
  const [root, ...rest] = path.split("/");
  return join(root === "home" ? paths.projectHomeDir : paths.stateDir, ...rest);
}

/** The mode a restored file gets, as its writer gives it: 0644 for OpsCrew's plain records only. */
export function fileMode(path: string): number {
  return /^(?:home\/|state\/tfstate\/|state\/kubernetes\.)/.test(path) ? 0o600 : 0o644;
}

/** True for SSH private key files in the recovery copy, whose Windows NTFS ACLs must be locked down. */
export function isPrivateKeyCopyPath(path: string): boolean {
  return (
    path === "home/deploy_key" ||
    path === "home/check_key" ||
    path === "home/preview_key" ||
    path === "home/OPSCREW_UNLOCK_SSH_KEY"
  );
}

/**
 * The names of the checkout's plan's non-secret mapped service variables
 * (`publicServiceVariableNames`) and of the app's values the user gave as plain (`secret: false`),
 * which OpsCrew's output shows: none without a plan, or with one that can't be read or no longer
 * parses, so every recorded value stays masked then.
 */
export async function planPublicNames(
  paths: Pick<ProjectPaths, "files">,
): Promise<ReadonlySet<string>> {
  try {
    const plan = await readOptionalArtifact("plan", paths.files.plan);
    if (plan === undefined) return new Set();
    const plain = plan.app.env.filter((variable) => !variable.secret && variable.source === "user");
    return new Set([
      ...publicServiceVariableNames(plan),
      ...plain.map((variable) => variable.name),
    ]);
  } catch {
    // Masking every recorded value is the safe side; the restore or the copy never stops here.
    return new Set();
  }
}

/**
 * The copy's files present on this computer, by path (a missing file is absent). Every value
 * inside the generated values is registered with the redactor, the plan's non-secret mapped
 * service variables and the app's plain values left readable ({@link planPublicNames}).
 */
export async function readLocalFiles(
  paths: Pick<ProjectPaths, "homeDir" | "projectHomeDir" | "stateDir" | "files">,
  redactor: Redactor,
): Promise<Record<string, string>> {
  const list = (dir: string) =>
    readdir(dir).catch((error) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    });
  const tfstate = await list(join(paths.stateDir, "tfstate"));
  const clusters = (await list(paths.stateDir)).filter((name) => CLUSTER_RECORD.test(name)).sort();
  const names = [
    ...HOME_FILES.map((name) => `home/${name}`),
    ...[...STATE_FILES, ...clusters].map((name) => `state/${name}`),
    ...tfstate
      .filter((name) => TFSTATE.test(name))
      .sort()
      .map((name) => `state/tfstate/${name}`),
  ];
  const files: Record<string, string> = {};
  for (const path of names) {
    const text = await readTextIfExists(localPath(paths, path));
    if (text !== undefined) files[path] = text;
  }
  registerGeneratedValues(redactor, files, await planPublicNames(paths));
  return files;
}

/** Every string inside a JSON value with its dotted name (`env.SECRET_KEY_BASE`). */
function leaves(value: unknown, prefix = ""): [string, string][] {
  if (typeof value === "string") return [[prefix, value]];
  if (!isRecord(value)) return [];
  return Object.entries(value).flatMap(([key, item]) =>
    leaves(item, prefix === "" ? key : `${prefix}.${key}`),
  );
}

function generatedLeaves(text: string | undefined): Map<string, string> {
  if (text === undefined) return new Map();
  try {
    return new Map(leaves(JSON.parse(text)));
  } catch {
    return new Map();
  }
}

/** The copy's path of self-hosted Gitea's secrets, registered one by one with the redactor. */
const GITEA_SECRETS = "home/gitea_secrets.json";

/** The copy's path of a mail server's secrets, registered one by one with the redactor. */
const MAILCOW_SECRETS = "home/mailcow_secrets.json";

/** The copy's path of the game's Steam login, registered value by value with the redactor. */
const STEAM_LOGIN = "home/steam_login.json";

/** The copy's path of the dashboard's agents' connections, registered value by value as well. */
const AGENT_VALUES = `home/${AGENT_VALUES_FILE}`;

/**
 * Registers every value inside `files`' generated values with the redactor, each by itself, and
 * each entry of an app's previous-value variable on its own too (`previousEntries`), under the
 * label provision gives them (`app-env`); and the app's recorded values (`registerNamedValues`,
 * which leaves `publicNames` readable: the plan's non-secret mapped service variables); and
 * self-hosted Gitea's and a mail server's secrets, a game's Steam login and the dashboard's agents'
 * connections when present.
 */
export function registerGeneratedValues(
  redactor: Redactor,
  files: Record<string, string>,
  publicNames: ReadonlySet<string>,
): void {
  const recorded = generatedLeaves(files[APP_VALUES]);
  registerNamedValues(
    redactor,
    Object.fromEntries([...recorded].map(([name, value]) => [name.replace(/^[^.]*\./, ""), value])),
    publicNames,
  );
  for (const [name, value] of generatedLeaves(files[GENERATED_VALUES])) {
    redactor.addLiteral(value, "app-env");
    if (!name.startsWith("env.")) continue;
    for (const entry of previousEntries(name.slice("env.".length), value)) {
      redactor.addLiteral(entry, "app-env");
    }
  }
  for (const [, value] of generatedLeaves(files[GITEA_SECRETS])) {
    redactor.addLiteral(value, "gitea-secret");
  }
  for (const [, value] of generatedLeaves(files[MAILCOW_SECRETS])) {
    redactor.addLiteral(value, "mailcow-secret");
  }
  for (const [, value] of generatedLeaves(files[STEAM_LOGIN])) {
    redactor.addLiteral(value, "steam-login");
  }
  for (const [, value] of generatedLeaves(files[AGENT_VALUES])) {
    redactor.addLiteral(value, "agent-value");
  }
  const dataKey = files["home/OPSCREW_DATA_KEY"]?.trim();
  if (dataKey !== undefined && dataKey !== "") {
    redactor.addLiteral(dataKey, "crypt-data-key");
    const decoded = Buffer.from(dataKey, "base64");
    if (decoded.length === 32) {
      redactor.addLiteral(decoded.toString("hex"), "crypt-data-key");
    }
  }
  const unlockKey = files["home/OPSCREW_UNLOCK_SSH_KEY"]?.trim();
  if (unlockKey !== undefined && unlockKey !== "") {
    redactor.addLiteral(unlockKey, "unlock-key");
    redactor.addLiteral(`${unlockKey}\n`, "unlock-key");
  }
}

/**
 * The names (never the values) of the generated values that differ between two sets of files;
 * none when either has no generated values (a missing file is not a conflict).
 */
export function differingGeneratedNames(a: Record<string, string>, b: Record<string, string>) {
  if (a[GENERATED_VALUES] === undefined || b[GENERATED_VALUES] === undefined) return [];
  const left = generatedLeaves(a[GENERATED_VALUES]);
  const right = generatedLeaves(b[GENERATED_VALUES]);
  return [...new Set([...left.keys(), ...right.keys()])]
    .filter((name) => left.get(name) !== right.get(name))
    .sort();
}
