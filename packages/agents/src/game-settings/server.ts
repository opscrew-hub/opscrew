/**
 * Reads the settings of a game's files on its server, once, for `opscrew game settings` (feature
 * 089, spec FR-8979 to FR-8982, plan.md D17). The file comes over the login the command already
 * uses, out of a container that runs as the game's own user with the game's folder read-only, no
 * network and no capability, so it reads what that user can read and nothing else. The app, the
 * game and its agent stay as they are, and nothing of the file but its settings' names, types and
 * access leaves this module.
 */
import { linuxGsmHomeDir, linuxGsmUser, probePrivilege } from "@opscrew/connector-ssh-host";
import type { CommandResult, RemoteExec } from "@opscrew/contracts";
import { errorText } from "@opscrew/core";
import { APPS_DIR, GAME_AGENT_DATA_PREFIX, IMAGES, shellQuote } from "@opscrew/iac-templates";
import {
  APP_SERVER,
  type DeployPlan,
  GAME_CONFIG_FORMAT_EXTENSIONS,
  type GameConfigFormat,
  type GameConfigRoot,
  gameServerAgentOf,
  linuxGsmOf,
  readArtifact,
} from "@opscrew/plan-schema";
import { MAX_CONFIG_BYTES } from "@opscrew/server-agent";
import type { PhaseDeps } from "../context";
import { hasGameMigration } from "../game-migrate";
import type { ProvisionServices } from "../provision/types";
import { loginShell } from "../shared/servers";
import { deployShell } from "../status/certificates";
import {
  type GameSettingsIssue,
  type GameSettingsList,
  gameSettingsPathIssue,
  listGameSettings,
} from "./list";

/** The most files the listing gives, and how many folders deep it looks (FR-8979). */
export const GAME_SETTINGS_MAX_FILES = 500;
export const GAME_SETTINGS_MAX_DEPTH = 8;
/** The most files the server sends, before the ones no plan may name are left out. */
const MAX_FOUND = 5_000;

/** The image the container runs in: the edge's pinned one, which `drift` uses too. */
const IMAGE = IMAGES.caddy.ref;
/** The folder of a native game's data, in its user's home folder. */
const NATIVE_DATA_DIR = "serverfiles";
const DEPLOY_USER = "deploy";
const CONTAINER_SECONDS = 30;
const SSH_TIMEOUT_MS = 90_000;
const PULL_TIMEOUT_MS = 5 * 60_000;

/** Why the settings can't be listed: a stable code for programs, and a message for people. */
export type GameSettingsRefusal =
  | GameSettingsIssue
  | {
      readonly code:
        | "not-a-game-server"
        | "no-agent"
        | "moving"
        | "no-login"
        | "no-such-file"
        | "not-readable"
        | "too-large"
        | "server-error";
      readonly message: string;
    };

type ServerRefusal = Exclude<GameSettingsRefusal, GameSettingsIssue>;

export interface GameSettingsServices {
  /** The login's shell on `host` (tests). */
  remote?: ProvisionServices["remote"];
}

/** One file that could hold settings. */
export interface GameSettingsFile {
  readonly root: GameConfigRoot;
  readonly path: string;
  readonly size: number;
}

export interface GameSettingsFiles {
  readonly files: readonly GameSettingsFile[];
  /** True when there may be more files than these: a cap or the time limit was reached. */
  readonly more: boolean;
  /** Files left out because their names hold a secret or a character that can't be printed. */
  readonly hidden: number;
}

/** The game's folder on the server, and the login that starts containers there. */
interface GameFolder {
  readonly remote: RemoteExec;
  /** `docker`, or with sudo. */
  readonly docker: string;
  /** The host folder to mount. The game's user can't replace it: its parent isn't that user's. */
  readonly source: string;
  /** The folders from there to the game's data. */
  readonly data: readonly string[];
  /** The user the game's files belong to. */
  readonly user: string;
  readonly native: boolean;
}

/**
 * Walks to a folder in `/game` without following a link: each folder is entered and the place it
 * led to compared with the one meant, so a folder swapped for a link meanwhile is noticed. Takes
 * the count of folders, the folders, then the script's own arguments.
 */
const WALK = `say() { printf '%s\\n' "$*"; exit 0; }
at=/game
cd "$at" || exit 3
n=$1
shift
while [ "$n" -gt 0 ]; do
  [ ! -L "./$1" ] || say link
  [ -e "./$1" ] || say missing
  [ -d "./$1" ] || say link
  cd -P "./$1" 2>/dev/null || say denied
  at=$at/$1
  [ "$(pwd -P)" = "$at" ] || say link
  shift
  n=$((n - 1))
done
`;

/**
 * Reads the file `$1`: opened first, then the open file is checked (where it really is, its kind,
 * links, owner and size), so what was checked is what is read.
 */
const READ = `${WALK}max=$2
[ ! -L "./$1" ] || say link
[ -e "./$1" ] || say missing
[ -f "./$1" ] || say not-regular
[ -r "./$1" ] || say denied
exec 3< "./$1"
[ "$(readlink /proc/self/fd/3)" = "$at/$1" ] || say changed
[ -f /proc/self/fd/3 ] || say not-regular
set -- $(stat -L -c '%h %u %s' /proc/self/fd/3)
[ "$1" = 1 ] || say not-regular
[ "$2" = "$(id -u)" ] || say owner
[ "$3" -le "$max" ] || say too-large
echo ok
head -c "$((max + 1))" <&3 | base64
`;

/** Lists files: `$1` is the most to send, `$2` a folder to leave out, the rest find's test. */
const LIST = `${WALK}limit=$1
skip=$2
shift 2
echo ok
find . -maxdepth ${GAME_SETTINGS_MAX_DEPTH + 1} -path "./$skip" -prune -o -type f "$@" ! -path '*
*' -exec stat -c '%s %n' {} + 2>/dev/null | head -n "$limit"
echo end
`;

/** `script` with `args` in a one-shot container that sees only the game's folder, read-only. */
function containerCommand(
  folder: GameFolder,
  ids: string,
  script: string,
  args: readonly string[],
): string {
  return [
    folder.docker,
    "run --rm --pull=never --network none --read-only --cap-drop ALL",
    "--security-opt no-new-privileges --pids-limit 64 --memory 64m",
    // The file goes through standard output, which a log driver would keep on the server.
    "--log-driver none",
    `--user ${ids}`,
    `--mount ${shellQuote(`type=bind,src=${folder.source},dst=/game,readonly`)}`,
    `--entrypoint sh ${shellQuote(IMAGE)} -c`,
    // The first shell stays, so the limit's signal reaches the script: the first process of a
    // container gets none from inside it.
    shellQuote(`timeout -s KILL ${CONTAINER_SECONDS} sh -c "$@"; exit $?`),
    "sh",
    ...[script, "sh", ...args].map(shellQuote),
  ].join(" ");
}

const refuse = (code: ServerRefusal["code"], message: string): ServerRefusal => ({ code, message });
const isRefusal = (value: object): value is GameSettingsRefusal => "code" in value;

const UNREACHABLE = "Check that the server is up and that SSH works, then try again.";

/** Where the game's files are, by the plan, and a login to read them with. */
async function gameFolder(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: GameSettingsServices,
): Promise<GameFolder | ServerRefusal> {
  if (plan.gameServer === undefined) {
    return refuse(
      "not-a-game-server",
      "This app isn't a game server, so it has no game settings files.",
    );
  }
  if (hasGameMigration(plan)) {
    return refuse(
      "moving",
      "This game is being moved between Docker and native LinuxGSM. Finish or abort the move with `opscrew game migrate`, then try again.",
    );
  }
  const native = linuxGsmOf(plan) !== undefined;
  const agent = gameServerAgentOf(plan);
  if (!native && agent === undefined) {
    return refuse(
      "no-agent",
      "This game runs in Docker without OpsCrew's game agent, so OpsCrew doesn't know where its files are, and there is no editor to grant settings to. Add `agent` under `gameServer` in opscrew/plan.yaml with the game's `dataDir`, run `opscrew provision`, then try again.",
    );
  }
  if (plan.target.provider === "portainer") {
    return refuse(
      "no-login",
      "This game runs in your Portainer, where OpsCrew has no login that can read its files.",
    );
  }
  try {
    const app = plan.app.name;
    const where = native
      ? { source: linuxGsmHomeDir(app), data: [NATIVE_DATA_DIR], user: linuxGsmUser(app) }
      : {
          source: `${APPS_DIR}/${app}/${GAME_AGENT_DATA_PREFIX}`,
          data: (agent?.dataDir ?? "").split("/").filter((part) => part !== ""),
          user: DEPLOY_USER,
        };
    const deploy = await deployShell(deps, plan, services);
    if (deploy !== undefined) return { ...where, native, remote: deploy, docker: "docker" };
    const { remote, login } = await loginShell(deps, plan, APP_SERVER, services);
    const privilege = login.own ? await probePrivilege(remote) : "docker";
    if (privilege === "none" || privilege === "sudo-password") {
      return refuse(
        "no-login",
        "The login OpsCrew has for your server is not root and has no passwordless sudo, so it can't read the game's files.",
      );
    }
    return { ...where, native, remote, docker: privilege === "sudo" ? "sudo -n docker" : "docker" };
  } catch (error) {
    return refuse("no-login", deps.redactor.redact(errorText(error)));
  }
}

/** What the server said when a command failed, short and without secrets. */
function failure(deps: PhaseDeps, what: string, result: CommandResult): ServerRefusal {
  if (result.exitCode === 255) {
    return refuse("no-login", `OpsCrew couldn't connect to the game's server. ${UNREACHABLE}`);
  }
  if (result.exitCode === 137) {
    return refuse("server-error", `The server took too long to ${what}. Try again later.`);
  }
  // Only Docker and the shell write here, never the file's content.
  const said = deps.redactor.redact(result.stderr.trim().split("\n").at(-1) ?? "").slice(0, 300);
  return refuse(
    "server-error",
    `OpsCrew couldn't ${what} on the game's server${said === "" ? "" : ` (${said})`}. Run \`opscrew status\` to see what is wrong there, then try again.`,
  );
}

/** The game user's ids, and the image on the server; fetched when it isn't there. */
async function prepare(deps: PhaseDeps, folder: GameFolder): Promise<string | ServerRefusal> {
  const { remote, docker, user } = folder;
  const probe = await remote.run(
    `printf 'ids %s:%s\\n' "$(id -u ${shellQuote(user)} 2>/dev/null)" "$(id -g ${shellQuote(user)} 2>/dev/null)"; ${docker} image inspect --format present ${shellQuote(IMAGE)} 2>/dev/null || true`,
    { timeoutMs: SSH_TIMEOUT_MS },
  );
  if (probe.exitCode !== 0) return failure(deps, "look at the game's files", probe);
  const ids = /^ids ([1-9][0-9]*:[1-9][0-9]*)$/m.exec(probe.stdout)?.[1];
  if (ids === undefined) {
    return refuse(
      "no-such-file",
      `The game isn't installed on its server yet: its user ${user} isn't there. Run \`opscrew provision\`, start the game once, then try again.`,
    );
  }
  if (!/^present$/m.test(probe.stdout)) {
    deps.reporter.step("Downloading the image OpsCrew reads the game's files with to the server");
    const pull = await remote.run(`${docker} pull --quiet ${shellQuote(IMAGE)}`, {
      timeoutMs: PULL_TIMEOUT_MS,
    });
    if (pull.exitCode !== 0) return failure(deps, "download the image it reads files with", pull);
  }
  return ids;
}

/** Runs `script` on the game's folder and audits it with `action`, which names no setting. */
async function runInFolder(
  deps: PhaseDeps,
  folder: GameFolder,
  ids: string,
  script: string,
  args: readonly string[],
  action: string,
): Promise<CommandResult> {
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: `${action} (read-only)`,
    target: "server",
    decision: "allow",
  });
  return folder.remote.run(containerCommand(folder, ids, script, args), {
    timeoutMs: SSH_TIMEOUT_MS,
  });
}

/** The folders to walk from the mount to `root`, or why the game has no such root. */
function rootFolders(folder: GameFolder, root: GameConfigRoot): readonly string[] | ServerRefusal {
  if (root === "data") return folder.data;
  if (folder.native) return [];
  return refuse(
    "no-such-file",
    "This game runs in Docker, where only its data folder has settings files. Leave out `--root home`.",
  );
}

/** What each answer of the script but `ok` means for the file at `path`. */
function answerRefusal(answer: string, path: string): ServerRefusal {
  switch (answer) {
    case "missing":
      return refuse(
        "no-such-file",
        `There is no file ${path} in the game's folder. Run \`opscrew game settings\` without a file to see the ones that are there, or start the game once so it writes its config.`,
      );
    case "link":
      return refuse(
        "not-readable",
        `The file ${path} is a link or is reached through one, and OpsCrew follows none. Name the real file.`,
      );
    case "not-regular":
      return refuse(
        "not-readable",
        `${path} isn't a plain file with one link (it is a folder, a pipe, or has another hard link), so the game agent couldn't edit it either.`,
      );
    case "denied":
    case "owner":
      return refuse(
        "not-readable",
        `The file ${path} doesn't belong to the user the game's files belong to, so the game agent couldn't edit it either. Make it belong to that user, then try again.`,
      );
    case "too-large":
      return refuse("too-large", `The file ${path} is over 1 MiB, more than the game agent edits.`);
    default:
      return refuse("server-error", `The file ${path} changed while OpsCrew read it. Try again.`);
  }
}

export interface ReadGameSettingsOptions {
  readonly path: string;
  readonly root?: GameConfigRoot;
  readonly format?: GameConfigFormat;
  readonly services?: GameSettingsServices;
}

/** The settings of one of the game's files, or why there is no list. It holds no value. */
export async function readGameSettings(
  deps: PhaseDeps,
  options: ReadGameSettingsOptions,
): Promise<GameSettingsList | GameSettingsRefusal> {
  const { path, root = "data", format, services = {} } = options;
  const plan = await readArtifact("plan", deps.paths.files.plan);
  // A path the plan refuses is never read, and its rules leave only plain relative paths.
  const issue = gameSettingsPathIssue(path, root, format);
  if (issue !== undefined && plan.gameServer !== undefined) return issue;
  const folder = await gameFolder(deps, plan, services);
  if (isRefusal(folder)) return folder;
  const from = rootFolders(folder, root);
  if ("code" in from) return from;
  const ids = await prepare(deps, folder);
  if (typeof ids !== "string") return ids;
  const parts = [...from, ...path.split("/")];
  const args = [String(parts.length - 1), ...parts, String(MAX_CONFIG_BYTES)];
  const result = await runInFolder(deps, folder, ids, READ, args, `read the settings in ${path}`);
  if (result.exitCode !== 0) return failure(deps, "read the file", result);
  const end = result.stdout.indexOf("\n");
  const answer = result.stdout.slice(0, end).trim();
  if (answer !== "ok") return answerRefusal(answer, path);
  const bytes = Buffer.from(result.stdout.slice(end), "base64");
  if (bytes.length > MAX_CONFIG_BYTES) return answerRefusal("too-large", path);
  return listGameSettings({ path, root, bytes, ...(format === undefined ? {} : { format }) });
}

/** find's test for a name with an extension a format knows. */
const NAMES = [
  "(",
  ...[...new Set(Object.values(GAME_CONFIG_FORMAT_EXTENSIONS).flat())]
    .sort()
    .flatMap((extension, index) => [...(index === 0 ? [] : ["-o"]), "-iname", `*${extension}`]),
  ")",
];

/** The files under one root, as the server sent them. */
function parseFiles(stdout: string, root: GameConfigRoot): GameSettingsFile[] {
  return stdout.split("\n").flatMap((line) => {
    const found = /^([0-9]+) \.\/(.+)$/.exec(line);
    return found === null ? [] : [{ root, size: Number(found[1]), path: found[2] ?? "" }];
  });
}

const depthOf = (file: GameSettingsFile): number => file.path.split("/").length;

/**
 * The files of the game that could hold settings a plan may grant: those with an extension the
 * formats know, in its data and, for a native game, its user's home folder (FR-8979). The ones
 * nearest the top come first.
 */
export async function listGameSettingsFiles(
  deps: PhaseDeps,
  options: { readonly services?: GameSettingsServices } = {},
): Promise<GameSettingsFiles | GameSettingsRefusal> {
  const plan = await readArtifact("plan", deps.paths.files.plan);
  const folder = await gameFolder(deps, plan, options.services ?? {});
  if (isRefusal(folder)) return folder;
  const ids = await prepare(deps, folder);
  if (typeof ids !== "string") return ids;
  const found: GameSettingsFile[] = [];
  let more = false;
  for (const root of folder.native ? (["data", "home"] as const) : (["data"] as const)) {
    const from = root === "data" ? folder.data : [];
    const args = [
      String(from.length),
      ...from,
      String(MAX_FOUND),
      root === "home" ? NATIVE_DATA_DIR : "",
      ...NAMES,
    ];
    const what = root === "home" ? "home folder" : "data folder";
    const result = await runInFolder(
      deps,
      folder,
      ids,
      LIST,
      args,
      `list the settings files in the game's ${what}`,
    );
    // Cut off by the time limit, the list so far still counts.
    const started = result.stdout.startsWith("ok\n");
    if (!started && result.exitCode !== 0) return failure(deps, "list the game's files", result);
    if (!started) {
      return refuse(
        "no-such-file",
        "The game's data folder isn't on its server yet, or isn't a plain folder of the game's user. Run `opscrew provision`, start the game once so it writes its files, then try again.",
      );
    }
    const files = parseFiles(result.stdout, root);
    if (!/\nend\n?$/.test(result.stdout) || files.length >= MAX_FOUND) more = true;
    found.push(...files);
  }
  const allowed = found.filter(
    (file) => gameSettingsPathIssue(file.path, file.root) === undefined || !printable(file.path),
  );
  const shown = allowed.filter(
    (file) => printable(file.path) && deps.redactor.redact(file.path) === file.path,
  );
  // The game's data before its user's home folder.
  const keyOf = ({ root, path }: GameSettingsFile) => `${root}:${path}`;
  shown.sort((a, b) => depthOf(a) - depthOf(b) || (keyOf(a) < keyOf(b) ? -1 : 1));
  return {
    files: shown.slice(0, GAME_SETTINGS_MAX_FILES),
    more: more || shown.length > GAME_SETTINGS_MAX_FILES,
    hidden: allowed.length - shown.length,
  };
}

/** False for a name with a control character, or one that isn't text. */
const printable = (path: string): boolean => !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\ufffd]/u.test(path);
