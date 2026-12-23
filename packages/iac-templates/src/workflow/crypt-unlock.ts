// biome-ignore-all lint/suspicious/noTemplateCurlyInString: bash and GitHub Actions syntax, not JavaScript templates.
/**
 * The deploy workflow's unlock step for an encrypted environment (feature 081, T8109; Plan
 * design 8, FR-8116): runs before `startStep`, holds only the environment's `OPSCREW_DATA_KEY`
 * secret (plus the SSH target's connection vars when deploying over SSH), and pipes `$KEY` over
 * standard input using the shell builtin `printf` directly into `ssh` running
 * `sudo -n /usr/local/sbin/opscrew-unlock <app> deploy`.
 *
 * The secret never appears in `run:`, `with:`, `GITHUB_ENV`, `GITHUB_OUTPUT`, artifacts or caches.
 */
import { DATA_KEY_ENV_VAR, type DeployPlan } from "@opscrew/plan-schema";
import { IMAGES } from "../pins";
import { CRYPT_MOVE_IN_UNFINISHED, cryptMountPoint, UNLOCK_SCRIPT } from "../runtime/crypt-paths";
import { shellQuote } from "../runtime/services";
import { deploySecretName, provisionCommand } from "./shared";
import { cryptDataPlaces } from "./switch";

/** Step id of the deploy job's unlock step. */
export const CRYPT_UNLOCK_STEP_ID = "unlock";

/**
 * The GitHub Actions secret expression for `plan`'s encryption data key:
 * `${{ secrets.<deploySecretName(plan, "OPSCREW_DATA_KEY")> }}`.
 */
export function cryptDataKeySecret(plan: DeployPlan): string {
  return `\${{ secrets.${deploySecretName(plan, DATA_KEY_ENV_VAR)} }}`;
}

/**
 * Builds the `run:` lines for the deploy unlock step: pipes `$KEY` via shell builtin `printf`
 * directly into `sudo -n /usr/local/sbin/opscrew-unlock <app> deploy` on the server's own runner
 * (`inPlace`, Design 8), or over `ssh` on a remote runner. Exit 0 continues; any non-zero exit
 * fails the deploy before uploading or switching with a plain message naming the outcome.
 */
export function cryptUnlockScript(
  app: string,
  o: {
    /** True when the workflow runs on the app server's own self-hosted runner (`deploysInPlace`). */
    inPlace: boolean;
    /** SSH prelude lines (`ssh_opts=(...)`) when connecting over SSH (`!inPlace`). */
    prelude?: readonly string[];
  },
): string[] {
  const remoteCmd = `sudo -n ${UNLOCK_SCRIPT} ${app} deploy`;
  const unlockCall = o.inPlace
    ? `printf '%s\\n' "$KEY" | ${remoteCmd}`
    : `printf '%s\\n' "$KEY" | ssh "\${ssh_opts[@]}" "deploy@\${HOST}" "${remoteCmd}"`;
  return [
    "set -euo pipefail",
    ...(o.inPlace ? [] : (o.prelude ?? []).map((line) => line.trimStart())),
    "rc=0",
    `${unlockCall} || rc=$?`,
    'if [ "$rc" -ne 0 ]; then',
    '  case "$rc" in',
    '    2) outcome="wrong-key" ;;',
    '    3) outcome="wrong-volume" ;;',
    '    *) outcome="failed (exit $rc)" ;;',
    "  esac",
    `  echo "::error::The data is locked and the deploy couldn't unlock it: $outcome"`,
    '  exit "$rc"',
    "fi",
  ];
}

/**
 * Renders the deploy workflow's unlock step for `plan`, placed directly before `startStep`.
 * Returns `[]` when `plan.dataEncryption` is absent (SC-8106).
 */
export function cryptUnlockStep(
  plan: DeployPlan,
  o: {
    inPlace: boolean;
    env: readonly string[];
    prelude: readonly string[];
  },
): string[] {
  if (plan.dataEncryption === undefined) return [];
  const lines = cryptUnlockScript(plan.app.name, {
    inPlace: o.inPlace,
    prelude: o.prelude,
  });
  return [
    `- id: ${CRYPT_UNLOCK_STEP_ID}`,
    "  name: Unlock the encrypted data",
    "  env:",
    ...(o.inPlace ? [] : o.env),
    `    KEY: ${cryptDataKeySecret(plan)}`,
    "  run: |",
    ...lines.map((line) => `    ${line}`),
  ];
}

/** How the check in the container says that a folder's data wasn't moved. */
const NOT_MOVED = 10;

/**
 * The server script (POSIX sh, as `deploy`) that stops a deploy which would start the app on empty
 * folders in its encrypted volume while its data is still unencrypted on the server's disk: the
 * move was refused or failed, and the pull request that turns encryption on was merged all the
 * same. The folders are root's or the services' own, so a container without a network looks into
 * them, read-only. Where both places hold data the app already runs on the encrypted copy: the
 * deploy goes on, and `opscrew status` and `opscrew provision` name the copy that is left.
 */
export function cryptDataMovedScript(plan: DeployPlan): string[] {
  const mount = cryptMountPoint(plan.app.name);
  const holds = (folder: string) => `[ -n "$(find ${folder} -type f 2>/dev/null | head -n 1)" ]`;
  const look = [
    `${holds("/plain")} || exit 0`,
    `[ ! -f /encrypted/${CRYPT_MOVE_IN_UNFINISHED} ] || exit ${NOT_MOVED}`,
    `${holds('"/encrypted/$1"')} || exit ${NOT_MOVED}`,
  ].join("; ");
  return [
    "set -eu",
    'unmoved=""',
    "check() {",
    "  rc=0",
    `  docker run --rm --network none --user 0:0 --entrypoint sh -v "$1:/plain:ro" -v "${mount}:/encrypted:ro" ${IMAGES.caddy.ref} -c ${shellQuote(look)} sh "$2" || rc=$?`,
    '  case "$rc" in',
    "    0) ;;",
    `    ${NOT_MOVED}) unmoved="$unmoved\${unmoved:+, }$1" ;;`,
    '    *) echo "::error::OpsCrew could not check whether the data in $1 was moved into the encrypted volume (exit $rc), so this deploy stopped and changed nothing on the server."; exit 1 ;;',
    "  esac",
    "}",
    ...cryptDataPlaces(plan).map(({ encrypted, plain }) => {
      const there = plain.startsWith("/")
        ? `[ -d ${plain} ]`
        : `docker volume inspect ${plain} >/dev/null 2>&1`;
      return `if ${there}; then check ${plain} ${encrypted.slice(mount.length + 1)}; fi`;
    }),
    'if [ -n "$unmoved" ]; then',
    `  echo "::error::The app's data is still unencrypted on the server's disk ($unmoved) and not in the encrypted volume, so this version would start without it. The deploy stopped and changed nothing: the app runs on as before. Run '${provisionCommand(plan)}' to move the data in, then run this deploy again."`,
    "  exit 1",
    "fi",
  ];
}

/**
 * The deploy workflow's step that runs {@link cryptDataMovedScript}, right after the unlock and
 * before anything is uploaded. Returns `[]` when `plan.dataEncryption` is absent (SC-8106).
 */
export function cryptDataMovedStep(
  plan: DeployPlan,
  o: {
    /** The shell on the server, which reads a script on its stdin. */
    sh: string;
    env: readonly string[];
    prelude: readonly string[];
  },
): string[] {
  if (plan.dataEncryption === undefined) return [];
  return [
    "- name: Check that the app's data is in the volume",
    ...(o.env.length > 0 ? ["  env:", ...o.env] : []),
    "  run: |",
    "    set -euo pipefail",
    ...o.prelude,
    `    ${o.sh} -s <<'REMOTE'`,
    ...cryptDataMovedScript(plan).map((line) => `    ${line}`),
    "    REMOTE",
  ];
}
