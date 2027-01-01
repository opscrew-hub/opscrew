// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are POSIX shell syntax, not JavaScript templates.

/**
 * Runner-side decryption of an encrypted dotenv file (`environment.encryptedEnvFile`): one SOPS
 * encrypted (feature 116, FR-11609, D6, D8, SC-11602, SC-11603), or dotenvx, git-crypt, git-secret
 * or age (feature 127, FR-12704).
 *
 * Runs strictly on the user's own self-hosted runner (`server` or `host`), before anything touches
 * the target server:
 * - On normal deploy reads the committed encrypted file from the checkout; on rollback the file of
 *   the commit the rolled-back image was built from (`git cat-file blob <sha>:<path>`), which
 *   another tool or an earlier key may have encrypted: the script finds the tool from the bytes.
 * - Opens it with the key in `/srv/runners/<app>/.sops/` and what the tool's row says
 *   ({@link OPENERS}): the pinned `sops`, GnuPG, or OpsCrew's own reader in a container.
 * - Checks the ciphertext before decrypting (no plain value), naming offending variables without
 *   ever echoing a value.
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
import {
  ENCRYPTION_TOOLS,
  type EncryptionTool,
  type EncryptionToolFacts,
  KEY_FILE_VARIABLE,
  listText,
  orText,
  READER_EXIT,
} from "@opscrew/core";
import { type DeployPlan, linuxGsmOf } from "@opscrew/plan-schema";
import { isBuildValue } from "../docker/stacks";
import { composeEnvironmentNames } from "../runtime/compose-environment";
import { encryptedFilesOf } from "../runtime/encrypted-files";
import {
  ENCRYPTED_READER_FILE,
  encryptedReaderFunction,
  READ_ENCRYPTED,
  renderEncryptedReader,
} from "../runtime/encrypted-reader";
import { shellQuote } from "../runtime/services";
import { artefactsFolder } from "../runtime-dir";
import type { RenderedFile } from "../types";
import { PIPELINE_FACTS } from "./git-host-facts";
import { STEP_SCRIPTS_FOLDER } from "./long-runs";
import { buildsOnRunner, imageOutput, onRunnerMachine, opscrew, provisionCommand } from "./shared";
import { templateOf } from "./template";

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

/** Where `runner-sops` installs the pinned `sops` binary and the runner's keys. */
export function runnerSopsDir(app: string): string {
  return `/srv/runners/${app}/.sops`;
}

/**
 * The key of `tool` in `dir`, as `runnerKeyPaths` in `@opscrew/connector-ssh-host` puts it there: a
 * file, GnuPG's folder, or for a key the user gave a folder with a file for each.
 */
export function runnerKeyPath(tool: EncryptionTool, dir: string): string {
  const { key, opensWith } = ENCRYPTION_TOOLS[tool];
  if (key === "shared") return `${dir}/keys/${tool}`;
  return opensWith === "gpg" ? `${dir}/gpg` : `${dir}/age.key`;
}

/** The repository path of OpsCrew's reader, which the deploy's steps start from the checkout. */
export function encryptedReaderPath(plan: DeployPlan): string {
  return `${artefactsFolder(plan)}/${STEP_SCRIPTS_FOLDER}/${ENCRYPTED_READER_FILE}`;
}

/** OpsCrew's reader as a file of the repository; none when no one of `files` starts it. */
export function encryptedReaderFiles(
  plan: DeployPlan,
  files: readonly RenderedFile[],
): RenderedFile[] {
  const path = encryptedReaderPath(plan);
  if (!files.some(({ content }) => content.includes(path))) return [];
  return [
    {
      path,
      content: renderEncryptedReader(),
      kind: "runtime",
      mode: 0o644,
      template: templateOf("encrypted-reader"),
    },
  ];
}

/** The encrypted files of the repository that the plan's deploys decrypt. */
function decryptedFiles(plan: DeployPlan): string[] {
  const env = plan.environment?.encryptedEnvFile;
  return [...(env === undefined ? [] : [env]), ...encryptedFilesOf(plan).map(({ file }) => file)];
}

/**
 * Whether the image's build runs on the environment's runner machine, which has the key of its
 * encrypted files: with `environment.build` `runner`, and on a Git host where a runner machine
 * builds without it ({@link GitHostFacts.runnerMachineBuilds}).
 */
export function buildsOnRunnerMachine(plan: DeployPlan): boolean {
  return (
    onRunnerMachine(plan) &&
    (buildsOnRunner(plan) || PIPELINE_FACTS[plan.cicd.provider].runnerMachineBuilds)
  );
}

/**
 * The variables marked as build secrets (`buildSecret: true`) that the image's build takes from
 * `environment.encryptedEnvFile` when the file has them (FR-12710); none when the build runs where
 * the file can't be opened. The running app doesn't get them, as it gets no other build secret.
 */
export function fileBuildSecrets(plan: DeployPlan): DeployPlan["app"]["env"] {
  return plan.environment?.encryptedEnvFile === undefined || !buildsOnRunnerMachine(plan)
    ? []
    : plan.app.env.filter(({ buildSecret }) => buildSecret === true);
}

/**
 * Whether the app, or the image's build, takes `variable` from `environment.encryptedEnvFile` when
 * the file has it: every variable of the running app, and the build secrets that a build on the
 * runner machine can open the file for ({@link fileBuildSecrets}). Any other value of a build comes
 * from the Git host's secrets, which a runner of the Git host's can read.
 */
export function readsFromEncryptedFile(
  plan: DeployPlan,
  variable: Parameters<typeof isBuildValue>[0],
): boolean {
  return (
    !isBuildValue(variable) || fileBuildSecrets(plan).some(({ name }) => name === variable.name)
  );
}

/** What a build reads for {@link fileBuildSecrets}; none without any. */
export function encryptedBuildReads(plan: DeployPlan): string[] {
  const file = plan.environment?.encryptedEnvFile;
  return file === undefined || fileBuildSecrets(plan).length === 0 ? [] : [file];
}

/** What a deploy reads for its encrypted files, for the push filter; none without any. */
export function encryptedEnvReads(plan: DeployPlan): string[] {
  const files = decryptedFiles(plan);
  return files.length === 0 ? [] : [...new Set(files), encryptedReaderPath(plan)];
}

/** `actions/checkout` `with:` line so a deploy can read the encrypted files of an earlier commit. */
export function encryptedEnvCheckoutWith(plan: DeployPlan): string[] {
  return decryptedFiles(plan).length === 0 ? [] : ["    fetch-depth: 0"];
}

/**
 * Extra `env:` lines on a GitHub/Forgejo/Gitea upload step that decrypts files, so that it can tell
 * the version's commit from `$TAG` (`<name>:<40-hex>[-<env>]`), and with files for the app, which
 * are kept by version, its image.
 */
export function encryptedEnvStepEnv(
  plan: DeployPlan,
  options: { hasMode?: boolean; modeLine?: string; hasImage?: boolean } = {},
): string[] {
  if (decryptedFiles(plan).length === 0) return [];
  return [
    ...(options.hasMode === true || options.modeLine === undefined ? [] : [options.modeLine]),
    `    TAG: ${imageOutput(plan, "tag")}`,
    ...(options.hasImage === true || encryptedFilesOf(plan).length === 0
      ? []
      : [`    IMAGE: ${imageOutput(plan, "image")}`]),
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

/** The rest of those programs: each entry in `cur_key` and `cur_val`, and `flush_entry` after it. */
const READ_ENTRIES_AWK = [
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
  READ_ENTRIES_AWK,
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
  READ_ENTRIES_AWK,
].join("\n");

/**
 * POSIX `awk` program printing the value of the variable `want` as it is, with a `.` after it, so
 * that `$(…)` keeps its last line ends; nothing without the variable.
 */
const PICK_VALUE_AWK = [
  PARSE_DECRYPTED_AWK_FUNCTIONS,
  "function flush_entry() {",
  "  if (has_cur && cur_key == want) { found = 1; picked = unquote_val(cur_val) }",
  '  has_cur = 0; cur_key = ""; cur_val = ""',
  "}",
  READ_ENTRIES_AWK,
  'END { if (found) printf "%s.", picked }',
].join("\n");

/** POSIX `awk` program extracting only valid `KEY` names from dotenv text (never prints values). */
const DOTENV_NAMES_AWK =
  '{ sub(/\\r$/, ""); sub(/^[[:space:]]*(export[[:space:]]+)?/, ""); if ($0 ~ /^#/ || $0 == "") next; eq = index($0, "="); if (eq > 1) { k = substr($0, 1, eq - 1); sub(/[[:space:]]+$/, "", k); if (k ~ /^[A-Za-z_][A-Za-z0-9_]*$/) print pfx " " k } }';

/** The names of the tools whose files `opensWith` opens. */
const toolsOf = (opensWith: EncryptionToolFacts["opensWith"]): EncryptionTool[] =>
  (Object.keys(ENCRYPTION_TOOLS) as EncryptionTool[]).filter(
    (tool) => ENCRYPTION_TOOLS[tool].opensWith === opensWith,
  );

/**
 * What the script says for a key of `tool` that is missing or doesn't open `file`, in shell
 * variables: each is a whole sentence or more, after what happened.
 */
function keyHelp(
  tool: EncryptionTool,
  file: string,
  { provision, status }: Record<"provision" | "status", string>,
): string[] {
  const { key, keyName, keyVariables, addKey } = ENCRYPTION_TOOLS[tool];
  const give = `Set ${orText([
    ...(keyVariables?.("") ?? []).map((name) => `${name} to the key`),
    `${KEY_FILE_VARIABLE} to the path of its key file`,
  ])}, and run \`${provision}\` again: it checks that the key opens ${file} before it changes anything, then gives it to the runner.`;
  const [missing, wrong] =
    key === "shared"
      ? [give, give]
      : [
          `Run \`${provision}\` to make one. ${addKey(file)}.`,
          `${addKey(file)}. \`${status}\` shows the public key.`,
        ];
  return [
    `_opscrew_key_name=${shellQuote(`${tool} ${keyName}`.replace(/^(\S+) \1 /, "$1 "))}`,
    `_opscrew_missing=${shellQuote(missing)}`,
    `_opscrew_wrong=${shellQuote(wrong)}`,
  ];
}

/** `message` on standard error and the end of the deploy, where only names were read so far. */
export const stop = (message: string): string[] => [`echo "${message}" >&2`, "exit 1"];

const NO_KEY = stop(
  "The runner has no $_opscrew_key_name for $_opscrew_enc_file ($_opscrew_key), so nothing changed. $_opscrew_missing",
);
const WRONG_KEY = [
  'if [ -n "$_opscrew_commit" ]; then',
  '  _opscrew_wrong="$_opscrew_wrong For this older version, put its code back in a new commit with $_opscrew_enc_file as it is now, and deploy that."',
  "fi",
  ...stop(
    "The runner's $_opscrew_key_name doesn't open $_opscrew_enc_file, so nothing changed. $_opscrew_wrong",
  ),
];
const NO_READER = stop(
  "OpsCrew's reader of encrypted files didn't start in Docker on the runner, so nothing changed. The message above says why.",
);
/** After the reader ended with `$_opscrew_rc`: its own message, without a value, is in the log. */
const READER_STOPPED = [
  'case "$_opscrew_rc" in',
  "  0) ;;",
  `  ${READER_EXIT.file}) ${stop("OpsCrew can't use $_opscrew_enc_file, so nothing changed. The message above says why.").join("; ")} ;;`,
  `  ${READER_EXIT.noKey})`,
  ...NO_KEY,
  "    ;;",
  `  ${READER_EXIT.wrongKey})`,
  ...WRONG_KEY,
  "    ;;",
  "  *)",
  ...NO_READER,
  "    ;;",
  "esac",
];

/**
 * What the scripts below leave: `dotenv`, plain dotenv lines in `$_opscrew_dec_raw`, or `file`, the
 * file's own bytes as one line of base64 in `$_opscrew_b64`, since a shell variable holds no NUL.
 */
export type OpenedAs = "dotenv" | "file";

/** `$_opscrew_b64` from what `command` prints, and `$_opscrew_rc` when any part of it fails. */
const toBase64 = (command: string) =>
  `_opscrew_b64="$(set -o pipefail; ${command} | base64 | tr -d '\\n')" || _opscrew_rc=$?`;

/** The variables of the job that would give sops another key than the runner's. */
const UNSET_SOPS =
  "unset SOPS_AGE_KEY SOPS_AGE_KEY_CMD SOPS_AGE_RECIPIENTS SOPS_PGP_FP SOPS_KMS_ARN SOPS_GCP_KMS_IDS SOPS_AZURE_KEYVAULT_URLS SOPS_HC_VAULT_TRANSIT_URI SOPS_CONFIG";

/** {@link OPENERS}' `sops` for a dotenv file, whose values it checks before it decrypts. */
const SOPS_DOTENV: readonly string[] = [
  '_opscrew_enc="$(_opscrew_cipher)"',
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
  `  ${UNSET_SOPS}`,
  '  printf \'%s\\n\' "$_opscrew_enc" | SOPS_AGE_KEY_FILE="$_opscrew_key" "$_opscrew_sops" decrypt --input-type dotenv --output-type dotenv --filename-override "$_opscrew_enc_file" 2>/dev/null',
  ')"; then',
  "  echo \"OpsCrew could not decrypt $_opscrew_enc_file with the runner's age key, so nothing changed. Check that the runner's public key is in .sops.yaml and run \\`sops updatekeys $_opscrew_enc_file\\`.\" >&2",
  "  exit 1",
  "fi",
];

/** What sops ends with when none of its keys opens the file. */
const SOPS_NO_KEY = 128;

/** The same for any other file, whose format sops tells from its name. A plain value may be meant. */
const SOPS_FILE: readonly string[] = [
  "_opscrew_rc=0",
  toBase64(
    `{ ${UNSET_SOPS}; _opscrew_cipher | SOPS_AGE_KEY_FILE="$_opscrew_key" "$_opscrew_sops" decrypt --filename-override "$_opscrew_enc_file" 2> /dev/null; }`,
  ),
  'case "$_opscrew_rc" in',
  "  0) ;;",
  `  ${SOPS_NO_KEY})`,
  ...WRONG_KEY,
  "    ;;",
  "  *)",
  ...stop(
    "$_opscrew_enc_file is damaged, or was changed without sops, so nothing changed. Put back its last good version, and change it with \\`sops edit $_opscrew_enc_file\\`.",
  ),
  "    ;;",
  "esac",
];

/**
 * The script for each way to open a file: it reads the encrypted bytes from `_opscrew_cipher` and
 * the key at `$_opscrew_key`, and leaves the plain text as {@link OpenedAs} says, or stops.
 */
const OPENERS: Readonly<
  Record<
    EncryptionToolFacts["opensWith"],
    (context: { dir: string; provision: string; as: OpenedAs }) => string[]
  >
> = {
  reader: ({ as }) => [
    'if [ ! -e "$_opscrew_key" ] || [ -L "$_opscrew_key" ]; then',
    ...NO_KEY,
    "fi",
    "_opscrew_rc=0",
    as === "dotenv"
      ? `_opscrew_dec_raw="$(_opscrew_cipher | ${READ_ENCRYPTED} "$_opscrew_key" "$_opscrew_tool" /key "$_opscrew_enc_file" --dotenv)" || _opscrew_rc=$?`
      : toBase64(
          `_opscrew_cipher | ${READ_ENCRYPTED} "$_opscrew_key" "$_opscrew_tool" /key "$_opscrew_enc_file"`,
        ),
    ...READER_STOPPED,
  ],
  // GnuPG can end well without having decrypted anything, so what it says it did is read first.
  gpg: ({ provision, as }) => [
    "if ! command -v gpg > /dev/null 2>&1; then",
    ...stop(
      `GnuPG isn't installed on the runner's machine, so nothing changed. Run \\\`${provision}\\\`, which says how to install it.`,
    ),
    "fi",
    'if [ ! -d "$_opscrew_key" ] || [ -L "$_opscrew_key" ]; then',
    ...NO_KEY,
    "fi",
    '_opscrew_gpg() { _opscrew_cipher | gpg --homedir "$_opscrew_key" --batch --no-tty --quiet --yes "$@" --decrypt 2> /dev/null; }',
    '_opscrew_gpg_end() { gpgconf --homedir "$_opscrew_key" --kill all > /dev/null 2>&1 || true; }',
    '_opscrew_check="$(_opscrew_gpg --status-fd 1 --output /dev/null || true)"',
    'case "$_opscrew_check" in',
    '  *"[GNUPG:] DECRYPTION_OKAY"*) ;;',
    "  *)",
    "    _opscrew_gpg_end",
    '    case "$_opscrew_check" in',
    '      *"[GNUPG:] DECRYPTION_INFO "*) ;;',
    '      *"[GNUPG:] NO_SECKEY "*)',
    ...WRONG_KEY,
    "        ;;",
    "    esac",
    ...stop(
      "$_opscrew_enc_file is cut off, was changed or isn't encrypted with GnuPG, so nothing changed. Encrypt it again from the plain file.",
    ),
    "    ;;",
    "esac",
    "_opscrew_rc=0",
    as === "dotenv"
      ? '_opscrew_plain="$(_opscrew_gpg)" || _opscrew_rc=$?'
      : toBase64("_opscrew_gpg"),
    "_opscrew_gpg_end",
    'if [ "$_opscrew_rc" -ne 0 ]; then',
    ...stop(
      "GnuPG stopped while it decrypted $_opscrew_enc_file, so nothing changed. Deploy again.",
    ),
    "fi",
    ...(as === "dotenv"
      ? [
          `_opscrew_dec_raw="$(printf '%s\\n' "$_opscrew_plain" | ${READ_ENCRYPTED} "" --plain "$_opscrew_enc_file")" || _opscrew_rc=$?`,
          "unset _opscrew_plain",
          ...READER_STOPPED,
        ]
      : []),
  ],
  sops: ({ dir, provision, as }) => [
    `_opscrew_sops=${shellQuote(`${dir}/sops`)}`,
    'if [ ! -f "$_opscrew_sops" ] || [ -L "$_opscrew_sops" ] || [ ! -x "$_opscrew_sops" ]; then',
    `  echo "The runner's sops binary ($_opscrew_sops) is missing, so nothing changed. Run \\\`${provision}\\\` to install it." >&2`,
    "  exit 1",
    "fi",
    'if [ ! -f "$_opscrew_key" ] || [ -L "$_opscrew_key" ] || [ ! -s "$_opscrew_key" ]; then',
    `  echo "The runner's age key ($_opscrew_key) is missing, so nothing changed. Run \\\`${provision}\\\` to create it and add its public key to .sops.yaml." >&2`,
    "  exit 1",
    "fi",
    ...(as === "dotenv" ? SOPS_DOTENV : SOPS_FILE),
  ],
};

/** How a file that SOPS encrypted shows without a container, in `_opscrew_cipher`'s output. */
const SOPS_MARK: Readonly<Record<OpenedAs, string>> = {
  dotenv: "grep -ac '^sops_mac='",
  file: "grep -acF 'ENC[AES256_GCM,'",
};

/** Stands for `$_opscrew_enc_file` in a text that {@link openLines} writes. */
const ANY_FILE = "@FILE@";

/**
 * The lines that open the file `_opscrew_cipher` prints, named by `$_opscrew_enc_file`: they find
 * its tool from the bytes, then its key on the runner, and leave its text as `as` says, or stop.
 * `file` is its path for the messages; without one they name `$_opscrew_enc_file`, so that the
 * lines serve any file. The reader's function ({@link encryptedReaderFunction}) comes before them.
 */
export function openLines(
  plan: DeployPlan,
  { file = ANY_FILE, sopsDir, as }: { file?: string; sopsDir: string; as: OpenedAs },
): string[] {
  const provision = provisionCommand(plan);
  const status = opscrew(plan, "status");
  const all = Object.keys(ENCRYPTION_TOOLS) as EncryptionTool[];
  const tools = as === "file" ? all.filter((tool) => ENCRYPTION_TOOLS[tool].anyFile) : all;
  const variablesOnly = all.filter((tool) => !tools.includes(tool));
  return [
    // A file of SOPS's needs no container. For any other the reader says which tool's it is.
    `_opscrew_tool=${toolsOf("sops")[0]}`,
    `if [ "$(_opscrew_cipher | LC_ALL=C ${SOPS_MARK[as]} || true)" = 0 ]; then`,
    `  if ! _opscrew_tool="$(_opscrew_cipher | ${READ_ENCRYPTED} "" --tool "$_opscrew_enc_file")"; then`,
    ...NO_READER,
    "  fi",
    "fi",
    'case "$_opscrew_tool" in',
    ...tools.flatMap((tool) => [
      `  ${tool})`,
      `_opscrew_key=${shellQuote(runnerKeyPath(tool, sopsDir))}`,
      ...(as === "dotenv" && ENCRYPTION_TOOLS[tool].opensWith === "sops"
        ? []
        : keyHelp(tool, file, { provision, status }).map((line) =>
            line.replaceAll(ANY_FILE, `'"$_opscrew_enc_file"'`),
          )),
      "    ;;",
    ]),
    ...(variablesOnly.length === 0
      ? []
      : [
          `  ${variablesOnly.join(" | ")})`,
          ...stop(
            `$_opscrew_tool encrypts the values of a dotenv file, not a file the app reads, so nothing changed. Name $_opscrew_enc_file as environment.encryptedEnvFile, and the app gets its values as environment variables, or encrypt the file with ${orText(tools)}.`,
          ),
          "    ;;",
        ]),
    "  *)",
    ...stop(
      `$_opscrew_enc_file isn't encrypted with a tool OpsCrew can open (${listText(tools)}), or it is damaged, so nothing changed. If it is plain text, encrypt it, and replace every secret that was in it.`,
    ),
    "    ;;",
    "esac",
    'case "$_opscrew_tool" in',
    ...(Object.keys(OPENERS) as (keyof typeof OPENERS)[]).flatMap((opensWith) => [
      `  ${toolsOf(opensWith)
        .filter((tool) => tools.includes(tool))
        .join(" | ")})`,
      ...OPENERS[opensWith]({ dir: sopsDir, provision, as }),
      "    ;;",
    ]),
    "esac",
  ];
}

/** `$_opscrew_enc_file` is read from the checkout: it has to be a file there. */
const readCheckoutLines = (indent: string): string[] => [
  `${indent}if [ ! -f "$_opscrew_enc_file" ] || [ -L "$_opscrew_enc_file" ] || [ ! -s "$_opscrew_enc_file" ]; then`,
  `${indent}  echo "Encrypted environment file $_opscrew_enc_file is missing, empty, or a symbolic link, so nothing changed." >&2`,
  `${indent}  exit 1`,
  `${indent}fi`,
  `${indent}_opscrew_commit=""`,
];

/**
 * The lines that open `environment.encryptedEnvFile` (`file`) into `$_opscrew_dec_raw` and mask its
 * values in the log where the runner can; `readCiphertext` says which commit's file it is.
 */
function openValuesLines(
  plan: DeployPlan,
  file: string,
  sopsDir: string,
  readCiphertext: readonly string[],
): string[] {
  return [
    "set +x",
    `_opscrew_enc_file=${shellQuote(file)}`,
    ...readCiphertext,
    "_opscrew_cipher() {",
    '  if [ -n "$_opscrew_commit" ]; then git cat-file blob "$_opscrew_commit:$_opscrew_enc_file"; else cat "$_opscrew_enc_file"; fi',
    "}",
    ...encryptedReaderFunction(`$PWD/${encryptedReaderPath(plan)}`),
    ...openLines(plan, { file, sopsDir, as: "dotenv" }),
    ...(PIPELINE_FACTS[plan.cicd.provider].supportsAddMask
      ? [
          'printf \'%s\\n\' "$_opscrew_dec_raw" | awk -v public="${TAG:-}@sha256:" \'',
          ...EMIT_ADD_MASK_AWK.split("\n"),
          "'",
        ]
      : []),
  ];
}

/** The encrypted file's Git blob id, of which {@link encryptedBuildLines} sets the first part. */
export const ENCRYPTED_FILE_ID = "_opscrew_file_id";

/**
 * The lines that give an image's build its secrets from `environment.encryptedEnvFile`
 * ({@link fileBuildSecrets}, FR-12710): they open the file as a deploy does, and add a `--secret`
 * to the shell's arguments (`"$@"`) for each variable it has, whose value only the build's command
 * gets, in its environment: none is written to a file. `stored` is the shell condition that the Git
 * host's own secrets have the variable `$_opscrew_name`, in which case a value in the file too
 * stops the build, as one without either does unless the app can do without it. With `empty` the
 * build gets an empty value for that one, for a builder that has every name from the start.
 *
 * {@link ENCRYPTED_FILE_ID} is then the start of the file's Git blob id, which everyone who can read
 * the repository has already (D9): a build that has it in its cache key runs again when the file
 * changed, which a secret alone never does. It is empty when the build takes nothing from the file.
 */
export function encryptedBuildLines(
  plan: DeployPlan,
  { stored, empty = false }: { stored: string; empty?: boolean },
): string[] {
  const file = plan.environment?.encryptedEnvFile;
  const variables = fileBuildSecrets(plan);
  if (file === undefined || variables.length === 0) return [];
  const optional = variables.filter((one) => one.optional === true).map(({ name }) => name);
  return [
    "# The build's secrets that the repository's encrypted file has, straight into the build (FR-12710).",
    ...openValuesLines(plan, file, runnerSopsDir(plan.app.name), readCheckoutLines("")),
    "_opscrew_pick() {",
    '  printf \'%s\\n\' "$_opscrew_dec_raw" | awk -v want="$1" \'',
    ...PICK_VALUE_AWK.split("\n"),
    "'",
    "}",
    `${ENCRYPTED_FILE_ID}=""`,
    `for _opscrew_name in ${variables.map(({ name }) => name).join(" ")}; do`,
    '  _opscrew_value="$(_opscrew_pick "$_opscrew_name")"',
    '  _opscrew_value="${_opscrew_value%.}"',
    `  if ${stored}; then`,
    '    if [ -n "$_opscrew_value" ]; then',
    `      echo "Both $_opscrew_enc_file and the Git host's secrets have a value for $_opscrew_name, so nothing was built. Take it out of $_opscrew_enc_file, or remove the other one with \\\`${opscrew(plan, "values unset")} $_opscrew_name\\\`, and run this again." >&2`,
    "      exit 1",
    "    fi",
    "    continue",
    "  fi",
    '  if [ -z "$_opscrew_value" ]; then',
    ...(optional.length === variables.length
      ? []
      : [
          ...(optional.length === 0
            ? []
            : [`    case "$_opscrew_name" in ${optional.join(" | ")}) ;; *)`]),
          '    echo "The build needs $_opscrew_name, a build secret in the plan, and $_opscrew_enc_file has no value for it, so nothing was built. Add it to $_opscrew_enc_file and push." >&2',
          "    exit 1",
          ...(optional.length === 0 ? [] : ["    ;; esac"]),
        ]),
    empty ? "    :" : "    continue",
    "  fi",
    '  export "OPSCREW_FILE_SECRET_$_opscrew_name=$_opscrew_value"',
    '  set -- "$@" --secret "id=$_opscrew_name,env=OPSCREW_FILE_SECRET_$_opscrew_name"',
    `  ${ENCRYPTED_FILE_ID}="$(git hash-object --no-filters "$_opscrew_enc_file" | cut -c 1-40)"`,
    "done",
    "unset _opscrew_dec_raw _opscrew_value _opscrew_enc _opscrew_plain",
  ];
}

/**
 * The line that makes each `RUN` of a Dockerfile's build run again once the encrypted file changed
 * ({@link ENCRYPTED_FILE_ID}, FR-12711). BuildKit leaves a secret's value out of its cache key. The
 * name of the machine a `RUN` sees is in that key, yet not in the image or its history. None
 * without {@link fileBuildSecrets}.
 */
export function rebuildWhenFileChanged(plan: DeployPlan): string[] {
  return fileBuildSecrets(plan).length === 0
    ? []
    : [
        `if [ -n "$${ENCRYPTED_FILE_ID}" ]; then set -- "$@" --build-arg "BUILDKIT_SANDBOX_HOSTNAME=opscrew-$${ENCRYPTED_FILE_ID}"; fi`,
      ];
}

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
  const outVar = options.outVar ?? options.baseVar;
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

  // A build secret of the file's goes to the image's build alone.
  const builds = fileBuildSecrets(plan).map(({ name }) => `/^${name}=/d`);
  const buildOnly =
    builds.length === 0
      ? []
      : [`_opscrew_dec="$(printf '%s\\n' "$_opscrew_dec" | sed '${builds.join("; ")}')"`];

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
    "# Decrypt the repository's dotenv file through a pipe and join it with OpsCrew's values (FR-11609, FR-12704).",
    ...openValuesLines(plan, file, sopsDir, readCiphertext),
    "_opscrew_dec=\"$(printf '%s\\n' \"$_opscrew_dec_raw\" | awk '",
    ...FORMAT_COMPOSE_DOTENV_AWK.split("\n"),
    "')\"",
    "unset _opscrew_dec_raw",
    ...buildOnly,
    `${ENCRYPTED_ENV_NAMES_VAR}="$(printf '%s\\n' "$_opscrew_dec" | awk '{ sub(/\\r$/, ""); eq = index($0, "="); if (eq > 1) { k = substr($0, 1, eq - 1); if (k ~ /^[A-Za-z_][A-Za-z0-9_]*$/ && !seen[k]++) print k } }' | LC_ALL=C sort)"`,
    ...joinLines(
      options.readBase === undefined ? `"\${${options.baseVar}:-}"` : `"$(${options.readBase})"`,
      outVar,
    ),
    ...(options.alsoJoin ?? []).flatMap((name) => joinLines(`"\${${name}:-}"`, name)),
    "unset _opscrew_sops _opscrew_key _opscrew_enc_file _opscrew_commit _opscrew_tree _opscrew_enc _opscrew_check _opscrew_check_rc _opscrew_plain _opscrew_dec _opscrew_base _opscrew_dups",
    "unset _opscrew_tool _opscrew_key_name _opscrew_missing _opscrew_wrong _opscrew_rc _opscrew_mount",
  ];
}
