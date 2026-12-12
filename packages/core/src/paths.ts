import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, renameSync, statSync } from "node:fs";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir as osHomedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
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
  /** Stable id: `<slug(basename)>-<first 12 hex of sha256(normalised root)>`, one per repository. */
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
}

/** Resolves OpsCrew's local per-user directory (`OPSCREW_HOME` or `<homedir>/.opscrew`). */
export function resolveOpsCrewHomeDir(options: ResolveHomeDirOptions = {}): string {
  const env = options.env ?? process.env;
  const override = env.OPSCREW_HOME?.trim();
  if (override) return path.resolve(override);
  return path.join(path.resolve(options.homedir ?? osHomedir()), ".opscrew");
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
 * its `files.shared` holds its own architecture and the repository's scan report. Reads no
 * files, so it does not check that the app or the environment exists; a key or a name the schema
 * refuses is `INVALID_INPUT`.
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
  const projectId = projectIdFor(absRoot);
  migrateProjectHome(absRoot, homeDir, projectId);
  const repoArtefactsDir = path.join(absRoot, "opscrew");
  const repoStateDir = path.join(absRoot, ".opscrew");
  const ofApp = (dir: string) => (app === undefined ? dir : path.join(dir, "apps", app));
  const prodArtefactsDir = ofApp(repoArtefactsDir);
  const prodStateDir = ofApp(repoStateDir);
  const prodProjectHomeDir = ofApp(path.join(homeDir, "projects", projectId));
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

/**
 * Resolves the shared git directory (`.git`, or the common git directory of a `git worktree`)
 * of the checkout at `absRoot`, or `undefined` when `absRoot` is not a git repository root.
 */
function gitCommonDir(absRoot: string): string | undefined {
  const dotGit = path.join(absRoot, ".git");
  try {
    const info = statSync(dotGit);
    if (info.isDirectory()) return dotGit;
    if (info.isFile()) {
      const text = readFileSync(dotGit, "utf8");
      const match = /^gitdir:\s*(.+)$/m.exec(text);
      if (!match?.[1]) return undefined;
      const gitDir = path.resolve(absRoot, match[1].trim());
      const commonFile = path.join(gitDir, "commondir");
      if (existsSync(commonFile)) {
        const commonRel = readFileSync(commonFile, "utf8").trim();
        if (commonRel !== "") return path.resolve(gitDir, commonRel);
      }
      return gitDir;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/** Reads `[remote "origin"]` → `url` from `<commonDir>/config`, or `undefined` when absent. */
function gitOriginUrl(commonDir: string): string | undefined {
  let text: string;
  try {
    text = readFileSync(path.join(commonDir, "config"), "utf8");
  } catch {
    return undefined;
  }
  let inOrigin = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#") || line.startsWith(";")) continue;
    const section = /^\[(.+)\]$/.exec(line);
    if (section?.[1]) {
      inOrigin = /^remote\s+"origin"$/i.test(section[1].trim());
      continue;
    }
    if (!inOrigin) continue;
    const entry = /^url\s*=\s*(.+)$/i.exec(line);
    if (entry?.[1]) {
      const value = entry[1].trim().replace(/^"(.*)"$/, "$1");
      if (value !== "") return value;
    }
  }
  return undefined;
}

const DEFAULT_GIT_PORTS: Record<string, string> = {
  "https:": "443",
  "http:": "80",
  "ssh:": "22",
  "git:": "9418",
};

/**
 * Normalises a git remote URL so HTTPS, SSH, SCP-like and local clones of one repository yield the
 * same canonical key and repository name (never including embedded credentials).
 */
export function normaliseGitRemoteUrl(
  raw: string,
  baseDir?: string,
): { key: string; name: string } {
  const trimmed = raw.trim();
  const stripRepoSuffix = (p: string) => p.replace(/\/+$/, "").replace(/\.git$/i, "");

  if (/^file:\/\//i.test(trimmed)) {
    let fsPath: string;
    try {
      fsPath = fileURLToPath(trimmed);
    } catch {
      fsPath = trimmed.replace(/^file:\/\//i, "");
    }
    const norm = normaliseRoot(path.resolve(fsPath)).replaceAll("\\", "/");
    const key = stripRepoSuffix(norm);
    return { key, name: path.posix.basename(key) };
  }

  if (/^(?:https?|ssh|git):\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const host = parsed.hostname.toLowerCase();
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
      // Fall through to raw normalisation.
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

/** First (root) commit SHA of the git repository at `absRoot`, or `undefined` when unavailable. */
function gitFirstCommit(absRoot: string): string | undefined {
  try {
    const out = execFileSync("git", ["-C", absRoot, "rev-list", "--max-parents=0", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const roots = out
      .split(/\r?\n/)
      .map((line) => line.trim().toLowerCase())
      .filter((line) => /^[0-9a-f]{40,64}$/.test(line))
      .sort();
    return roots[0];
  } catch {
    return undefined;
  }
}

/**
 * Known checkout roots of the git repository at `absRoot`: `absRoot` itself, the main worktree,
 * and every linked `git worktree` recorded under `<commonDir>/worktrees`.
 */
function gitCheckoutRoots(absRoot: string, commonDir: string | undefined): string[] {
  const roots = new Set<string>();
  const add = (dir: string) => {
    const resolved = path.resolve(dir);
    roots.add(resolved);
    try {
      roots.add(realpathSync(resolved));
    } catch {
      // Directory may not exist yet.
    }
  };
  add(absRoot);
  if (commonDir === undefined) return [...roots];
  if (path.basename(commonDir) === ".git") add(path.dirname(commonDir));
  const worktreesDir = path.join(commonDir, "worktrees");
  try {
    for (const entry of readdirSync(worktreesDir)) {
      const gitdirFile = path.join(worktreesDir, entry, "gitdir");
      try {
        const raw = readFileSync(gitdirFile, "utf8").trim();
        if (raw !== "") {
          const resolvedGitFile = path.resolve(worktreesDir, entry, raw);
          add(path.dirname(resolvedGitFile));
        }
      } catch {
        // Ignore stale worktree metadata.
      }
    }
  } catch {
    // No linked worktrees.
  }
  return [...roots];
}

/**
 * Migrates an existing path-keyed project home under `<homeDir>/projects/` to the repository-keyed
 * `projectId` on first use. When two or more homes exist for the same repository, stops and names
 * them without merging.
 */
function migrateProjectHome(absRoot: string, homeDir: string, projectId: string): void {
  const commonDir = gitCommonDir(absRoot);
  if (commonDir === undefined) return;
  const legacyIds = new Set<string>();
  for (const checkout of gitCheckoutRoots(absRoot, commonDir)) {
    const id = legacyProjectIdFor(checkout);
    if (id !== projectId) legacyIds.add(id);
  }
  if (legacyIds.size === 0) return;

  const projectsDir = path.join(homeDir, "projects");
  const targetDir = path.join(projectsDir, projectId);
  const targetExists = existsSync(targetDir);
  const existingLegacy = [...legacyIds]
    .map((id) => path.join(projectsDir, id))
    .filter((dir) => existsSync(dir));

  if (existingLegacy.length === 0) return;

  const existing = [...(targetExists ? [targetDir] : []), ...existingLegacy];
  if (existing.length > 1) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `This computer has ${existing.length} project records for this repository: ${existing.join(", ")}. OpsCrew will not merge them automatically.`,
      {
        hint: `Keep the folder with the current keys and secrets at ${targetDir}, move or remove the other folder(s) out of ${projectsDir}, then run the command again.`,
      },
    );
  }

  const source = existingLegacy[0];
  if (source === undefined) return;
  try {
    renameSync(source, targetDir);
  } catch (error) {
    if (!existsSync(targetDir) || existsSync(source)) throw error;
  }
}

/**
 * Stable project id for `root`: derived from the repository's normalised `origin` remote URL, else
 * its first commit (so worktrees and clones of one repository share one id), falling back to
 * {@link legacyProjectIdFor} outside a git repository.
 */
export function projectIdFor(root: string): string {
  const absRoot = path.resolve(root);
  const commonDir = gitCommonDir(absRoot);
  if (commonDir !== undefined) {
    const origin = gitOriginUrl(commonDir);
    if (origin !== undefined) {
      const { key, name } = normaliseGitRemoteUrl(origin, path.dirname(commonDir));
      return `${slug(name)}-${sha256Hex(`git-origin:${key}`).slice(0, 12)}`;
    }
    const firstCommit = gitFirstCommit(absRoot);
    if (firstCommit !== undefined) {
      return `repo-${sha256Hex(`git-root:${firstCommit}`).slice(0, 12)}`;
    }
  }
  return legacyProjectIdFor(absRoot);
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
