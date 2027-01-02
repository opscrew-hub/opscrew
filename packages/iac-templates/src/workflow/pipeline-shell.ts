// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell syntax, not JavaScript templates.
import { CLOSED_FILE, NOT_DEPLOYED_REASONS } from "@opscrew/core";
import {
  APP_SERVER,
  type DeployPlan,
  linuxGsmOf,
  releasedByUser,
  servicesOn,
  snapshotOffsiteOf,
} from "@opscrew/plan-schema";
import { initStepsFor } from "../catalog";
import {
  additionsPath,
  appDir,
  BASIC_AUTH_FILE,
  basicAuthShellCheck,
  basicAuthShellRender,
  basicAuthSiteFor,
  CLOSED_HEADER,
  canClose,
  EDGE_DIR,
  edgeProxy,
} from "../edge";
import { certbotHosts, type RuntimeContext, renderRuntimeFiles } from "../runtime";
import { hasSupportingServices } from "../runtime/linuxgsm";
import { shellQuote } from "../runtime/services";
import { runtimeDir } from "../runtime-dir";
import { tunnelMode } from "../tunnel";
import { agentConnectionLines, agentUploadLines, agentVariables, withRunId } from "./agent";
import { deployJobValues } from "./deploy-values";
import {
  COMMIT_LABEL,
  pipelineDeployedLines,
  sayHeld,
  sayNotDeployed,
  saysDeployed,
} from "./deployed-line";
import {
  decryptEncryptedEnvLines,
  encryptedBuildLines,
  encryptedEnvNamesRemoval,
  encryptedEnvNamesWriteCommand,
  rebuildWhenFileChanged,
} from "./encrypted-env";
import {
  openEncryptedFilesLines,
  putEncryptedFilesLines,
  type VersionCommit,
} from "./encrypted-files";
import {
  gameAgentConnectionLines,
  gameAgentUploadLines,
  gameAgentVariables,
  nativeGameAgentLines,
} from "./game-agent";
import { gameReleaseLines } from "./game-release";
import { PIPELINE_FACTS } from "./git-host-facts";
import { linuxGsmCheckScript } from "./linuxgsm";
import { readSecretName, storedValues } from "./secret-store";
import {
  DEPLOY_SECRETS,
  deploySecretName,
  deploySecretSource,
  hasReleaseDbEnv,
  hasWorkerDbEnv,
  provisionCommand,
  RELEASE_DB_ENV,
  runbookFilePath,
  SSH_KEEP_ALIVE,
  serviceEnvSecret,
  uploadDir,
  WORKER_DB_ENV,
} from "./shared";
import { OFFSITE_ENV_FILE, OFFSITE_ENV_SECRET } from "./snapshot-script";
import { snapshotParts } from "./snapshots";
import {
  CONTROLLERS_DIR,
  dockerConfig,
  type EdgeFiles,
  HELD_ROLLBACK,
  HELD_STOP_TEXT,
  heldProbe,
  heldSaid,
  KEEP_ENV,
  KEPT_START_SCRIPT,
  lastDeployRemoval,
  pausedProbe,
  pausedRefusalLines,
  rollbackCommands,
  START_OUTCOME,
  switchCommands,
} from "./switch";
import { orUploadFailed, uploadPlace, uploadStart } from "./uploads";

/** File recording the image and mode being deployed so the rollback step/after-script can restore on failure. */
export const ROLLBACK_TARGET_FILE = ".opscrew-rollback.target";

/**
 * The shell of the pipelines OpsCrew writes for platforms other than GitHub (GitLab CI, Azure
 * Pipelines): the steps that build the image and deploy it to the server, without any platform's
 * CI syntax. Each platform's renderer wraps them in its own jobs and passes in its own variables.
 */

/**
 * The shell functions a job defines before any value reaches the server's shell, where it is
 * parsed again: a pipeline variable can replace even a platform's predefined variables on a project
 * that allows them. `safe_word NAME VALUE` refuses an empty value, one starting with `-`, and any
 * character outside an image reference's or a host's (letters, digits, `./:@_-`, spelt out so no
 * locale widens a range); `image_digest NAME VALUE BASE` refuses anything but
 * `BASE@sha256:<64 lower-case hex>`. Either stops the job before anything changes.
 */
const HOST_GUARDS = [
  'refuse_value() { echo "The value of $1 is not one OpsCrew passes on to the server, so nothing changed. Start the pipeline without pipeline variables." >&2; exit 1; }',
  'safe_word() { case "$2" in "" | -* | *[!ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789./:@_-]*) refuse_value "$1" ;; esac; }',
].join("\n");

export const GUARD_FUNCTIONS = [
  HOST_GUARDS,
  'image_digest() { case "$2" in "$3"@sha256:*) ;; *) refuse_value "$1" ;; esac; _hex="${2#"$3"@sha256:}"; case "$_hex" in "" | *[!0123456789abcdef]*) refuse_value "$1" ;; esac; if [ "${#_hex}" -ne 64 ]; then refuse_value "$1"; fi; }',
].join("\n");

/**
 * Prints the variable `varName`'s value. With `files` (GitLab's File variables, Azure's secure
 * file), a value that names a file stands for that file's content; without, a value is always the
 * text itself, so a value a run brings can't make the job read one of the machine's files.
 */
export function readVar(varName: string, files: boolean): string {
  return files
    ? `if [ -f "\${${varName}:-}" ]; then cat "\${${varName}}"; else printf '%s\\n' "\${${varName}:-}"; fi`
    : `printf '%s\\n' "\${${varName}:-}"`;
}

/**
 * Non-secret target SSH host and `known_hosts` lines pinned directly into the rendered pipeline
 * file so a run-time variable (such as `OPSCREW_HOST` on Bitbucket Cloud) can never redirect a
 * deploy. `"unpinned"` fails closed until `opscrew provision` pins the server's host and key.
 */
export type PinnedSshTarget = { host: string; knownHosts: string } | "unpinned";

/**
 * The SSH connection to the server: `before`, then the deploy key and the known hosts (each a
 * value, or with `files` a value or a file: {@link readVar}) in `dir` (`~/.ssh`, or a folder of
 * the job's own: a shell word without spaces), `$SSH_OPTS`, and `$DEPLOY_HOST`. When
 * `pinnedTarget` is set, the host and `known_hosts` are written directly from the rendered
 * pipeline file and never read from environment variables.
 */
export function sshPreamble(
  plan: DeployPlan,
  sshPort: number,
  o: { files: boolean; dir?: string; before?: string[]; pinnedTarget?: PinnedSshTarget },
): string[] {
  const dir = o.dir ?? "~/.ssh";
  const hostVar = deploySecretName(plan, DEPLOY_SECRETS.host);
  const keyVar = deploySecretName(plan, DEPLOY_SECRETS.sshKey);
  const knownVar = deploySecretName(plan, DEPLOY_SECRETS.knownHosts);
  if (o.pinnedTarget === "unpinned") {
    return [
      "set -eu",
      'echo "Server host and SSH host key are not pinned in this pipeline file yet. Run opscrew provision to pin them before deploying." >&2',
      "exit 1",
    ];
  }
  const write = (name: string, file: string) =>
    o.files
      ? `if [ -f "\${${name}:-}" ]; then cp "\${${name}}" ${file}; else printf '%s\\n' "\${${name}:-}" > ${file}; fi`
      : `printf '%s\\n' "\${${name}:-}" > ${file}`;
  const knownHostsLines =
    o.pinnedTarget !== undefined
      ? [
          `cat <<'OPSCREW_PINNED_HOSTS_EOF' > ${dir}/known_hosts\n${o.pinnedTarget.knownHosts.trim()}\nOPSCREW_PINNED_HOSTS_EOF`,
        ]
      : [write(knownVar, `${dir}/known_hosts`)];
  const deployHostLine =
    o.pinnedTarget !== undefined
      ? `DEPLOY_HOST=${shellQuote(o.pinnedTarget.host.trim())}`
      : `DEPLOY_HOST="$(${readVar(hostVar, o.files)} | tr -d '\\r\\n')"`;
  return [
    "set -eu",
    ...(o.before ?? []),
    `mkdir -p ${dir} && chmod 700 ${dir}`,
    write(keyVar, `${dir}/id_deploy`),
    `chmod 600 ${dir}/id_deploy`,
    ...knownHostsLines,
    `chmod 644 ${dir}/known_hosts`,
    `SSH_OPTS="-i ${dir}/id_deploy -p ${sshPort} -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=${dir}/known_hosts ${SSH_KEEP_ALIVE}"`,
    deployHostLine,
  ];
}

/**
 * The check, before a build on a machine of the user's own (an agent pool, a Bitbucket runner), that
 * it reaches the server at `$DEPLOY_HOST` and that the server answers with its pinned host key.
 * It logs in with nothing: no key and no password leaves the machine. `known` is a command that
 * prints the pinned keys, `dir` a shell word: the folder it makes and removes; `whose` names the
 * machine (`runner`, `agent`).
 */
export function reachCheck(
  o: { known: string; dir: string; whose: "runner" | "agent" },
  sshPort: number,
): string {
  const stop = (message: string) => `echo ${shellQuote(message)} >&2; exit 1`;
  return [
    `REACH_DIR=${o.dir}`,
    'mkdir -p "$REACH_DIR"',
    `(${o.known}) > "$REACH_DIR/known_hosts"`,
    `REACHED="$( LC_ALL=C ssh -F /dev/null -p ${sshPort} -o BatchMode=yes -o ConnectTimeout=10 -o StrictHostKeyChecking=yes -o UserKnownHostsFile="$REACH_DIR/known_hosts" -o GlobalKnownHostsFile=/dev/null -o PreferredAuthentications=none "deploy@$DEPLOY_HOST" true 2>&1 < /dev/null)" || true`,
    'rm -rf "$REACH_DIR"',
    'case "$REACHED" in',
    // With what the server would accept in brackets: only a server's own answer has that.
    '  *"Permission denied ("*) ;;',
    `  *"Host key verification failed"*) ${stop("Another machine answered at your server's address, or the server has a new SSH host key. Nothing was built or sent to it. If you replaced the server or its key, run `opscrew provision` again.")} ;;`,
    `  *"not found"*) ${stop(`This ${o.whose} has no SSH client, which the deploy needs. Install one on it, then run the pipeline again.`)} ;;`,
    `  *) ${stop(`This ${o.whose} can't reach your server's SSH port (${sshPort}), so nothing was built or sent. Run it on a machine in the same network as the server, check that the server is on and that its firewall lets that network in, then run the pipeline again.`)} ;;`,
    "esac",
  ].join("\n");
}

/** An env file the deploy writes on the server, and the secret it comes from. */
export interface PipelineEnvFile {
  file: string;
  variable: string;
}

/**
 * The env files the deploy writes in the app's folder: `app.env`, `release.db.env` and
 * `worker.db.env` when the plan has them, each service's, and `offsite.env` beside offsite
 * snapshots.
 */
export function pipelineEnvFiles(plan: DeployPlan): PipelineEnvFile[] {
  const files: PipelineEnvFile[] = [
    { file: "app.env", variable: readSecretName(plan, DEPLOY_SECRETS.appEnv) },
  ];
  if (hasReleaseDbEnv(plan)) {
    files.push({
      file: RELEASE_DB_ENV.file,
      variable: readSecretName(plan, RELEASE_DB_ENV.secret),
    });
  }
  if (hasWorkerDbEnv(plan)) {
    files.push({
      file: WORKER_DB_ENV.file,
      variable: readSecretName(plan, WORKER_DB_ENV.secret),
    });
  }
  for (const service of servicesOn(plan, APP_SERVER)) {
    files.push({
      file: `${service.name}.env`,
      variable: readSecretName(plan, serviceEnvSecret(service.name)),
    });
  }
  if (snapshotOffsiteOf(plan) !== undefined && snapshotParts(plan, APP_SERVER).length > 0) {
    files.push({
      file: OFFSITE_ENV_FILE,
      variable: readSecretName(plan, OFFSITE_ENV_SECRET),
    });
  }
  return files;
}

/**
 * A container game's agent (#589): its address and token into `game-agent.env`, and its folders,
 * audit file and ids, as GitHub's upload prepares them ({@link gameAgentUploadLines}). Each value
 * is printed by `read` ({@link readVar}), whose line end is left out; without one it is empty, and
 * the agent stands by. On Bitbucket one variable holds both, which `check`, run before anything
 * reaches the server, has read ({@link gameAgentConnectionLines}).
 */
function gameAgentLines(
  plan: DeployPlan,
  dir: string,
  on: (cmd: string) => string,
  read: (name: string) => string,
): { check: string[]; write: string[] } {
  const [url, token] = linuxGsmOf(plan) === undefined ? gameAgentVariables(plan) : [];
  if (url === undefined) return { check: [], write: [] };
  const write = (read: { url: string; token: string }) =>
    gameAgentUploadLines(plan, dir, on, read).map((line) => orUploadFailed(line.trim()));
  if (token === undefined) {
    return {
      check: gameAgentConnectionLines(url),
      write: write({ url: "$_agent_url", token: "$_agent_token" }),
    };
  }
  // Spaced: `$((` would start an arithmetic expansion.
  const value = (name: string) => `$( (${read(name)}) | tr -d '\\r\\n')`;
  return { check: [], write: write({ url: value(url), token: value(token) }) };
}

/**
 * OpsCrew's agent for the dashboard (#667): `agent.env`, the deploy user's ids and the progress, as
 * GitHub's upload writes them ({@link agentUploadLines}), from the host's own variables, each a
 * variable or a file as for a game's agent. Where one variable holds both, `check` reads it and
 * refuses another form before anything reaches the server. `guard` refuses a run id that isn't one
 * before the start script's shell gets it.
 */
function serverAgentLines(
  plan: DeployPlan,
  dir: string,
  on: (cmd: string) => string,
  readFrom: (name: string) => string,
): { check: string[]; guard: string[]; write: string[] } {
  const runId = runIdVariable(plan);
  const [url = "", token] = agentVariables(plan);
  const value = (name: string) => `$( (${readFrom(name)}) | tr -d '\\r\\n')`;
  const read =
    token === undefined
      ? { url: "$_dashboard_url", token: "$_dashboard_token" }
      : { url: value(url), token: value(token) };
  return {
    check: token === undefined ? agentConnectionLines(url) : [],
    guard: runId === undefined ? [] : [`safe_word ${runId} "\${${runId}:-}"`],
    write: agentUploadLines(dir, on, plan, {
      ...read,
      run: runId === undefined ? "0" : `$${runId}`,
    }).map((line) => orUploadFailed(line.trim())),
  };
}

/** The Git host's variable with its run's id; none where no pipeline runs (`environment.runner: none`). */
function runIdVariable(plan: DeployPlan): string | undefined {
  return releasedByUser(plan) ? undefined : PIPELINE_FACTS[plan.cicd.provider].runId;
}

function runtimeUploadPaths(
  plan: DeployPlan,
  includeAdditions: boolean,
  serverAgent: RuntimeContext["serverAgent"],
): string[] {
  const dir = runtimeDir(plan);
  const top = renderRuntimeFiles(plan, { serverAgent }).map(
    (file) => `${dir}/${file.path.slice(dir.length + 1).split("/")[0]}`,
  );
  return [
    `${dir}/compose.yaml`,
    ...new Set(top),
    ...(includeAdditions ? [additionsPath(plan)] : []),
  ];
}

/** A set of build values: the shell's test that there are any, and the commands that print them. */
export interface BuildValues {
  has: string;
  print: string;
}

/**
 * Adds the `NAME=value` lines of `env` to `"$@"` as build arguments, and those of `secrets` as
 * BuildKit's secret mounts, through files in `$BUILD_SECRETS_DIR`. BuildKit's own settings stop it.
 */
export function buildValueLines(env: BuildValues, secrets?: BuildValues): string[] {
  return [
    `if ${env.has}; then`,
    `  (umask 077 && (${env.print}) > "$BUILD_SECRETS_DIR/_env")`,
    '  while IFS= read -r line || [ -n "$line" ]; do',
    '    case "$line" in',
    '      "" | "#"*) continue ;;',
    "      *=*)",
    '        arg_key="${line%%=*}"',
    '        case "$arg_key" in',
    '          "" | [0-9]* | *[!A-Za-z0-9_]*) echo "Invalid build arg name: $arg_key" >&2; exit 1 ;;',
    `          BUILDKIT_*) echo "The build argument $arg_key is one of the build tool's own settings, so nothing was built. Remove it from the build's values." >&2; exit 1 ;;`,
    "        esac",
    '        set -- "$@" --build-arg "$line"',
    "        ;;",
    "    esac",
    '  done < "$BUILD_SECRETS_DIR/_env"',
    "fi",
    ...(secrets === undefined
      ? []
      : [
          `if ${secrets.has}; then`,
          `  (umask 077 && (${secrets.print}) > "$BUILD_SECRETS_DIR/_secrets")`,
          '  while IFS= read -r line || [ -n "$line" ]; do',
          '    case "$line" in',
          '      "" | "#"*) continue ;;',
          "      *=*)",
          '        secret_key="${line%%=*}"',
          '        secret_val="${line#*=}"',
          '        case "$secret_key" in',
          '          "" | [0-9]* | *[!A-Za-z0-9_]*) echo "Invalid build secret name: $secret_key" >&2; exit 1 ;;',
          "        esac",
          '        (umask 077 && printf \'%s\' "$secret_val" > "$BUILD_SECRETS_DIR/$secret_key")',
          '        chmod 600 "$BUILD_SECRETS_DIR/$secret_key"',
          '        set -- "$@" --secret "id=$secret_key,src=$BUILD_SECRETS_DIR/$secret_key"',
          "        ;;",
          "    esac",
          '  done < "$BUILD_SECRETS_DIR/_secrets"',
          "fi",
        ]),
  ];
}

/**
 * The image's build, tagged `imageTag`: `OPSCREW_BUILD_ENV`'s lines as build arguments and
 * `OPSCREW_BUILD_SECRETS`' as BuildKit secret mounts, from files that are removed on exit, when
 * `onExit` runs too (the exit has one trap). Each is read as {@link readVar} does with `files`. A
 * build argument named like BuildKit's own settings (`BUILDKIT_*`, such as `BUILDKIT_SYNTAX`, which
 * chooses the program that builds the image) stops the build: whoever may start a run can give it
 * its own `OPSCREW_BUILD_ENV`. With `commit`, a shell word, the image says its commit
 * ({@link COMMIT_LABEL}), which a later rollback to it prints. The build secrets that come from the
 * repository's encrypted file are added last ({@link encryptedBuildLines}).
 */
export function dockerBuildLines(
  plan: DeployPlan,
  imageTag: string,
  files: boolean,
  onExit?: string,
  commit?: string,
): string[] {
  const dockerfile = plan.app.dockerfile || "Dockerfile";
  const context = plan.app.buildContext || ".";
  const buildEnvVar = deploySecretName(plan, DEPLOY_SECRETS.buildEnv);
  const buildSecretsVar = deploySecretName(plan, DEPLOY_SECRETS.buildSecrets);
  // No plan that keeps its deploy secrets on the app's server has a secret build value.
  const readsSecrets = deploySecretSource(plan, DEPLOY_SECRETS.buildSecrets) === "git-host";
  const lines = [
    "export DOCKER_BUILDKIT=1",
    'BUILD_SECRETS_DIR="$(umask 077 && mktemp -d)"',
    'chmod 700 "$BUILD_SECRETS_DIR"',
    `cleanup_build_secrets() { rm -rf "$BUILD_SECRETS_DIR";${onExit === undefined ? "" : ` ${onExit};`} }`,
    "trap cleanup_build_secrets EXIT",
    "set --",
    ...buildValueLines(
      { has: `[ -n "\${${buildEnvVar}:-}" ]`, print: readVar(buildEnvVar, files) },
      readsSecrets
        ? { has: `[ -n "\${${buildSecretsVar}:-}" ]`, print: readVar(buildSecretsVar, files) }
        : undefined,
    ),
    ...encryptedBuildLines(plan, { stored: '[ -e "$BUILD_SECRETS_DIR/$_opscrew_name" ]' }),
    ...rebuildWhenFileChanged(plan),
    `docker build --pull -f ${shellQuote(dockerfile)} "$@"${commit === undefined ? "" : ` --label "${COMMIT_LABEL}=${commit}"`} -t "${imageTag}" ${shellQuote(context)}`,
  ];
  return [lines.join("\n")];
}

function releaseDbEnvCheckLines(plan: DeployPlan, read: (name: string) => string): string[] {
  if (!hasReleaseDbEnv(plan)) return [];
  const variable = readSecretName(plan, RELEASE_DB_ENV.secret);
  return [
    [
      `RELEASE_DB_ENV_CONTENT="$(${read(variable)})"`,
      'case "$RELEASE_DB_ENV_CONTENT" in',
      "  *[![:space:]]*) ;;",
      `  *) echo "Missing or empty ${variable}: stopped before replacing any credential files. Run \\\`${provisionCommand(plan)}\\\` again to restore it, then deploy again." >&2; exit 1 ;;`,
      "esac",
      "unset RELEASE_DB_ENV_CONTENT",
    ].join("\n"),
  ];
}

function originTlsWriteLines(
  plan: DeployPlan,
  on: (cmd: string) => string,
  read: (name: string) => string,
): string[] {
  const originVar = readSecretName(plan, DEPLOY_SECRETS.originTls);
  const tlsDir = `${EDGE_DIR}/tls/${plan.app.name}`;
  return [
    [
      `ORIGIN_TLS_CONTENT="$(${read(originVar)})"`,
      'case "$ORIGIN_TLS_CONTENT" in',
      '  *"-----BEGIN CERTIFICATE-----"*"PRIVATE KEY-----"*) ;;',
      `  *) echo "Missing or invalid ${originVar} (expected origin certificate and private key PEM)" >&2; exit 1 ;;`,
      "esac",
      `printf '%s\\n' "$ORIGIN_TLS_CONTENT" | sed '/-BEGIN [A-Z ]*PRIVATE KEY-/,$d' | ${on(`umask 077 && mkdir -p ${tlsDir} && chmod 700 ${tlsDir} && cat > ${tlsDir}/origin.pem.new`)} || upload_failed`,
      `printf '%s\\n' "$ORIGIN_TLS_CONTENT" | sed -n '/-BEGIN [A-Z ]*PRIVATE KEY-/,$p' | ${on(`umask 077 && cat > ${tlsDir}/origin.key.new`)} || upload_failed`,
    ].join("\n"),
  ];
}

function basicAuthWriteLines(
  plan: DeployPlan,
  on: (cmd: string) => string,
  read: (name: string) => string,
): string[] {
  const proxy = edgeProxy(plan);
  const site = basicAuthSiteFor(plan, proxy);
  if (site === undefined) return [];
  const authVar = readSecretName(plan, DEPLOY_SECRETS.basicAuth);
  const tlsDir = `${EDGE_DIR}/tls/${plan.app.name}`;
  const file = BASIC_AUTH_FILE[proxy];
  const missing = `Missing or invalid ${authVar} (expected <username>:<bcrypt-hash>). Run \\\`${provisionCommand(plan)}\\\` again to set it, then deploy again.`;
  const render = basicAuthShellRender(proxy, site, [], canClose(plan) ? plan.app.name : undefined);
  return [
    [
      `BASIC_AUTH_CONTENT="$(${read(authVar)})"`,
      "IFS=: read -r _ba_user _ba_hash <<OPSCREW_BA_EOF\n$BASIC_AUTH_CONTENT\nOPSCREW_BA_EOF",
      basicAuthShellCheck(`echo "${missing}" >&2; exit 1`),
      `${render} | ${on(`umask 077 && mkdir -p ${tlsDir} && chmod 700 ${tlsDir} && cat > ${tlsDir}/${file}.new`)} || upload_failed`,
      "unset BASIC_AUTH_CONTENT _ba_user _ba_hash",
    ].join("\n"),
  ];
}

/** How a pipeline's deploy reaches the server and the registry. */
export interface ServerStepsOptions {
  /** The deploy runs on the server itself (a runner there), with no SSH. */
  onServer: boolean;
  /** The shell variables holding the registry's user and its token (or password). */
  registryUser: string;
  registryToken: string;
  /** Whether a stored value may name a file that holds it ({@link readVar}). */
  files: boolean;
  /** The folder of the deploy key and known hosts ({@link sshPreamble}); `~/.ssh` without. */
  sshDir?: string;
  /** A command the exit's cleanup runs after the registry's logout (removing `sshDir`). */
  onExit?: string;
  /** Pin target SSH host and `known_hosts` inline so runtime variables cannot redirect deploys. */
  pinnedTarget?: PinnedSshTarget;
  /**
   * Lines that mask the text joined from the decrypted values file (`word`, a shell word), run
   * right after the decryption, on a host that masks by a command of its own.
   */
  maskDecrypted?: (word: string) => string[];
}

/** The deploy's and the rollback's steps on the server ({@link serverSteps}). */
export interface ServerSteps {
  /**
   * Checks the existing native game without handling an application image, once its agent, when the
   * plan has one, got its credentials.
   */
  checkLinuxGsm(before?: string[]): string[];
  /** Whether the deploy writes the origin certificate (configured, and not behind a tunnel). */
  originTls: boolean;
  /**
   * The deploy of an image to the server: `before`, the SSH connection (none on the server
   * itself), the release database login's check, the `guards`, `checks`, then the server's
   * registry login (none for an image that is only on the server, `environment.runner: none`) and
   * `pulled` (a rollback's check that the registry keeps its image; a deploy's image is pulled by
   * the switch script), all before anything of the app changes; then the
   * upload, the env files and the switch with `args`, after which `SWITCHED=yes` goes into the
   * `report` file when the switch finished there ({@link START_OUTCOME}), never when a move's
   * marker held the app; {@link ServerSteps.deployed} reads `$OUTCOME` after it. The registry's
   * logout runs on exit.
   */
  toServer(o: {
    before?: string[];
    guards: string[];
    checks: string[];
    pulled: string[];
    args: string;
    report: string;
  }): string[];
  /**
   * Runs OpsCrew's rollback script ({@link rollbackCommands}) on the server when the deploy or
   * manual rollback failed, was cancelled, or lost its SSH connection after touching the server
   * ({@link ROLLBACK_TARGET_FILE}). Does nothing when `when` exits early (e.g. a successful job)
   * or when the deploy stopped before touching the server.
   */
  rollback(o: {
    before?: string[];
    guards: string[];
    when?: string[];
    installSsh?: string[];
    exitCode?: number;
  }): string[];
  /** Prints the `opscrew-deployed:` line for `image` (a shell word) once the switch finished. */
  deployed(image: string): string;
  /**
   * A deploy's checks of the image `$APP_IMAGE` (the build's digest of `$APP_IMAGE_BASE`); then
   * the image the server runs now goes into `report` as `PREVIOUS_IMAGE`.
   */
  deployChecks(report: string): string[];
  /**
   * A rollback's checks of `$OPSCREW_ROLLBACK_TO`, its pipeline's `noun` (`input`, `parameter`):
   * a digest, of an image the server doesn't run now; `$TARGET_IMAGE` is then that image.
   */
  rollbackChecks(noun: string): string[];
  /** `check` from outside, unless `opscrew maintenance on` keeps the app closed on the server (107). */
  unlessClosed(check: string): string;
  /** The rollback's check that the registry keeps `$TARGET_IMAGE`, then its images in `report`. */
  rollbackPulled(report: string): string[];
}

/** {@link ServerSteps} for the plan's deploy to its server. */
export function serverSteps(
  plan: DeployPlan,
  ctx: RuntimeContext,
  o: ServerStepsOptions,
): ServerSteps {
  const { onServer } = o;
  // The image its user releases is only on the server: no registry has it (feature 123).
  const localImage = releasedByUser(plan);
  const again = localImage ? "release it again" : "push again";
  const sshDir = o.sshDir ?? "~/.ssh";
  const onExit = o.onExit === undefined ? "" : ` ${o.onExit};`;
  const user = `$${o.registryUser}`;
  const token = `$${o.registryToken}`;
  const sshPort = ctx.sshPort ?? 22;
  const hosts = certbotHosts(plan, ctx);
  const edgeFiles: EdgeFiles = {
    originTls: ctx.originTls !== undefined && !tunnelMode(plan),
    additions: ctx.additions === true,
    ...(plan.security.basicAuth !== undefined ? { basicAuth: true } : {}),
    certbot: hosts.length > 0 ? { hosts, email: ctx.acmeEmail } : undefined,
    localhost: ctx.localhost,
  };
  const initSteps = initStepsFor(plan);
  const startScript = switchCommands(plan, initSteps, edgeFiles, {
    deployedLine: saysDeployed(plan),
    ...(localImage ? { localImage } : { imageRegistry: true }),
    gameAgent: ctx.gameAgent,
    serverAgent: ctx.serverAgent,
  });
  const dashboard = ctx.serverAgent === "on";
  const startText = startScript.join("\n");
  const rollbackScript = rollbackCommands(plan, ctx.localhost, {
    serverAgent: ctx.serverAgent,
  }).join("\n");
  const targetDir = appDir(plan);
  const targetDockerConfig = dockerConfig(plan);
  const uploadPaths = runtimeUploadPaths(plan, edgeFiles.additions, ctx.serverAgent);
  const envFiles = pipelineEnvFiles(plan);

  // Spaced: `$((` would start an arithmetic expansion where a command substitution holds it.
  const onLocal = (cmd: string) => `( ${cmd} )`;
  const onSsh = (cmd: string) => `ssh $SSH_OPTS "deploy@$DEPLOY_HOST" '${cmd}'`;
  const onTarget = onServer ? onLocal : onSsh;

  const stored = storedValues(plan, deployJobValues(plan, ctx));
  const takeStored = stored === undefined ? [] : [stored.take];
  const read = (name: string) => stored?.read(name) ?? readVar(name, o.files);
  const hasEncryptedEnv = plan.environment?.encryptedEnvFile !== undefined;
  const joinedAppEnvVar = "_OPSCREW_JOINED_APP_ENV";
  const appEnvVar = readSecretName(plan, DEPLOY_SECRETS.appEnv);
  const readImageLabel = (image: string) =>
    onServer
      ? `docker image inspect --format '{{index .Config.Labels "${COMMIT_LABEL}"}}' ${image}`
      : `ssh $SSH_OPTS "deploy@$DEPLOY_HOST" "docker image inspect --format '{{index .Config.Labels \\"${COMMIT_LABEL}\\"}}' '${image.replaceAll('"', "")}'"`;
  const decryptForDeploy = hasEncryptedEnv
    ? [
        decryptEncryptedEnvLines(plan, {
          baseVar: appEnvVar,
          outVar: joinedAppEnvVar,
          readBase: read(appEnvVar),
          rollback: { kind: "none" },
        }).join("\n"),
        ...(o.maskDecrypted?.(`"$${joinedAppEnvVar}"`) ?? []),
      ]
    : [];
  const decryptForRollback = hasEncryptedEnv
    ? [
        decryptEncryptedEnvLines(plan, {
          baseVar: appEnvVar,
          outVar: joinedAppEnvVar,
          readBase: read(appEnvVar),
          rollback: { kind: "image-label", readLabel: readImageLabel('"$TARGET_IMAGE"') },
        }).join("\n"),
        ...(o.maskDecrypted?.(`"$${joinedAppEnvVar}"`) ?? []),
      ]
    : [];

  const openFiles = (commit: VersionCommit) => {
    const lines = openEncryptedFilesLines(plan, commit);
    return lines.length === 0 ? [] : [lines.join("\n")];
  };
  const putFiles = (image: string) => {
    const lines = putEncryptedFilesLines(plan, targetDir, image, onTarget, orUploadFailed);
    return lines.length === 0 ? [] : [lines.join("\n")];
  };

  const envWriteLines = envFiles.flatMap(({ file, variable }) => {
    const write = onTarget(`umask 077 && cat > ${uploadDir(targetDir)}/${file}`);
    if (file !== "app.env") {
      return [orUploadFailed(`(${read(variable)}) | ${write}`)];
    }
    if (!hasEncryptedEnv) return [orUploadFailed(`(${read(variable)}) | ${write}`)];
    const namesLine = encryptedEnvNamesWriteCommand(plan, uploadDir(targetDir), onTarget);
    return [
      ...(namesLine === undefined ? [] : [orUploadFailed(namesLine)]),
      orUploadFailed(`printf '%s\\n' "$${joinedAppEnvVar}" | ${write}`),
    ];
  });
  const agent = gameAgentLines(plan, targetDir, onTarget, read);
  const serverAgent = dashboard
    ? serverAgentLines(plan, targetDir, onTarget, read)
    : { check: [], guard: [], write: [] };
  const originTlsLines = edgeFiles.originTls ? originTlsWriteLines(plan, onTarget, read) : [];
  const basicAuthLines = edgeFiles.basicAuth ? basicAuthWriteLines(plan, onTarget, read) : [];
  const savePreviousLine = onTarget(
    // An agent's upload writes the deploy user's ids into `.env` before the first deploy's image:
    // a `.env` without `APP_IMAGE=` holds no previous version.
    `cd ${targetDir} && if grep -qs "^APP_IMAGE=" .env; then ${KEEP_ENV}; else rm -f .env.previous; fi`,
  );
  /** `$RUNNING_IMAGE`: the image the server runs now (empty before the first deploy). */
  const runningImageLine = `RUNNING_IMAGE="$( ${onTarget(`cat ${targetDir}/.env 2> /dev/null || true`)} | sed -n 's/^APP_IMAGE=//p')"`;
  const serverLoginLine = onServer
    ? // In a subshell: the files the job copies next keep the modes the app's containers can read.
      `(umask 077 && mkdir -p ${targetDockerConfig} && chmod 700 ${targetDockerConfig} && printf '%s\\n' "${token}" | DOCKER_CONFIG=${targetDockerConfig} docker login "$REGISTRY_HOST" -u "${user}" --password-stdin)`
    : `printf '%s\\n' "${token}" | ssh $SSH_OPTS "deploy@$DEPLOY_HOST" "umask 077 && mkdir -p ${targetDockerConfig} && chmod 700 ${targetDockerConfig} && DOCKER_CONFIG=${targetDockerConfig} docker login '$REGISTRY_HOST' -u '${user}' --password-stdin"`;
  const serverLogoutFunc = localImage
    ? `cleanup_logout() { rm -f "\${START_SCRIPT_TMP:-}";${onExit} }`
    : onServer
      ? `cleanup_logout() { rm -f "\${START_SCRIPT_TMP:-}"; DOCKER_CONFIG=${targetDockerConfig} docker logout "$REGISTRY_HOST" > /dev/null 2>&1 || true; rm -f ${targetDockerConfig}/config.json;${onExit} }`
      : `cleanup_logout() { rm -f "\${START_SCRIPT_TMP:-}"; ssh $SSH_OPTS "deploy@$DEPLOY_HOST" "DOCKER_CONFIG=${targetDockerConfig} docker logout '$REGISTRY_HOST' > /dev/null 2>&1 || true; rm -f ${targetDockerConfig}/config.json" || true;${onExit} }`;
  // The app's hold (a restore, a rotation, a move): a deploy and a rollback stop before they change
  // anything there, as one that wrote the new settings would leave them for the running version.
  const heldCheckLines = [
    [
      `_hold="$( ${onTarget(heldProbe(plan, targetDir))} )"`,
      'case "$_hold" in',
      "  held*)",
      `    { ${heldSaid(plan, "_hold", HELD_STOP_TEXT)}; } >&2`,
      ...(saysDeployed(plan) ? [`    ${sayHeld(plan, "_hold")}`] : []),
      "    exit 1 ;;",
      "esac",
    ].join("\n"),
  ];
  const pauseCheckLines = [
    [
      `_paused="$( ${onTarget(pausedProbe(targetDir))} )"`,
      'case "$_paused" in',
      "  paused*)",
      ...pausedRefusalLines(
        plan,
        { variable: "_paused" },
        {
          ciAnnotation: false,
          stderr: true,
          say: saysDeployed(plan) ? sayNotDeployed(plan, NOT_DEPLOYED_REASONS.paused) : undefined,
        },
      ).map((line) => `    ${line}`),
      "    ;;",
      "esac",
    ].join("\n"),
  ];
  const saveStartCmd = `umask 077 && mkdir -p ${targetDir}/${CONTROLLERS_DIR} && cat > ${targetDir}/${KEPT_START_SCRIPT}.new && chmod 700 ${targetDir}/${KEPT_START_SCRIPT}.new && mv -f ${targetDir}/${KEPT_START_SCRIPT}.new ${targetDir}/${KEPT_START_SCRIPT}`;
  const runId = dashboard ? runIdVariable(plan) : undefined;
  const startShell = `${runId === undefined ? "" : `${withRunId(runId)} `}sh`;
  const checkImage = (name: string, value: string) =>
    `${localImage ? "image_local" : "image_digest"} ${name} "${value}" "$APP_IMAGE_BASE"`;
  const switchLine = (args: string) =>
    [
      'START_SCRIPT_TMP="$(umask 077 && mktemp)"',
      `cat <<'OPSCREW_SWITCH_EOF' > "$START_SCRIPT_TMP"\n#!/bin/sh\n${startText}\nOPSCREW_SWITCH_EOF`,
      onServer
        ? `${startShell} -s -- ${args} < "$START_SCRIPT_TMP"`
        : `ssh $SSH_OPTS "deploy@$DEPLOY_HOST" ${startShell} -s -- ${args} < "$START_SCRIPT_TMP"`,
      `${onTarget(saveStartCmd)} < "$START_SCRIPT_TMP" || echo "Warning: The deploy succeeded, but OpsCrew could not save the kept start script (${KEPT_START_SCRIPT}) on the server. The next deploy will try again." >&2`,
    ].join("\n");
  // The entries share one shell, as the guards' functions need too.
  const uploadStarts = uploadStart({
    dir: targetDir,
    on: onTarget,
    machine: "the app's server",
    say: (message) => `printf '%s\\n' ${message} >&2`,
    tls: `${EDGE_DIR}/tls/${plan.app.name}`,
  }).join("\n");
  const placed = [
    uploadPlace(plan, targetDir, onTarget).join("\n"),
    ...encryptedEnvNamesRemoval(plan, targetDir).map(onTarget),
  ];
  const upload = [
    orUploadFailed(
      onServer
        ? `cp -r ${uploadPaths.map(shellQuote).join(" ")} ${shellQuote(`${uploadDir(targetDir)}/`)}`
        : `scp -P ${sshPort} -i ${sshDir}/id_deploy -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=${sshDir}/known_hosts ${SSH_KEEP_ALIVE} -r ${uploadPaths.map(shellQuote).join(" ")} "deploy@$DEPLOY_HOST:${uploadDir(targetDir)}/"`,
    ),
  ];
  const pullTarget = onServer
    ? `DOCKER_CONFIG=${targetDockerConfig} docker pull -q "$TARGET_IMAGE" > /dev/null`
    : `ssh $SSH_OPTS "deploy@$DEPLOY_HOST" "DOCKER_CONFIG=${targetDockerConfig} docker pull -q '$TARGET_IMAGE' > /dev/null"`;

  const connect = (before: string[]) =>
    onServer
      ? ["set -eu", ...before]
      : sshPreamble(plan, sshPort, {
          files: o.files,
          dir: sshDir,
          before,
          ...(o.pinnedTarget !== undefined ? { pinnedTarget: o.pinnedTarget } : {}),
        });
  return {
    originTls: edgeFiles.originTls,
    checkLinuxGsm: (before = []) => {
      const supporting = hasSupportingServices(plan) || dashboard;
      const sh = onServer ? "sh" : 'ssh $SSH_OPTS "deploy@$DEPLOY_HOST" sh';
      // One entry: some platforms run each as a script of its own.
      const release = gameReleaseLines(plan, onTarget);
      const native = nativeGameAgentLines(plan, onTarget, read);
      return [
        ...connect([...takeStored, ...before, ...native.take]),
        ...(onServer ? [] : [HOST_GUARDS, 'safe_word DEPLOY_HOST "$DEPLOY_HOST"']),
        ...heldCheckLines,
        ...(supporting
          ? [
              ...serverAgent.check,
              ...decryptForDeploy,
              ...pauseCheckLines,
              uploadStarts,
              ...upload,
              ...envWriteLines,
              ...serverAgent.write,
              ...placed,
            ]
          : []),
        ...(release.length > 0 ? [release.join("\n")] : []),
        ...native.deliver,
        [
          `${sh} -s <<'OPSCREW_NATIVE'`,
          ...linuxGsmCheckScript(plan, supporting, { serverAgent: ctx.serverAgent }),
          "OPSCREW_NATIVE",
        ].join("\n"),
        ...(stored === undefined ? [] : [stored.used]),
      ];
    },
    toServer: ({ before = [], guards, checks, pulled, args, report }) => {
      const isRollback = /\brollback\b/.test(args);
      const targetImage = isRollback ? '"$TARGET_IMAGE"' : '"$APP_IMAGE"';
      return [
        ...connect([...takeStored, ...before]),
        `rm -f ${ROLLBACK_TARGET_FILE}`,
        ...agent.check,
        ...serverAgent.check,
        ...releaseDbEnvCheckLines(plan, read),
        ...guards,
        ...serverAgent.guard,
        ...checks,
        ...(isRollback
          ? []
          : [
              ...decryptForDeploy,
              // The pipeline built the image from the commit it has checked out.
              ...openFiles({ from: "command", command: "git rev-parse HEAD", rollback: false }),
            ]),
        ...heldCheckLines,
        ...(isRollback ? [] : pauseCheckLines),
        serverLogoutFunc,
        ...(localImage ? [] : [serverLoginLine]),
        "trap cleanup_logout EXIT",
        ...pulled,
        ...(isRollback
          ? [
              ...decryptForRollback,
              ...openFiles({
                from: "command",
                command: readImageLabel('"$TARGET_IMAGE"'),
                rollback: true,
              }),
            ]
          : []),
        // Before the file that lets the rollback run: without this, it would act on the last deploy.
        onTarget(lastDeployRemoval(plan, targetDir)),
        `printf 'IMAGE=%s\\nMODE=%s\\n' ${targetImage} ${isRollback ? "rollback" : "deploy"} > ${ROLLBACK_TARGET_FILE}`,
        uploadStarts,
        ...putFiles(targetImage),
        ...upload,
        ...envWriteLines,
        ...agent.write,
        ...serverAgent.write,
        ...originTlsLines,
        ...basicAuthLines,
        ...placed,
        savePreviousLine,
        switchLine(args),
        `OUTCOME="$( ${onTarget(`cat ${targetDir}/${START_OUTCOME} 2> /dev/null || true`)})"`,
        `if [ "$OUTCOME" = finished ]; then printf 'SWITCHED=yes\\n' >> ${report}; fi`,
        ...(stored === undefined ? [] : [`if [ "$OUTCOME" = finished ]; then ${stored.used}; fi`]),
      ];
    },
    rollback: ({ before = [], guards, when = [], installSsh = [], exitCode }) => [
      "set -eu",
      ...when,
      `if [ ! -f ${ROLLBACK_TARGET_FILE} ]; then exit 0; fi`,
      `IMAGE="$(sed -n 's/^IMAGE=//p' ${ROLLBACK_TARGET_FILE})"`,
      `MODE="$(sed -n 's/^MODE=//p' ${ROLLBACK_TARGET_FILE})"`,
      `rm -f ${ROLLBACK_TARGET_FILE}`,
      ...(onServer
        ? []
        : [
            ...installSsh,
            `if ! command -v ssh > /dev/null 2>&1; then echo ${shellQuote(`The rollback did not run because ssh is not available in this job. Re-run the deploy, run the rollback pipeline, or restore the previous version on the server (see ${runbookFilePath(plan)}).`)} >&2; exit 1; fi`,
          ]),
      ...connect(before).slice(1),
      ...guards,
      checkImage("IMAGE", "$IMAGE"),
      'ROLLBACK_SCRIPT_TMP="$(umask 077 && mktemp)"',
      `cleanup_rollback() { rm -f "\${ROLLBACK_SCRIPT_TMP:-}";${onExit} }`,
      "trap cleanup_rollback EXIT",
      [
        `cat <<'OPSCREW_ROLLBACK_EOF' > "$ROLLBACK_SCRIPT_TMP"\n#!/bin/sh\n${rollbackScript}\nOPSCREW_ROLLBACK_EOF`,
        'outcome=""',
        onServer
          ? 'outcome="$(sh -s -- "$IMAGE" < "$ROLLBACK_SCRIPT_TMP")" || true'
          : 'outcome="$(ssh $SSH_OPTS "deploy@$DEPLOY_HOST" sh -s -- "$IMAGE" < "$ROLLBACK_SCRIPT_TMP")" || true',
        'case "${MODE:-deploy}:$outcome" in',
        `  *:held*) ${heldSaid(plan, "outcome", HELD_ROLLBACK)} ;;`,
        "  rollback:restored)",
        '    echo "The rollback failed: the earlier version did not pass its checks, so OpsCrew put back the version that ran before the rollback." >&2 ;;',
        "  rollback:unchanged)",
        '    echo "The rollback failed before the earlier version took traffic; the server still runs the version it had." >&2 ;;',
        "  rollback:*)",
        `    echo "The rollback failed and OpsCrew could not put back the version that ran before it. Connect to the server and run \\\`docker compose ps\\\` in ${targetDir}." >&2 ;;`,
        "  *:restored)",
        '    echo "The deploy failed; OpsCrew restored the previous version." >&2 ;;',
        "  *:unchanged)",
        '    echo "The deploy failed before the new version took traffic; the server still runs the version it had." >&2 ;;',
        "  *:no-previous)",
        `    echo "The deploy failed and there is no earlier version to restore (first deploy, or the same image was already running). Fix the problem and ${again}." >&2 ;;`,
        "  *)",
        `    echo "The deploy failed and OpsCrew could not restore the previous version. Connect to the server and run \\\`docker compose ps\\\` in ${targetDir}." >&2 ;;`,
        "esac",
        ...(exitCode === undefined ? [] : [`exit ${exitCode}`]),
      ].join("\n"),
    ],
    unlessClosed: (check) =>
      canClose(plan)
        ? `if ${onTarget(`test -f ${targetDir}/${CLOSED_FILE}`)}; then echo ${shellQuote(STAYS_CLOSED)}; else ${check}; fi`
        : check,
    deployed: (image) =>
      pipelineDeployedLines(plan, {
        image,
        readLabel: readImageLabel(image),
      }),
    deployChecks: (report) => [
      checkImage("APP_IMAGE", "${APP_IMAGE:-}"),
      runningImageLine,
      `printf 'PREVIOUS_IMAGE=%s\\n' "$RUNNING_IMAGE" > ${report}`,
    ],
    rollbackChecks: (noun) => [
      // The whole value, never line by line: the image reaches the server's shell, and the
      // platform's own check (GitLab's input regex) may be bypassed (a pipeline variable).
      [
        `refuse_digest() { echo ${shellQuote(`The rollback_to ${noun} is not an image digest (sha256: and 64 hexadecimal digits), so nothing changed. Run the pipeline again with the digest of the version to roll back to.`)} >&2; exit 1; }`,
        'case "${OPSCREW_ROLLBACK_TO:-}" in sha256:*) ;; *) refuse_digest ;; esac',
        'ROLLBACK_HEX="${OPSCREW_ROLLBACK_TO#sha256:}"',
        'case "$ROLLBACK_HEX" in "" | *[!0123456789abcdef]*) refuse_digest ;; esac',
        'if [ "${#ROLLBACK_HEX}" -ne 64 ]; then refuse_digest; fi',
      ].join("\n"),
      'TARGET_IMAGE="${APP_IMAGE_BASE}@${OPSCREW_ROLLBACK_TO}"',
      [
        'case "$TARGET_IMAGE" in *[!A-Za-z0-9./:@_-]*)',
        '  echo "The image name $TARGET_IMAGE has characters no image name has, so nothing changed." >&2',
        "  exit 1 ;;",
        "esac",
      ].join("\n"),
      runningImageLine,
      [
        'if [ "${RUNNING_IMAGE##*@}" = "$OPSCREW_ROLLBACK_TO" ]; then',
        '  echo "The server already runs $OPSCREW_ROLLBACK_TO, so this rollback would change nothing. Choose an earlier version." >&2',
        "  exit 1",
        "fi",
      ].join("\n"),
    ],
    rollbackPulled: (report) => [
      [
        `if ! ${pullTarget}; then`,
        '  echo "The registry keeps no image $TARGET_IMAGE (image retention removed it, or this project never built it), so nothing changed. Choose a version the registry still keeps." >&2',
        "  exit 1",
        "fi",
      ].join("\n"),
      `printf 'APP_IMAGE=%s\\nPREVIOUS_IMAGE=%s\\n' "$TARGET_IMAGE" "$RUNNING_IMAGE" > ${report}`,
    ],
  };
}

/** What a pipeline says instead of its check from outside while the app is closed (107). */
const STAYS_CLOSED =
  "The app is closed for maintenance and stays closed. The server checked the new version itself.";

/**
 * `check`, a pipeline's check of `url` from outside, unless the app answers with the page of
 * `opscrew maintenance on` (107): its 503 is no failure, and its `Retry-After` would hold curl's retries
 * for minutes. `options` are curl's, with a space before them.
 */
export function unlessClosedPage(
  plan: DeployPlan,
  url: string,
  check: string,
  options = "",
): string {
  if (!canClose(plan)) return check;
  return `if curl -s${options} --max-time 30 -o /dev/null -D - "${url}" | grep -qi '^${CLOSED_HEADER}: on'; then echo ${shellQuote(STAYS_CLOSED)}; else ${check}; fi`;
}

/**
 * The label step's checks and tags, after a deploy or a rollback: nothing when `$SWITCHED` isn't
 * `yes` (the switch didn't finish), a refusal when `$APP_IMAGE` is no digest of
 * `$APP_IMAGE_BASE`; then `$APP_IMAGE` is tagged `label` and `$PREVIOUS_IMAGE`, when it is another
 * digest of the image, `<label>-previous`, keeping their digests.
 */
export function labelLines(label: string): { switched: string; image: string; tags: string[] } {
  return {
    switched: [
      'if [ "${SWITCHED:-}" != yes ]; then',
      `  echo ${shellQuote("The deploy did not switch the server to this image (a move to the server waits for the app's data), so OpsCrew tagged nothing.")}`,
      "  exit 0",
      "fi",
    ].join("\n"),
    image: [
      'case "${APP_IMAGE:-}" in',
      '  "$APP_IMAGE_BASE"@sha256:*) ;;',
      `  *) echo "The deploy gave no image digest of $APP_IMAGE_BASE, so OpsCrew tagged nothing." >&2; exit 1 ;;`,
      "esac",
    ].join("\n"),
    tags: [
      "# Tag-only: the image keeps its digest. The running label first, so a failed previous label never leaves it stale.",
      `docker buildx imagetools create --tag "$APP_IMAGE_BASE:${label}" "$APP_IMAGE"`,
      [
        'case "${PREVIOUS_IMAGE:-}" in',
        `  "$APP_IMAGE_BASE"@sha256:*) if [ "$PREVIOUS_IMAGE" != "$APP_IMAGE" ]; then docker buildx imagetools create --tag "$APP_IMAGE_BASE:${label}-previous" "$PREVIOUS_IMAGE"; fi ;;`,
        "esac",
      ].join("\n"),
    ],
  };
}
