// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell, not JavaScript templates.
/**
 * Server tuning (feature 106, FR-10612 to FR-10616): the `sysctl` step's settings from
 * `plan.tuning`. A setting belongs to the server and every app there may ask for it, so each app's
 * wishes are a file of its own on the server, and the value is worked out from all of them.
 *
 * - `at least`: the highest value an app asks for; a higher one the server has stays.
 * - `exactly`: one value; two apps that want different ones stop the plan. It replaces only the
 *   kernel's usual value or one OpsCrew set: any other is the owner's and stays.
 *
 * The value from before OpsCrew is written down before the first change. When no app asks for a
 * setting any more it goes back, unless someone changed it since: then it stays and is named.
 *
 * The server's other sysctl files are the owner's: a value there that is enough keeps OpsCrew's own
 * line out of its file, and one that contradicts it is named. What a newer version of OpsCrew left
 * in OpsCrew's files there stops every change ({@link tuningNewer}), as an older one would lose it.
 * Only `state`, the apps' wishes and the sysctl file are looked at for that: a version that adds
 * anything elsewhere (the unit, the modules file, another file in the folder) must also write a line
 * in `state` that this one doesn't know.
 *
 * The rules are here twice, tested against each other: {@link tuningOutcome} says in the plan what
 * will happen, and the step's own script works it out again on the server under a lock.
 */
import type { RemoteExec } from "@opscrew/contracts";
import { listText, OpsCrewError, sha256Hex } from "@opscrew/core";
import { z } from "zod";
import { OPSCREW_DIR } from "./constants";
import type { TuningFacts } from "./facts";
import { type HostPrivilege, readAsRoot, readFailure } from "./privilege";
import { APT_FUNCTIONS, buildScript, FAIL_FUNCTION } from "./shell";
import type { StepScripts } from "./steps";
import {
  type DesiredTuning,
  DesiredTuningSchema,
  HOST_TUNING,
  HOST_TUNING_KEYS,
  type HostSetting,
  type HostTuningKey,
  isHostTuningKey as isKey,
  TUNING_VALUE as VALUE,
} from "./tuning-settings";
import {
  AppNameSchema,
  HOST_PLAN_SCHEMA_VERSION,
  type HostFinding,
  type HostPlan,
  type HostStep,
} from "./types";

/** The folder of the apps' wishes (`apps/<app>`) and of what OpsCrew changed (`state`). */
export const TUNING_DIR = `${OPSCREW_DIR}/tuning`;
/** The sysctl settings, set again at every start. */
export const TUNING_SYSCTL_FILE = "/etc/sysctl.d/90-opscrew-tuning.conf";
/** Loads the connection tracker before the settings above are read (sysctl.d(5)). */
export const TUNING_MODULES_FILE = "/etc/modules-load.d/opscrew-tuning.conf";
/** Sets the values under `/sys` at every start. */
export const TUNING_UNIT = "opscrew-tuning.service";
export const TUNING_UNIT_PATH = `/etc/systemd/system/${TUNING_UNIT}`;

/** The folders of sysctl files, the first one's first (sysctl.d(5)). */
const SYSCTL_DIRS = [
  "/etc/sysctl.d",
  "/run/sysctl.d",
  "/usr/local/lib/sysctl.d",
  "/usr/lib/sysctl.d",
  "/lib/sysctl.d",
] as const;
const NEWER_WORDS =
  "The server's tuning holds something this version of OpsCrew doesn't know, probably from a newer one: ";

const OWN_LINE_WORDS = ` If you wrote that line in ${TUNING_SYSCTL_FILE} yourself, move it to a file of your own in /etc/sysctl.d instead.`;

const THP_FILE = "/sys/kernel/mm/transparent_hugepage/enabled";
const CPUS_DIR = "/sys/devices/system/cpu";
const TUNING_LOCK = "/run/opscrew-tuning.lock";

/** What happens to one setting. */
export interface TuningChange {
  key: HostTuningKey;
  /** The value now; `""` when the server doesn't have the setting. */
  live: string;
  /** The value from before OpsCrew, once it changed the setting. */
  before?: string;
  /** What the apps ask for; none when no app does any more. */
  want?: string;
  outcome:
    | "set" /** OpsCrew sets `want`. */
    | "kept" /** OpsCrew set it, and it holds. */
    | "enough" /** The server's own value does. */
    | "owner" /** The owner's value stays, though it isn't what the plan asks for. */
    | "back" /** The value from before goes back. */
    | "left" /** No app asks for it, and someone changed it since or their file sets it: it stays. */
    | "clash" /** Two apps want different values. */
    | "absent" /** The server doesn't have it. */
    | "mixed" /** The CPUs have different governors, which could not be put back. */;
  /** With `left`: the other sysctl file that sets `live` at every start. */
  file?: string;
  /** With `clash`: the other app and its value. */
  other?: { app: string; value: string };
}

export interface TuningOutcome {
  changes: TuningChange[];
  /** The files as they should be. */
  texts: { sysctl: string | null; modules: string | null; unit: string | null; state: string };
}

const HEADER =
  "# Managed by OpsCrew (tuning in opscrew/plan.yaml). It is removed with the last setting.\n";
const MODULES_TEXT = `${HEADER}nf_conntrack\n`;

function sysctlText(set: readonly (readonly [string, string])[]): string | null {
  const lines = set.filter(([key]) => isKey(key) && !("sys" in HOST_TUNING[key]));
  return lines.length === 0
    ? null
    : `${HEADER}${lines.map(([key, value]) => `${key} = ${value}\n`).join("")}`;
}

function unitText(set: readonly (readonly [string, string])[]): string | null {
  const commands = set.flatMap(([key, value]) =>
    key === "transparent-hugepages"
      ? [`ExecStart=/bin/sh -c 'echo ${value} > ${THP_FILE}'`]
      : key === "cpu-governor"
        ? [
            `ExecStart=/bin/sh -c 'echo ${value} | tee ${CPUS_DIR}/cpu[0-9]*/cpufreq/scaling_governor >/dev/null'`,
          ]
        : [],
  );
  if (commands.length === 0) return null;
  return `${HEADER}[Unit]
Description=OpsCrew's kernel settings under /sys
Before=docker.service

[Service]
Type=oneshot
RemainAfterExit=yes
${commands.join("\n")}

[Install]
WantedBy=multi-user.target
`;
}

/** The other sysctl file whose value counts for `key` at a start, had OpsCrew no file. */
function filed(facts: TuningFacts, key: string) {
  const files = (facts.others ?? []).filter((other) => other.key === key);
  return files.find(({ when }) => when === "later") ?? files[0];
}

/** True when `value`, from a file, is what `key` needs for `want`. */
function does(key: HostTuningKey, value: string | undefined, want: string): boolean {
  if (value === undefined) return false;
  return HOST_TUNING[key].rule === "exactly"
    ? value === want
    : /^\d+$/.test(value) && Number(value) >= Number(want);
}

/**
 * What the server's settings become when `app` asks for `desired` (`undefined`: it asks for nothing
 * any more; `app` `null`: no app does), with the other apps' wishes as they are.
 */
export function tuningOutcome(
  facts: TuningFacts,
  app: string | null,
  desired: DesiredTuning | undefined,
): TuningOutcome {
  const wishes: { app: string; settings: Record<string, string | undefined> }[] = [
    ...(app === null ? [] : facts.apps.filter((other) => other.app !== app)),
    ...(app === null || desired === undefined ? [] : [{ app, settings: desired }]),
  ];
  const changes: TuningChange[] = [];
  const set: [string, string][] = [];
  const state: string[] = [];
  for (const key of HOST_TUNING_KEYS) {
    const spec: HostSetting = HOST_TUNING[key];
    const past = facts.state.find((entry) => entry.key === key);
    const asked = wishes.flatMap(({ app: name, settings }) => {
      const value = settings[key];
      return value === undefined ? [] : [{ app: name, value }];
    });
    const [first] = asked;
    if (first === undefined && past === undefined) continue;
    const live = facts.live[key] ?? "";
    const theirs = past !== undefined && !past.set.includes(live) && live !== past.before;
    const had = past === undefined ? {} : { before: past.before };
    if (first === undefined) {
      const file = filed(facts, key);
      const mine = file?.value === live && live !== past?.before ? { file: file.file } : {};
      const stays = live !== "" && (theirs || mine.file !== undefined);
      changes.push({ key, live, ...had, ...mine, outcome: stays ? "left" : "back" });
      continue;
    }
    const want =
      spec.rule === "exactly"
        ? first.value
        : String(Math.max(...asked.map((wish) => Number(wish.value))));
    const add = (outcome: TuningChange["outcome"], more: Partial<TuningChange> = {}) =>
      changes.push({ key, live, ...had, want, outcome, ...more });
    // The app's own wish against another's, else the first two that differ.
    const mine = asked.find((wish) => wish.app === app) ?? first;
    const other = asked.find((wish) => wish.value !== mine.value);
    if (spec.rule === "exactly" && other !== undefined) {
      add("clash", { want: mine.value, other });
      continue;
    }
    if (live === "" || live === "mixed") {
      add(live === "" ? "absent" : "mixed");
      continue;
    }
    const enough = (value: string) =>
      spec.rule === "exactly" ? value === want : Number(value) >= Number(want);
    if (theirs && (spec.rule === "exactly" || enough(live))) {
      // Someone changed it since: it stays, and so does OpsCrew's record of what was there before.
      state.push(`${key} ${past.before} ${past.set.join(",")}`);
      add(enough(live) ? "enough" : "owner");
      continue;
    }
    if (past === undefined && !enough(live) && spec.from?.includes(live) === false) {
      add("owner");
      continue;
    }
    const before = past === undefined || theirs ? live : past.before;
    if (enough(before)) {
      add(live === before ? "enough" : "back");
      continue;
    }
    const values = [want, ...(past?.set ?? []).filter((value) => value !== want)];
    state.push(`${key} ${before} ${values.join(",")}`);
    // With the owner's own file enough, a line of OpsCrew's could only lower it at a start.
    if (!does(key, filed(facts, key)?.value, want)) set.push([key, want]);
    add(live === want ? "kept" : "set", { before });
  }
  return {
    changes,
    texts: {
      sysctl: sysctlText(set),
      // Also when the value is in the owner's file only: it needs the table loaded just the same.
      modules: state.some((line) => line.startsWith("net.netfilter.nf_conntrack_max "))
        ? MODULES_TEXT
        : null,
      unit: unitText(set),
      state: state.map((line) => `${line}\n`).join(""),
    },
  };
}

// ---------------------------------------------------------------------------------------------
// On the server

/** Reads one setting; nothing for one the server doesn't have. */
const LIVE_FUNCTION = `live_of() {
  case "$1" in
    transparent-hugepages) sed -n 's/.*\\[\\([a-z]*\\)\\].*/\\1/p' '${THP_FILE}' 2>/dev/null ;;
    cpu-governor)
      governors=$(cat '${CPUS_DIR}'/cpu[0-9]*/cpufreq/scaling_governor 2>/dev/null | sort -u)
      case "$governors" in *"
"*) echo mixed ;; *) echo "$governors" ;; esac ;;
    *) sysctl -n "$1" 2>/dev/null ;;
  esac
  return 0
}`;

/** Sets one setting. */
const SET_FUNCTION = `set_live() {
  case "$1" in
    transparent-hugepages) echo "$2" > '${THP_FILE}' ;;
    cpu-governor)
      for file in '${CPUS_DIR}'/cpu[0-9]*/cpufreq/scaling_governor; do
        echo "$2" > "$file" || return 1
      done ;;
    *) sysctl -w "$1=$2" >/dev/null ;;
  esac
}`;

const RULES = HOST_TUNING_KEYS.map((key) => {
  const spec: HostSetting = HOST_TUNING[key];
  return `R ${key} ${spec.rule === "exactly" ? "exactly" : "least"} ${spec.from?.join(",") ?? "-"}`;
});
const RULE_LINES = `printf '%s\\n' ${RULES.map((rule) => `'${rule}'`).join(" ")}`;

/** Prints each line's setting that isn't one of ours, or whose value can't be, and its file. */
const UNKNOWN_AWK = `
$1 == "R" { rule[$2] = $3; next }
$1 == "P" { path = $2; next }
$1 != "N" && NF < 2 { next }
{ good = 0; name = $2 }
$1 == "A" || $1 == "S" {
  n = $1 == "S" ? split($4, parts, ",") : 0; parts[++n] = $3
  if ($2 in rule) {
    good = NF == ($1 == "S" ? 4 : 3); form = rule[$2] == "least" ? "^[0-9]+$" : "^[a-z0-9_]+$"
    for (i = 1; i <= n; i++) if (32 < length(parts[i]) || parts[i] !~ form) good = 0
  }
}
$1 == "F" {
  if ($2 ~ /^[#;]/) next
  sub(/^F */, ""); sub(/[ =].*/, ""); name = $0; good = name in rule
}
!good {
  gsub(/[^A-Za-z0-9._-]/, "?", name)
  print (name == "" ? "?" : substr(name, 1, 64)) " in " path
}`;

/**
 * `unknown` names what this version doesn't know in OpsCrew's files, `<setting> in <file>`; `safe`
 * says which of the apps' files are read. Each file ends with a line break of ours: an edited one
 * may lack its own.
 */
const UNKNOWN_FUNCTION = `safe() {
  case "\${1##*/}" in *[!a-z0-9-]*) return 1 ;; esac
  [ -f "$1" ] && [ ! -L "$1" ]
}
unknown() {
  {
    ${RULE_LINES}
    for wishes in '${TUNING_DIR}/apps'/*; do
      if safe "$wishes"; then echo "P $wishes"; sed 's/^/A /' "$wishes"; echo
      elif [ -e "$wishes" ] || [ -L "$wishes" ]; then echo 'P ${TUNING_DIR}/apps'; echo "N \${wishes##*/}"; fi
    done
    if [ -f '${TUNING_DIR}/state' ]; then echo 'P ${TUNING_DIR}/state'; sed 's/^/S /' '${TUNING_DIR}/state'; echo; fi
    if [ -f '${TUNING_SYSCTL_FILE}' ]; then echo 'P ${TUNING_SYSCTL_FILE}'; sed 's/^/F /' '${TUNING_SYSCTL_FILE}'; fi
  } | awk '${UNKNOWN_AWK}' | sort -u
}`;

/**
 * `others` prints what every other sysctl file sets, `<earlier|later> <key> <value> <file>`, in the
 * order systemd-sysctl reads them (sysctl.d(5)): by name whatever the folder, the first folder's file
 * for a name in several. /etc/sysctl.conf counts where a link in one of the folders leads to it.
 */
const OTHERS_FUNCTION = `others() {
  {
    echo '${TUNING_SYSCTL_FILE.replace(/^(.*)\/([^/]*)$/, "$2/$1")}'
    for folder in ${SYSCTL_DIRS.join(" ")}; do
      for file in "$folder"/*.conf; do
        if [ -e "$file" ] || [ -L "$file" ]; then echo "\${file##*/}/$folder"; fi
      done
    done
  } | awk -F/ '!seen[$1]++' | LC_ALL=C sort -t/ -k1,1 | {
    when=earlier
    while IFS= read -r entry; do
      file="\${entry#*/}/\${entry%%/*}"
      if [ "$file" = '${TUNING_SYSCTL_FILE}' ]; then when=later; continue; fi
      [ -f "$file" ] || continue
      awk -v when="$when" -v file="$(printf %s "$file" | tr -c 'A-Za-z0-9@%+=:,./_-' '?')" '
        { sub(/^[ \\t]*-?[ \\t]*/, ""); at = index($0, "=") }
        /^[#;]/ || !at { next }
        {
          key = substr($0, 1, at - 1); value = substr($0, at + 1)
          sub(/[ \\t]+$/, "", key); gsub("/", ".", key); gsub(/^[ \\t]+|[ \\t\\r]+$/, "", value)
          if (!index(" ${HOST_TUNING_KEYS.join(" ")} ", " " key " ")) next
          if (value !~ /^[A-Za-z0-9_.-]+$/ || 64 < length(value)) value = "?"
          print when, key, value, file
        }' "$file"
    done
  } | awk '{ last[$1 " " $2] = $0 } END { for (place in last) print last[place] }' | sort
}`;

/** The read-only part of the server's inspection. It names no value but the settings' own. */
export const TUNING_SNIPPET = `${LIVE_FUNCTION}
${UNKNOWN_FUNCTION}
${OTHERS_FUNCTION}
for key in ${HOST_TUNING_KEYS.join(" ")}; do
  value=$(live_of "$key")
  if [ -n "$value" ]; then echo "live $key $value"; fi
done
for file in '${TUNING_DIR}/apps'/*; do
  if safe "$file"; then sed "s|^|app \${file##*/} |" "$file"; fi
done
if [ -f '${TUNING_DIR}/state' ]; then sed 's/^/state /' '${TUNING_DIR}/state'; fi
for file in 'sysctl ${TUNING_SYSCTL_FILE}' 'modules ${TUNING_MODULES_FILE}' 'unit ${TUNING_UNIT_PATH}'; do
  if [ -e "\${file#* }" ]; then echo "file \${file%% *} $(sha256sum "\${file#* }" | cut -c 1-64)"; fi
done
if systemctl is-enabled '${TUNING_UNIT}' >/dev/null 2>&1; then echo enabled; fi
unknown | sed 's/^/unknown /'
others | sed 's/^/other /'
echo done`;

/** Reads {@link TUNING_SNIPPET}'s output; none when it was not run. */
export function parseTuning(text: string): TuningFacts | undefined {
  const lines = text.split("\n").map((line) => line.trim().split(/\s+/));
  if (!lines.some(([kind]) => kind === "done")) return undefined;
  const facts: TuningFacts = {
    live: {},
    apps: [],
    state: [],
    files: { sysctl: null, modules: null, unit: null },
    enabled: false,
  };
  const unknown: string[] = [];
  const others: NonNullable<TuningFacts["others"]> = [];
  for (const [kind, ...rest] of lines) {
    const [a = "", b = "", c = "", d = ""] = rest;
    if (kind === "live" && isKey(a) && VALUE.test(b)) facts.live[a] = b;
    else if (kind === "app" && AppNameSchema.safeParse(a).success) {
      const known = facts.apps.find((entry) => entry.app === a);
      const wishes = known ?? { app: a, settings: {} };
      if (known === undefined) facts.apps.push(wishes);
      if (isKey(b) && VALUE.test(c)) wishes.settings[b] = c;
    } else if (kind === "state" && isKey(a) && VALUE.test(b)) {
      const set = c.split(",").filter((value) => VALUE.test(value));
      if (set.length > 0) facts.state.push({ key: a, before: b, set });
    } else if (kind === "file" && /^[0-9a-f]{64}$/.test(b)) {
      if (a === "sysctl" || a === "modules" || a === "unit") facts.files[a] = b;
    } else if (kind === "enabled") facts.enabled = true;
    else if (kind === "unknown") unknown.push(rest.join(" "));
    else if (kind === "other" && (a === "earlier" || a === "later") && isKey(b)) {
      others.push({ when: a, key: b, value: c, file: d });
    }
  }
  return {
    ...facts,
    ...(unknown.length === 0 ? {} : { unknown }),
    ...(others.length === 0 ? {} : { others }),
  };
}

/** Reads the server's settings as root, and changes nothing. */
export async function inspectTuning(
  remote: RemoteExec,
  privilege: HostPrivilege,
  rootImage?: string,
): Promise<TuningFacts> {
  const result = await readAsRoot(
    remote,
    privilege,
    rootImage,
    buildScript("tuning.inspect", {}, TUNING_SNIPPET, { tolerant: true }),
    "OpsCrew could not read the server's kernel settings.",
  );
  const facts = parseTuning(result.stdout);
  if (result.exitCode === 0 && facts !== undefined) return facts;
  throw readFailure(
    result,
    "OpsCrew could not read the server's kernel settings.",
    "Check that the server is reachable over SSH, then try again.",
  );
}

/**
 * {@link tuningOutcome} in awk. Its input: `R <key> <rule> <from>`, `A <app> <key> <value>`,
 * `S <key> <before> <set>`, `L <key> <value>` and `O <when> <key> <value> <file>`; its output:
 * `state`, `set`, `write` and the refusals and notes, one a line.
 */
const OUTCOME_AWK = `
function has(list, value,   parts, n, i) {
  n = split(list, parts, ",")
  for (i = 1; i <= n; i++) if ((parts[i] "") == (value "")) return 1
  return 0
}
function enough(value) {
  return rule[k] == "exactly" ? (value "") == (w "") : value + 0 >= w + 0
}
$1 == "R" { count++; keys[count] = $2; rule[$2] = $3; from[$2] = $4; next }
$1 == "A" {
  if (!($3 in want)) { want[$3] = $4; who[$3] = $2 }
  else if (rule[$3] == "exactly") { if ((want[$3] "") != ($4 "")) clash[$3] = who[$3] " " $2 }
  else if ($4 + 0 > want[$3] + 0) want[$3] = $4
  next
}
$1 == "S" { before[$2] = $3; past[$2] = $4; next }
$1 == "L" { live[$2] = $3; next }
$1 == "O" { filed[$3] = $4; next }
function does(value) {
  return rule[k] == "exactly" ? (value "") == (w "") : value ~ /^[0-9]+$/ && value + 0 >= w + 0
}
END {
  for (i = 1; i <= count; i++) {
    k = keys[i]; known = k in before
    if (!(k in want) && !known) continue
    now = live[k] ""; theirs = known && !has(past[k], now) && now != (before[k] "")
    if (!(k in want)) {
      mine = (k in filed) && (filed[k] "") == now && now != (before[k] "")
      if ((theirs || mine) && now != "") print "left", k, now, before[k], (mine ? "file" : "-")
      else if (now != "" && now != (before[k] "")) print "write", k, before[k]
      continue
    }
    w = want[k]
    if (k in clash) { print "clash", k, clash[k]; continue }
    if (now == "" || now == "mixed") { print "absent", k; continue }
    if (theirs && (rule[k] == "exactly" || enough(now))) { print "state", k, before[k], past[k]; continue }
    if (!known && !enough(now) && rule[k] == "exactly" && !has(from[k], now)) continue
    b = (!known || theirs) ? now : before[k] ""
    if (enough(b)) { if (now != b) print "write", k, b; continue }
    list = w
    n = known ? split(past[k], parts, ",") : 0
    for (j = 1; j <= n; j++) if ((parts[j] "") != (w "")) list = list "," parts[j]
    print "state", k, b, list
    if (!(k in filed) || !does(filed[k])) print "set", k, w
    if (now != (w "")) print "write", k, w
  }
}`;

/** Works out in `$OUT` what the settings become, and in `*_TEXT` the files as they should be. */
const COMPUTE_FUNCTIONS = `${LIVE_FUNCTION}
${UNKNOWN_FUNCTION}
${OTHERS_FUNCTION}
own_wishes() { for wish in $TUNING; do echo "\${wish%%=*} \${wish#*=}"; done; }
wishes() {
  if [ -n "$APP" ]; then
    for file in "$DIR/apps"/*; do
      safe "$file" && [ "\${file##*/}" != "$APP" ] || continue
      sed "s|^|A \${file##*/} |" "$file"
    done
    own_wishes | sed "s|^|A $APP |"
  fi
}
compute() {
  asked=$(wishes)
  past=''
  if [ -f "$DIR/state" ]; then past=$(cat "$DIR/state"); fi
  OUT=$({
    ${RULE_LINES}
    printf '%s\\n' "$asked"
    printf '%s\\n' "$past" | sed -n 's/^\\(.\\)/S \\1/p'
    for key in $({ printf '%s\\n' "$asked" | awk '{ print $3 }'; printf '%s\\n' "$past" | awk '{ print $1 }'; } | sort -u); do
      echo "L $key $(live_of "$key")"
    done
    others | sed 's/^/O /'
  } | awk "$OUTCOME")
  STATE_TEXT=$(printf '%s\\n' "$OUT" | sed -n 's/^state //p')
  values=$(printf '%s\\n' "$OUT" | sed -n 's/^set //p')
  SYSCTL_TEXT=$(printf '%s\\n' "$values" | awk 'NF && $1 != "transparent-hugepages" && $1 != "cpu-governor" { print $1 " = " $2 }')
  MODULES_TEXT=$(printf '%s\\n' "$STATE_TEXT" | awk '$1 == "net.netfilter.nf_conntrack_max" { print "nf_conntrack" }')
  UNIT_TEXT=$(printf '%s\\n' "$values" | awk -v q="'" '
    $1 == "transparent-hugepages" { print "ExecStart=/bin/sh -c " q "echo " $2 " > ${THP_FILE}" q }
    $1 == "cpu-governor" { print "ExecStart=/bin/sh -c " q "echo " $2 " | tee ${CPUS_DIR}/cpu[0-9]*/cpufreq/scaling_governor >/dev/null" q }')
}
sysctl_file() { printf '%s' "$HEAD"; printf '\\n%s\\n' "$SYSCTL_TEXT"; }
modules_file() { printf '%s' "$HEAD"; printf '\\n%s\\n' "$MODULES_TEXT"; }
unit_file() {
  printf '%s\\n' "$HEAD" '[Unit]' "Description=OpsCrew's kernel settings under /sys" 'Before=docker.service' '' '[Service]' 'Type=oneshot' 'RemainAfterExit=yes' "$UNIT_TEXT" '' '[Install]' 'WantedBy=multi-user.target'
}
same() {
  if [ -z "$2" ]; then [ ! -e "$1" ]; else [ -f "$1" ] && [ ! -L "$1" ] && [ "$($3)" = "$(cat "$1")" ]; fi
}
state_file() { printf '%s\\n' "$STATE_TEXT"; }
claim_holds() {
  if [ -z "$APP" ]; then [ -z "$(ls -A "$DIR/apps" 2>/dev/null)" ]
  else same "$DIR/apps/$APP" "$TUNING" own_wishes; fi
}`;

const settingsText = (settings: DesiredTuning | undefined): string =>
  HOST_TUNING_KEYS.flatMap((key) => {
    const value = settings?.[key];
    return value === undefined ? [] : [`${key}=${value}`];
  }).join(" ");

const ParamsSchema = z.strictObject({
  /** The app whose wishes these are; `""` for an undo, which takes away every app's. */
  app: z.union([AppNameSchema, z.literal("")]),
  tuning: z.string().refine((text) => {
    if (text === "") return true;
    return text.split(" ").every((wish) => {
      const [key = "", value = "", ...rest] = wish.split("=");
      return isKey(key) && VALUE.test(value) && rest.length === 0;
    });
  }, "is not a list of settings"),
});

/** True for a `sysctl` step that tunes the server; the others raise what a service needs. */
export function isTuningStep(step: Pick<HostStep, "id" | "params">): boolean {
  return step.id === "sysctl" && step.params.tuning !== undefined;
}

/** What the app asks for in a tuning step ({@link isTuningStep}); none in one that takes it back. */
export function tuningWishes(step: Pick<HostStep, "params">): DesiredTuning | undefined {
  const { tuning } = ParamsSchema.parse(step.params);
  if (tuning === "") return undefined;
  return DesiredTuningSchema.parse(
    Object.fromEntries(tuning.split(" ").map((wish) => wish.split("="))),
  );
}

/** The fixed scripts of a `sysctl` step that tunes the server ({@link isTuningStep}). */
export function tuningStepScripts(step: HostStep): StepScripts {
  const parsed = ParamsSchema.safeParse(step.params);
  if (!parsed.success) {
    throw new OpsCrewError("INVALID_INPUT", 'The host plan\'s "sysctl" step is invalid.');
  }
  const { app, tuning } = parsed.data;
  const params = {
    APP: app,
    TUNING: tuning,
    DIR: TUNING_DIR,
    SYSCTL_FILE: TUNING_SYSCTL_FILE,
    MODULES_FILE: TUNING_MODULES_FILE,
    UNIT_FILE: TUNING_UNIT_PATH,
    UNIT: TUNING_UNIT,
    HEAD: HEADER.trimEnd(),
    NEWER: NEWER_WORDS,
    OWN_LINE: OWN_LINE_WORDS,
  };
  const functions = `OUTCOME='${OUTCOME_AWK}'\n${COMPUTE_FUNCTIONS}
holds() {
  claim_holds || return 1
  if printf '%s\\n' "$OUT" | grep -qE '^(clash|absent|write) '; then return 1; fi
  same "$DIR/state" "$STATE_TEXT" state_file || return 1
  same "$SYSCTL_FILE" "$SYSCTL_TEXT" sysctl_file || return 1
  same "$MODULES_FILE" "$MODULES_TEXT" modules_file || return 1
  same "$UNIT_FILE" "$UNIT_TEXT" unit_file || return 1
  [ -z "$UNIT_TEXT" ] || systemctl is-enabled "$UNIT" >/dev/null 2>&1
}`;
  return {
    keepsOwnRecord: true,
    check: buildScript(
      "tuning.check",
      params,
      `${functions}
compute
if [ -z "$(unknown)" ] && holds; then echo state=in-place; else echo state=change; fi`,
      { tolerant: true },
    ),
    apply: buildScript(
      "tuning.apply",
      params,
      `trap '' HUP PIPE
${APT_FUNCTIONS}
${SET_FUNCTION}
${functions}
# Two apps' plans at the same time take turns.
exec 9>'${TUNING_LOCK}'
flock -w 60 9 || fail 'Another OpsCrew command is tuning this server. Try again in a minute.'
newer=$(unknown | sed '$!s/$/,/' | tr '\\n' ' ')
case "$newer" in *" in $SYSCTL_FILE, "* | *" in $SYSCTL_FILE "*) ;; *) OWN_LINE='' ;; esac
[ -z "$newer" ] || fail "$NEWER\${newer% }. OpsCrew changed nothing of it. Update OpsCrew, then run the command again.$OWN_LINE"
compute
printf '%s\\n' "$OUT" | while read -r kind key one two; do
  case "$kind" in
    clash) fail "The apps $one and $two want different values for $key on this server, so OpsCrew changed nothing." ;;
    absent) fail "This server has no $key that OpsCrew could change and put back, so it changed nothing." ;;
  esac
done
install -d -m 0700 '${OPSCREW_DIR}' "$DIR" "$DIR/apps"
put() {
  if [ -n "$2" ]; then "$3" | write_file "$1" "$4"; else rm -f "$1"; fi
}
# Each value from before is written down first, and kept until it is back.
if [ -f "$DIR/state" ]; then past=$(cat "$DIR/state"); else past=''; fi
new=$STATE_TEXT
STATE_TEXT=$({ printf '%s\\n' "$new"; printf '%s\\n' "$past"; } | awk 'NF && !seen[$1]++')
put "$DIR/state" "$STATE_TEXT" state_file 0600
if [ -z "$APP" ]; then rm -f "$DIR/apps"/*; else put "$DIR/apps/$APP" "$TUNING" own_wishes 0600; fi
install -d -m 0755 "$(dirname "$SYSCTL_FILE")" "$(dirname "$MODULES_FILE")"
put "$SYSCTL_FILE" "$SYSCTL_TEXT" sysctl_file 0644
put "$MODULES_FILE" "$MODULES_TEXT" modules_file 0644
if [ -n "$UNIT_TEXT" ]; then
  put "$UNIT_FILE" "$UNIT_TEXT" unit_file 0644
  systemctl daemon-reload
  systemctl enable "$UNIT" >/dev/null 2>&1
elif [ -e "$UNIT_FILE" ]; then
  systemctl disable "$UNIT" >/dev/null 2>&1 || true
  rm -f "$UNIT_FILE"
  systemctl daemon-reload
fi
printf '%s\\n' "$OUT" | while read -r kind key one two by; do
  case "$kind$by" in
    write) set_live "$key" "$one" || fail "The kernel did not take $key = $one. Take that setting out of tuning in opscrew/plan.yaml and run the command again: OpsCrew then puts back what was there." ;;
    leftfile) echo "opscrew.note=$key stays $one: a sysctl file that isn't OpsCrew's sets it at every start. Before OpsCrew it was $two." ;;
    left-) echo "opscrew.note=$key is $one now, and OpsCrew did not set that: someone changed it since, so it stays. Before OpsCrew it was $two. To keep $one after a restart too, set it in a file of your own in /etc/sysctl.d." ;;
  esac
done
STATE_TEXT=$new
put "$DIR/state" "$STATE_TEXT" state_file 0600
rmdir "$DIR/apps" "$DIR" 2>/dev/null || true`,
    ),
    verify: buildScript(
      "tuning.verify",
      params,
      `${FAIL_FUNCTION}
${functions}
compute
holds || fail 'The kernel settings are not in effect after the change.' 5`,
      { tolerant: true },
    ),
    doing: "tuning the server's kernel settings",
    timeoutMs: 120_000,
  };
}

// ---------------------------------------------------------------------------------------------
// The plan

/** What stops every change of the server's tuning: something a newer OpsCrew left there. */
export function tuningNewer(
  facts: TuningFacts | undefined,
): { message: string; hint: string } | undefined {
  if (facts?.unknown === undefined) return undefined;
  const ownLine = facts.unknown.some((what) => what.endsWith(` in ${TUNING_SYSCTL_FILE}`));
  return {
    message: `${NEWER_WORDS}${listText(facts.unknown)}. This version could lose the values from before it, so it changes nothing of the server's tuning.`,
    hint: `Update OpsCrew, then run the command again.${ownLine ? OWN_LINE_WORDS : ""}`,
  };
}

const changed = (change: TuningChange): boolean =>
  change.outcome === "set" ||
  (change.outcome === "back" && change.live !== "" && change.live !== change.before);

/** `vm.swappiness from 60 to 10`. */
function changeText({ key, live, before, want, outcome }: TuningChange): string {
  return `${key} from ${live} ${outcome === "back" ? "back " : ""}to ${outcome === "back" ? before : want}`;
}

/** The setting and the value that stays though the plan or the undo would have changed it. */
function ownerText({ key, live, before, want, outcome, file }: TuningChange): string {
  if (file !== undefined) {
    return `${file} sets ${key} to ${live} at every start, so it stays (before OpsCrew it was ${before}).`;
  }
  return outcome === "left"
    ? `${key} is ${live}, which OpsCrew did not set: someone changed it since, so it stays (before OpsCrew it was ${before}).`
    : `${key} is ${live}, which is neither the usual value nor one OpsCrew set, so it is the owner's and stays; the plan asks for ${want}.`;
}

function findingOf(change: TuningChange, app: string): HostFinding | undefined {
  const { key, want, other } = change;
  if (change.outcome === "clash") {
    return {
      code: "tuning-clash",
      message: `The setting ${key} is the whole server's, and the apps on it want different values: "${app}" ${want}, "${other?.app}" ${other?.value}.`,
      hint: "Agree on one value in `tuning` of both apps' opscrew/plan.yaml, or take it out of one, then run the command again.",
    };
  }
  if (change.outcome === "absent") {
    return {
      code: "tuning-absent",
      message: `This server has no setting ${key} that OpsCrew could change. A virtual server often leaves it to its host.`,
      hint: `Take ${key} out of \`tuning\` in opscrew/plan.yaml, then run the command again.`,
    };
  }
  if (change.outcome === "mixed") {
    return {
      code: "tuning-mixed",
      message: `The CPUs of this server have different governors, which OpsCrew could not put back later, so it doesn't change them.`,
      hint: `Give every CPU the same governor, or take ${key} out of \`tuning\` in opscrew/plan.yaml, then run the command again.`,
    };
  }
  return undefined;
}

/** The settings OpsCrew's file holds, or would. */
const heldNow = ({ outcome }: Pick<TuningChange, "outcome">): boolean =>
  outcome === "set" || outcome === "kept";

/** What another sysctl file sets after OpsCrew's, so that the plan's value ends with a restart. */
function overruled(facts: TuningFacts, outcome: TuningOutcome): string[] {
  return outcome.changes.filter(heldNow).flatMap(({ key, want = "" }) => {
    const file = facts.others?.find((other) => other.key === key && other.when === "later");
    return file === undefined || does(key, file.value, want)
      ? []
      : [
          `${file.file} sets ${key} to ${file.value} at every start, after OpsCrew's file, so ${want} holds only until the next restart. Take that line out of it to keep ${want}.`,
        ];
  });
}

/** Folders whose files come with the system's packages; the others hold the owner's. */
const PACKAGED = /^\/(usr\/)?lib\//;

/** The owner's sysctl files that OpsCrew's own one overrules, or leaves the setting to. */
function besides(facts: TuningFacts, outcome: TuningOutcome): string[] {
  return outcome.changes.filter(heldNow).flatMap(({ key, want = "" }) => {
    const file = filed(facts, key);
    if (file === undefined) return [];
    if (does(key, file.value, want)) {
      return [
        `${file.file} sets ${key} to ${file.value} at every start, so OpsCrew leaves it out of its own file.`,
      ];
    }
    return file.when === "later" || PACKAGED.test(file.file)
      ? []
      : [
          `${file.file} sets ${key} to ${file.value}, and OpsCrew's file is read after it, so ${want} holds.`,
        ];
  });
}

/** What `verify` says of the server's other sysctl files while everything is as the plan says. */
export function tuningNotes(
  facts: TuningFacts,
  app: string,
  desired: DesiredTuning | undefined,
): string[] {
  return besides(facts, tuningOutcome(facts, app, desired));
}

const hashOf = (text: string | null): string | null => (text === null ? null : sha256Hex(text));

/** True when the server's files and values are as `outcome` says, and `app`'s wishes `desired`. */
function inPlace(
  facts: TuningFacts,
  outcome: TuningOutcome,
  app: string | null,
  desired: DesiredTuning | undefined,
): boolean {
  const state = facts.state.map((entry) => `${entry.key} ${entry.before} ${entry.set.join(",")}\n`);
  const wishes = facts.apps.find((entry) => entry.app === app)?.settings;
  return (
    !outcome.changes.some(changed) &&
    state.join("") === outcome.texts.state &&
    facts.files.sysctl === hashOf(outcome.texts.sysctl) &&
    facts.files.modules === hashOf(outcome.texts.modules) &&
    facts.files.unit === hashOf(outcome.texts.unit) &&
    (outcome.texts.unit === null || facts.enabled) &&
    (app === null
      ? facts.apps.length === 0
      : settingsText(wishes as DesiredTuning | undefined) === settingsText(desired))
  );
}

/** Settings OpsCrew changed that no app asks for: a removal that was cut off left them. */
function orphans(facts: TuningFacts): boolean {
  return facts.state.some(
    ({ key }) => !facts.apps.some((entry) => entry.settings[key] !== undefined),
  );
}

/**
 * The step that gives the server the settings `app` asks for (`desired`), or, with none, takes its
 * wishes away and puts back what no other app asks for. Undefined when there is nothing of the
 * app's: a plan without `tuning` keeps its hash.
 */
export function tuningStep(
  facts: TuningFacts | undefined,
  app: string,
  desired: DesiredTuning | undefined,
): { step: HostStep; findings: HostFinding[] } | undefined {
  const asks = desired !== undefined && Object.keys(desired).length > 0;
  if (!asks) {
    const has = facts?.apps.some((entry) => entry.app === app) === true;
    if (facts === undefined || !(has || orphans(facts))) return undefined;
    // What another app's removal left is the newer version's to end, and no reason to stop this app.
    if (!has && facts.unknown !== undefined) return undefined;
    const step = removalStep(facts, app, "app");
    const newer = newerFinding(facts);
    return newer === undefined ? { step, findings: [] } : blockedStep(step, [newer]);
  }
  const params = { app, tuning: settingsText(DesiredTuningSchema.parse(desired)) };
  const base = { id: "sysctl" as const, scope: "shared" as const, params };
  if (facts === undefined) {
    return {
      step: { ...base, title: "Tune the server", state: "blocked", reason: "See the findings." },
      findings: [
        {
          code: "tuning-unread",
          message: "OpsCrew could not read the server's kernel settings, so it changes none.",
          hint: "Run the command again.",
        },
      ],
    };
  }
  const outcome = tuningOutcome(facts, app, desired);
  const newer = newerFinding(facts);
  const findings =
    newer === undefined
      ? outcome.changes.flatMap((change) => findingOf(change, app) ?? [])
      : [newer];
  const doing = outcome.changes.filter(changed);
  const title =
    doing.length === 0
      ? "Tune the server's kernel settings"
      : `Tune the server: ${listText(doing.map(changeText))}`;
  if (findings.length > 0) {
    return { step: { ...base, title, state: "blocked", reason: "See the findings." }, findings };
  }
  const notes = [
    ...outcome.changes.flatMap((change) =>
      change.outcome === "owner"
        ? [ownerText(change)]
        : change.outcome === "enough" && change.live !== change.want
          ? [
              `${change.key} is already ${change.live}, which is more than the plan's ${change.want}, and stays.`,
            ]
          : [],
    ),
    ...overruled(facts, outcome),
    ...besides(facts, outcome),
  ];
  if (inPlace(facts, outcome, app, desired)) {
    const reason = ["Already as the plan says.", ...notes].join(" ");
    return { step: { ...base, title, state: "in-place", reason }, findings };
  }
  const reason = [
    "These settings are the whole server's, so everything on it gets them.",
    `OpsCrew keeps the values from before in ${TUNING_DIR} and puts them back when no app asks for them any more. They stay after a restart.`,
    ...notes,
  ].join(" ");
  return { step: { ...base, title, state: "change", reason }, findings };
}

function newerFinding(facts: TuningFacts): HostFinding | undefined {
  const newer = tuningNewer(facts);
  return newer === undefined ? undefined : { code: "tuning-newer", ...newer };
}

const blockedStep = (step: HostStep, findings: HostFinding[]) => ({
  step: { ...step, state: "blocked" as const, reason: "See the findings." },
  findings,
});

/**
 * The step of the app's removal from the server. What a newer OpsCrew left there doesn't stop the
 * removal: the tuning then stays, wishes and all. The step says only that: how to finish depends on
 * whether the plan still points at this server, which its callers know.
 */
export function tuningTeardownStep(
  facts: TuningFacts | undefined,
  app: string,
): HostStep | undefined {
  const planned = tuningStep(facts, app, undefined);
  const newer = tuningNewer(facts);
  if (planned === undefined || newer === undefined) return planned?.step;
  return {
    ...planned.step,
    title: "Leave the server's tuning as it is",
    state: "in-place",
    reason: `${newer.message} The app itself is removed.`,
    params: { ...planned.step.params, keep: true },
  };
}

/** Takes away `app`'s wishes (`null`: every app's) and puts back what none asks for any more. */
function removalStep(facts: TuningFacts, app: string | null, scope: HostStep["scope"]): HostStep {
  const { changes } = tuningOutcome(facts, app, undefined);
  const back = changes.filter(changed);
  const left = changes.filter((change) => change.outcome === "left");
  const stays = changes.filter((change) => change.want !== undefined && !changed(change));
  const tcp = back.some(({ key }) => key === "net.ipv4.tcp_congestion_control");
  const queue = back.some(({ key }) => key === "net.core.default_qdisc");
  return {
    id: "sysctl",
    title:
      back.length === 0
        ? `Remove ${app === null ? "OpsCrew's tuning of the server" : `the tuning "${app}" asked for`}`
        : `Undo the server's tuning: ${listText(back.map(changeText))}`,
    state: "change",
    scope,
    reason: [
      ...left.map(ownerText),
      ...(stays.length === 0
        ? []
        : [
            `${listText(stays.map((change) => change.key))} ${stays.length === 1 ? "stays" : "stay"} as ${stays.length === 1 ? "it is" : "they are"}: another app on the server asks for ${stays.length === 1 ? "it" : "them"}.`,
          ]),
      ...(left.length + stays.length === 0
        ? ["The settings are again what they were before OpsCrew."]
        : []),
      ...(tcp ? ["A container that runs keeps the old TCP setting until it restarts."] : []),
      ...(queue ? ["The network card keeps its packet scheduler until the server restarts."] : []),
    ].join(" "),
    params: { app: app ?? "", tuning: "" },
  };
}

/** The step that undoes all of OpsCrew's tuning; undefined when there is none. */
export function tuningUndoStep(
  facts: TuningFacts | undefined,
): { step: HostStep; findings: HostFinding[] } | undefined {
  if (facts === undefined) return undefined;
  const { sysctl, modules, unit } = facts.files;
  const any =
    facts.apps.length + facts.state.length > 0 ||
    [sysctl, modules, unit].some((file) => file) ||
    // The undo's last step removes the whole folder, so what a newer version left there stops it.
    facts.unknown !== undefined;
  if (!any) return undefined;
  const step = removalStep(facts, null, "shared");
  const newer = newerFinding(facts);
  return newer === undefined ? { step, findings: [] } : blockedStep(step, [newer]);
}

/**
 * The host plan that only tunes the server, for one OpsCrew created: its setup is its first
 * start's, so it has no other host plan. Undefined when the app asks for nothing there and has
 * nothing there.
 */
export function planTuning(
  facts: TuningFacts,
  app: string,
  desired: DesiredTuning | undefined,
): HostPlan | undefined {
  const planned = tuningStep(facts, AppNameSchema.parse(app), desired);
  if (planned === undefined) return undefined;
  return {
    schemaVersion: HOST_PLAN_SCHEMA_VERSION,
    purpose: "setup",
    app,
    steps: [planned.step],
    findings: planned.findings,
  };
}

/** What differs from the plan on the server, one sentence each ({@link tuningStep}'s settings). */
export function tuningDifferences(
  facts: TuningFacts,
  app: string,
  desired: DesiredTuning | undefined,
): { detail: string; restored: boolean; fix?: string }[] {
  const newer = tuningNewer(facts);
  if (newer !== undefined) return [{ detail: newer.message, restored: false, fix: newer.hint }];
  const outcome = tuningOutcome(facts, app, desired);
  const found = outcome.changes.flatMap((change): ReturnType<typeof tuningDifferences> => {
    const { key, live, want } = change;
    switch (change.outcome) {
      case "set":
      case "back":
        if (!changed(change)) return [];
        return [
          {
            detail:
              want === undefined
                ? `${key} is ${live}, and no app asks for it any more; before OpsCrew it was ${change.before}.`
                : `${key} is ${live}, and the plan asks for ${want}.`,
            restored: true,
          },
        ];
      case "owner":
        return [{ detail: ownerText(change), restored: false }];
      case "clash":
      case "absent":
      case "mixed":
        return [{ detail: findingOf(change, app)?.message ?? key, restored: false }];
      default:
        return [];
    }
  });
  for (const detail of overruled(facts, outcome)) {
    found.push({
      detail,
      restored: false,
      fix: "Take the line out of that file, or change `tuning` in opscrew/plan.yaml.",
    });
  }
  if (found.length > 0 || inPlace(facts, outcome, app, desired)) return found;
  // OpsCrew's own line for a setting the owner has raised since, in a file or by hand.
  const own = outcome.changes.filter(
    ({ key, live, before, want = "", outcome: kind }) =>
      facts.state.some((entry) => entry.key === key) &&
      ((kind === "enough" && live !== before) ||
        (heldNow({ outcome: kind }) && does(key, filed(facts, key)?.value, want))),
  );
  const { sysctl } = facts.files;
  if (own.length > 0 && sysctl !== null && sysctl !== hashOf(outcome.texts.sysctl)) {
    return own.map(({ key, live, want = "" }) => {
      const file = filed(facts, key);
      const theirs =
        file !== undefined && does(key, file.value, want)
          ? `${file.file} sets ${key} to ${file.value}`
          : `${key} is ${live}, which someone set since`;
      return {
        detail: `${theirs}, and OpsCrew's own file (${TUNING_SYSCTL_FILE}) can lower it to ${want} at the next start.`,
        restored: true,
      };
    });
  }
  return [
    {
      detail: `OpsCrew's files that keep the settings after a restart are missing or changed (${TUNING_SYSCTL_FILE}, ${TUNING_MODULES_FILE}, ${TUNING_UNIT_PATH} or ${TUNING_DIR}).`,
      restored: true,
    },
  ];
}
