import { execFileSync } from "node:child_process";
import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir as osHomedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { OpsCrewError } from "./errors";
import { sha256Hex } from "./values";

/** Absolute paths of every file and directory OpsCrew reads or writes for one project. */
export interface ProjectFiles {
  architecture: string;
  architectureMd: string;
  /**
   * `opscrew/declared.yaml` (a further app: `opscrew/apps/<key>/declared.yaml`): what is declared
   * about the app, which every environment of it shares.
   */
  declared: string;
  requirements: string;
  plan: string;
  scanReportMd: string;
  scanReportJson: string;
  securityReport: string;
  runbook: string;
  state: string;
  approvals: string;
  costs: string;
  plansDir: string;
  tfstateDir: string;
  /** `.opscrew/cloudflare.json`: this app's hostnames in OpsCrew's shared Cloudflare rules. */
  cloudflareRecord: string;
  deployKey: string;
  deployKeyPub: string;
  knownHosts: string;
  statePassphrase: string;
  /** Private record of the server and repository the deploy secrets were last stored for. */
  deploySecrets: string;
  /**
   * The scheduled check's private SSH key (`check_key`), which servers let run only OpsCrew's
   * read-only command for the disk and the scheduled snapshots' results. The check is one per
   * repository, so only the first app's prod paths hold it (`~/.opscrew/projects/<id>/check_key`).
   */
  checkKey: string;
  /** Beszel's dashboard password and agent token (`beszel_secrets.json`), private. */
  beszelSecrets: string;
  /** Self-hosted Gitea secrets (`gitea_secrets.json`: admin password, internal tokens, app API token, webhook secret), private. */
  giteaSecrets: string;
  /** The Grafana Cloud access token (`grafana_cloud_token`), private. */
  grafanaCloudToken: string;
  /**
   * A preview environment's preview key (`preview_key`): an SSH key servers let run only
   * `opscrew-preview`, whose private half goes to GitHub. The deploy key stays on this computer.
   */
  previewKey: string;
  previewKeyPub: string;
  /** The files every environment of the app shares, at the app's prod paths. */
  shared: SharedProjectFiles;
}

/**
 * The files every environment of an app shares: the app's own at its prod paths, and the
 * repository's one scan report, which every app shares.
 */
export interface SharedProjectFiles {
  architecture: string;
  architectureMd: string;
  /** `opscrew/SECURITY_SCAN.md`, the repository's, for every app. */
  scanReportMd: string;
  /** `.opscrew/scan.json`, the repository's, for every app. */
  scanReportJson: string;
  /**
   * `opscrew/proxy/` (a further app: `opscrew/apps/<key>/proxy/`): the user's additions to the
   * proxy's configuration.
   */
  proxyDir: string;
  /**
   * `opscrew/requirements.yaml` (a further app: `opscrew/apps/<key>/requirements.yaml`): the
   * answers every environment starts from.
   */
  requirementsBase: string;
}

/** Resolved locations for a project: committed artefacts, local state and user-level data. */
export interface ProjectPaths {
  /** Absolute project root. */
  root: string;
  /** The app these paths belong to: a further app's key, absent for the repository's first app. */
  app?: string;
  /** The environment these paths belong to: `prod` unless another one was asked for. */
  environment: string;
  /**
   * Stable project id written to server and localhost ownership records. For a fresh repository this
   * equals its folder id under `<homeDir>/projects/`; for a migrated home it stays the legacy id
   * recorded in `<home>/project-id` so existing server and localhost records keep matching.
   */
  projectId: string;
  /**
   * `<root>/opscrew` (another environment: `<root>/opscrew/environments/<env>`; a further app:
   * `<root>/opscrew/apps/<key>`, its environments inside it) — committed artefacts.
   */
  artefactsDir: string;
  /**
   * `<root>/.opscrew` (another environment: `.opscrew/environments/<env>`; a further app:
   * `.opscrew/apps/<key>`, its environments inside it) — local state (gitignored).
   */
  stateDir: string;
  /** `OPSCREW_HOME` or `<homedir>/.opscrew` — user-level data. */
  homeDir: string;
  /**
   * `<homeDir>/projects/<projectId>` (another environment: `…/environments/<env>`; a further app:
   * `…/apps/<key>`, its environments inside it) — per-project secrets (deploy key, passphrase).
   */
  projectHomeDir: string;
  /** `<homeDir>/audit` — audit log directory. */
  auditDir: string;
  files: ProjectFiles;
}

export interface ResolveHomeDirOptions {
  /** Environment used for `OPSCREW_HOME`. Defaults to `process.env`. */
  env?: Record<string, string | undefined>;
  /** User home directory. Defaults to `os.homedir()`. */
  homedir?: string;
}

export interface ResolveProjectPathsOptions extends ResolveHomeDirOptions {
  /** A further app's key. Absent: the repository's first app, with today's paths. */
  app?: string;
  /** The app's environment. Absent or `prod`: the app's prod paths. */
  environment?: string;
  /**
   * Folder name under `<homeDir>/projects/` (from {@link prepareProjectHome}); defaults to
   * `projectId` or {@link projectIdFor}.
   */
  projectHomeId?: string;
  /**
   * Stable project id for ownership records (from {@link prepareProjectHome}); defaults to
   * `projectHomeId` or {@link projectIdFor}.
   */
  projectId?: string;
}

/** Resolves OpsCrew's local per-user directory (`OPSCREW_HOME` or `<homedir>/.opscrew`). */
export function resolveOpsCrewHomeDir(options: ResolveHomeDirOptions = {}): string {
  const env = options.env ?? process.env;
  const override = env.OPSCREW_HOME?.trim();
  if (override) return path.resolve(override);
  return path.join(path.resolve(options.homedir ?? osHomedir()), ".opscrew");
}

/**
 * The per-user file of tokens the user stored with `opscrew credentials set`:
 * `<homeDir>/credentials.env` (`OPSCREW_HOME`, else `<homedir>/.opscrew`), outside every repository.
 */
export function credentialsFile(paths: Pick<ProjectPaths, "homeDir">): string {
  return path.join(paths.homeDir, "credentials.env");
}

/** The start of both name rules' messages, worded to follow a name. */
const NAME_RULE =
  "must be 1-16 lower-case letters, digits or hyphens and start with a letter, and not a name Windows reserves (con, nul, com1…) or one OpsCrew reserves";
/** The names both rules reserve beyond each one's own. */
const RESERVED_SHAPES =
  "github-pages, modules, storage or backups, a name starting with storage- or backups-, or a name with service or env as one of its hyphen-separated parts, such as service, db-service or env";

/**
 * The rule for an environment's name; plan-schema's `EnvironmentNameSchema` checks it too. Never
 * `storage` or `storage-…`: an environment's infrastructure root `opscrew/infra/<env>` would be a
 * storage root (`opscrew/infra/storage` for prod, `opscrew/infra/storage-<env>` otherwise). Never
 * `backups` or `backups-…` for the same reason: the off-server copy's bucket has a root of its own
 * there (`opscrew/infra/backups`, `opscrew/infra/backups-<env>`). Never
 * `modules`: that root would be `opscrew/infra/modules/`, the modules every root shares. Never
 * `production`, prod's GitHub environment. Never `github-pages`, the GitHub environment GitHub
 * Pages publishes from, which `opscrew destroy` deletes with a Pages site (plan-schema's
 * `githubEnvironmentFor` refuses a key and a name that join into it). Never `service` or `env` as
 * a part between hyphens: the environment's deploy secrets `OPSCREW_<ENV>_…` would then share a
 * name with a service's env file secret (`OPSCREW_SERVICE_<NAME>_ENV`, outside prod
 * `OPSCREW_<ENV>_SERVICE_<NAME>_ENV`) or a server-less site's variable (`OPSCREW_ENV_<NAME>`,
 * outside prod `OPSCREW_<ENV>_ENV_<NAME>`).
 */
export const ENVIRONMENT_NAME_PATTERN =
  /^(?!(?:con|prn|aux|nul|com[0-9]|lpt[0-9]|production|github-pages|modules)$)(?!(?:storage|backups)(?:-|$))(?!(?:.*-)?(?:service|env)(?:-|$))[a-z][a-z0-9-]{0,15}$/;

/** What {@link ENVIRONMENT_NAME_PATTERN} asks for, worded to follow a name. */
export const ENVIRONMENT_NAME_MESSAGE = `${NAME_RULE} (production, ${RESERVED_SHAPES})`;

/**
 * The rule for a further app's key (`plan.app.key`, `opscrew/apps/<key>/`): an environment's
 * name rules ({@link ENVIRONMENT_NAME_PATTERN}), since the key takes an environment's place in
 * every name derived from it (`opscrew/infra/<key>`, `OPSCREW_<KEY>_…`), and never `prod`, whose
 * infrastructure root `opscrew/infra/prod` is the first app's.
 */
export const APP_KEY_PATTERN =
  /^(?!(?:con|prn|aux|nul|com[0-9]|lpt[0-9]|prod|production|github-pages|modules)$)(?!(?:storage|backups)(?:-|$))(?!(?:.*-)?(?:service|env)(?:-|$))[a-z][a-z0-9-]{0,15}$/;

/** What {@link APP_KEY_PATTERN} asks for, worded to follow a key. */
export const APP_KEY_MESSAGE = `${NAME_RULE} (prod, production, ${RESERVED_SHAPES})`;

/**
 * Resolves all OpsCrew paths for the project at `root` (relative roots resolve against cwd).
 * The repository's first app (no `app`) at prod (or no environment) gets today's paths; another
 * environment gets its own artefacts, state and project-home folders, and shares `files.shared`
 * with prod. A further app's folders are under `apps/<key>`, with its environments inside them;
 * its `files.shared` holds its own architecture and the repository's scan report. Performs no
 * migration and writes no files (call {@link prepareProjectHome} once at command entry and pass
 * its `projectHomeId` and `projectId` so path resolution stays free of I/O). A key or a name the
 * schema refuses is `INVALID_INPUT`.
 */
export function resolveProjectPaths(
  root: string,
  options: ResolveProjectPathsOptions = {},
): ProjectPaths {
  const { app } = options;
  if (app !== undefined && !APP_KEY_PATTERN.test(app)) {
    throw new OpsCrewError("INVALID_INPUT", `"${app}" is not an app key: it ${APP_KEY_MESSAGE}.`, {
      hint: "Run `opscrew app list` to see the repository's apps.",
    });
  }
  const environment = options.environment ?? "prod";
  if (!ENVIRONMENT_NAME_PATTERN.test(environment)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `"${environment}" is not an environment name: it ${ENVIRONMENT_NAME_MESSAGE}.`,
      { hint: "Run `opscrew env list` to see the app's environments." },
    );
  }
  const absRoot = path.resolve(root);
  const homeDir = resolveOpsCrewHomeDir(options);
  const cached =
    options.projectHomeId === undefined && options.projectId === undefined
      ? preparedHomeCache.get(preparedCacheKey(homeDir, absRoot))
      : undefined;
  const projectHomeId =
    options.projectHomeId ??
    options.projectId ??
    cached?.projectHomeId ??
    cachedGitProjectId(absRoot);
  const projectId = options.projectId ?? cached?.projectId ?? projectHomeId;
  const repoArtefactsDir = path.join(absRoot, "opscrew");
  const repoStateDir = path.join(absRoot, ".opscrew");
  const ofApp = (dir: string) => (app === undefined ? dir : path.join(dir, "apps", app));
  const prodArtefactsDir = ofApp(repoArtefactsDir);
  const prodStateDir = ofApp(repoStateDir);
  const prodProjectHomeDir = ofApp(path.join(homeDir, "projects", projectHomeId));
  const own = (dir: string) =>
    environment === "prod" ? dir : path.join(dir, "environments", environment);
  const artefactsDir = own(prodArtefactsDir);
  const stateDir = own(prodStateDir);
  const projectHomeDir = own(prodProjectHomeDir);
  const shared: SharedProjectFiles = {
    architecture: path.join(prodArtefactsDir, "architecture.json"),
    architectureMd: path.join(prodArtefactsDir, "ARCHITECTURE.md"),
    scanReportMd: path.join(repoArtefactsDir, "SECURITY_SCAN.md"),
    scanReportJson: path.join(repoStateDir, "scan.json"),
    proxyDir: path.join(prodArtefactsDir, "proxy"),
    requirementsBase: path.join(prodArtefactsDir, "requirements.yaml"),
  };

  return {
    root: absRoot,
    ...(app === undefined ? {} : { app }),
    environment,
    projectId,
    artefactsDir,
    stateDir,
    homeDir,
    projectHomeDir,
    auditDir: path.join(homeDir, "audit"),
    files: {
      architecture: shared.architecture,
      architectureMd: shared.architectureMd,
      declared: path.join(prodArtefactsDir, "declared.yaml"),
      requirements: path.join(artefactsDir, "requirements.yaml"),
      plan: path.join(artefactsDir, "plan.yaml"),
      scanReportMd: shared.scanReportMd,
      scanReportJson: shared.scanReportJson,
      securityReport: path.join(artefactsDir, "SECURITY_REPORT.md"),
      runbook: path.join(artefactsDir, "RUNBOOK.md"),
      state: path.join(stateDir, "state.json"),
      approvals: path.join(stateDir, "approvals.jsonl"),
      costs: path.join(stateDir, "costs.jsonl"),
      plansDir: path.join(stateDir, "plans"),
      tfstateDir: path.join(stateDir, "tfstate"),
      cloudflareRecord: path.join(stateDir, "cloudflare.json"),
      deployKey: path.join(projectHomeDir, "deploy_key"),
      deployKeyPub: path.join(projectHomeDir, "deploy_key.pub"),
      knownHosts: path.join(projectHomeDir, "known_hosts"),
      statePassphrase: path.join(projectHomeDir, "state_passphrase"),
      deploySecrets: path.join(projectHomeDir, "deploy_secrets.json"),
      checkKey: path.join(projectHomeDir, "check_key"),
      beszelSecrets: path.join(projectHomeDir, "beszel_secrets.json"),
      giteaSecrets: path.join(projectHomeDir, "gitea_secrets.json"),
      grafanaCloudToken: path.join(projectHomeDir, "grafana_cloud_token"),
      previewKey: path.join(projectHomeDir, "preview_key"),
      previewKeyPub: path.join(projectHomeDir, "preview_key.pub"),
      shared,
    },
  };
}

/** The environment's infrastructure state file: `<tfstateDir>/<env>.tfstate` (`prod.tfstate` for prod). */
export function tfstateFile(paths: ProjectPaths): string {
  return path.join(paths.files.tfstateDir, `${paths.environment}.tfstate`);
}

/**
 * Normalises an absolute root so equivalent spellings hash the same: lower-cases a Windows drive
 * letter and removes trailing separators (but never the filesystem root itself).
 */
function normaliseRoot(absRoot: string): string {
  let value = absRoot.replace(/^[A-Za-z]:/, (drive) => drive.toLowerCase());
  const fsRoot = path.parse(value).root;
  while (value.length > fsRoot.length && /[\\/]$/.test(value)) value = value.slice(0, -1);
  return value;
}

function slug(name: string): string {
  const value = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");
  return value === "" ? "project" : value;
}

/** Name of the marker file inside `<homeDir>/projects/<folderId>/` preserving the stable projectId. */
export const PROJECT_ID_MARKER = "project-id";

/** Name of the marker file inside `<homeDir>/projects/<folderId>/` recording the repository's first commit SHA. */
export const FIRST_COMMIT_MARKER = "first-commit";

/**
 * File in the project's folder with every name that folder had since OpsCrew keeps it, one on a
 * line, so a path recorded under one of them is still known after a rename, also by hand (#641).
 */
export const FOLDER_NAMES_FILE = "folder-names";

/** Matches `ProjectIdSchema` in `@opscrew/connector-ssh-host` (`1-100` safe characters). */
const PROJECT_ID_MARKER_SCHEMA = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/);
const COMMIT_SHA_RE = /^[0-9a-f]{40,64}$/;

/** Process-level cache populated by {@link prepareProjectHome} so {@link resolveProjectPaths} never spawns git after {@link prepareProjectHome}. */
const preparedHomeCache = new Map<string, PreparedProjectHome>();

/** Process-level fallback cache of repo-keyed folder ids per `absRoot` (without `worktree list`). */
const gitIdCache = new Map<string, string>();

function preparedCacheKey(homeDir: string, absRoot: string): string {
  return `${normaliseRoot(homeDir)}\0${normaliseRoot(absRoot)}`;
}

function cachedGitProjectId(absRoot: string): string {
  const key = normaliseRoot(absRoot);
  const existing = gitIdCache.get(key);
  if (existing !== undefined) return existing;
  const id = repoProjectIdFrom(absRoot, readGitRepo(absRoot, { includeWorktrees: false }));
  gitIdCache.set(key, id);
  return id;
}

/** Clears the process-level project-home caches (for tests). */
export function clearProjectHomeCache(): void {
  preparedHomeCache.clear();
  gitIdCache.clear();
}

/** Git repository facts used to derive a repository-keyed project id and discover sibling worktrees. */
export interface GitRepoInfo {
  /** Shared git directory (`git rev-parse --git-common-dir`), resolved to an absolute path. */
  commonDir: string;
  /** `origin` remote URL (`git config --get remote.origin.url`), when configured. */
  originUrl?: string;
  /** First (root) commit SHA (`git rev-list --max-parents=0 HEAD`), when the repository has commits. */
  firstCommit?: string;
  /** All worktree checkout roots (`git worktree list --porcelain`). */
  worktrees: string[];
}

/** Injectable reader of git repository metadata for `absRoot` (`undefined` outside a git checkout). */
export type GitRepoReader = (absRoot: string) => GitRepoInfo | undefined;

const GIT_READ_TIMEOUT_MS = 10_000;

/**
 * Default {@link GitRepoReader}: checks for `<absRoot>/.git` first so non-git directories do not
 * spawn `git`, then reads `--git-common-dir`, `remote.origin.url`, `worktree list --porcelain`,
 * and `rev-list --max-parents=0 HEAD` via `execFileSync` (argv only, no shell, 10 s timeout).
 */
export function readGitRepo(
  absRoot: string,
  options: { includeWorktrees?: boolean } = {},
): GitRepoInfo | undefined {
  if (!existsSync(path.join(absRoot, ".git"))) return undefined;
  const run = (args: string[]): string | undefined => {
    try {
      return execFileSync("git", ["-C", absRoot, ...args], {
        encoding: "utf8",
        timeout: GIT_READ_TIMEOUT_MS,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      return undefined;
    }
  };

  const commonRaw = run(["rev-parse", "--git-common-dir"])?.trim();
  if (!commonRaw) return undefined;
  const commonDir = path.resolve(absRoot, commonRaw);

  const originUrl = run(["config", "--get", "remote.origin.url"])?.trim() || undefined;

  const rootOut = run(["rev-list", "--max-parents=0", "HEAD"]);
  const firstCommit = rootOut
    ?.split(/\r?\n/)
    .map((line) => line.trim().toLowerCase())
    .filter((line) => COMMIT_SHA_RE.test(line))
    .sort()[0];

  const worktrees: string[] = [];
  if (options.includeWorktrees === true) {
    const wtOut = run(["worktree", "list", "--porcelain"]);
    if (wtOut !== undefined) {
      for (const line of wtOut.split(/\r?\n/)) {
        if (line.startsWith("worktree ")) {
          const dir = line.slice("worktree ".length).trim();
          if (dir !== "") worktrees.push(path.resolve(dir));
        }
      }
    }
  }
  if (worktrees.length === 0) worktrees.push(absRoot);

  return {
    commonDir,
    ...(originUrl !== undefined ? { originUrl } : {}),
    ...(firstCommit !== undefined ? { firstCommit } : {}),
    worktrees,
  };
}

/**
 * Legacy path-keyed project id: `<slug(basename)>-<first 12 hex of sha256(normalised root)>`.
 * Used for non-git directories (or repositories with neither an `origin` remote nor a commit) and
 * when migrating an existing path-keyed project home to its repository-keyed id.
 */
export function legacyProjectIdFor(root: string): string {
  const normalised = normaliseRoot(path.resolve(root));
  const hash = sha256Hex(normalised).slice(0, 12);
  return `${slug(path.basename(normalised))}-${hash}`;
}

const DEFAULT_GIT_PORTS: Record<string, string> = {
  "https:": "443",
  "http:": "80",
  "ssh:": "22",
  "git:": "9418",
};

/**
 * Normalises a git remote URL so HTTPS, SSH, SCP-like and local clones of one repository yield the
 * same canonical key and repository name (never including embedded credentials). Returns
 * `undefined` for malformed `scheme://` URLs so credentials never leak into a fallback key.
 */
export function normaliseGitRemoteUrl(
  raw: string,
  baseDir?: string,
): { key: string; name: string } | undefined {
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  const stripRepoSuffix = (p: string) => p.replace(/\/+$/, "").replace(/\.git$/i, "");

  if (/^file:\/\//i.test(trimmed)) {
    let fsPath: string;
    try {
      fsPath = fileURLToPath(trimmed);
    } catch {
      return undefined;
    }
    const norm = normaliseRoot(path.resolve(fsPath)).replaceAll("\\", "/");
    const key = stripRepoSuffix(norm);
    return { key, name: path.posix.basename(key) };
  }

  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const host = parsed.hostname.toLowerCase();
      if (host === "") return undefined;
      const port =
        parsed.port !== "" && parsed.port !== DEFAULT_GIT_PORTS[parsed.protocol.toLowerCase()]
          ? `:${parsed.port}`
          : "";
      const repoPath = stripRepoSuffix(parsed.pathname.replace(/^\/+/, "")).toLowerCase();
      return {
        key: `${host}${port}/${repoPath}`,
        name: repoPath.split("/").at(-1) ?? "",
      };
    } catch {
      // Never fall through to SCP parsing with credentials intact (L3).
      return undefined;
    }
  }

  // SCP-like SSH syntax: `[user@]host:path` (exclude Windows drive paths like `C:\...` or `C:/...`).
  const scp = /^(?:[^@/\s]+@)?([A-Za-z0-9._-]+):(.+)$/.exec(trimmed);
  if (scp?.[1] && scp[2] && !/^[A-Za-z]:[\\/]/.test(trimmed)) {
    const host = scp[1].toLowerCase();
    const repoPath = stripRepoSuffix(scp[2].replace(/^\/+/, "")).toLowerCase();
    return {
      key: `${host}/${repoPath}`,
      name: repoPath.split("/").at(-1) ?? "",
    };
  }

  // Local path remote (e.g. `git clone /path/to/origin.git`).
  const resolved = baseDir === undefined ? path.resolve(trimmed) : path.resolve(baseDir, trimmed);
  const norm = normaliseRoot(resolved).replaceAll("\\", "/");
  const key = stripRepoSuffix(norm);
  return { key, name: path.posix.basename(key) };
}

/** First-commit project id for a git repository without an `origin` remote. */
function commitProjectIdFor(firstCommit: string): string {
  return `repo-${sha256Hex(`git-root:${firstCommit}`).slice(0, 12)}`;
}

/** Repository-keyed folder id from already-read {@link GitRepoInfo}, or `legacyProjectIdFor(absRoot)`. */
function repoProjectIdFrom(absRoot: string, repo: GitRepoInfo | undefined): string {
  if (repo !== undefined) {
    if (repo.originUrl !== undefined) {
      const normalised = normaliseGitRemoteUrl(repo.originUrl, path.dirname(repo.commonDir));
      if (normalised !== undefined) {
        return `${slug(normalised.name)}-${sha256Hex(`git-origin:${normalised.key}`).slice(0, 12)}`;
      }
    }
    if (repo.firstCommit !== undefined) {
      return commitProjectIdFor(repo.firstCommit);
    }
  }
  return legacyProjectIdFor(absRoot);
}

/**
 * Extracts the top-level project folder id (`<homeDir>/projects/<folderId>`) from an already
 * resolved {@link ProjectPaths}, so sibling-app/environment path helpers do not re-read git.
 */
export function projectHomeFolderId(
  paths: Pick<ProjectPaths, "homeDir" | "projectHomeDir">,
): string | undefined {
  const rel = path.relative(path.join(paths.homeDir, "projects"), paths.projectHomeDir);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) return undefined;
  return rel.split(path.sep)[0] || undefined;
}

/** Options for {@link prepareProjectHome}. */
export interface PrepareProjectHomeOptions extends ResolveHomeDirOptions {
  /** Injectable git repository reader (defaults to {@link readGitRepo}). */
  readGitRepo?: GitRepoReader;
  /** Injectable folder rename (defaults to `fs.renameSync`). */
  rename?: (from: string, to: string) => void;
}

/** Resolved folder id and stable record id returned by {@link prepareProjectHome}. */
export interface PreparedProjectHome {
  /** Folder name under `<homeDir>/projects/`. */
  projectHomeId: string;
  /** Stable id written to server and localhost ownership records (from `<home>/project-id` when present). */
  projectId: string;
}

/**
 * Reads and validates `<dir>/project-id` if present, else `undefined`.
 * Throws `ARTIFACT_INVALID` when the file exists but holds an invalid project id (L4).
 */
function readProjectIdMarker(dir: string): string | undefined {
  const markerPath = path.join(dir, PROJECT_ID_MARKER);
  let raw: string;
  try {
    raw = readFileSync(markerPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const value = raw.trim();
  const parsed = PROJECT_ID_MARKER_SCHEMA.safeParse(value);
  if (!parsed.success) {
    throw new OpsCrewError(
      "ARTIFACT_INVALID",
      `The project id file ${markerPath} is not valid (expected 1-100 letters, digits, ".", "_" or "-").`,
      {
        hint: `Restore ${markerPath} from your backup or recovery copy (\`opscrew secrets restore\`), or remove it if this is a brand-new project.`,
        cause: parsed.error,
      },
    );
  }
  return parsed.data;
}

/** Writes `<dir>/project-id` once when missing. */
function writeProjectIdMarkerIfMissing(dir: string, id: string): void {
  const marker = path.join(dir, PROJECT_ID_MARKER);
  if (existsSync(marker)) return;
  try {
    writeFileSync(marker, `${id}\n`, { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

/** Reads `<dir>/first-commit` if present and valid, else `undefined`. */
function readFirstCommitMarker(dir: string): string | undefined {
  try {
    const value = readFileSync(path.join(dir, FIRST_COMMIT_MARKER), "utf8").trim().toLowerCase();
    return COMMIT_SHA_RE.test(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Writes `<dir>/first-commit` once when missing. */
function writeFirstCommitMarkerIfMissing(dir: string, firstCommit: string): void {
  const marker = path.join(dir, FIRST_COMMIT_MARKER);
  if (existsSync(marker)) return;
  try {
    writeFileSync(marker, `${firstCommit}\n`, { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

/** The valid names in `<dir>/folder-names`; none when it is missing or can't be read. */
function readFolderNames(dir: string): string[] {
  try {
    return readFileSync(path.join(dir, FOLDER_NAMES_FILE), "utf8")
      .split(/\r?\n/)
      .filter((name) => PROJECT_ID_MARKER_SCHEMA.safeParse(name).success);
  } catch {
    return [];
  }
}

/**
 * Adds the folder's own name to `<dir>/folder-names` when it isn't there yet. The file is replaced
 * whole, so a command that is cut off leaves the list as it was, never half a name.
 */
function addFolderName(dir: string): void {
  const names = readFolderNames(dir);
  const name = path.basename(dir);
  if (names.includes(name)) return;
  const file = path.join(dir, FOLDER_NAMES_FILE);
  const next = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(next, `${[...names, name].join("\n")}\n`);
    renameSync(next, file);
  } catch (error) {
    rmSync(next, { force: true });
    throw error;
  }
}

/** {@link addFolderName} where nothing depends on it yet: the next command tries again. */
function tryAddFolderName(dir: string): void {
  try {
    addFolderName(dir);
  } catch {
    // A folder that can't be written still works as it is.
  }
}

/** Matches the 12-hex suffix of a legacy `<slug>-<12hex>` project home folder. */
const LEGACY_HASH_SUFFIX_RE = /^[0-9a-f]{12}$/;

/**
 * Scans `projectsDir` for possible earlier homes when `targetDir` is missing (L2, L3, NL1):
 * - homes whose `first-commit` marker matches `firstCommit` (e.g. after `origin` was renamed or removed);
 * - homes matching the exact legacy shape `<slug>-<12 hex>` without a `project-id` marker (possible
 *   legacy home of another clone on this computer; unrelated repos like `shop-admin-<12 hex>` do not match).
 * Never migrates them automatically (a fork shares the first commit, and another clone's path is unknown).
 */
function findOrphanedHomes(
  projectsDir: string,
  targetId: string,
  firstCommit: string | undefined,
): { dir: string; reason: string }[] {
  let entries: string[];
  try {
    entries = readdirSync(projectsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name !== targetId)
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
  const slugPrefix = targetId.includes("-") ? targetId.slice(0, targetId.lastIndexOf("-") + 1) : "";
  const matches: { dir: string; reason: string }[] = [];
  for (const name of entries) {
    const dir = path.join(projectsDir, name);
    if (firstCommit !== undefined && readFirstCommitMarker(dir) === firstCommit) {
      matches.push({ dir, reason: "same first commit" });
      continue;
    }
    if (
      slugPrefix !== "" &&
      slugPrefix !== "repo-" &&
      name.startsWith(slugPrefix) &&
      LEGACY_HASH_SUFFIX_RE.test(name.slice(slugPrefix.length)) &&
      !existsSync(path.join(dir, PROJECT_ID_MARKER))
    ) {
      matches.push({ dir, reason: "same project name without a project-id marker" });
    }
  }
  return matches;
}

/**
 * Prepares the project home for `root` once at command entry (CLI / MCP server) and caches the
 * result for the process so {@link resolveProjectPaths} never spawns git:
 * - Computes the repository-keyed `projectHomeId` (`origin` URL → first commit → legacy path).
 * - Migrates a single existing legacy path-keyed home (or earlier no-remote `repo-<hash>` home
 *   once `origin` is added) to `<homeDir>/projects/<projectHomeId>` via one atomic rename,
 *   writing `<home>/project-id` into the source folder *before* the rename so concurrent commands
 *   always observe the preserved id.
 * - Records `<home>/first-commit` beside `<home>/project-id`. When the target home is missing,
 *   stops and names any existing homes matching the same first commit (e.g. after renaming or
 *   removing `origin`) or the same `<slug>-*` without a marker (possible earlier home of another
 *   clone), never migrating them automatically.
 * - Lists the folder's name in its own `<home>/folder-names`, before a rename and before a stop
 *   that asks the user for one, so a path recorded under that name is found afterwards.
 * - Limit: when a second, separate clone of a pre-upgrade repository runs first, this checkout
 *   cannot know the first clone's path; OpsCrew surfaces any unmigrated `<slug>-*` folder above
 *   so the user can rename it to the repository home manually.
 * - Stops with `OpsCrewError("PHASE_PRECONDITION")` naming every folder and its checkout when two
 *   or more homes exist for the same repository, never merging silently.
 */
export function prepareProjectHome(
  root: string,
  options: PrepareProjectHomeOptions = {},
): PreparedProjectHome {
  const absRoot = path.resolve(root);
  const homeDir = resolveOpsCrewHomeDir(options);
  const reader = options.readGitRepo ?? ((r: string) => readGitRepo(r, { includeWorktrees: true }));
  const repo = reader(absRoot);
  const projectHomeId = repoProjectIdFrom(absRoot, repo);

  const projectsDir = path.join(homeDir, "projects");
  const targetDir = path.join(projectsDir, projectHomeId);

  if (repo !== undefined) {
    interface Candidate {
      id: string;
      dir: string;
      label: string;
    }
    const candidates = new Map<string, Candidate>();
    const addCandidate = (id: string, label: string) => {
      if (id === projectHomeId || candidates.has(id)) return;
      candidates.set(id, { id, dir: path.join(projectsDir, id), label });
    };

    // Every known checkout root (current checkout + all git worktrees, plus realpaths).
    const seenRoots = new Set<string>();
    const checkouts = [absRoot, ...repo.worktrees];
    for (const checkout of checkouts) {
      const resolved = path.resolve(checkout);
      if (!seenRoots.has(resolved)) {
        seenRoots.add(resolved);
        addCandidate(legacyProjectIdFor(resolved), `checkout ${resolved}`);
      }
      try {
        const real = realpathSync(resolved);
        if (!seenRoots.has(real)) {
          seenRoots.add(real);
          addCandidate(legacyProjectIdFor(real), `checkout ${resolved}`);
        }
      } catch {
        // Directory may not exist yet.
      }
    }

    // Earlier no-remote home (`repo-<firstCommit>`) once an `origin` remote is added (L2).
    if (repo.firstCommit !== undefined) {
      addCandidate(commitProjectIdFor(repo.firstCommit), "no-remote repository home");
    }

    const targetExists = existsSync(targetDir);
    const existingLegacy = [...candidates.values()].filter((c) => existsSync(c.dir));

    if (existingLegacy.length > 0) {
      const existing: Candidate[] = [
        ...(targetExists ? [{ id: projectHomeId, dir: targetDir, label: "repository home" }] : []),
        ...existingLegacy,
      ];
      if (existing.length > 1) {
        for (const { dir } of existing) tryAddFolderName(dir);
        const listed = existing.map((c) => `${c.dir} (${c.label})`).join(", ");
        throw new OpsCrewError(
          "PHASE_PRECONDITION",
          `This computer has ${existing.length} project records for this repository: ${listed}. OpsCrew will not merge them automatically.`,
          {
            hint: `Rename the one to keep to ${targetDir}, and move the others outside ${projectsDir} (don't delete them: they hold deploy keys and secrets), then run the command again.`,
          },
        );
      }

      const source = existingLegacy[0];
      if (source !== undefined) {
        // Write the marker into source.dir BEFORE the rename so it moves atomically with the
        // folder and a concurrent command never races to stamp the new id (L1).
        const priorMarker = readProjectIdMarker(source.dir);
        writeProjectIdMarkerIfMissing(source.dir, priorMarker ?? source.id);
        if (repo.firstCommit !== undefined) {
          writeFirstCommitMarkerIfMissing(source.dir, repo.firstCommit);
        }
        const move = options.rename ?? renameSync;
        try {
          addFolderName(source.dir);
          move(source.dir, targetDir);
        } catch (error) {
          if (!existsSync(targetDir) || existsSync(source.dir)) {
            const detail = error instanceof Error ? error.message : String(error);
            throw new OpsCrewError(
              "PHASE_PRECONDITION",
              `Could not move the project home from ${source.dir} to ${targetDir} (${detail}). Nothing was moved.`,
              {
                hint: "Close any other OpsCrew commands or programs using files in that folder, then run the command again.",
                cause: error,
              },
            );
          }
        }
      }
    } else if (!targetExists) {
      // Target is missing and no automatic migration matched: check for orphaned homes with the
      // same first commit (e.g. renamed/removed origin) or same slug without a marker (L2, L3).
      const orphans = findOrphanedHomes(projectsDir, projectHomeId, repo.firstCommit);
      if (orphans.length > 0) {
        for (const { dir } of orphans) tryAddFolderName(dir);
        const listed = orphans.map((o) => `${o.dir} (${o.reason})`).join(", ");
        const first = orphans[0]?.dir ?? "<existing-home>";
        throw new OpsCrewError(
          "PHASE_PRECONDITION",
          `No project home exists at ${targetDir}, but this computer already has possible earlier project home(s): ${listed}. OpsCrew will not move them automatically (a fork shares the first commit, and another clone's path is not known from this checkout).`,
          {
            hint: `If one of those folders belongs to this repository (for example after changing the \`origin\` remote or switching clones), rename it to ${targetDir} (e.g. \`mv "${first}" "${targetDir}"\`), then run the command again. If this is a separate fork, create an empty ${targetDir} first.`,
          },
        );
      }
    }
  }

  let result: PreparedProjectHome = { projectHomeId, projectId: projectHomeId };
  if (existsSync(targetDir)) {
    const marker = readProjectIdMarker(targetDir);
    tryAddFolderName(targetDir);
    if (repo?.firstCommit !== undefined) {
      writeFirstCommitMarkerIfMissing(targetDir, repo.firstCommit);
    }
    if (marker !== undefined) {
      result = { projectHomeId, projectId: marker };
    } else {
      writeProjectIdMarkerIfMissing(targetDir, projectHomeId);
    }
  }
  preparedHomeCache.set(preparedCacheKey(homeDir, absRoot), result);
  gitIdCache.set(normaliseRoot(absRoot), projectHomeId);
  return result;
}

/**
 * How OpsCrew records a file of the project's own folder in OpsCrew's home (`deploy_key`): from that
 * folder, whatever its name is, so a later move of the folder, another computer or WSL still finds
 * it. No such folder exists. An OpsCrew before 0.2.18 reads it as a key file under `~/`, which it
 * reports as missing, and records its own path again with `opscrew interview`.
 */
const OWN_FILE_PREFIX = "~/.opscrew/this-project/";

/** What {@link currentProjectFile} and {@link recordedProjectFile} need of a project's paths. */
export type ProjectHomePaths = Pick<ProjectPaths, "root" | "homeDir" | "projectHomeDir">;

/** An absolute path's parts, whichever system wrote it. */
interface FileParts {
  /** The Windows drive (`c`), also for WSL's `/mnt/c`; `""` on a POSIX system. */
  drive: string;
  /** Written the Windows way, where names have no case. */
  windows: boolean;
  names: string[];
}

/** True for a folder's or file's plain name on every system: no `..`, separator or stream. */
function isPlainName(name: string): boolean {
  return name !== "" && name !== "." && name !== ".." && !/[\\/:\0]/.test(name);
}

/**
 * The parts of an absolute path (`/…`, `~/…`, `C:\…`, `C:/…`); `undefined` for any other, and for
 * one with `.` or `..` in it.
 */
function fileParts(file: string): FileParts | undefined {
  const text = /^~[\\/]/.test(file) ? path.join(osHomedir(), file.slice(2)) : file;
  const split = (rest: string, by: RegExp) => rest.split(by).filter((name) => name !== "");
  const windows = /^([A-Za-z]):[\\/](.*)$/s.exec(text);
  const wsl = /^\/mnt\/([a-z])\/(.*)$/s.exec(text);
  const [, drive = "", rest = ""] = windows ?? wsl ?? ["", "", text.slice(1)];
  if (windows === null && !/^\/(?!\/)/.test(text)) return undefined;
  const names = split(rest, windows === null ? /\// : /[\\/]/);
  if (names.some((name) => name === "." || name === "..")) return undefined;
  return { drive: drive.toLowerCase(), windows: windows !== null, names };
}

/** Where a path is in a `projects` folder of OpsCrew's: {@link insideProjects}. */
interface InsideProjects {
  /** The project folder's name. */
  folder: string;
  /** The names below it. */
  names: string[];
  sameName: (a: string, b: string) => boolean;
}

/** Where `file` is inside `<homeDir>/projects`: the project folder's name and the names below it. */
function insideProjects(homeDir: string, file: string): InsideProjects | undefined {
  const base = fileParts(path.join(homeDir, "projects"));
  const parts = fileParts(file);
  if (base === undefined || parts === undefined || base.drive !== parts.drive) return undefined;
  const anyCase = base.windows || parts.windows;
  const sameName = (a: string, b: string) =>
    anyCase ? a.toLowerCase() === b.toLowerCase() : a === b;
  if (!base.names.every((name, i) => sameName(name, parts.names[i] ?? ""))) return undefined;
  const [folder, ...names] = parts.names.slice(base.names.length);
  if (folder === undefined || names.length === 0 || !names.every(isPlainName)) return undefined;
  return { folder, names, sameName };
}

/**
 * Where `file` is inside another OpsCrew folder, `<any folder>/.opscrew/projects`: one of another
 * computer or user, as a recovery copy brings it. `undefined` while something exists there.
 */
function insideOtherProjects(file: string): InsideProjects | undefined {
  const parts = fileParts(file);
  if (parts === undefined) return undefined;
  const sameName = (a: string, b: string) =>
    parts.windows ? a.toLowerCase() === b.toLowerCase() : a === b;
  const at = parts.names.findIndex(
    (name, i) => sameName(name, ".opscrew") && sameName(parts.names[i + 1] ?? "", "projects"),
  );
  const [folder, ...names] = at === -1 ? [] : parts.names.slice(at + 2);
  if (folder === undefined || names.length === 0 || !names.every(isPlainName)) return undefined;
  // The same path as this system reads it: WSL has `C:\` at `/mnt/c`, and Windows the reverse.
  const drive =
    parts.drive === ""
      ? ""
      : process.platform === "win32"
        ? `${parts.drive}:`
        : `/mnt/${parts.drive}`;
  if (existsSync(file) || existsSync(`${drive}/${parts.names.join("/")}`)) return undefined;
  return { folder, names, sameName };
}

/**
 * The names the project's folder `dir` had before: those it lists itself (`folder-names`), the one
 * its `project-id` preserves, the one from its first commit (a repository that got its `origin`
 * later), and the one from this checkout's path. Never a name that only looks alike.
 */
function formerFolderNames(root: string, dir: string): string[] {
  const names = [legacyProjectIdFor(root), ...readFolderNames(dir)];
  try {
    names.push(legacyProjectIdFor(realpathSync(root)));
  } catch {
    // The checkout may be gone; its path still says the name.
  }
  try {
    const marker = readProjectIdMarker(dir);
    if (marker !== undefined) names.push(marker);
  } catch {
    // A damaged marker names nothing; `prepareProjectHome` reports it.
  }
  const firstCommit = readFirstCommitMarker(dir);
  if (firstCommit !== undefined) names.push(commitProjectIdFor(firstCommit));
  return names;
}

/** True when `file` exists and links lead it out of the folder `dir`. */
function leadsOutOf(dir: string, file: string): boolean {
  try {
    const rel = path.relative(realpathSync(dir), realpathSync(file));
    return rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
  } catch {
    return false;
  }
}

/**
 * Where a path OpsCrew recorded is now (#641): a file of the project's own folder in OpsCrew's home,
 * recorded from that folder ({@link recordedProjectFile}) or as a full path into it under today's
 * name or one it had before, is the same file in today's folder, whether or not it exists. So is
 * one in another computer's or user's OpsCrew folder under such a name, while nothing exists at
 * that path. Every other path comes back as it was recorded: a file of the user's elsewhere, one in
 * another project's folder, one with `..`, and one that links would lead out of today's folder. A
 * former name that another project's folder has now still means this project's file: its key is
 * never taken. Changes nothing on disk.
 */
export function currentProjectFile(paths: ProjectHomePaths, recorded: string): string {
  const folder = projectHomeFolderId(paths);
  if (folder === undefined) return recorded;
  const projects = path.join(paths.homeDir, "projects");
  const home = path.join(projects, folder);
  if (recorded.startsWith(OWN_FILE_PREFIX)) {
    const names = recorded.slice(OWN_FILE_PREFIX.length).split("/");
    return names.every(isPlainName) ? path.join(home, ...names) : recorded;
  }
  const here = insideProjects(paths.homeDir, recorded);
  const inside = here ?? insideOtherProjects(recorded);
  if (inside === undefined) return recorded;
  const today = path.join(home, ...inside.names);
  if (here !== undefined && inside.sameName(inside.folder, folder)) {
    // As recorded when this system reads it so; else written by the other side of WSL.
    return path.isAbsolute(recorded) && path.resolve(recorded) === today ? recorded : today;
  }
  const ours = [folder, ...formerFolderNames(paths.root, home)];
  if (!ours.some((name) => inside.sameName(name, inside.folder))) return recorded;
  return leadsOutOf(home, today) ? recorded : today;
}

/**
 * How a record keeps `file` (#641): from the project's own folder when it is in it, so
 * {@link currentProjectFile} finds it wherever that folder is; any other path as it is, and one that
 * links lead out of the folder.
 */
export function recordedProjectFile(paths: ProjectHomePaths, file: string): string {
  const folder = projectHomeFolderId(paths);
  const inside = folder === undefined ? undefined : insideProjects(paths.homeDir, file);
  if (folder === undefined || inside === undefined || !inside.sameName(inside.folder, folder)) {
    return file;
  }
  const home = path.join(paths.homeDir, "projects", folder);
  if (leadsOutOf(home, path.join(home, ...inside.names))) return file;
  return `${OWN_FILE_PREFIX}${inside.names.join("/")}`;
}

/**
 * Stable project id for `root`: derived from the repository's normalised `origin` remote URL, else
 * its first commit (so worktrees and clones of one repository share one id), falling back to
 * {@link legacyProjectIdFor} outside a git repository.
 */
export function projectIdFor(root: string, readRepo: GitRepoReader = readGitRepo): string {
  const absRoot = path.resolve(root);
  return repoProjectIdFrom(absRoot, readRepo(absRoot));
}

/** Creates `<root>/.opscrew/` and a `.gitignore` containing `*` inside it when missing. */
export async function ensureStateDir(paths: ProjectPaths): Promise<void> {
  await mkdir(paths.stateDir, { recursive: true });
  try {
    await writeFile(path.join(paths.stateDir, ".gitignore"), "*\n", { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

/** Path of `abs` relative to `root`, with forward slashes (`""` when they are the same). */
export function toPosixRelative(root: string, abs: string): string {
  return path.relative(root, abs).split(path.sep).join("/");
}

/** `text` without a leading UTF-8 byte order mark. */
export function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** The file's UTF-8 text, or `undefined` when it does not exist; any other read error is thrown. */
export async function readTextIfExists(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** True when something exists at `file` (a file or a folder). */
export async function exists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}
