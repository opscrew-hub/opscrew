import { sha256Hex } from "@opscrew/core";
import {
  PLATFORM_RUNNER_FILE,
  type PLATFORM_RUNNER_IDS,
  RUNNERS_DIR,
  runnerDir,
} from "./constants";
import type { RunnerFact } from "./facts";
import { runnerServiceText } from "./runner-unit";
import { shellQuote } from "./shell";

/**
 * The runners of the Git platforms other than GitHub (feature 102): what each one's install does
 * that the others' does not. Everything they share is the `platform-runner` step in `steps.ts`.
 *
 * Every runner's folder (`/srv/runners/<app>`) has `runner` (the pinned binary), `home` (the jobs'
 * home, so the deploy user's own `~/.bash_logout`, `~/.ssh` and `~/.docker` are never a job's),
 * `work` (the checkouts) and the runner's configuration, which only the deploy user can read.
 */
export interface PlatformRunnerKind {
  /** The platform's name in texts. */
  name: string;
  /** The runner's arguments in the service, `$DIR` being its folder. */
  run: string;
  /** The download is the binary compressed with xz. */
  xz?: true;
  /** The oldest git the runner works with, where it says one. */
  minimumGit?: string;
  /** Files of a registration, in the runner's folder: gone before it registers again. */
  files: readonly string[];
  /**
   * Shell that registers the runner, run as deploy in its folder with `$RUNNER_TOKEN`, `$RUNNER_ID`
   * and `$RUNNER_UUID` (shell variables, from stdin). It sets `$RUNNER_ID` when only the runner
   * learns its id. A token never becomes an argument of a command.
   */
  register: string;
}

/** Writes the runner's `config.yaml`, each argument a line; readable only by deploy. */
const CONFIG = (lines: readonly string[]) =>
  `printf '%s\\n' ${lines.map((line) => `"${line.replaceAll('"', '\\"')}"`).join(" ")} | write_file "$DIR/config.yaml" 0600`;

/**
 * No actions cache: the runner would serve it on a port of every network interface of this server,
 * and only a build uses one.
 */
const NO_CACHE = ["cache:", "  enabled: false"];

export const PLATFORM_RUNNER_KINDS: Record<
  (typeof PLATFORM_RUNNER_IDS)[number],
  PlatformRunnerKind
> = {
  gitlab: {
    name: "GitLab",
    run: "run --config $DIR/config.toml --working-directory $DIR",
    files: ["config.toml", ".runner_system_id"],
    // The tag, "locked", "protected only" and "no untagged jobs" were set on GitLab when the runner
    // was created; the runner reads its address and token from the environment.
    register: `if ! out=$(HOME="$DIR/home" CI_SERVER_URL="$INSTANCE_URL" CI_SERVER_TOKEN="$RUNNER_TOKEN" "$DIR/runner" register --non-interactive --config "$DIR/config.toml" --name "$NAME" --executor shell --shell bash --builds-dir "$DIR/work" --cache-dir "$DIR/home/.cache" 2>&1); then
  fail "The runner could not register with GitLab ($(printf '%s\\n' "$out" | tail -n 1))."
fi
chmod 0600 "$DIR/config.toml"`,
  },
  forgejo: {
    name: "Forgejo",
    run: "daemon --config $DIR/config.yaml",
    files: ["config.yaml", "token"],
    // Forgejo registered it already: the runner connects with its UUID and the token in this file.
    register: `[ -n "$RUNNER_UUID" ] || fail "Forgejo returned no UUID for the runner, so OpsCrew did not install it."
printf '%s' "$RUNNER_TOKEN" | write_file "$DIR/token" 0600
${CONFIG([
  "runner:",
  "  capacity: 1",
  ...NO_CACHE,
  "host:",
  "  workdir_parent: $DIR/work",
  "server:",
  "  connections:",
  "    opscrew:",
  '      url: "$INSTANCE_URL/"',
  '      uuid: "$RUNNER_UUID"',
  '      token_url: "file:$DIR/token"',
  "      labels:",
  '        - "$LABEL:host"',
])}`,
  },
  gitea: {
    name: "Gitea",
    run: "daemon --config $DIR/config.yaml",
    xz: true,
    minimumGit: "2.34.1",
    files: ["config.yaml", "registration.json"],
    // Gitea's registration token registers any number of runners: it is used once and never kept.
    register: `${CONFIG([
      "runner:",
      "  capacity: 1",
      "  file: $DIR/registration.json",
      ...NO_CACHE,
      "host:",
      "  workdir_parent: $DIR/work",
    ])}
if ! out=$(HOME="$DIR/home" GITEA_RUNNER_REGISTRATION_TOKEN="$RUNNER_TOKEN" "$DIR/runner" register --no-interactive --config "$DIR/config.yaml" --instance "$INSTANCE_URL" --name "$NAME" --labels "$LABEL:host" 2>&1); then
  fail "The runner could not register with Gitea ($(printf '%s\\n' "$out" | tail -n 1))."
fi
chmod 0600 "$DIR/registration.json"
RUNNER_ID=$(sed -n 's/^ *"id": *\\([0-9][0-9]*\\),*$/\\1/p' "$DIR/registration.json" | head -n 1)`,
  },
};

/**
 * The systemd user unit of `app`'s runner: GitHub's hardening ({@link runnerServiceText}), with the
 * runner's own home and, where OpsCrew installed one, its Node.js first on the PATH.
 */
export function platformRunnerUnitText(
  app: string,
  platform: keyof typeof PLATFORM_RUNNER_KINDS,
): string {
  const { name, run } = PLATFORM_RUNNER_KINDS[platform];
  const dir = runnerDir(app);
  const path = `${dir}/node/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`;
  return runnerServiceText(
    app,
    `${name} runner of ${app} (OpsCrew)`,
    `exec env ${shellQuote(`HOME=${dir}/home`)} ${shellQuote(`PATH=${path}`)} ${shellQuote(`${dir}/runner`)} ${run.replaceAll("$DIR", dir)}`,
  );
}

/**
 * Each app's runner of another Git platform, by OpsCrew's {@link PLATFORM_RUNNER_FILE} in its
 * folder: `<app> <platform> <systemctl is-active> <version|-> <label|-> <url|-> <id|-> <unit
 * sha256|->`. It runs after the head of the GitHub runners' snippet, which it shares.
 */
export const PLATFORM_RUNNERS_LOOP = `if [ -n "$uid" ] && [ -d "${RUNNERS_DIR}" ] && [ ! -L "${RUNNERS_DIR}" ]; then
  for d in "${RUNNERS_DIR}"/*; do
    app_name "\${d##*/}" || continue
    m="$d/${PLATFORM_RUNNER_FILE}"
    if [ -L "$d" ] || [ -L "$m" ] || [ ! -f "$m" ] || [ -e "$d/.opscrew-runner" ]; then continue; fi
    line=\${d##*/}
    for key in platform state version label url id; do
      if [ "$key" = state ]; then
        value=$(as_deploy env XDG_RUNTIME_DIR="/run/user/$uid" systemctl --user is-active "opscrew-runner-\${d##*/}.service" 2>/dev/null) || true
      else
        value=$(sed -n "s/^$key=//p" "$m" | head -n 1 | tr -d '[:space:]')
      fi
      line="$line \${value:--}"
    done
    unit=-
    if [ -f "$units/opscrew-runner-\${d##*/}.service" ]; then
      unit=$(sha256sum "$units/opscrew-runner-\${d##*/}.service" | cut -d ' ' -f 1)
    fi
    echo "$line $unit"
  done
fi`;

const URL_RE = /^https:\/\/[a-z0-9.-]+(?::\d{1,5})?(?:\/[A-Za-z0-9._-]+){2,}$/;

/** What {@link PLATFORM_RUNNERS_LOOP} printed; a line of an unknown platform is ignored. */
export function parsePlatformRunners(text: string): RunnerFact[] {
  return text.split("\n").flatMap((line) => {
    const [app, platform = "", state, version = "", label = "", url = "", id = "", unit] = line
      .trim()
      .split(/\s+/);
    if (!app || !Object.hasOwn(PLATFORM_RUNNER_KINDS, platform)) return [];
    const known = platform as keyof typeof PLATFORM_RUNNER_KINDS;
    const fact = {
      version: /^\d+\.\d+\.\d+$/.test(version) ? version : null,
      label: /^opscrew-[a-z0-9-]+$/.test(label) ? label : null,
    };
    return [
      {
        app,
        platform: known,
        // Both are written last, once the runner registered.
        registered: fact.version !== null && fact.label !== null,
        active: state === "active",
        unitCurrent: unit === sha256Hex(platformRunnerUnitText(app, known)),
        ...fact,
        repositoryUrl: URL_RE.test(url) ? url : null,
        ...(/^[1-9]\d{0,14}$/.test(id) ? { id: Number(id) } : {}),
      },
    ];
  });
}
