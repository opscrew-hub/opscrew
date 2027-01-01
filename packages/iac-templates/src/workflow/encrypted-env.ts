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
 * - Immediately emits `::add-mask::<line>` for the lines of every decrypted value on runners that
 *   support dynamic masking (`PIPELINE_FACTS[provider].supportsAddMask`, {@link EMIT_ADD_MASK_AWK}).
 * - Re-formats every decrypted `KEY=value` with Compose-safe quoting (`dotenvLine` rules, B3) so
 *   `$`, ` #`, quotes, backslashes and multi-line values (PEM keys) survive `env_file:` verbatim.
 * - Fails closed before touching the server if any variable name collides with OpsCrew's own
 *   deploy secret (D6) or with `compose.yaml`'s `environment:` map (such as `PORT`, L1), then
 *   joins them in memory so `app.env` and Grafana Alloy's `mask.re` receive the combined values.
 *
 * Returns empty arrays when `plan.environment?.encryptedEnvFile` is absent (SC-11603). A plan without
 * it renders only what takes away the names an earlier deploy left ({@link RETIRE_ENCRYPTED_ENV_NAMES}).
 */
import { type DeployPlan, linuxGsmOf } from "@opscrew/plan-schema";
import { composeEnvironmentNames } from "../runtime";
import { shellQuote } from "../runtime/services";
import { PIPELINE_FACTS } from "./git-host-facts";
import { imageOutput, provisionCommand } from "./shared";

/**
 * File written beside `app.env` on the server (mode 0600, variable names only — never any values)
 * listing the names decrypted from `environment.encryptedEnvFile`, replaced together with `app.env`
 * on deploys and rollbacks (feature 116, M1).
 */
export const ENCRYPTED_ENV_NAMES_FILE = ".encrypted-env-names";

/** Shell variable holding the sorted decrypted variable names in memory during a deploy step. */
export const ENCRYPTED_ENV_NAMES_VAR = "_OPSCREW_ENCRYPTED_ENV_NAMES";

/**
 * Remote command writing {@link ENCRYPTED_ENV_NAMES_FILE} beside `app.env` in `dir`, owner-only
 * (`0600`), keeping the previous copy as `${ENCRYPTED_ENV_NAMES_FILE}.previous` for rollbacks. It
 * runs right before `app.env` is written, so no decrypted value is ever there without its name.
 * The `app.env.previous` of an earlier deploy goes first: should this run stop before it writes
 * `app.env`, a rollback then leaves the running `app.env` alone.
 */
export function encryptedEnvNamesWrite(dir: string): string {
  const path = `${dir}/${ENCRYPTED_ENV_NAMES_FILE}`;
  return `rm -f ${dir}/app.env.previous && umask 077 && { if [ -f ${path} ]; then cp -p ${path} ${path}.previous; else rm -f ${path}.previous; fi; } && cat > ${path}`;
}

/**
 * Shell command piping the in-memory decrypted variable names (never any values) into
 * {@link encryptedEnvNamesWrite} via `on`; `undefined` when `encryptedEnvFile` is absent.
 */
export function encryptedEnvNamesWriteCommand(
  plan: DeployPlan,
  dir: string,
  on: (cmd: string) => string,
): string | undefined {
  if (plan.environment?.encryptedEnvFile === undefined) return undefined;
  return `{ if [ -n "\${${ENCRYPTED_ENV_NAMES_VAR}:-}" ]; then printf '%s\\n' "\${${ENCRYPTED_ENV_NAMES_VAR}}"; fi; } | ${on(encryptedEnvNamesWrite(dir))}`;
}

/**
 * Where {@link RETIRE_ENCRYPTED_ENV_NAMES} moves the names. The name is short because a canary's
 * rollback script is close to GitHub's limit on one step.
 */
const RETIRED_NAMES = ".names.before";

/**
 * The start script's line, in the app's folder, for a plan without `encryptedEnvFile`: once the
 * switch runs this deploy's values, the names an earlier deploy decrypted no longer describe
 * `app.env`, so {@link ENCRYPTED_ENV_NAMES_FILE} moves to {@link RETIRED_NAMES} for the rollback.
 */
export const RETIRE_ENCRYPTED_ENV_NAMES = `rm -f ${RETIRED_NAMES} && { [ ! -f ${ENCRYPTED_ENV_NAMES_FILE} ] || mv ${ENCRYPTED_ENV_NAMES_FILE} ${RETIRED_NAMES}; }`;

/**
 * The same for a native game, whose deploy has no start script and no rollback: right after its
 * upload wrote `app.env` in `dir`. Nothing for any other plan.
 */
export function encryptedEnvNamesRemoval(plan: DeployPlan, dir: string): string[] {
  if (linuxGsmOf(plan) === undefined || plan.environment?.encryptedEnvFile !== undefined) return [];
  const path = `${dir}/${ENCRYPTED_ENV_NAMES_FILE}`;
  return [`rm -f ${path} ${path}.previous`];
}

/**
 * The rollback's command that takes {@link RETIRE_ENCRYPTED_ENV_NAMES} back with the earlier
 * `app.env`, only after a switch of this run: before it, the file is an earlier deploy's.
 */
export const RESTORE_ENCRYPTED_ENV_NAMES = `mv -n ${RETIRED_NAMES} ${ENCRYPTED_ENV_NAMES_FILE} 2> /dev/null || true`;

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
   * Further variables with the `app.env` of other copies of the app, such as
   * `OPSCREW_POOL_APP_ENV` for the copies on servers created on demand: each is joined with the
   * decrypted values in place, under the same checks.
   */
  alsoJoin?: readonly string[];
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

/**
 * Shared POSIX `awk` parser for decrypted SOPS dotenv output (used in both B2 mask emission and
 * B3 Compose-safe formatting). Handles:
 * - plain `KEY=value` (preserving `$`, ` #`, quotes, backslashes literally)
 * - single-quoted `KEY='value'`
 * - double-quoted `KEY="value"` (unescaping `\\`, `\"`, `\n`)
 * - raw multi-line values (continuation lines not starting with `#` or `KEY=`).
 */
const PARSE_DECRYPTED_AWK_FUNCTIONS = [
  "function unescape_dquote(s,   i, n, ch, nxt, out) {",
  '  out = ""; n = length(s)',
  "  for (i = 1; i <= n; i++) {",
  "    ch = substr(s, i, 1)",
  '    if (ch == "\\\\" && i < n) {',
  "      nxt = substr(s, i + 1, 1)",
  '      if (nxt == "n") { out = out "\\n"; i++; continue }',
  '      if (nxt == "r") { out = out "\\r"; i++; continue }',
  '      if (nxt == "t") { out = out "\\t"; i++; continue }',
  '      if (nxt == "\\"" || nxt == "\\\\") { out = out nxt; i++; continue }',
  "    }",
  "    out = out ch",
  "  }",
  "  return out",
  "}",
  "function unquote_val(v,   n, c1, c2) {",
  "  n = length(v)",
  "  if (n >= 2) {",
  "    c1 = substr(v, 1, 1); c2 = substr(v, n, 1)",
  '    if (c1 == "\\"" && c2 == "\\"") return unescape_dquote(substr(v, 2, n - 2))',
  '    if (c1 == "\\047" && c2 == "\\047") return substr(v, 2, n - 2)',
  "  }",
  "  return v",
  "}",
].join("\n");

/** The shortest line of a decrypted value that the job's log masks. */
export const MIN_MASKED_LENGTH = 4;

/**
 * POSIX `awk` program emitting `::add-mask::<escaped-line>` for the lines of every decrypted value
 * (B2). Escapes `%` -> `%25`, `\r` -> `%0D`, `\n` -> `%0A` as GitHub/Forgejo/Gitea Actions runners
 * expect.
 *
 * GitHub drops every job output that contains a masked text, so a mask on `1`, `true` or the app's
 * own name would drop the deploy job's image references. Lines under {@link MIN_MASKED_LENGTH}
 * characters, `true`, `false` and texts within `public` (the image's own public name, `$TAG` and the
 * `@sha256:` of its digest) get no mask. The digest itself isn't known here: a value of a few hex
 * digits that happens to be in it still drops the output, a very small chance. A value that short
 * under a secret's name gets a warning with the name alone.
 */
const EMIT_ADD_MASK_AWK = [
  PARSE_DECRYPTED_AWK_FUNCTIONS,
  "function mask_escape(s,   i, n, ch, out) {",
  '  out = ""; n = length(s)',
  "  for (i = 1; i <= n; i++) {",
  "    ch = substr(s, i, 1)",
  '    if (ch == "%") out = out "%25"',
  '    else if (ch == "\\r") out = out "%0D"',
  '    else if (ch == "\\n") out = out "%0A"',
  "    else out = out ch",
  "  }",
  "  return out",
  "}",
  "function emit_mask(v,   m, j, parts, line) {",
  "  v = unquote_val(v)",
  `  if (length(v) > 0 && length(v) < ${MIN_MASKED_LENGTH} && toupper(cur_key) ~ /(^|_)(SECRET|TOKEN|PASSWORD|PASSWD|PASSPHRASE|PASS|PWD|PIN|KEY|APIKEY|CREDENTIALS?)(_|$)/) print "::warning::" cur_key " in the encrypted file has fewer than ${MIN_MASKED_LENGTH} characters, so this log can\\047t mask it. If it is a secret, give it a longer value."`,
  '  m = split(v, parts, "\\n")',
  "  for (j = 1; j <= m; j++) {",
  "    line = parts[j]",
  '    sub(/\\r$/, "", line)',
  `    if (length(line) >= ${MIN_MASKED_LENGTH} && tolower(line) !~ /^(true|false)$/ && index(tolower(public), tolower(line)) == 0) print "::add-mask::" mask_escape(line)`,
  "  }",
  "}",
  "function flush_entry() {",
  '  if (has_cur) { emit_mask(cur_val); has_cur = 0; cur_key = ""; cur_val = "" }',
  "}",
  'BEGIN { has_cur = 0; cur_key = ""; cur_val = "" }',
  "{",
  '  sub(/\\r$/, "")',
  "  raw = $0",
  "  trimmed = raw",
  '  sub(/^[[:space:]]+/, "", trimmed)',
  '  if (trimmed == "" || substr(trimmed, 1, 1) == "#") { flush_entry(); next }',
  "  cand = trimmed",
  '  sub(/^export[[:space:]]+/, "", cand)',
  '  eq = index(cand, "=")',
  "  if (eq > 1) {",
  "    k = substr(cand, 1, eq - 1)",
  '    sub(/[[:space:]]+$/, "", k)',
  "    if (k ~ /^[A-Za-z_][A-Za-z0-9_]*$/) {",
  "      flush_entry()",
  "      has_cur = 1; cur_key = k; cur_val = substr(cand, eq + 1)",
  "      next",
  "    }",
  "  }",
  '  if (has_cur) cur_val = cur_val "\\n" raw',
  "}",
  "END { flush_entry() }",
].join("\n");

/**
 * POSIX `awk` program re-formatting decrypted SOPS dotenv entries using the exact `dotenvLine`
 * Compose-safe quoting rules (B3, matching `packages/agents/src/shared/app-env.ts`):
 * - safe bare characters `^[A-Za-z0-9_.,:/@+=-]*$` -> `NAME=value`
 * - no single quote and no newline -> `NAME='value'` (Compose reads `$`, ` #`, `"`, `\` literally)
 * - otherwise -> `NAME="escaped"` with `\\`, `\"`, `\n`, and `$$`.
 */
const FORMAT_COMPOSE_DOTENV_AWK = [
  PARSE_DECRYPTED_AWK_FUNCTIONS,
  "function compose_quote(v,   i, n, ch, out) {",
  "  if (v ~ /^[A-Za-z0-9_.,:\\/@+=-]*$/) return v",
  '  if (index(v, "\\047") == 0 && index(v, "\\n") == 0) return "\\047" v "\\047"',
  '  out = "\\""',
  "  n = length(v)",
  "  for (i = 1; i <= n; i++) {",
  "    ch = substr(v, i, 1)",
  '    if (ch == "\\\\") out = out "\\\\\\\\"',
  '    else if (ch == "\\"") out = out "\\\\\\""',
  '    else if (ch == "\\n") out = out "\\\\n"',
  '    else if (ch == "$") out = out "$$"',
  "    else out = out ch",
  "  }",
  '  return out "\\""',
  "}",
  "function flush_entry() {",
  '  if (has_cur) { print cur_key "=" compose_quote(unquote_val(cur_val)); has_cur = 0; cur_key = ""; cur_val = "" }',
  "}",
  'BEGIN { has_cur = 0; cur_key = ""; cur_val = "" }',
  "{",
  '  sub(/\\r$/, "")',
  "  raw = $0",
  "  trimmed = raw",
  '  sub(/^[[:space:]]+/, "", trimmed)',
  '  if (trimmed == "" || substr(trimmed, 1, 1) == "#") { flush_entry(); next }',
  "  cand = trimmed",
  '  sub(/^export[[:space:]]+/, "", cand)',
  '  eq = index(cand, "=")',
  "  if (eq > 1) {",
  "    k = substr(cand, 1, eq - 1)",
  '    sub(/[[:space:]]+$/, "", k)',
  "    if (k ~ /^[A-Za-z_][A-Za-z0-9_]*$/) {",
  "      flush_entry()",
  "      has_cur = 1; cur_key = k; cur_val = substr(cand, eq + 1)",
  "      next",
  "    }",
  "  }",
  '  if (has_cur) cur_val = cur_val "\\n" raw',
  "}",
  "END { flush_entry() }",
].join("\n");

/** POSIX `awk` program extracting only valid `KEY` names from dotenv text (never prints values). */
const DOTENV_NAMES_AWK =
  '{ sub(/\\r$/, ""); sub(/^[[:space:]]*(export[[:space:]]+)?/, ""); if ($0 ~ /^#/ || $0 == "") next; eq = index($0, "="); if (eq > 1) { k = substr($0, 1, eq - 1); sub(/[[:space:]]+$/, "", k); if (k ~ /^[A-Za-z_][A-Za-z0-9_]*$/) print pfx " " k } }';

/**
 * Shell lines that verify, decrypt through a pipe, mask decrypted lines in CI logs (where the
 * runner supports `::add-mask::`), format them with Compose-safe quoting, check for variable
 * collisions against OpsCrew's `baseVar` (D6) and `compose.yaml`'s `environment:` map (L1), and
 * join `plan.environment.encryptedEnvFile` with OpsCrew's `baseVar` in memory (`outVar`).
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
  const supportsAddMask = PIPELINE_FACTS[plan.cicd.provider].supportsAddMask;
  const composeNames = composeEnvironmentNames(plan);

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
    `${indent}    echo "Commit $_opscrew_commit has no regular encrypted file $_opscrew_enc_file, so OpsCrew has no values for that version and nothing changed. Roll back to a version built after $_opscrew_enc_file was added, or put the older code back in a new commit that keeps $_opscrew_enc_file, and deploy that." >&2`,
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

  const addMaskLines = supportsAddMask
    ? [
        'printf \'%s\\n\' "$_opscrew_dec_raw" | awk -v public="${TAG:-}@sha256:" \'',
        ...EMIT_ADD_MASK_AWK.split("\n"),
        "'",
      ]
    : [];

  const composeReservedLines =
    composeNames.length > 0
      ? [`    printf '%s\\n' ${composeNames.map((n) => shellQuote(`A ${n}`)).join(" ")}`]
      : [];

  /** Checks `$_opscrew_dec`'s names against those of the values `read` gives, then joins them in `out`. */
  const joinLines = (read: string, out: string): string[] => [
    `_opscrew_base=${read}`,
    '_opscrew_dups="$(',
    "  {",
    ...composeReservedLines,
    `    printf '%s\\n' "$_opscrew_base" | awk -v pfx=A '${DOTENV_NAMES_AWK}'`,
    `    printf '%s\\n' "$_opscrew_dec" | awk -v pfx=B '${DOTENV_NAMES_AWK}'`,
    '  } | awk \'$1 == "A" { a[$2] = 1 } $1 == "B" && ($2 in a) && !seen[$2]++ { out = (out ? out ", " : "") $2 } END { print out }\'',
    ')"',
    'if [ -n "$_opscrew_dups" ]; then',
    '  echo "Both $_opscrew_enc_file and OpsCrew define $_opscrew_dups, so nothing changed. Remove OpsCrew\'s managed variables from $_opscrew_enc_file (or unset them in OpsCrew) and deploy again." >&2',
    "  exit 1",
    "fi",
    'if [ -n "$_opscrew_base" ] && [ -n "$_opscrew_dec" ]; then',
    `  ${out}="$(printf '%s\\n%s' "$_opscrew_base" "$_opscrew_dec")"`,
    'elif [ -n "$_opscrew_dec" ]; then',
    `  ${out}="$_opscrew_dec"`,
    "else",
    `  ${out}="$_opscrew_base"`,
    "fi",
  ];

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
    'if ! _opscrew_dec_raw="$(',
    "  unset SOPS_AGE_KEY SOPS_AGE_KEY_CMD SOPS_AGE_RECIPIENTS SOPS_PGP_FP SOPS_KMS_ARN SOPS_GCP_KMS_IDS SOPS_AZURE_KEYVAULT_URLS SOPS_HC_VAULT_TRANSIT_URI SOPS_CONFIG",
    '  printf \'%s\\n\' "$_opscrew_enc" | SOPS_AGE_KEY_FILE="$_opscrew_key" "$_opscrew_sops" decrypt --input-type dotenv --output-type dotenv --filename-override "$_opscrew_enc_file" 2>/dev/null',
    ')"; then',
    "  echo \"OpsCrew could not decrypt $_opscrew_enc_file with the runner's age key, so nothing changed. Check that the runner's public key is in .sops.yaml and run \\`sops updatekeys $_opscrew_enc_file\\`.\" >&2",
    "  exit 1",
    "fi",
    ...addMaskLines,
    "_opscrew_dec=\"$(printf '%s\\n' \"$_opscrew_dec_raw\" | awk '",
    ...FORMAT_COMPOSE_DOTENV_AWK.split("\n"),
    "')\"",
    "unset _opscrew_dec_raw",
    `${ENCRYPTED_ENV_NAMES_VAR}="$(printf '%s\\n' "$_opscrew_dec" | awk '{ sub(/\\r$/, ""); eq = index($0, "="); if (eq > 1) { k = substr($0, 1, eq - 1); if (k ~ /^[A-Za-z_][A-Za-z0-9_]*$/ && !seen[k]++) print k } }' | LC_ALL=C sort)"`,
    ...joinLines(
      options.readBase === undefined ? `"\${${options.baseVar}:-}"` : `"$(${options.readBase})"`,
      outVar,
    ),
    ...(options.alsoJoin ?? []).flatMap((name) => joinLines(`"\${${name}:-}"`, name)),
    "unset _opscrew_sops _opscrew_key _opscrew_enc_file _opscrew_commit _opscrew_tree _opscrew_enc _opscrew_check _opscrew_check_rc _opscrew_plain _opscrew_dec _opscrew_base _opscrew_dups",
  ];
}
