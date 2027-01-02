// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell, not JavaScript templates.
/**
 * Signed releases on an app's server (`environment.signedReleases`, feature 123, ADR 0048): the look at
 * what is installed and at who can get on the server, and the host plans that install, change and remove
 * the program, each approved by its hash. What is installed is the caller's text, and the plan holds all
 * of it, so the hash covers each line. Nothing in it is secret: the one private key, which reads the
 * repository, is made on the server and never leaves it.
 *
 * The number of the last release is taken away first and written last, and without it the program releases
 * nothing. So a first installation that stops anywhere leaves a program that does nothing.
 */
import type { RemoteExec } from "@opscrew/contracts";
import { listText, OpsCrewError, sha256Hex } from "@opscrew/core";
import { z } from "zod";
import { keyFingerprint } from "./addons";
import { APPS_DIR, RUNNERS_DIR } from "./constants";
import { linesOf } from "./parse";
import { probePrivilege, readAsRoot, readFailure } from "./privilege";
import { buildScript, FAIL_FUNCTION } from "./shell";
import type { StepScripts } from "./steps";
import {
  AppNameSchema,
  HOST_PLAN_SCHEMA_VERSION,
  type HostFinding,
  type HostPlan,
  type HostStep,
} from "./types";

/** Where the program is, one for every app on the server. */
export const SIGNED_RELEASES_PROGRAM = "/usr/local/sbin/opscrew-signed-release";
/** Root's folder (0700) with a folder for each app: what its approved plan says. */
export const SIGNED_RELEASES_DIR = "/etc/opscrew/releases";
/** The program's folder with a folder for each app: the record of its releases. */
export const SIGNED_RELEASES_STATE = "/var/lib/opscrew/releases";
/** In the app's folder, the deploy user's: what releases need there. */
export const SIGNED_RELEASES_HOME = ".opscrew-release";
const UNIT = "opscrew-signed-release@";

/** The texts a plan installs. */
export interface SignedReleaseTexts {
  program: string;
  service: string;
  timer: string;
  allowedSigners: string;
  knownHosts: string;
  settings: string;
  /** The public build values, a line `NAME=value` for each; empty without one. */
  buildValues: string;
}

const TEXT_NAMES = [
  "program",
  "service",
  "timer",
  "allowedSigners",
  "knownHosts",
  "settings",
  "buildValues",
] as const satisfies readonly (keyof SignedReleaseTexts)[];
type TextName = (typeof TEXT_NAMES)[number];

/** The files of root's folder whose text the look reads too, each by its name there. */
const APPROVED_FILES = {
  allowedSigners: "allowed_signers",
  knownHosts: "known_hosts",
  settings: "settings",
} as const satisfies Partial<Record<TextName, string>>;
type ApprovedText = keyof typeof APPROVED_FILES;
const APPROVED_TEXTS = Object.keys(APPROVED_FILES) as ApprovedText[];

/** The oldest Git that checks an SSH signature against a list of keys, and the OpenSSH that it needs. */
const MIN_GIT = [2, 34] as const;
const MIN_SSH = [8, 2] as const;
/** More than a clock that is synchronised is ever off. */
const MAX_CLOCK_SECONDS = 120;
/** Far below the highest number a tag can have, so that a thief's high one never ends the releases. */
const MAX_NUMBER = 900_000_000;

const DEPLOYMENT_RE = /^[a-z0-9]{16,64}$/;
const FINGERPRINT_RE = /^SHA256:[A-Za-z0-9+/]{43}$/;
const PUBLIC_KEY_RE = /^ssh-ed25519 [A-Za-z0-9+/]+={0,2}$/;

/** A key that opens a login on the server. */
export interface ServerLoginKey {
  user: string;
  /** `limited`: it can only run one fixed command. */
  kind: "open" | "limited";
  /** Absent for a line OpsCrew couldn't read. */
  fingerprint?: string;
}

/** What {@link readSignedReleases} found. */
export interface SignedReleasesLook {
  /** Anything of the app's signed releases is there. */
  installed: boolean;
  /** The SHA-256 of each text there; a file that is missing, or that others could change, has none. */
  sums: Partial<Record<TextName, string>>;
  /**
   * The approved texts there, as they are: a change of the keys goes by these, so that it needs nothing
   * of the Git host's.
   */
  texts: Partial<Record<ApprovedText, string>>;
  /** The id in the settings there. */
  deployment?: string;
  /** The last number tried; `broken` when its file is missing or has none. */
  number?: number | "broken";
  /** The public half of the key that reads the repository. */
  readKey?: string;
  /** The timer starts with the server, and waits now. */
  timer: boolean;
  /** Somebody added settings to OpsCrew's units. */
  unitsChanged: boolean;
  /** A signed release is under way. */
  releasing: boolean;
  /** The programs of a release that the server doesn't have. */
  missing: string[];
  git?: string;
  ssh?: string;
  /** Seconds the server's clock is ahead of this computer's; negative when it is behind. */
  clockAhead: number;
  /** Whether the server keeps its clock right by itself; absent when it doesn't say. */
  clockSynchronized?: boolean;
  /** The runners there, of any Git host, each in words. */
  runners: string[];
  logins: ServerLoginKey[];
  /** SSH asks something else than files for keys, or trusts a certificate authority. */
  otherLogins: string[];
  /** The hash of who can get on the server, which the apply compares. */
  ways: string;
}

/**
 * The names of the programs and services that take jobs from a Git host or a CI service, and of their
 * images. OpsCrew's own runners are found by their folder too.
 */
const RUNNER_NAMES =
  "^(Runner[.]Listener|Agent[.]Listener|actions[.]runner[.].*|vsts[.]agent[.].*|opscrew-runner-.*|gitlab-runner.*|forgejo-runner.*|gitea-runner.*|act_runner.*|act-runner.*|buildkite-agent.*|circleci-.*)$";
const RUNNER_IMAGES =
  "(act_runner|act-runner|gitlab-runner|forgejo-runner|forgejo/runner|gitea/runner|github-runner|actions-runner|bitbucket-pipelines-runner|pipelines-agent|buildkite/agent|circleci/runner)";

const VARIABLES = (app: string) => ({
  APP: app,
  PROGRAM: SIGNED_RELEASES_PROGRAM,
  APPROVED: `${SIGNED_RELEASES_DIR}/${app}`,
  STATE: `${SIGNED_RELEASES_STATE}/${app}`,
  HOME_DIR: `${APPS_DIR}/${app}/${SIGNED_RELEASES_HOME}`,
  SERVICE: `/etc/systemd/system/${UNIT}.service`,
  TIMER: `/etc/systemd/system/${UNIT}.timer`,
  UNIT,
  RUNNERS_DIR,
  RUNNER_NAMES,
  RUNNER_IMAGES,
});

/** Shell functions of the look, the check, the apply and the verify. */
const FUNCTIONS = `${FAIL_FUNCTION}
# sum_of PATH MODE: the SHA-256 of a file that is root's alone to change; nothing for any other.
sum_of() {
  if [ -f "$1" ] && [ ! -L "$1" ] && [ "$(stat -c '%U %a' "$1")" = "root $2" ]; then
    sha256sum < "$1" | cut -d ' ' -f 1
  fi
}
as_deploy() { (cd / && runuser -u deploy -- "$@"); }
values_sum() { as_deploy sha256sum "$HOME_DIR/build-values" 2>/dev/null | cut -d ' ' -f 1; }
read_key() { ssh-keygen -y -P '' -f "$APPROVED/read_key" 2>/dev/null < /dev/null | cut -d ' ' -f 1,2; }
number() { number=$(cat "$APPROVED/number" 2>/dev/null) || number=''; case "$number" in '' | *[!0-9]*) return 1 ;; esac; }
timer_on() {
  [ "$(systemctl is-enabled "$UNIT$APP.timer" 2>/dev/null)" = enabled ] && systemctl is-active --quiet "$UNIT$APP.timer"
}
drop_ins() { for d in "$SERVICE.d" "$TIMER.d" "/etc/systemd/system/$UNIT$APP.service.d" "/etc/systemd/system/$UNIT$APP.timer.d"; do if [ -e "$d" ]; then return 0; fi; done; return 1; }
here() { for f in "$APPROVED" "$STATE" "$HOME_DIR/build-values"; do if [ -e "$f" ]; then return 0; fi; done; return 1; }
# ways: who can get on this server, a sorted line for each runner and each key that opens a login.
ways() {
  {
    for d in "$RUNNERS_DIR"/*; do if [ -e "$d" ]; then echo "runner=in $d"; fi; done
    { systemctl list-units --all --plain --no-legend --type=service 2>/dev/null; systemctl list-unit-files --no-legend --type=service 2>/dev/null; } |
      awk '{ print $1 }' | grep -E "$RUNNER_NAMES" | sed 's/^/runner=the service /'
    ps -eo args= | awk '{ n = split($1, part, "/"); print part[n] }' | grep -E "$RUNNER_NAMES" | sed 's/^/runner=the program /'
    if command -v docker >/dev/null 2>&1; then
      docker ps -a --format '{{.Image}}' 2>/dev/null | grep -E "$RUNNER_IMAGES" | sed 's/^/runner=a container of /'
    fi
    settings=$(sshd -T 2>/dev/null || /usr/sbin/sshd -T 2>/dev/null) || settings=''
    echo "$settings" | sed -n -e '/ none$/d' -e 's/^authorizedkeyscommand \\(.*\\)$/other=\\1/p' -e 's/^trustedusercakeys \\(.*\\)$/other=\\1/p'
    files=$(echo "$settings" | sed -n 's/^authorizedkeysfile //p' | head -n 1)
    getent passwd | while IFS=: read -r user _ _ _ _ home _; do
      for file in \${files:-.ssh/authorized_keys .ssh/authorized_keys2}; do
        file=$(printf '%s' "$file" | sed -e "s|%h|$home|g" -e "s|%u|$user|g")
        case "$file" in none) continue ;; /*) ;; *) file="$home/$file" ;; esac
        [ -f "$file" ] || continue
        sed -e 's/^[[:space:]]*//' -e '/^#/d' -e '/^$/d' "$file" | while IFS= read -r line || [ -n "$line" ]; do
          print=$(printf '%s\\n' "$line" | ssh-keygen -lf - 2>/dev/null | awk '{ print $2; exit }')
          case "$line" in
            ssh-* | ecdsa-* | sk-*) kind=open ;;
            command=\\"* | *,command=\\"*) kind=limited ;;
            *) kind=open ;;
          esac
          echo "key=$user $kind \${print:--}"
        done
      done
    done
  } | tr -cd 'A-Za-z0-9._@:/=+ \\n-' | LC_ALL=C sort -u
}
ways_sum() { ways | sha256sum | cut -d ' ' -f 1; }
# gone: nothing of the app's is left, nor of the program when no other app needs it.
gone() {
  ! here && [ ! -e "/etc/systemd/system/timers.target.wants/$UNIT$APP.timer" ] && ! systemctl is-active --quiet "$UNIT$APP.timer" &&
    { [ -n "$(ls -A "$(dirname "$APPROVED")" 2>/dev/null)" ] || { [ ! -e "$PROGRAM" ] && [ ! -e "$SERVICE" ] && [ ! -e "$TIMER" ]; }; }
}`;

function lookScript(app: string): string {
  return buildScript(
    "signed-releases.look",
    VARIABLES(app),
    `${FUNCTIONS}
say() { if [ -n "$2" ]; then echo "$1=$2"; fi; }
if ! gone; then echo installed=yes; fi
say sum.program "$(sum_of "$PROGRAM" 755)"
say sum.service "$(sum_of "$SERVICE" 644)"
say sum.timer "$(sum_of "$TIMER" 644)"
${APPROVED_TEXTS.map(
  (name) => `sum=$(sum_of "$APPROVED/${APPROVED_FILES[name]}" 600)
if [ -n "$sum" ]; then
  echo "sum.${name}=$sum"
  echo "text.${name}=$(base64 < "$APPROVED/${APPROVED_FILES[name]}" | tr -d '\\n')"
fi`,
).join("\n")}
say sum.buildValues "$(values_sum)"
say deployment "$(sed -n 's/^deployment=//p' "$APPROVED/settings" 2>/dev/null)"
if number; then echo "number=$number"; elif [ -e "$APPROVED" ]; then echo number=broken; fi
say read-key "$(read_key)"
if timer_on; then echo timer=on; fi
if drop_ins; then echo units=changed; fi
if [ -e "$STATE/lock" ] && ! flock -n "$STATE/lock" true; then echo releasing=yes; fi
for tool in git ssh ssh-keygen flock runuser timeout awk sed; do
  command -v "$tool" >/dev/null 2>&1 || echo "missing=$tool"
done
say git "$(git --version 2>/dev/null | sed -n 's/^git version \\([0-9]*[.][0-9]*\\).*$/\\1/p')"
say ssh "$(ssh -V 2>&1 | sed -n 's/^OpenSSH_\\([0-9]*[.][0-9]*\\).*$/\\1/p')"
say clock "$(date +%s)"
say synchronized "$(timedatectl show -p NTPSynchronized --value 2>/dev/null)"
found=$(ways)
if [ -n "$found" ]; then echo "$found" | sed 's/^/way./'; fi
echo "ways=$(ways_sum)"`,
    { tolerant: true },
  );
}

const atLeast = (version: string | undefined, [major, minor]: readonly [number, number]) => {
  const [a = 0, b = 0] = (version ?? "").split(".").map(Number);
  return a > major || (a === major && b >= minor);
};

/** What the look printed; anything else than its own words counts as not there. */
export function parseSignedReleases(stdout: string, now: Date): SignedReleasesLook {
  const lines = linesOf(stdout);
  const all = (key: string) =>
    lines.filter((line) => line.startsWith(`${key}=`)).map((line) => line.slice(key.length + 1));
  const one = (key: string, form: RegExp) => all(key).find((value) => form.test(value));
  const sums: SignedReleasesLook["sums"] = {};
  for (const name of TEXT_NAMES) {
    const sum = one(`sum.${name}`, /^[0-9a-f]{64}$/);
    if (sum !== undefined) sums[name] = sum;
  }
  const texts: SignedReleasesLook["texts"] = {};
  for (const name of APPROVED_TEXTS) {
    const text = one(`text.${name}`, /^[A-Za-z0-9+/]+={0,2}$/);
    if (text !== undefined) texts[name] = Buffer.from(text, "base64").toString("utf8");
  }
  const clock = one("clock", /^\d{1,12}$/);
  const ways = one("ways", /^[0-9a-f]{64}$/);
  if (clock === undefined || ways === undefined) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      "OpsCrew couldn't read who can log in to the app's server. Nothing was changed.",
      { hint: "Check that the server answers, then run the command again." },
    );
  }
  const deployment = one("deployment", DEPLOYMENT_RE);
  const number = one("number", /^(?:broken|\d{1,9})$/);
  const readKey = one("read-key", PUBLIC_KEY_RE);
  const git = one("git", /^\d+\.\d+$/);
  const ssh = one("ssh", /^\d+\.\d+$/);
  const synchronized = one("synchronized", /^(?:yes|no)$/);
  return {
    installed: all("installed").length > 0,
    sums,
    texts,
    ...(deployment === undefined ? {} : { deployment }),
    ...(number === undefined ? {} : { number: number === "broken" ? number : Number(number) }),
    ...(readKey === undefined ? {} : { readKey }),
    timer: all("timer").length > 0,
    unitsChanged: all("units").length > 0,
    releasing: all("releasing").length > 0,
    missing: all("missing"),
    ...(git === undefined ? {} : { git }),
    ...(ssh === undefined ? {} : { ssh }),
    clockAhead: Number(clock) - Math.round(now.getTime() / 1000),
    ...(synchronized === undefined ? {} : { clockSynchronized: synchronized === "yes" }),
    runners: all("way.runner"),
    logins: all("way.key").map((text) => {
      const [user = "", kind, fingerprint = ""] = text.split(" ");
      return {
        user,
        kind: kind === "limited" ? "limited" : "open",
        ...(FINGERPRINT_RE.test(fingerprint) ? { fingerprint } : {}),
      };
    }),
    otherLogins: all("way.other"),
    ways,
  };
}

/** What the look and the steps can't do without. */
export interface SignedReleasesReach {
  /** The image through which a login in the docker group becomes root (`IMAGES.caddy.ref`). */
  rootImage?: string;
  /** This computer's clock, which the server's is compared with. */
  now?: () => Date;
}

/**
 * Looks, as root, at what is installed of the signed releases of `app`, and at who can get on the server;
 * changes nothing.
 * @throws OpsCrewError `PHASE_PRECONDITION` for a login that can't become root.
 */
export async function readSignedReleases(
  remote: RemoteExec,
  app: string,
  { rootImage, now = () => new Date() }: SignedReleasesReach = {},
): Promise<SignedReleasesLook> {
  AppNameSchema.parse(app);
  const privilege = await probePrivilege(remote);
  if (privilege === "sudo-password" || privilege === "none") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "OpsCrew can't become root on the app's server, so it can't look at the signed releases there or change them. Nothing was changed.",
      { hint: "Give the login passwordless sudo, then run the command again." },
    );
  }
  const unreachable = "OpsCrew couldn't look at the signed releases on the app's server.";
  const result = await readAsRoot(remote, privilege, rootImage, lookScript(app), unreachable);
  if (result.exitCode !== 0) {
    throw readFailure(result, unreachable, "Check that the server answers, then try again.");
  }
  return parseSignedReleases(result.stdout, now());
}

/**
 * Whether the server needs a new deployment id: it has none, or the number that keeps an old release from
 * being repeated is missing or used up. Every tag of before is then for another deployment.
 */
export const needsNewDeployment = ({ deployment, number }: SignedReleasesLook): boolean =>
  deployment === undefined || typeof number !== "number" || number > MAX_NUMBER;

/** Everything a plan of signed releases is made from. */
export interface DesiredSignedReleases {
  app: string;
  texts: SignedReleaseTexts;
  /** In the settings: the id there while {@link needsNewDeployment} says no, a new random one otherwise. */
  deployment: string;
  /** The keys that may sign, as the plan shows them. */
  keys: readonly { name: string; fingerprint: string; touch: boolean }[];
  /** The repository's SSH address and its host's key fingerprints. */
  repository: string;
  hostKeys: readonly string[];
  /** The deploy key that OpsCrew uses now, by its fingerprint: the only one that may open `deploy`. */
  deployKey: string;
  /** Deploy keys that a Git host had or could open: they may open nothing. */
  oldKeys: readonly string[];
}

/** Why the server isn't ready for signed releases, for a first installation. */
export function signedReleasesFindings(
  { app, deployKey, oldKeys }: Pick<DesiredSignedReleases, "app" | "deployKey" | "oldKeys">,
  look: SignedReleasesLook,
): HostFinding[] {
  const findings: HostFinding[] = [];
  const add = (code: string, message: string, hint: string) =>
    findings.push({ code, message, hint });
  if (look.runners.length > 0) {
    add(
      "signed-releases-runner",
      `The server has a runner (${listText(look.runners)}). A runner runs what its Git host says, so the host could get past the signatures.`,
      "Remove the runner from the server, with its folder and its service, then run the command again.",
    );
  }
  const old = look.logins.filter(({ fingerprint }) => oldKeys.includes(fingerprint ?? ""));
  if (old.length > 0) {
    add(
      "signed-releases-old-key",
      `The deploy key that the Git host had still opens the login ${listText([...new Set(old.map(({ user }) => user))])} (${listText([...new Set(old.map(({ fingerprint }) => fingerprint ?? ""))])}).`,
      "Take that key out of the login's authorized_keys on the server, then run the command again.",
    );
  }
  const strange = look.logins.filter(
    ({ user, kind, fingerprint }) =>
      user === "deploy" &&
      kind === "open" &&
      fingerprint !== deployKey &&
      !oldKeys.includes(fingerprint ?? ""),
  );
  if (strange.length > 0) {
    add(
      "signed-releases-other-key",
      `The login deploy, which is as good as root, also opens with ${strange.length === 1 ? "a key" : "keys"} that OpsCrew didn't put there (${listText(strange.map(({ fingerprint }) => fingerprint ?? "one that OpsCrew can't read"))}).`,
      `If a Git host has such a key, it could get past the signatures. Take out of /home/deploy/.ssh/authorized_keys every key but the one of ${app} (${deployKey}), then run the command again.`,
    );
  }
  const tools = [
    ...look.missing,
    ...(look.git !== undefined && !atLeast(look.git, MIN_GIT)
      ? [`git ${MIN_GIT.join(".")} (it has ${look.git})`]
      : []),
    ...(look.ssh !== undefined && !atLeast(look.ssh, MIN_SSH)
      ? [`OpenSSH ${MIN_SSH.join(".")} (it has ${look.ssh})`]
      : []),
  ];
  if (tools.length > 0) {
    add(
      "signed-releases-tools",
      `The server doesn't have ${listText(tools)}, which checking a signature needs.`,
      "Install it there (on Debian and Ubuntu: `apt-get install git openssh-client util-linux`; an older system needs an upgrade), then run the command again.",
    );
  }
  const off = Math.abs(look.clockAhead);
  if (off > MAX_CLOCK_SECONDS) {
    add(
      "signed-releases-clock",
      `The server's clock is ${off >= 7200 ? `${Math.round(off / 3600)} hours` : `${Math.round(off / 60)} minutes`} ${look.clockAhead > 0 ? "ahead of" : "behind"} this computer's. A release expires by the server's clock, so a wrong one could let an old release through or refuse a new one.`,
      "Set the wrong clock right: `timedatectl set-ntp true` on the server keeps it right from then on. Then run the command again.",
    );
  }
  return findings;
}

/** What the user should know besides, for a server that is ready. */
function notesOf(look: SignedReleasesLook): string[] {
  const others = [...new Set(look.logins.map(({ user }) => user))].filter((u) => u !== "deploy");
  const limited = look.logins.filter(({ kind, user }) => kind === "limited" && user === "deploy");
  return [
    ...(look.clockSynchronized === false
      ? [
          "The server doesn't keep its clock right by itself, and a release expires by that clock: turn it on with `timedatectl set-ntp true`.",
        ]
      : []),
    ...(others.length > 0
      ? [
          `Who else can log in there isn't asked for a signature: keys open ${listText(others.sort())}.`,
        ]
      : []),
    ...(limited.length > 0
      ? [`${limited.length} more of deploy's keys can only run one fixed command each.`]
      : []),
    ...(look.otherLogins.length > 0
      ? [
          `SSH there also takes keys from ${listText(look.otherLogins)}, where OpsCrew can't see who can log in.`,
        ]
      : []),
  ];
}

const sumsOf = (texts: SignedReleaseTexts): Record<TextName, string> =>
  Object.fromEntries(TEXT_NAMES.map((name) => [name, sha256Hex(texts[name])])) as Record<
    TextName,
    string
  >;

/** The keys that may release now, `<name> <fingerprint>` each, from the list on the server. */
export const installedSigners = ({ texts }: Pick<SignedReleasesLook, "texts">): string[] =>
  (texts.allowedSigners ?? "").split("\n").flatMap((line) => {
    const [name, , ...key] = line.split(" ");
    return key.length === 2 ? [`${name} ${keyFingerprint(key.join(" "))}`] : [];
  });

/** What each text is, for a plan that changes one that is installed. */
const TEXT_WORDS: Record<TextName, string> = {
  program: "the program",
  service: "its service",
  timer: "its timer",
  allowedSigners: "the keys that may sign",
  knownHosts: "the Git host's SSH keys",
  settings: "its settings",
  buildValues: "the public build values",
};

/**
 * What of the signed releases on the server isn't as these texts say, each as a few words: a change of
 * the files, the timer, the units or the read key. Empty when all is in place, and a text that is left
 * out isn't compared.
 */
export function signedReleasesDifferences(
  texts: Partial<SignedReleaseTexts>,
  look: SignedReleasesLook,
): string[] {
  const different = TEXT_NAMES.filter((name) => {
    const text = texts[name];
    if (text === undefined || look.sums[name] === sha256Hex(text)) return false;
    // A build without public values needs no file.
    return text !== "" || look.sums[name] !== undefined;
  });
  return [
    ...different.map((name) => TEXT_WORDS[name]),
    ...(look.timer ? [] : ["the timer, which doesn't run"]),
    ...(look.unitsChanged ? ["settings that somebody added to its units"] : []),
    ...(look.readKey === undefined ? ["the key that reads the repository, which is missing"] : []),
  ];
}

const ParamsSchema = z.strictObject({
  app: AppNameSchema,
  deployment: z.string().regex(DEPLOYMENT_RE),
  /** The id there when the plan was made; empty for none. */
  before: z.union([z.literal(""), z.string().regex(DEPLOYMENT_RE)]),
  /** A new deployment: the number starts at 0, and the server must be as the look found it. */
  fresh: z.boolean(),
  ways: z.string().regex(/^[0-9a-f]{64}$/),
  program: z.string().min(1),
  service: z.string().min(1),
  timer: z.string().min(1),
  allowedSigners: z.string().min(1),
  knownHosts: z.string().min(1),
  settings: z.string().min(1),
  buildValues: z.string(),
});
const RemovalSchema = z.strictObject({ app: AppNameSchema, remove: z.literal(true) });

const planOf = (app: string, step: HostStep, findings: HostFinding[] = []): HostPlan => ({
  schemaVersion: HOST_PLAN_SCHEMA_VERSION,
  purpose: "setup",
  app,
  findings,
  steps: [step],
});

/**
 * The host plan that installs the signed releases of an app, or brings what is installed in line with its
 * plan. A first installation, and every later one with a new deployment, is refused (by the plan's
 * findings) while the server shows a runner, a key that a Git host had, or a clock that is wrong. A change
 * of the keys never is, since a stolen key has to go at once; the plan then says what it found.
 */
export function planSignedReleases(
  desired: DesiredSignedReleases,
  look: SignedReleasesLook,
): HostPlan {
  const { app, texts, deployment, keys, repository, hostKeys } = desired;
  const fresh = needsNewDeployment(look);
  const sums = sumsOf(texts);
  const different = signedReleasesDifferences(texts, look);
  const inPlace = !fresh && different.length === 0;
  const findings = signedReleasesFindings(desired, look);
  const named = keys.map(({ name, fingerprint }) => `${name} ${fingerprint}`);
  const installed = installedSigners(look);
  const [added, removed] = [
    named.filter((key) => !installed.includes(key)),
    installed.filter((key) => !named.includes(key)),
  ];
  const values = texts.buildValues.split("\n").filter((line) => line !== "");
  const reason = [
    fresh
      ? look.installed
        ? `What is there can't go on safely${look.number === "broken" ? " (the number of its last release is gone)" : ""}, so it is set up anew: a release signed before this no longer counts.`
        : `A program of root's, ${SIGNED_RELEASES_PROGRAM}, looks each minute for a release tag and releases it when one of these keys signed it.`
      : `Changed on the server: ${listText(different)}. The versions that run stay.`,
    ...(fresh || added.length === 0 ? [] : [`From now on ${listText(added)} can release too.`]),
    ...(fresh || removed.length === 0
      ? []
      : [
          `${listText(removed)} can no longer release, nor can a tag that was signed with ${removed.length === 1 ? "it" : "them"} before.`,
        ]),
    `Keys that may release: ${keys.map(({ name, fingerprint, touch }) => `${name} ${fingerprint}${touch ? " (needs a touch)" : ""}`).join(", ")}. Whoever holds one, and can push a tag, can run any code on this server.`,
    `Repository: ${repository}, whose SSH host key must be ${hostKeys.join(" or ")}. The server makes its own key for it, which can only read.`,
    ...(values.length === 0
      ? []
      : [`Public build values that go to the server: ${values.join(", ")}.`]),
    `Deployment ${deployment}. Program SHA-256 ${sums.program}.`,
    ...(look.releasing && !fresh
      ? ["A signed release is under way; this doesn't stop it, whoever signed it."]
      : []),
    ...(fresh ? [] : findings.map(({ message, hint }) => `Not in order: ${message} ${hint}`)),
    ...notesOf(look),
  ].join("\n      ");
  const step: HostStep = {
    id: "signed-releases",
    title: fresh
      ? `Release what ${listText(keys.map(({ name }) => name))} ${keys.length === 1 ? "signs" : "sign"}: the server of ${app} then looks for signed release tags by itself`
      : `Bring the signed releases of ${app} in line with its plan`,
    state: inPlace ? "in-place" : "change",
    scope: "app",
    reason,
    params: {
      app,
      deployment,
      before: look.deployment ?? "",
      fresh,
      ways: look.ways,
      ...texts,
    },
  };
  return planOf(app, step, fresh ? findings : []);
}

/** The host plan that takes the signed releases of `app` off its server; the running version stays. */
export function planSignedReleasesRemoval(app: string, look: SignedReleasesLook): HostPlan {
  AppNameSchema.parse(app);
  return planOf(app, {
    id: "signed-releases",
    title: `Stop releasing what is signed: remove the program, its timer and its folders of ${app}`,
    state: look.installed ? "change" : "in-place",
    scope: "app",
    reason:
      "The server no longer looks for release tags, and its key for the repository and the record of its signed releases are deleted. The running version stays.",
    params: { app, remove: true },
  });
}

function parse<T extends z.ZodType>(step: HostStep, schema: T): z.output<T> {
  const parsed = schema.safeParse(step.params);
  if (!parsed.success) {
    throw new OpsCrewError("INVALID_INPUT", 'The host plan\'s "signed-releases" step is invalid.');
  }
  return parsed.data;
}

const MINUTE = 60_000;

/** Waits for the program to end, and keeps it from starting until this script ends. */
const HOLD = `if [ -d "$STATE" ]; then
  exec 9>> "$STATE/lock"
  flock -w 10 9 || fail "a signed release is under way, so nothing was changed: wait until it ends, then run the command again"
fi`;

/** The check, apply and verify scripts of the `signed-releases` step, all root's. */
export function signedReleasesStepScripts(step: HostStep): StepScripts {
  if (step.params.remove === true) return removalScripts(parse(step, RemovalSchema).app);
  const { app, deployment, before, fresh, ways, ...texts } = parse(step, ParamsSchema);
  const sums = sumsOf(texts);
  const params = {
    ...VARIABLES(app),
    DEPLOYMENT: deployment,
    BEFORE: before,
    FRESH: fresh ? "yes" : "",
    WAYS: ways,
    PROGRAM_SUM: sums.program,
    SERVICE_SUM: sums.service,
    TIMER_SUM: sums.timer,
    SIGNERS_SUM: sums.allowedSigners,
    HOSTS_SUM: sums.knownHosts,
    SETTINGS_SUM: sums.settings,
    VALUES_SUM: sums.buildValues,
  };
  const installed = `installed() {
  [ "$(sum_of "$PROGRAM" 755)" = "$PROGRAM_SUM" ] && [ "$(sum_of "$SERVICE" 644)" = "$SERVICE_SUM" ] &&
    [ "$(sum_of "$TIMER" 644)" = "$TIMER_SUM" ] && [ "$(sum_of "$APPROVED/allowed_signers" 600)" = "$SIGNERS_SUM" ] &&
    [ "$(sum_of "$APPROVED/known_hosts" 600)" = "$HOSTS_SUM" ] && [ "$(sum_of "$APPROVED/settings" 600)" = "$SETTINGS_SUM" ] &&
    [ "$(stat -c '%U %a' "$APPROVED")" = "root 700" ] && [ "$(stat -c '%U %a' "$STATE")" = "root 755" ] &&
    [ "$(values_sum)" = "$VALUES_SUM" ] && [ -n "$(read_key)" ] && number && ! drop_ins && timer_on
}`;
  return {
    check: buildScript(
      "signed-releases.check",
      params,
      `${FUNCTIONS}
${installed}
if installed; then echo state=in-place; else echo state=change; fi`,
    ),
    apply: buildScript(
      "signed-releases.apply",
      params,
      `umask 077
trap '' HUP
${FUNCTIONS}
${installed}
for name in program service timer signers hosts settings values; do
  data=''
  # A line cut off by a lost connection has no end, and read says so.
  IFS= read -r data || fail "the files didn't arrive as planned, so nothing was changed"
  eval "text_$name=\\$data"
done
# put PATH MODE TEXT: writes the file beside its place and moves it there in one step.
put() {
  tmp=$(mktemp "$(dirname "$1")/.opscrew.XXXXXX")
  printf '%s' "$3" | base64 -d > "$tmp"
  chmod "$2" "$tmp"
  mv -f "$tmp" "$1"
}
getent passwd deploy >/dev/null || fail "the login deploy isn't there"
[ -d "$(dirname "$HOME_DIR")" ] || fail "the app's folder isn't there"
now=$(sed -n 's/^deployment=//p' "$APPROVED/settings" 2>/dev/null || true)
[ "$now" = "$BEFORE" ] || [ "$now" = "$DEPLOYMENT" ] ||
  fail "the signed releases on the server changed since this plan was made, so nothing was changed"
if [ -n "$FRESH" ]; then
  [ "$(ways_sum)" = "$WAYS" ] ||
    fail "who can get on the server changed since this plan was made (a runner or an SSH key), so nothing was changed"
  ${HOLD.replaceAll("\n", "\n  ")}
  # From here until the last line below the program releases nothing.
  rm -f "$APPROVED/number" "$STATE/refused"
fi
install -d -m 755 /etc/opscrew /var/lib/opscrew "$(dirname "$STATE")" "$STATE"
install -d -m 700 "$(dirname "$APPROVED")" "$APPROVED"
put "$APPROVED/known_hosts" 600 "$text_hosts"
put "$APPROVED/settings" 600 "$text_settings"
put "$APPROVED/allowed_signers" 600 "$text_signers"
if [ -z "$(read_key)" ]; then
  rm -f "$APPROVED/read_key" "$APPROVED/read_key.pub"
  ssh-keygen -q -t ed25519 -N '' -C "opscrew-read-$APP" -f "$APPROVED/read_key" < /dev/null
fi
printf '%s' "$text_values" | base64 -d | as_deploy sh -c 'umask 077
mkdir -p "$1" && cat > "$1/build-values.new" && mv -f "$1/build-values.new" "$1/build-values"' sh "$HOME_DIR"
put "$PROGRAM" 755 "$text_program"
rm -rf "$SERVICE.d" "$TIMER.d" "/etc/systemd/system/$UNIT$APP.service.d" "/etc/systemd/system/$UNIT$APP.timer.d"
put "$SERVICE" 644 "$text_service"
if [ "$(sum_of "$TIMER" 644)" != "$TIMER_SUM" ]; then
  put "$TIMER" 644 "$text_timer"
  systemctl daemon-reload
  systemctl try-restart "$UNIT$APP.timer"
fi
# The program reads the number, so this waits for the disk.
sync
if [ -n "$FRESH" ]; then
  echo 0 > "$APPROVED/number.new"
  mv -f "$APPROVED/number.new" "$APPROVED/number"
  sync
fi
systemctl daemon-reload
systemctl enable --quiet "$UNIT$APP.timer"
systemctl start "$UNIT$APP.timer"`,
    ),
    verify: buildScript(
      "signed-releases.verify",
      params,
      `${FUNCTIONS}
${installed}
installed || fail "the signed releases on the server aren't as this plan wrote them"`,
    ),
    payload: [
      texts.program,
      texts.service,
      texts.timer,
      texts.allowedSigners,
      texts.knownHosts,
      texts.settings,
      texts.buildValues,
    ]
      .map((text) => `${Buffer.from(text, "utf8").toString("base64")}\n`)
      .join(""),
    doing: "setting up the signed releases",
    timeoutMs: 3 * MINUTE,
  };
}

function removalScripts(app: string): StepScripts {
  const params = VARIABLES(app);
  return {
    check: buildScript(
      "signed-releases.check",
      params,
      `${FUNCTIONS}
if gone; then echo state=in-place; else echo state=change; fi`,
    ),
    apply: buildScript(
      "signed-releases.apply",
      params,
      `trap '' HUP
${FUNCTIONS}
${HOLD}
systemctl disable --now --quiet "$UNIT$APP.timer" 2>/dev/null || true
systemctl stop "$UNIT$APP.service" 2>/dev/null || true
rm -rf "$APPROVED" "$STATE" "/etc/systemd/system/$UNIT$APP.service.d" "/etc/systemd/system/$UNIT$APP.timer.d"
if [ -d "$HOME_DIR" ]; then
  as_deploy rm -f "$HOME_DIR/build-values" "$HOME_DIR/build-values.new" "$HOME_DIR/release-signed.sh"
fi
# Another app's releases still need the program.
if [ -z "$(ls -A "$(dirname "$APPROVED")" 2>/dev/null)" ]; then
  rm -rf "$SERVICE" "$TIMER" "$SERVICE.d" "$TIMER.d" "$PROGRAM"
  rmdir "$(dirname "$APPROVED")" "$(dirname "$STATE")" 2>/dev/null || true
fi
systemctl daemon-reload
systemctl reset-failed "$UNIT$APP.service" 2>/dev/null || true`,
    ),
    verify: buildScript(
      "signed-releases.verify",
      params,
      `${FUNCTIONS}
gone || fail "something of the signed releases is still on the server"`,
    ),
    doing: "removing the signed releases",
    timeoutMs: 2 * MINUTE,
  };
}
