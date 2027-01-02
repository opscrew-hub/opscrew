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
import { APPS_DIR } from "../edge";
import { IMAGES } from "../pins";
import { CRYPT_MOVE_FILE, cryptMountPoint, UNLOCK_SCRIPT } from "../runtime/crypt-paths";
import { shellQuote } from "../runtime/services";
import { deploySecretName, provisionCommand } from "./shared";
import { cryptDataPlaces, RESTORE_HELD } from "./switch";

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

/**
 * The first lines of the step that puts an upload in place (`uploads.ts`), in the app's folder, in
 * the same script, so that a move has next to no time to start between them and the files (that step
 * looks once more at who owns `compose.yaml` right before it replaces it). They look again at what
 * the job's own checks saw before the upload, and stop it with nothing changed.
 *
 * An encrypted plan's: the deploy user takes over the `compose.yaml` that the move into the
 * encrypted volume leaves there. It stays root's until here, so that an older version's upload can't
 * land over it (the SSH connector's `crypt-move.ts`). While that move's record says that the data is
 * on its way out, nothing is taken over, and the deploy stops at the plain version's file.
 *
 * Another plan's: it stops while that move holds the app.
 */
export function composeGuard(plan: DeployPlan): string[] {
  if (plan.dataEncryption === undefined) {
    return [
      `if grep -qs "^encryption " ${RESTORE_HELD}; then`,
      `  echo "The data of this app is being moved into its encrypted volume, or is there already, so this deploy stopped and changed nothing. Merge the pull request that turns encryption on, and deploy that version." >&2`,
      "  exit 1",
      "fi",
    ];
  }
  return [
    "if [ ! -f compose.yaml ]; then :",
    `elif head -n 1 ${CRYPT_MOVE_FILE} 2> /dev/null | grep -qxE "opscrew-crypt-move 1 out (copying|switching|switched)"; then`,
    `  if [ ! -w compose.yaml ] || ! grep -qF "/crypt/${plan.app.name}/" compose.yaml; then`,
    `    echo "The data of this app is being moved out of the encrypted volume, so this deploy stopped and changed nothing. Run ${provisionCommand(plan)}: it finishes the move, or moves the data back in." >&2`,
    "    exit 1",
    "  fi",
    "elif [ ! -w compose.yaml ]; then",
    "  cp compose.yaml compose.yaml.new || { rm -f compose.yaml.new; exit 1; }",
    "  mv -f compose.yaml.new compose.yaml",
    "fi",
  ];
}

/** How the check in the container says that only the server's disk holds a folder's data. */
const NOT_MOVED = 10;
/** That both places do. */
const IN_BOTH = 11;

/**
 * The server script (POSIX sh, as `deploy`) that stops a deploy which would start the app on empty
 * or older folders in its encrypted volume while its data is on the server's disk: the move was
 * refused, failed or cut off, and the pull request that turns encryption on was merged all the
 * same; or the data was moved out, and this version still wants it encrypted. An unfinished move's
 * own record says which copy is whole. Otherwise the folders are root's or the services' own, so a
 * container without a network looks into them, read-only: where both places hold data, the deploy
 * goes on only when the app already runs on the encrypted copy.
 */
export function cryptDataMovedScript(plan: DeployPlan): string[] {
  const app = plan.app.name;
  const mount = cryptMountPoint(app);
  const again = `Run '${provisionCommand(plan)}'`;
  const holds = (folder: string) => `[ -n "$(find ${folder} -type f 2>/dev/null | head -n 1)" ]`;
  const look = [
    `${holds("/plain")} || exit 0`,
    `${holds('"/encrypted/$1"')} || exit ${NOT_MOVED}`,
    `exit ${IN_BOTH}`,
  ].join("; ");
  return [
    "set -eu",
    `move=${APPS_DIR}/${app}/${CRYPT_MOVE_FILE}`,
    "side=disk",
    `if grep -qF '/crypt/${app}/' ${APPS_DIR}/${app}/compose.yaml 2>/dev/null; then side=volume; fi`,
    // A damaged record says nothing, so the folders decide; a newer version's stops the deploy.
    'state=""',
    'record=""',
    'if [ -f "$move" ]; then record="$(head -n 1 "$move" | tr -d "\\000")"; fi',
    'case "$record" in',
    ...["in", "out"].flatMap((direction) =>
      ["copying", "switching", "switched"].map(
        (phase) =>
          `  "opscrew-crypt-move 1 ${direction} ${phase}") state="${direction} ${phase} $side" ;;`,
      ),
    ),
    '  "opscrew-crypt-move "[2-9]*) state=newer ;;',
    "esac",
    'case "$state" in',
    `  "out switching disk" | "out switched disk") echo "::error::The app's data was moved out of the encrypted volume to the server's disk, and this version would start without it. The deploy stopped and changed nothing: the app runs on as before. ${again}: it finishes turning encryption off, or moves the data back in when opscrew/plan.yaml still has it on."; exit 1 ;;`,
    "esac",
    'unmoved="" both=""',
    "check() {",
    '  if [ -n "$state" ] && sed 1d "$move" | grep -qxF "$2"; then',
    '    case "$state" in',
    '      "in switching volume" | "in switched volume" | "out "*) ;;',
    '      *) unmoved="$unmoved${unmoved:+, }$1" ;;',
    "    esac",
    "    return 0",
    "  fi",
    '  case "$1" in',
    '    /*) [ -d "$1" ] || return 0 ;;',
    '    *) docker volume inspect "$1" >/dev/null 2>&1 || return 0 ;;',
    "  esac",
    "  rc=0",
    `  docker run --rm --network none --user 0:0 --entrypoint sh -v "$1:/plain:ro" -v "${mount}:/encrypted:ro" ${IMAGES.caddy.ref} -c ${shellQuote(look)} sh "$2" || rc=$?`,
    '  case "$rc" in',
    "    0) ;;",
    `    ${NOT_MOVED}) unmoved="$unmoved\${unmoved:+, }$1" ;;`,
    `    ${IN_BOTH}) if [ "$side" = disk ]; then both="$both\${both:+, }$1"; fi ;;`,
    '    *) echo "::error::OpsCrew could not check whether the data in $1 was moved into the encrypted volume (exit $rc), so this deploy stopped and changed nothing on the server."; exit 1 ;;',
    "  esac",
    "}",
    ...cryptDataPlaces(plan).map(
      ({ encrypted, plain }) => `check ${plain} ${encrypted.slice(mount.length + 1)}`,
    ),
    'if [ -n "$unmoved" ]; then',
    `  echo "::error::The app's data is still unencrypted on the server's disk ($unmoved) and not in the encrypted volume, so this version would start without it. The deploy stopped and changed nothing: the app runs on as before. ${again} to move the data in, then run this deploy again."`,
    "  exit 1",
    "fi",
    'if [ -n "$both" ]; then',
    `  echo "::error::The app runs on its unencrypted data on the server's disk ($both), and the encrypted volume holds other data, which this version would start on. The deploy stopped and changed nothing: the app runs on as before. ${again}: it says how to keep either."`,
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
