// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell scripts for remote host execution.
/**
 * The first password of a bare-metal LinuxGSM game that would start with a public one: LinuxGSM's
 * `_default.cfg` sets it to `CHANGE_ME` for seven games. The `linuxgsm` step has the game's user
 * make a random one in `secrets-<script>.cfg` before the game starts, only while the setting has that
 * value, none or an empty one wherever LinuxGSM reads it. An empty one is as public: LinuxGSM puts
 * the words NOT SET in its place, and Project Zomboid then takes `NOT` as the password. The value is made on the server and stays there: it is
 * in no plan, no output and on no command line of OpsCrew's. LinuxGSM passes it to the game as a
 * start parameter, which OpsCrew can't change.
 *
 * RCON's own settings (`gameServer.agent.rcon`) keep priority: the agent's block comes after this
 * one, and nothing is written while that block is in the file.
 */
import { z } from "zod";
import { type ScriptParams, shellQuote } from "./shell";

/**
 * Each game's setting, as plan-schema's `LINUXGSM_FIRST_PASSWORDS` has it (this package doesn't
 * depend on it; a test of `@opscrew/agents` compares the two).
 */
export const LINUXGSM_FIRST_PASSWORD_SETTINGS: ReadonlyMap<string, string> = new Map([
  ["fctrserver", "rconpassword"],
  ["inssserver", "rconpassword"],
  ["ns2cserver", "httppassword"],
  ["ns2server", "httppassword"],
  ["pzserver", "adminpassword"],
  ["rustserver", "rconpassword"],
  ["wurmserver", "adminpassword"],
]);

/** The value LinuxGSM presets, which everybody knows. */
const PRESET = "CHANGE_ME";

/**
 * A process that got a public value, as an extended pattern for its arguments joined by spaces:
 * the preset, or after the parameter's name nothing, or the NOT of LinuxGSM's NOT SET.
 */
const RUNNING = `${PRESET}|(adminpassword|adminpwd|webpassword|[Rr]con[-.]?[Pp]assword)[ =](NOT)?( |$)`;

/** The lines around OpsCrew's block. */
export const FIRST_PASSWORD_BEGIN =
  "# BEGIN OpsCrew's random first password. To use your own, change the value below.";
export const FIRST_PASSWORD_END = "# END OpsCrew's random first password.";

/** The first line of the block the agent keeps RCON's settings in (`@opscrew/server-agent`). */
const RCON_BEGIN = "# OpsCrew writes these for the game's RCON. Don't change them.";

const MAX_FILE_BYTES = 1024 * 1024;

export const LINUXGSM_FIRST_PASSWORD_FACTS = {
  /**
   * The setting as LinuxGSM reads it. `preset`: the public value or none; `empty`: an empty one;
   * `placeholder`: literally the words LinuxGSM puts in place of an empty one; `set`: any other;
   * `unclear`: a file OpsCrew can't read safely, a line it can't read for certain (`+=`, or the
   * public or an empty value beside another setting), or a public or empty value after RCON's block;
   * `absent`: no game yet. Undefined for a game without a public first password.
   */
  firstPassword: z.enum(["preset", "empty", "placeholder", "set", "unclear", "absent"]).optional(),
  /** The game runs with the public value, or what an empty one becomes, whatever the files say. */
  firstPasswordRunning: z.literal(true).optional(),
};

/** Reads the inspection's lines. */
export function parseFirstPasswordFacts(map: ReadonlyMap<string, string>) {
  const state = LINUXGSM_FIRST_PASSWORD_FACTS.firstPassword.safeParse(map.get("first_password"));
  return {
    ...(state.success && state.data !== undefined ? { firstPassword: state.data } : {}),
    ...(map.get("first_password_running") === "yes" ? { firstPasswordRunning: true as const } : {}),
  };
}

/** The scripts' parameters; none for a game without a public first password. */
export function firstPasswordParams(configDir: string, serverScript: string): ScriptParams {
  const setting = LINUXGSM_FIRST_PASSWORD_SETTINGS.get(serverScript);
  if (setting === undefined) return {};
  return {
    FIRST_DIR: configDir,
    FIRST_SCRIPT: serverScript,
    FIRST_SETTING: setting,
    FIRST_SECRETS: `${configDir}/secrets-${serverScript}.cfg`,
    FIRST_BEGIN: FIRST_PASSWORD_BEGIN,
    FIRST_END: FIRST_PASSWORD_END,
    FIRST_RCON: RCON_BEGIN,
  };
}

/** Run by the game's user: `$1` its home, `$2` the config folder. No link on the way. */
const NO_LINKS =
  'for p in "$1" "$1/lgsm" "$1/lgsm/config-lgsm" "$2"; do [ ! -L "$p" ] || exit 1; done';

/** Prints LinuxGSM's config files in the order it reads them (`$3` is the server script). */
const READ = `${NO_LINKS}
for name in _default common secrets-common "$3" "secrets-$3"; do
  f=$2/$name.cfg
  [ ! -L "$f" ] || exit 1
  [ -e "$f" ] || continue
  [ -f "$f" ] && [ "$(stat -c %s "$f")" -le ${MAX_FILE_BYTES} ] || exit 1
  head -c ${MAX_FILE_BYTES} "$f" || exit 1
  echo
done`;

/**
 * Makes the password (`$3` the secrets file, `$4` the setting, `$5` and `$6` the block's lines):
 * the file keeps its other lines, and one that changed meanwhile isn't replaced.
 */
const WRITE = `${NO_LINKS}
[ ! -L "$3" ] && [ ! -d "$3" ] || exit 1
umask 027
mkdir -p "$2" || exit 1
seen() { [ ! -e "$3" ] || stat -c '%i %Z %s' "$3"; }
before=$(seen "$@") || exit 1
umask 077
tmp=$(mktemp "$2/.opscrew-first.XXXXXX") || exit 1
trap 'rm -f "$tmp"' EXIT
value=$(head -c 8192 /dev/urandom | LC_ALL=C tr -dc A-Za-z0-9 | head -c 32)
[ "\${#value}" -eq 32 ] || exit 1
{
  if [ -f "$3" ]; then
    awk -v b="$5" -v e="$6" '
      $0 == b { skip = 1; next }
      skip { if ($0 == e) skip = 0; next }
      { print }
      END { exit skip ? 3 : 0 }' "$3" || exit 1
  fi
  printf '%s\\n%s="%s"\\n%s\\n' "$5" "$4" "$value" "$6"
} > "$tmp" || exit 1
chmod 600 "$tmp" || exit 1
sync "$tmp" || exit 1
[ "$(seen "$@")" = "$before" ] || exit 1
mv -fT "$tmp" "$3"`;

/**
 * Root's functions. `first_state` prints the setting's state (see the facts) and never its value;
 * the files are read as text and never run. `first_running` is true while a process of the game's
 * user has a public value among its arguments.
 */
export const FIRST_PASSWORD_FUNCTIONS = `first_state() {
  first_text=$(runuser -u "$GAME_USER" -- timeout -k 2s 10s /bin/sh -c ${shellQuote(READ)} opscrew "$HOME_DIR" "$FIRST_DIR" "$FIRST_SCRIPT" </dev/null 2>/dev/null && echo x) || {
    first_text=''
    echo unclear
    return 0
  }
  printf '%s' "\${first_text%x}" | awk -v name="$FIRST_SETTING" -v rcon="$FIRST_RCON" '
    BEGIN { state = "preset"; sq = sprintf("%c", 39) }
    { sub(/\\r$/, "") }
    $0 == rcon { agent = 1 }
    {
      line = $0
      sub(/^[ \\t]+/, "", line)
      sub(/^export[ \\t]+/, "", line)
      if (line ~ /^#/) next
      if (index(line, name "=") != 1) {
        if (line !~ ("(^|[ \\t;&|(])" name "[+]?=")) next
        # Set in the middle of a line, or added to: never replaced, and unclear unless it is one
        # plain value. In a comment it counts only where a quote may hold the comment sign.
        code = line
        sub(/[ \\t;]#.*$/, "", code)
        if (code !~ ("(^|[ \\t;&|(])" name "[+]?=")) {
          if (gsub(/"/, "", code) % 2 || gsub(sq, "", code) % 2) state = "unclear"
          next
        }
        state = (line ~ (name "[+]=") || index(line, "${PRESET}")) ? "unclear" : "set"
        next
      }
      v = substr(line, length(name) + 2)
      q = substr(v, 1, 1)
      rest = ""
      if (q == "\\"" || q == sq) {
        v = substr(v, 2)
        i = index(v, q)
        if (i == 0) { state = index(line, "${PRESET}") ? "unclear" : "set"; next }
        rest = substr(v, i + 1)
        v = substr(v, 1, i - 1)
      } else if (match(v, /[ \\t;]/)) {
        rest = substr(v, RSTART)
        v = substr(v, 1, RSTART - 1)
      }
      if (rest !~ /^[ \\t]*;?[ \\t]*(#.*)?$/) state = (v == "" || index(line, "${PRESET}")) ? "unclear" : "set"
      else if (v == "${PRESET}") state = "preset"
      else if (v == "") state = "empty"
      else state = (v == "NOT SET" || v == "NOT") ? "placeholder" : "set"
    }
    END { print ((agent && (state == "preset" || state == "empty")) ? "unclear" : state) }'
  first_text=''
}
first_running() {
  pgrep -u "$GAME_USER" -f ${shellQuote(RUNNING)} >/dev/null 2>&1
}`;

/** The inspection's lines. */
export const FIRST_PASSWORD_INSPECTION = `${FIRST_PASSWORD_FUNCTIONS}
if id -u "$GAME_USER" >/dev/null 2>&1; then
  echo "first_password=$(first_state)"
  if first_running; then echo first_password_running=yes; fi
else
  echo first_password=absent
fi`;

/** The apply lines, once the game's files are there and before it starts; `stop` stops it. */
export function firstPasswordApply(stop: string): string {
  return `# The game's first password, in place of LinuxGSM's public one. Only the game's user has it.
case "$(first_state)" in
  preset|empty)
${stop}
    runuser -u "$GAME_USER" -- /bin/sh -c ${shellQuote(WRITE)} opscrew "$HOME_DIR" "$FIRST_DIR" "$FIRST_SECRETS" "$FIRST_SETTING" "$FIRST_BEGIN" "$FIRST_END" </dev/null >/dev/null 2>&1 ||
      fail "OpsCrew could not write a new first password to $FIRST_SECRETS as $GAME_USER, so the game would start with one that others can guess. Check that file and its folder for links and free space, then run the command again."
    ;;
  unclear)
    fail "OpsCrew could not tell whether $FIRST_SETTING has a value of your own. Check the files in $FIRST_DIR: none may be a link, $GAME_USER must be able to read them, and $FIRST_SETTING needs a line of its own, before OpsCrew's RCON settings. Then run the command again."
    ;;
esac
`;
}

/** The check lines. */
export const FIRST_PASSWORD_CHECK = `case "$(first_state)" in preset|empty|unclear) ok=0 ;; esac
`;

/** The verify lines. */
export const FIRST_PASSWORD_VERIFY = `
case "$(first_state)" in preset|empty|unclear) fail "The game still has LinuxGSM's public first password or none ($FIRST_SETTING in $FIRST_DIR). Run the command again." 5 ;; esac
! first_running || fail "The game still runs with a first password that others can guess. Restart it, then run the command again." 5`;
