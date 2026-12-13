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
import { UNLOCK_SCRIPT } from "../runtime/crypt-paths";
import { deploySecretName } from "./shared";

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
