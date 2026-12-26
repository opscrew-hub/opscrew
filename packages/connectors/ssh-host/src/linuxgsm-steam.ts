// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell scripts for remote host execution.
/**
 * The Steam login of a bare-metal LinuxGSM game whose server files Steam gives only to an account
 * that owns the game (#636): how the `linuxgsm` step writes it, how its installer's and the agent
 * update's answers from Steam become messages, and the `steam-login` step, which logs the game's
 * user in once with a Steam Guard code.
 *
 * The values and the code travel on standard input. They are in no plan, no hash and no command
 * line of OpsCrew's: only shell builtins handle them, and the game's user writes them itself.
 * LinuxGSM passes them to SteamCMD as arguments, which OpsCrew can't change.
 */
import { z } from "zod";
import { MAX_SCRIPT_BYTES } from "./constants";
import { LINUXGSM_SERVER_SCRIPT_RE } from "./game-constants";
import { buildScript, FAIL_FUNCTION, type ScriptParams, shellQuote } from "./shell";

/** The lines around OpsCrew's block at the end of `secrets-<script>.cfg`. */
export const STEAM_LOGIN_BEGIN =
  "# BEGIN OpsCrew Steam login. Change it with opscrew values set, not here.";
export const STEAM_LOGIN_END = "# END OpsCrew Steam login.";

/** The largest secrets file OpsCrew reads. */
const MAX_FILE_BYTES = 1024 * 1024;

/** What a login's value may be: the user name, the password or the Steam Guard code. */
export type SteamValue = "user" | "password" | "code";

/**
 * Why a value can't be the game's Steam login, or nothing when it can. The words never hold the
 * value. A line break or a control character could end a line of the file a shell reads; SteamCMD
 * itself has no way to take a double quote, and takes a leading `+` or `-` for a command of its own.
 */
export function steamValueIssue(kind: SteamValue, value: string): string | undefined {
  if (kind === "code") {
    return /^[A-Za-z0-9]{4,10}$/.test(value)
      ? undefined
      : "A Steam Guard code is 4 to 10 letters and digits, such as the 5 characters Steam sends.";
  }
  if (kind === "user") {
    if (value === "username" || value === "anonymous") {
      return "The Steam user name is still LinuxGSM's placeholder. Give the name the account signs in with.";
    }
    return /^[A-Za-z0-9_][A-Za-z0-9_.@-]{1,63}$/.test(value)
      ? undefined
      : "The Steam user name must be 2 to 64 letters, digits, dots, dashes, underscores or @. Give the name the account signs in with, not its profile name.";
  }
  if (value === "" || value.length > 128) {
    return "The Steam password must have 1 to 128 characters.";
  }
  if (/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value)) {
    return "The Steam password has a line break or another control character, which its file on the server can't hold. Change the account's password, then set it again.";
  }
  if (value.includes('"') || /^[+-]/.test(value) || value !== value.trim()) {
    return "SteamCMD can't take a password with a double quote, one that starts with + or -, or one with a space at either end. Change the account's password, then set it again.";
  }
  return undefined;
}

/** The `linuxgsm` step's login: `written` when it writes the values, `kept` when they are there. */
export const SteamLoginParamSchema = z.enum(["written", "kept"]);
export type SteamLoginParam = z.infer<typeof SteamLoginParamSchema>;

/** The values, sent to the inspection to be compared on the server and to the step to be written. */
export interface SteamLogin {
  readonly user: string;
  readonly password: string;
}

/** What the inspection finds of the login in `secrets-<script>.cfg`. */
export const LINUXGSM_STEAM_FACTS = {
  /**
   * `same`: OpsCrew's block with the values sent and the file as OpsCrew leaves it; `different`:
   * anything else, with values sent; `present`: a block of OpsCrew's, with none sent; `absent`:
   * no block; `unreadable`: a link, a folder or a file over 1 MiB in its place.
   */
  steamLogin: z.enum(["same", "different", "present", "absent", "unreadable"]).optional(),
};

/** Reads the `steam_login=` line of the inspection. */
export function parseSteamFacts(map: ReadonlyMap<string, string>) {
  const parsed = LINUXGSM_STEAM_FACTS.steamLogin.safeParse(map.get("steam_login"));
  return parsed.success && parsed.data !== undefined ? { steamLogin: parsed.data } : {};
}

/** The scripts' parameters for the login; `configDir` is the game's LinuxGSM config folder. */
export function steamLoginScriptParams(configDir: string, serverScript: string): ScriptParams {
  if (!LINUXGSM_SERVER_SCRIPT_RE.test(serverScript)) throw new Error("Invalid server script");
  return {
    STEAM_CONFIG_DIR: configDir,
    STEAM_SECRETS: `${configDir}/secrets-${serverScript}.cfg`,
    STEAM_BEGIN: STEAM_LOGIN_BEGIN,
    STEAM_END: STEAM_LOGIN_END,
  };
}

/** Run by the game's user: fails when `$1` (its home) to `$3` (the file) has a link on the way. */
const NO_LINKS =
  'for p in "$1" "$1/lgsm" "$1/lgsm/config-lgsm" "$2" "$3"; do [ ! -L "$p" ] || exit 1; done';

/**
 * Root's functions for the file. The game's user owns its folder, so it reads and writes there
 * itself and a link could only lead where that user may go anyway; a link is refused all the same.
 *
 * - `steam_read` prints the file, nothing for a missing one, and fails for an unsafe one.
 * - `steam_quote` prints a value in single quotes, for a shell to read back as it is.
 * - `steam_config` prints the file without OpsCrew's block and, given `write`, with the block of
 *   `$steam_user` and `$steam_password` at its end, where it wins: LinuxGSM reads this file last.
 * - `steam_block_last` and `steam_mode_ok` say whether the file ends with a block and belongs to the
 *   game's user alone.
 */
export const STEAM_FUNCTIONS = `steam_read() {
  runuser -u "$GAME_USER" -- timeout -k 2s 10s /bin/sh -c '${NO_LINKS}
[ -e "$3" ] || exit 0
[ -f "$3" ] && [ "$(stat -c %s "$3")" -le ${MAX_FILE_BYTES} ] || exit 1
exec head -c ${MAX_FILE_BYTES} "$3"' opscrew "$HOME_DIR" "$STEAM_CONFIG_DIR" "$STEAM_SECRETS" </dev/null 2>/dev/null
}
steam_quote() {
  sq_rest=$1
  sq_out=''
  while :; do
    case "$sq_rest" in
      *"'"*)
        sq_out="$sq_out\${sq_rest%%"'"*}'\\\\''"
        sq_rest=\${sq_rest#*"'"}
        ;;
      *) break ;;
    esac
  done
  printf "'%s'" "$sq_out$sq_rest"
}
steam_config() {
  sc_text=$(steam_read && echo x) || return 1
  printf '%s' "\${sc_text%x}" | awk -v b="$STEAM_BEGIN" -v e="$STEAM_END" '
    $0 == b { skip = 1; next }
    skip { if ($0 == e) skip = 0; next }
    { print }
    END { exit skip ? 3 : 0 }' || return 1
  [ "\${1:-}" = write ] || return 0
  printf '%s\\n' "$STEAM_BEGIN"
  printf 'steamuser=%s\\n' "$(steam_quote "$steam_user")"
  printf 'steampass=%s\\n' "$(steam_quote "$steam_password")"
  printf '%s\\n' "$STEAM_END"
}
steam_block_last() {
  sb_text=$(steam_read && echo x) || return 1
  printf '%s' "\${sb_text%x}" | tail -n 4 | awk -v b="$STEAM_BEGIN" -v e="$STEAM_END" '
    NR == 1 && $0 == b { ok = 1 }
    NR == 2 && index($0, "steamuser=") != 1 { ok = 0 }
    NR == 3 && index($0, "steampass=") != 1 { ok = 0 }
    NR == 4 { last = ($0 == e) }
    END { exit ok && last ? 0 : 1 }'
}
steam_mode_ok() {
  [ "$(stat -c '%u:%g:%a' "$STEAM_SECRETS" 2>/dev/null)" = "$(id -u "$GAME_USER"):$(id -g "$GAME_USER"):600" ]
}
steam_write() {
  runuser -u "$GAME_USER" -- /bin/sh -c '${NO_LINKS}
[ ! -d "$3" ] || exit 1
umask 027
mkdir -p "$2" || exit 1
rm -f "$2"/.opscrew-steam.*
umask 077
tmp=$(mktemp "$2/.opscrew-steam.XXXXXX") || exit 1
cat > "$tmp" && chmod 600 "$tmp" && mv -fT "$tmp" "$3" || { rm -f "$tmp"; exit 1; }' opscrew "$HOME_DIR" "$STEAM_CONFIG_DIR" "$STEAM_SECRETS" 2>/dev/null
}`;

/** The inspection's lines, after `GAME_USER` is known: `sent` when the two values follow on stdin. */
export function steamInspection(sent: boolean): string {
  return `${STEAM_FUNCTIONS}
${
  sent
    ? `steam_user=''
steam_password=''
IFS= read -r steam_user || true
IFS= read -r steam_password || true
`
    : ""
}if ! id -u "$GAME_USER" >/dev/null 2>&1; then
  echo steam_login=absent
elif ! steam_text=$(steam_read && echo x); then
  echo steam_login=unreadable
elif ! printf '%s' "\${steam_text%x}" | grep -Fxq -- "$STEAM_BEGIN"; then
  echo steam_login=absent
${
  sent
    ? `elif steam_mode_ok && steam_want=$(steam_config write && echo x) && [ "$steam_want" = "$steam_text" ]; then
  echo steam_login=same
else
  echo steam_login=different
fi`
    : `else
  echo steam_login=present
fi`
}`;
}

/** The apply line that takes the values from standard input, before anything else reads it. */
export const STEAM_READ_VALUES = `steam_user=''
steam_password=''
IFS= read -r steam_user && IFS= read -r steam_password ||
  fail "The game's Steam login did not reach the server. Run the command again."`;

/** The apply lines that write the login; `fd` closes the descriptors its lock holds. */
export function steamWriteLines(fd = ""): string {
  return `# The Steam login (#636), at the end of the file LinuxGSM reads last. Only the game's user has it.
steam_want=$(steam_config write && echo x) ||
  fail "OpsCrew could not read $STEAM_SECRETS as $GAME_USER: it is a link, it is larger than 1 MiB, or OpsCrew's block in it has no end line. Fix or remove that file, then run the command again."
printf '%s' "\${steam_want%x}" | steam_write${fd} ||
  fail "OpsCrew could not write $STEAM_SECRETS as $GAME_USER. Check its folder for links and free space, then run the command again."
steam_want=''`;
}

/**
 * `steam_each <command>` runs a function for the secrets file of each LinuxGSM game in the home: a
 * removal no longer knows which game it was. `steam_there` is true when one holds OpsCrew's block;
 * a file the game's user can't read plainly is one OpsCrew never wrote.
 */
const STEAM_EACH = `${STEAM_FUNCTIONS}
steam_each() {
  for se_dir in "$HOME_DIR"/lgsm/config-lgsm/*/; do
    se_dir=\${se_dir%/}
    se_name=\${se_dir##*/}
    case "$se_name" in *[!a-z0-9]*) continue ;; esac
    STEAM_CONFIG_DIR=$se_dir
    STEAM_SECRETS=$se_dir/secrets-$se_name.cfg
    [ -f "$STEAM_SECRETS" ] || continue
    se_text=$(steam_read && echo x) || continue
    printf '%s' "\${se_text%x}" | grep -Fxq -- "$STEAM_BEGIN" || continue
    "$1"
  done
}
steam_found() { steam_any=1; }
steam_there() {
  id -u "$GAME_USER" >/dev/null 2>&1 || return 1
  steam_any=0
  steam_each steam_found
  [ "$steam_any" = 1 ]
}`;

/** The parameters of the scripts that look for a login without knowing the game. */
export const STEAM_MARKS: ScriptParams = {
  STEAM_BEGIN: STEAM_LOGIN_BEGIN,
  STEAM_END: STEAM_LOGIN_END,
};

/** The inspection's lines when the server script isn't known. */
export const STEAM_ANY_INSPECTION = `${STEAM_EACH}
if steam_there; then echo steam_login=present; else echo steam_login=absent; fi`;

/**
 * `steam_remembered drop|look`: deletes the file with the login token SteamCMD keeps, or fails while
 * it is there. Valve names it `<Steam>/config/config.vdf`
 * (https://partner.steamgames.com/doc/sdk/uploading); the folders are the one LinuxGSM makes for
 * Steam, SteamCMD's own and Steam's older one. The game's user deletes it, and never through a link.
 */
const STEAM_REMEMBERED = `steam_remembered() {
  runuser -u "$GAME_USER" -- timeout -k 2s 10s /bin/sh -c 'IFS=/
for dir in .local/share/Steam .steam/steamcmd Steam; do
  p=$1
  linked=0
  [ ! -L "$p" ] || linked=1
  for part in $dir config config.vdf; do
    p=$p/$part
    [ ! -L "$p" ] || linked=1
  done
  [ -e "$p" ] || continue
  [ "$2" = drop ] && [ "$linked" = 0 ] && rm -f "$p" || exit 1
done' opscrew "$HOME_DIR" "$1" </dev/null 2>/dev/null
}`;

/**
 * A removal's lines for a login that goes while the game's files stay: SteamCMD's remembered one
 * first, because OpsCrew's block is what a run after a stop finds the login by. An update that the
 * dashboard started runs in a unit of its own (`UPDATE_UNIT`) and could write that file again, so
 * it stops before; the agent that starts one is gone by then.
 */
export const STEAM_REMOVAL = {
  functions: `${STEAM_EACH}
${STEAM_REMEMBERED}`,
  apply: `steam_drop() {
  steam_want=$(steam_config && echo x) ||
    fail "OpsCrew's block in $STEAM_SECRETS has no end line. Remove the Steam login from that file, then run the command again."
  printf '%s' "\${steam_want%x}" | steam_write ||
    fail "OpsCrew could not take the Steam login out of $STEAM_SECRETS. Check its folder, then run the command again."
}
if command -v systemctl >/dev/null 2>&1; then
  systemctl stop "$UPDATE_UNIT" >/dev/null 2>&1 || true
  case "$(systemctl show -p ActiveState --value "$UPDATE_UNIT" 2>/dev/null)" in
    active | activating | deactivating | reloading)
      fail "An update of the game still runs ($UPDATE_UNIT). Wait until it ends, then run the command again."
      ;;
  esac
fi
if id -u "$GAME_USER" >/dev/null 2>&1; then
  steam_remembered drop ||
    fail "OpsCrew could not delete the login SteamCMD remembers in $HOME_DIR: its file config/config.vdf is behind a link, or can't be deleted. Delete it, then run the command again."
  steam_each steam_drop
fi`,
  verify: `! id -u "$GAME_USER" >/dev/null 2>&1 || steam_remembered look ||
  fail "The login SteamCMD remembers is still in the files of $GAME_USER." 5
! steam_there || fail "The Steam login is still in the files of $GAME_USER." 5`,
};

/** What Steam said, as the exit code of {@link STEAM_RUN}: codes LinuxGSM and `timeout` don't use. */
const STEAM_EXIT = { missing: 60, wrong: 61, guard: 62, license: 63, limited: 64 } as const;

/**
 * `steam_run stop|wait <command…>`, for the game's user: runs a command that uses SteamCMD and exits
 * with what Steam said, else with the command's own code. The output may hold the account's
 * details, so it goes nowhere: each line is only compared with fixed words. `stop` ends the
 * command at the first refusal, because LinuxGSM would try a refused login ten more times, which
 * makes Steam block the address; the command has to be `timeout`, which passes the signal on.
 */
export const STEAM_RUN = `steam_run() {
  sr_mode=$1
  shift
  sr_end=$(
    {
      rc=0
      /bin/sh -c 'echo "opscrew-pid $$"; exec "$@"' opscrew "$@" </dev/null 2>&1 || rc=$?
      printf '\\nopscrew-rc %s\\n' "$rc"
    } | {
      pid=''
      why=''
      rc=1
      while IFS= read -r line || [ -n "$line" ]; do
        case "$line" in
          "opscrew-pid "*)
            [ -n "$pid" ] || pid=\${line#* }
            case "$pid" in *[!0-9]*) pid='' ;; esac
            continue ;;
          "opscrew-rc "*) rc=\${line#* }; continue ;;
        esac
        [ -z "$why" ] || [ "$sr_mode" = wait ] || continue
        now=''
        case "$line" in
          *"Steam login not set"*) now=${STEAM_EXIT.missing} ;;
          *"Rate Limit Exceeded"*|*"Login Denied Throttle"*) now=${STEAM_EXIT.limited} ;;
          *"No subscription"*|*"does not have a license"*|*"requires a Steam account that owns"*|*"The Steam account must own"*) now=${STEAM_EXIT.license} ;;
          *"Invalid Password"*) now=${STEAM_EXIT.wrong} ;;
          *"Steam Guard"*|*"Steam Mobile"*|*"wo-factor"*|*"wo Factor"*|*"Login Auth Code"*|*"Account Logon Denied"*) now=${STEAM_EXIT.guard} ;;
        esac
        [ -n "$now" ] || continue
        why=$now
        [ "$sr_mode" = wait ] || [ -z "$pid" ] || kill -TERM "$pid" 2>/dev/null || :
      done
      echo "$rc $why"
    }
  )
  sr_rc=\${sr_end%% *}
  sr_why=\${sr_end#* }
  case "$sr_rc" in ''|*[!0-9]*) sr_rc=1 ;; esac
  [ "$sr_rc" -ne 0 ] || return 0
  [ -z "$sr_why" ] || return "$sr_why"
  return "$sr_rc"
}`;

/**
 * `steam_login <user> <password> [<code>]`, for the game's user after {@link STEAM_RUN}: one login
 * with LinuxGSM's own SteamCMD and nothing else, through a script file in the private folder
 * `$STEAM_TMP`, so none of the three is on a command line. SteamCMD keeps the login in the home.
 */
const STEAM_LOGIN = `steam_login() {
  sl_dir=$HOME/.steam/steamcmd
  if command -v steamcmd >/dev/null 2>&1; then sl_cmd=steamcmd
  elif [ -f "$sl_dir/steamcmd.sh" ]; then sl_cmd=$sl_dir/steamcmd.sh
  else return 70; fi
  umask 077
  {
    printf '@ShutdownOnFailedCommand 1\\n@NoPromptForPassword 1\\n'
    if [ -n "\${3:-}" ]; then printf 'login "%s" "%s" "%s"\\n' "$1" "$2" "$3"
    else printf 'login "%s" "%s"\\n' "$1" "$2"; fi
    printf 'quit\\n'
  } > "$STEAM_TMP/login.txt" || return 71
  sl_rc=0
  steam_run wait timeout -k 10s 5m "$sl_cmd" +runscript "$STEAM_TMP/login.txt" || sl_rc=$?
  rm -f "$STEAM_TMP/login.txt"
  return "$sl_rc"
}`;

/** The words for what Steam said; `retry` says how to go on (`run \`opscrew provision\` again`). */
export function steamMessages(retry: string): Record<keyof typeof STEAM_EXIT, string> {
  const set =
    "Set OPSCREW_GAME_STEAM_USER and OPSCREW_GAME_STEAM_PASSWORD, each with `opscrew values set <NAME>`, then run `opscrew provision`.";
  return {
    missing: `LinuxGSM has no Steam login for this game, and Steam gives its server files only to an account that owns it. ${set}`,
    wrong: `Steam refused the game's Steam login: the user name or the password is wrong. ${set}`,
    guard: `Steam asks for a Steam Guard code for the game's Steam account. Run \`opscrew game steam-guard\` in your own terminal, which asks for the code, then ${retry}.`,
    license: `The game's Steam account doesn't own this game, so Steam doesn't give it the server files. Buy the game for that account, then ${retry}. Or use an account that owns it: ${set}`,
    limited: `Steam refuses this server's logins for now, after too many attempts. Wait an hour, then ${retry}.`,
  };
}

/** `case` arms that hand each of Steam's answers to `use`, as a quoted message. */
function answers(
  retry: string,
  use: (message: string) => string,
  own: Partial<Record<keyof typeof STEAM_EXIT, string>> = {},
): string {
  const messages = { ...steamMessages(retry), ...own };
  return (Object.keys(STEAM_EXIT) as (keyof typeof STEAM_EXIT)[])
    .map((key) => `      ${STEAM_EXIT[key]}) ${use(shellQuote(messages[key]))} ;;`)
    .join("\n");
}

/** The install's `case` arms: a failure with the message for what Steam said. */
export const STEAM_INSTALL_ANSWERS = answers(
  "run `opscrew provision` again",
  (message) => `fail ${message}`,
);

/** The game user's command that installs the game: `$1` home, `$2` server script, `$3` tmux folder. */
export function steamInstallCommand(minutes: number): string {
  return `${STEAM_RUN}
cd "$1" || exit 1
steam_run stop /usr/bin/env HOME="$1" SHELL=/bin/bash TMUX_TMPDIR="$3" timeout -k 30s ${minutes}m ./"$2" auto-install`;
}

/**
 * The game user's command of the agent's update (`$1` the server script, `$2` its secrets file).
 * LinuxGSM asks Steam for the newest build first and drops what Steam says then, so after a failure
 * without an answer one login of its own finds out whether the login is the reason. There is none
 * when the update named the reason, nor for the two games whose updates don't use SteamCMD.
 */
export const STEAM_UPDATE_COMMAND = `${STEAM_RUN}
${STEAM_LOGIN}
cd "$HOME" || exit 1
rc=0
steam_run stop /usr/bin/timeout -k 30s 90m ./"$1" update || rc=$?
case "$rc" in 0|60|61|62|63|64|124|137) exit "$rc" ;; esac
case "$1" in jk3server|bfeserver) exit "$rc" ;; esac
[ -f "$2" ] && [ ! -L "$2" ] || exit "$rc"
steamuser=
steampass=
. "$2"
[ -n "$steamuser" ] && [ -n "$steampass" ] || exit 60
STEAM_TMP=$(mktemp -d) || exit "$rc"
trap 'rm -rf "$STEAM_TMP"' EXIT
login=0
steam_login "$steamuser" "$steampass" || login=$?
case "$login" in 60|61|62|63|64) exit "$login" ;; esac
exit "$rc"`;

/** The update helper's `case` arms: `reason` becomes the message for what Steam said. */
export const STEAM_UPDATE_ANSWERS = answers("update again", (message) => `reason=${message}`);

/**
 * When the next update can start, for the end of such a message: a refused one counts for the
 * plan's `minIntervalSeconds` too, which also limits the logins.
 */
export function nextSteamUpdate(interval: number): string {
  const [count, unit] = interval % 60 === 0 ? [interval / 60, "minute"] : [interval, "second"];
  return `The next update can start ${count} ${unit}${count === 1 ? "" : "s"} after this one did.`;
}

/** What the `steam-login` step needs of its caller, which knows the app's paths. */
export interface SteamGuardStepInput {
  app: string;
  user: string;
  home: string;
  etcDir: string;
}

/**
 * The `steam-login` step's scripts: the game's user logs in to Steam once with the Steam Guard code,
 * so later installs and updates need none. The three values come on standard input; the file
 * SteamCMD reads them from is in a folder in memory that is gone when the step ends.
 */
export function steamGuardScripts(input: SteamGuardStepInput) {
  const params = {
    GAME_USER: input.user,
    HOME_DIR: input.home,
    ETC_DIR: input.etcDir,
    LOGIN_DIR: `/run/opscrew-steam-login-${input.app}`,
  };
  const inner = `${STEAM_RUN}
${STEAM_LOGIN}
IFS= read -r user && IFS= read -r password && IFS= read -r code || exit 72
cd "$HOME" || exit 1
steam_login "$user" "$password" "$code"`;
  const apply = `${FAIL_FUNCTION}
steam_values=$(cat && echo x) || fail "The Steam login did not reach the server. Run the command again."
steam_values=\${steam_values%x}
id -u "$GAME_USER" >/dev/null 2>&1 && [ -d "$HOME_DIR" ] && [ ! -L "$HOME_DIR" ] ||
  fail "The game isn't installed on this server yet. Run \\\`opscrew provision\\\` first: when Steam asks for a code, it says so."
[ -d /run ] && [ ! -L /run ] || fail "This server has no /run folder for the login."
exec 9< "$ETC_DIR"
flock -n 9 || fail "The game's installation is running. Wait for it to finish, then run the command again."
rm -rf "$LOGIN_DIR"
trap 'rm -rf "$LOGIN_DIR"' EXIT
trap 'exit 1' HUP INT TERM
install -d -m 0700 -o "$GAME_USER" -g "$GAME_USER" "$LOGIN_DIR"
rc=0
printf '%s' "$steam_values" | runuser -u "$GAME_USER" -- /usr/bin/env HOME="$HOME_DIR" USER="$GAME_USER" SHELL=/bin/bash STEAM_TMP="$LOGIN_DIR" /bin/sh -c ${shellQuote(inner)} 9<&- >/dev/null 2>&1 || rc=$?
steam_values=''
case "$rc" in
  0) ;;
      70) fail "SteamCMD isn't on this server yet. Run \\\`opscrew provision\\\` first: when Steam asks for a code, it says so." ;;
${answers("run `opscrew game steam-guard` again", (message) => `fail ${message}`, {
  guard:
    "Steam did not take the Steam Guard code. A code works once and only for a short time: run `opscrew game steam-guard` again with a new one.",
})}
      124|137) fail "Steam did not answer within 5 minutes. Check the server's network access, then run the command again." ;;
      *) fail "SteamCMD could not log in (exit $rc). Check the server's network access and free space, then run the command again." ;;
esac`;
  const scripts = {
    check: buildScript("steam-login.check", params, "echo state=change"),
    apply: buildScript("steam-login.apply", params, apply),
    verify: buildScript(
      "steam-login.verify",
      params,
      `${FAIL_FUNCTION}
[ ! -e "$LOGIN_DIR" ] || fail "The login's folder $LOGIN_DIR is still on the server. Delete it." 5`,
    ),
  };
  if (Buffer.byteLength(scripts.apply) > MAX_SCRIPT_BYTES) throw new Error("Script too large");
  return scripts;
}
