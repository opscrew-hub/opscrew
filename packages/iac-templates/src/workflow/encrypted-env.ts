// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are POSIX shell syntax, not JavaScript templates.

/**
 * Runner-side decryption of a SOPS-encrypted dotenv file (`environment.encryptedEnvFile`, feature
 * 116, FR-11609, D6, D8, SC-11602, SC-11603).
 *
 * Runs strictly on the user's own self-hosted runner (`server` or `host`), before anything touches
 * the target server:
 * - Verifies the runner's pinned `sops` binary and age private key in `/srv/runners/<app>/.sops/`.
 * - On normal deploy reads the committed encrypted file from the checkout; on rollback reads the
 *   encrypted file from the commit the rolled-back image was built from (`git show <sha>:<path>`).
 * - Checks the ciphertext before decrypting (must have SOPS dotenv metadata and no plain value),
 *   naming offending variables without ever echoing a value.
 * - Decrypts through a pipe (`sops decrypt --input-type dotenv --output-type dotenv
 *   --filename-override <path>`), never using `exec-file` and never writing plaintext to disk.
 * - Fails closed before touching the server if any variable name appears in both the encrypted
 *   file and OpsCrew's own deploy secret (D6), then joins them in memory so `app.env` and Grafana
 *   Alloy's `mask.re` receive the combined values.
 *
 * Returns empty arrays when `plan.environment?.encryptedEnvFile` is absent (SC-11603: zero diff).
 */
import type { DeployPlan } from "@opscrew/plan-schema";
import { shellQuote } from "../runtime/services";
import { imageOutput, provisionCommand } from "./shared";

/** Where `runner-sops` installs the pinned `sops` binary and the runner's age key. */
export function runnerSopsDir(app: string): string {
  return `/srv/runners/${app}/.sops`;
}

/** `actions/checkout` `with:` line so rollbacks can read the encrypted file from an earlier commit. */
export function encryptedEnvCheckoutWith(plan: DeployPlan): string[] {
  return plan.environment?.encryptedEnvFile === undefined ? [] : ["    fetch-depth: 0"];
}

/**
 * Extra `env:` lines on a GitHub/Forgejo/Gitea upload step when `environment.encryptedEnvFile` is
 * set so rollbacks can identify the target commit from `$TAG` (`<name>:<40-hex>[-<env>]`).
 */
export function encryptedEnvStepEnv(
  plan: DeployPlan,
  options: { hasMode?: boolean; modeLine?: string } = {},
): string[] {
  if (plan.environment?.encryptedEnvFile === undefined) return [];
  return [
    ...(options.hasMode === true || options.modeLine === undefined ? [] : [options.modeLine]),
    `    TAG: ${imageOutput(plan, "tag")}`,
  ];
}

/** How the shell snippet identifies the rolled-back commit when reading the encrypted file. */
export type RollbackEncryptedSource =
  | {
      /** GitHub / Forgejo / Gitea: `$MODE = rollback`, commit comes from `$TAG`. */
      kind: "tag";
    }
  | {
      /** GitLab CI rollback job: always rollback; commit comes from the pulled image's OCI label. */
      kind: "image-label";
      /** Shell command printing the 40-hex commit from `$TARGET_IMAGE`'s `dev.opscrew.commit` label. */
      readLabel: string;
    }
  | {
      /** Never a rollback (e.g., native LinuxGSM login step). */
      kind: "none";
    };

export interface DecryptEncryptedEnvOptions {
  /**
   * Shell variable holding OpsCrew's existing `app.env` values (e.g. `OPSCREW_APP_ENV`, or a copy
   * server's `OPSCREW_SERVER_<NAME>_APP_ENV`).
   */
  baseVar: string;
  /**
   * Shell variable assigned the joined `app.env` content in memory (defaults to `baseVar`).
   */
  outVar?: string;
  /**
   * Optional POSIX shell command that reads `baseVar` (e.g. `readVar(baseVar)` on GitLab CI where
   * CI/CD variables may be File type). When omitted, reads `"${<baseVar>:-}"` directly.
   */
  readBase?: string;
  /** How to locate the encrypted file on a rollback. */
  rollback: RollbackEncryptedSource;
  /**
   * Override the runner `.sops` directory (tests only). Production workflows always use the fixed
   * `/srv/runners/<app>/.sops` path so no runtime environment variable can redirect key lookup.
   */
  sopsDir?: string;
}

/**
 * POSIX `awk` program validating a SOPS dotenv file before decryption:
 * - requires SOPS dotenv metadata (`sops_mac`, `sops_version`, and at least one `sops_*__map_enc`)
 * - refuses any non-empty variable whose value is not `ENC[AES256_GCM,...]`
 * - prints ONLY status/variable names, never any value.
 */
const VALIDATE_SOPS_DOTENV_AWK = [
  'BEGIN { has_mac = 0; has_ver = 0; has_key = 0; bad = 0; plain = "" }',
  "{",
  '  sub(/\\r$/, "")',
  "  line = $0",
  '  sub(/^[[:space:]]+/, "", line)',
  '  if (line == "" || substr(line, 1, 1) == "#") next',
  '  sub(/^export[[:space:]]+/, "", line)',
  '  eq = index(line, "=")',
  "  if (eq <= 1) { bad = 1; next }",
  "  key = substr(line, 1, eq - 1)",
  '  sub(/[[:space:]]+$/, "", key)',
  "  if (key !~ /^[A-Za-z_][A-Za-z0-9_]*$/) { bad = 1; next }",
  "  val = substr(line, eq + 1)",
  '  if ((length(val) >= 2 && substr(val, 1, 1) == "\\"" && substr(val, length(val), 1) == "\\"") || (length(val) >= 2 && substr(val, 1, 1) == "\\047" && substr(val, length(val), 1) == "\\047")) {',
  "    val = substr(val, 2, length(val) - 2)",
  "  }",
  "  enc = (val ~ /^ENC\\[AES256_GCM,data:[A-Za-z0-9+\\/=]+,iv:[A-Za-z0-9+\\/=]+,tag:[A-Za-z0-9+\\/=]+,type:(str|int|float|bool|bytes|comment)\\]$/)",
  '  if (key == "sops_mac") { if (enc) has_mac = 1; next }',
  '  if (key == "sops_version") { if (val ~ /^[0-9]+\\.[0-9]+\\.[0-9]+/) has_ver = 1; next }',
  "  if (key ~ /^sops_.*__map_enc$/) { if (length(val) > 0) has_key = 1; next }",
  "  if (key ~ /^sops_/) next",
  "  if (length(val) == 0 || enc) next",
  '  if (!seen[key]++) plain = (plain == "" ? key : plain ", " key)',
  "}",
  "END {",
  '  if (bad) { print "BAD_SYNTAX"; exit 2 }',
  '  if (!has_mac || !has_ver || !has_key) { print "NOT_SOPS"; exit 3 }',
  '  if (plain != "") { print "PLAIN:" plain; exit 4 }',
  '  print "OK"',
  "}",
].join("\n");

/** POSIX `awk` program extracting only valid `KEY` names from dotenv text (never prints values). */
const DOTENV_NAMES_AWK =
  '{ sub(/\\r$/, ""); sub(/^[[:space:]]*(export[[:space:]]+)?/, ""); if ($0 ~ /^#/ || $0 == "") next; eq = index($0, "="); if (eq > 1) { k = substr($0, 1, eq - 1); sub(/[[:space:]]+$/, "", k); if (k ~ /^[A-Za-z_][A-Za-z0-9_]*$/) print pfx " " k } }';

/**
 * Shell lines that verify, decrypt through a pipe, check for variable collisions (D6), and join
 * `plan.environment.encryptedEnvFile` with OpsCrew's `baseVar` in memory (`outVar`).
 *
 * Returns `[]` when `plan.environment?.encryptedEnvFile` is not set (SC-11603).
 */
export function decryptEncryptedEnvLines(
  plan: DeployPlan,
  options: DecryptEncryptedEnvOptions,
): string[] {
  const file = plan.environment?.encryptedEnvFile;
  if (file === undefined) return [];
  const sopsDir = options.sopsDir ?? runnerSopsDir(plan.app.name);
  const sopsBin = `${sopsDir}/sops`;
  const keyFile = `${sopsDir}/age.key`;
  const outVar = options.outVar ?? options.baseVar;
  const provCmd = provisionCommand(plan);

  const readFromCommitLines = (indent: string, readCommit: string[]): string[] => [
    ...readCommit.map((l) => `${indent}${l}`),
    `${indent}case "$_opscrew_commit" in`,
    `${indent}  "" | *[!0123456789abcdef]*) _opscrew_commit="" ;;`,
    `${indent}esac`,
    `${indent}if [ "\${#_opscrew_commit}" -ne 40 ]; then`,
    `${indent}  echo "OpsCrew could not tell which commit the rolled-back version came from, so it could not read $_opscrew_enc_file for that version. Nothing was changed." >&2`,
    `${indent}  exit 1`,
    `${indent}fi`,
    `${indent}_opscrew_tree="$(git ls-tree "$_opscrew_commit" -- "$_opscrew_enc_file" 2>/dev/null || true)"`,
    `${indent}case "$_opscrew_tree" in`,
    `${indent}  100644\\ blob\\ * | 100755\\ blob\\ *) ;;`,
    `${indent}  *)`,
    `${indent}    echo "Commit $_opscrew_commit has no regular encrypted file $_opscrew_enc_file, so nothing changed." >&2`,
    `${indent}    exit 1`,
    `${indent}    ;;`,
    `${indent}esac`,
    `${indent}_opscrew_enc="$(git show "\${_opscrew_commit}:\${_opscrew_enc_file}")"`,
  ];

  const readCheckoutLines = (indent: string): string[] => [
    `${indent}if [ ! -f "$_opscrew_enc_file" ] || [ -L "$_opscrew_enc_file" ] || [ ! -s "$_opscrew_enc_file" ]; then`,
    `${indent}  echo "Encrypted environment file $_opscrew_enc_file is missing, empty, or a symbolic link, so nothing changed." >&2`,
    `${indent}  exit 1`,
    `${indent}fi`,
    `${indent}_opscrew_enc="$(cat "$_opscrew_enc_file")"`,
  ];

  const readCiphertext: string[] =
    options.rollback.kind === "image-label"
      ? readFromCommitLines("", [
          `_opscrew_commit="$( ${options.rollback.readLabel} 2>/dev/null || true)"`,
        ])
      : options.rollback.kind === "tag"
        ? [
            'if [ "${MODE:-}" = rollback ]; then',
            ...readFromCommitLines("  ", [
              '_opscrew_commit="${TAG##*:}"',
              '_opscrew_commit="${_opscrew_commit%%-*}"',
            ]),
            "else",
            ...readCheckoutLines("  "),
            "fi",
          ]
        : readCheckoutLines("");

  const readBaseLine =
    options.readBase !== undefined
      ? `_opscrew_base="$(${options.readBase})"`
      : `_opscrew_base="\${${options.baseVar}:-}"`;

  return [
    "# Decrypt the repository's SOPS dotenv file through a pipe and join it with OpsCrew's values (FR-11609, D6, D8).",
    "set +x",
    `_opscrew_sops=${shellQuote(sopsBin)}`,
    `_opscrew_key=${shellQuote(keyFile)}`,
    `_opscrew_enc_file=${shellQuote(file)}`,
    'if [ ! -f "$_opscrew_sops" ] || [ -L "$_opscrew_sops" ] || [ ! -x "$_opscrew_sops" ]; then',
    `  echo "The runner's sops binary ($_opscrew_sops) is missing, so nothing changed. Run \\\`${provCmd}\\\` to install it." >&2`,
    "  exit 1",
    "fi",
    'if [ ! -f "$_opscrew_key" ] || [ -L "$_opscrew_key" ] || [ ! -s "$_opscrew_key" ]; then',
    `  echo "The runner's age key ($_opscrew_key) is missing, so nothing changed. Run \\\`${provCmd}\\\` to create it and add its public key to .sops.yaml." >&2`,
    "  exit 1",
    "fi",
    ...readCiphertext,
    "_opscrew_check_rc=0",
    "_opscrew_check=\"$(printf '%s\\n' \"$_opscrew_enc\" | awk '",
    ...VALIDATE_SOPS_DOTENV_AWK.split("\n"),
    "')\" || _opscrew_check_rc=$?",
    'if [ "$_opscrew_check_rc" -ne 0 ] || [ "$_opscrew_check" != OK ]; then',
    '  case "$_opscrew_check" in',
    "    PLAIN:*)",
    '      _opscrew_plain="${_opscrew_check#PLAIN:}"',
    '      echo "$_opscrew_enc_file has plain (unencrypted) value(s) for $_opscrew_plain, so nothing changed. Encrypt them with \\`sops edit $_opscrew_enc_file\\` and rotate any exposed secret before deploying." >&2',
    "      ;;",
    "    NOT_SOPS)",
    '      echo "$_opscrew_enc_file is not a SOPS-encrypted dotenv file, so nothing changed." >&2',
    "      ;;",
    "    *)",
    '      echo "$_opscrew_enc_file is damaged or not a valid dotenv file, so nothing changed." >&2',
    "      ;;",
    "  esac",
    "  exit 1",
    "fi",
    'if ! _opscrew_dec="$(',
    "  unset SOPS_AGE_KEY SOPS_AGE_KEY_CMD SOPS_AGE_RECIPIENTS SOPS_PGP_FP SOPS_KMS_ARN SOPS_GCP_KMS_IDS SOPS_AZURE_KEYVAULT_URLS SOPS_HC_VAULT_TRANSIT_URI SOPS_CONFIG",
    '  printf \'%s\\n\' "$_opscrew_enc" | SOPS_AGE_KEY_FILE="$_opscrew_key" "$_opscrew_sops" decrypt --input-type dotenv --output-type dotenv --filename-override "$_opscrew_enc_file" 2>/dev/null',
    ')"; then',
    "  echo \"OpsCrew could not decrypt $_opscrew_enc_file with the runner's age key, so nothing changed. Check that the runner's public key is in .sops.yaml and run \\`sops updatekeys $_opscrew_enc_file\\`.\" >&2",
    "  exit 1",
    "fi",
    readBaseLine,
    '_opscrew_dups="$(',
    "  {",
    `    printf '%s\\n' "$_opscrew_base" | awk -v pfx=A '${DOTENV_NAMES_AWK}'`,
    `    printf '%s\\n' "$_opscrew_dec" | awk -v pfx=B '${DOTENV_NAMES_AWK}'`,
    '  } | awk \'$1 == "A" { a[$2] = 1 } $1 == "B" && ($2 in a) && !seen[$2]++ { out = (out ? out ", " : "") $2 } END { print out }\'',
    ')"',
    'if [ -n "$_opscrew_dups" ]; then',
    "  echo \"Both $_opscrew_enc_file and OpsCrew's deploy secrets define $_opscrew_dups, so nothing changed. Remove OpsCrew's managed variables from $_opscrew_enc_file (or unset them in OpsCrew) and deploy again.\" >&2",
    "  exit 1",
    "fi",
    'if [ -n "$_opscrew_base" ] && [ -n "$_opscrew_dec" ]; then',
    `  ${outVar}="$(printf '%s\\n%s' "$_opscrew_base" "$_opscrew_dec")"`,
    'elif [ -n "$_opscrew_dec" ]; then',
    `  ${outVar}="$_opscrew_dec"`,
    "else",
    `  ${outVar}="$_opscrew_base"`,
    "fi",
    "unset _opscrew_sops _opscrew_key _opscrew_enc_file _opscrew_commit _opscrew_tree _opscrew_enc _opscrew_check _opscrew_check_rc _opscrew_plain _opscrew_dec _opscrew_base _opscrew_dups",
  ];
}
