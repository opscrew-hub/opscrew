// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are bash, Compose and GitHub Actions syntax, not JavaScript templates.

import { closedTest, NOT_DEPLOYED_REASONS, OpsCrewError } from "@opscrew/core";
import { edgeProvider } from "@opscrew/edge-providers";
import {
  APP_SERVER,
  activeEdgeProvider,
  appCopyServers,
  CICD_HOSTS,
  DATA_KEY_ENV_VAR,
  type DeployPlan,
  type ExtraServer,
  gameServerAgentOf,
  hasCloudFront,
  hasPublicAdminPorts,
  hasRemoteAppCopies,
  isHostingTarget,
  isManagedCloudTarget,
  isServerlessTarget,
  linuxGsmOf,
  type PlanService,
  releasedByUser,
  servicesOn,
  snapshotOffsiteOf,
  webProcessOf,
} from "@opscrew/plan-schema";
import { enabledServices, initStepsFor, standbyStart } from "../catalog";
import {
  additionsPath,
  appDir,
  BASIC_AUTH_FILE,
  basicAuthShellCheck,
  basicAuthShellRender,
  basicAuthSiteFor,
  caddyDnsModule,
  canClose,
  closedPageName,
  EDGE_DIR,
  edgeProxy,
  type LocalhostSite,
  nginxHeaderVar,
  ORIGIN_TOKEN_FILE,
} from "../edge";
import { httpsPortSuffix, localhostSite } from "../edge/localhost";
import { renderSftpWorkflow, SFTP_DEPLOY_SECRETS } from "../hosting/sftp-workflow";
import { RELEASE_SIGNING_KEY_SECRET, renderHostingWorkflow } from "../hosting/workflow";
import { usesManagedLoadBalancer } from "../load-balancer";
import { ACTIONS, type PinArch, TOOLS, toolDownloadUrl } from "../pins";
import { originCertificateFolder, usesSharedOriginHeader } from "../predicates";
import { previousValueVariables } from "../previous-values";
import { renderReleaseScript } from "../release";
import { renderSignedRunScript } from "../release/signed";
import {
  AWS_CLOUDFRONT_ORIGIN_HEADER,
  certbotHosts,
  type RuntimeContext,
  renderRuntimeFiles,
  serverComposePath,
} from "../runtime";
import { checkGameServerAgent } from "../runtime/game-agent";
import { usesProviderBalancerGate } from "../runtime/health-gate";
import { hasRemoteServices, hasSupportingServices, linuxGsmService } from "../runtime/linuxgsm";
import { servicesRunningOn, standbysOn } from "../runtime/move";
import { privateAddress } from "../runtime/network";
import { shellQuote } from "../runtime/services";
import { artefactsFolder, runtimeDir } from "../runtime-dir";
import { siteEnvSecret } from "../serverless/site";
import { isOwnSwarmPlan } from "../swarm/own";
import { sshHostname, tunnelMode } from "../tunnel";
import type { RenderedFile } from "../types";
import {
  type AccessCheck,
  accessCheckLines,
  annotate,
  curlAnswer,
  SERVER_CHECKED,
} from "./access-check";
import { agentUploadLines, WITH_RUN_ID } from "./agent";
import { REGISTRY_USER_SECRET } from "./azure-pipelines";
import { buildReads } from "./build";
import {
  CLOUDFLARE_DEPLOY_SECRETS,
  CLOUDFLARE_DEPLOY_SECRETS_NEW,
  renderCloudflareWorkersWorkflow,
} from "./cloudflare-workers";
import {
  bringCreatedCommands,
  createdAppEnvSecrets,
  createdEnvFiles,
  createdServices,
} from "./created";
import { cryptDataMovedStep, cryptUnlockStep } from "./crypt-unlock";
import { deployJobName } from "./deploy-job";
import {
  envFileValues,
  nativeGameUploads,
  offsiteEnvFiles,
  storedDeployValues,
  uploadEnvFiles,
  uploadValues,
} from "./deploy-values";
import {
  deployedStep,
  inSummary,
  sayHeld,
  sayNotDeployed,
  saysDeployed,
  summaryFrom,
} from "./deployed-line";
import { edgeCheckStep } from "./edge-check";
import {
  decryptEncryptedEnvLines,
  encryptedEnvCheckoutWith,
  encryptedEnvNamesRemoval,
  encryptedEnvNamesWriteCommand,
  encryptedEnvReads,
  encryptedEnvStepEnv,
  encryptedReaderFiles,
} from "./encrypted-env";
import { openEncryptedFilesLines, putEncryptedFilesLines } from "./encrypted-files";
import {
  APP_ENV_FILE,
  appEnvFiles,
  copyServerEnvFiles,
  type EnvFile,
  HERE,
  maskFileWrite,
  type On,
  serviceEnvFiles,
} from "./env-files";
import {
  GAME_RCON_PASSWORD_SECRET,
  gameAgentUploadLines,
  nativeGameAgentStep,
  nativeRconVariable,
} from "./game-agent";
import { gameReleaseFiles, gameReleaseLines } from "./game-release";
import { PIPELINES } from "./git-hosts";
import { renderGithubPagesWorkflow } from "./github-pages";
import { afterDeployJobs, deployJob, jobsBeforeDeploy } from "./jobs";
import { kubernetesDeploySecretsFor, renderKubernetesWorkflow } from "./kubernetes";
import { linuxGsmCheckScript } from "./linuxgsm";
import { moveLongRuns, STEP_SCRIPTS_FOLDER } from "./long-runs";
import { closedPagePath } from "./maintenance";
import { renderOwnSwarmWorkflow } from "./own-swarm";
import { inFolder, pushPaths } from "./paths";
import { unpaused } from "./pause";
import {
  PORTAINER_DEPLOY_SECRETS,
  PORTAINER_DEPLOY_SECRETS_NEW,
  renderPortainerWorkflow,
} from "./portainer";
import {
  deployValueEnv,
  readSecretName,
  storeCheckStep,
  storeReadLines,
  storeUsedStep,
} from "./secret-store";
import {
  copyServerEnvSecrets,
  publicSshClosed,
  serverDeploySecrets,
  storageVolumeCheck,
} from "./servers";
import {
  appFlag,
  block,
  CANARY_INPUTS,
  CHECK_IMAGE,
  canaryOnServer,
  DEPLOY_SECRETS,
  DIGEST_REF_PATTERN,
  DISPATCH_BY_HAND,
  DOCKER_CONTEXT_HOST,
  deployBranchIf,
  deploySecretSource,
  deploysInPlace,
  FORGE_REGISTRY_TOKEN_SECRET,
  githubEnvironment,
  hasReleaseDbEnv,
  hasWorkerDbEnv,
  healthPath,
  homeDnsOnly,
  imageOutput,
  job,
  modeEnv,
  onRunnerMachine,
  opscrew,
  PREVIEW_GATE_SECRET,
  planFilePath,
  promoted,
  promotedAbout,
  provisionCommand,
  RELEASE_DB_ENV,
  ROLLBACK_INPUTS,
  ROLLING_BACK,
  refuse,
  run,
  runbookFilePath,
  runnerLabel,
  runnerStartCommand,
  SSH_KEEP_ALIVE,
  secret,
  selfHosted,
  serviceEnvSecret,
  uploadDir,
  VALUES_ONLY_INPUT,
  valuesOnlyMayGoBack,
  WORKER_DB_ENV,
  workflowStart,
} from "./shared";
import { OFFSITE_ENV_SECRET, snapshotScript } from "./snapshot-script";
import {
  migratedParts,
  releaseSnapshotServers,
  rollbackServers,
  runningServers,
  SNAPSHOT_SCRIPT,
  snapshotParts,
  snapshotScheduleLines,
} from "./snapshots";
import {
  ACTIVE_COPIES_NOTICE_PREFIX,
  ACTIVE_WORKERS_NOTICE_PREFIX,
  appFolder,
  appHoldCommands,
  CLOSED_NOTICE_PREFIX,
  CONTROLLERS_DIR,
  canaryRollbackCommands,
  closedMarkerRead,
  copyServerPrepullCommands,
  copyServerRollbackCommands,
  copyServerSwitchCommands,
  DATABASE_CHANGED,
  dockerConfig,
  type EdgeFiles,
  HELD_ROLLBACK,
  HELD_STOP,
  heldProbe,
  heldSaid,
  KEEP_ENV,
  KEPT_START_SCRIPT,
  keepValues,
  MOVE_COPIED_NOTICE,
  MOVE_WAITING_NOTICE,
  NO_KEPT_VALUES,
  nativeEdgeCommands,
  OTHER_RUN_VALUES,
  OTHERS_HELD,
  pausedProbe,
  pausedRefusalLines,
  RESTORE_HELD,
  rollbackCommands,
  runningCommands,
  SCRIPT_ROOTS,
  STOPPED_MARKER,
  scaledWorkers,
  serverCommands,
  serverRollbackCommands,
  serverStartLock,
  storageServerCommands,
  switchCommands,
  VALUES_BEFORE,
  valuesBackCommands,
  wakeStoppedLines,
} from "./switch";
import { templateOf } from "./template";

export {
  azureSecureFileName,
  azureVariableGroupName,
  REGISTRY_USER_SECRET,
  renderAzurePipeline,
} from "./azure-pipelines";
export { renderBitbucketPipeline } from "./bitbucket-pipelines";
export {
  dockerfileIgnorePath,
  railpackConfigPath,
  supercronicLine,
  withSupercronic,
} from "./build";
export {
  CLOUDFLARE_DEPLOY_SECRETS,
  CLOUDFLARE_DEPLOY_SECRETS_NEW,
  renderCloudflareWorkersWorkflow,
} from "./cloudflare-workers";
export { deployJobName, PAGES_PUBLISH_JOB } from "./deploy-job";
export { storedDeployValues } from "./deploy-values";
export { maskFileScript } from "./env-files";
export {
  forgeHosts,
  onForge,
  renderForgejoOrGiteaWorkflow,
} from "./forgejo-gitea";
export { renderGithubPagesWorkflow } from "./github-pages";
export { gitlabEnvironmentName, renderGitLabPipeline } from "./gitlab";
export { serverDeployCondition } from "./jobs";
export {
  buildKubernetesCiImagePatches,
  isOidcClusterKind,
  K8S_CI_FIELD_MANAGER,
  K8S_DEPLOY_SECRETS,
  K8S_OIDC_AUDIENCE,
  K8S_OIDC_TOKEN,
  K8S_OIDC_VARS,
  type K8sCiImagePatch,
  kubernetesCiWorkloadTargets,
  kubernetesDeploySecretsFor,
  renderKubernetesGitLabPipeline,
  renderKubernetesWorkflow,
} from "./kubernetes";
export { DEPLOY_PAUSED_VARIABLE, postgresPauseVariable } from "./pause";
export {
  PORTAINER_DEPLOY_SECRETS,
  PORTAINER_DEPLOY_SECRETS_NEW,
  portainerHealthUrl,
  portainerStagesWhen,
} from "./portainer";
export {
  deploysInStages,
  PORTAINER_STAGE_MARK,
} from "./portainer-stages";
export {
  type DeployValue,
  SECRET_STORE,
  SECRET_STORE_USED_FILE,
} from "./secret-store";
export { copyServerEnvSecrets, serverDeploySecrets, standbysPublished } from "./servers";
export {
  buildRunner,
  CANARY_INPUTS,
  companionServices,
  DEPLOY_SECRETS,
  deploySecretName,
  deploySecretSource,
  deploysInPlace,
  environmentTag,
  FORGE_REGISTRY_TOKEN_SECRET,
  filesFolder,
  githubEnvironment,
  hasReleaseDbEnv,
  hasWorkerDbEnv,
  healthPath,
  PREVIEW_GATE_SECRET,
  processServices,
  promoteCommand,
  promoted,
  RELEASE_DB_ENV,
  ROLLBACK_INPUTS,
  runnerLabel,
  type StorageVolumeFolder,
  serviceEnvSecret,
  sqliteFolder,
  storageVolumeFolders,
  supercronicArch,
  VALUES_ONLY_INPUT,
  WORKER_DB_ENV,
} from "./shared";
export {
  RESTORE_APPROVAL_FILE,
  restoreApprovalLine,
  SCHEDULED_LOG,
} from "./snapshot-script";
export {
  migratedParts,
  releaseSnapshotServers,
  rollbackServers,
  SNAPSHOT_SCRIPT,
  type SnapshotPart,
  snapshotAboutPath,
  snapshotOlderPath,
  snapshotParts,
} from "./snapshots";
export {
  ACTIVE_COPIES_FILE,
  ACTIVE_COPIES_NOTICE_PREFIX,
  ACTIVE_WORKERS_DIR,
  ACTIVE_WORKERS_NOTICE_PREFIX,
  CONTROLLER_PAUSED_FILE,
  CONTROLLERS_DIR,
  canaryRollbackCommands,
  copyServerPrepullCommands,
  copyServerRollbackCommands,
  copyServerSwitchCommands,
  DATABASE_CHANGED,
  type EdgeFiles,
  KEPT_START_SCRIPT,
  OTHERS_HELD,
  PREVIOUS_RELEASE_RECORD,
  RELEASE_RECORD,
  rollbackCommands,
  START_SWITCHED,
  STOPPED_MARKER,
  switchCommands,
} from "./switch";

import { orUploadFailed, uploadPlace, uploadStart } from "./uploads";

/**
 * The Cloudflare Access service token the deploy workflow reaches SSH through the tunnel with
 * (tunnel mode only; terraform outputs `deploy_service_token_client_id` and
 * `deploy_service_token_client_secret`). `opscrew provision` sets them next to
 * {@link DEPLOY_SECRETS}.
 */
export const TUNNEL_DEPLOY_SECRETS = {
  serviceTokenId: "OPSCREW_TUNNEL_SERVICE_TOKEN_ID",
  serviceTokenSecret: "OPSCREW_TUNNEL_SERVICE_TOKEN_SECRET",
} as const;

/**
 * {@link TUNNEL_DEPLOY_SECRETS} of the new account while the app moves to another Cloudflare
 * account: its deploy service token, which SSH uses once Access refuses the first. Provision never
 * sets them.
 */
export const TUNNEL_DEPLOY_SECRETS_NEW = {
  serviceTokenId: "OPSCREW_TUNNEL_SERVICE_TOKEN_ID_NEW",
  serviceTokenSecret: "OPSCREW_TUNNEL_SERVICE_TOKEN_SECRET_NEW",
} as const;

const SSH_OPTS_BASE = `-o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o BatchMode=yes -o ConnectTimeout=20 ${SSH_KEEP_ALIVE}`;

/**
 * Where the deploy keeps its SSH key (`opscrew`), known hosts and, in tunnel mode, SSH config: the
 * runner's `~/.ssh` on GitHub's machines, which no other job uses; on a runner machine
 * ({@link onRunnerMachine}) the job's own `$RUNNER_TEMP/opscrew-ssh`, which the runner empties
 * after the job.
 */
function sshFile(machine: boolean, name: string): string {
  return machine ? `"$RUNNER_TEMP/opscrew-ssh/${name}"` : `~/.ssh/${name}`;
}

/** ` -o Port=<port>` for an SSH port other than 22; nothing for 22 or none. */
function portOption(port: number | undefined): string {
  return port === undefined || port === 22 ? "" : ` -o Port=${port}`;
}

/**
 * The bash `ssh_opts` array shared by every `ssh` and `scp` call. A server whose sshd listens on a
 * port other than 22 (public mode) gets `-o Port=<port>`, which both `ssh` and `scp` honour (and
 * which makes ssh look up `[host]:port` in known_hosts, as provision writes it). Tunnel mode never
 * gets it: cloudflared's ProxyCommand ignores the client-side port, the tunnel itself routes to the
 * server's sshd port, and known_hosts holds the bare SSH hostname. On a runner machine the options
 * name the job's own known hosts and SSH config ({@link sshFile}) too. Every
 * connection is kept alive ({@link SSH_KEEP_ALIVE}).
 */
export function sshOptsLine(port: number | undefined, tunnel: boolean, machine: boolean): string {
  const portOpt = tunnel ? "" : portOption(port);
  const known = machine ? ` -o UserKnownHostsFile=${sshFile(machine, "known_hosts")}` : "";
  const config = machine ? ` -F ${sshFile(machine, "config")}` : "";
  return `ssh_opts=(-i ${sshFile(machine, "opscrew")}${known}${config} ${SSH_OPTS_BASE}${portOpt})`;
}

/**
 * Checks the SSH port a workflow connects to.
 * @throws Error when it is not a whole number from 1 to 65535.
 */
export function checkSshPort(port: number | undefined): void {
  if (port === undefined) return;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(
      `The server's SSH port "${port}" is not a whole number between 1 and 65535. Check the port sshd listens on (sshd -T) and run the command again.`,
    );
  }
}

/**
 * URL the deploy job polls after starting the new version: the health path on the app's domain;
 * without one, on the server's address from GitHub's machines or a runner machine, or on the
 * machine's own edge (`http://127.0.0.1`) from the server's runner. On this computer (the localhost
 * target, `local`), HTTPS at the app's hostname there and the target's HTTPS port, which the
 * health check resolves to 127.0.0.1 ({@link healthScript}): the plain HTTP port only redirects.
 */
export function healthUrl(plan: DeployPlan, local?: LocalEdge): string {
  const path = healthPath(plan);
  if (local !== undefined) return `https://${local.hostname}${httpsPortSuffix(local.port)}${path}`;
  if (plan.dns.domain) return `https://${plan.dns.domain}${path}`;
  if (!deploysInPlace(plan)) return `http://${secret(plan, DEPLOY_SECRETS.host)}${path}`;
  return `http://127.0.0.1${path}`;
}

/**
 * Let's Encrypt's limit on new certificates for the exact same set of names: 5 per 7 days, one
 * more about every 34 hours (https://letsencrypt.org/docs/rate-limits/, checked 2026-10-15).
 */
const LETS_ENCRYPT_SAME_NAMES_PER_WEEK = 5;

/**
 * Whether the health check reaches the proxy's own certificate from Let's Encrypt: the plan has a
 * domain, no tunnel, and is not on this computer (whose leaf comes from OpsCrew's local CA). Then
 * a failed TLS handshake means that the proxy has no certificate yet (Let's Encrypt's limit is
 * the usual cause on a server rebuilt many times): curl's own (exit 35 or 60) or, behind
 * Cloudflare's proxy, Cloudflare's with the server (HTTP 525 or 526).
 */
function edgeServesTls(plan: DeployPlan, tunnelHost: string | undefined): boolean {
  return (
    plan.target.provider !== "localhost" &&
    plan.dns.domain !== undefined &&
    tunnelHost === undefined
  );
}

/** On this computer: the app's hostname there and the target's HTTPS port. */
export interface LocalEdge {
  hostname: string;
  port: number;
}

/** Sets `edge` to the `HOST` deploy secret, an IPv6 address in brackets as curl's `--connect-to` takes it. */
const HOME_EDGE_ADDRESS = 'if [[ $HOST == *:* ]]; then edge="[$HOST]"; else edge="$HOST"; fi';

/**
 * curl's options for a DNS-only app on a server at home, none otherwise: the domain goes to the
 * edge directly, as on the local runner, so the router's hairpin NAT can't fail a deploy. On the
 * server's own runner that is its loopback; on a runner machine, the server's LAN address in the
 * `HOST` deploy secret, which the health step gets, as `$edge` ({@link HOME_EDGE_ADDRESS}). It may
 * be a name, which `--connect-to` takes and `--resolve` doesn't. Behind the proxy the check goes
 * out to Cloudflare, which comes back in from outside.
 */
function homeResolve(plan: DeployPlan): string {
  if (!homeDnsOnly(plan)) return "";
  const { domain } = plan.dns;
  return onRunnerMachine(plan)
    ? ` --connect-to ${domain}:443:$edge:443`
    : ` --resolve ${domain}:443:127.0.0.1 --resolve ${domain}:80:127.0.0.1`;
}

/**
 * The health check's script. With `tlsHint`, curl's exit codes and HTTP statuses are recorded
 * and, when every attempt failed a TLS handshake, the error says that the server has no
 * certificate yet; otherwise, and without `tlsHint`, it says only that the new version did not
 * answer. On this computer (`local`), curl connects to 127.0.0.1 and trusts only OpsCrew's local
 * CA, whose certificate the local runner names in `OPSCREW_LOCAL_CA_FILE`. That CA publishes no
 * revocation list, so `--ssl-no-revoke` keeps Windows' curl (Schannel, as in Git for Windows) from
 * refusing its certificate as of unknown revocation status; other TLS libraries ignore it. For a
 * DNS-only app on a server at home, curl resolves the domain itself ({@link homeResolve}). Behind
 * Cloudflare Access its login page is told from the app's answer ({@link accessCheckLines}).
 */
function healthScript(plan: DeployPlan, tlsHint: boolean, local?: LocalEdge): string[] {
  const [strict = "", ...lines] = answerScript(plan, tlsHint, local);
  const check: AccessCheck = {
    ask: curlAnswer("$URL"),
    path: healthPath(plan),
    url: "$URL",
    tries: 30,
    pause: 6,
    say: annotate,
    known: SERVER_CHECKED,
  };
  return block([strict, ...accessCheckLines(plan, check, lines)], 4);
}

/** {@link healthScript}'s lines, not indented, for an app whose address answers for itself. */
function answerScript(plan: DeployPlan, tlsHint: boolean, local?: LocalEdge): string[] {
  const failed = 'echo "::error::The new version did not answer at $URL."';
  const resolve = homeResolve(plan);
  const curl =
    local === undefined
      ? `curl -fsS --max-time 10${resolve}`
      : `curl -fsS --max-time 10 --resolve ${local.hostname}:${local.port}:127.0.0.1 --cacert "$OPSCREW_LOCAL_CA_FILE" --ssl-no-revoke`;
  return [
    "set -euo pipefail",
    ...(homeDnsOnly(plan) && onRunnerMachine(plan) ? [HOME_EDGE_ADDRESS] : []),
    ...(local === undefined
      ? []
      : [
          'if [[ -z "${OPSCREW_LOCAL_CA_FILE:-}" ]]; then',
          `  echo "::error::This runner does not set OPSCREW_LOCAL_CA_FILE, the certificate of OpsCrew's local CA that the app's HTTPS is checked with. Start it with \\\`${runnerStartCommand(plan)}\\\`, which sets it."`,
          "  exit 1",
          "fi",
        ]),
    ...(tlsHint ? ["tls_only=1"] : []),
    "for attempt in $(seq 1 30); do",
    ...(tlsHint
      ? [
          "  code=0",
          `  status="$(curl -fsS --max-time 10${resolve} -o /dev/null -w '%{http_code}' "$URL")" || code=$?`,
          '  if [ "$code" -eq 0 ]; then',
        ]
      : // bash discards the body: Windows' curl gets `/dev/null` unchanged on the local runner
        // (MSYS_NO_PATHCONV), where there is no such file.
        [`  if ${curl} "$URL" > /dev/null; then`]),
    '    echo "Healthy after $attempt attempt(s)."',
    "    exit 0",
    "  fi",
    ...(tlsHint
      ? ['  case "$code:$status" in 35:* | 60:* | 22:525 | 22:526) ;; *) tls_only=0 ;; esac']
      : []),
    "  sleep 6",
    "done",
    ...(tlsHint
      ? [
          'if [ "$tls_only" -eq 1 ]; then',
          `  echo "::error::The new version did not answer at $URL: every attempt failed the TLS handshake, so the server has no certificate for this domain yet. Let's Encrypt issues at most ${LETS_ENCRYPT_SAME_NAMES_PER_WEEK} certificates per week for the same set of names, so a server rebuilt many times can reach that limit. Wait (one more becomes available about every 34 hours) or use another hostname, then deploy again."`,
          "else",
          `  ${failed}`,
          "fi",
        ]
      : [failed]),
    "exit 1",
  ];
}

/**
 * Where the deploy's cloudflared is: /usr/local/bin on GitHub's machines; on a runner machine,
 * whose user has no sudo, the downloaded file in the job's temp folder.
 */
function cloudflaredPath(machine: boolean): string {
  return machine ? "$RUNNER_TEMP/cloudflared" : "/usr/local/bin/cloudflared";
}

/** The tunnel's `ProxyCommand` script, beside the deploy's SSH key ({@link accessSshScript}). */
const ACCESS_SSH = "opscrew-access-ssh";

/**
 * Writes the tunnel's `ProxyCommand` to `file`: `cloudflared access ssh` (at `cloudflared`) to the
 * host it is given, with the service token from the step's environment. While the `_NEW` one is
 * set (during a move to another Cloudflare account, whose Access takes over at the switch), Access
 * is first asked over HTTPS which token it takes, since cloudflared may wait for a browser login
 * instead of failing on a refused one: the deploy's, else the new account's, else neither (a 401,
 * 403 or redirect each time) and the connection fails. Each probe takes at most 5 s, so both and
 * cloudflared fit in ssh's 20 s `ConnectTimeout`. The tokens reach curl only in a header file in
 * the job's temp folder that only the runner user reads, removed right after (also when ssh stops
 * the script); the script names the variables, never their values.
 */
function accessSshScript(plan: DeployPlan, cloudflared: string, file: string): string[] {
  const script = [
    "#!/bin/sh",
    "headers=",
    `trap 'rm -f "$headers"; exit 1' HUP INT TERM`,
    "accepted() {",
    '  headers="$(mktemp "$RUNNER_TEMP/opscrew-access.XXXXXX")"',
    `  (umask 077 && printf 'CF-Access-Client-Id: %s\\nCF-Access-Client-Secret: %s\\n' "$1" "$2" > "$headers")`,
    `  code="$(curl -sS --max-time 5 -o /dev/null -w '%{http_code}' -H @"$headers" "https://$3" || true)"`,
    '  rm -f "$headers"',
    '  case "$code" in 401 | 403 | 3??) return 1 ;; esac',
    "}",
    'if [ -n "$TUNNEL_SERVICE_TOKEN_ID_NEW" ] && ! accepted "$TUNNEL_SERVICE_TOKEN_ID" "$TUNNEL_SERVICE_TOKEN_SECRET" "$1"; then',
    '  if ! accepted "$TUNNEL_SERVICE_TOKEN_ID_NEW" "$TUNNEL_SERVICE_TOKEN_SECRET_NEW" "$1"; then',
    `    echo "::error::Cloudflare Access refused the deploy's service token in both Cloudflare accounts, the one the app moves from and the one it moves to. Run opscrew cloudflare move${appFlag(plan)} again to set the new account's token, then run the workflow again." >&2`,
    "    exit 1",
    "  fi",
    '  TUNNEL_SERVICE_TOKEN_ID="$TUNNEL_SERVICE_TOKEN_ID_NEW"',
    '  TUNNEL_SERVICE_TOKEN_SECRET="$TUNNEL_SERVICE_TOKEN_SECRET_NEW"',
    "  export TUNNEL_SERVICE_TOKEN_ID TUNNEL_SERVICE_TOKEN_SECRET",
    "fi",
    `exec "${cloudflared}" access ssh --hostname "$1"`,
  ];
  return [
    `    cat > ${file} <<'ACCESS_SSH'`,
    ...script.map((line) => `    ${line}`),
    "    ACCESS_SSH",
    `    chmod 700 ${file}`,
  ];
}

/**
 * Tunnel mode: installs the pinned cloudflared on the runner after checking its SHA-256, so SSH can
 * go through Cloudflare Access (`ProxyCommand cloudflared access ssh`), at {@link cloudflaredPath}.
 */
function installCloudflaredStep(machine: boolean): string[] {
  const path = cloudflaredPath(machine);
  const arch = (uname: string, name: PinArch) =>
    `      ${uname}) url='${toolDownloadUrl("cloudflared", name)}'; sum='${TOOLS.cloudflared.sha256[name]}' ;;`;
  return [
    `- name: Install cloudflared ${TOOLS.cloudflared.version}`,
    "  run: |",
    "    set -euo pipefail",
    '    case "$(uname -m)" in',
    arch("x86_64", "amd64"),
    arch("aarch64", "arm64"),
    '      *) echo "::error::OpsCrew has no cloudflared build for this runner ($(uname -m))."; exit 1 ;;',
    "    esac",
    '    curl -fsSL --retry 3 -o "$RUNNER_TEMP/cloudflared" "$url"',
    '    echo "$sum  $RUNNER_TEMP/cloudflared" | sha256sum -c -',
    ...(machine
      ? [`    chmod 0755 "${path}"`, `    "${path}" --version`]
      : [
          `    sudo install -m 0755 "$RUNNER_TEMP/cloudflared" ${path}`,
          "    cloudflared --version",
        ]),
  ];
}

/** The `env:` lines that give a step each env file's secret under its own name. */
function envFileEnv(plan: DeployPlan, envFiles: readonly EnvFile[]): string[] {
  return deployValueEnv(plan, envFileValues(envFiles));
}

/**
 * What the upload copies next to compose.yaml, from the environment's {@link runtimeDir}: the
 * `services` folder and the crontab when {@link renderRuntimeFiles} renders them, and the `edge`
 * folder (the edge's Compose file, the app's site and, with origin TLS, `tls/pull.pem`), which the
 * start step puts in place; with OpsCrew's agent (`serverAgent` `on`), its `agent` folder.
 */
export function runtimeUploads(
  plan: DeployPlan,
  serverAgent: RuntimeContext["serverAgent"],
): string[] {
  const dir = runtimeDir(plan);
  const top = renderRuntimeFiles(plan, { serverAgent }).map(
    (file) => `${dir}/${file.path.slice(dir.length + 1).split("/")[0]}`,
  );
  return [...new Set(top)];
}

/**
 * The push filter's patterns of the repository paths the upload copies (`files`): every file of a
 * folder {@link renderRuntimeFiles} renders into (`services`, and `edge`, which the edge check reads
 * too, and the agent's with `serverAgent` `on`), or the file itself (`compose.yaml`, the crontab,
 * the additions).
 */
function uploadReads(
  plan: DeployPlan,
  files: readonly string[],
  serverAgent: RuntimeContext["serverAgent"],
): string[] {
  const rendered = renderRuntimeFiles(plan, { serverAgent }).map((file) => file.path);
  return files.map((path) =>
    rendered.some((file) => file.startsWith(`${path}/`)) ? inFolder(path) : path,
  );
}

/**
 * The lines of `script` indented into a step's `run: |` block, each line of an entry that holds
 * several too (a PostgreSQL's logins' SQL, 047), or the workflow would not parse. Empty lines stay
 * empty.
 */
function runBlock(script: readonly string[]): string[] {
  return script
    .flatMap((entry) => entry.split("\n"))
    .map((line) => (line.length > 0 ? `    ${line}` : ""));
}

/** How messages name the app's server. */
const APP_SERVER_WORDS = "the app's server";

/** The lines of a server script for a `run: |` block, ended by the heredoc's `REMOTE`. */
function remote(script: readonly string[]): string[] {
  return [...runBlock(script), "    REMOTE"];
}

/** Over SSH as `deploy`, from GitHub's machines (after `ssh_opts`). */
const OVER_SSH: On = (command) => `ssh "\${ssh_opts[@]}" "deploy@\${HOST}" '${command}'`;

/** A step's lines that decrypt the files the app reads, and those that put them on a machine (127). */
const openFilesLines = (plan: DeployPlan) =>
  openEncryptedFilesLines(plan, { from: "tag" }).map((line) => `    ${line}`);
const putFilesLines = (plan: DeployPlan, dir: string, on: On) =>
  putEncryptedFilesLines(plan, dir, '"$IMAGE"', on, orUploadFailed).map((line) => `    ${line}`);

/** Shown when the origin certificate's deploy secret holds no certificate and key. */
function originTlsMissing(plan: DeployPlan): string {
  return `::error::The deploy secret ${readSecretName(plan, DEPLOY_SECRETS.originTls)} must hold the app's Cloudflare origin certificate, then its private key. Run \\\`${provisionCommand(plan)}\\\` again to set it, then deploy again.`;
}

/**
 * The upload's lines for origin TLS: the certificate and the key from {@link DEPLOY_SECRETS}'
 * `originTls`, each on the stdin of a command `on` the machine (never in a command line or the
 * log), into `dir`, the app's origin TLS folder (`/srv/edge/tls/<app>`, 0700, files 0600), as
 * `origin.pem.new` and `origin.key.new`, which the start step puts in place under the edge's lock,
 * with `pull.pem` from the uploaded edge files.
 */
function originTlsUpload(plan: DeployPlan, dir: string, on: On): string[] {
  const value = `"$${DEPLOY_SECRETS.originTls}"`;
  return [
    `    case "\${${DEPLOY_SECRETS.originTls}:-}" in`,
    '      *"-----BEGIN CERTIFICATE-----"*"PRIVATE KEY-----"*) ;;',
    `      *) echo "${originTlsMissing(plan)}"; exit 1 ;;`,
    "    esac",
    `    printf '%s\\n' ${value} | sed '/-BEGIN [A-Z ]*PRIVATE KEY-/,$d' | ${on(`umask 077 && mkdir -p ${dir} && chmod 700 ${dir} && cat > ${dir}/origin.pem.new`)} || upload_failed`,
    `    printf '%s\\n' ${value} | sed -n '/-BEGIN [A-Z ]*PRIVATE KEY-/,$p' | ${on(`umask 077 && cat > ${dir}/origin.key.new`)} || upload_failed`,
  ];
}

/** Shown when the shared-header edge origin-verification secret is missing or malformed. */
function originTokenMissing(plan: DeployPlan): string {
  return `::error::The deploy secret ${readSecretName(plan, DEPLOY_SECRETS.edgeOriginToken)} must hold 1 or 2 lines of 64 lower-case hex characters for the app's edge origin-verification header. Run \\\`${provisionCommand(plan)}\\\` again to set it, then deploy again.`;
}

/**
 * The upload's lines for a `shared-header` edge provider (ADR 0038 D6): validates 1 or 2 lines of
 * 64-char hex from {@link DEPLOY_SECRETS}' `edgeOriginToken` without printing any value, renders
 * the reverse-proxy snippet, and pipes it on stdin into `dir` (`/srv/edge/tls/<app>`, 0700, file
 * 0600) as `origin-token.<ext>.new`, which the start step swaps into place under the edge lock.
 */
function originTokenUpload(plan: DeployPlan, dir: string, on: On): string[] {
  const edgeId = activeEdgeProvider(plan);
  const headerName =
    edgeId !== undefined
      ? edgeProvider(edgeId).capabilities.originAuthHeader
      : hasCloudFront(plan.target)
        ? AWS_CLOUDFRONT_ORIGIN_HEADER
        : undefined;
  if (headerName === undefined) return [];
  const proxy = edgeProxy(plan);
  const file = ORIGIN_TOKEN_FILE[proxy];
  const missing = originTokenMissing(plan);
  const render =
    proxy === "caddy"
      ? `printf '@bad_origin_token {\\n\\tnot header_regexp ${headerName} ^(%s)$\\n}\\nrespond @bad_origin_token 403\\n' "$origin_pattern"`
      : proxy === "nginx"
        ? `printf 'if (${nginxHeaderVar(headerName)} !~ "^(%s)$") {\\n\\treturn 403;\\n}\\n' "$origin_pattern"`
        : `printf 'RewriteCond %%{REQUEST_URI} !^/\\\\.well-known/acme-challenge/[^/]+$\\nRewriteCond %%{HTTP:${headerName}} !^(%s)$\\nRewriteRule ^ - [F]\\n' "$origin_pattern"`;
  return [
    '    origin_pattern=""',
    "    origin_count=0",
    '    while IFS= read -r _tok || [ -n "$_tok" ]; do',
    '      [ -z "$_tok" ] && continue',
    '      case "$_tok" in',
    `        *[!0-9a-f]*) echo "${missing}"; exit 1 ;;`,
    "      esac",
    `      if [ "\${#_tok}" -ne 64 ]; then echo "${missing}"; exit 1; fi`,
    "      origin_count=$((origin_count + 1))",
    '      origin_pattern="${origin_pattern:+${origin_pattern}|}${_tok}"',
    `    done <<< "\${${DEPLOY_SECRETS.edgeOriginToken}:-}"`,
    `    if [ "$origin_count" -lt 1 ] || [ "$origin_count" -gt 2 ]; then echo "${missing}"; exit 1; fi`,
    `    ${render} | ${on(`umask 077 && mkdir -p ${dir} && chmod 700 ${dir} && cat > ${dir}/${file}.new`)} || upload_failed`,
    "    unset _tok origin_pattern origin_count",
  ];
}

/**
 * Uploads the zone-scoped Cloudflare DNS-01 token to `/srv/edge/tls/cloudflare-dns.env` (mode 0600)
 * for AWS `ec2-compose` behind CloudFront (`keepCloudflareDns !== false`, T3415). Never printed.
 */
function cloudflareDnsTokenUpload(plan: DeployPlan, on: On): string[] {
  if (caddyDnsModule(plan) !== "github.com/caddy-dns/cloudflare") return [];
  const missing = `::error::The deploy secret ${readSecretName(plan, DEPLOY_SECRETS.cloudflareDnsToken)} must hold a zone-scoped Cloudflare Zone:DNS:Edit token for Caddy DNS-01 TLS. Run \\\`${provisionCommand(plan)}\\\` again to set it, then deploy again.`;
  return [
    `    if [ -z "\${${DEPLOY_SECRETS.cloudflareDnsToken}:-}" ]; then echo "${missing}"; exit 1; fi`,
    `    printf 'CLOUDFLARE_API_TOKEN=%s\\n' "\${${DEPLOY_SECRETS.cloudflareDnsToken}}" | ${on(`umask 077 && mkdir -p ${EDGE_DIR}/tls && chmod 700 ${EDGE_DIR}/tls && cat > ${EDGE_DIR}/tls/cloudflare-dns.env.new && mv -f ${EDGE_DIR}/tls/cloudflare-dns.env.new ${EDGE_DIR}/tls/cloudflare-dns.env`)} || upload_failed`,
  ];
}

/** Shown when the HTTP Basic Auth deploy secret is missing or malformed. */
function basicAuthMissing(plan: DeployPlan): string {
  return `::error::The deploy secret ${readSecretName(plan, DEPLOY_SECRETS.basicAuth)} must hold <username>:<bcrypt-hash> for HTTP Basic Auth. Run \\\`${provisionCommand(plan)}\\\` again to set it, then deploy again.`;
}

/**
 * The upload's lines for opt-in HTTP Basic Auth (`security.basicAuth`, feature 055): validates
 * `<username>:<bcrypt-hash>` from {@link DEPLOY_SECRETS}' `basicAuth` without printing any value,
 * renders the proxy-specific snippet (`basic-auth.caddy` or `basic-auth.htpasswd`), and pipes it
 * on stdin into `dir` (`/srv/edge/tls/<app>`, 0700, file 0600) as `basic-auth.<ext>.new`.
 */
function basicAuthUpload(plan: DeployPlan, dir: string, on: On): string[] {
  const proxy = edgeProxy(plan);
  const site = basicAuthSiteFor(plan, proxy);
  if (site === undefined) return [];
  const file = BASIC_AUTH_FILE[proxy];
  const missing = basicAuthMissing(plan);
  const render = basicAuthShellRender(proxy, site, [], canClose(plan) ? plan.app.name : undefined);
  return [
    `    IFS=: read -r _ba_user _ba_hash <<< "\${${DEPLOY_SECRETS.basicAuth}:-}"`,
    `    ${basicAuthShellCheck(`echo "${missing}"; exit 1`)}`,
    `    ${render} | ${on(`umask 077 && mkdir -p ${dir} && chmod 700 ${dir} && cat > ${dir}/${file}.new`)} || upload_failed`,
    "    unset _ba_user _ba_hash",
  ];
}

/** Shown when the release command's migration login deploy secret is absent or empty. */
function releaseDbEnvMissing(plan: DeployPlan): string {
  return `The deploy secret ${readSecretName(plan, RELEASE_DB_ENV.secret)} is missing or empty, so OpsCrew stopped before replacing any credential files. Run \\\`${provisionCommand(plan)}\\\` again to restore it, then deploy again.`;
}

/**
 * When PostgreSQL uses separate logins ({@link hasReleaseDbEnv}), verifies that
 * {@link RELEASE_DB_ENV}'s secret is present and non-empty (not whitespace-only) before replacing
 * any credential files, so `release.db.env` is never written empty and migrations never inherit
 * the restricted runtime login from `app.env`.
 */
function releaseDbEnvCheck(plan: DeployPlan): string[] {
  if (!hasReleaseDbEnv(plan)) return [];
  return block(
    refuse(`[[ "\${${RELEASE_DB_ENV.secret}:-}" != *[![:space:]]* ]]`, releaseDbEnvMissing(plan)),
    4,
  );
}

/**
 * Preflight check for multi-server deploys with separate PostgreSQL logins, so extra servers'
 * credential files are not replaced either when {@link RELEASE_DB_ENV}'s secret is absent or empty.
 */
function releaseDbEnvPreflightStep(plan: DeployPlan): string[] {
  if (!hasReleaseDbEnv(plan)) return [];
  return [
    "- name: Check that the release migration login secret is set",
    "  env:",
    `    ${RELEASE_DB_ENV.secret}: ${secret(plan, RELEASE_DB_ENV.secret)}`,
    "  run: |",
    "    set -euo pipefail",
    ...releaseDbEnvCheck(plan),
  ];
}

/**
 * Each env file onto the machine on the stdin of a command `on` it, from its secret (the step's
 * variable of the same name), never in a command line or the log, into the upload's folder
 * (`uploads.ts`) in the app's folder `dir`; the names of the decrypted values go right before
 * `app.env`.
 */
function envFileWrites(
  envFiles: readonly EnvFile[],
  dir: string,
  on: On,
  plan?: DeployPlan,
): string[] {
  return envFiles.flatMap((env) => {
    const value = env.required ? `"\${${env.secret}}"` : `"\${${env.secret}:-}"`;
    const write = `umask 077 && cat > ${uploadDir(dir)}/${env.file}`;
    const line = `    ${orUploadFailed(`printf '%s\\n' ${value} | ${on(write)}`)}`;
    if (env.file !== APP_ENV_FILE.file || plan === undefined) return [line];
    const names = encryptedEnvNamesWriteCommand(plan, uploadDir(dir), on);
    return [...(names === undefined ? [] : [`    ${orUploadFailed(names)}`]), line];
  });
}

/**
 * This run's id and attempt (1 on a runner that doesn't set it), which {@link keepValues} records,
 * {@link valuesBackCommands} checks and the hold of the app's other servers names.
 */
const THIS_RUN = '"$GITHUB_RUN_ID.${GITHUB_RUN_ATTEMPT:-1}"';

/**
 * The line before a step's upload gets in place ({@link placeLines}) in the app's folder `dir` on the
 * machine `on` reaches, before any start there: it keeps `app.env` and `mask.re` as they are, for this run
 * ({@link keepValues}). When this or a later step fails before the start, the rollback step puts
 * them back ({@link valuesBackBeforeStart}); the switch there removes them ({@link VALUES_BEFORE}).
 */
function keepValuesLine(dir: string, on: On, plan?: DeployPlan): string {
  return `    ${orUploadFailed(`printf '%s\\n' ${THIS_RUN} | ${on(keepValues(dir, plan))}`)}`;
}

/** The start of a step's upload to the app's folder `dir` on the machine `on` reaches. */
function uploadLines(dir: string, on: On, machine: string, tls?: string): string[] {
  const say = (message: string) => `printf '::error::%s\\n' ${message}`;
  const to = { dir, on, machine, say, ...(tls === undefined ? {} : { tls }) };
  return uploadStart(to).map((line) => `    ${line}`);
}

/** The end of a step's upload: all of it in place ({@link uploadPlace}). */
function placeLines(plan: DeployPlan, dir: string, on: On): string[] {
  return uploadPlace(plan, dir, on).map((line) => `    ${line}`);
}

/** {@link maskFileWrite} into a step's upload. */
function maskLines(
  plan: DeployPlan,
  server: string,
  envFiles: readonly EnvFile[],
  dir: string,
  on: On,
): string[] {
  const lines = maskFileWrite(plan, server, envFiles, uploadDir(dir), on);
  return lines.map((line, i) => `    ${i === lines.length - 1 ? orUploadFailed(line) : line}`);
}

/** The `id` of the upload, the step that keeps the values on the app's machine. */
const UPLOAD_STEP = "upload";

/** Valid GitHub Actions step `id` for the copy server `server`. */
function copyStepId(server: string): string {
  return `copy_${server.replaceAll("-", "_")}`;
}

/**
 * The `id` of the step that keeps the values on the copy server `server`: its services' step when it
 * runs any, else its pre-pull ({@link keepValuesLine}).
 */
function valuesStepId(server: string): string {
  return `values_${server.replaceAll("-", "_")}`;
}

/**
 * How a web copy's deploy step ended, for the canary's cleanup in the rollback step. That script
 * is longer than GitHub allows inline and moves to a file (`long-runs.ts`), which can't hold an
 * expression, so it reads these from the step's environment.
 */
function copyOutcomeVariable(server: string): string {
  return `COPY_OUTCOME_${server.toUpperCase().replaceAll("-", "_")}`;
}

/** The rollback step's variable with the outcome of {@link valuesStepId}'s step. */
function valuesOutcomeVariable(server: string): string {
  return `VALUES_${server.toUpperCase().replaceAll("-", "_")}`;
}

/**
 * The upload of `server`'s {@link snapshotScript} into the app's folder `dir` there, on the stdin
 * of a command `on` the machine, with the step's other files: it is renamed in place, so a snapshot
 * that runs meanwhile keeps reading its own copy. None without data on the server.
 */
function snapshotUpload(plan: DeployPlan, server: string, dir: string, on: On): string[] {
  const script = snapshotScript(plan, server);
  if (script.length === 0) return [];
  const path = `${uploadDir(dir)}/${SNAPSHOT_SCRIPT}`;
  return [
    `    ${orUploadFailed(`${on(`umask 077 && cat > ${path}`)} <<'SNAPSHOT'`)}`,
    ...runBlock(script),
    "    SNAPSHOT",
  ];
}

/**
 * Saves the running version as `.env.previous` and prints its image, in the app's folder; an
 * earlier run's database marker ({@link DATABASE_CHANGED}) goes, so this run's rollback step never
 * acts on it.
 */
const SAVE_PREVIOUS = `rm -f ${DATABASE_CHANGED} && if [ -f .env ]; then ${KEEP_ENV} && sed -n "s/^APP_IMAGE=//p" .env; else rm -f .env.previous; fi`;

/**
 * {@link SAVE_PREVIOUS} with OpsCrew's agent, whose upload writes the deploy user's ids into `.env`
 * first: a `.env` that names no image (a first deploy) holds no previous version.
 */
const SAVE_PREVIOUS_AGENT = `rm -f ${DATABASE_CHANGED} && if grep -qs "^APP_IMAGE=" .env; then ${KEEP_ENV} && sed -n "s/^APP_IMAGE=//p" .env; else rm -f .env.previous; fi`;

/** What the start step runs in the app's folder to save the running version ({@link Upload}). */
function savePrevious(plan: DeployPlan, upload: Upload): string {
  return upload.serverAgent === "on" || gameServerAgentOf(plan) !== undefined
    ? SAVE_PREVIOUS_AGENT
    : SAVE_PREVIOUS;
}

/**
 * Prints the image `.env` names in the app's folder `dir`, if any, also before the folder exists
 * (a first deploy); changes nothing.
 */
function readRunning(dir: string): string {
  return `f=${dir}/.env; if [ -f "$f" ]; then sed -n "s/^APP_IMAGE=//p" "$f"; fi`;
}

/** How the start and rollback steps reach the app's machine: over SSH, or on the runner's own. */
interface Reach {
  /** The steps' `env:` lines for it. */
  env: readonly string[];
  /** The scripts' first lines after their checks (`ssh_opts`, or the app's folder `dir`). */
  prelude: readonly string[];
  /** The command that runs {@link SAVE_PREVIOUS} in the app's folder. */
  savePrevious: string;
  /** The command that saves the kept start script ({@link KEPT_START_SCRIPT}) from stdin. */
  saveStart: string;
  /** The command that prints the image the app's machine runs ({@link readRunning}). */
  readRunning: string;
  /** The command that prints `held` and its holder while the app is held ({@link heldProbe}). */
  held: string;
  /** The command that prints `paused` and its bounded summary when deploys are paused ({@link pausedProbe}). */
  paused: string;
  /** Logs in to GHCR with `$REGISTRY_TOKEN` in the app's own Docker settings (script lines). */
  login: readonly string[];
  /** The shell there, which reads a script on its stdin (`-s`). */
  sh: string;
  /** {@link Reach.sh} with the run's id in its environment ({@link WITH_RUN_ID}). */
  shWithRunId: string;
  /** What to do when the rollback failed. */
  stuck: string;
  /** How messages name the app's machine: the app's server, or this computer. */
  machine: string;
}

/**
 * The shell the start and rollback scripts run in: with OpsCrew's agent, whose progress lines name
 * the run, {@link Reach.shWithRunId}, so the scripts hold no GitHub expression (issue #96).
 */
function scriptShell(reach: Reach, ctx: RuntimeContext): string {
  return ctx.serverAgent === "on" ? reach.shWithRunId : reach.sh;
}

/** The health step's condition: this run started the app here, not held by or moving in a move. */
const APP_STARTED = "steps.start.outputs.waiting != 'true' && steps.start.outputs.moved != 'true'";

/** Also the health step's: a closed app (107) shows its page; the start scripts checked the version. */
const NOT_CLOSED = " && steps.start.outputs.closed != 'true'";

/**
 * The health step of a Docker game server without a web process, under the web apps' name and
 * condition, so a reader of the run can tell a started game from one that waits for a move's data
 * (#509). It checks nothing itself: the start script already waited for the app's container.
 */
function dockerGameHealthStep(plan: DeployPlan): string[] {
  if (plan.gameServer?.runtime !== "docker") return [];
  return [
    "- name: Check that the app is healthy",
    `  if: ${APP_STARTED}`,
    '  run: echo "The start step already waited until the app\'s container passed its checks."',
  ];
}

/**
 * The start step. Saving the running version is the first thing done on the machine (its image is
 * the job's `previous` output), and the rollback only switches back when `.env` already names this
 * run's image, so a failure before the switch never restores an older version. The registry login
 * goes into the app's own Docker settings: another app's deploy logs out of the same registry.
 * `MODE` is the switch script's `$2`: a rollback dispatch's `rollback` runs no release command.
 * With extra servers whose data each release snapshots (`others`), `$3` names those whose
 * snapshot the rollback restored ({@link othersStep}). The script's output goes to the log and to
 * the job's temp folder too: when a move's marker held the app ({@link MOVE_WAITING_NOTICE}), the
 * step's output `waiting` is `true`; when it deployed the app on a move's copied data
 * ({@link MOVE_COPIED_NOTICE}), `moved` is. Either skips the health check, which would find no
 * app, or the server the app moves from: the move checks the app on the server itself. A Docker
 * game server without a web process sets only `waiting`: on copied data it starts and is checked
 * here ({@link dockerGameHealthStep}). When `opscrew maintenance on` keeps the app closed, `closed` is
 * `true` and only the health check from outside is left out: the new version runs, but isn't open.
 */
function startStep(
  plan: DeployPlan,
  ctx: RuntimeContext,
  edgeFiles: EdgeFiles,
  reach: Reach,
  others: readonly string[],
): string[] {
  const restored = others.length > 0;
  const canary = canaryOnServer(plan);
  const said = saysDeployed(plan);
  const savePreviousLines = [
    `previous="$(${reach.savePrevious})"`,
    // An image built on this computer (provision's first start of an environment on the local
    // runner) is no previous GHCR image: the prune job keeps none for it.
    'if [[ "$previous" == opscrew-local/* ]]; then previous=; fi',
    `if [[ -n "$previous" && ! "$previous" =~ ${DIGEST_REF_PATTERN} ]]; then previous=unknown; fi`,
    'echo "previous=$previous" >> "$GITHUB_OUTPUT"',
  ];
  return [
    "- id: start",
    "  name: Start the new version",
    "  env:",
    ...reach.env,
    `    IMAGE: ${imageOutput(plan, "image")}`,
    `    TAG: ${imageOutput(plan, "tag")}`,
    modeEnv(plan),
    ...(canary ? [`    CANARY_PERCENT: \${{ inputs.${CANARY_INPUTS.percent} }}`] : []),
    ...(restored ? [RESTORED_ENV] : []),
    "    REGISTRY_TOKEN: ${{ secrets.GITHUB_TOKEN }}",
    "  run: |",
    "    set -euo pipefail",
    ...block(CHECK_IMAGE, 4),
    ...(canary
      ? block(
          refuse(
            '[[ "$MODE" == canary && ! "$CANARY_PERCENT" =~ ^[1-9][0-9]?$ ]]',
            "The canary_percent input must be a whole number between 1 and 99.",
          ),
          4,
        )
      : []),
    '    echo "Deploying ${TAG:-the new image} as $IMAGE"',
    ...reach.prelude,
    ...(canary
      ? [
          '    if [[ "$MODE" != canary ]]; then',
          ...savePreviousLines.map((line) => `      ${line}`),
          "    fi",
        ]
      : savePreviousLines.map((line) => `    ${line}`)),
    ...reach.login,
    "    cat > \"$RUNNER_TEMP/opscrew-start.sh\" <<'REMOTE'",
    // The services' one-time setup steps come from the catalog; no entry has any yet.
    ...remote([
      "#!/bin/sh",
      ...switchCommands(plan, initStepsFor(plan), edgeFiles, {
        serverAgent: ctx.serverAgent,
        gameAgent: ctx.gameAgent,
        deployedLine: said,
      }),
    ]),
    ...(said ? ["    failed=0"] : []),
    "    {",
    `      ${scriptShell(reach, ctx)} -s -- "$IMAGE" "$MODE"${canary ? ` "\${CANARY_PERCENT:-0}" ${THIS_RUN}` : ""}${restored ? ' "$RESTORED"' : ""} < "$RUNNER_TEMP/opscrew-start.sh"`,
    ...(said
      ? [
          '    } | tee "$RUNNER_TEMP/opscrew-start.out" || failed=$?',
          `    ${summaryFrom(plan, '"$RUNNER_TEMP/opscrew-start.out"')}`,
          '    if (( failed )); then exit "$failed"; fi',
        ]
      : ['    } | tee "$RUNNER_TEMP/opscrew-start.out"']),
    ...(webProcessOf(plan) !== undefined || plan.gameServer?.runtime === "docker"
      ? [
          `    if grep -qxF ${shellQuote(MOVE_WAITING_NOTICE)} "$RUNNER_TEMP/opscrew-start.out"; then echo "waiting=true" >> "$GITHUB_OUTPUT"; fi`,
        ]
      : []),
    ...(webProcessOf(plan) === undefined
      ? []
      : [
          `    if grep -qxF ${shellQuote(MOVE_COPIED_NOTICE)} "$RUNNER_TEMP/opscrew-start.out"; then`,
          '      echo "moved=true" >> "$GITHUB_OUTPUT"',
          // The move can still go back: until it settles, the version isn't live (#509).
          ...(said ? [`      ${inSummary(sayNotDeployed(plan, NOT_DEPLOYED_REASONS.move))}`] : []),
          "    fi",
          ...(canClose(plan)
            ? [
                `    if grep ${shellQuote(`^${CLOSED_NOTICE_PREFIX}`)} "$RUNNER_TEMP/opscrew-start.out" >> "$GITHUB_STEP_SUMMARY"; then echo "closed=true" >> "$GITHUB_OUTPUT"; fi`,
              ]
            : []),
          ...(hasRemoteAppCopies(plan) &&
          (!usesManagedLoadBalancer(plan) || usesProviderBalancerGate(plan)) &&
          (plan.app.servers?.length ?? 0) > 0
            ? [
                `    if _ac_line="$(grep -m 1 -F ${shellQuote(ACTIVE_COPIES_NOTICE_PREFIX)} "$RUNNER_TEMP/opscrew-start.out" || true)" && [[ -n "$_ac_line" ]]; then`,
                '      echo "active_copies_set=true" >> "$GITHUB_OUTPUT"',
                `      echo "active_copies=\${_ac_line#${ACTIVE_COPIES_NOTICE_PREFIX}}" >> "$GITHUB_OUTPUT"`,
                "    fi",
              ]
            : []),
        ]),
    ...(scaledCopyWorkers(plan)
      ? [
          `    if _aw_line="$(grep -m 1 -F ${shellQuote(ACTIVE_WORKERS_NOTICE_PREFIX)} "$RUNNER_TEMP/opscrew-start.out" || true)" && [[ -n "$_aw_line" ]]; then`,
          `      echo "active_workers=\${_aw_line#${ACTIVE_WORKERS_NOTICE_PREFIX}}" >> "$GITHUB_OUTPUT"`,
          "    fi",
        ]
      : []),
    ...(canary
      ? [
          '    if [[ "$MODE" != canary ]]; then',
          `      ${reach.saveStart} < "$RUNNER_TEMP/opscrew-start.sh" || echo "::warning::The deploy succeeded, but OpsCrew could not save the kept start script (${KEPT_START_SCRIPT}) on the server. The next deploy will try again."`,
          "    fi",
        ]
      : [
          `    ${reach.saveStart} < "$RUNNER_TEMP/opscrew-start.sh" || echo "::warning::The deploy succeeded, but OpsCrew could not save the kept start script (${KEPT_START_SCRIPT}) on the server. The next deploy will try again."`,
        ]),
  ];
}

/**
 * In a rollback dispatch, once the switch and the check from outside passed: the run's summary
 * says which image the environment went back to, and its commit. A failed rollback says nothing
 * here; the rollback step reports it.
 */
function rolledBackStep(plan: DeployPlan): string[] {
  return [
    "- name: Say what the rollback went back to",
    `  if: ${ROLLING_BACK}`,
    "  env:",
    `    IMAGE: ${imageOutput(plan, "image")}`,
    `    TAG: ${imageOutput(plan, "tag")}`,
    ...run([
      "set -euo pipefail",
      "# The commit tag is <commit>, or <commit>-<env> outside prod.",
      'commit="${TAG##*:}"',
      'echo "Rolled back to \\`$IMAGE\\` (built from \\`${commit%%-*}\\`): no build, no release command." >> "$GITHUB_STEP_SUMMARY"',
    ]),
  ];
}

/**
 * The rollback step: runs when starting or checking the new version failed, or the run was
 * cancelled while it started, so a cancelled database step still gets its database back and the app
 * started; it always fails the job. When a step before the start failed (the start step skipped,
 * and no change on the other servers began), it only puts back the values the steps that ran kept
 * there ({@link valuesBackBeforeStart}). `localhost` is the app's
 * hostname on the localhost target, as the start script has it. In a rollback dispatch (`MODE`
 * `rollback`) its messages say that the rollback failed, and that the version restored is the one
 * that ran before it.
 *
 * With extra servers a rollback changes (`others`, plan.md D7, D13), it also runs when
 * {@link othersStep} failed or was cancelled, or a cancel skipped the start step after it. In a
 * rollback dispatch whose run held the app to change their data (`held`, the app's server's
 * record), it asks each of them whether this run's marker says its data may have changed
 * (`marked`); without that record no server was changed, and the app's rollback script runs as
 * before. With a marked server, or one that doesn't answer, it stops the app and puts each marked
 * one's data back as it was before the rollback (`back`), then runs the app's rollback script,
 * starts the app again (`resume`) once that script answered, and removes the record. When stopping
 * or a put-back failed, or a server's state is unknown, the app stays stopped with its requests let
 * through, nothing else runs, and the message says what state the servers are in and the way out
 * ({@link stuckLines}): no version starts on data it doesn't match.
 */
function rollbackStep(
  plan: DeployPlan,
  ctx: RuntimeContext,
  reach: Reach,
  localhost: LocalhostSite | undefined,
  others: readonly string[],
  copies: readonly string[] = [],
): string[] {
  const hold = (command: string) => `${reach.sh} -s -- ${command} < "$RUNNER_TEMP/opscrew-hold.sh"`;
  const script = '"$RUNNER_TEMP/opscrew-rollback-$server.sh"';
  const valid = `[[ "$MODE" == rollback && "\${IMAGE:-}" =~ ${DIGEST_REF_PATTERN} && "\${RUNNING:-}" =~ ${DIGEST_REF_PATTERN} ]]`;
  const allExtra = [...new Set([...others, ...copies])];
  const copyRollbackSetup =
    copies.length === 0
      ? []
      : [
          "    copy_server_sh() {",
          '      case "$1" in',
          ...copies.map((name) => {
            const options = `-i ${serversFile("key")} -o UserKnownHostsFile=${serversFile("known_hosts")} -F ${serversFile("config")} ${SSH_OPTS_BASE}${portOption(ctx.serverSshPorts?.[name])}`;
            return `        ${name}) ssh ${options} "deploy@\${${serverHostVariable(name)}}" sh -s -- "\${@:2}" ;;`;
          }),
          "        *) return 1 ;;",
          "      esac",
          "    }",
          ...copies.flatMap((name) => [
            `    cat > "$RUNNER_TEMP/opscrew-copy-rollback-${name}.sh" <<'REMOTE'`,
            ...remote(copyServerRollbackCommands(plan, name)),
          ]),
        ];
  const copyRollbackRun = (indent: string) =>
    copies.length === 0
      ? []
      : [
          `${indent}if [[ "\${IMAGE:-}" =~ ${DIGEST_REF_PATTERN} ]]; then`,
          `${indent}  for server in ${[...copies].reverse().join(" ")}; do`,
          `${indent}    copy_out="$(copy_server_sh "$server" "$IMAGE" < "$RUNNER_TEMP/opscrew-copy-rollback-$server.sh")" || copy_out=failed`,
          `${indent}    case "$copy_out" in`,
          `${indent}      restored) echo "Restored previous version on copy server $server." ;;`,
          `${indent}      unchanged | no-previous | held*) ;;`,
          `${indent}      *) echo "::error::OpsCrew could not restore the previous version on the copy server $server. Connect to $server and run \\\`docker compose ps\\\` in ${appDir(plan)}." ;;`,
          `${indent}    esac`,
          `${indent}  done`,
          `${indent}fi`,
        ];
  const putBack =
    others.length === 0
      ? []
      : [
          "    held=none",
          `    if ${valid}; then`,
          // At the block's indentation: each here-document ends at the line's start.
          ...otherServerScripts(plan, ctx, others),
          `      held="$(${hold(`held ${THIS_RUN}`)})" || held=unknown`,
          "    fi",
          // Without this run's hold, no extra server's data was changed.
          '    if [[ "$held" != none ]]; then',
          "      stuck=0",
          "      marked=()",
          "      unknown=()",
          '      kinds=""',
          `      for server in ${others.join(" ")}; do`,
          `        answer="$(server_sh "$server" marked "$IMAGE" "$RUNNING" < ${script})" || answer=""`,
          '        case "$answer" in',
          // Each one's choice, which says what its copy holds.
          '          "marked snapshot" | "marked migrations") marked+=("$server"); kinds="$kinds $server:${answer#marked }" ;;',
          "          none) ;;",
          "          *)",
          '            echo "::error::OpsCrew could not tell whether this rollback changed the data on the server $server: it did not answer."',
          '            unknown+=("$server") ;;',
          "        esac",
          "      done",
          "      failed=()",
          "      if (( ${#marked[@]} + ${#unknown[@]} > 0 )); then",
          // Without the app stopped, none of their data goes back.
          `        if ! ${hold("stop")}; then`,
          "          stuck=1",
          '          failed=("${marked[@]}")',
          "        else",
          '          for server in "${marked[@]}"; do',
          `            server_sh "$server" back "$IMAGE" "$RUNNING" < ${script} || failed+=("$server")`,
          "          done",
          "        fi",
          "      fi",
          "      if (( stuck || ${#failed[@]} + ${#unknown[@]} > 0 )); then",
          ...copyRollbackRun("        "),
          `        ${hold("requests")} || true`,
          ...stuckLines(plan, reach, others).map((line) => `        ${line}`),
          "        exit 1",
          "      fi",
          "    fi",
        ];
  const resume =
    others.length === 0
      ? []
      : [
          '    if [[ "$held" != none ]]; then',
          '      case "$outcome" in',
          `        restored | unchanged | no-previous) ${hold("resume")} || true ;;`,
          "      esac",
          `      ${hold("forget")} || true`,
          "    fi",
        ];
  // A cancel between the change on the other servers and the start step skips the start step.
  const otherOutcomes =
    others.length === 0
      ? ""
      : " || steps.others.outcome == 'failure' || steps.others.outcome == 'cancelled'";
  const copyOutcomes = copies
    .map(
      (server) =>
        ` || steps.${copyStepId(server)}.outcome == 'failure' || steps.${copyStepId(server)}.outcome == 'cancelled'`,
    )
    .join("");
  const canary = canaryOnServer(plan);
  const webCopies = copies.filter((name) => plan.app.servers?.includes(name) ?? false);
  const canaryOut = '"$RUNNER_TEMP/canary-rollback.out"';
  const canaryCleanupBlock = !canary
    ? []
    : [
        '    if [[ "$MODE" == canary ]]; then',
        "      cat > \"$RUNNER_TEMP/canary-rollback.sh\" <<'REMOTE'",
        ...remote(canaryRollbackCommands(plan)),
        "      left=0; removed=0",
        // What the cleanup said on the server $1, which ended with $2.
        "      canary_cleaned() {",
        `        local said; said="$(tail -n 1 ${canaryOut})"`,
        '        case "$2:$said" in',
        "          0:cleaned) removed=1; return 0 ;;",
        // No canary of this run: it never got there, or its start took it away.
        "          0:unchanged) return 0 ;;",
        '          0:left:*) said="It left${said#left:}." ;;',
        '          0:held*) said="Another operation holds the app there, so OpsCrew changed nothing: a canary this run started may still be there." ;;',
        '          *) said="The cleanup did not run to its end there." ;;',
        "        esac",
        "        left=1",
        '        echo "::error::OpsCrew could not finish the canary cleanup on $1. $said"',
        "      }",
        `      code=0; ${reach.sh} -s -- ${THIS_RUN} < "$RUNNER_TEMP/canary-rollback.sh" > ${canaryOut} || code=$?`,
        '      canary_cleaned "the app server" "$code"',
        ...webCopies.flatMap((server) => [
          `      if [[ "$${copyOutcomeVariable(server)}" != skipped ]]; then`,
          `        code=0; copy_server_sh ${server} ${THIS_RUN} < "$RUNNER_TEMP/canary-rollback.sh" > ${canaryOut} || code=$?`,
          `        canary_cleaned "copy server ${server}" "$code"`,
          "      fi",
        ]),
        "      if (( left )); then",
        `        echo ${shellQuote(`::error::The canary start failed or was cancelled, and part of the canary may still be on the servers named above. Run \`${opscrew(plan, "canary abort")}\` to remove it; \`${opscrew(plan, "canary status")}\` shows it.`)}`,
        "      elif (( removed )); then",
        '        echo "::error::The canary start failed or was cancelled; OpsCrew removed the canary container and rollout split on all started servers. Production traffic stays on the previous version."',
        "      else",
        '        echo "::error::The canary start failed or was cancelled; this run left no canary on the servers."',
        "      fi",
        "      exit 1",
        "    fi",
      ];
  const healthOutcome =
    webProcessOf(plan) === undefined ? "" : " || steps.health.outcome == 'failure'";
  // A cloud's own database keeps what the failed release did to it (#540).
  const databaseStays = !isManagedCloudTarget(plan.target)
    ? ""
    : plan.app.releaseCommand === undefined
      ? " If the new version changed the database, that stays."
      : " The release command already ran: what it changed in the database stays.";
  // A cancel between two servers' steps only skips the next one, so any failed or cancelled run of a
  // canary start cleans up; the script takes only this run's canary.
  const canaryRun = canary ? `inputs.${CANARY_INPUTS.mode} == 'canary' || ` : "";
  return [
    "- name: Roll back to the previous version",
    // A skipped start: a step before it failed, or a cancel came between the change on the other
    // servers and the start step.
    `  if: (failure() || cancelled()) && (${canaryRun}steps.start.outcome == 'failure' || steps.start.outcome == 'cancelled' || steps.start.outcome == 'skipped'${healthOutcome}${otherOutcomes}${copyOutcomes})`,
    "  env:",
    ...reach.env,
    ...(allExtra.length === 0 ? [] : otherServersEnv(plan, allExtra)),
    `    IMAGE: ${imageOutput(plan, "image")}`,
    modeEnv(plan),
    ...(others.length === 0 ? [] : [RUNNING_ENV]),
    "    STARTED: ${{ steps.start.outcome }}",
    ...(others.length === 0 ? [] : ["    OTHERS: ${{ steps.others.outcome }}"]),
    `    UPLOAD: \${{ steps.${UPLOAD_STEP}.outcome }}`,
    ...copies.map(
      (name) => `    ${valuesOutcomeVariable(name)}: \${{ steps.${valuesStepId(name)}.outcome }}`,
    ),
    ...(canary
      ? webCopies.map(
          (name) => `    ${copyOutcomeVariable(name)}: \${{ steps.${copyStepId(name)}.outcome }}`,
        )
      : []),
    "  run: |",
    "    set -uo pipefail",
    ...reach.prelude,
    ...copyRollbackSetup,
    ...valuesBackBeforeStart(plan, reach, copies),
    ...canaryCleanupBlock,
    ...putBack,
    "    cat > \"$RUNNER_TEMP/rollback.sh\" <<'REMOTE'",
    ...remote(rollbackCommands(plan, localhost, { serverAgent: ctx.serverAgent })),
    "    outcome=unchanged",
    `    if [[ "\${IMAGE:-}" =~ ${DIGEST_REF_PATTERN} ]]; then`,
    `      outcome="$(${scriptShell(reach, ctx)} -s -- "$IMAGE" < "$RUNNER_TEMP/rollback.sh")"`,
    "    fi",
    ...copyRollbackRun("    "),
    ...resume,
    '    case "$MODE:$outcome" in',
    // A restore or a rotation holds the app: the rollback script changed nothing, nor did the start
    // script.
    `      *:held*) ${heldSaid(plan, "outcome", HELD_ROLLBACK)} ;;`,
    "      rollback:restored)",
    '        echo "::error::The rollback failed: the earlier version did not pass its checks, so OpsCrew put back the version that ran before the rollback." ;;',
    "      rollback:unchanged)",
    '        echo "::error::The rollback failed before the earlier version took traffic; the server still runs the version it had." ;;',
    "      rollback:*)",
    `        echo "::error::The rollback failed and OpsCrew could not put back the version that ran before it. ${reach.stuck}" ;;`,
    "      *:restored)",
    `        echo "::error::The deploy failed; OpsCrew restored the previous version.${databaseStays}" ;;`,
    "      *:unchanged)",
    '        echo "::error::The deploy failed before the new version took traffic; the server still runs the version it had." ;;',
    "      *:no-previous)",
    '        echo "::error::The deploy failed and there is no earlier version to restore (first deploy, or the same image was already running). Fix the problem and push again." ;;',
    "      *)",
    `        echo "::error::The deploy failed and OpsCrew could not restore the previous version. ${reach.stuck}" ;;`,
    "    esac",
    "    exit 1",
  ];
}

/**
 * The rollback step's lines when the start step never ran (`STARTED`) and no change on the other
 * servers began (`OTHERS`): only the values go back ({@link valuesBackCommands}), on the app's
 * machine and each copy server whose step that keeps them ran (`UPLOAD`, {@link valuesStepId}),
 * where a step of this run kept them. A server without a kept copy stays as it is, and so does one
 * whose copy another run kept ({@link OTHER_RUN_VALUES}), with a warning. The job stops there,
 * failed, and says so only when it put values back or could not: after a failure that wrote nothing
 * (the SSH setup, a held or paused app), the failed step's own message is the only one.
 */
function valuesBackBeforeStart(
  plan: DeployPlan,
  reach: Reach,
  copies: readonly string[],
): string[] {
  const script = '"$RUNNER_TEMP/opscrew-values-back.sh"';
  const back = (variable: string, sh: string, where: string) => [
    `      if [[ "$${variable}" != skipped ]]; then`,
    `        ${sh} ${THIS_RUN} < ${script}; put_back $? "${where}"`,
    "      fi",
  ];
  return [
    '    if [[ "$STARTED" == skipped && "${OTHERS:-skipped}" == skipped ]]; then',
    // At the block's indentation: the here-document ends at the line's start.
    `    cat > ${script} <<'REMOTE'`,
    ...remote(valuesBackCommands(plan)),
    "      back=none",
    `      put_back() { case "$1" in 0) if [[ "$back" == none ]]; then back=ok; fi ;; ${OTHER_RUN_VALUES}) echo "::warning::The values kept on $2 (${VALUES_BEFORE}) are not this run's, so OpsCrew left app.env and mask.re there as they are." ;; ${NO_KEPT_VALUES}) ;; *) back=failed ;; esac; }`,
    ...back("UPLOAD", `${reach.sh} -s --`, reach.machine),
    ...copies.flatMap((name) =>
      back(valuesOutcomeVariable(name), `copy_server_sh ${name}`, `the copy server ${name}`),
    ),
    '      case "$back" in',
    "        ok)",
    '          echo "::error::The deploy stopped before the new version started; the servers keep the version and the values they had." ;;',
    "        failed)",
    '          echo "::error::The deploy stopped before the new version started, and OpsCrew could not put back the values the app runs with (app.env and mask.re) on every server where this run wrote them. Run the deploy again." ;;',
    "      esac",
    "      exit 1",
    "    fi",
  ];
}

/**
 * The step that writes the environment's SSH key and the server's pinned known hosts (its deploy
 * secrets) where {@link sshOptsLine} reads them ({@link sshFile}); its `run:` script ends with
 * these lines, so a caller may append more.
 */
export function sshKeySetup(plan: DeployPlan, machine: boolean): string[] {
  const file = (name: string) => sshFile(machine, name);
  return [
    "- name: Configure SSH with the pinned host key",
    "  env:",
    `    SSH_KEY: ${secret(plan, DEPLOY_SECRETS.sshKey)}`,
    `    KNOWN_HOSTS: ${secret(plan, DEPLOY_SECRETS.knownHosts)}`,
    "  run: |",
    "    set -euo pipefail",
    `    install -m 700 -d ${machine ? '"$RUNNER_TEMP/opscrew-ssh"' : "~/.ssh"}`,
    `    printf '%s\\n' "$SSH_KEY" > ${file("opscrew")}`,
    `    chmod 600 ${file("opscrew")}`,
    `    printf '%s\\n' "$KNOWN_HOSTS" > ${file("known_hosts")}`,
  ];
}

/** How the deploy reaches the app's machine: the steps that set up its access, then the upload. */
interface Deploy {
  /** The steps that let the later ones reach the machine (SSH's key and config, cloudflared). */
  connect: string[];
  /** The upload's steps. */
  setup: string[];
  reach: Reach;
}

/** What the upload brings: the env files, the runtime files and the edge's files. */
interface Upload {
  /** What gives it its values instead where they are in the server's store ({@link storeReadLines}). */
  stored: string[];
  /** The `env:` lines of the env files' and the origin certificate's secrets. */
  env: readonly string[];
  envFiles: readonly EnvFile[];
  /** The repository paths copied into the app's folder. */
  files: readonly string[];
  edgeFiles: EdgeFiles;
  /** The upload is the job's first contact with the app's server: it checks the hold first. */
  held: boolean;
  /**
   * OpsCrew's agent (`RenderContext.serverAgent`): with `on`, the upload also writes its
   * `agent.env`, the deploy user's ids and the progress ({@link agentUploadLines}).
   */
  serverAgent: RuntimeContext["serverAgent"];
}

/**
 * The deploy from GitHub's machines or a runner machine over SSH (as `deploy`, with the pinned host
 * key; in tunnel mode through Cloudflare Access to the SSH hostname, with the service token from
 * {@link TUNNEL_DEPLOY_SECRETS}): the upload (with the app's server's `snapshot.sh`, {@link
 * snapshotUpload}), then the start and rollback steps over SSH. A runner
 * machine runs the same steps with the job's own SSH files ({@link sshFile}) and cloudflared
 * ({@link cloudflaredPath}).
 */
function sshDeploy(plan: DeployPlan, ctx: RuntimeContext, upload: Upload): Deploy {
  // Tunnel mode: SSH goes through Cloudflare Access to the SSH hostname (it is in the committed
  // HCL anyway); the service token reaches cloudflared only through the environment.
  const tunnelHost = sshHostname(plan);
  const machine = onRunnerMachine(plan);
  const file = (name: string) => sshFile(machine, name);
  const sshOpts = `    ${sshOptsLine(ctx.sshPort, tunnelHost !== undefined, machine)}`;
  // On GitHub's machines the path is fixed; a runner machine's folder is expanded when written.
  const proxyCommand = `  ProxyCommand ${machine ? "$RUNNER_TEMP/opscrew-ssh" : "~/.ssh"}/${ACCESS_SSH} %h`;
  // The tunnel's SSH config; on a runner machine always the job's own (empty in public mode), so
  // that the machine user's own ssh config cannot change the deploy's connection.
  const sshConfig =
    tunnelHost !== undefined
      ? [
          "    {",
          `      echo 'Host ${tunnelHost}'`,
          `      echo ${machine ? `"${proxyCommand}"` : `'${proxyCommand}'`}`,
          `    } > ${file("config")}`,
          `    chmod 600 ${file("config")}`,
          ...accessSshScript(plan, cloudflaredPath(machine), file(ACCESS_SSH)),
        ]
      : machine
        ? [`    : > ${file("config")}`]
        : [];
  const hostEnv = [
    tunnelHost === undefined
      ? `    HOST: ${secret(plan, DEPLOY_SECRETS.host)}`
      : `    HOST: ${tunnelHost}`,
    ...(tunnelHost === undefined
      ? []
      : [
          `    TUNNEL_SERVICE_TOKEN_ID: ${secret(plan, TUNNEL_DEPLOY_SECRETS.serviceTokenId)}`,
          `    TUNNEL_SERVICE_TOKEN_SECRET: ${secret(plan, TUNNEL_DEPLOY_SECRETS.serviceTokenSecret)}`,
          `    TUNNEL_SERVICE_TOKEN_ID_NEW: ${secret(plan, TUNNEL_DEPLOY_SECRETS_NEW.serviceTokenId)}`,
          `    TUNNEL_SERVICE_TOKEN_SECRET_NEW: ${secret(plan, TUNNEL_DEPLOY_SECRETS_NEW.serviceTokenSecret)}`,
        ]),
  ];
  // The app's folder: OpsCrew's own servers (cloud-init) have only /srv/apps before the first deploy.
  const dir = appDir(plan);
  const held = OVER_SSH(heldProbe(plan, dir));
  const paused = OVER_SSH(pausedProbe(dir));
  const connect = [
    ...(tunnelHost === undefined ? [] : installCloudflaredStep(machine)),
    ...sshKeySetup(plan, machine),
    ...sshConfig,
  ];
  const setup = [
    `- id: ${UPLOAD_STEP}`,
    "  name: Upload runtime files and environment",
    "  env:",
    ...hostEnv,
    ...upload.env,
    ...(upload.held ? [modeEnv(plan), ...valuesOnlyEnv(plan)] : []),
    ...encryptedEnvStepEnv(plan, { hasMode: upload.held, modeLine: modeEnv(plan) }),
    "  run: |",
    "    set -euo pipefail",
    ...releaseDbEnvCheck(plan),
    ...decryptEncryptedEnvLines(plan, {
      baseVar: DEPLOY_SECRETS.appEnv,
      alsoJoin: createdAppEnvSecrets(plan),
      rollback: { kind: "tag" },
    }).map((line) => `    ${line}`),
    ...openFilesLines(plan),
    sshOpts,
    ...(upload.held
      ? [
          ...heldCheck(plan, held),
          ...pauseCheck(plan, paused),
          ...valuesOnlyCheck(plan, OVER_SSH(readRunning(dir))),
        ]
      : []),
    ...uploadLines(dir, OVER_SSH, APP_SERVER_WORDS, `${EDGE_DIR}/tls/${plan.app.name}`),
    ...putFilesLines(plan, dir, OVER_SSH),
    `    ${orUploadFailed(`scp -r "\${ssh_opts[@]}" ${upload.files.join(" ")} "deploy@\${HOST}:${uploadDir(dir)}/"`)}`,
    ...envFileWrites(upload.envFiles, dir, OVER_SSH, plan),
    ...(upload.serverAgent === "on"
      ? agentUploadLines(dir, OVER_SSH, plan).map(orUploadFailed)
      : []),
    ...gameAgentUploadLines(plan, dir, OVER_SSH).map(orUploadFailed),
    ...maskLines(plan, APP_SERVER, appEnvFiles(plan), dir, OVER_SSH),
    ...(upload.edgeFiles.originTls
      ? originTlsUpload(plan, `${EDGE_DIR}/tls/${plan.app.name}`, OVER_SSH)
      : []),
    ...(upload.edgeFiles.originToken === true
      ? originTokenUpload(plan, `${EDGE_DIR}/tls/${plan.app.name}`, OVER_SSH)
      : []),
    ...cloudflareDnsTokenUpload(plan, OVER_SSH),
    ...(upload.edgeFiles.basicAuth === true
      ? basicAuthUpload(plan, `${EDGE_DIR}/tls/${plan.app.name}`, OVER_SSH)
      : []),
    ...snapshotUpload(plan, APP_SERVER, dir, OVER_SSH),
    ...(linuxGsmOf(plan) === undefined ? [keepValuesLine(dir, OVER_SSH, plan)] : []),
    ...placeLines(plan, dir, OVER_SSH),
    ...encryptedEnvNamesRemoval(plan, dir).map((removal) => `    ${OVER_SSH(removal)}`),
  ];
  return {
    connect,
    setup,
    reach: {
      env: hostEnv,
      prelude: [sshOpts],
      savePrevious: OVER_SSH(`cd ${dir} && ${savePrevious(plan, upload)}`),
      saveStart: OVER_SSH(
        `umask 077 && mkdir -p ${dir}/${CONTROLLERS_DIR} && cat > ${dir}/${KEPT_START_SCRIPT}.new && chmod 700 ${dir}/${KEPT_START_SCRIPT}.new && mv -f ${dir}/${KEPT_START_SCRIPT}.new ${dir}/${KEPT_START_SCRIPT}`,
      ),
      readRunning: OVER_SSH(readRunning(dir)),
      machine: APP_SERVER_WORDS,
      held,
      paused,
      login: [
        `    printf '%s\\n' "$REGISTRY_TOKEN" | ssh "\${ssh_opts[@]}" "deploy@\${HOST}" "DOCKER_CONFIG=${dockerConfig(plan)} docker login ghcr.io -u '\${GITHUB_ACTOR}' --password-stdin"`,
      ],
      sh: 'ssh "${ssh_opts[@]}" "deploy@${HOST}" sh',
      shWithRunId: `ssh "\${ssh_opts[@]}" "deploy@\${HOST}" ${WITH_RUN_ID} sh`,
      stuck: `Connect to the server and run \\\`docker compose ps\\\` in ${dir}.`,
    },
  };
}

/** The job's SSH files for the app's extra servers, in its temp folder (the key and known hosts). */
function serversFile(name: string): string {
  return `"$RUNNER_TEMP/opscrew-servers/${name}"`;
}

/**
 * Where the deploy reaches the extra server `server`: its public address from its deploy secret
 * ({@link serverDeploySecrets}), or with public SSH closed its private address, which the job's
 * runner, inside the private network, reaches.
 */
function extraServerHost(plan: DeployPlan, server: ExtraServer): string {
  return publicSshClosed(plan)
    ? privateAddress(plan, server.name)
    : secret(plan, serverDeploySecrets(server.name).host);
}

/** The step's `$RUNNING`: the image the app's server ran when the job began ({@link outgoingStep}). */
const RUNNING_ENV = "    RUNNING: ${{ steps.outgoing.outputs.image }}";

/**
 * The step's `$RESTORED`: the extra servers whose data the rollback changed ({@link othersStep}),
 * comma-joined, since ssh joins its words with spaces and the server splits them again.
 */
const RESTORED_ENV = "    RESTORED: ${{ steps.others.outputs.restored }}";

/** The variable that holds the address of the extra server `name` in a step reaching several. */
function serverHostVariable(name: string): string {
  return `SERVER_HOST_${name.toUpperCase().replaceAll("-", "_")}`;
}

/** The `env:` lines with each of the extra servers `names`' address ({@link extraServerHost}). */
function otherServersEnv(plan: DeployPlan, names: readonly string[]): string[] {
  return (plan.servers ?? [])
    .filter((server) => names.includes(server.name))
    .map((server) => `    ${serverHostVariable(server.name)}: ${extraServerHost(plan, server)}`);
}

/**
 * The script lines that reach the extra servers `names` from a step after their own (whose files
 * in {@link serversFile} stay): `server_sh <server> <args>…` runs `sh -s` there as `deploy` with
 * the step's stdin; then the scripts it sends, in the job's temp folder: the app's hold script
 * ({@link appHoldCommands}) as `opscrew-hold.sh` and each server's rollback script
 * ({@link serverRollbackCommands}) as `opscrew-rollback-<server>.sh`.
 */
function otherServerScripts(
  plan: DeployPlan,
  ctx: RuntimeContext,
  names: readonly string[],
): string[] {
  const file = (name: string) => `"$RUNNER_TEMP/opscrew-${name}.sh"`;
  return [
    ...otherServerShell(ctx, names),
    `    cat > ${file("hold")} <<'REMOTE'`,
    ...remote(appHoldCommands(plan)),
    ...names.flatMap((name) => [
      `    cat > ${file(`rollback-${name}`)} <<'REMOTE'`,
      ...remote(serverRollbackCommands(plan, name)),
    ]),
  ];
}

/** The `server_sh <server> <args>…` function of {@link otherServerScripts}; another name fails. */
function otherServerShell(ctx: RuntimeContext, names: readonly string[]): string[] {
  return [
    "    server_sh() {",
    '      case "$1" in',
    ...names.map((name) => {
      const options = `-i ${serversFile("key")} -o UserKnownHostsFile=${serversFile("known_hosts")} -F ${serversFile("config")} ${SSH_OPTS_BASE}${portOption(ctx.serverSshPorts?.[name])}`;
      return `        ${name}) ssh ${options} "deploy@\${${serverHostVariable(name)}}" sh -s -- "\${@:2}" ;;`;
    }),
    "        *) return 1 ;;",
    "      esac",
    "    }",
  ];
}

/**
 * The rollback step's lines when the data on extra servers could not be put back (`$failed`) or
 * their state is unknown (`$unknown`): the app stays stopped, and the message says what state the
 * servers stay in and the way out, which never starts a version on data it doesn't match, by what
 * the app's server's `.env` names:
 * - the version the rollback went to (`$IMAGE`; the start step had switched): `opscrew rollback
 *   --to <the version that ran> --database snapshot` restores, on every server, the copies this
 *   run saved under `$RUNNING`;
 * - the version that ran (the change stopped before the start step switched): the app's server
 *   still runs it on its own data, and each server left over gets `opscrew restore <hex> --only
 *   <service>` for each part its copy holds (`$kinds`: the down migrations' copy holds only the
 *   databases, {@link migratedParts});
 * - nothing OpsCrew could read (the app's server didn't answer): both ways out, by what its
 *   `.env` turns out to name.
 */
function stuckLines(plan: DeployPlan, reach: Reach, others: readonly string[]): string[] {
  const start = `Start the app by hand (\\\`docker compose start\\\` in its folder; ${runbookFilePath(plan)} has the SSH command) only once the data on every server matches the version its .env names.`;
  const said =
    "::error::The rollback failed, and OpsCrew could not put the data back as it was before the rollback on the app's other servers $left (the messages above say why, and where each copy stays), so the app stays stopped and no version runs on data it doesn't match.";
  const rollback = `\\\`${opscrew(plan, "rollback")} --to sha256:$hex --database snapshot\\\``;
  const restores =
    "run$commands: each puts the copy this run saved before changing anything back on its server";
  /** One server's restore commands for the parts its copy holds after `choice`. */
  const branch = (server: string, choice: "snapshot" | "migrations") => {
    const parts = choice === "snapshot" ? snapshotParts(plan, server) : migratedParts(plan, server);
    const each = parts.map(
      (part) => ` \\\`${opscrew(plan, "restore")} $hex --only ${part.name}\\\``,
    );
    return `    ${server}:${choice}) commands="$commands${each.join("")}" ;;`;
  };
  return [
    'left="${failed[*]} ${unknown[*]}"',
    'left="${left# }"; left="${left% }"',
    `env="$(${reach.readRunning})" || env=""`,
    'hex="${RUNNING##*@sha256:}"',
    'commands=""',
    "for server in $left; do",
    // A server that didn't answer: its copy may hold every part.
    '  case " $kinds " in *" $server:migrations "*) kind=migrations ;; *) kind=snapshot ;; esac',
    '  case "$server:$kind" in',
    ...others.flatMap((server) => [
      branch(server, "snapshot"),
      ...(rollbackServers(plan, "migrations").includes(server)
        ? [branch(server, "migrations")]
        : []),
    ]),
    "  esac",
    "done",
    'if [[ "$env" == "$IMAGE" ]]; then',
    `  echo "${said} The app's server's .env names the version the rollback went to, its own data may hold that version's snapshot, and its .database.changed marker stays. Once those servers are fixed, run ${rollback}: it restores the copies this run saved before changing anything, on every server, and starts that version. ${start} ${reach.stuck}"`,
    'elif [[ "$env" == "$RUNNING" ]]; then',
    `  echo "${said} The app's server still runs the version that ran, on its own data as before. Once those servers are fixed, ${restores}. ${start} ${reach.stuck}"`,
    "else",
    `  echo "${said} OpsCrew could not reach the app's server either, to read which version its .env names. Once the servers are fixed: if it names the version the rollback went to, run ${rollback}; if it names the version that ran, ${restores}. ${start} ${reach.stuck}"`,
    "fi",
  ];
}

/**
 * The lines that stop the job on its first contact with the app's server while a restore or a
 * rotation holds the app ({@link RESTORE_HELD}), before any step changes anything there or on an
 * extra server, saying which ({@link heldSaid}); `held` is {@link Reach.held}. A failed read stops
 * the job too.
 */
function heldCheck(plan: DeployPlan, held: string): string[] {
  return [
    `    hold="$(${held})"`,
    '    if [[ "$hold" == held* ]]; then',
    `      ${heldSaid(plan, "hold", HELD_STOP)}`,
    ...(saysDeployed(plan) ? [`      ${inSummary(sayHeld(plan, "hold"))}`] : []),
    "      exit 1",
    "    fi",
  ];
}

/**
 * The lines that stop a non-rollback deploy on its first contact with the app's server while
 * `.controllers/paused` exists after an automatic crash-loop rollback (ADR 0042 D7), before any
 * file upload, credential write, `.env.previous` update, or extra-server mutation. Explicit
 * rollbacks (`MODE=rollback`) bypass this check.
 */
function pauseCheck(plan: DeployPlan, paused: string): string[] {
  return [
    '    if [[ "${MODE:-deploy}" != rollback ]]; then',
    `      _paused="$(${paused})"`,
    '      case "$_paused" in',
    "        paused*)",
    ...pausedRefusalLines(
      plan,
      { variable: "_paused" },
      {
        say: saysDeployed(plan)
          ? inSummary(sayNotDeployed(plan, NOT_DEPLOYED_REASONS.paused))
          : undefined,
      },
    ).map((line) => `          ${line}`),
    "          ;;",
    "      esac",
    "    fi",
  ];
}

/** The variables of {@link valuesOnlyCheck}; none for an app it doesn't concern. */
function valuesOnlyEnv(plan: DeployPlan): string[] {
  if (!valuesOnlyMayGoBack(plan)) return [];
  return [
    // Only such a rollout with the labelled image skips the build without naming a digest.
    `    VALUES_ONLY: \${{ inputs.${VALUES_ONLY_INPUT} && !inputs.${ROLLBACK_INPUTS.digest} && needs.build.result == 'skipped' }}`,
    `    IMAGE: ${imageOutput(plan, "image")}`,
  ];
}

/**
 * The lines that stop a values-only rollout on its first contact with the app's server when that
 * runs another image than the one `opscrew-<env>` names (#557): its crash-loop rollback goes back
 * from a release without moving the label, and new values must not put that release back. Only in
 * the workflow of an app with that rollback; `running` is {@link Reach.readRunning}.
 */
function valuesOnlyCheck(plan: DeployPlan, running: string): string[] {
  if (!valuesOnlyMayGoBack(plan)) return [];
  return [
    '    if [[ "$VALUES_ONLY" == true ]]; then',
    `      runs="$(${running})"`,
    '      if [[ -n "$runs" && "${runs##*@}" != "${IMAGE##*@}" ]]; then',
    `        echo "::error::This run would roll out the values with $IMAGE, the image of the last healthy deploy, but the server runs $runs: its crash-loop rollback may have gone back from the other one. OpsCrew changed nothing. Deploy a fixed release: it gets the new values too."`,
    "        exit 1",
    "      fi",
    "    fi",
  ];
}

/**
 * Before the extra servers' steps: the job's first step on the app's server, which stops it while
 * the app is held ({@link heldCheck}) or paused ({@link pauseCheck}), or a values-only rollout
 * would change its release ({@link valuesOnlyCheck}), then reads the image the
 * app's server runs (`.env`, through
 * `reach`), as the step's output `image`, empty when it names none by digest. When a rollback can
 * change their data (`others`), their steps snapshot their data under it, and a rollback saves
 * their data under it before changing it (plan.md D7).
 */
function outgoingStep(plan: DeployPlan, reach: Reach): string[] {
  return [
    "- id: outgoing",
    "  name: Read the version that runs on the app's server",
    "  env:",
    ...reach.env,
    modeEnv(plan),
    ...valuesOnlyEnv(plan),
    "  run: |",
    "    set -euo pipefail",
    ...reach.prelude,
    ...heldCheck(plan, reach.held),
    ...pauseCheck(plan, reach.paused),
    ...valuesOnlyCheck(plan, reach.readRunning),
    ...(canaryOnServer(plan)
      ? [
          '    if [[ "${MODE:-deploy}" = canary ]]; then',
          `      ${reach.sh} <<'REMOTE'`,
          ...remote([
            `if [ -f ${appDir(plan)}/${STOPPED_MARKER} ]; then`,
            `  echo ${shellQuote("::error::The app is stopped; run `opscrew start` before starting a canary rollout, so OpsCrew changed nothing.")}`,
            "  exit 1",
            "fi",
          ]),
          "    fi",
        ]
      : []),
    `    running="$(${reach.readRunning})"`,
    `    if [[ ! "$running" =~ ${DIGEST_REF_PATTERN} ]]; then running=; fi`,
    '    echo "image=$running" >> "$GITHUB_OUTPUT"',
  ];
}

/**
 * In a rollback dispatch, before the start step, when the rollback can change the data on extra
 * servers (`others`, plan.md D7, D13):
 * 1. each one's one-time approval is checked and removed there (`check`); without any, nothing
 *    more happens; unless every server the choice changes ({@link rollbackServers}) approved the
 *    same choice and no other did, the step stops before any change;
 * 2. the app's server holds the requests and stops the app (`hold`);
 * 3. each approved server saves its data under the running version and, for the snapshot,
 *    restores it (`change`), leaving its marker; the step's output `restored` names them,
 *    comma-joined, for the start step's database step.
 * When step 2 or 3 fails, or the run is cancelled, the step stops there: the rollback step puts
 * the data back where a marker says it may have changed, and starts the app again.
 */
function othersStep(
  plan: DeployPlan,
  ctx: RuntimeContext,
  reach: Reach,
  others: readonly string[],
): string[] {
  const script = '"$RUNNER_TEMP/opscrew-rollback-$server.sh"';
  /** `<server>:<choice>` for each server `choice` changes, as the checks' answers line up. */
  const answers = (choice: "snapshot" | "migrations") =>
    rollbackServers(plan, choice)
      .map((server) => `${server}:${choice}`)
      .join(" ");
  const expected = (["snapshot", "migrations"] as const)
    .filter((choice) => rollbackServers(plan, choice).length > 0)
    .map((choice) => `      ${shellQuote(answers(choice))}) choice=${choice} ;;`);
  return [
    "- id: others",
    "  name: Change the data on the app's other servers",
    `  if: ${ROLLING_BACK}`,
    "  env:",
    ...reach.env,
    ...otherServersEnv(plan, others),
    `    IMAGE: ${imageOutput(plan, "image")}`,
    RUNNING_ENV,
    "  run: |",
    "    set -euo pipefail",
    ...block(CHECK_IMAGE, 4),
    ...reach.prelude,
    ...otherServerScripts(plan, ctx, others),
    '    got=""',
    `    for server in ${others.join(" ")}; do`,
    `      answer="$(server_sh "$server" check "$IMAGE" < ${script})"`,
    '      case "$answer" in',
    '        snapshot | migrations) got="$got $server:$answer" ;;',
    "        keep) ;;",
    '        *) echo "::error::The server $server gave no answer OpsCrew can use about its one-time approval, so nothing was changed."; exit 1 ;;',
    "      esac",
    "    done",
    '    got="${got# }"',
    '    if [[ -z "$got" ]]; then exit 0; fi',
    '    case "$got" in',
    ...expected,
    "      *)",
    `        echo "::error::The one-time approvals on the app's other servers don't match the rollback's choice on every server it changes ($got), so nothing was changed. Run opscrew rollback again."`,
    "        exit 1 ;;",
    "    esac",
    `    if [[ ! "$RUNNING" =~ ${DIGEST_REF_PATTERN} ]]; then`,
    `      echo "::error::The app's server names no version by its image digest, so OpsCrew can't save the data on its other servers before changing it, and the rollback changed nothing. Run opscrew rollback again and keep the database as it is."`,
    "      exit 1",
    "    fi",
    ...(saysDeployed(plan)
      ? [
          `    if ! ${reach.sh} -s -- hold ${THIS_RUN} < "$RUNNER_TEMP/opscrew-hold.sh" | tee "$RUNNER_TEMP/opscrew-hold.out"; then`,
          `      ${summaryFrom(plan, '"$RUNNER_TEMP/opscrew-hold.out"')}`,
          "      exit 1",
          "    fi",
        ]
      : [`    ${reach.sh} -s -- hold ${THIS_RUN} < "$RUNNER_TEMP/opscrew-hold.sh"`]),
    '    restored=""',
    "    for entry in $got; do",
    '      server="${entry%%:*}"',
    "      code=0",
    `      server_sh "$server" change "$choice" "$IMAGE" "$RUNNING" < ${script} || code=$?`,
    "      if (( code != 0 )); then",
    // 1 and 2: the server's own message says what happened there.
    '        if (( code != 1 && code != 2 )); then echo "::error::The change on the server $server did not finish (exit code $code), so its data may be partly changed: the rollback step checks it."; fi',
    "        exit 1",
    "      fi",
    '      restored="$restored,$server"',
    "    done",
    '    echo "restored=${restored#,}" >> "$GITHUB_OUTPUT"',
  ];
}

/**
 * Once a rollback that changed the data on extra servers succeeded: the app's server forgets that
 * this run held the app ({@link OTHERS_HELD}), with the hold script {@link othersStep} left in the
 * job's temp folder. The record then stays only after a rollback that couldn't put the data back,
 * which `opscrew rollback --to` reads.
 */
function forgetHoldStep(reach: Reach): string[] {
  return [
    "- name: Forget the app's hold for its other servers",
    "  if: success() && steps.others.outputs.restored != ''",
    ...(reach.env.length === 0 ? [] : ["  env:", ...reach.env]),
    "  run: |",
    "    set -euo pipefail",
    ...reach.prelude,
    // The rollback worked: a record left behind doesn't undo it.
    `    ${reach.sh} -s -- forget < "$RUNNER_TEMP/opscrew-hold.sh" || echo "::warning::The rollback worked, but OpsCrew could not remove the app's server's record that this run held the app (${OTHERS_HELD} in its folder). It stays, and is harmless: opscrew rollback --to reads it only beside a marker of this run on another server, which the next deploy clears."`,
  ];
}

/**
 * The job's last step with a pool (feature 100): `app` brings the copies on its created servers to
 * what `app` runs now ({@link bringCreatedCommands}), after a deploy, a rollback dispatch and the
 * rollback step alike. The job never connects to a created server. The step never fails: a copy
 * that isn't on this release gets no traffic and no jobs, and the controller goes on with it.
 */
function createdStep(plan: DeployPlan, reach: Reach): string[] {
  if (createdServices(plan).length === 0) return [];
  return [
    "- name: Bring the copies on created servers to this release",
    "  if: always() && steps.start.outcome != 'skipped'",
    ...(reach.env.length === 0 ? [] : ["  env:", ...reach.env]),
    "  run: |",
    "    set -uo pipefail",
    ...reach.prelude,
    "    cat > \"$RUNNER_TEMP/opscrew-created.sh\" <<'REMOTE'",
    ...remote(bringCreatedCommands(plan)),
    `    ${reach.sh} -s < "$RUNNER_TEMP/opscrew-created.sh" || echo "::warning::OpsCrew could not finish bringing the copies on created servers to this release. The autoscaling controller on ${reach.machine} goes on with it; ${opscrew(plan, "status")} shows how far it is."`,
  ];
}

/**
 * At the end of the job, once the start step ran (`servers`, {@link runningServers}, plan.md
 * D7, D13): the image the app's server runs (`.env`, after the deploy, a rollback dispatch or the
 * rollback step) goes to {@link RUNNING_FILE} on each of those extra servers
 * ({@link runningCommands}), so its scheduled and manual snapshots record the version; the
 * storage server (076) gets its own script, which checks its volume first. A failure warns: the
 * deploy itself is done.
 */
function runningStep(
  plan: DeployPlan,
  ctx: RuntimeContext,
  reach: Reach,
  servers: readonly string[],
): string[] {
  const warn = (what: string) =>
    `echo "::warning::OpsCrew could not ${what}, so the snapshots taken there by hand or on a schedule may record another version than the one that runs, until the next deploy."`;
  // The storage server's script checks its volume first; the others share one.
  const checked = servers.filter((server) => storageVolumeCheck(plan, server).length > 0);
  const plain = servers.filter((server) => !checked.includes(server));
  return [
    "- name: Record the running version on the app's other servers",
    "  if: always() && steps.start.outcome != 'skipped'",
    "  env:",
    ...reach.env,
    ...otherServersEnv(plan, servers),
    "  run: |",
    "    set -uo pipefail",
    ...reach.prelude,
    ...otherServerShell(ctx, servers),
    ...(plain.length === 0
      ? []
      : [
          "    cat > \"$RUNNER_TEMP/opscrew-running.sh\" <<'REMOTE'",
          ...remote(runningCommands(plan)),
        ]),
    ...checked.flatMap((server) => [
      `    cat > "$RUNNER_TEMP/opscrew-running-${server}.sh" <<'REMOTE'`,
      ...remote(runningCommands(plan, server)),
    ]),
    `    if ! running="$(${reach.readRunning})"; then`,
    `      ${warn("read the version that runs on the app's server")}`,
    "      exit 0",
    "    fi",
    `    if [[ ! "$running" =~ ${DIGEST_REF_PATTERN} ]]; then running=; fi`,
    ...(plain.length === 0
      ? []
      : [
          `    for server in ${plain.join(" ")}; do`,
          `      server_sh "$server" "$running" < "$RUNNER_TEMP/opscrew-running.sh" || ${warn("record the version that runs on the server $server")}`,
          "    done",
        ]),
    ...checked.map(
      (server) =>
        `    server_sh ${server} "$running" < "$RUNNER_TEMP/opscrew-running-${server}.sh" || ${warn(`record the version that runs on the server ${server}`)}`,
    ),
  ];
}

/**
 * The deploy's steps for the app's extra servers (`plan.servers`) that have something to run (a
 * service placed there, a moving service's old copy until its switch, or a PostgreSQL standby),
 * in plan order but each standby's server first (057, plan 24.), before the app's own upload and
 * switch, so a failure ends the job before the app changes; none without them. A server left with
 * nothing to run is skipped: its stopped old copy goes with `opscrew provision --finish-move`.
 * 1. the app's deploy key and those servers' known hosts into the job's temp folder
 *    ({@link serversFile}), with an SSH config of its own, which leaves the machine user's alone;
 * 2. per server, over SSH as `deploy` ({@link extraServerHost}, on its port from
 *    `ctx.serverSshPorts`): on the storage server first the volume's check, which stops the job
 *    before any change there ({@link storageVolumeCheck}); its Compose file
 *    ({@link renderServerCompose}'s) as `compose.yaml` in the app's folder, its services' settings
 *    folders and env files, with monitoring on the masking
 *    file ({@link maskFileWrite}) from the env values of every service running there (a moving
 *    service's old copy's too, until its switch), its own `snapshot.sh` ({@link snapshotUpload}),
 *    then {@link serverCommands} (pull, the server's part of the release snapshot, start and wait,
 *    the published-port repair, the services' one-time setup, the scheduled snapshots' crontab
 *    line) and the standbys' own start rule ({@link standbyStart}); on a server that runs only
 *    standbys, that rule and the crontab line alone. Either script holds the app's lock on that
 *    server while it runs ({@link serverStartLock}), and the step's connection asks for a sign of
 *    life, so a step whose connection is lost while it waits fails instead of hanging. A server
 *    among `snapshotting`, which holds part of the release snapshot
 *    ({@link releaseSnapshotServers}), gets the new image, the mode and the one the app's server
 *    runs ({@link outgoingStep}) as its arguments, each checked first. The storage server without a
 *    Compose service (076) gets its `snapshot.sh` and {@link storageServerCommands} alone.
 */
function extraServerSteps(
  plan: DeployPlan,
  ctx: RuntimeContext,
  snapshotting: readonly string[],
): string[] {
  const copies = appCopyServers(plan);
  /** What runs on `name`: its services, a moving service's old copy, and its standbys. */
  const running = (name: string) => [...servicesRunningOn(plan, name), ...standbysOn(plan, name)];
  const active = (plan.servers ?? []).filter(
    (server) =>
      running(server.name).length > 0 ||
      copies.includes(server.name) ||
      server.storage !== undefined,
  );
  if (active.length === 0) return [];
  // A standby's server first: an image update never leaves it on an older minor than its primary.
  const hasStandby = (server: ExtraServer) => standbysOn(plan, server.name).length > 0;
  const serviceServers = active
    .filter((server) => running(server.name).length > 0)
    .sort((a, b) => Number(hasStandby(b)) - Number(hasStandby(a)));
  const storageOnlyServers = active.filter(
    (server) => server.storage !== undefined && running(server.name).length === 0,
  );
  const knownHosts = active.map((server) => serverDeploySecrets(server.name).knownHosts);
  const dir = appDir(plan);
  const rendered = renderRuntimeFiles(plan).map((file) => file.path);
  // What a step that takes the server's part of the release snapshot gets, checks and sends on.
  const releaseEnv = [`    IMAGE: ${imageOutput(plan, "image")}`, RUNNING_ENV, modeEnv(plan)];
  const modeCheck = canaryOnServer(plan)
    ? `( "$MODE" != deploy && "$MODE" != rollback && "$MODE" != canary )`
    : `( "$MODE" != deploy && "$MODE" != rollback )`;
  const releaseChecks = (name: string) =>
    block(
      [
        ...CHECK_IMAGE,
        ...refuse(
          `[[ -n "$RUNNING" && ! "$RUNNING" =~ ${DIGEST_REF_PATTERN} || ${modeCheck} ]]`,
          `The step for the server ${name} was given no running version or mode it can use, so nothing changed there; re-run the workflow.`,
        ),
      ],
      4,
    );
  // `$RUNNING` last: ssh drops it when it is empty (a first deploy).
  const withRelease = `    ssh "\${ssh_opts[@]}" "deploy@\${HOST}" sh -s -- "$IMAGE" "$MODE" "$RUNNING" <<'REMOTE'`;
  return [
    "- name: Configure SSH for the app's other servers",
    "  env:",
    `    SSH_KEY: ${secret(plan, DEPLOY_SECRETS.sshKey)}`,
    ...knownHosts.map((name) => `    ${name}: ${secret(plan, name)}`),
    "  run: |",
    "    set -euo pipefail",
    '    install -m 700 -d "$RUNNER_TEMP/opscrew-servers"',
    `    printf '%s\\n' "$SSH_KEY" > ${serversFile("key")}`,
    `    chmod 600 ${serversFile("key")}`,
    `    printf '%s\\n' ${knownHosts.map((name) => `"$${name}"`).join(" ")} > ${serversFile("known_hosts")}`,
    `    : > ${serversFile("config")}`,
    ...serviceServers.flatMap((server) => {
      const port = ctx.serverSshPorts?.[server.name];
      checkSshPort(port);
      const isCopy = copies.includes(server.name);
      const services = [...servicesOn(plan, server.name), ...standbysOn(plan, server.name)];
      const offsite = offsiteEnvFiles(plan, server.name);
      const copyEnv = isCopy ? copyServerEnvFiles(plan, server.name) : [];
      const envFiles = [...serviceEnvFiles(services), ...copyEnv, ...offsite];
      // The mask also holds a moving service's old copy's values while it still runs there.
      const maskFiles = [...serviceEnvFiles(running(server.name)), ...copyEnv];
      const mask = maskLines(plan, server.name, maskFiles, dir, OVER_SSH);
      const folders = settingsFolders(plan, services, rendered);
      const release = snapshotting.includes(server.name);
      const storage = storageVolumeCheck(plan, server.name);
      const name = `Update the services on the server ${server.name}`;
      return [
        // On a copy, this step keeps the copy's values.
        ...(isCopy
          ? [`- id: ${valuesStepId(server.name)}`, `  name: ${name}`]
          : [`- name: ${name}`]),
        "  env:",
        `    HOST: ${extraServerHost(plan, server)}`,
        ...envFileEnv(plan, mask.length > 0 ? [...maskFiles, ...offsite] : envFiles),
        ...(release ? releaseEnv : isCopy ? [`    IMAGE: ${imageOutput(plan, "image")}`] : []),
        ...(isCopy
          ? encryptedEnvStepEnv(plan, {
              hasMode: release,
              modeLine: modeEnv(plan),
              hasImage: true,
            })
          : []),
        "  run: |",
        "    set -euo pipefail",
        // The server's shell reads the arguments again: only checked words reach it.
        ...(release ? releaseChecks(server.name) : isCopy ? block(CHECK_IMAGE, 4) : []),
        ...(isCopy
          ? decryptEncryptedEnvLines(plan, {
              baseVar: copyServerEnvSecrets(server.name).appEnv,
              rollback: { kind: "tag" },
            }).map((line) => `    ${line}`)
          : []),
        ...(isCopy ? openFilesLines(plan) : []),
        `    ssh_opts=(-i ${serversFile("key")} -o UserKnownHostsFile=${serversFile("known_hosts")} -F ${serversFile("config")} ${SSH_OPTS_BASE}${portOption(port)})`,
        // The storage server's volume first: nothing changes there without it.
        ...(storage.length === 0
          ? []
          : [`    ssh "\${ssh_opts[@]}" "deploy@\${HOST}" sh -s <<'REMOTE'`, ...remote(storage)]),
        ...uploadLines(dir, OVER_SSH, `the server ${server.name}`),
        ...(isCopy ? putFilesLines(plan, dir, OVER_SSH) : []),
        `    ${orUploadFailed(`scp "\${ssh_opts[@]}" ${serverComposePath(plan, server.name)} "deploy@\${HOST}:${uploadDir(dir)}/compose.yaml"`)}`,
        ...(folders.length === 0
          ? []
          : [
              `    ${orUploadFailed(OVER_SSH(`mkdir ${uploadDir(dir)}/services`))}`,
              `    ${orUploadFailed(`scp -r "\${ssh_opts[@]}" ${folders.join(" ")} "deploy@\${HOST}:${uploadDir(dir)}/services/"`)}`,
            ]),
        ...envFileWrites(envFiles, dir, OVER_SSH, isCopy ? plan : undefined),
        ...mask,
        ...snapshotUpload(plan, server.name, dir, OVER_SSH),
        ...(isCopy ? [keepValuesLine(dir, OVER_SSH, plan)] : []),
        ...placeLines(plan, dir, OVER_SSH),
        release
          ? withRelease
          : isCopy
            ? `    ssh "\${ssh_opts[@]}" "deploy@\${HOST}" sh -s -- "$IMAGE" <<'REMOTE'`
            : `    ssh "\${ssh_opts[@]}" "deploy@\${HOST}" sh -s <<'REMOTE'`,
        ...remote(
          servicesRunningOn(plan, server.name).length === 0 && !isCopy
            ? [
                ...SCRIPT_ROOTS,
                "set -eu",
                `cd ${appFolder(plan)}`,
                ...serverStartLock(server.name),
                ...wakeStoppedLines(plan, server.name),
                ...standbyStart(plan, server.name),
                ...snapshotScheduleLines(plan, server.name),
              ]
            : [
                ...serverCommands(plan, server.name, initStepsFor(plan, server.name)),
                ...standbyStart(plan, server.name),
              ],
        ),
      ];
    }),
    // Storage servers without Compose services (e.g. sftp-links) still get snapshot.sh, off-site
    // env, their part of the release snapshot (#778) and the snapshot schedule (B7, T7617).
    ...storageOnlyServers.flatMap((server) => {
      const port = ctx.serverSshPorts?.[server.name];
      checkSshPort(port);
      const offsite = offsiteEnvFiles(plan, server.name);
      const storage = storageVolumeCheck(plan, server.name);
      const upload = snapshotUpload(plan, server.name, dir, OVER_SSH);
      const release = snapshotting.includes(server.name);
      if (upload.length === 0 && snapshotScheduleLines(plan, server.name).length === 0) return [];
      return [
        `- name: Update snapshots on the storage server ${server.name}`,
        "  env:",
        `    HOST: ${extraServerHost(plan, server)}`,
        ...envFileEnv(plan, offsite),
        ...(release ? releaseEnv : []),
        "  run: |",
        "    set -euo pipefail",
        // The server's shell reads the arguments again: only checked words reach it.
        ...(release ? releaseChecks(server.name) : []),
        `    ssh_opts=(-i ${serversFile("key")} -o UserKnownHostsFile=${serversFile("known_hosts")} -F ${serversFile("config")} ${SSH_OPTS_BASE}${portOption(port)})`,
        ...(storage.length === 0
          ? []
          : [`    ssh "\${ssh_opts[@]}" "deploy@\${HOST}" sh -s <<'REMOTE'`, ...remote(storage)]),
        ...uploadLines(dir, OVER_SSH, `the server ${server.name}`),
        ...envFileWrites(offsite, dir, OVER_SSH),
        ...upload,
        ...placeLines(plan, dir, OVER_SSH),
        release ? withRelease : `    ssh "\${ssh_opts[@]}" "deploy@\${HOST}" sh -s <<'REMOTE'`,
        ...remote(storageServerCommands(plan, server.name, release)),
      ];
    }),
  ];
}

/**
 * The repository folders of `services`' settings (`<runtimeDir>/services/<name>`) that hold a file
 * among `rendered` (the runtime files' paths), which a server's step copies there.
 */
function settingsFolders(
  plan: DeployPlan,
  services: readonly PlanService[],
  rendered: readonly string[],
): string[] {
  return services
    .map((service) => `${runtimeDir(plan)}/services/${service.name}`)
    .filter((folder) => rendered.some((path) => path.startsWith(`${folder}/`)));
}

/**
 * Prepares each copy server (`appCopyServers`) and pre-pulls the new `$IMAGE` before `APP_SERVER`
 * runs migrations or switches traffic (033): if any copy server is unreachable or cannot pull the
 * image, the deploy stops cleanly with zero changes to the database or live traffic.
 */
function copyPrepullSteps(
  plan: DeployPlan,
  ctx: RuntimeContext,
  copies: readonly string[],
): string[] {
  if (copies.length === 0) return [];
  const dir = appDir(plan);
  return copies.flatMap((name) => {
    const server = (plan.servers ?? []).find((s) => s.name === name);
    if (server === undefined) return [];
    const port = ctx.serverSshPorts?.[name];
    checkSshPort(port);
    const hasServices =
      servicesRunningOn(plan, name).length > 0 || standbysOn(plan, name).length > 0;
    const isWebCopy = plan.app.servers?.includes(name) ?? false;
    const canary = canaryOnServer(plan);
    const envFiles = hasServices ? [] : copyServerEnvFiles(plan, name);
    const mask = hasServices ? [] : maskLines(plan, name, envFiles, dir, OVER_SSH);
    const title = `Prepare and pre-pull on copy server ${name}`;
    return [
      // Without services there, this step keeps the copy's values.
      ...(hasServices ? [`- name: ${title}`] : [`- id: ${valuesStepId(name)}`, `  name: ${title}`]),
      ...(canary && !isWebCopy ? [`  if: inputs.${CANARY_INPUTS.mode} != 'canary'`] : []),
      "  env:",
      `    HOST: ${extraServerHost(plan, server)}`,
      ...envFileEnv(plan, envFiles),
      ...(hasServices
        ? []
        : encryptedEnvStepEnv(plan, {
            hasMode: false,
            modeLine: modeEnv(plan),
            hasImage: true,
          })),
      `    IMAGE: ${imageOutput(plan, "image")}`,
      "    REGISTRY_TOKEN: ${{ secrets.GITHUB_TOKEN }}",
      "  run: |",
      "    set -euo pipefail",
      ...block(CHECK_IMAGE, 4),
      ...(hasServices
        ? []
        : decryptEncryptedEnvLines(plan, {
            baseVar: copyServerEnvSecrets(name).appEnv,
            rollback: { kind: "tag" },
          }).map((line) => `    ${line}`)),
      ...(hasServices ? [] : openFilesLines(plan)),
      `    ssh_opts=(-i ${serversFile("key")} -o UserKnownHostsFile=${serversFile("known_hosts")} -F ${serversFile("config")} ${SSH_OPTS_BASE}${portOption(port)})`,
      ...(hasServices
        ? []
        : [
            ...uploadLines(dir, OVER_SSH, `the copy server ${name}`),
            ...putFilesLines(plan, dir, OVER_SSH),
            `    ${orUploadFailed(`scp "\${ssh_opts[@]}" ${serverComposePath(plan, name)} "deploy@\${HOST}:${uploadDir(dir)}/compose.yaml"`)}`,
            ...envFileWrites(envFiles, dir, OVER_SSH, plan),
            ...mask,
            keepValuesLine(dir, OVER_SSH, plan),
            ...placeLines(plan, dir, OVER_SSH),
          ]),
      `    printf '%s\\n' "$REGISTRY_TOKEN" | ssh "\${ssh_opts[@]}" "deploy@\${HOST}" "DOCKER_CONFIG=${dockerConfig(plan)} docker login ghcr.io -u '\${GITHUB_ACTOR}' --password-stdin"`,
      `    ssh "\${ssh_opts[@]}" "deploy@\${HOST}" sh -s -- "$IMAGE" <<'REMOTE'`,
      ...remote(copyServerPrepullCommands(plan, name)),
    ];
  });
}

/** True when a copy server runs a worker the controller scales (feature 100). */
function scaledCopyWorkers(plan: DeployPlan): boolean {
  return appCopyServers(plan).some((name) => scaledWorkers(plan, name).length > 0);
}

/** The temp files with what a copy's step read on the app's server: all of it, and a closed app's page. */
const CLOSED_TEMP = "opscrew-closed.out";
const CLOSED_PAGE_TEMP = "opscrew-closed.html";

/** The servers with a web copy behind a provider's load balancer, where visitors come in directly. */
function balancedCopies(plan: DeployPlan): readonly string[] {
  return usesManagedLoadBalancer(plan) ? (plan.app.servers ?? []) : [];
}

/**
 * The start of a copy's step in an app that can be closed (107): right before it changes the copy, it
 * asks the app's server whether `opscrew maintenance on` keeps the app closed, for `$COPY_MARKER`
 * (`closedLikeApp`) and the page of a web copy behind a load balancer. Not the start step's answer:
 * `opscrew maintenance off` may have opened every server since. A server that can't be asked fails the
 * step, so the deploy rolls back, and nothing is guessed. `$HOST` is the copy's from there on.
 */
function askWhetherClosed(plan: DeployPlan, name: string, reach: Reach): string[] {
  const page = balancedCopies(plan).includes(name)
    ? [
        `  cat ${closedPagePath()} 2> /dev/null || cat "$EDGE_DIR"/sites/${closedPageName(plan.app.name)} 2> /dev/null || true`,
      ]
    : [];
  const temp = (file: string) => `"$RUNNER_TEMP/${file}"`;
  return [
    ...reach.prelude,
    "    asked=0",
    `    ${reach.sh} -s > ${temp(CLOSED_TEMP)} <<'REMOTE' || asked=$?`,
    ...remote([
      ...SCRIPT_ROOTS,
      `cd ${appFolder(plan)} || exit 1`,
      `if ${closedTest()}; then`,
      `  marker="$(${closedMarkerRead()} 2> /dev/null || true)"`,
      `  echo "\${marker:-unread}"`,
      ...page,
      "else",
      "  echo open",
      "fi",
    ]),
    `    COPY_MARKER="$(head -n 1 ${temp(CLOSED_TEMP)})"`,
    '    if (( asked )) || [[ -z "$COPY_MARKER" ]]; then',
    `      echo ${shellQuote(`::error::OpsCrew could not ask the app's server whether the app is closed for maintenance, so it changed nothing on the server ${name}. Check that the app's server is on and answers over SSH, then run this deploy again.`)}`,
    "      exit 1",
    "    fi",
    '    if [[ ! "$COPY_MARKER" =~ ^[A-Za-z0-9:/-]+$ ]]; then COPY_MARKER=unread; fi',
    ...(page.length === 0
      ? []
      : [`    tail -n +2 ${temp(CLOSED_TEMP)} > ${temp(CLOSED_PAGE_TEMP)}`]),
    '    HOST="$COPY_HOST"',
  ];
}

/** Puts a closed app's page on a web copy behind a load balancer that joined the app since. */
function copyClosedPage(plan: DeployPlan): string[] {
  const page = `${appDir(plan)}/${closedPagePath()}`;
  const temp = `"$RUNNER_TEMP/${CLOSED_PAGE_TEMP}"`;
  const put = `if [ -s ${page} ]; then exit 0; fi; mkdir -p "$(dirname ${page})" && cat > ${page}.new && chmod 644 ${page}.new && mv -f ${page}.new ${page}`;
  return [
    `    if [[ "$COPY_MARKER" != open && -s ${temp} ]]; then`,
    `      ${OVER_SSH(put)} < ${temp}`,
    "    fi",
  ];
}

/**
 * Serial 1-by-1 rolling deploy steps across all copy servers (`appCopyServers`: web copies first
 * in `plan.app.servers` order, then worker-only copies), run after `APP_SERVER`'s `start` step
 * succeeds (033). Each server switches and passes its own health check before the next starts.
 */
function copySwitchSteps(
  plan: DeployPlan,
  ctx: RuntimeContext,
  reach: Reach,
  copies: readonly string[],
): string[] {
  if (copies.length === 0) return [];
  const canary = canaryOnServer(plan);
  return copies.flatMap((name) => {
    const server = (plan.servers ?? []).find((s) => s.name === name);
    if (server === undefined) return [];
    const port = ctx.serverSshPorts?.[name];
    checkSshPort(port);
    const isWebCopy = plan.app.servers?.includes(name) ?? false;
    const edgeCopy =
      isWebCopy && (!usesManagedLoadBalancer(plan) || usesProviderBalancerGate(plan));
    const canaryWeb = canary && isWebCopy;
    const scaled = scaledWorkers(plan, name).length > 0;
    const closes = canClose(plan);
    const words = [
      '"$IMAGE"',
      ...(edgeCopy ? ['"$COPY_MODE"'] : canaryWeb ? ['"$MODE"'] : []),
      // Before the percent, which is empty in a normal deploy and then no word of the remote shell.
      ...(scaled ? ['"$COPY_WORKERS"'] : []),
      ...(closes ? ['"$COPY_MARKER"'] : []),
      ...(canaryWeb ? ['"$CANARY_PERCENT"', THIS_RUN] : []),
    ].join(" ");
    return [
      `- id: ${copyStepId(name)}`,
      `  name: Deploy to copy server ${name}`,
      canary && !isWebCopy
        ? `  if: ${APP_STARTED} && inputs.${CANARY_INPUTS.mode} != 'canary'`
        : `  if: ${APP_STARTED}`,
      "  env:",
      ...(closes
        ? [...reach.env, `    COPY_HOST: ${extraServerHost(plan, server)}`]
        : [`    HOST: ${extraServerHost(plan, server)}`]),
      `    IMAGE: ${imageOutput(plan, "image")}`,
      ...(canaryWeb
        ? [modeEnv(plan), `    CANARY_PERCENT: \${{ inputs.${CANARY_INPUTS.percent} }}`]
        : []),
      ...(edgeCopy
        ? [
            "    COPY_ACTIVE_SET: ${{ steps.start.outputs.active_copies_set }}",
            "    COPY_ACTIVE_LIST: ${{ steps.start.outputs.active_copies }}",
          ]
        : []),
      ...(scaled ? ["    COPY_WORKERS: ${{ steps.start.outputs.active_workers }}"] : []),
      "  run: |",
      "    set -euo pipefail",
      ...block(CHECK_IMAGE, 4),
      ...(closes ? askWhetherClosed(plan, name, reach) : []),
      `    ssh_opts=(-i ${serversFile("key")} -o UserKnownHostsFile=${serversFile("known_hosts")} -F ${serversFile("config")} ${SSH_OPTS_BASE}${portOption(port)})`,
      ...(edgeCopy
        ? [
            `    COPY_MODE="${canaryWeb ? "$MODE" : "deploy"}"`,
            `    if [[ "$COPY_ACTIVE_SET" == "true" && ",$COPY_ACTIVE_LIST," != *",${name},"* ]]; then COPY_MODE=inactive; fi`,
          ]
        : []),
      ...(scaled
        ? ['    if [[ ! "$COPY_WORKERS" =~ ^[a-z0-9:,/-]+$ ]]; then COPY_WORKERS=none; fi']
        : []),
      ...(closes && balancedCopies(plan).includes(name) ? copyClosedPage(plan) : []),
      "    cat > \"$RUNNER_TEMP/opscrew-copy-start.sh\" <<'REMOTE'",
      ...remote(["#!/bin/sh", ...copyServerSwitchCommands(plan, name)]),
      `    ssh "\${ssh_opts[@]}" "deploy@\${HOST}" sh -s -- ${words} < "$RUNNER_TEMP/opscrew-copy-start.sh"`,
      ...(canaryWeb
        ? [
            '    if [[ "$MODE" != canary ]]; then',
            `      ssh "\${ssh_opts[@]}" "deploy@\${HOST}" ${shellQuote(`umask 077 && mkdir -p ${appDir(plan)}/${CONTROLLERS_DIR} && cat > ${appDir(plan)}/${KEPT_START_SCRIPT}.new && chmod 700 ${appDir(plan)}/${KEPT_START_SCRIPT}.new && mv -f ${appDir(plan)}/${KEPT_START_SCRIPT}.new ${appDir(plan)}/${KEPT_START_SCRIPT}`)} < "$RUNNER_TEMP/opscrew-copy-start.sh" || echo "::warning::The deploy succeeded, but OpsCrew could not save the kept start script (${KEPT_START_SCRIPT}) on server ${name}. The next deploy will try again."`,
            "    fi",
          ]
        : [
            `    ssh "\${ssh_opts[@]}" "deploy@\${HOST}" ${shellQuote(`umask 077 && mkdir -p ${appDir(plan)}/${CONTROLLERS_DIR} && cat > ${appDir(plan)}/${KEPT_START_SCRIPT}.new && chmod 700 ${appDir(plan)}/${KEPT_START_SCRIPT}.new && mv -f ${appDir(plan)}/${KEPT_START_SCRIPT}.new ${appDir(plan)}/${KEPT_START_SCRIPT}`)} < "$RUNNER_TEMP/opscrew-copy-start.sh" || echo "::warning::The deploy succeeded, but OpsCrew could not save the kept start script (${KEPT_START_SCRIPT}) on server ${name}. The next deploy will try again."`,
          ]),
    ];
  });
}

/**
 * Refuses a deploy from outside the private network once public SSH is closed
 * (`network.publicSsh: false`): only the server's runner (or the local runner) reaches the
 * servers then.
 * @throws OpsCrewError `INVALID_INPUT` for any other runner, with what to change.
 */
function checkRunnerReachesServers(plan: DeployPlan): void {
  if (!publicSshClosed(plan) || deploysInPlace(plan)) return;
  const from = onRunnerMachine(plan) ? "a runner machine" : "GitHub's machines";
  throw new OpsCrewError(
    "INVALID_INPUT",
    `Public SSH is closed on the app's servers (network.publicSsh: false in ${planFilePath(plan)}), so only a runner inside the private network reaches them, but this environment deploys from ${from}.`,
    {
      hint: `Deploy with the server's own runner (environment.runner: server in ${planFilePath(plan)}), or open public SSH again with \`opscrew secure --open-public-ssh\`, then run \`${provisionCommand(plan)}\` again.`,
    },
  );
}

/** The tries, 2 seconds apart, the local runner's deploy waits for the local deploy lock. */
const LOCAL_LOCK_TRIES = 300;

/**
 * The local runner's start and rollback steps take OpsCrew's local deploy lock, the file
 * `OPSCREW_LOCAL_LOCK` that `opscrew runner start` sets and `opscrew provision` on this computer
 * takes too, so the two never change the shared edge at once (`flock` is missing on Git for
 * Windows and macOS). The file is created only when absent (`noclobber`) and holds the step
 * shell's process id as Windows knows it under Git for Windows, so OpsCrew can tell a lock left by
 * a killed job; the step removes it when it ends. It waits up to 10 minutes.
 */
function localDeployLock(plan: DeployPlan): string[] {
  return [
    '    if [[ -z "${OPSCREW_LOCAL_LOCK:-}" ]]; then',
    `      echo "::error::This runner does not set OPSCREW_LOCAL_LOCK, OpsCrew's deploy lock on this computer. Start it with \\\`${runnerStartCommand(plan)}\\\`, which sets it."`,
    "      exit 1",
    "    fi",
    '    mkdir -p "$(dirname "$OPSCREW_LOCAL_LOCK")"',
    "    holder=$$",
    '    if [[ -r /proc/$$/winpid ]]; then holder="$(cat /proc/$$/winpid)"; fi',
    `    for attempt in $(seq 1 ${LOCAL_LOCK_TRIES}); do`,
    '      if (set -o noclobber; echo "$holder" > "$OPSCREW_LOCAL_LOCK") 2> /dev/null; then break; fi',
    `      if [[ "$attempt" -eq ${LOCAL_LOCK_TRIES} ]]; then`,
    '        echo "::error::Another OpsCrew deploy on this computer has held the local stack for over 10 minutes, so this one did not start. If no other OpsCrew command runs, delete $OPSCREW_LOCAL_LOCK, then run the deploy again."',
    "        exit 1",
    "      fi",
    "      sleep 2",
    "    done",
    "    trap 'rm -f \"$OPSCREW_LOCAL_LOCK\"' EXIT",
  ];
}

/**
 * The deploy on the server's or the local runner's own machine, with no SSH and no host, key or
 * known-hosts secret: the runtime files, env files and `snapshot.sh` are copied into the app's
 * folder, and the
 * same switch and rollback scripts run with the local `sh`, with the same arguments and stdin. The
 * server's runner runs as `deploy`, with the server's folders; the local runner takes this
 * computer's folders from its environment (`OPSCREW_APPS_DIR`, `OPSCREW_EDGE_DIR`, set by
 * `opscrew runner start`), which the scripts read too.
 */
function localDeploy(plan: DeployPlan, upload: Upload): Deploy {
  const app = plan.app.name;
  const local = plan.environment?.runner === "local";
  const machine = local ? "this computer" : APP_SERVER_WORDS;
  const dir = local ? `    dir="$OPSCREW_APPS_DIR/${app}"` : `    dir=${appDir(plan)}`;
  const tls = local ? `    tls="$OPSCREW_EDGE_DIR/tls/${app}"` : `    tls=${EDGE_DIR}/tls/${app}`;
  const held = heldProbe(plan, '"$dir"');
  const paused = pausedProbe('"$dir"');
  const setup = [
    `- id: ${UPLOAD_STEP}`,
    "  name: Copy the runtime files and environment into the app's folder",
    "  env:",
    ...upload.env,
    ...(upload.held ? [modeEnv(plan), ...valuesOnlyEnv(plan)] : []),
    ...encryptedEnvStepEnv(plan, { hasMode: upload.held, modeLine: modeEnv(plan) }),
    "  run: |",
    "    set -euo pipefail",
    ...(local
      ? [
          '    if [[ -z "${OPSCREW_APPS_DIR:-}" || -z "${OPSCREW_EDGE_DIR:-}" ]]; then',
          `      echo "::error::This runner does not set OPSCREW_APPS_DIR and OPSCREW_EDGE_DIR, the folders of this computer's stack. Start it with \\\`${runnerStartCommand(plan)}\\\`, which sets them."`,
          "      exit 1",
          "    fi",
        ]
      : []),
    ...upload.stored,
    ...releaseDbEnvCheck(plan),
    ...decryptEncryptedEnvLines(plan, {
      baseVar: DEPLOY_SECRETS.appEnv,
      alsoJoin: createdAppEnvSecrets(plan),
      rollback: { kind: "tag" },
    }).map((line) => `    ${line}`),
    ...openFilesLines(plan),
    dir,
    tls,
    ...(upload.held
      ? [
          ...heldCheck(plan, held),
          ...pauseCheck(plan, paused),
          ...valuesOnlyCheck(plan, `(${readRunning('"$dir"')})`),
        ]
      : []),
    ...uploadLines('"$dir"', HERE, machine, '"$tls"'),
    ...putFilesLines(plan, '"$dir"', HERE),
    `    ${orUploadFailed(`cp -r ${upload.files.join(" ")} ${uploadDir('"$dir"')}/`)}`,
    ...envFileWrites(upload.envFiles, '"$dir"', HERE, plan),
    ...(upload.serverAgent === "on"
      ? agentUploadLines('"$dir"', HERE, plan).map(orUploadFailed)
      : []),
    ...gameAgentUploadLines(plan, '"$dir"', HERE).map(orUploadFailed),
    ...maskLines(plan, APP_SERVER, appEnvFiles(plan), '"$dir"', HERE),
    ...(upload.edgeFiles.originTls ? originTlsUpload(plan, '"$tls"', HERE) : []),
    ...(upload.edgeFiles.originToken === true ? originTokenUpload(plan, '"$tls"', HERE) : []),
    ...(upload.edgeFiles.basicAuth === true ? basicAuthUpload(plan, '"$tls"', HERE) : []),
    ...snapshotUpload(plan, APP_SERVER, '"$dir"', HERE),
    ...(linuxGsmOf(plan) === undefined ? [keepValuesLine('"$dir"', HERE, plan)] : []),
    ...placeLines(plan, '"$dir"', HERE),
    ...encryptedEnvNamesRemoval(plan, '"$dir"').map((removal) => `    ${HERE(removal)}`),
  ];
  return {
    connect: [],
    setup,
    reach: {
      env: [],
      prelude: local ? [...localDeployLock(plan), dir] : [dir],
      savePrevious: `cd "$dir" && ${savePrevious(plan, upload)}`,
      saveStart: HERE(
        `umask 077 && mkdir -p "$dir"/${CONTROLLERS_DIR} && cat > "$dir"/${KEPT_START_SCRIPT}.new && chmod 700 "$dir"/${KEPT_START_SCRIPT}.new && mv -f "$dir"/${KEPT_START_SCRIPT}.new "$dir"/${KEPT_START_SCRIPT}`,
      ),
      readRunning: `(${readRunning('"$dir"')})`,
      machine,
      held,
      paused,
      // The scripts run here, so they must not inherit the job's token. On this computer the app's
      // Docker settings start with a ghcr.io entry: settings without any make docker log in to the
      // computer's credential store, where the user's own login lives.
      login: [
        ...(local
          ? [
              '    if [[ ! -f "$dir"/.docker/config.json ]]; then',
              '      mkdir -p "$dir"/.docker',
              '      printf \'{"auths":{"ghcr.io":{}}}\\n\' > "$dir"/.docker/config.json',
              "    fi",
            ]
          : []),
        '    printf \'%s\\n\' "$REGISTRY_TOKEN" | DOCKER_CONFIG="$dir"/.docker docker login ghcr.io -u "$GITHUB_ACTOR" --password-stdin',
        "    unset REGISTRY_TOKEN",
      ],
      sh: "sh",
      shWithRunId: `${WITH_RUN_ID} sh`,
      stuck: "Run \\`docker compose ps\\` in $dir, on the machine this runner runs on.",
    },
  };
}

/**
 * Today's names (before {@link deploySecretName}) of every GitHub Actions secret the plan's deploy
 * workflow can read, which `opscrew provision` sets: the build values (none for a promoted
 * environment, which builds nothing); for a Portainer target, in redeploy mode `cloudflare`, the
 * webhook's; for a server, the app's env file (and with a PostgreSQL's own logins the release's,
 * {@link RELEASE_DB_ENV}, and beside its pooler the workers', {@link WORKER_DB_ENV}), one per service with secrets and the origin certificate (not behind a
 * tunnel), plus, when the deploy runs over SSH (on GitHub's machines or
 * a runner machine), the connection: the host, the SSH key, the known hosts and in tunnel mode the
 * Access service token. The server's and the local runner deploy on their own machine, so they
 * need no connection secret. A preview environment on a Docker Swarm: the preview key and its
 * server's reach on the user's own, the preview gate's token ({@link PREVIEW_GATE_SECRET}) in
 * their Portainer. With extra servers, each one's {@link serverDeploySecrets} (only its
 * known hosts once public SSH is closed), and the SSH key also for a deploy in place. With copies on
 * servers created on demand, their env files ({@link createdEnvFiles}).
 *
 * For a server-less target, the app's variables one by one ({@link siteEnvSecret}) and the
 * previous values a rotation keeps beside its generated secrets (`previousValueVariables`), which the
 * build reads (also for GitHub Pages) and, with `render: ssr` on Cloudflare, the deploy job gives
 * to the new version (also in a promoted environment, which builds nothing); on Cloudflare also
 * the deploy token and the account id ({@link CLOUDFLARE_DEPLOY_SECRETS}).
 *
 * On a hosting account with a panel, only the key that signs the releases
 * ({@link RELEASE_SIGNING_KEY_SECRET}): no credential of the account is in GitHub (ADR 0030). On an
 * SFTP-only host, its reach and the key that logs in there ({@link SFTP_DEPLOY_SECRETS}).
 *
 * Forgejo and Gitea Actions also read the registry's token ({@link FORGE_REGISTRY_TOKEN_SECRET});
 * Azure Pipelines its user ({@link REGISTRY_USER_SECRET}) and token, since Azure DevOps has no
 * registry of its own.
 *
 * Never the `_NEW` names a move to another Cloudflare account sets beside them for its duration,
 * which the workflows read only while they are set. Nor those on the app's own server
 * (`environment.secrets: server`): {@link storedDeployValues} has them.
 */
export function deploySecretNamesFor(plan: DeployPlan): string[] {
  return secretNamesFor(plan).filter((name) => deploySecretSource(plan, name) === "git-host");
}

/** {@link deploySecretNamesFor}, with those the plan keeps on the app's server too. */
function secretNamesFor(plan: DeployPlan): string[] {
  if (isHostingTarget(plan.target)) {
    return plan.target.panel === "sftp"
      ? Object.values(SFTP_DEPLOY_SECRETS)
      : [RELEASE_SIGNING_KEY_SECRET];
  }
  if (isServerlessTarget(plan.target)) {
    const values = [
      ...plan.app.env.map((variable) => variable.name),
      ...previousValueVariables(plan),
    ].map(siteEnvSecret);
    if (plan.target.provider === "github-pages") return values;
    const read = !promoted(plan) || plan.target.render === "ssr";
    return [...Object.values(CLOUDFLARE_DEPLOY_SECRETS), ...(read ? values : [])];
  }
  const build: string[] = promoted(plan)
    ? []
    : [DEPLOY_SECRETS.buildEnv, DEPLOY_SECRETS.buildSecrets];
  const previews = plan.environment?.previews !== undefined;
  if (plan.target.provider === "portainer") {
    const cloudflare = plan.target.redeploy === "cloudflare";
    return [
      ...build,
      ...(cloudflare ? Object.values(PORTAINER_DEPLOY_SECRETS) : []),
      ...(previews ? [PREVIEW_GATE_SECRET] : []),
    ];
  }
  if (plan.target.provider === "kubernetes") {
    return [...build, ...kubernetesDeploySecretsFor(plan)];
  }
  if (isOwnSwarmPlan(plan)) {
    // The computer deploys the app itself; a preview is GitHub's, with a key that runs only the
    // preview helper.
    return previews
      ? [...build, DEPLOY_SECRETS.host, DEPLOY_SECRETS.sshKey, DEPLOY_SECRETS.knownHosts]
      : build;
  }
  const tunnel = tunnelMode(plan);
  const connection = deploysInPlace(plan)
    ? []
    : [
        DEPLOY_SECRETS.host,
        DEPLOY_SECRETS.sshKey,
        DEPLOY_SECRETS.knownHosts,
        ...(tunnel ? Object.values(TUNNEL_DEPLOY_SECRETS) : []),
      ];
  const servers = plan.servers ?? [];
  // The extra servers' known hosts, and their addresses unless public SSH is closed (then the
  // deploy reaches their private addresses); the deploy key, which a deploy in place has no other
  // use for.
  const extra = servers.flatMap((server) => {
    const names = serverDeploySecrets(server.name);
    return publicSshClosed(plan) ? [names.knownHosts] : [names.host, names.knownHosts];
  });
  if (extra.length > 0 && deploysInPlace(plan)) extra.unshift(DEPLOY_SECRETS.sshKey);
  if (linuxGsmOf(plan) !== undefined) {
    // The game's login (app.env) whenever it has a service, with a PostgreSQL's own logins the
    // release's and beside its pooler the workers' (the upload reads both), each service's env file
    // for its own server's step, and the off-server copy's key for any server that holds data (093).
    const offsite = [APP_SERVER, ...servers.map((server) => server.name)].flatMap((server) =>
      offsiteEnvFiles(plan, server).map((env) => env.secret),
    );
    return [
      ...connection,
      ...extra,
      ...(hasSupportingServices(plan) || hasRemoteServices(plan) ? [DEPLOY_SECRETS.appEnv] : []),
      ...(hasReleaseDbEnv(plan) ? [RELEASE_DB_ENV.secret] : []),
      ...(hasWorkerDbEnv(plan) ? [WORKER_DB_ENV.secret] : []),
      ...(nativeRconVariable(plan) === undefined ? [] : [GAME_RCON_PASSWORD_SECRET]),
      ...enabledServices(plan).map(({ name }) => serviceEnvSecret(name)),
      ...new Set(offsite),
      ...(hasPublicAdminPorts(plan) && !tunnel ? [DEPLOY_SECRETS.originTls] : []),
      ...(plan.dataEncryption !== undefined ? [DATA_KEY_ENV_VAR] : []),
    ];
  }
  const copyEnvSecrets = appCopyServers(plan).flatMap((server) =>
    copyServerEnvFiles(plan, server).map((env) => env.secret),
  );
  const login = CICD_HOSTS[plan.cicd.provider].registryLogin(plan.cicd.registry);
  const forgeRegistry =
    login === "optional-token"
      ? [FORGE_REGISTRY_TOKEN_SECRET]
      : login === "user-and-token"
        ? [REGISTRY_USER_SECRET, FORGE_REGISTRY_TOKEN_SECRET]
        : [];
  return [
    ...connection,
    ...extra,
    ...forgeRegistry,
    DEPLOY_SECRETS.appEnv,
    ...(hasReleaseDbEnv(plan) ? [RELEASE_DB_ENV.secret] : []),
    ...(hasWorkerDbEnv(plan) ? [WORKER_DB_ENV.secret] : []),
    ...copyEnvSecrets,
    ...createdEnvFiles(plan).map(({ secret }) => secret),
    ...enabledServices(plan).map(({ name }) => serviceEnvSecret(name)),
    ...(snapshotOffsiteOf(plan) !== undefined ? [OFFSITE_ENV_SECRET] : []),
    ...(tunnel ? [] : [DEPLOY_SECRETS.originTls]),
    ...(usesSharedOriginHeader(plan) && !tunnel ? [DEPLOY_SECRETS.edgeOriginToken] : []),
    ...(caddyDnsModule(plan) === "github.com/caddy-dns/cloudflare" && !tunnel
      ? [DEPLOY_SECRETS.cloudflareDnsToken]
      : []),
    ...(plan.security.basicAuth !== undefined ? [DEPLOY_SECRETS.basicAuth] : []),
    ...(plan.dataEncryption !== undefined ? [DATA_KEY_ENV_VAR] : []),
    ...build,
  ];
}

/**
 * True when the committed files of the plan's environment, read with `read` (by their repository
 * paths; `undefined` for a missing file), let it move to another Cloudflare account: a Workers
 * site's deploy workflow has the step that deploys there too and its root the `custom_domains`
 * variable; a deploy through Cloudflare Access (SSH through the tunnel from GitHub's machines or a
 * runner machine, Portainer's webhook in redeploy mode `cloudflare`) tries the `_NEW` service
 * token. Any other environment is ready as it is.
 */
export async function isMoveReady(
  plan: DeployPlan,
  read: (path: string) => Promise<string | undefined>,
): Promise<boolean> {
  const reads = async (name: string) =>
    ((await read(plan.cicd.workflowPath)) ?? "").includes(secret(plan, name));
  if (plan.target.provider === "cloudflare-workers") {
    const dir = plan.infra.dir.replace(/\\/g, "/").replace(/\/+$/, "");
    const main = (await read(`${dir}/main.tf`)) ?? "";
    return main.includes("var.custom_domains") && reads(CLOUDFLARE_DEPLOY_SECRETS_NEW.apiToken);
  }
  if (plan.target.provider === "portainer" && plan.target.redeploy === "cloudflare") {
    return reads(PORTAINER_DEPLOY_SECRETS_NEW.accessClientId);
  }
  if (tunnelMode(plan) && !deploysInPlace(plan)) {
    return reads(TUNNEL_DEPLOY_SECRETS_NEW.serviceTokenId);
  }
  return true;
}

/**
 * `cicd.workflowPath` (prod's `.github/workflows/opscrew-deploy.yml`, any other environment's
 * `opscrew-deploy-<env>.yml`): build → push to GHCR → deploy over SSH with rollback,
 * then the optional signing, deploy tag and image retention jobs, and the environment's image
 * labels. A promoted environment instead starts from the digest `opscrew promote` gives it, which
 * its verify job checks, and builds nothing. `opscrew rollback` dispatches either with an earlier
 * image's digest and `rollback` set: the verify job checks it, nothing is built, and the start
 * step runs no release command; `opscrew retarget` dispatches it with a digest alone in a move's
 * maintenance window, which builds nothing either and runs the release command. While the
 * environment's deploys are paused, only such dispatches deploy ({@link jobsBeforeDeploy},
 * {@link deployJob}). The deploy job's secrets, GitHub
 * environment, runner and concurrency group are the environment's own; on the server's or the
 * local runner it deploys
 * on the runner's own machine, with no SSH ({@link localDeploy}), and on a runner machine over SSH
 * as from GitHub's machines. The image is built on an arm64 runner for arm64 servers, or with
 * `environment.build` `runner` on the environment's own runner; in tunnel mode SSH goes through
 * Cloudflare Access to the SSH hostname
 * with the service token from {@link TUNNEL_DEPLOY_SECRETS}. The deploy job first checks the edge
 * with the proxy's own checker ({@link edgeCheckStep}). With `ctx.originTls` (not behind a tunnel)
 * the upload writes the origin certificate and its key from {@link DEPLOY_SECRETS}' `originTls`,
 * and with `ctx.additions` it brings the user's additions for the plan's proxy; the start step puts
 * both in place with the app's site, and on nginx gets certbot's certificate.
 *
 * For a Portainer target the deploy job instead writes the stack file with the new image to the
 * environment's deploy branch (`portainerDeployBranch`, its only `contents: write`), lets
 * Portainer redeploy (the updater stack, or a webhook call through Cloudflare Access with
 * {@link PORTAINER_DEPLOY_SECRETS}), waits for the new version on the site and, when it does not
 * come up, writes the previous version back.
 *
 * The server-less targets have workflows of their own: {@link renderCloudflareWorkersWorkflow}
 * and {@link renderGithubPagesWorkflow}; so has a hosting account ({@link renderHostingWorkflow}),
 * and an SFTP-only host ({@link renderSftpWorkflow}).
 *
 * Every target's push trigger has the path filter {@link pushPaths} makes from what the run reads
 * (here the build's Dockerfile and the uploaded runtime files), with `ctx.otherAppDirs` for an app
 * at the repository root.
 */
export function renderWorkflow(plan: DeployPlan, ctx: RuntimeContext): RenderedFile {
  return renderWorkflowFiles(plan, ctx)[0];
}

/** The deploy workflow and repository scripts for a repository on GitHub. */
function renderGitHubWorkflowFiles(
  plan: DeployPlan,
  ctx: RuntimeContext,
): [RenderedFile, ...RenderedFile[]] {
  if (plan.target.provider === "cloudflare-workers")
    return [renderCloudflareWorkersWorkflow(plan, ctx)];
  if (plan.target.provider === "github-pages") return [renderGithubPagesWorkflow(plan, ctx)];
  if (isHostingTarget(plan.target))
    return [
      plan.target.panel === "sftp"
        ? renderSftpWorkflow(plan, ctx)
        : renderHostingWorkflow(plan, ctx),
    ];
  if (plan.target.provider === "portainer") return [renderPortainerWorkflow(plan, ctx)];
  if (plan.target.provider === "kubernetes") return [renderKubernetesWorkflow(plan, ctx)];
  if (isOwnSwarmPlan(plan)) return [renderOwnSwarmWorkflow(plan, ctx)];
  return renderVpsFiles(plan, ctx, true);
}

/**
 * The deploy workflow and every repository script it runs; with `environment.runner: none` no
 * pipeline deploys, and the release script is in its place ({@link renderReleaseScript}), with the one
 * the server runs for a signed release when the plan has any ({@link renderSignedRunScript}).
 */
export function renderWorkflowFiles(
  plan: DeployPlan,
  ctx: RuntimeContext,
): [RenderedFile, ...RenderedFile[]] {
  if (releasedByUser(plan)) {
    const signed = plan.environment?.signedReleases !== undefined;
    return [renderReleaseScript(plan, ctx), ...(signed ? [renderSignedRunScript(plan)] : [])];
  }
  if (linuxGsmOf(plan) !== undefined) checkGameServerAgent(plan);
  const files = PIPELINES[plan.cicd.provider].render(plan, ctx, {
    deploy: renderGitHubWorkflowFiles,
    inline: (input, context) => renderVpsFiles(input, context, false)[0],
  });
  return [...files, ...encryptedReaderFiles(plan, files)];
}

/**
 * What stays of the repository's one pipeline file where the user releases the environment whose
 * deploy was in it (`rootFile` of `PIPELINES`): nothing for every other plan, and where no such file is.
 */
export function renderRootPipeline(plan: DeployPlan): RenderedFile[] {
  const root = releasedByUser(plan) ? PIPELINES[plan.cicd.provider].rootFile?.() : undefined;
  return root?.path === plan.cicd.workflowPath ? [root] : [];
}

/**
 * The server deploy's workflow and, when `split` (GitHub Actions), the files of its deploy steps'
 * long scripts ({@link moveLongRuns}), under `<artefactsFolder>/deploy-steps`: per app and
 * environment. Their folder joins the push trigger's paths.
 */
function renderVpsFiles(
  plan: DeployPlan,
  ctx: RuntimeContext,
  split: boolean,
): [RenderedFile, ...RenderedFile[]] {
  checkSshPort(ctx.sshPort);
  // Behind a tunnel the server has no public origin, so no origin certificate (FR-1409).
  const hosts = certbotHosts(plan, ctx);
  const edgeFiles: EdgeFiles = {
    originTls: ctx.originTls !== undefined && !tunnelMode(plan),
    ...(usesSharedOriginHeader(plan) && !tunnelMode(plan) ? { originToken: true } : {}),
    additions: ctx.additions === true,
    ...(plan.security.basicAuth !== undefined ? { basicAuth: true } : {}),
    certbot: hosts.length > 0 ? { hosts, email: ctx.acmeEmail } : undefined,
    localhost: ctx.localhost,
  };

  checkRunnerReachesServers(plan);

  // A restore or a rotation can hold the app. The job's first contact with the app's server stops
  // it then: before the extra servers' steps when it has any (a standby's included, 093), else
  // the upload.
  const early = (plan.servers ?? []).length > 0;
  const values = uploadValues(plan, ctx);
  const upload: Upload = {
    env: deployValueEnv(plan, values),
    stored: storeReadLines(plan, values),
    envFiles: uploadEnvFiles(plan),
    files: [
      `${runtimeDir(plan)}/compose.yaml`,
      ...runtimeUploads(plan, ctx.serverAgent),
      ...(edgeFiles.additions ? [additionsPath(plan)] : []),
    ],
    edgeFiles,
    held: !early,
    serverAgent: ctx.serverAgent,
  };
  const own = deploysInPlace(plan);
  const { connect, setup, reach } = own ? localDeploy(plan, upload) : sshDeploy(plan, ctx, upload);
  if (linuxGsmOf(plan) !== undefined) {
    return linuxGsmWorkflow(plan, ctx, { connect, setup, reach }, upload, split);
  }
  // The extra servers whose data a rollback changes need the app's server's version first.
  const others = rollbackServers(plan);
  const running = runningServers(plan);
  const copies = appCopyServers(plan);
  const local: LocalEdge | undefined =
    plan.target.provider === "localhost"
      ? { hostname: localhostSite(ctx.localhost).hostname, port: plan.target.ports.https }
      : undefined;

  const allDeploySteps = [
    // The app's own Docker settings (its login) hold no context: keep Docker Desktop's daemon.
    ...(plan.environment?.runner === "local"
      ? [
          "- name: Use this computer's Docker daemon",
          ...run(["set -euo pipefail", ...DOCKER_CONTEXT_HOST]),
        ]
      : []),
    `- uses: ${ACTIONS.checkout}`,
    // A self-hosted runner keeps its workspace: the job's token stays out of its git settings.
    ...(selfHosted(plan)
      ? ["  with:", "    persist-credentials: false", ...encryptedEnvCheckoutWith(plan)]
      : []),
    ...storeCheckStep(plan, storedDeployValues(plan, ctx)),
    ...edgeCheckStep(plan, edgeFiles),
    ...(early
      ? [...releaseDbEnvPreflightStep(plan), ...connect, ...outgoingStep(plan, reach)]
      : []),
    ...extraServerSteps(plan, ctx, releaseSnapshotServers(plan)),
    ...copyPrepullSteps(plan, ctx, copies),
    ...(early ? [] : connect),
    ...cryptUnlockStep(plan, { inPlace: own, env: reach.env, prelude: reach.prelude }),
    ...cryptDataMovedStep(plan, reach),
    ...setup,
    ...(others.length > 0 ? othersStep(plan, ctx, reach, others) : []),
    ...startStep(plan, ctx, edgeFiles, reach, others),
    ...copySwitchSteps(plan, ctx, reach, copies),
    ...(webProcessOf(plan) === undefined
      ? dockerGameHealthStep(plan)
      : [
          "- id: health",
          "  name: Check that the app is healthy",
          // A move to the server started only the app's services: the app starts after the copy.
          `  if: ${APP_STARTED}${canClose(plan) ? NOT_CLOSED : ""}`,
          "  env:",
          `    URL: ${healthUrl(plan, local)}`,
          ...(homeDnsOnly(plan) && onRunnerMachine(plan)
            ? [`    HOST: ${secret(plan, DEPLOY_SECRETS.host)}`]
            : []),
          "  run: |",
          // With the origin certificate a failed handshake has nothing to do with Let's Encrypt.
          ...healthScript(
            plan,
            edgeServesTls(plan, sshHostname(plan)) &&
              !edgeFiles.originTls &&
              originCertificateFolder(plan) === undefined,
            local,
          ),
        ]),
    ...deployedStep(plan, APP_STARTED),
    ...storeUsedStep(
      plan,
      `${APP_STARTED}${canaryOnServer(plan) ? ` && inputs.${CANARY_INPUTS.mode} != 'canary'` : ""}`,
    ),
    ...rolledBackStep(plan),
    ...rollbackStep(plan, ctx, reach, edgeFiles.localhost, others, copies),
    ...(others.length > 0 ? forgetHoldStep(reach) : []),
    ...(running.length > 0 ? runningStep(plan, ctx, reach, running) : []),
    ...createdStep(plan, reach),
  ];
  const stepsFolder = `${artefactsFolder(plan)}/${STEP_SCRIPTS_FOLDER}`;
  const moved = split
    ? moveLongRuns(allDeploySteps, {
        folder: stepsFolder,
        job: "deploy",
        // deployJob's defaults.run.shell.
        shell: selfHosted(plan) ? "bash" : undefined,
      })
    : { steps: allDeploySteps, files: [] };
  const deploySteps = moved.steps;
  // What the run reads besides the app's folder: the push filter's and the changes job's.
  const reads = [
    ...buildReads(plan, ctx),
    ...uploadReads(plan, upload.files, ctx.serverAgent),
    ...(plan.target.provider === "localhost" ? [] : [planFilePath(plan)]),
    ...encryptedEnvReads(plan),
    ...(plan.servers ?? []).map((server) => serverComposePath(plan, server.name)),
    ...(moved.files.length > 0 ? [inFolder(stepsFolder)] : []),
  ];

  const lines = [
    ...workflowStart(
      plan,
      promoted(plan)
        ? [
            ...promotedAbout(plan, ctx),
            own
              ? "# deploys it with this environment's runner, on its own machine, without building. Secrets"
              : "# deploys it to your server over SSH, without building. Secrets are set by `opscrew provision`;",
            own
              ? "# are set by `opscrew provision`; their values never appear in this file."
              : "# their values never appear in this file.",
          ]
        : own
          ? [
              "# Builds the app image, pushes it to GitHub Container Registry and deploys it with this",
              "# environment's runner, on its own machine. Secrets are set by `opscrew provision`; their",
              "# values never appear in this file.",
            ]
          : [
              "# Builds the app image, pushes it to GitHub Container Registry and deploys it to your server",
              "# over SSH. Secrets are set by `opscrew provision`; their values never appear in this file.",
            ],
      pushPaths(plan, reads, ctx),
    ),
    ...jobsBeforeDeploy(plan, ctx, reads),
    "",
    ...deployJob(
      plan,
      deployJobName(plan),
      ["contents: read", "packages: read"],
      "${{ steps.start.outputs.previous }}",
      deploySteps,
    ),
    ...afterDeployJobs(plan),
    "",
  ];
  return [
    {
      path: plan.cicd.workflowPath,
      content: lines.join("\n"),
      kind: "workflow",
      template: templateOf("gha-deploy"),
    },
    ...moved.files,
  ];
}

/**
 * The host plan owns the game. CI only reads its state, with the same environment,
 * branch, pause, runner and pinned SSH connection as an image deploy. Independent
 * services still use their own images when the plan actually calls for them.
 *
 * With services on extra servers (093), the game host's hold and pause check comes first
 * ({@link gameHoldStep}), then their servers' steps ({@link extraServerSteps}, with no release
 * snapshot: a native game has no release), then the game host's: the upload
 * when something runs in Compose there, else only the game's login ({@link gameLoginStep}), the
 * native agent's step and the check, which first checks that the game host reaches each of them.
 */
function linuxGsmWorkflow(
  plan: DeployPlan,
  ctx: RuntimeContext,
  { connect, setup, reach }: Deploy,
  upload: Upload,
  split: boolean,
): [RenderedFile, ...RenderedFile[]] {
  const supporting = hasSupportingServices(plan) || ctx.serverAgent === "on";
  const publicPages = hasPublicAdminPorts(plan);
  const uploads = nativeGameUploads(plan, ctx);
  const extra = extraServerSteps(plan, ctx, []);
  const release = gameReleaseFiles(plan);
  const checkout = uploads || extra.length > 0 || release.length > 0;
  const own = selfHosted(plan);
  const unit = linuxGsmService(plan);
  const folder = `${artefactsFolder(plan)}/${STEP_SCRIPTS_FOLDER}`;
  // With services on extra servers, the game host's hold and pause first: a held or paused deploy
  // changes nothing, on any server (093).
  const early = !upload.held;
  const nativeEdge = nativeEdgeCommands(plan, upload.edgeFiles);
  const nativeEdgeStep =
    nativeEdge.length === 0
      ? []
      : [
          `- name: ${publicPages ? "Install the edge for the game's public admin pages" : "Remove stale edge sites for the game's admin pages"}`,
          ...(reach.env.length > 0 ? ["  env:", ...reach.env] : []),
          "  run: |",
          "    set -euo pipefail",
          ...reach.prelude,
          `    ${reach.sh} -s <<'REMOTE'`,
          ...remote(nativeEdge),
        ];
  const steps = [
    ...(checkout
      ? [`- uses: ${ACTIONS.checkout}`, "  with:", "    persist-credentials: false"]
      : []),
    ...storeCheckStep(plan, storedDeployValues(plan, ctx)),
    ...(early ? [...connect, ...gameHoldStep(plan, reach)] : []),
    ...extra,
    ...(early ? [] : connect),
    ...(uploads
      ? [
          ...cryptUnlockStep(plan, {
            inPlace: deploysInPlace(plan),
            env: reach.env,
            prelude: reach.prelude,
          }),
          ...cryptDataMovedStep(plan, reach),
          ...setup,
        ]
      : hasRemoteServices(plan)
        ? gameLoginStep(plan, reach)
        : []),
    ...nativeEdgeStep,
    ...gameReleaseStep(plan, reach),
    ...nativeGameAgentStep(plan, reach, deploysInPlace(plan) ? HERE : OVER_SSH),
    `- name: Check ${unit}`,
    ...(reach.env.length > 0 ? ["  env:", ...reach.env] : []),
    "  run: |",
    "    set -euo pipefail",
    ...reach.prelude,
    `    ${reach.sh} -s <<'REMOTE'`,
    ...remote(
      linuxGsmCheckScript(plan, supporting, {
        snapshotsUploaded: true,
        serverAgent: ctx.serverAgent,
      }),
    ),
    ...storeUsedStep(plan),
  ];
  const moved = split
    ? moveLongRuns(steps, { folder, job: "deploy", shell: own ? "bash" : undefined })
    : { steps, files: [] };
  // Each extra server's Compose file, and its services' settings folders unless the upload's
  // `services` folder already covers them.
  const servers = plan.servers ?? [];
  const rendered = renderRuntimeFiles(plan).map((file) => file.path);
  const serverReads = [
    ...servers.map((server) => serverComposePath(plan, server.name)),
    ...(supporting
      ? []
      : servers.flatMap((server) =>
          settingsFolders(plan, servicesOn(plan, server.name), rendered).map(inFolder),
        )),
  ];
  const lines = [
    ...workflowStart(
      plan,
      [
        "# The hash-approved host plan installs and starts LinuxGSM. This workflow checks the running game.",
      ],
      [
        planFilePath(plan),
        plan.cicd.workflowPath,
        ...(uploads ? uploadReads(plan, upload.files, ctx.serverAgent) : []),
        ...serverReads,
        ...encryptedEnvReads(plan),
        ...release,
        ...(moved.files.length > 0 ? [inFolder(folder)] : []),
      ],
      DISPATCH_BY_HAND,
    ),
    ...job({
      id: "deploy",
      name: deployJobName(plan),
      if: deployBranchIf(plan, unpaused(plan)),
      environment: githubEnvironment(plan),
      runsOn: own ? `[self-hosted, ${runnerLabel(plan)}]` : undefined,
      shell: own ? "bash" : undefined,
      permissions: checkout ? ["contents: read"] : [],
      steps: moved.steps,
    }),
    "",
  ];
  return [
    {
      path: plan.cicd.workflowPath,
      content: lines.join("\n"),
      kind: "workflow",
      template: templateOf("gha-deploy"),
    },
    ...moved.files,
  ];
}

/** Puts the game's start script and its files on the server (issue #609); none without one. */
function gameReleaseStep(plan: DeployPlan, reach: Reach): string[] {
  const lines = gameReleaseLines(plan, deploysInPlace(plan) ? HERE : OVER_SSH, {
    error: "::error::",
    warning: "::warning::",
  });
  if (lines.length === 0) return [];
  return [
    "- name: Put the game's start script and its files on the server",
    ...(reach.env.length > 0 ? ["  env:", ...reach.env] : []),
    "  run: |",
    "    set -euo pipefail",
    ...reach.prelude,
    ...runBlock(lines),
  ];
}

/**
 * The native deploy's first step on the game host when services run on extra servers (093), before
 * their steps: it stops the job while a restore or a rotation holds the app ({@link heldCheck}) or
 * an automatic rollback paused it ({@link pauseCheck}), as {@link outgoingStep} does for a Docker
 * app, which also reads the running version a native game doesn't have.
 */
function gameHoldStep(plan: DeployPlan, reach: Reach): string[] {
  return [
    "- name: Check that the game server isn't held or paused",
    "  env:",
    ...reach.env,
    modeEnv(plan),
    "  run: |",
    "    set -euo pipefail",
    ...reach.prelude,
    ...heldCheck(plan, reach.held),
    ...pauseCheck(plan, reach.paused),
  ];
}

/**
 * A native game's login on the game host when nothing runs in Compose there (093 D4): `app.env`
 * from its deploy secret into the app's folder, owner-only ({@link envFileWrites}), with Grafana
 * Alloy's masking file when it runs there. No `docker compose` runs.
 */
function gameLoginStep(plan: DeployPlan, reach: Reach): string[] {
  const inPlace = deploysInPlace(plan);
  const dir = inPlace ? '"$dir"' : appDir(plan);
  const on = inPlace ? HERE : OVER_SSH;
  return [
    "- name: Write the game's login on the game server",
    "  env:",
    ...reach.env,
    ...envFileEnv(plan, [APP_ENV_FILE]),
    "  run: |",
    "    set -euo pipefail",
    ...decryptEncryptedEnvLines(plan, {
      baseVar: DEPLOY_SECRETS.appEnv,
      rollback: { kind: "none" },
    }).map((line) => `    ${line}`),
    ...reach.prelude,
    `    ${on(`mkdir -p ${dir}`)}`,
    ...envFileWrites([APP_ENV_FILE], dir, on, plan),
    ...maskFileWrite(plan, APP_SERVER, [APP_ENV_FILE], dir, on).map((line) => `    ${line}`),
  ];
}
