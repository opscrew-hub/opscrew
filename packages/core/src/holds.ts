// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell parameter expansion in rendered scripts.
/**
 * What stops OpsCrew's own scripts from starting, stopping or deploying an app's containers on a
 * server (ADR 0042, the "one hold" amendment): the one table of the markers in the app's folder,
 * and the POSIX sh checks rendered from it. Every script that changes a container runs its check
 * right after it takes the app's start lock (`.start.lock`).
 */

/** The file in the app's folder that says who holds the app while its data changes. */
export const HOLD_FILE = ".snapshots/.held";

/**
 * How long a snapshot or a restore by hand on the user's own Docker Swarm may be silent before the next
 * one, by hand or on the schedule, takes its hold over.
 */
export const SWARM_HOLD_STALE_SECONDS = 120;

/**
 * The file in the app's folder on the user's own Docker Swarm that each command of a snapshot or a
 * restore by hand keeps locked for its whole life, also once its run has lost the connection: until it
 * has ended, nobody takes the app over and no other such command runs.
 */
export const SWARM_COMMAND_LOCK = ".swarm-command.lock";

/** How long the next snapshot or restore waits for {@link SWARM_COMMAND_LOCK} before it refuses. */
export const SWARM_COMMAND_WAIT_SECONDS = 30;

/** The file in the app's folder while `opscrew maintenance on` keeps the app closed (feature 107). */
export const CLOSED_FILE = ".maintenance";

/**
 * What `opscrew canary promote` leaves in the app's folder when it takes the canary away: its
 * image, and the release the server had then. It holds nothing. It counts until another release
 * finishes there, so a promote that stopped before every server was done, or before its deploy, can
 * be repeated. A copy server keeps no record of its releases, so its file alone can't tell: it
 * counts only while the app server says the same. `opscrew canary abort` and every start of a
 * canary remove it.
 */
export const CANARY_PROMOTED_FILE = ".canary.promoted";

/** What OpsCrew's scripts do with an app's containers, as {@link APP_MARKERS} names it. */
export type MarkerStops =
  /** The controllers: they start, stop and roll back copies by themselves. */
  | "controllers"
  /** The copy command, which starts and stops a copy for `app`'s controller. */
  | "copy-command"
  /** The deploy's scripts, an ordinary rollback included. */
  | "deploys"
  /** `opscrew start`, `stop` and `restart`. */
  | "app-control";

/** One marker: how a script finds it in the app's folder, and what waits for it. */
export interface AppMarker {
  /** The file, relative to the app's folder; absent for a canary, which is read from its container. */
  readonly file?: string;
  /** While it is there: what is going on, in words. */
  readonly means: string;
  readonly stops: readonly MarkerStops[];
}

/** What a hold stops, but for the holders {@link HOLD_STOPS} says otherwise of. */
const HELD_STOPS = [
  "controllers",
  "copy-command",
  "deploys",
  "app-control",
] as const satisfies readonly MarkerStops[];

/** Every marker that stops something, and what it stops. */
export const APP_MARKERS = {
  hold: {
    file: HOLD_FILE,
    means:
      "a restore, a rotation, a move or a promotion changes the app's data, or it was encrypted and the branch doesn't say so yet",
    // What each holder lets pass: {@link HOLD_STOPS}.
    stops: HELD_STOPS,
  },
  move: {
    file: ".move.waiting",
    means: "a move has not copied the app's data to this server yet",
    stops: ["controllers", "deploys"],
  },
  beside: {
    file: ".move.beside",
    means: "a move from a cloud keeps the app's workers and cron stopped until its switch",
    // A deploy goes on: it makes their containers and starts none.
    stops: ["controllers"],
  },
  stopped: {
    file: ".stopped",
    means: "`opscrew stop` stopped the app on purpose",
    // A deploy starts the app again and removes it.
    stops: ["controllers"],
  },
  closed: {
    file: CLOSED_FILE,
    means: "`opscrew maintenance on` closed the app",
    // A deploy goes on: it changes the release and leaves the app closed. No hold is taken for it, so a
    // restore or a rotation takes its own beside it.
    stops: ["controllers", "copy-command", "app-control"],
  },
  locked: {
    file: ".crypt",
    means: "the app's encrypted data is not open",
    stops: ["controllers", "deploys", "app-control"],
  },
  paused: {
    file: ".controllers/paused",
    means: "deploys are paused after an automatic rollback",
    stops: ["controllers", "deploys"],
  },
  canary: {
    means: "a canary takes part of the traffic",
    stops: ["controllers", "deploys"],
  },
} as const satisfies Record<string, AppMarker>;
export type AppMarkerName = keyof typeof APP_MARKERS;

/** What {@link APP_MARKERS}' `move` marker says once the move copied the app's data. */
const MOVE_COPIED = "copied";

/** Where an open encrypted volume has its marker, by the app's name (a test may name another). */
const UNLOCKED_DIR_SH = "${OPSCREW_UNLOCKED_DIR:-/run/opscrew/unlocked}";

/** A marker's file in a script: relative to the app's folder, or below `dir`, a sh word's text. */
function markerPath(file: string, dir: string | undefined): string {
  return dir === undefined ? file : `"${dir}/${file}"`;
}

/**
 * The sh test that the app is held ({@link HOLD_FILE}): the same words in every script, relative
 * to the app's folder, or below `dir` (`$APP_DIR`).
 */
export function holdTest(dir?: string): string {
  return `[ -f ${markerPath(HOLD_FILE, dir)} ]`;
}

/**
 * The sh test that the app is held by anything but its own encryption ({@link HOLD_STOPS}), for the
 * scripts that use the encrypted folder whatever the branch says.
 */
export function otherHoldTest(dir?: string): string {
  return `${holdTest(dir)} && ! grep -q '^encryption ' ${markerPath(HOLD_FILE, dir)}`;
}

/** What a script says when it changes nothing because {@link holdTest} is true. */
export const HELD_MESSAGE =
  "A restore, a credential rotation, a move, a database promotion or a pull request that turns encryption on and isn't merged yet holds the app, so nothing was changed. Finish, undo or merge it first, then try again.";

/** The sh test that the app is closed ({@link CLOSED_FILE}), relative to its folder or below `dir`. */
export function closedTest(dir?: string): string {
  return `[ -f ${markerPath(CLOSED_FILE, dir)} ]`;
}

/** What a script says when it changes nothing because {@link closedTest} is true. */
export const CLOSED_MESSAGE =
  "The app is closed for maintenance, so nothing was changed. Open it with opscrew maintenance off first, then try again.";

/** The sh test that a move's marker still holds the app, relative to its folder or below `dir`. */
export function moveWaitingTest(dir?: string): string {
  const file = markerPath(APP_MARKERS.move.file, dir);
  return `[ -f ${file} ] && [ "$(cat ${file})" != ${MOVE_COPIED} ]`;
}

/** The sh test that a move keeps the app's workers and cron stopped, relative or below `dir`. */
export function besideHeldTest(dir?: string): string {
  return `[ -f ${markerPath(APP_MARKERS.beside.file, dir)} ]`;
}

/** The sh test of each marker the controllers wait for; the canary has its own function. */
const controllerTests = (): Record<Exclude<AppMarkerName, "canary">, string> => ({
  hold: holdTest("$1"),
  move: moveWaitingTest("$1"),
  beside: besideHeldTest("$1"),
  stopped: `[ -f ${markerPath(APP_MARKERS.stopped.file, "$1")} ]`,
  closed: closedTest("$1"),
  locked: `[ -d ${markerPath(APP_MARKERS.locked.file, "$1")} ] && [ ! -f "${UNLOCKED_DIR_SH}/$2" ]`,
  paused: `[ -f ${markerPath(APP_MARKERS.paused.file, "$1")} ]`,
});

/**
 * Shell functions for the controllers, on `$1` (the app's folder) and `$2` (its name):
 * - `app_held`: a hold or a move's marker is there, so the app's data is changing, or its workers wait;
 * - `data_locked`: its encrypted data is not open;
 * - `app_closed`: `opscrew maintenance on` closed it;
 * - `app_stopped`: `opscrew stop` stopped it, or it is closed: nothing may start its copies;
 * - `deploys_paused`: deploys wait after an automatic rollback;
 * - `canary_runs` (`$1` is the app's name): a canary's container runs or restarts, or kamal-proxy still sends
 *   requests to one. When Docker can't say, or kamal-proxy can't while a canary's container is there
 *   in any state, it counts as one: nobody changes the app then;
 * - `app_waits`: any of them, so a controller changes nothing.
 */
export const APP_WAITS_FNS = /* @__PURE__ */ appWaitsFns();

/** Made by a function, so a bundle that uses none of it leaves it out. */
function appWaitsFns(): string {
  const tests = controllerTests();
  return `# Who may not touch the app's containers now (OpsCrew's one table of markers, ADR 0042).
app_held() {
  ${tests.hold} || ${tests.beside} || { ${tests.move}; }
}
data_locked() {
  ${tests.locked}
}
app_closed() {
  ${tests.closed}
}
app_stopped() {
  ${tests.stopped} || app_closed "$1"
}
deploys_paused() {
  ${tests.paused}
}
canary_runs() {
  _cr_ids=$(docker ps --filter "label=com.docker.compose.project=$1" --filter "label=com.docker.compose.service=canary" --filter "label=com.docker.compose.oneoff=False" --filter "status=running" --filter "status=restarting" -q 2>/dev/null) || return 0
  if [ -n "$_cr_ids" ]; then return 0; fi
  _cr_proxy=$(docker ps --filter "label=com.docker.compose.project=$1" --filter "label=com.docker.compose.service=app-proxy" --filter "label=com.docker.compose.oneoff=False" --filter "status=running" -q 2>/dev/null) || return 0
  _cr_proxy=$(printf '%s\\n' "$_cr_proxy" | head -n 1)
  if [ -z "$_cr_proxy" ]; then return 1; fi
  if ! _cr_list=$(docker exec "$_cr_proxy" kamal-proxy list --json 2>/dev/null); then
    _cr_ids=$(docker ps -a --filter "label=com.docker.compose.project=$1" --filter "label=com.docker.compose.service=canary" --filter "label=com.docker.compose.oneoff=False" -q 2>/dev/null) || return 0
    if [ -n "$_cr_ids" ]; then return 0; fi
    return 1
  fi
  _cr_list=$(printf '%s' "$_cr_list" | tr -d ' \\t\\r\\n')
  # Only the app's own service: its proxy may serve others beside it (an admin page, the path a load
  # balancer asks), whose targets are no canary's. A service starts the list or follows another's end,
  # so the rollout within one is never taken for an app of that name. A rollout has no braces within.
  _cr_list="},\${_cr_list#?}"
  _cr_key="},\\"$1\\":{"
  _cr_end='}'
  case "$_cr_list" in *"$_cr_key"*) ;; *) return 1 ;; esac
  _cr_list="\${_cr_list#*"$_cr_key"}"
  _cr_list="\${_cr_list%%"$_cr_end"*}"
  case "$_cr_list" in *'"rollout":'*) ;; *) return 1 ;; esac
  case "\${_cr_list#*'"rollout":'}" in *'"enabled":true'* | *'"targets":["'*) return 0 ;; esac
  return 1
}
app_waits() {
  app_held "$1" || data_locked "$1" "$2" || app_stopped "$1" || deploys_paused "$1" || canary_runs "$2"
}
`;
}

/**
 * A service whose data an unfinished `opscrew restore` may have left partly changed. `at` is, by
 * `mark`:
 * - `copy`: the id of the snapshot that restore took just before it changed the data;
 * - `began`: when that restore began, its copy not known (it was cut off, or the server was silent);
 * - `found`: when a hold that names no service was taken, as versions before this one wrote it.
 */
export interface UnfinishedService {
  server: string;
  service: string;
  mark: "copy" | "began" | "found";
  /** `20261107T120000Z`, for `copy` the snapshot's id. */
  at: string;
}

/** Who holds an app: what {@link HOLD_FILE} says. */
export type AppHold =
  | {
      by: "restore";
      /** The services whose data must still go back; absent when the hold names none. */
      unfinished?: UnfinishedService[];
      /** The restore stopped a running native game, which starts once all of them are back. */
      game?: true;
    }
  | { by: "rotation" | "move" | "promotion" | "encryption"; id: string }
  /** Something this version of OpsCrew doesn't know. */
  | { by: "unknown" };

/**
 * What each holder stops. `encryption`: the app's data was moved into its encrypted volume, and the
 * branch may still have the workflow that knows nothing of it, whose deploy would start the app
 * empty. Whatever starts the containers that are there uses the volume, so it passes, and so do the
 * deploys of a plan with encryption: the first one that finishes ends the hold.
 * It reads no other table's property, so a bundle that doesn't use it leaves both out.
 */
export const HOLD_STOPS = {
  restore: HELD_STOPS,
  rotation: HELD_STOPS,
  move: HELD_STOPS,
  promotion: HELD_STOPS,
  encryption: ["controllers", "copy-command", "deploys"],
  unknown: HELD_STOPS,
} as const satisfies Record<AppHold["by"], readonly MarkerStops[]>;

/**
 * The id of the `encryption` hold below the encrypted volume's mount point: `.snapshots` leads there
 * while the volume is locked, so a deploy that doesn't open it finds a hold then too. It stays as
 * long as the app has the volume.
 */
export const LOCKED_HOLD_ID = "locked";

/** What each holder's id may hold: a plan's hash, a run's id or a time. */
const HOLD_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** The character between a service and {@link UnfinishedService.at} in {@link HOLD_FILE}, by mark. */
const MARKS = { copy: "=", began: "@", found: "+" } as const;

/** One unfinished service in {@link HOLD_FILE}: `<server>:<service>=<copy>`, no shell word special. */
const UNFINISHED = /^([a-z][a-z0-9-]*):([A-Za-z0-9][A-Za-z0-9._-]*)([=@+])([0-9A-Za-z]{1,64})$/;

/**
 * What {@link HOLD_FILE} says while a restore holds the app: `restore` on the first line, which is
 * all that other scripts read, then `game` and each unfinished service, one a line.
 */
export function restoreHoldText(
  unfinished: readonly UnfinishedService[],
  o: { game?: boolean } = {},
): string {
  const lines = unfinished.map(
    ({ server, service, mark, at }) => `${server}:${service}${MARKS[mark]}${at}`,
  );
  if (!lines.every((line) => UNFINISHED.test(line))) {
    throw new Error("A restore's hold names a service in a form no script could read back");
  }
  return ["restore", ...(o.game === true ? ["game"] : []), ...lines, ""].join("\n");
}

/** The words after `restore` in {@link HOLD_FILE}; a word cut short or unknown is left out. */
function restoreHold(words: readonly string[]): AppHold {
  const unfinished = words.flatMap((word): UnfinishedService[] => {
    const [, server = "", service = "", sign, at = ""] = UNFINISHED.exec(word) ?? [];
    if (sign === undefined) return [];
    const mark = sign === MARKS.copy ? "copy" : sign === MARKS.began ? "began" : "found";
    return [{ server, service, mark, at }];
  });
  return {
    by: "restore",
    ...(unfinished.length === 0 ? {} : { unfinished }),
    ...(words.includes("game") ? { game: true as const } : {}),
  };
}

/** `20261107T120000Z` as `2026-11-07 12:00 UTC`. */
function timeWords(at: string): string {
  return at.replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)\d\dZ$/, "$1-$2-$3 $4:$5 UTC");
}

/**
 * How each of `unfinished` goes back, one text for the services of a server with the same copy:
 * `on server data, \`opscrew restore 20261107T120000Z\` (db)`. `flags` and `extra` follow the id
 * in the command, `where` names a server.
 */
export function unfinishedCommands(
  unfinished: readonly UnfinishedService[],
  o: { flags?: string; extra?: string; where?: (server: string) => string } = {},
): string[] {
  const { flags = "", extra = "" } = o;
  const where =
    o.where ?? ((server) => `on ${server === "app" ? "the app's server" : `server ${server}`}`);
  const groups = new Map<string, UnfinishedService[]>();
  for (const each of unfinished) {
    const key = `${each.server} ${each.mark === "copy" ? "=" : "<"} ${each.at}`;
    groups.set(key, [...(groups.get(key) ?? []), each]);
  }
  return [...groups.values()].map((group) => {
    const { server, mark, at } = group[0] as UnfinishedService;
    const names = group.map((each) => each.service).join(", ");
    return mark === "copy"
      ? `${where(server)}, \`opscrew restore ${at}${flags}${extra}\` (${names})`
      : `${where(server)}, a snapshot of ${names} from before ${timeWords(at)} (\`opscrew snapshot list${flags}\` shows them, then \`opscrew restore <id>${flags}${extra}\`)`;
  });
}

/** What `opscrew restore` needs for a native game, of which no version is known. */
export const RESTORE_ANY_VERSION = " --allow-other-version";

/** The other way back for each of `unfinished` whose copy is named; empty when none is. */
export function olderCopies(unfinished: readonly UnfinishedService[]): string {
  return unfinished.some((each) => each.mark === "copy")
    ? " If a copy named here is gone, a snapshot of the same service from before that one works too."
    : "";
}

/**
 * The hold that `text`, the contents of {@link HOLD_FILE}, says. An empty file is a restore's that
 * names no service, and so is a bare `restore`.
 */
export function parseHold(text: string): AppHold {
  const line = text.trim();
  if (line === "") return { by: "restore" };
  const words = line.split(/\s+/);
  if (words[0] === "restore") return restoreHold(words.slice(1));
  const [by = "", id = "", ...rest] = line.split(" ");
  if (
    (by === "rotation" || by === "move" || by === "promotion" || by === "encryption") &&
    rest.length === 0 &&
    HOLD_ID.test(id)
  ) {
    return { by, id };
  }
  return { by: "unknown" };
}

/** Why a deploy run put nothing live: the word its `opscrew-deployed:` line says (#509). */
export type NotDeployedReason = "waiting" | "paused" | "held";

/** The markers that stop a deploy. */
type DeployMarker = {
  [K in AppMarkerName]: "deploys" extends (typeof APP_MARKERS)[K]["stops"][number] ? K : never;
}[AppMarkerName];

/**
 * The word for each marker of {@link APP_MARKERS} that stops a deploy, for the hold by who holds
 * the app; `null` where the deploy fails, which has no word.
 */
export const NOT_DEPLOYED_REASONS = {
  hold: {
    restore: "held",
    rotation: "held",
    move: "waiting",
    promotion: "held",
    encryption: "held",
    unknown: "held",
  },
  move: "waiting",
  paused: "paused",
  locked: null,
  canary: null,
} as const satisfies Record<
  DeployMarker,
  NotDeployedReason | Record<AppHold["by"], NotDeployedReason> | null
>;

/**
 * The sh `case` that runs `say(reason)` with the word of the hold in the variable `held`: `held `
 * and the text of {@link HOLD_FILE}, as the deploy's scripts read it.
 */
export function holdReasonCase(held: string, say: (reason: NotDeployedReason) => string): string {
  const { unknown, ...known } = NOT_DEPLOYED_REASONS.hold;
  const own = Object.entries(known)
    .filter(([, reason]) => reason !== unknown)
    .map(([by, reason]) => `"held ${by} "*) ${say(reason)} ;; `);
  return `case "$${held}" in ${own.join("")}*) ${say(unknown)} ;; esac`;
}

/**
 * The rotations that hold the app under their credential's name, not their plan's hash: what they
 * replace isn't on the server, and they only go forward, with no `--undo` (#775).
 */
export const NAMED_ROTATIONS = ["access-token", "edge-origin-token"] as const;
export type NamedRotation = (typeof NAMED_ROTATIONS)[number];

/**
 * The id of a named rotation's hold: its name, and with `run` the run that took it, so that only the
 * computer that knows that run goes on under it.
 */
export function namedHoldId(name: NamedRotation, run?: string): string {
  return run === undefined ? name : `${name}:${run}`;
}

/** The named rotation whose hold has this `id` ({@link namedHoldId}), and its run where it says one. */
export function namedHoldOf(id: string): { name: NamedRotation; run?: string } | undefined {
  const name = NAMED_ROTATIONS.find((one) => id === one || id.startsWith(`${one}:`));
  if (name === undefined) return undefined;
  return id === name ? { name } : { name, run: id.slice(name.length + 1) };
}

/**
 * Where each is finished, after a verb: nothing where any computer can go on, and the one that
 * began where only it may know the value in use.
 */
export const FINISH_NAMED_ROTATION: Readonly<Record<NamedRotation, string>> = {
  "access-token": "",
  "edge-origin-token": " on the computer that began it",
};

/** What {@link HOLD_FILE} says while `by` with this id holds the app (a rotation: its plan's hash, or {@link namedHoldId}). */
export function holdLine(by: "rotation" | "move" | "promotion" | "encryption", id: string): string {
  if (!HOLD_ID.test(id)) throw new Error("A hold's id has only letters, digits and . _ : -");
  return `${by} ${id}`;
}

/**
 * What `hold` means for the user: who holds the app (the start of a sentence) and the way to end
 * it, with `flags` (` --env staging`) on every command it names. Every hold has one. `o.unit` is a
 * native game's systemd unit, `o.rotation` the command of the rotation that holds it, where known.
 */
export function describeHold(
  hold: AppHold,
  flags = "",
  o: { unit?: string; rotation?: string } = {},
): { who: string; end: string } {
  switch (hold.by) {
    case "restore": {
      // No version of a native game is known, so its copies go back only with this flag (093).
      const extra = o.unit !== undefined || hold.game === true ? RESTORE_ANY_VERSION : "";
      const start =
        hold.game !== true
          ? ""
          : `, then start the game${o.unit === undefined ? "" : ` with \`systemctl restart ${o.unit}\` as root there`}`;
      const first =
        hold.unfinished === undefined
          ? `Finish it with \`opscrew restore <id>${flags}${extra}\`, or run`
          : `Its data still has to go back: ${unfinishedCommands(hold.unfinished, { flags, extra }).join("; ")}.${olderCopies(hold.unfinished)} Or, once you know that the data is whole, run`;
      return {
        who: "A restore",
        end: `${first} \`sh snapshot.sh resume\` in the app's folder on its server as the deploy user (where that folder has no snapshot.sh, remove \`${HOLD_FILE}\` in it instead)${start}, then try again.`,
      };
    }
    case "rotation": {
      const named = namedHoldOf(hold.id)?.name;
      if (named !== undefined) {
        return {
          who: "A credential rotation",
          end: `Finish it${FINISH_NAMED_ROTATION[named]} with \`opscrew rotate ${named}${flags}\`. Then try again.`,
        };
      }
      return {
        who: "A credential rotation",
        end:
          o.rotation === undefined
            ? `On the computer that began it, finish it with \`opscrew rotate <name>${flags}\`, its command, or put the old values back with \`opscrew rotate <name>${flags} --undo\`. Then try again.`
            : `Finish it with \`${o.rotation}\`, or put the old values back with \`${o.rotation} --undo\`. Then try again.`,
      };
    }
    case "move":
      return {
        who: "A move of the app",
        end: `Finish or undo the move first (\`opscrew status${flags}\` names its next command), then try again.`,
      };
    case "promotion":
      return {
        who: "A database promotion",
        end: `Run the same \`opscrew db promote${flags}\` again: it finishes the promotion, or ends it without promoting while the old primary still runs. On a server that was off when the promotion ended, \`opscrew db replica rebuild${flags}\` ends it. Then try again.`,
      };
    case "encryption":
      if (hold.id === LOCKED_HOLD_ID) {
        return {
          who: "The app's encrypted data, which is locked,",
          end: `Unlock it with \`opscrew unlock${flags}\`, then try again.`,
        };
      }
      return {
        who: "The move of the app's data into its encrypted volume",
        end: `Merge the pull request that turns encryption on first (\`opscrew provision${flags}\` opens it), or run the deploy workflow again if it is merged already: that deploy ends the hold. Then try again.`,
      };
    default:
      return {
        who: "Something this version of OpsCrew doesn't know",
        end: "Update OpsCrew, then try again: a newer version says what holds the app and how to end it.",
      };
  }
}
