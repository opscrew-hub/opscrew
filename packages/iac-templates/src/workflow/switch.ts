// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell syntax, not JavaScript templates.

import {
  CREATED_SERVER_MARK,
  EDGE_PUBLIC_NETWORK,
  IPV6_APPROVED_FILE,
  publicNetworkShell,
} from "@opscrew/contracts";
import {
  APP_MARKERS,
  besideHeldTest,
  CANARY_PROMOTED_FILE,
  CLOSED_FILE,
  closedTest,
  finishesAlone,
  goesOnAlone,
  HOLD_FILE,
  NOT_DEPLOYED_REASONS,
} from "@opscrew/core";
import {
  APP_SERVER,
  adminPortsOf,
  appCopyServers,
  companionsOf,
  type DeployPlan,
  gameServerAgentOf,
  hasPublicAdminPorts,
  hasRemoteAppCopies,
  type ImageBuilder,
  isNativeGamePage,
  linuxGsmOf,
  poolerName,
  postgresPooler,
  publicAdminPortsOf,
  releasedByUser,
  requireWebProcess,
  servicesOn,
  storageVolumeKey,
  storageVolumesOf,
  webProcessOf,
} from "@opscrew/plan-schema";
import { dataDirs, serviceSpec } from "../catalog";
import { standbyStart } from "../catalog/replica";
import { compiledKamalProxyFlags } from "../compiled/server";
import {
  APP_COPY_PROXY_PORT,
  APP_KAMAL_PROXY_SERVICE,
  APPS_DIR,
  additionsPath,
  appDir,
  appProxyAlias,
  BASIC_AUTH_FILE,
  CADDY_RELOAD,
  caddyDnsModule,
  canClose,
  EDGE_DIR,
  EDGE_HOST_GATEWAY,
  EDGE_HOST_NETWORK,
  EDGE_HOST_SUBNET,
  EDGE_PROJECT,
  EDGE_PROXIES,
  EDGE_PROXY_KEY,
  EDGE_VERSION_KEY,
  type EdgeProxy,
  edgeProxy,
  ipv6Edge,
  type LocalhostSite,
  OPENLITESPEED_COMMAND,
  ORIGIN_TOKEN_FILE,
  openlitespeedCachePurge,
  otherProxies,
  RELAY_SERVICE,
  remoteWebCopies,
  UNLOCKED_EDGE_MOUNT,
} from "../edge";
import { LOCALHOST_TLS, localhostSite } from "../edge/localhost";
import {
  ACME_WEBROOT,
  CERTBOT_LOCKED,
  certbotCertonly,
  certbotLive,
  certbotRenewBefore,
  LETSENCRYPT,
  NGINX_IPV6_DIR,
  RELOAD_DIR,
} from "../edge/nginx";
import { OPENLITESPEED_SITE_FILES } from "../edge/openlitespeed";
import { elixirKamalProxyFlags } from "../elixir/server";
import { jsKamalProxyFlags } from "../js/server";
import { loadBalancerPrivateBind, usesManagedLoadBalancer } from "../load-balancer";
import { loadBalancerFacts } from "../load-balancer/join";
import {
  drainSecondsOf,
  PHP_DEPLOY_TIMEOUT_SECONDS,
  phpKamalProxyFlags,
  phpRequestTimeoutSeconds,
  phpRuntimeOf,
} from "../php/server";
import { originCertificateFolder, usesSelfSignedOriginCertificate } from "../predicates";
import { pythonKamalProxyFlags } from "../python/server";
import { RELEASED_IMAGES, versionedImage, versionHex } from "../release/local-image";
import { releaseGone, releaseLimitMinutes, releaseUnfinished } from "../release-task/limit";
import { rubyKamalProxyFlags } from "../ruby/server";
import {
  cryptVolumeDevice,
  FILES_VOLUME,
  hostSettingsServices,
  localComposeProject,
  SQLITE_VOLUME,
  serverDataFolder,
  siteHosts,
} from "../runtime";
import { CANARY_FRONT_SERVICE, usesCanaryFront } from "../runtime/canary-front";
import { companionFolderLines } from "../runtime/companion-folders";
import {
  COMPANIONS_OLD,
  COMPANIONS_REPLACED,
  companionsWrite,
  forgetReplacedLines,
  takenBackLines,
  takeoverDone,
  takeoverFunctions,
  takeoverLines,
} from "../runtime/companion-takeover";
import { writeCompanionEnvFilesScript } from "../runtime/companions";
import { storageFolder } from "../runtime/components";
import { GAME_AGENT_SERVICE } from "../runtime/game-agent";
import {
  APP_COPY_HEALTH_GATE_CONTAINER_PORT,
  APP_COPY_HEALTH_GATE_PORT,
  BALANCER_CHECK_DEPLOY,
  BALANCER_CHECK_SERVICE,
  balancerCheck,
  HEALTH_GATE_DIR_REL,
  usesProviderBalancerGate,
} from "../runtime/health-gate";
import { commandHealthWaitSeconds, linuxgsmInstallSeconds } from "../runtime/healthcheck";
import { servicesRunningOn } from "../runtime/move";
import { adminPageOlsVhost, hasPublicNativeAdminPage, privateAddress } from "../runtime/network";
import { makesIpv6Network, publicPortNetwork } from "../runtime/public-network";
import {
  allCompanionLines,
  companionsStartedLines,
  migrationCompanionLines,
  releaseCompanionLines,
  releaseCompanionsStay,
} from "../runtime/release-companions";
import { shellQuote } from "../runtime/services";
import { runtimeDir } from "../runtime-dir";
import {
  AGENT_PULL,
  agentRemoval,
  agentRestart,
  PROGRESS_EXIT,
  progressFunctions,
  RUN_ID_OR_NONE,
  rollbackProgress,
  WRITE_ENV_WITH_IDS,
} from "./agent";
import { canaryFrontLines } from "./canary-front";
import {
  activateCreatedSet,
  createdWebServers,
  forgetPreviousCreatedSet,
  restoreCreatedSet,
} from "./created";
import { COMMIT_LABEL, sayHeld, sayNotDeployed, saysDeployed } from "./deployed-line";
import {
  ENCRYPTED_ENV_NAMES_FILE,
  RESTORE_ENCRYPTED_ENV_NAMES,
  RETIRE_ENCRYPTED_ENV_NAMES,
} from "./encrypted-env";
import { forgetFilesCommands, hiddenByFilesCheck } from "./encrypted-files";
import { maskFileScript, NEW_MASK } from "./env-files";
import { gameAgentRemoval, gameAgentRestart } from "./game-agent";
import { TARGET_TIMEOUT_SECONDS } from "./kamal-proxy";
import {
  linuxgsmFailed,
  linuxgsmImageCheck,
  linuxgsmRecreate,
  linuxgsmWait,
} from "./linuxgsm-wait";
import { closedPagePlace } from "./maintenance";
import { hasManagedRelease, managedReleaseCommands } from "./managed-release";
import { migrationDown, migrationRecord, SCHEMA_DIR } from "./migrations";
import { hasStandby } from "./pause";
import { portRepair, storageVolumeCheck } from "./servers";
import {
  ACTIVE_WORKERS_DIR,
  appFlag,
  CONTROLLERS_DIR,
  canaryOnServer,
  companionServices,
  environmentName,
  healthPath,
  INTO_ENV,
  MOVE_COPIED,
  MOVE_HELD_TEST,
  MOVE_HOLD_SENTINEL,
  MOVE_WAITING,
  opscrew,
  planFilePath,
  printfFormat,
  processServices,
  processStopSeconds,
  RELEASE_LOG,
  runbookFilePath,
  said,
  scaledWorkers,
  serverLogNote,
} from "./shared";
import {
  aloneLines,
  fitServices,
  holdsData,
  migratedParts,
  movedImageSnapshotStep,
  movedImages,
  putBackPrefix,
  queueServices,
  RESTORED_BY_HAND,
  ROLLBACK_APPROVAL_FILE,
  RUNNING_FILE,
  releaseSnapshotOn,
  rollbackServers,
  SNAPSHOT_FUNCTIONS,
  SNAPSHOT_LOG,
  SNAPSHOT_SCRIPT,
  SNAPSHOTS_DIR,
  snapshotAboutPath,
  snapshotOlderPath,
  snapshotParts,
  snapshotRunning,
  snapshotScheduleLines,
  snapshotStep,
  snapshotTakenPath,
  storageSnapshotsDir,
  vectorStays,
} from "./snapshots";
import { PUT_OVER } from "./uploads";

/**
 * The first lines of every script (contracts/localhost.md "The script roots"): the apps' and the
 * edge's folders, a server's unless the local executor names this computer's in
 * `OPSCREW_APPS_DIR` and `OPSCREW_EDGE_DIR`. Every path the scripts use is built from them.
 */
export const SCRIPT_ROOTS = [
  `APPS_DIR="\${OPSCREW_APPS_DIR:-${APPS_DIR}}"`,
  `EDGE_DIR="\${OPSCREW_EDGE_DIR:-${EDGE_DIR}}"`,
];

/** The apps' folder in a script. */
const APPS = '"$APPS_DIR"';

/** The edge's folder in a script. */
const EDGE = '"$EDGE_DIR"';

/** The app's folder in a script: `"$APPS_DIR"/<app>`. */
export function appFolder(plan: DeployPlan): string {
  return `${APPS}/${plan.app.name}`;
}

/**
 * `text` as one shell word ({@link shellQuote}) in which the scripts' roots ({@link APPS},
 * {@link EDGE}) are expanded, so a message names the folders the script uses.
 */
function shellMessage(text: string): string {
  return shellQuote(text).replace(/"\$(?:APPS|EDGE)_DIR"/g, (root) => `'${root}'`);
}

/**
 * Where the release command's output stays: on the server, readable only by the deploy user. It is
 * never printed in the workflow log, which is public for public repositories, because a failed
 * migration can quote rows of the database.
 */
function releaseLog(plan: DeployPlan): string {
  return `${appFolder(plan)}/${RELEASE_LOG}`;
}

/**
 * The app's own Docker client settings on the server (`DOCKER_CONFIG`), where its deploy logs in
 * to the registry and out again: one app's logout never ends the login another app's deploy pulls
 * with at the same time.
 */
export function dockerConfig(plan: DeployPlan): string {
  return `${appDir(plan)}/.docker`;
}

/**
 * Shown when the release command fails (FR-1912): where its output is, what a migration that
 * stopped partway means, and the ways forward; names neither the server nor any secret.
 */
function releaseFailed(plan: DeployPlan): string {
  return `::error::${releaseName(plan)} failed, so the ${releaseEnd(plan)}`;
}

/** Shown when the release command reached its limit ({@link releaseLimitMinutes}). */
function releaseLate(plan: DeployPlan, stopped: boolean): string {
  return `::error::${releaseUnfinished(releaseName(plan), releaseLimitMinutes(plan), stopped)} The ${releaseEnd(plan)}`;
}

/** Shown when an earlier deploy's release container can't be removed: two never run at once. */
function releaseLeft(plan: DeployPlan): string {
  return `::error::${releaseName(plan)} of an earlier deploy may still run, and OpsCrew couldn't stop it, so the new version was not started and the previous version keeps serving. On the server, \`docker ps\` shows its container, with "release" in its name: remove it, then run the deploy again.`;
}

/** The release command, as both messages name it (the previews look for these words). */
function releaseName(plan: DeployPlan): string {
  return `The release command (app.releaseCommand in ${planFilePath(plan)})`;
}

/** The app's Compose project, as its `compose.yaml` names it. */
function composeProject(plan: DeployPlan): string {
  return plan.target.provider === "localhost" ? localComposeProject(plan) : plan.app.name;
}

/** What a release command that didn't finish leaves, and the ways forward. */
function releaseEnd(plan: DeployPlan): string {
  return `new version was not started and the previous version keeps serving. Its output stays on the server in ${releaseLog(plan)} (it can quote data from the database, so it is not printed here; ${runbookFilePath(plan)} has the SSH command). A migration that stopped partway may have applied some of its changes, and the previous version now runs with them: read release.log to see how far it got, then fix the migration and push again to deploy forward, or restore a backup taken before this deploy.${releaseCompanionsStay(plan)}`;
}

/**
 * The release command's limit, as the words before Docker's, and when it began. A computer without
 * `timeout` (macOS) runs it without a limit of its own.
 */
const releaseLimit = (seconds: number) => [
  '  _release_began="$(date +%s)"',
  '  _release_limit=""',
  `  if command -v timeout > /dev/null 2>&1; then _release_limit="timeout -s KILL ${seconds}"; fi`,
];

/** Printed by a rollback's start script instead of running the release command. */
const NO_RELEASE = "A rollback runs no release command: the data and the schema stay as they are.";

/**
 * The folder in the app's folder where the deploy keeps the last failed copy's lines: `about`
 * (`image=`, `time=` in UTC, `failed=` `health`, `process <name>`, `start` or `check`) and
 * `<service>.log`.
 */
export const FAILED_DEPLOY_DIR = ".failed-deploy";

/** How many of a failed container's last lines the deploy keeps. */
export const FAILED_LINES = 500;

/**
 * Where the start script records how far this run got, in the app's folder: `started`, then
 * `finished` when it succeeds, or `kept` once the run kept a failure's lines (`keep_failed`), or
 * `waiting <image>` when a move's marker held the app ({@link MOVE_WAITING}). The rollback reads
 * it to tell what failed; a move reads the image its new server holds.
 */
export const START_OUTCOME = ".start.outcome";

/**
 * In the app's folder: the workflow run (`<id>.<attempt>`) that started the canary there, while it
 * may be there. A failed or cancelled start takes away only its own run's canary: a server without
 * the file, or with another run or attempt in it, keeps what it has.
 */
const CANARY_RUN_FILE = ".canary.run";

/**
 * The marker of a switch in the app's folder: the start script leaves it once its switch wrote
 * `.env`, from when the app's containers may run the values `app.env` holds. Every write of
 * `app.env` removes it first (`uploads.ts`, and this computer's `applyLocal`): on each of
 * the app's servers, the upload of this run's values before any start. The app's start script
 * removes it as well once the deploy may go on, for a start with no write of `app.env` before it
 * (this computer's rollback). A rollout of new values with the image the app already runs
 * (FR-7713) leaves `.env` as it was, so the rollback reads this marker to tell whether this run
 * switched at all ({@link BEFORE_SWITCH_BACK}).
 */
export const START_SWITCHED = ".start.switched";

/**
 * What {@link START_SWITCHED} says on a web copy the autoscaler keeps stopped (ADR 0042), whose
 * switch created its container without starting it: its rollback leaves it so.
 */
const INACTIVE_SWITCH = "inactive";

/**
 * The folder in the app's folder where a step that writes `app.env` and `mask.re` before any start
 * keeps them as they were ({@link keepValues}), owner-only, until the switch there
 * ({@link markSwitched}) removes it: a kept copy that is still there holds the values the app runs
 * with, which the rollback step puts back when a later step fails before the start
 * ({@link valuesBackCommands}).
 */
export const VALUES_BEFORE = ".values.before";

/**
 * `writeEnv`, then `mark`, the line that writes {@link START_SWITCHED}, then the values kept before
 * the start go ({@link VALUES_BEFORE}): from the switch on, the app runs this run's values. Without an
 * encrypted env file, the names an earlier deploy decrypted then go too (116); a preview never had any.
 */
function markSwitched(
  plan: Pick<DeployPlan, "environment">,
  writeEnv: string,
  { mark = `: > ${START_SWITCHED}`, preview = false } = {},
): string {
  const marked = `${writeEnv} && ${mark} && rm -rf ${VALUES_BEFORE}`;
  return preview || plan.environment?.encryptedEnvFile !== undefined
    ? marked
    : `${marked} && ${RETIRE_ENCRYPTED_ENV_NAMES}`;
}

/** Keeps `.env`, the running version's, as `.env.previous` in the app's folder: whole, or not at all. */
export const KEEP_ENV =
  "cp .env .env.previous.new && mv -f .env.previous.new .env.previous || exit 1";

/**
 * The command a pipeline runs before it changes anything in the app's folder `dir`: the kept values
 * of the last deploy (`uploads.ts`, their names too) and its marker ({@link START_SWITCHED})
 * go. A run that then fails before it writes `app.env` has no switch and no earlier values to its
 * name, so its rollback leaves the running version and its values alone. GitHub's, Forgejo's and
 * Gitea's jobs need none: there a step tells the rollback how far the run got ({@link keepValues}).
 */
export function lastDeployRemoval(plan: Pick<DeployPlan, "environment">, dir: string): string {
  const names =
    plan.environment?.encryptedEnvFile === undefined
      ? ""
      : ` ${dir}/${ENCRYPTED_ENV_NAMES_FILE}.previous`;
  return `rm -f ${dir}/${START_SWITCHED} ${dir}/app.env.previous${names}`;
}

/** The files {@link VALUES_BEFORE} keeps: the app's values and Grafana Alloy's masking file. */
const KEPT_VALUES = "app.env mask.re";

/** The file in {@link VALUES_BEFORE} that names the run that kept it (`<run id>.<attempt>`). */
const KEPT_RUN = "run";

/** What {@link valuesBackCommands} exits with when the kept copy is another run's: it changed nothing. */
export const OTHER_RUN_VALUES = 3;

/** What {@link valuesBackCommands} exits with when no whole copy is kept there: it changed nothing. */
export const NO_KEPT_VALUES = 4;

/**
 * The command that keeps `app.env` and `mask.re` of the app's folder `dir` in {@link VALUES_BEFORE},
 * with the run's id read from stdin ({@link KEPT_RUN}) written last, once both are kept; an earlier
 * copy goes first.
 */
export function keepValues(dir: string, plan?: Pick<DeployPlan, "environment">): string {
  const kept = `${dir}/${VALUES_BEFORE}`;
  const files =
    plan?.environment?.encryptedEnvFile === undefined
      ? KEPT_VALUES
      : `${KEPT_VALUES} ${ENCRYPTED_ENV_NAMES_FILE}`;
  return `rm -rf ${kept} && umask 077 && mkdir ${kept} && for f in ${files}; do if [ -f ${dir}/$f ]; then cp -p ${dir}/$f ${kept}/ || exit 1; fi; done && cat > ${kept}/${KEPT_RUN}`;
}

/**
 * Grafana Alloy's masking file `mask.re` ({@link maskFileScript}) holding both alternations of the
 * files it reads (the kept one and the current one), as one RE2 group: each value once, longest
 * first, or `[^\s\S]` when neither has any. The values stay as they are escaped; the group splits
 * only at a `|` no backslash escapes.
 */
const MASK_UNION_AWK = [
  // The room `reserve` took at the end (`uploads.ts`), when a machine died before it was used.
  String.raw`{ sub(/\(\?:\|*\)$/, "") }`,
  'function add(v) { if (v != "" && !(v in seen)) { seen[v] = 1; items[++n] = v } }',
  String.raw`$0 != "[^\\s\\S]" { s = $0; if (substr(s, 1, 1) == "(") s = substr(s, 2, length(s) - 2); v = "";`,
  String.raw`for (i = 1; i <= length(s); i++) { c = substr(s, i, 1); if (c == "\\") { v = v c substr(s, i + 1, 1); i++ } else if (c == "|") { add(v); v = "" } else v = v c }; add(v) }`,
  "END { for (i = 2; i <= n; i++) { v = items[i]; for (j = i - 1; j > 0 && length(items[j]) < length(v); j--) items[j + 1] = items[j]; items[j + 1] = v };",
  String.raw`out = ""; for (i = 1; i <= n; i++) out = out (i > 1 ? "|" : "") items[i]; printf "%s", (n > 0 ? "(" out ")" : "[^\\s\\S]") }`,
].join(" ");

/**
 * Puts the file `from` back as `to` in the app's folder, with {@link PUT_OVER}: in the file that
 * OpsCrew's agent for the dashboard reads, and on a full disk as another file of that name.
 */
function putBack(from: string, to: string): string {
  return `{ { [ -f ${to} ] && put_over ${from} ${to}; } || mv -f ${from} ${to}; }`;
}

/**
 * The script (POSIX sh, `$1` = the run's id) that puts back, in the app's folder, the values a step
 * of that run kept before the start ({@link keepValues}): `app.env` byte for byte, with its mode and
 * owner (gone when there was none), and `mask.re` as the union of the kept one and the current one
 * (Alloy follows the file, so it is written in place), which also masks values that already run
 * there, such as a copy's services'. The run's own decrypted files go ({@link forgetFilesCommands}).
 * It then removes the kept copy. A copy another run kept stays as it is ({@link OTHER_RUN_VALUES}).
 * Without one nothing changes ({@link NO_KEPT_VALUES}), nor with one never finished (a full disk):
 * the run that began it stopped there, before its files were put in place. What it could not put back stays there. A full disk stops neither
 * `app.env` nor the names, and leaves `mask.re` whole. A canary or move-waiting start
 * doesn't mark the switch, so it leaves its run's copy there: a later run that fails before its own
 * keep only warns that the copy is not its own, and changes nothing (accepted, #331's re-review).
 */
export function valuesBackCommands(plan: DeployPlan): string[] {
  const kept = VALUES_BEFORE;
  return [
    ...SCRIPT_ROOTS,
    "set -u",
    `if [ ! -d ${appFolder(plan)}/${kept} ]; then exit ${NO_KEPT_VALUES}; fi`,
    `cd ${appFolder(plan)} || exit 1`,
    `if [ ! -s ${kept}/${KEPT_RUN} ]; then exit ${NO_KEPT_VALUES}; fi`,
    `if [ -z "\${1:-}" ] || [ "$(cat ${kept}/${KEPT_RUN} 2> /dev/null)" != "$1" ]; then exit ${OTHER_RUN_VALUES}; fi`,
    ...PUT_OVER,
    `if [ -f ${kept}/app.env ]; then ${putBack(`${kept}/app.env`, "app.env")} || exit 1; else rm -f app.env || exit 1; fi`,
    ...(plan.environment?.encryptedEnvFile === undefined
      ? []
      : [
          `if [ -f ${kept}/${ENCRYPTED_ENV_NAMES_FILE} ]; then mv -f ${kept}/${ENCRYPTED_ENV_NAMES_FILE} ${ENCRYPTED_ENV_NAMES_FILE} || exit 1; else rm -f ${ENCRYPTED_ENV_NAMES_FILE} || exit 1; fi`,
        ]),
    `if [ -f ${kept}/mask.re ] && [ -f mask.re ]; then`,
    `  mask="$(LC_ALL=C awk ${shellQuote(MASK_UNION_AWK)} ${kept}/mask.re mask.re)" || exit 1`,
    `  (umask 077; printf '%s' "$mask" > ${kept}/mask.new) && put_over ${kept}/mask.new mask.re || exit 1`,
    `elif [ -f ${kept}/mask.re ]; then`,
    `  mv -f ${kept}/mask.re mask.re || exit 1`,
    "fi",
    ...forgetFilesCommands(plan),
    `rm -rf ${kept}`,
  ];
}

/**
 * The rollback's first lines about the app's values on `server`: `values` is set when this run's
 * upload replaced `app.env` with other values (it kept the earlier ones as `app.env.previous`),
 * and `restore_values` puts those back, then, where Grafana Alloy masks the app's logs, writes its
 * masking file again from them ({@link maskFileScript}), so the values the app runs with again stay
 * masked. A masking file it can't write stops the rollback there. The names of the decrypted values
 * go back with them (116).
 */
function valuesChanged(plan: DeployPlan, server: string, preview = false): string[] {
  const mask = maskFileScript(plan, server, ".", NEW_MASK);
  const encNames = plan.environment?.encryptedEnvFile !== undefined;
  return [
    ...PUT_OVER,
    "values=",
    "if [ -f app.env.previous ] && ! cmp -s app.env app.env.previous; then values=1; fi",
    ...(encNames
      ? [
          `if [ -f ${ENCRYPTED_ENV_NAMES_FILE}.previous ] && ! cmp -s ${ENCRYPTED_ENV_NAMES_FILE} ${ENCRYPTED_ENV_NAMES_FILE}.previous; then values=1; fi`,
        ]
      : []),
    "restore_values() {",
    '  if [ -n "$values" ]; then',
    ...(encNames
      ? [
          `    if [ -f app.env.previous ]; then ${putBack("app.env.previous", "app.env")}; fi`,
          `    if [ -f ${ENCRYPTED_ENV_NAMES_FILE}.previous ]; then mv -f ${ENCRYPTED_ENV_NAMES_FILE}.previous ${ENCRYPTED_ENV_NAMES_FILE}; else rm -f ${ENCRYPTED_ENV_NAMES_FILE}; fi`,
        ]
      : [
          `    ${putBack("app.env.previous", "app.env")}`,
          ...(preview ? [] : [`    [ ! -f ${START_SWITCHED} ] || ${RESTORE_ENCRYPTED_ENV_NAMES}`]),
        ]),
    ...(mask === ""
      ? []
      : [
          `    bash -c ${shellQuote(mask)} >&2`,
          `    if [ -f mask.re ]; then put_over ${NEW_MASK} mask.re; rm -f ${NEW_MASK}; else mv -f ${NEW_MASK} mask.re; fi`,
        ]),
    "  fi",
    "}",
  ];
}

/**
 * The rollback's checks before it switches back (`$1` is this run's image, after
 * {@link valuesChanged}): when this run never switched ({@link START_SWITCHED}), or `.env` doesn't
 * name its image, only its values go back (`unchanged`); with no `.env.previous`, or the same image
 * and the same values, there is nothing to go back to (`no-previous`). Otherwise, a rollout of new
 * values with the same image included, the rollback starts the containers again on the version and
 * the values from before.
 */
const BEFORE_SWITCH_BACK = [
  `if [ ! -f ${START_SWITCHED} ]; then restore_values; if [ ! -f .env.previous ] && ! grep -qs "^APP_IMAGE=" .env; then echo no-previous; else echo unchanged; fi; exit 0; fi`,
  'if ! grep -qxF "APP_IMAGE=$1" .env 2> /dev/null; then restore_values; if [ ! -f .env.previous ] && ! grep -qs "^APP_IMAGE=" .env; then echo no-previous; else echo unchanged; fi; exit 0; fi',
  "if [ ! -f .env.previous ]; then echo no-previous; exit 0; fi",
  'if cmp -s .env .env.previous && [ -z "$values" ]; then echo no-previous; exit 0; fi',
];

export { MOVE_COPIED, MOVE_HELD_TEST, MOVE_HOLD_SENTINEL, MOVE_WAITING };

/** What the start script prints when a move's marker held the app; the start step reads it. */
export const MOVE_WAITING_NOTICE =
  "::notice::A move to this server copies the app's data here first (opscrew retarget), so this deploy pulled the image and started only the app's services. The release command, the app, its workers and cron start after the copy.";

/**
 * What the start script prints when it deploys the app before a move's switch, on the data the move
 * copied or with none to copy ({@link MOVE_WAITING} says {@link MOVE_COPIED}); the start step
 * reads it, and the check from outside is skipped: the app's domain still leads to the server the
 * move left.
 */
export const MOVE_COPIED_NOTICE =
  "::notice::A move to this server is under way (opscrew retarget), so this deploy starts the app before the switch. opscrew retarget checks the app on this server: its domain still leads to the server the app moves from.";

/**
 * What the start script prints for a Docker game server without a web process when it deploys on
 * copied migration data ({@link MOVE_WAITING} says {@link MOVE_COPIED}), before `opscrew game
 * migrate` settles the migration and removes the marker.
 */
export const MOVE_COPIED_NOTICE_NO_WEB =
  "::notice::A migration copied the app's data here, so this deploy starts the app on it while waiting for the migration to settle.";

/**
 * Rewrites `APP_IMAGE` (and optional deploy UID/GID or `OPSCREW_PRIVATE_IPV4`) in `.env` using
 * the atomic delete-and-re-add pattern (`agent.ts:93`), preserving every other existing key in
 * `.env` (including `OPSCREW_DEPLOY_UID`, `OPSCREW_DEPLOY_GID`, and `OPSCREW_PRIVATE_IPV4`). A
 * `.env` that can't be written whole stays as it was.
 */
export function writeEnvKeepingExisting(
  options: { withIds?: boolean; withPrivateIpv4?: boolean } = {},
): string {
  const dropPatterns = [
    "/^APP_IMAGE=/d",
    ...(options.withIds ? ["/^OPSCREW_DEPLOY_[UG]ID=/d"] : []),
    ...(options.withPrivateIpv4 ? ["/^OPSCREW_PRIVATE_IPV4=/d"] : []),
  ].join(";");
  const emitLines = [
    options.withIds
      ? `printf 'APP_IMAGE=%s\\nOPSCREW_DEPLOY_UID=%s\\nOPSCREW_DEPLOY_GID=%s\\n' "$APP_IMAGE" "$(id -u)" "$(id -g)"`
      : `printf 'APP_IMAGE=%s\\n' "$APP_IMAGE"`,
    ...(options.withPrivateIpv4
      ? [
          `if [ -n "\${OPSCREW_PRIVATE_IPV4:-}" ]; then printf 'OPSCREW_PRIVATE_IPV4=%s\\n' "$OPSCREW_PRIVATE_IPV4"; elif [ -e .env ]; then sed -n '/^OPSCREW_PRIVATE_IPV4=/p' .env; fi`,
        ]
      : []),
  ];
  return `{ ${emitLines.join(" && ")} && { [ ! -e .env ] || sed '${dropPatterns}' .env; }; } ${INTO_ENV}`;
}

/**
 * Writes the image `$APP_IMAGE` to `.env` in the app's folder, preserving `OPSCREW_PRIVATE_IPV4`
 * when the server runs behind a dynamic-VPC managed load balancer (DigitalOcean) so plain
 * `docker compose ps/exec/logs` always have the variable without needing shell exports.
 */
export const WRITE_ENV = `printf 'APP_IMAGE=%s\\n' "$APP_IMAGE" ${INTO_ENV}`;

function writeEnvFor(plan: DeployPlan, server: string, base: string = WRITE_ENV): string {
  const bind = loadBalancerPrivateBind(plan, server);
  if (bind === undefined || bind.deterministic) return base;
  return writeEnvKeepingExisting({
    withIds: base === WRITE_ENV_WITH_IDS,
    withPrivateIpv4: true,
  });
}

/**
 * In mode `deploy` while a move's marker holds the app ({@link MOVE_WAITING}): the app's container
 * is created, never started, so its volumes are there for the move to copy the app's own data
 * into; `.env` names the image (the move's commands in the folder read it, and its window deploys
 * it again); {@link START_OUTCOME} says `waiting <image>`; the notice says why
 * ({@link MOVE_WAITING_NOTICE}); and the script ends successfully before the snapshot, the release
 * command, the switch, the workers and cron: nothing changes kamal-proxy's routes. Once the marker
 * says {@link MOVE_COPIED}, the deploy goes on, with {@link MOVE_COPIED_NOTICE} (or
 * {@link MOVE_COPIED_NOTICE_NO_WEB} for a Docker game server without a web process). With
 * `keepIds` (OpsCrew's server agent or game agent), `.env` also holds the deploy user's ids; with
 * OpsCrew's server agent (`agent`), the current step is marked `done`.
 */
function moveWaiting(
  plan: DeployPlan,
  options: {
    agent: boolean;
    keepIds: boolean;
    hasWeb: boolean;
    sentinel?: boolean;
    deployedLine?: boolean;
  },
  beforeExit: readonly string[] = [],
): string[] {
  const { agent, keepIds, hasWeb, sentinel = false, deployedLine = false } = options;
  const writeEnv = writeEnvFor(plan, APP_SERVER, keepIds ? WRITE_ENV_WITH_IDS : WRITE_ENV);
  const copiedNotice = hasWeb ? MOVE_COPIED_NOTICE : MOVE_COPIED_NOTICE_NO_WEB;
  return [
    `if [ "$MODE" = deploy ] && ${MOVE_HELD_TEST}; then`,
    ...(sentinel ? [`  ${MOVE_HOLD_SENTINEL}`] : []),
    ...beforeExit.map((line) => `  ${line}`),
    "  docker compose up --no-start --no-deps app",
    `  ${writeEnv}`,
    `  echo "waiting $APP_IMAGE" > ${START_OUTCOME}`,
    `  echo ${shellQuote(MOVE_WAITING_NOTICE)}`,
    ...(deployedLine ? [`  ${sayNotDeployed(plan, NOT_DEPLOYED_REASONS.move)}`] : []),
    ...(agent ? ['  progress "$progress_step" done'] : []),
    "  exit 0",
    "fi",
    `if [ "$MODE" = deploy ] && [ -f ${MOVE_WAITING} ]; then echo ${shellQuote(copiedNotice)}; fi`,
  ];
}

/**
 * A rollback (`$2`) while a move's marker holds the app stops before any change, even to
 * {@link START_OUTCOME}: the app never ran on this server, so there is no version to go back to.
 */
function moveRollbackRefusal(plan: DeployPlan, o: ScriptOptions): string[] {
  return [
    `if [ "\${2:-}" = rollback ] && ${MOVE_HELD_TEST}; then`,
    `  echo ${shellQuote("::error::A move to this server waits for the app's data (opscrew retarget), so the app never ran here and there is no version to roll back to. Nothing was changed. Roll back on the server the app moves from, or abort the move first.")}`,
    ...(o.deployedLine ? [`  ${sayNotDeployed(plan, NOT_DEPLOYED_REASONS.move)}`] : []),
    "  exit 1",
    "fi",
  ];
}

/**
 * Where the deploy records the running release on the server (ADR 0042 D7): JSON holding
 * `digest`, `finishedAt` (UTC ISO-8601), `finishedAtMs` (epoch ms), `outcome`, `releaseCommandRan`
 * (boolean), and `migrationRecord` (64-character lowercase SHA-256 hex digest of `.schema/<hex>`
 * contents, or `null` when absent). Never holds secrets, addresses or app log lines.
 */
export const RELEASE_RECORD = ".release";

/** The previous {@link RELEASE_RECORD}, preserved atomically when a new release finishes. */
export const PREVIOUS_RELEASE_RECORD = ".release.previous";

export { ACTIVE_WORKERS_DIR, CONTROLLERS_DIR, scaledWorkers };

/**
 * The deploy's kept start script in the app's folder (mode 0700, owned by the deploy user;
 * ADR 0042 D7), invoked by the crash-loop controller as `.controllers/start.sh <digest> rollback`
 * and by the autoscaler as `.controllers/start.sh upstreams` (ADR 0042 D8).
 */
export const KEPT_START_SCRIPT = `${CONTROLLERS_DIR}/start.sh`;

/**
 * Active stateless copy server names (one lower-case server name per line) managed by the
 * autoscaling controller on `app` (ADR 0042 D8). When absent, all planned copies in `app.servers`
 * stay active.
 */
export const ACTIVE_COPIES_FILE = `${CONTROLLERS_DIR}/active-copies`;

/** Non-secret notice line emitted by `start.sh` when {@link ACTIVE_COPIES_FILE} is present. */
export const ACTIVE_COPIES_NOTICE_PREFIX = "opscrew-active-copies:";

/**
 * On a copy server, one empty file per worker the controller stopped there: the copy command
 * writes it with the stop and removes it with the start, so a deploy there knows a worker that is
 * finishing its job from one that was started a moment ago.
 */
export const IDLE_WORKERS_DIR = `${CONTROLLERS_DIR}/idle-workers`;

/**
 * The start script's notice with {@link ACTIVE_WORKERS_DIR}'s lists for the copy servers' steps:
 * `<worker>:<server>,<server>/<worker>:<server>`, which needs no quoting in a remote shell.
 */
export const ACTIVE_WORKERS_NOTICE_PREFIX = "opscrew-active-workers:";

/**
 * The shell functions a script on `server` needs to leave the controller's stopped workers alone:
 * `idle_worker <service>`, true for one that must not run now, and `worker_ids <service>`, its
 * containers without the one-off ones that read a backlog. On a copy server `$_active_workers`
 * holds the app server's lists ({@link ACTIVE_WORKERS_NOTICE_PREFIX}), which count only for a
 * worker with no running container. Nothing without scaled workers on `server`.
 */
export function idleWorkerFunctions(plan: DeployPlan, server: string = APP_SERVER): string[] {
  const scaled = scaledWorkers(plan, server);
  if (scaled.length === 0) return [];
  return [
    "idle_worker() {",
    `  case "$1" in ${scaled.join(" | ")}) ;; *) return 1 ;; esac`,
    ...(server === APP_SERVER
      ? [
          `  [ -f "${ACTIVE_WORKERS_DIR}/$1" ] || return 1`,
          `  if grep -qxF ${APP_SERVER} "${ACTIVE_WORKERS_DIR}/$1"; then return 1; fi`,
        ]
      : [
          `  if [ -f "${IDLE_WORKERS_DIR}/$1" ]; then return 0; fi`,
          '  case "/${_active_workers:-}/" in',
          `    *"/$1:"*) ;;`,
          "    *) return 1 ;;",
          "  esac",
          '  _iw_list="/${_active_workers:-}/"',
          '  _iw_list="${_iw_list#*"/$1:"}"',
          `  case ",\${_iw_list%%/*}," in *,${server},*) return 1 ;; esac`,
          '  [ -z "$(docker compose ps -q "$1")" ]',
        ]),
    "}",
    "worker_ids() {",
    `  docker ps -aq --filter label=com.docker.compose.project=${plan.app.name} --filter "label=com.docker.compose.service=$1" --filter label=com.docker.compose.oneoff=False`,
    "}",
    // Creates the stopped worker's container on $APP_IMAGE; one still finishing its job keeps its own.
    "park_worker() {",
    '  if [ -n "$(docker compose ps -q "$1")" ]; then',
    '    echo "The $1 worker is finishing its job here before it stops, so it keeps its version; it starts again on the current one."',
    "  else",
    '    docker compose up --no-start --no-deps "$1"',
    "  fi",
    "}",
  ];
}

/** Prints {@link ACTIVE_WORKERS_NOTICE_PREFIX} on `app` when a worker has a list. */
function activeWorkersNotice(plan: DeployPlan): string[] {
  const scaled = scaledWorkers(plan);
  if (scaled.length === 0) return [];
  return [
    '_aw_all=""',
    `for _aw in ${scaled.join(" ")}; do`,
    `  [ -f "${ACTIVE_WORKERS_DIR}/$_aw" ] || continue`,
    '  _aw_csv=""',
    '  while IFS= read -r _aw_name || [ -n "$_aw_name" ]; do',
    '    case "$_aw_name" in "" | -* | *[!a-z0-9-]*) continue ;; esac',
    '    _aw_csv="${_aw_csv:+$_aw_csv,}$_aw_name"',
    `  done < "${ACTIVE_WORKERS_DIR}/$_aw"`,
    '  _aw_all="${_aw_all:+$_aw_all/}$_aw:$_aw_csv"',
    "done",
    `if [ -n "$_aw_all" ]; then printf '%s%s\\n' ${shellQuote(ACTIVE_WORKERS_NOTICE_PREFIX)} "$_aw_all"; fi`,
  ];
}

/**
 * True when `plan` balances remote web copies through the front server's reverse proxy (ADR 0039
 * & ADR 0042 D3/D8), so `start.sh` supports `upstreams` mode and `.controllers/active-copies`.
 */
function edgeAutoscaleCopies(plan: DeployPlan): boolean {
  return (
    hasRemoteAppCopies(plan) && !usesManagedLoadBalancer(plan) && remoteWebCopies(plan).length > 0
  );
}

/**
 * True when `plan` tracks active/inactive kept web copies in `.controllers/active-copies` across
 * deploys (either edge autoscaling or kept-server autoscaling behind a provider's load balancer).
 */
function tracksActiveCopies(plan: DeployPlan): boolean {
  return (
    edgeAutoscaleCopies(plan) ||
    (hasRemoteAppCopies(plan) &&
      usesProviderBalancerGate(plan) &&
      (plan.app.servers?.length ?? 0) > 0)
  );
}

/** Ensures `.controllers/gate` exists and is readable by `app-proxy` (non-root) before Compose starts it. */
function ensureHealthGateDir(plan: DeployPlan, server: string): string[] {
  if (balancerCheck(plan) === undefined || loadBalancerPrivateBind(plan, server) === undefined) {
    return [];
  }
  return [`mkdir -p ${HEALTH_GATE_DIR_REL} && chmod 755 ${HEALTH_GATE_DIR_REL}`];
}

/**
 * Puts the load balancer's check on the visitors' port in the app's kamal-proxy, where the provider
 * can check no other (126, D2), before the app's first release there: the path then answers 503. On
 * the way back from such a load balancer it takes the path out again.
 */
function balancerCheckRoute(plan: DeployPlan, server: string): string[] {
  const answers = [
    "_lb_tries=0",
    `until ${kamalProxy("list")} > /dev/null 2>&1 || [ "$_lb_tries" -ge 15 ]; do`,
    "  _lb_tries=$((_lb_tries + 1))",
    "  sleep 1",
    "done",
  ];
  if (loadBalancerPrivateBind(plan, server) === undefined) {
    const left =
      plan.deployment.loadBalancer !== undefined &&
      loadBalancerFacts(plan.target.provider)?.checkPort === "traffic";
    return left
      ? [...answers, `${kamalProxy(`remove ${BALANCER_CHECK_SERVICE}`)} > /dev/null 2>&1 || true`]
      : [];
  }
  if (balancerCheck(plan) !== "traffic") return [];
  return [
    ...answers,
    `if ! ${kamalProxy(BALANCER_CHECK_DEPLOY)}; then`,
    `  echo ${shellQuote(`::error::OpsCrew could not set up the load balancer's health check in ${APP_KAMAL_PROXY_SERVICE} on the server ${server}, so the deploy stopped before it changed the app. \`docker compose logs ${APP_KAMAL_PROXY_SERVICE}\` on that server says why; then deploy again.`)}`,
    "  exit 1",
    "fi",
  ];
}

/**
 * The pause marker written by an automatic crash-loop rollback on the server (ADR 0042 D7).
 * While it exists, non-rollback deploys stop before changing anything and tell the user to run
 * `npx opscrew rollback --env <env> --resume`. Canonical format is JSON with `fromDigest`,
 * `toDigest`, and `pausedAt` (UTC ISO-8601); `from`/`to`/`at`/`since`/`time` keys and `key=value`
 * lines are also accepted. Only strictly validated digests and timestamps are ever printed.
 */
export const CONTROLLER_PAUSED_FILE = APP_MARKERS.paused.file;

/**
 * The marker written by `opscrew stop` in the app's folder on each server (feature 079). While it
 * exists, controllers skip the app and status/uptime treat it as stopped on purpose. Any deploy
 * starts stopped data services first and removes this marker. Must match `@opscrew/connector-ssh-host`'s
 * `STOPPED_MARKER` (checked by an agents test).
 */
export const STOPPED_MARKER = APP_MARKERS.stopped.file;

const CACHE_KINDS: ReadonlySet<string> = new Set(["valkey", "redis", "dragonfly"]);

/**
 * Data services on `server` that a deploy starts first when waking a stopped app (feature 079,
 * T7908): enabled catalog services except cache-mode Valkey/Redis/Dragonfly, and (on `APP_SERVER`)
 * enabled companions mounting `storage.volumes`. Standbys are never started here: they start only
 * through `standbyStart`'s own safety rule.
 */
function stoppedDataServices(plan: DeployPlan, server: string = APP_SERVER): string[] {
  const services =
    server === APP_SERVER ? servicesOn(plan, APP_SERVER) : servicesRunningOn(plan, server);
  const names: string[] = [];
  for (const s of services) {
    if (CACHE_KINDS.has(s.kind) && !("mode" in s.options && s.options.mode === "queue")) continue;
    if (!names.includes(s.name)) names.push(s.name);
  }
  if (server === APP_SERVER) {
    for (const c of companionsOf(plan)) {
      if ((c.volumes?.length ?? 0) > 0 && !names.includes(c.name)) names.push(c.name);
    }
  }
  return names;
}

/**
 * POSIX sh lines that wake a stopped app ({@link STOPPED_MARKER}, feature 079 T7908): when the
 * marker exists, starts any data services on `server` (`docker compose start --wait ...`) before
 * the pre-release snapshot and release command, then removes the marker. One that can't start stops
 * no deploy here (#773), and the marker stays until {@link wokenLines}; with `required`, for a caller
 * that starts nothing again, it fails the script. Without the marker, nothing runs.
 */
export function wakeStoppedLines(
  plan: DeployPlan,
  server: string = APP_SERVER,
  o: { canary?: boolean; required?: boolean } = {},
): string[] {
  const data = stoppedDataServices(plan, server);
  const wakeBody =
    data.length === 0
      ? [`  rm -f ${STOPPED_MARKER}`]
      : [
          '  _wake_svcs=""',
          `  for _s in ${data.join(" ")}; do`,
          '    if [ -n "$(docker compose ps -aq "$_s" 2> /dev/null)" ]; then',
          '      _wake_svcs="${_wake_svcs:+$_wake_svcs }$_s"',
          "    fi",
          "  done",
          '  if [ -n "$_wake_svcs" ]; then',
          ...(o.required === true
            ? ["    docker compose start --wait $_wake_svcs", "  fi", `  rm -f ${STOPPED_MARKER}`]
            : [
                // One that can't start may be repaired by this deploy, which starts and checks each
                // again: the marker stays until then ({@link wokenLines}).
                `    if docker compose start --wait $_wake_svcs; then rm -f ${STOPPED_MARKER}; fi`,
                "  else",
                `    rm -f ${STOPPED_MARKER}`,
                "  fi",
              ]),
        ];
  if (o.canary === true) {
    return [
      'if [ "$MODE" = canary ]; then',
      `  if [ -f ${STOPPED_MARKER} ]; then`,
      `    echo ${shellQuote("::error::The app is stopped; run `opscrew start` before starting a canary rollout, so OpsCrew changed nothing.")}`,
      "    exit 1",
      "  fi",
      `elif [ -f ${STOPPED_MARKER} ]; then`,
      ...wakeBody,
      "fi",
    ];
  }
  if (data.length === 0) {
    return [`if [ -f ${STOPPED_MARKER} ]; then rm -f ${STOPPED_MARKER}; fi`];
  }
  return [`if [ -f ${STOPPED_MARKER} ]; then`, ...wakeBody, "fi"];
}

/** Whether a companion is among {@link stoppedDataServices} of the app's server. */
function wakesCompanion(plan: DeployPlan): boolean {
  return companionsOf(plan).some((companion) => (companion.volumes?.length ?? 0) > 0);
}

/**
 * The line after the deploy started what {@link wakeStoppedLines} starts on `server`, and found it
 * healthy: the app is no longer stopped, also when one of them couldn't start there. Companions start
 * after the services, so with one among them ({@link wakesCompanion}) it comes after those.
 */
function wokenLines(plan: DeployPlan, server: string = APP_SERVER): string[] {
  return stoppedDataServices(plan, server).length === 0 ? [] : [`rm -f ${STOPPED_MARKER}`];
}

/**
 * POSIX awk program that extracts candidate `from`, `to` and `at` fields from
 * {@link CONTROLLER_PAUSED_FILE} (JSON or `key=value` lines), one per line. Uses no `{n}` interval
 * expressions so `mawk`, `gawk`, BSD `awk` and BusyBox `awk` all parse it identically; every
 * extracted value is validated in shell before printing so secrets or arbitrary text can never leak.
 */
const PAUSE_SUMMARY_AWK = [
  "function pick(pat, s,   m) {",
  '  if (match(s, pat)) { m = substr(s, RSTART, RLENGTH); sub(/^"[^"]+"[ \\t\\r\\n]*:[ \\t\\r\\n]*"/, "", m); sub(/"$/, "", m); sub(/\\r$/, "", m); return m }',
  '  return ""',
  "}",
  '{ buf = buf "\\n" $0 }',
  "END {",
  '  f = pick("\\"(fromDigest|from)\\"[ \\t\\r\\n]*:[ \\t\\r\\n]*\\"[^\\"]+\\"", buf);',
  '  t = pick("\\"(toDigest|to)\\"[ \\t\\r\\n]*:[ \\t\\r\\n]*\\"[^\\"]+\\"", buf);',
  '  a = pick("\\"(pausedAt|at|since|time)\\"[ \\t\\r\\n]*:[ \\t\\r\\n]*\\"[^\\"]+\\"", buf);',
  '  if (f == "" && match(buf, /\\n(fromDigest|from)=[^\\n]+/)) { f = substr(buf, RSTART + 1, RLENGTH - 1); sub(/^[^=]+=/, "", f); sub(/\\r$/, "", f) }',
  '  if (t == "" && match(buf, /\\n(toDigest|to)=[^\\n]+/)) { t = substr(buf, RSTART + 1, RLENGTH - 1); sub(/^[^=]+=/, "", t); sub(/\\r$/, "", t) }',
  '  if (a == "" && match(buf, /\\n(pausedAt|at|since|time)=[^\\n]+/)) { a = substr(buf, RSTART + 1, RLENGTH - 1); sub(/^[^=]+=/, "", a); sub(/\\r$/, "", a) }',
  '  printf "%s\\n%s\\n%s\\n", f, t, a',
  "}",
].join(" ");

/**
 * The sh line that prints, while {@link CONTROLLER_PAUSED_FILE} is in the app's folder `dir`,
 * `paused` on the first line followed by at most 4 KiB of the marker file (captured into a
 * variable and strictly validated by {@link pausedRefusalLines}, never printed raw). Uses no
 * single quotes so it embeds safely inside SSH single-quoted commands.
 */
export function pausedProbe(dir: string): string {
  return `if [ -f ${dir}/${CONTROLLER_PAUSED_FILE} ]; then echo paused; dd if=${dir}/${CONTROLLER_PAUSED_FILE} bs=4096 count=1 2> /dev/null || true; fi`;
}

/**
 * The sh lines that print a plain-English refusal when {@link CONTROLLER_PAUSED_FILE} exists after
 * an automatic crash-loop rollback (ADR 0042 D7), reading only strictly validated digests and UTC
 * timestamps (never secrets, addresses, or arbitrary text), then exit 1.
 * - `source: { file }` reads directly from the marker file on disk (inside {@link switchCommands}).
 * - `source: { variable }` reads from a shell variable holding {@link pausedProbe}'s output (in
 *   early workflow and pipeline checks before any server mutation).
 * `o.say` is a command that runs before the exit (the `opscrew-deployed:` line).
 */
export function pausedRefusalLines(
  plan: DeployPlan,
  source: { file: string } | { variable: string },
  o: { ciAnnotation?: boolean; stderr?: boolean; say?: string | undefined } = {},
): string[] {
  const resumeCmd = `npx opscrew rollback${appFlag(plan)} --env ${environmentName(plan)} --resume`;
  const prefix = o.ciAnnotation === false ? "" : "::error::";
  const redir = o.stderr === true ? " >&2" : "";
  const readLines =
    "file" in source
      ? [
          `if [ -r ${source.file} ]; then`,
          `  _pause_vals="$(awk ${shellQuote(PAUSE_SUMMARY_AWK)} ${source.file} 2> /dev/null || true)"`,
          "  _pause_from=\"$(printf '%s\\n' \"$_pause_vals\" | sed -n '1p')\"",
          "  _pause_to=\"$(printf '%s\\n' \"$_pause_vals\" | sed -n '2p')\"",
          "  _pause_at=\"$(printf '%s\\n' \"$_pause_vals\" | sed -n '3p')\"",
          '  _pause_digest "$_pause_from" || _pause_from=""',
          '  _pause_digest "$_pause_to" || _pause_to=""',
          '  _pause_time "$_pause_at" || _pause_at=""',
          "fi",
        ]
      : [
          `_pause_raw="\${${source.variable}#paused}"`,
          `unset ${source.variable}`,
          `_pause_vals="$(printf '%s\\n' "$_pause_raw" | awk ${shellQuote(PAUSE_SUMMARY_AWK)} 2> /dev/null || true)"`,
          "unset _pause_raw",
          "_pause_from=\"$(printf '%s\\n' \"$_pause_vals\" | sed -n '1p')\"",
          "_pause_to=\"$(printf '%s\\n' \"$_pause_vals\" | sed -n '2p')\"",
          "_pause_at=\"$(printf '%s\\n' \"$_pause_vals\" | sed -n '3p')\"",
          "unset _pause_vals",
          '_pause_digest "$_pause_from" || _pause_from=""',
          '_pause_digest "$_pause_to" || _pause_to=""',
          '_pause_time "$_pause_at" || _pause_at=""',
        ];
  return [
    "_pause_digest() {",
    '  case "$1" in',
    '    "" | *[!A-Za-z0-9./:@_-]* | *@*@*) return 1 ;;',
    "    sha256:* | *@sha256:*) ;;",
    "    *) return 1 ;;",
    "  esac",
    '  _pd_hex="${1##*sha256:}"',
    '  case "$_pd_hex" in *[!0-9a-f]*) return 1 ;; esac',
    '  [ "${#_pd_hex}" -eq 64 ]',
    "}",
    "_pause_time() {",
    '  case "$1" in',
    "    [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]Z) return 0 ;;",
    "    [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9]*Z)",
    '      _pt_frac="${1#*.}"; _pt_frac="${_pt_frac%Z}"',
    '      case "$_pt_frac" in "" | *[!0-9]*) return 1 ;; *) return 0 ;; esac ;;',
    "    *) return 1 ;;",
    "  esac",
    "}",
    '_pause_from=""; _pause_to=""; _pause_at=""',
    ...readLines,
    '_pause_detail=""',
    'if [ -n "$_pause_from" ] && [ -n "$_pause_to" ]; then',
    '  _pause_detail="from $_pause_from to $_pause_to"',
    'elif [ -n "$_pause_to" ]; then',
    '  _pause_detail="to $_pause_to"',
    'elif [ -n "$_pause_from" ]; then',
    '  _pause_detail="from $_pause_from"',
    "fi",
    'if [ -n "$_pause_at" ]; then',
    '  _pause_detail="${_pause_detail:+$_pause_detail }at $_pause_at"',
    "fi",
    'if [ -n "$_pause_detail" ]; then _pause_detail=" ($_pause_detail)"; fi',
    `printf ${printfFormat(`${prefix}Deploys of ${plan.app.name} are paused after an automatic rollback%s, so OpsCrew refused this deploy and changed nothing. Inspect the crashing release, then run \`${resumeCmd}\` to resume deploys.`)} "$_pause_detail"${redir}`,
    ...(o.say === undefined ? [] : [o.say]),
    "exit 1",
  ];
}

/**
 * Refuses a non-rollback deploy before any mutation (even {@link START_OUTCOME}) while
 * {@link CONTROLLER_PAUSED_FILE} exists after an automatic crash-loop rollback (ADR 0042 D7).
 * Explicit rollbacks (`$2` = `rollback`) are allowed through so recovery is never blocked.
 * Reads only strictly validated digests and ISO-8601 timestamps from the marker, never secrets.
 */
function controllerPauseRefusal(plan: DeployPlan, o: ScriptOptions): string[] {
  if (o.preview === true) return [];
  return [
    `if [ "\${2:-deploy}" != rollback ] && [ -f ${CONTROLLER_PAUSED_FILE} ]; then`,
    ...pausedRefusalLines(
      plan,
      { file: CONTROLLER_PAUSED_FILE },
      { say: o.deployedLine ? sayNotDeployed(plan, NOT_DEPLOYED_REASONS.paused) : undefined },
    ).map((line) => `  ${line}`),
    "fi",
  ];
}

/**
 * POSIX sh lines that compute `_rel_set` (`"<64hex>"` or `null`) as the SHA-256 of the app's
 * present settings files (`app.env`, `release.db.env`, `worker.db.env`) in fixed order (Feature 115
 * D4). Fails closed to `null` if any file is a symlink, missing, or unreadable; never prints any
 * file contents or hash.
 */
function settingsHashLines(): string[] {
  return [
    "  _rel_set=null",
    '  _rel_set_list="$(',
    "    for _sf in app.env release.db.env worker.db.env; do",
    '      if [ -L "$_sf" ]; then exit 2; fi',
    '      if [ -f "$_sf" ]; then',
    '        _sf_h=""',
    "        if command -v sha256sum > /dev/null 2>&1; then",
    '          _sf_h="$(sha256sum < "$_sf" | cut -c 1-64)"',
    "        elif command -v shasum > /dev/null 2>&1; then",
    '          _sf_h="$(shasum -a 256 < "$_sf" | cut -c 1-64)"',
    "        fi",
    '        case "$_sf_h" in "" | *[!0-9a-f]*) exit 2 ;; esac',
    '        [ "${#_sf_h}" -eq 64 ] || exit 2',
    '        printf \'%s:%s\\n\' "$_sf" "$_sf_h"',
    "      fi",
    "    done",
    '  )" || _rel_set_list=""',
    '  if [ -n "$_rel_set_list" ]; then',
    '    _rel_set_hex=""',
    "    if command -v sha256sum > /dev/null 2>&1; then",
    '      _rel_set_hex="$(printf \'%s\\n\' "$_rel_set_list" | sha256sum | cut -c 1-64)"',
    "    elif command -v shasum > /dev/null 2>&1; then",
    '      _rel_set_hex="$(printf \'%s\\n\' "$_rel_set_list" | shasum -a 256 | cut -c 1-64)"',
    "    fi",
    '    case "$_rel_set_hex" in',
    '      "" | *[!0-9a-f]*) ;;',
    '      *) if [ "${#_rel_set_hex}" -eq 64 ]; then _rel_set="\\"$_rel_set_hex\\""; fi ;;',
    "    esac",
    "  fi",
  ];
}

/**
 * Atomically writes {@link RELEASE_RECORD} (preserving any prior record as
 * {@link PREVIOUS_RELEASE_RECORD}) once the switch and process checks finish (ADR 0042 D7).
 * Computes `migrationRecord` as the 64-char lowercase SHA-256 hex digest of `.schema/<hex>`
 * contents when present (or `null`), matching `ReleaseSchemaMarkersSchema`. When
 * `includeSettingsHash` is true (multi-server apps, Feature 115 D4), also writes `settingsHash`
 * without ever printing it; single-server plans omit it so they render byte-identically (SC-11504).
 * Skips writing if `date` does not produce a valid UTC timestamp and positive epoch seconds (fail closed).
 */
function writeReleaseRecord(
  plan: DeployPlan,
  o: ScriptOptions,
  options: { includeSettingsHash?: boolean } = {},
): string[] {
  if (o.preview === true) return [];
  const withSettings = options.includeSettingsHash === true;
  return [
    "_rel_now=\"$(date -u '+%Y-%m-%dT%H:%M:%SZ %s' 2> /dev/null || true)\"",
    '_rel_at="${_rel_now% *}"',
    '_rel_sec="${_rel_now#* }"',
    'case "$_rel_at" in [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]Z) ;; *) _rel_sec=0 ;; esac',
    'case "$_rel_sec" in "" | *[!0-9]*) _rel_sec=0 ;; esac',
    'if [ "$_rel_sec" -gt 0 ]; then',
    '  _rel_ms="${_rel_sec}000"',
    '  _rel_digest="$(printf \'%s\' "$APP_IMAGE" | tr -d \'"\\134\\012\\015\')"',
    "  _rel_mig=null",
    `  case "$APP_IMAGE" in ${versionedImage(plan)})`,
    `    _rel_schema="${SCHEMA_DIR}/${versionHex(plan, "APP_IMAGE")}"`,
    '    if [ -f "$_rel_schema" ]; then',
    '      _rel_mig_hex=""',
    "      if command -v sha256sum > /dev/null 2>&1; then",
    '        _rel_mig_hex="$(sha256sum < "$_rel_schema" | cut -c 1-64)"',
    "      elif command -v shasum > /dev/null 2>&1; then",
    '        _rel_mig_hex="$(shasum -a 256 < "$_rel_schema" | cut -c 1-64)"',
    "      fi",
    '      case "$_rel_mig_hex" in',
    '        "" | *[!0-9a-f]*) ;;',
    '        *) if [ "${#_rel_mig_hex}" -eq 64 ]; then _rel_mig="\\"$_rel_mig_hex\\""; fi ;;',
    "      esac",
    "    fi ;;",
    "  esac",
    ...(withSettings ? settingsHashLines() : []),
    `  if [ -f ${RELEASE_RECORD} ]; then (umask 077; cat ${RELEASE_RECORD} > ${PREVIOUS_RELEASE_RECORD}.new && mv -f ${PREVIOUS_RELEASE_RECORD}.new ${PREVIOUS_RELEASE_RECORD}); fi`,
    withSettings
      ? `  (umask 077; printf '{"digest":"%s","finishedAt":"%s","finishedAtMs":%s,"outcome":"finished","releaseCommandRan":%s,"migrationRecord":%s,"settingsHash":%s}\\n' "$_rel_digest" "$_rel_at" "$_rel_ms" "$_release_ran" "$_rel_mig" "$_rel_set" > ${RELEASE_RECORD}.new && mv -f ${RELEASE_RECORD}.new ${RELEASE_RECORD})`
      : `  (umask 077; printf '{"digest":"%s","finishedAt":"%s","finishedAtMs":%s,"outcome":"finished","releaseCommandRan":%s,"migrationRecord":%s}\\n' "$_rel_digest" "$_rel_at" "$_rel_ms" "$_release_ran" "$_rel_mig" > ${RELEASE_RECORD}.new && mv -f ${RELEASE_RECORD}.new ${RELEASE_RECORD})`,
    "fi",
  ];
}

/**
 * Removes older unused images of this app's own repository on the server after a successful switch
 * (#341): builds a keep set of image IDs from `$APP_IMAGE` and every app folder's `.env` and
 * `.env.previous` on the server (parent apps dir) so environments sharing a server never delete
 * each other's running or rollback images. Lists only the app's repository by image ID
 * (`docker images --no-trunc --format '{{.ID}}' <repo> | sort -u`), calls `docker rmi` without
 * `-f` (which also refuses any image tagged in another repository or used by a container), and
 * prints a warning instead of failing the deploy if any removal fails. Where the app's user
 * releases it (123) it also keeps the last released image of another commit than the running one: no
 * registry has it, and after the same commit was released twice no `.env.previous` names it.
 */
export function pruneAppImagesCommands(plan?: Pick<DeployPlan, "environment">): string[] {
  const label = (image: string) =>
    `"$(docker image inspect --format '{{index .Config.Labels "${COMMIT_LABEL}"}}' ${image} 2> /dev/null || true)"`;
  const keepOtherCommit = [
    `  _cur_commit=${label('"$APP_IMAGE"')}`,
    "  # Never one that failed or never started: the list has the images that were released, the last first.",
    `  for _img_id in $(cat ${RELEASED_IMAGES} 2> /dev/null || true); do`,
    `    _img_commit=${label('"$_img_id"')}`,
    '    if [ -n "$_img_commit" ] && [ "$_img_commit" != "$_cur_commit" ]; then _keep_ids="${_keep_ids}${_img_id} "; break; fi',
    "  done",
  ];
  return [
    '_img_repo="${APP_IMAGE%%@*}"',
    'case "${_img_repo##*/}" in *:*) _img_repo="${_img_repo%:*}" ;; esac',
    'if [ -n "$_img_repo" ]; then',
    '  _keep_ids=" "',
    '  _cur_id="$(docker image inspect --format \'{{.Id}}\' "$APP_IMAGE" 2> /dev/null || true)"',
    '  if [ -n "$_cur_id" ]; then _keep_ids="${_keep_ids}${_cur_id} "; fi',
    "  for _env_file in ../*/.env ../*/.env.previous; do",
    '    [ -f "$_env_file" ] || continue',
    '    _ref="$(sed -n \'s/^APP_IMAGE=//p\' "$_env_file" 2> /dev/null | head -n 1 || true)"',
    '    [ -n "$_ref" ] || continue',
    '    _ref_repo="${_ref%%@*}"',
    '    case "${_ref_repo##*/}" in *:*) _ref_repo="${_ref_repo%:*}" ;; esac',
    '    [ "$_ref_repo" = "$_img_repo" ] || continue',
    '    _ref_id="$(docker image inspect --format \'{{.Id}}\' "$_ref" 2> /dev/null || true)"',
    '    if [ -n "$_ref_id" ]; then _keep_ids="${_keep_ids}${_ref_id} "; fi',
    "  done",
    ...(plan !== undefined && releasedByUser(plan) ? keepOtherCommit : []),
    "  _prune_failed=0",
    '  _old_ids="$(docker images --no-trunc --format \'{{.ID}}\' "$_img_repo" 2> /dev/null | sort -u || true)"',
    "  for _img_id in $_old_ids; do",
    '    [ -n "$_img_id" ] || continue',
    '    case "$_keep_ids" in *" $_img_id "*) continue ;; esac',
    '    if ! docker rmi "$_img_id" > /dev/null 2>&1; then _prune_failed=1; fi',
    "  done",
    '  if [ "$_prune_failed" -ne 0 ]; then',
    '    echo "::warning::Could not remove one or more old images of $_img_repo (they may still be used by another container on this server)."',
    "  fi",
    "fi",
  ];
}

/** {@link pruneAppImagesCommands}, then the decrypted files of the versions whose image went (127). */
function pruneVersions(plan: DeployPlan): string[] {
  return [...pruneAppImagesCommands(plan), ...forgetFilesCommands(plan)];
}

/**
 * Restores {@link PREVIOUS_RELEASE_RECORD} back to {@link RELEASE_RECORD} during a workflow
 * rollback only when {@link RELEASE_RECORD} already recorded the failed image `$1`.
 */
function restoreReleaseRecord(o: ScriptOptions): string[] {
  if (o.preview === true) return [];
  return [
    `if [ -f ${PREVIOUS_RELEASE_RECORD} ] && grep -qF "\\"digest\\":\\"$1\\"" ${RELEASE_RECORD} 2> /dev/null; then mv -f ${PREVIOUS_RELEASE_RECORD} ${RELEASE_RECORD}; fi`,
  ];
}

/**
 * printf's format (`%s`: the Compose service) for a container whose program the kernel refused
 * to start: a binary with a file capability (FrankenPHP's and Caddy's) under the hardening every
 * app container runs with, and how to drop the capability in the image.
 */
const CAPABILITY_REFUSED =
  "::error::The %s container could not start its program (\"operation not permitted\" in its log). Its image's binary most likely carries a file capability, as FrankenPHP's and Caddy's do (cap_net_bind_service), and OpsCrew runs the app's containers with every capability dropped (cap_drop: ALL) and no-new-privileges, under which the kernel refuses to start such a binary. Drop the capability in your Dockerfile after the FROM line, with setcap -r <binary> where the image has setcap, or by copying the binary over itself (cp <binary> /tmp/copy && mv /tmp/copy <binary>); have the app listen on a port above 1024, and push again.";

/**
 * `keep_failed <service> <container> <why>`: writes the container's last lines (both streams, with
 * Docker's timestamps) to `<service>.log` in {@link FAILED_DEPLOY_DIR}, then `about` for this run's
 * image (`$RUN_IMAGE`), readable by the deploy user only (umask 077, as `release.log`). The first
 * lines a run keeps clear what an earlier run kept, of any image; then {@link START_OUTCOME} says
 * `kept`. When the lines show the container's program refused at exec ("operation not
 * permitted"), it says why ({@link CAPABILITY_REFUSED}); the lines themselves stay on the server.
 * It never fails the script: keeping the lines changes nothing in what the deploy or the rollback
 * does.
 */
function keepFailed(plan: DeployPlan): string[] {
  const dir = `${appFolder(plan)}/${FAILED_DEPLOY_DIR}`;
  return [
    "keep_failed() {",
    "  (",
    "    umask 077",
    `    grep -qxF kept ${START_OUTCOME} 2> /dev/null || rm -rf ${dir}`,
    `    mkdir -p ${dir}`,
    `    docker logs --timestamps --tail ${FAILED_LINES} "$2" > ${dir}/"$1".log 2>&1`,
    `    if grep -qi 'exec.*operation not permitted' ${dir}/"$1".log; then printf ${printfFormat(CAPABILITY_REFUSED)} "$1"; fi`,
    `    printf 'image=%s\\ntime=%s\\nfailed=%s\\n' "$RUN_IMAGE" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$3" > ${dir}/about`,
    `    echo kept > ${START_OUTCOME}`,
    "  ) || true",
    "}",
  ];
}

/**
 * `opscrew logs --failed` for the plan's app and environment ({@link opscrew}), with
 * `--service <service>` when given.
 */
function failedLogs(plan: DeployPlan, service?: string): string {
  return opscrew(plan, `logs --failed${service === undefined ? "" : ` --service ${service}`}`);
}

/** How long kamal-proxy waits for the new copy to pass its health check. */
const DEPLOY_TIMEOUT_SECONDS = 60;

/**
 * How long kamal-proxy waits for the plan's new copy to pass its health check:
 * `deploy.healthTimeoutSeconds`, else on a PHP runtime {@link PHP_DEPLOY_TIMEOUT_SECONDS}, which
 * covers its boot's cache warm-up, else {@link DEPLOY_TIMEOUT_SECONDS}.
 */
function deployTimeoutSeconds(plan: DeployPlan): number {
  const { healthTimeoutSeconds } = plan.deploy;
  if (healthTimeoutSeconds !== undefined) return healthTimeoutSeconds;
  return phpRuntimeOf(plan) === undefined ? DEPLOY_TIMEOUT_SECONDS : PHP_DEPLOY_TIMEOUT_SECONDS;
}

/**
 * `kamal-proxy deploy`'s flags after its target and hosts: the app's health route (`what` names
 * the step for a plan without one), the timeouts, and a PHP runtime's own flags
 * ({@link phpKamalProxyFlags}), a Python runtime's ({@link pythonKamalProxyFlags}), a Ruby
 * runtime's ({@link rubyKamalProxyFlags}) or a JavaScript runtime's ({@link jsKamalProxyFlags}). The
 * drain is {@link drainSecondsOf}; a PHP runtime's request timeout raises {@link TARGET_TIMEOUT_SECONDS}
 * when it is longer.
 */
function deployOptions(plan: DeployPlan, what?: string): string {
  const target = Math.max(TARGET_TIMEOUT_SECONDS, phpRequestTimeoutSeconds(plan) ?? 0);
  return `--health-check-path ${shellQuote(healthPath(plan, what))} --deploy-timeout ${deployTimeoutSeconds(plan)}s --drain-timeout ${drainSecondsOf(plan)}s --target-timeout ${target}s${phpKamalProxyFlags(plan)}${pythonKamalProxyFlags(plan)}${rubyKamalProxyFlags(plan)}${elixirKamalProxyFlags(plan)}${compiledKamalProxyFlags(plan)}${jsKamalProxyFlags(plan)}`;
}

const BUILDER_LABEL: Record<ImageBuilder, string> = {
  "generated-dockerfile": "the Dockerfile OpsCrew generates",
  "own-dockerfile": "your own Dockerfile",
  buildpacks: "Buildpacks",
  railpack: "Railpack",
};

/**
 * How a changed builder reaches the workflow: design checks it, adapt and provision follow, each
 * with a further app's `--app <key>` ({@link appFlag}).
 */
function rerun(plan: DeployPlan): string {
  const app = appFlag(plan);
  return `run opscrew design${app}, opscrew adapt${app} and opscrew provision${app}`;
}

/**
 * The failed-deploy hint (FR-1206): which builder made the image and its `opscrew/plan.yaml` line,
 * and, when design recorded another automatic choice (`app.build.automatic`), that builder and the
 * settings that switch to it: the builder with `app.build.chosen: user`, as design keeps a builder
 * only when it is the user's choice.
 */
function builderHint(plan: DeployPlan): string {
  const build = plan.app.build;
  if (build === undefined) {
    return `It was built from ${plan.app.dockerfile}; to let OpsCrew choose a builder, ${rerun(plan)}.`;
  }
  const { builder, automatic } = build;
  const line = `(app.build.builder: ${builder} in ${planFilePath(plan)})`;
  if (automatic === builder) {
    return `It was built with ${BUILDER_LABEL[builder]}, the builder OpsCrew chooses for this app ${line}.`;
  }
  const built = `It was built with ${BUILDER_LABEL[builder]} ${line}.`;
  if (automatic === undefined) return built;
  return `${built} OpsCrew would choose ${BUILDER_LABEL[automatic]}: set app.build.builder: ${automatic} and app.build.chosen: user in ${planFilePath(plan)}, then ${rerun(plan)}.`;
}

/**
 * The services a deploy starts when they are not running, and never restarts unless their own
 * configuration changed: the plan's enabled services on the app's server by name, after the
 * one-shot containers that set their host kernel settings (named here, since `--no-deps` starts no
 * dependency), then each PostgreSQL's pooler (050).
 */
export function steadyServices(plan: DeployPlan, server: string = APP_SERVER): string[] {
  const services =
    server === APP_SERVER ? servicesOn(plan, APP_SERVER) : servicesRunningOn(plan, server);
  return [
    ...hostSettingsServices(plan, server),
    ...services.map((service) => service.name),
    ...services.filter(postgresPooler).map(poolerName),
  ];
}

/** Where the output of a failed one-time setup step stays on the server, as {@link releaseLog}. */
function initLog(plan: DeployPlan): string {
  return `${appFolder(plan)}/init.log`;
}

/**
 * A step of a service's one-time setup, from the catalog (for example MongoDB's replica set):
 * `run` executes in the running `service` only when `check` fails there, so a deploy skips the
 * steps an earlier one did. Both are argument lists for `docker compose exec`, which needs no
 * shell in the image.
 */
export interface ServiceInitStep {
  /** The Compose service, started by the deploy just before. */
  service: string;
  /** Exits 0 when the step is already done. */
  check: readonly string[];
  run: readonly string[];
  /**
   * On a Docker Swarm, where the steps run in a container beside the service: exits 0 once the
   * service answers there with the version this image has.
   */
  ready?: readonly string[];
}

/** `words` in the running `service`, without a TTY and with no stdin (the script arrives on it). */
function exec(service: string, words: readonly string[]): string {
  return `docker compose exec -T ${service} ${words.map(shellQuote).join(" ")} < /dev/null`;
}

/** Shown when a setup step fails; names the service only. */
function initFailed(plan: DeployPlan, service: string, log: string, server: string): string {
  const where =
    server === APP_SERVER
      ? `on the server in ${log} (it can quote a key, so it is not printed here; ${runbookFilePath(plan)} has the SSH command)`
      : `on the server ${server} in ${log} (it can quote a key, so it is not printed here)`;
  return `::error::The one-time setup of the ${service} service failed, so the new version was not started and the previous version keeps serving. The step's output stays ${where}: fix the cause and push again. The steps already done are skipped.`;
}

/**
 * The one-time setup steps in order on `server` (the app's or an extra one, which the failure
 * message names), each run only when its check fails; a failure stops here.
 */
function serviceInit(
  plan: DeployPlan,
  steps: readonly ServiceInitStep[],
  log: string,
  server: string = APP_SERVER,
): string[] {
  return steps.flatMap(({ service, check, run }) => [
    `if ! ${exec(service, check)} > /dev/null 2>&1; then`,
    `  if ! (umask 077; ${exec(service, run)} > ${log} 2>&1); then`,
    `    echo ${shellMessage(initFailed(plan, service, log, server))}`,
    "    exit 1",
    "  fi",
    "fi",
  ]);
}

/** How long every worker and cron container must keep running after the deploy starts it. */
const PROCESS_CHECK_SECONDS = 30;

/**
 * printf's format for a worker that stopped: `%s` is its Compose service, twice. It points to the
 * worker's kept lines, since after the switch back its Compose logs are the previous version's.
 * `stays`: nothing switches back ({@link leaveProcesses}); `hasPrevious`: false on a first deploy,
 * where there is no previous version to restore.
 */
function processFailed(plan: DeployPlan, stays = false, hasPrevious = true): string {
  const subject =
    webProcessOf(plan) === undefined ? "the app and the workers" : "the web and the workers";
  const next = stays
    ? "so the deploy failed. Read its last lines"
    : hasPrevious
      ? `so the deploy failed and OpsCrew puts ${subject} back on the previous version, if there is one. Read its last lines, from before OpsCrew put the previous version back,`
      : "so the deploy failed, and there is no previous version to restore (first deploy). Read its last lines";
  return `::error::The %s container did not keep running for ${PROCESS_CHECK_SECONDS} seconds after it started with the new version, ${next} with \`${failedLogs(plan, "%s")}\`, then fix its command (processes in ${planFilePath(plan)}) or the app, and push again.\\n`;
}

/**
 * Where the start script records, before the switch, which of the workers and cron had a running
 * container (one service per line), so the rollback restarts only those.
 */
export const PREVIOUS_PROCESSES = ".processes.previous";

/** Beside {@link PREVIOUS_PROCESSES}: the workers the controller had stopped then (feature 100). */
const IDLE_PROCESSES = ".processes.idle";

/**
 * Writes {@link PREVIOUS_PROCESSES} for `services`; nothing without them. With `scaled`, one the
 * controller stopped goes to {@link IDLE_PROCESSES} instead, though its container may still be
 * finishing a job ({@link idleWorkerFunctions}).
 */
export function recordProcesses(services: readonly string[], scaled = false): string[] {
  if (services.length === 0) return [];
  return [
    ...(scaled ? [`: > ${IDLE_PROCESSES}`] : []),
    `for service in ${services.join(" ")}; do`,
    ...(scaled
      ? [`  if idle_worker "$service"; then echo "$service" >> ${IDLE_PROCESSES}; continue; fi`]
      : []),
    '  if [ -n "$(docker compose ps -q "$service")" ]; then echo "$service"; fi',
    `done > ${PREVIOUS_PROCESSES}.new`,
    `mv -f ${PREVIOUS_PROCESSES}.new ${PREVIOUS_PROCESSES}`,
  ];
}

/** `closed` while `opscrew maintenance on` keeps the app closed (`test`), `open` otherwise. */
function whileClosed(
  closed: readonly string[],
  open: readonly string[],
  test = closedTest(),
): string[] {
  return [
    `if ${test}; then`,
    ...closed.map((line) => `  ${line}`),
    "else",
    ...open.map((line) => `  ${line}`),
    "fi",
  ];
}

/**
 * The rollback's workers and cron: those in {@link PREVIOUS_PROCESSES} start again on
 * `$APP_IMAGE`, the others stop, so a service this deploy added never runs on the old image. With
 * `scaled` ({@link idleWorkerFunctions}), a worker the controller stopped gets its container
 * created on `$APP_IMAGE` and not started, and one it started since the deploy goes back too. With
 * `closes` ({@link canClose}), all of them are only created while the app is closed.
 */
function restoreProcesses(
  services: readonly string[],
  scaled = false,
  closes = false,
  /** They stopped before the switch back: {@link STOPPED_PROCESSES} says what ran until then. */
  stoppedFirst = false,
): string[] {
  if (services.length === 0) return [];
  // In `processes_back`, which has {@link QUIETLY}.
  const quiet = stoppedFirst ? "quietly " : "";
  if (closes) {
    return whileClosed(
      [`${quiet}docker compose up --no-start --no-deps ${services.join(" ")}`],
      restoreProcesses(services, scaled, false, stoppedFirst),
    );
  }
  const ran = stoppedFirst
    ? `grep -qxF "$service" ${STOPPED_PROCESSES}`
    : '[ -n "$(docker compose ps -q "$service")" ]';
  return [
    'up=""',
    'stop=""',
    `for service in ${services.join(" ")}; do`,
    ...(scaled
      ? [
          `  if idle_worker "$service"; then ${quiet}park_worker "$service"; continue; fi`,
          `  if grep -qxF "$service" ${IDLE_PROCESSES} 2> /dev/null; then`,
          `    if ${ran}; then up="$up $service"; else ${quiet}park_worker "$service"; fi`,
          "    continue",
          "  fi",
        ]
      : []),
    `  if grep -qxF "$service" ${PREVIOUS_PROCESSES} 2> /dev/null; then up="$up $service"; else stop="$stop $service"; fi`,
    "done",
    ...(stoppedFirst
      ? [
          'if [ -n "$up" ] && ! quietly docker compose up -d --no-deps $up; then',
          // Once is enough: the EXIT trap doesn't try again, and the next deploy does.
          "  _processes=later",
          `  (echo ${shellQuote(PROCESSES_LEFT)}) >&2 || true`,
          "  return 1",
          "fi",
        ]
      : ['if [ -n "$up" ]; then docker compose up -d --no-deps $up; fi']),
    `if [ -n "$stop" ]; then ${quiet}docker compose stop $stop; fi`,
  ];
}

/**
 * Starts `services` (the workers and cron) on `$APP_IMAGE`; Compose recreates only those whose
 * image or settings changed. Then each container must stay running, with the restart count it
 * started with, for {@link PROCESS_CHECK_SECONDS}; otherwise the `failed` lines run for the first
 * that did not (`$service`, its container `$id`: they say why) and the script exits 1. With
 * `scaled` ({@link idleWorkerFunctions}), a worker the controller stopped gets its container
 * created on `$APP_IMAGE` and not started. With `closes` ({@link canClose}), so do all of them while
 * `opscrew maintenance on` keeps the app closed; with `moves` also while a move from a cloud keeps
 * them stopped until its switch ({@link besideHeldTest}).
 */
export function startProcesses(
  services: readonly string[],
  failed: readonly string[],
  scaled = false,
  closes = false,
  moves = false,
): string[] {
  if (services.length === 0) return [];
  if (closes) {
    return whileClosed(
      [`docker compose up --no-start --no-deps ${services.join(" ")}`],
      startProcesses(services, failed, scaled),
      moves ? `${closedTest()} || ${besideHeldTest()}` : closedTest(),
    );
  }
  if (scaled) {
    const each = ["for service in $running; do", '  for id in $(worker_ids "$service"); do'];
    return [
      'running=""',
      `for service in ${services.join(" ")}; do`,
      '  if idle_worker "$service"; then park_worker "$service"; else running="$running $service"; fi',
      "done",
      'if [ -n "$running" ]; then',
      ...["docker compose up -d --no-deps $running", ...watched(each, failed)].map(
        (line) => `  ${line}`,
      ),
      "fi",
    ];
  }
  const each = [
    `for service in ${services.join(" ")}; do`,
    '  for id in $(docker compose ps -aq "$service"); do',
  ];
  return [`docker compose up -d --no-deps ${services.join(" ")}`, ...watched(each, failed)];
}

/** {@link startProcesses}'s check of the containers the `each` loops go through. */
function watched(each: readonly string[], failed: readonly string[]): string[] {
  return [
    'started=""',
    ...each,
    `    started="$started $id=running:$(docker inspect --format '{{.RestartCount}}' "$id")"`,
    "  done",
    "done",
    `sleep ${PROCESS_CHECK_SECONDS}`,
    ...each,
    `    now="$id=$(docker inspect --format '{{.State.Status}}:{{.RestartCount}}' "$id")"`,
    '    case " $started " in *" $now "*) continue ;; esac',
    ...failed.map((line) => `    ${line}`),
    "    exit 1",
    "  done",
    "done",
  ];
}

/**
 * Beside {@link PREVIOUS_PROCESSES}, only while the switch of an app with `app.single` has its
 * workers and cron stopped ({@link stopsProcessesFirst}): those that ran, one service per line. It is
 * there before they stop and goes once they, or the new version's, run again, so whatever ends a
 * script in between, the rollback script or the next deploy starts them.
 */
const STOPPED_PROCESSES = ".processes.stopped";

/**
 * Whether the workers and cron stop before the web's switch and start after it (#623): with
 * `app.single` the web may upgrade its own files and tables when it starts, which nothing of
 * another version may use meanwhile.
 */
function stopsProcessesFirst(plan: DeployPlan): boolean {
  return plan.app.single === true && processServices(plan).length > 0;
}

/** What the EXIT trap runs for {@link stopsProcessesFirst}: whatever fails, the trap goes on. */
const PROCESSES_BACK = "processes_back || true";

/** The signals that end a script through its EXIT trap, which dash skips for one it doesn't trap. */
const EXIT_ON_SIGNALS = (
  [
    ["HUP", 129],
    ["INT", 130],
    ["PIPE", 141],
    ["TERM", 143],
  ] as const
).map(([signal, code]) => `trap 'exit ${code}' ${signal}`);

/** The line in {@link STOPPED_PROCESSES} from the switch on. No service has such a name. */
const WEB_SWITCHED = "#switched";

/** The start script's line right before the switch point ({@link WEB_SWITCHED}). */
const MARK_SWITCH = `if [ -f ${STOPPED_PROCESSES} ]; then echo ${shellQuote(WEB_SWITCHED)} >> ${STOPPED_PROCESSES}; fi`;

/**
 * The sh function `quietly <command>`: runs it with its output kept in a variable, and only then
 * prints that, in a subshell. When the SSH connection of a cancelled job is gone, the script's
 * output is a pipe nobody reads: the first write to it ends whatever writes, Docker Compose before
 * it starts anything and this shell in the middle of its EXIT trap. So nothing `processes_back`
 * runs writes to the script's own output, and what it says ends only a subshell.
 */
const QUIETLY = [
  "quietly() {",
  "  _rc=0",
  '  _said="$("$@" 2>&1)" || _rc=$?',
  `  if [ -n "$_said" ]; then (printf '%s\\n' "$_said") >&2 || true; fi`,
  '  return "$_rc"',
  "}",
];

/** Printed when the workers and cron of {@link STOPPED_PROCESSES} could not start; the file stays. */
const PROCESSES_LEFT =
  "::warning::The workers and cron that OpsCrew stopped for the switch did not start again. Run the deploy again, which starts them.";

/**
 * The start script's line right after the switch point: the web is no longer the old one, so the
 * rollback script brings the old web back first and the workers and cron after it. Where none runs
 * after a failure, this script starts them itself, on the version `.env` names: in the crash-loop
 * controller's rollback, and in every run of a pipeline without that step (`stays`).
 */
function leaveProcesses(stays: boolean): string {
  return stays
    ? "_processes=stay"
    : `if [ "\${OPSCREW_CONTROLLER_ROLLBACK:-}" != 1 ]; then _processes=later; fi`;
}

/**
 * What a script without a rollback step says of the web after a failure from the switch on: the
 * earlier version is gone, and nothing brings it back.
 */
function webAfterFailure(plan: DeployPlan): string[] {
  const back = `Fix the cause and push again, or start the rollback pipeline with the digest of the image your registry tags opscrew-${environmentName(plan)}, the last one that deployed.`;
  const { name } = plan.app;
  return [
    'if [ -n "$(docker compose ps -q app)" ]; then',
    `  echo ${shellQuote(`::warning::The switch to the new version of ${name} did not finish, and OpsCrew does not put the earlier version back on this CI host. The web process runs and stays as it is. ${back}`)}`,
    "else",
    `  echo ${shellQuote(`::error::${name} is down: its web process does not run, and OpsCrew does not put the earlier version back on this CI host. ${back}`)}`,
    "fi",
  ];
}

/**
 * The sh function `processes_back`: starts those of {@link STOPPED_PROCESSES} again, unless the app
 * is closed for maintenance, when they stay stopped. Before the switch these are the same
 * containers; from then on they get the version `.env` names, as the web. `$_processes` can say
 * otherwise: `later` leaves them to the rollback script, `stay` also says what became of the web
 * ({@link webAfterFailure}), and `restore` runs `restore`, the rollback script's lines for the
 * version it goes back to. The file goes only once they run. A script whose connection is lost ends
 * here too, so everything runs before anything is printed ({@link QUIETLY}).
 */
function processesBack(
  plan: DeployPlan,
  closes: boolean,
  o: { restore?: readonly string[]; stays?: boolean } = {},
): string[] {
  return [
    ...QUIETLY,
    "_processes=start",
    "processes_back() {",
    `  if [ ! -f ${STOPPED_PROCESSES} ] || [ "$_processes" = later ]; then return 0; fi`,
    ...(o.restore === undefined
      ? []
      : [
          '  if [ "$_processes" = restore ]; then',
          ...o.restore.map((line) => `    ${line}`),
          `    rm -f ${STOPPED_PROCESSES}`,
          "    return 0",
          "  fi",
        ]),
    ...(closes ? [`  if ${closedTest()}; then rm -f ${STOPPED_PROCESSES}; return 0; fi`] : []),
    // Cut off in the middle, some of them still run and only end now: they'd stop after the start.
    `  if [ -n "\${_stopping:-}" ]; then quietly docker compose stop ${processServices(plan).join(" ")} || true; fi`,
    '  _back=""',
    `  for service in ${processServices(plan).join(" ")}; do`,
    `    if grep -qxF "$service" ${STOPPED_PROCESSES}; then _back="$_back $service"; fi`,
    "  done",
    '  if [ -n "$_back" ]; then',
    `    if grep -qxF ${shellQuote(WEB_SWITCHED)} ${STOPPED_PROCESSES}; then`,
    `      _back="env APP_IMAGE=$(sed -n 's/^APP_IMAGE=//p' .env) docker compose up -d --no-deps$_back"`,
    "    else",
    '      _back="docker compose start$_back"',
    "    fi",
    "    if quietly $_back; then",
    `      rm -f ${STOPPED_PROCESSES}`,
    ...(o.stays === true
      ? [
          '      if [ "$_processes" = stay ]; then (echo "The workers and cron that ran before run again, on the new version.") >&2 || true; fi',
        ]
      : []),
    "    else",
    `      (echo ${shellQuote(PROCESSES_LEFT)}) >&2 || true`,
    "    fi",
    "  else",
    `    rm -f ${STOPPED_PROCESSES}`,
    "  fi",
    ...(o.stays === true
      ? [
          '  if [ "$_processes" = stay ]; then',
          "    (",
          ...webAfterFailure(plan).map((line) => `      ${line}`),
          "    ) >&2 || true",
          "  fi",
        ]
      : []),
    "}",
  ];
}

/**
 * The start script's first lines for {@link stopsProcessesFirst}: what a run that was cut off left
 * stopped starts again, since this deploy may fail before its own switch. Not beside a web that
 * doesn't run, such as one the user stopped since: the record then says nothing any more.
 */
const START_LEFT_PROCESSES = [
  `if [ -f ${STOPPED_PROCESSES} ]; then`,
  '  _web="$(docker compose ps -q app)"',
  '  if [ -n "$_web" ]; then',
  "    processes_back",
  `    if [ ! -f ${STOPPED_PROCESSES} ]; then echo ${shellQuote("An earlier deploy was cut off while the workers and cron were stopped, so OpsCrew started them again first.")}; fi`,
  "  else",
  `    rm -f ${STOPPED_PROCESSES}`,
  "  fi",
  "fi",
];

/**
 * The lines right before the switch that stop the workers and cron ({@link stopsProcessesFirst}),
 * each with its usual time to finish a job. From here on, any end of the script runs `onExit`, which
 * has {@link PROCESSES_BACK}. `$_stopping` says there that the stop was cut off.
 */
function stopProcesses(
  plan: DeployPlan,
  onExit: readonly string[],
  record: readonly string[] = [
    `cat ${PREVIOUS_PROCESSES} > ${STOPPED_PROCESSES} 2> /dev/null || true`,
  ],
): string[] {
  return [
    ...record,
    `trap '${onExit.join("; ")}' EXIT`,
    ...EXIT_ON_SIGNALS,
    // Docker Compose says nothing until they stopped. A lost connection may end the script here.
    `echo ${shellQuote(`The workers and cron stop now. Each gets its usual time to finish a job, so this takes up to ${processStopSeconds(plan)} seconds.`)} >&2`,
    "_stopping=1",
    `quietly docker compose stop ${processServices(plan).join(" ")}`,
    "_stopping=",
    // The last write before the switch: with the connection gone it ends the script here, and the
    // same containers start again.
    `echo ${shellQuote("The workers and cron stopped, so the web process can be replaced.")} >&2`,
  ];
}

/**
 * {@link stopProcesses}'s record in the rollback script. This run's switch has begun, so the web
 * isn't the old one and the containers may be of either version: whatever ends the script from here
 * on, they start on the version `.env` names then ({@link WEB_SWITCHED}). With `scaled`, also the
 * workers the controller started since the deploy's record, which {@link restoreProcesses} reads.
 */
function recordBeforeBack(plan: DeployPlan, scaled: boolean): string[] {
  return [
    "{",
    `  cat ${PREVIOUS_PROCESSES} 2> /dev/null || true`,
    ...(scaled
      ? [
          `  for service in ${processServices(plan).join(" ")}; do`,
          `    if grep -qxF "$service" ${IDLE_PROCESSES} 2> /dev/null && [ -n "$(docker compose ps -q "$service")" ]; then echo "$service"; fi`,
          "  done",
        ]
      : []),
    `  echo ${shellQuote(WEB_SWITCHED)}`,
    `} > ${STOPPED_PROCESSES}.new`,
    `mv -f ${STOPPED_PROCESSES}.new ${STOPPED_PROCESSES}`,
  ];
}

/**
 * Stops the app's web, workers, cron, enabled companions ({@link processServices},
 * {@link companionServices}) and the game-server agent, as the data under them changes (a snapshot
 * restore, the holds of `opscrew restore` and of the changes on extra servers ({@link holdApp}), a
 * database rollback): the agent never starts the game or copies its world meanwhile.
 */
export function stopApp(plan: DeployPlan): string {
  const game = gameServerAgentOf(plan) === undefined ? [] : [GAME_AGENT_SERVICE];
  return `docker compose stop ${["app", ...processServices(plan), ...companionServices(plan), ...game].join(" ")}`;
}

/**
 * Starts the game-server agent {@link stopApp} stopped, when it has a container (`docker compose
 * start` fails for a service without one); nothing without the agent.
 */
function startGameAgent(plan: DeployPlan): string | undefined {
  if (gameServerAgentOf(plan) === undefined) return undefined;
  return `if [ -n "$(docker compose ps -aq ${GAME_AGENT_SERVICE} 2> /dev/null)" ]; then docker compose start ${GAME_AGENT_SERVICE}; fi`;
}

/**
 * Starts the stopped web again, with the workers and cron that ran ({@link PREVIOUS_PROCESSES},
 * which {@link recordProcesses} wrote before {@link stopApp}), any enabled companions and the
 * game-server agent ({@link startGameAgent}). While `opscrew maintenance on` keeps the app closed, only
 * the companions start.
 */
export function startApp(plan: DeployPlan): string {
  const processes = processServices(plan).length > 0;
  const companions = companionServices(plan);
  const game = startGameAgent(plan);
  if (canClose(plan)) {
    const start = `docker compose start ${companions.join(" ")}`;
    return `if ${closedTest()}; then ${companions.length > 0 ? start : ":"}; else ${start.trimEnd()} app${processes ? ` $(cat ${PREVIOUS_PROCESSES} 2> /dev/null || true)` : ""}; fi`;
  }
  return `docker compose start app${processes ? ` $(cat ${PREVIOUS_PROCESSES} 2> /dev/null || true)` : ""}${companions.length > 0 ? ` ${companions.join(" ")}` : ""}${game === undefined ? "" : `; ${game}`}`;
}

/** The edge's Compose project, from any folder: `edge up -d`, `edge exec -T kamal-proxy …`. */
export const EDGE_FUNCTION = `edge() { docker compose -p ${EDGE_PROJECT} -f ${EDGE}/compose.yaml "$@"; }`;

/**
 * kamal-proxy's hostname for the app's service: the domain only, since the edge's proxy redirects
 * `www.<domain>` to `https://<domain>` itself (kamal-proxy's `--canonical-host` redirects to
 * `http://` behind a proxy that terminates TLS); none before the plan has a domain (the service
 * then gets every request). On this computer, the app's hostname there (`localhost`).
 */
export function proxyHosts(plan: DeployPlan, localhost: LocalhostSite | undefined): string {
  // Behind a managed provider load balancer, per-app app-proxy serves apex + www traffic and
  // provider HTTP health checks (some providers send the server's private IP as Host).
  if (usesManagedLoadBalancer(plan)) return "";
  const [domain] =
    plan.target.provider === "localhost" ? [localhostSite(localhost).hostname] : siteHosts(plan);
  return domain === undefined ? "" : ` --host ${domain}`;
}

/**
 * How long kamal-proxy holds a request while a recreate replaces the app: the default drain (30
 * seconds) and the new copy's health check ({@link DEPLOY_TIMEOUT_SECONDS}), below the 100 seconds
 * Cloudflare's proxy waits for an answer.
 */
export const MAX_PAUSE_SECONDS = 90;

/**
 * How long kamal-proxy holds a request while a recreate replaces `plan`'s app:
 * {@link MAX_PAUSE_SECONDS}, or with `deploy.healthTimeoutSeconds` (#617) at least the drain and that
 * wait, so a slow start doesn't fail the requests it holds. An edge may give up sooner.
 */
export function maxPauseSeconds(plan: DeployPlan): number {
  const { healthTimeoutSeconds } = plan.deploy;
  if (healthTimeoutSeconds === undefined) return MAX_PAUSE_SECONDS;
  return Math.max(MAX_PAUSE_SECONDS, drainSecondsOf(plan) + healthTimeoutSeconds);
}

/** `kamal-proxy <words>` in this app's own kamal-proxy, with no stdin (the script arrives on it). */
export function kamalProxy(words: string): string {
  return `docker compose exec -T ${APP_KAMAL_PROXY_SERVICE} kamal-proxy ${words} < /dev/null`;
}

/** `kamal-proxy <words>` in the legacy shared edge's kamal-proxy (for mixed-version transitions). */
function sharedKamalProxy(words: string): string {
  return `edge exec -T kamal-proxy kamal-proxy ${words} < /dev/null`;
}

/**
 * Ensures the server's provider-private IPv4 address is present on a host interface BEFORE
 * recreating `app-proxy` (preventing an existing server whose private network hasn't come up
 * from losing live traffic). Where the provider chose the address, the server reads it as its
 * provider's package says (`hostPrivateIp`) and persists `OPSCREW_PRIVATE_IPV4` into `.env` so plain `docker compose ps/exec/logs`, backups, and restore drills work cleanly.
 */
function ensureLbPrivateIp(plan: DeployPlan, server: string): string[] {
  const bind = loadBalancerPrivateBind(plan, server);
  if (bind === undefined) return [];
  if (bind.deterministic) {
    return [
      `if ! ip -4 -o addr show 2> /dev/null | grep -Fq ${shellQuote(` ${bind.bindAddress}/`)}; then`,
      `  echo ${shellQuote(`::error::The server's private load balancer address (${bind.bindAddress}) is not up on any network interface yet, so OpsCrew stopped before recreating app-proxy.`)}`,
      "  exit 1",
      "fi",
    ];
  }
  const { command, from } = bind.read;
  return [
    `OPSCREW_PRIVATE_IPV4="\${OPSCREW_PRIVATE_IPV4:-$(${command})}"`,
    `case "$OPSCREW_PRIVATE_IPV4" in 10.*|172.1[6-9].*|172.2[0-9].*|172.3[01].*|192.168.*) ;; *) echo "::error::Could not read a valid provider-private IPv4 address from ${from} for the managed load balancer."; exit 1 ;; esac`,
    "export OPSCREW_PRIVATE_IPV4",
    'if ! ip -4 -o addr show 2> /dev/null | grep -Fq " $OPSCREW_PRIVATE_IPV4/"; then',
    '  echo "::error::The server\'s private VPC IPv4 address ($OPSCREW_PRIVATE_IPV4) is not up on any network interface yet, so OpsCrew stopped before recreating app-proxy."',
    "  exit 1",
    "fi",
    'if [ -f .env ]; then grep -v "^OPSCREW_PRIVATE_IPV4=" .env > .env.lb.tmp || true; else : > .env.lb.tmp; fi',
    "printf 'OPSCREW_PRIVATE_IPV4=%s\\n' \"$OPSCREW_PRIVATE_IPV4\" >> .env.lb.tmp",
    "mv .env.lb.tmp .env",
  ];
}

/**
 * Ensures `opscrew-edge` exists and this app's own `kamal-proxy` runs (`--no-deps` so normal app
 * operations never recreate it).
 */
function ensureAppProxy(plan: DeployPlan): string[] {
  const front = canaryFrontLines(
    plan,
    APP_SERVER,
    tracksActiveCopies(plan) ? ACTIVE_COPIES_FILE : undefined,
  );
  return [
    ...ensureLbPrivateIp(plan, APP_SERVER),
    ...ensureHealthGateDir(plan, APP_SERVER),
    `docker network inspect ${EDGE_PROJECT} > /dev/null 2>&1 || docker network create ${EDGE_PROJECT} > /dev/null`,
    ...front.before,
    `docker compose up -d --no-deps ${APP_KAMAL_PROXY_SERVICE}`,
    ...balancerCheckRoute(plan, APP_SERVER),
    ...front.after,
  ];
}

/**
 * The lock in the app's folder (fd 7) that the start script holds for its whole run and the
 * rollback script takes before it reads anything: a cancelled run's start script can go on on
 * the server after the workflow moved on to its rollback step. Neither the edge's lock nor this
 * computer's deploy lock (`OPSCREW_LOCAL_LOCK`, outside the app's folder) is this file.
 */
export const START_LOCK = ".start.lock";

/**
 * How long the rollback script waits for the start script's lock: 15 minutes, and as much longer as
 * `deploy.healthTimeoutSeconds` (#621) and LinuxGSM's install (#650) let the start script wait for
 * its new copy.
 */
const startLockWaitSeconds = (plan: DeployPlan) =>
  900 + (plan.deploy.healthTimeoutSeconds ?? 0) + linuxgsmInstallSeconds(plan);
/** The same in a message, in whole minutes. */
const startLockWaitMinutes = (plan: DeployPlan) => Math.ceil(startLockWaitSeconds(plan) / 60);

/**
 * Takes {@link START_LOCK}: the start script waits as long as it takes; the rollback script, with
 * `timedOut` (its message), waits {@link startLockWaitSeconds} and then stops, changing
 * nothing. On this computer only where `flock` exists, as the edge's lock.
 */
export function startLock(plan: DeployPlan, timedOut?: string): string[] {
  const take =
    timedOut === undefined
      ? "flock 7"
      : `flock -w ${startLockWaitSeconds(plan)} 7 || { echo ${shellQuote(timedOut)} >&2; exit 1; }`;
  const acquire =
    plan.target.provider === "localhost"
      ? `if command -v flock > /dev/null 2>&1; then ${take}; fi`
      : take;
  if (timedOut === undefined) {
    // When ADR 0042's controllers invoke `.controllers/start.sh <digest> rollback` or
    // `.controllers/start.sh upstreams`, the caller already holds `.start.lock` on another fd;
    // re-locking on fd 7 would deadlock.
    const guard = edgeAutoscaleCopies(plan)
      ? `if { [ "\${OPSCREW_CONTROLLER_ROLLBACK:-}" != 1 ] || [ "\${2:-deploy}" != rollback ]; } && { [ "\${OPSCREW_CONTROLLER_LOCKED:-}" != 1 ] || [ "\${1:-}" != upstreams ]; }; then`
      : `if [ "\${OPSCREW_CONTROLLER_ROLLBACK:-}" != 1 ] || [ "\${2:-deploy}" != rollback ]; then`;
    return [guard, `  exec 7> ${START_LOCK}`, `  ${acquire}`, "fi"];
  }
  return [`exec 7> ${START_LOCK}`, acquire];
}

/**
 * Takes {@link START_LOCK} on the extra server `server` for the deploy's step there: at once when it
 * is free, else it says what it waits for and waits as long as it takes, as {@link startLock} does.
 */
export function serverStartLock(server: string): string[] {
  const waits = `A snapshot, a restore or another change of the app is at work on ${serverWords(server)}: this deploy waits until it ends.`;
  return [`exec 7> ${START_LOCK}`, `flock -n 7 || { echo ${shellQuote(waits)}; flock 7; }`];
}

/**
 * The marker in the app's folder while the app is held, so nothing deploys, starts the app or
 * changes its data ({@link heldRefusal}). It says who holds it: empty while `opscrew restore` holds
 * the app (`snapshot.sh hold` leaves it and `resume` removes it), as its data may be partly
 * restored, or `restore` and the services whose data must still go back (core's `restoreHoldText`);
 * `rotation <hash>` while a credential rotation does ({@link ROTATION_HOLDER},
 * `rotate.sh`), as its services may have new values the app does not use yet; `promotion <time>`
 * while `opscrew db promote` switches the app to its database's standby; `encryption <time>` after
 * the data was moved into its encrypted volume, until the encrypted plan's first deploy
 * ({@link heldTest}).
 */
export const RESTORE_HELD = HOLD_FILE;

/** The first word of {@link RESTORE_HELD} while a rotation holds the app, before its plan's hash. */
export const ROTATION_HOLDER = "rotation";

/**
 * The sh line that prints, while {@link RESTORE_HELD} is in the app's folder `dir`, `held` and what
 * it says: `held` for a restore, `held rotation <hash>` for a rotation ({@link heldSaid} reads it).
 */
export function heldProbe(plan: DeployPlan, dir: string): string {
  const file = `${dir}/${RESTORE_HELD}`;
  return `if ${heldTest(plan, file)}; then echo held $(cat ${file}); fi`;
}

/**
 * The sh test that `file` ({@link RESTORE_HELD}) holds the app for a script of `plan`. The hold a
 * move into the encrypted volume leaves is for plans without encryption, whose deploy would start
 * the app empty: an encrypted plan's scripts go on, and its first deploy ends it
 * ({@link endEncryptionHold}).
 */
function heldTest(plan: DeployPlan, file: string): string {
  if (plan.dataEncryption === undefined) return `[ -f ${file} ]`;
  return `[ -f ${file} ] && ! grep -q "^encryption " ${file}`;
}

/** The sh line at the end of an encrypted plan's deploy that ends that hold; none without encryption. */
export function endEncryptionHold(plan: DeployPlan): string[] {
  if (plan.dataEncryption === undefined) return [];
  return [`if grep -q "^encryption " ${RESTORE_HELD} 2> /dev/null; then rm -f ${RESTORE_HELD}; fi`];
}

/**
 * The sh line that prints why a script or a step stops while the app is held, after `prefix`: the
 * shell variable `variable` holds {@link heldProbe}'s line. A rotation's hold names its plan and the
 * way out (`opscrew rotate` again, or `--undo`), and so do a promotion's, which only an app whose
 * database has a standby can have ({@link promotionSaid}), and a move's ({@link moveSaid}); any other is a restore's, which only an
 * app with data on one of its servers can have ({@link holdsData}).
 */
export function heldSaid(plan: DeployPlan, variable: string, prefix: string): string {
  // A native game's host with its data on other servers has no snapshot.sh, and its copies record
  // no version (093).
  const native = linuxGsmOf(plan) !== undefined && snapshotParts(plan, APP_SERVER).length === 0;
  const end = native
    ? `finish the restore with opscrew restore <copy> --allow-other-version, or, once you know the data is whole, remove ${RESTORE_HELD} in the app's folder as the deploy user and start the game`
    : "finish the restore with opscrew restore <copy>, or run sh snapshot.sh resume in the app's folder as the deploy user";
  const restore = `${prefix}a restore holds the app (${RESTORE_HELD} in its folder), so its data may be partly restored: ${end}, then try again.`;
  const byRotation = rotationSaid(plan, variable, prefix);
  const byMove = moveSaid(plan, prefix, "");
  if (!holdsData(plan)) {
    return byMove === "" ? byRotation : `case "$${variable}" in ${byMove}*) ${byRotation} ;; esac`;
  }
  return `case "$${variable}" in "${ROTATION_HELD}"*) ${byRotation} ;; ${promotionSaid(plan, prefix, "")}${byMove}${encryptionSaid(plan, prefix, "")}*) ${said(restore)} ;; esac`;
}

/** The start of {@link heldProbe}'s line while a rotation holds the app, before its plan's hash. */
const ROTATION_HELD = `held ${ROTATION_HOLDER} `;

/**
 * The sh `case` branch that says after `prefix` that a promotion holds the app, then ends with
 * `end`: empty for an app without a standby, which nothing can promote.
 */
function promotionSaid(plan: DeployPlan, prefix: string, end: string): string {
  if (!hasStandby(plan)) return "";
  const why = `a database promotion holds the app, so part of it may still use the old primary: finish or end it with ${opscrew(plan, "db promote")}, or with ${opscrew(plan, "db replica rebuild")} on a server that was off when the promotion ended, then try again.`;
  return `"held promotion "*) ${said(`${prefix}${why}`)}${end} ;; `;
}

/**
 * {@link promotionSaid} for a move to another Cloudflare account, which holds an app with a bucket
 * on R2 while its files are copied. Empty for any other app without a standby.
 */
function moveSaid(plan: DeployPlan, prefix: string, end: string): string {
  if (plan.storage?.objectStorage?.provider !== "r2" && !hasStandby(plan)) return "";
  const why = `a move to another Cloudflare account holds the app, so a file it writes now could be missing in the new account: finish or undo the move (${opscrew(plan, "status")} names its next command), then try again.`;
  return `"held move "*) ${said(`${prefix}${why}`)}${end} ;; `;
}

/**
 * {@link promotionSaid} for the hold a move into the encrypted volume leaves until the encrypted
 * plan is deployed. Empty for a plan without encryption, whose scripts stay as they are.
 */
function encryptionSaid(plan: DeployPlan, prefix: string, end: string): string {
  if (plan.dataEncryption === undefined) return "";
  const why =
    "the app's data was moved into its encrypted volume, and no version that knows it was deployed yet: merge the pull request that turns encryption on first, or run its deploy again, then try again.";
  // The hold below the volume's mount point, which shows only while that is locked.
  const locked = `the app's encrypted data is locked: unlock it with ${opscrew(plan, "unlock")}, then try again.`;
  return `"held encryption locked") ${said(`${prefix}${locked}`)}${end} ;; "held encryption "*) ${said(`${prefix}${why}`)}${end} ;; `;
}

/**
 * What a rotation's hold says, its `%s` the plan's hash or the credential's name. True for both: one
 * with a name has no undo.
 */
function rotationHolds(plan: DeployPlan): string {
  // The hold doesn't say which credential, as the plan's hash is all the server needs.
  const command = opscrew(plan, "rotate <name>");
  return `a credential rotation holds the app (the rotation %s), so a credential may be changed only in part: on the computer that began it, finish it with ${command}, its command, or where it can be undone put the old values back with ${command} --undo, then try again.`;
}

/** The printf of a rotation's hold, after `prefix`; `variable` holds {@link heldProbe}'s line. */
function rotationSaid(plan: DeployPlan, variable: string, prefix: string): string {
  return `${said(`${prefix}${rotationHolds(plan)}`)} "\${${variable}#${ROTATION_HELD}}"`;
}

/**
 * The sh function `snapshot_rotation_held <prefix>`, which succeeds, saying why after `prefix`,
 * while a rotation, a promotion or a move holds the app ({@link RESTORE_HELD} reads `rotation <hash>`,
 * `promotion <id>` or `move <id>`), and fails on a restore's hold or none: `if snapshot_rotation_held '<prefix>'; then return 1; fi`.
 */
export function rotationHeldFunction(plan: DeployPlan): string[] {
  return [
    "snapshot_rotation_held() {",
    `  _holder="held $(cat ${RESTORE_HELD} 2> /dev/null || true)"`,
    `  case "$_holder" in "${ROTATION_HELD}"*) ${said(`%s${rotationHolds(plan)}`)} "$1" "\${_holder#${ROTATION_HELD}}" >&2; return 0 ;; ${promotionSaid(plan, "%s", ' "$1" >&2; return 0')}${moveSaid(plan, "%s", ' "$1" >&2; return 0')}${encryptionSaid(plan, "%s", ' "$1" >&2; return 0')}esac`,
    "  return 1",
    "}",
  ];
}

/**
 * The sh line, run while the app is held ({@link RESTORE_HELD}), that says why after `prefix`
 * ({@link heldSaid}) and ends with `end`.
 */
export function heldStop(plan: DeployPlan, prefix: string, end: string): string {
  return `held="held $(cat ${RESTORE_HELD})"; ${heldSaid(plan, "held", prefix)} >&2; ${end}`;
}

/**
 * The one line that stops a script, before it changes anything, while the app is held
 * ({@link RESTORE_HELD}): with `outcome`, it prints that word and what the marker says and exits 0
 * (the rollback script, whose step then says why: {@link HELD_ROLLBACK}), else it fails, saying why
 * ({@link heldStop}, after {@link HELD_STOP}) and, in a deploy job's script, printing the
 * `opscrew-deployed:` line. None in a preview's scripts: nothing holds a preview.
 */
function heldRefusal(
  plan: DeployPlan,
  o: ScriptOptions,
  outcome?: string,
  say = o.deployedLine ? sayHeld(plan, "held") : undefined,
): string[] {
  if (o.preview === true) return [];
  const end = say === undefined ? "exit 1" : `${say}; exit 1`;
  return [
    outcome === undefined
      ? `if ${heldTest(plan, RESTORE_HELD)}; then ${heldStop(plan, HELD_STOP, end)}; fi`
      : `if ${heldTest(plan, RESTORE_HELD)}; then echo ${outcome} $(cat ${RESTORE_HELD}); exit 0; fi`,
  ];
}

/**
 * `$_proxy_id`: the app's running kamal-proxy, empty without one. From Docker, by Compose's labels:
 * on the first deploy Compose can't read the project yet. When Docker can't say, `refusal` is
 * printed and the script ends.
 */
function appProxyId(plan: DeployPlan, refusal: string): string[] {
  const labels = [`project=${plan.app.name}`, `service=${APP_KAMAL_PROXY_SERVICE}`, "oneoff=False"]
    .map((label) => `--filter label=com.docker.compose.${label}`)
    .join(" ");
  return [
    `if ! _proxy_id="$(docker ps -q --filter status=running ${labels})"; then`,
    `  echo ${shellQuote(refusal)}`,
    "  exit 1",
    "fi",
  ];
}

/**
 * Puts the rollout of this app's own service in `$to`, out of kamal-proxy's JSON without spaces in
 * `$from`; empty without the service. Its proxy may serve others beside it: admin paths, and the
 * path a load balancer asks (126), whose targets are no canary's. A rollout has no braces within.
 */
function ownRollout(plan: DeployPlan, from: string, to: string): string[] {
  return [
    // A service starts the list or follows another's end, unlike the rollout within one.
    `${to}="},\${${from}#?}"`,
    `_own_key='},"${plan.app.name}":{'`,
    "_own_end='}'",
    `_rollout_key='"rollout":'`,
    `case "$${to}" in`,
    '  *"$_own_key"*"$_rollout_key"*)',
    `    ${to}="\${${to}#*"$_own_key"}"`,
    `    ${to}="\${${to}%%"$_own_end"*}"`,
    `    ${to}="\${${to}#*"$_rollout_key"}" ;;`,
    `  *) ${to}='' ;;`,
    "esac",
  ];
}

/**
 * Refuses a deploy or canary start while a canary rollout is active on this app's `app-proxy`
 * (058), so a push never overwrites an in-flight rollout or leaves an orphan canary container
 * behind. Rendered only when `scaling.canary.enabled` is true.
 */
function activeRolloutRefusal(plan: DeployPlan, o: ScriptOptions = {}): string[] {
  if (o.preview === true || !canaryOnServer(plan)) return [];
  const promoteCmd = opscrew(plan, "canary promote");
  const abortCmd = opscrew(plan, "canary abort");
  const statusCmd = opscrew(plan, "status");
  return [
    ...appProxyId(
      plan,
      `::error::Docker could not say whether ${APP_KAMAL_PROXY_SERVICE} runs, so OpsCrew can't tell whether a canary rollout is active. It refused this deploy and changed nothing. Check \`${statusCmd}\` and try again.`,
    ),
    'if [ -n "$_proxy_id" ]; then',
    `  if ! _rollout_json="$(${kamalProxy("list --json")} 2> /dev/null)"; then`,
    `    echo ${shellQuote(`::error::OpsCrew could not read kamal-proxy state from ${APP_KAMAL_PROXY_SERVICE} to check for an active canary rollout, so it refused this deploy and changed nothing. Check \`${statusCmd}\` and try again.`)}`,
    "    exit 1",
    "  fi",
    `  _rollout_compact="$(printf '%s' "$_rollout_json" | tr -d ' \\t\\r\\n')"`,
    '  case "$_rollout_compact" in',
    "    '{'*'}') ;;",
    "    *)",
    `      echo ${shellQuote(`::error::OpsCrew received invalid JSON from kamal-proxy on ${APP_KAMAL_PROXY_SERVICE}, so it refused this deploy and changed nothing. Check \`${statusCmd}\` and try again.`)}`,
    "      exit 1 ;;",
    "  esac",
    ...ownRollout(plan, "_rollout_compact", "_rollout_part").map((line) => `  ${line}`),
    '  case "$_rollout_part" in',
    `    *'"enabled":true'*|*'"targets":["'*)`,
    `      echo ${shellQuote(`::error::A canary rollout is active for ${plan.app.name}, so OpsCrew refused this deploy and changed nothing. Finish it first with \`${promoteCmd}\` or cancel it with \`${abortCmd}\`, then deploy again.`)}`,
    "      exit 1 ;;",
    "  esac",
    "fi",
  ];
}

/** Validates `$CANARY_PERCENT` (1..99) before any image pull or mutation in `MODE=canary`. */
function canaryPercentCheck(): string[] {
  return [
    'if [ "$MODE" = canary ]; then',
    '  case "$CANARY_PERCENT" in',
    "    [1-9] | [1-9][0-9]) ;;",
    "    *)",
    `      echo ${shellQuote("::error::The canary_percent input must be a whole number between 1 and 99, so OpsCrew changed nothing.")}`,
    "      exit 1 ;;",
    "  esac",
    "fi",
  ];
}

/**
 * No canary while a created web copy gets traffic (feature 100): a created server runs one release,
 * so a visitor sent there would keep the running version whatever the split says. Before
 * anything is pulled or changed. While a canary runs the controller adds no copy.
 */
function createdCopiesRefusal(plan: DeployPlan): string[] {
  const created = createdWebServers(plan).map((server) => server.name);
  if (created.length === 0) return [];
  const file = planFilePath(plan);
  const why = `::error::A server the autoscaling controller created ($_created) gets visitors, and a canary can't run there, so OpsCrew changed nothing. Wait until the load is lower and the created servers are gone (${opscrew(plan, "status")} shows them), or let OpsCrew end them: set scaling.autoscale.minCopies and maxCopies to 1, with allowScaleInRemoval: true, in ${file}, run ${opscrew(plan, "provision")}, start the canary once they are gone, and set both back after it.`;
  const [before = "", after = ""] = why.split("$_created");
  return [
    `if [ "$MODE" = canary ] && [ -f ${ACTIVE_COPIES_FILE} ]; then`,
    `  for _created in ${created.join(" ")}; do`,
    `    if grep -qxF "$_created" ${ACTIVE_COPIES_FILE}; then`,
    `      printf '%s%s%s\\n' ${shellQuote(before)} "$_created" ${shellQuote(after)}`,
    "      exit 1",
    "    fi",
    "  done",
    "fi",
  ];
}

/**
 * The sh function `canary_cleanup`: ends the canary's share of the visitors, then removes its
 * container. It fails when something stays, with what in `$_left`. The commands' exit codes don't
 * say that (there may be no rollout to end), so it looks afterwards. While the share may still be
 * there the container stays too: without it the proxy would send those visitors nowhere.
 * `image` goes before the Compose command where `.env` doesn't name the canary's image. Once
 * nothing is left, {@link CANARY_RUN_FILE} goes too.
 */
function canaryCleanup(plan: DeployPlan, image = ""): string[] {
  const app = plan.app.name;
  const labels = [`project=${app}`, "service=canary", "oneoff=False"]
    .map((label) => `--filter label=com.docker.compose.${label}`)
    .join(" ");
  // `opscrew canary abort` needs the proxy as well.
  const noAnswer = `the canary container, and maybe its share of the visitors (kamal-proxy did not answer: first start it with \`docker compose up -d --no-deps ${APP_KAMAL_PROXY_SERVICE}\` in ${appDir(plan)} on that server)`;
  return [
    "canary_cleanup() {",
    "  _left=''",
    `  ${kamalProxy(`rollout disable ${app}`)} > /dev/null 2>&1 || true`,
    `  ${kamalProxy(`rollout remove ${app} --drain-timeout ${drainSecondsOf(plan)}s`)} > /dev/null 2>&1 || true`,
    `  _split="$(${kamalProxy("list --json")} 2> /dev/null | tr -d ' \\t\\r\\n')" || _split=''`,
    ...ownRollout(plan, "_split", "_split_own").map((line) => `  ${line}`),
    '  case "$_split_own" in',
    `    *'"enabled":true'* | *'"targets":["'*)`,
    "      _left='the canary container and its share of the visitors'",
    "      return 1 ;;",
    "  esac",
    '  case "$_split" in',
    "    '{'*'}') ;;",
    "    *)",
    `      _left=${shellQuote(noAnswer)}`,
    "      return 1 ;;",
    "  esac",
    `  ${image}docker compose --profile canary rm -sf canary > /dev/null 2>&1 || true`,
    `  if ! _canary_ids="$(docker ps -a -q ${labels})"; then`,
    "    _left='maybe the canary container (Docker did not answer)'",
    "    return 1",
    "  fi",
    '  if [ -n "$_canary_ids" ]; then',
    "    _left='the canary container'",
    "    return 1",
    "  fi",
    `  rm -f ${CANARY_RUN_FILE}`,
    "}",
  ];
}

/**
 * Starts the Compose `canary` profile service and registers it as a `kamal-proxy` rollout at
 * `$CANARY_PERCENT`%, cleaning up on any failure so production traffic stays untouched, and saying
 * what is left when the cleanup fails too (058).
 */
function canaryStartLines(plan: DeployPlan, agent: boolean): string[] {
  const app = plan.app.name;
  const web = requireWebProcess(plan, "the canary rollout");
  const drain = `${drainSecondsOf(plan)}s`;
  // kamal-proxy's own 30 s would remove a PHP runtime's canary still warming its caches, or an app
  // whose start the plan gives longer.
  const canaryDeployTimeout =
    phpRuntimeOf(plan) === undefined && plan.deploy.healthTimeoutSeconds === undefined
      ? ""
      : ` --deploy-timeout ${deployTimeoutSeconds(plan)}s`;
  const abort = `. Run \`${opscrew(plan, "canary abort")}\` to remove it.`;
  return [
    'if [ "$MODE" = canary ]; then',
    ...[
      ...canaryCleanup(plan, 'CANARY_IMAGE="$APP_IMAGE" '),
      "canary_failed() {",
      "  if canary_cleanup; then",
      `    printf '::error::%s%s\\n' "$1" ', so OpsCrew removed it and left production traffic unchanged.'`,
      "  else",
      `    printf '::error::%s%s%s%s\\n' "$1" ', and OpsCrew could not finish its cleanup. Left on this server: ' "$_left" ${shellQuote(abort)}`,
      "  fi",
      "  exit 1",
      "}",
    ].map((line) => `  ${line}`),
    `  if [ -z "$(docker compose ps -q ${APP_KAMAL_PROXY_SERVICE} 2> /dev/null)" ]; then`,
    `    echo ${shellQuote(`::error::${APP_KAMAL_PROXY_SERVICE} is not running for ${app}, so OpsCrew cannot start a canary rollout before the app is deployed at least once.`)}`,
    "    exit 1",
    "  fi",
    // Without it nobody has the cookie that gives a visitor to the canary.
    ...(usesCanaryFront(plan)
      ? [
          `  if [ -z "$(docker compose ps -q ${CANARY_FRONT_SERVICE} 2> /dev/null)" ]; then`,
          `    echo ${shellQuote(`::error::${CANARY_FRONT_SERVICE}, which shares the load balancer's visitors out, is not running for ${app}, so OpsCrew cannot start a canary rollout yet. Deploy the app once, then start the canary again.`)}`,
          "    exit 1",
          "  fi",
        ]
      : []),
    `  echo canary > ${START_OUTCOME}`,
    `  printf '%s\\n' "$_canary_run" > ${CANARY_RUN_FILE}`,
    // This canary is promoted by itself: an earlier one's promotion says nothing of it.
    `  rm -f ${CANARY_PROMOTED_FILE}`,
    '  CANARY_IMAGE="$APP_IMAGE" docker compose --profile canary up -d --no-deps --force-recreate canary',
    '  _canary_id="$(CANARY_IMAGE="$APP_IMAGE" docker compose --profile canary ps -q canary | head -n 1)"',
    '  if [ -z "$_canary_id" ]; then',
    "    canary_failed 'The canary container did not start'",
    "  fi",
    '  _canary_name="$(docker inspect --format \'{{.Name}}\' "$_canary_id")"',
    `  if ! ${kamalProxy(`rollout deploy ${app} --target "\${_canary_name#/}:${web.port}" --drain-timeout ${drain}${canaryDeployTimeout}`)}; then`,
    '    keep_failed canary "$_canary_id" health',
    `    canary_failed ${shellQuote(`The canary container did not pass its health check (GET ${healthPath(plan, "the canary rollout")} on port ${web.port})`)}`,
    "  fi",
    `  if ! ${kamalProxy(`rollout set ${app} --percent "$CANARY_PERCENT"`)} || ! ${kamalProxy(`rollout enable ${app}`)}; then`,
    "    canary_failed 'The canary container got no share of the visitors'",
    "  fi",
    ...(agent ? ["  progress switch done"] : []),
    `  echo finished > ${START_OUTCOME}`,
    "  exit 0",
    "fi",
  ];
}

/**
 * Takes away the canary this run (`$1`, `<id>.<attempt>`) started on `app` or a web copy server,
 * also one whose start finished there before another server's failed. Any other prints `unchanged`
 * and exits 0: a refused start wrote nothing to {@link CANARY_RUN_FILE}, and a job that runs again
 * is another attempt, so an already-running canary stays (058).
 * It prints `cleaned` only when nothing is left, else `left: <what>`, and the file stays for the
 * next cleanup.
 */
export function canaryRollbackCommands(plan: DeployPlan): string[] {
  return [
    ...SCRIPT_ROOTS,
    ...finishesAlone(
      [
        "set -eu",
        `cd ${appFolder(plan)}`,
        ...startLock(
          plan,
          `::error::The start script of this run is still running on the server after ${startLockWaitMinutes(plan)} minutes, so the canary cleanup changed nothing.`,
        ),
        `if [ -z "\${1:-}" ] || [ "$(cat ${CANARY_RUN_FILE} 2> /dev/null || true)" != "$1" ]; then`,
        "  echo unchanged",
        "  exit 0",
        "fi",
        ...heldRefusal(plan, {}, "held"),
        ...canaryCleanup(plan),
        "if ! canary_cleanup; then",
        '  echo "left: $_left"',
        "  exit 0",
        "fi",
        "echo cleaned",
      ],
      { resultsMidway: true },
    ),
  ];
}

/**
 * How a script or the job's first step on the app's server begins to say why it stops, before any
 * change, while the app is held ({@link heldSaid}).
 */
export const HELD_STOP_TEXT = "OpsCrew changed nothing on the server: ";
/** {@link HELD_STOP_TEXT} as an error in GitHub's, Forgejo's and Gitea's log. */
export const HELD_STOP = `::error::${HELD_STOP_TEXT}`;

/** How the rollback step begins to say that the rollback script found the app held. */
export const HELD_ROLLBACK = "::error::This run stopped before changing anything: ";

/**
 * The lines of a start script right before the first thing a cut could leave half done: until here a
 * lost connection ends the deploy with nothing switched, and from here on the script goes on to its
 * end ({@link goesOnAlone}), so the app never stays stopped or its requests held (#671).
 */
function goesOnFromHere(
  last = `echo ${shellQuote("The switch begins: from here on it goes on to its end, also when this connection is lost.")}`,
): string[] {
  return goesOnAlone(last, ".start.said", 7);
}

/** What the start script's EXIT trap runs: the registry logout of the app's own Docker settings. */
const LOGOUT = "docker logout ghcr.io > /dev/null 2>&1";

/**
 * {@link LOGOUT} of the registry in the image's own name (`ScriptOptions.imageRegistry`), and the
 * login file removed: it holds only OpsCrew's login, and a logout by name may miss Docker Hub's,
 * which Docker keeps under another name.
 */
const IMAGE_REGISTRY_LOGOUT =
  'docker logout "$_registry" > /dev/null 2>&1 || true; rm -f "$DOCKER_CONFIG/config.json"';

/**
 * kamal-proxy holds the app's requests (the requests in flight finish, new ones wait up to
 * {@link maxPauseSeconds}), and the script's EXIT trap, which also runs `onExit`, resumes them on
 * every exit, since kamal-proxy keeps a pause even across its restarts. A service kamal-proxy does
 * not have yet (the first deploy) has nothing to hold, and the script goes on.
 */
export function holdRequests(plan: DeployPlan, onExit: readonly string[]): string[] {
  if (webProcessOf(plan) === undefined) return [];
  const trap = [resumeRequests(plan), ...onExit].join("; ");
  return [`trap '${trap}' EXIT`, pauseRequests(plan)];
}

/** kamal-proxy holds the app's requests: the line of {@link holdRequests} without its trap. */
export function pauseRequests(plan: DeployPlan): string {
  if (webProcessOf(plan) === undefined) return "";
  const args = `pause ${plan.app.name} --drain-timeout ${drainSecondsOf(plan)}s --max-pause ${maxPauseSeconds(plan)}s`;
  return unlessClosed(
    plan,
    `${kamalProxy(args)} > /dev/null 2>&1 || true; ${sharedKamalProxy(args)} > /dev/null 2>&1 || true`,
  );
}

/**
 * The lines that hold the app: kamal-proxy holds its requests ({@link pauseRequests}), and its web,
 * workers and cron stop ({@link stopApp}).
 */
export function holdApp(plan: DeployPlan): string[] {
  const pause = pauseRequests(plan);
  return [...(pause === "" ? [] : [pause]), stopApp(plan)];
}

/**
 * The lines that end {@link holdApp}: the web, workers and cron start again ({@link startApp}),
 * and the requests go through ({@link resumeRequests}).
 */
export function resumeApp(plan: DeployPlan): string[] {
  const resume = resumeRequests(plan);
  return [startApp(plan), ...(resume === "" ? [] : [resume])];
}

/**
 * kamal-proxy lets the app's requests through again. Resuming a service that is not paused, or
 * that kamal-proxy does not have, changes nothing.
 */
export function resumeRequests(plan: DeployPlan): string {
  if (webProcessOf(plan) === undefined) return "";
  const args = `resume ${plan.app.name}`;
  return unlessClosed(
    plan,
    `${kamalProxy(args)} > /dev/null 2>&1 || true; ${sharedKamalProxy(args)} > /dev/null 2>&1 || true`,
  );
}

/**
 * `command`, one line of sh in the app's folder, unless `opscrew maintenance on` closed the app:
 * kamal-proxy then refuses its requests, and a pause or a resume would let them through.
 */
function unlessClosed(plan: DeployPlan, command: string): string {
  return canClose(plan) ? `if ! ${closedTest()}; then ${command}; fi` : command;
}

/** The start of the line a start script prints when the app stays closed, for the job that ran it. */
export const CLOSED_NOTICE_PREFIX = "opscrew-closed:";

/**
 * The command that prints how the app is closed in the app's folder, for a copy on another server
 * ({@link closedLikeApp}): `<closedAt>/<runId>`, as the marker has them.
 */
export function closedMarkerRead(): string {
  return `sed -n 's|^{"closedAt":"\\([^"]*\\)","runId":"\\([^"]*\\)".*|\\1/\\2|p' ${CLOSED_FILE}`;
}

/** True for a server that runs a copy of the web process. */
function runsWeb(plan: DeployPlan, server: string): boolean {
  return server === APP_SERVER || (plan.app.servers?.includes(server) ?? false);
}

/** What `opscrew maintenance on` stops on `server`: its web copy, workers and cron. */
function closedServices(plan: DeployPlan, server: string): string[] {
  return [...(runsWeb(plan, server) ? ["app"] : []), ...processServices(plan, server)];
}

/** The marker's list of what closing the app stopped on `server`, its last field. */
function closedServicesField(plan: DeployPlan, server: string): string {
  return `"services":${JSON.stringify(closedServices(plan, server))}}`;
}

/** What the EXIT trap of a script that starts the app runs, so that a closed app never stays running. */
export function closedExit(plan: DeployPlan, server: string): string[] {
  if (!canClose(plan)) return [];
  const stop = `docker compose stop ${closedServices(plan, server).join(" ")}`;
  return [`if ${closedTest()}; then ${stop} > /dev/null 2>&1 || true; fi`];
}

/**
 * The first lines of a script that runs the app on another version or other values (107), once it
 * has the lock: while `opscrew maintenance on` keeps the app closed, whatever ends the script, a
 * signal or a lost connection included, runs `onExit` ({@link closedExit} in it), and the marker
 * lists what this plan runs there, since unlocking encrypted data starts everything else.
 */
export function staysClosed(plan: DeployPlan, server: string, onExit: readonly string[]): string[] {
  if (!canClose(plan)) return [];
  return [
    `if ${closedTest()}; then`,
    `  trap '${onExit.join("; ")}' EXIT`,
    ...EXIT_ON_SIGNALS.map((line) => `  ${line}`),
    `  sed 's/"services":\\[[^]]*\\]}$/${closedServicesField(plan, server)}/' ${CLOSED_FILE} > ${CLOSED_FILE}.new`,
    `  chmod 644 ${CLOSED_FILE}.new`,
    `  mv -f ${CLOSED_FILE}.new ${CLOSED_FILE}`,
    "fi",
  ];
}

/**
 * The lines on a copy server that close it as the app's server is, before anything starts there: a
 * server that joined the app since has no marker. `$closed` is `open`, or what
 * {@link closedMarkerRead} printed on the app's server; anything else stops the script with nothing
 * changed.
 */
function closedLikeApp(plan: DeployPlan, server: string): string[] {
  if (!canClose(plan)) return [];
  const json = `{"closedAt":"%s","runId":"%s",${closedServicesField(plan, server)}`;
  return [
    'case "$closed" in',
    "  open) ;;",
    '  *[!A-Za-z0-9:/-]* | */*/* | /* | */) closed="" ;;',
    "  */*)",
    `    if ! ${closedTest()}; then`,
    `      printf '${json}\\n' "\${closed%%/*}" "\${closed#*/}" > ${CLOSED_FILE}.new`,
    `      chmod 644 ${CLOSED_FILE}.new`,
    `      mv -f ${CLOSED_FILE}.new ${CLOSED_FILE}`,
    "    fi ;;",
    '  *) closed="" ;;',
    "esac",
    'if [ -z "$closed" ]; then',
    `  echo ${shellQuote(`::error::The app is closed for maintenance, but its server did not say how, so OpsCrew changed nothing on the server ${server}. Run \`${opscrew(plan, "maintenance on")}\` again, then run this deploy again.`)}`,
    "  exit 1",
    "fi",
  ];
}

/**
 * The last lines of a script that ran the app on another version or other values (107): while
 * `opscrew maintenance on` keeps it closed, its web on `server` stops again, checked and without a
 * request, with any worker that runs, and the script says so. kamal-proxy refuses requests again
 * first, whatever it was told meanwhile. Where visitors' requests come in, the page moves with them
 * ({@link closedPagePlace}).
 */
export function stayClosed(plan: DeployPlan, server: string, say = true): string[] {
  if (!canClose(plan)) return [];
  const stop = kamalProxy(`stop ${plan.app.name} --drain-timeout ${drainSecondsOf(plan)}s`);
  return [
    `if ${closedTest()}; then`,
    ...(runsWeb(plan, server) ? [`  ${stop} > /dev/null 2>&1 || true`] : []),
    `  docker compose stop ${closedServices(plan, server).join(" ")}`,
    ...(say ? closedPagePlace(plan, server).map((line) => `  ${line}`) : []),
    ...(say
      ? [
          `  echo ${shellQuote(`${CLOSED_NOTICE_PREFIX} ${plan.app.name} is closed for maintenance and stays closed: visitors get its maintenance page, and its web, workers and cron stay stopped. Open it with \`${opscrew(plan, "maintenance off")}\`.`)}`,
        ]
      : []),
    "fi",
  ];
}

/** No canary while the app is closed: it would get no visitor (107). */
function closedCanaryRefusal(plan: DeployPlan): string[] {
  if (!canClose(plan)) return [];
  return [
    `if [ "$MODE" = canary ] && ${closedTest()}; then`,
    `  echo ${shellQuote(`::error::${plan.app.name} is closed for maintenance, so a canary would get no visitors and OpsCrew changed nothing. Open the app with \`${opscrew(plan, "maintenance off")}\`, then start the canary.`)}`,
    "  exit 1",
    "fi",
  ];
}

/**
 * Switches traffic to a copy of `$APP_IMAGE` (POSIX sh, in the app's folder) and writes it to
 * `.env`. `rolling`: starts a second `app` container next to the running one; the edge's
 * kamal-proxy, where the app is the service `<app>` with its hostnames, sends it traffic once its
 * health check passes and drains the old one, which is then removed. `recreate`: kamal-proxy
 * holds the service's requests ({@link holdRequests}, with `onExit`, the script's own trap
 * commands), the container is replaced and handed to kamal-proxy, and the service resumes. The
 * first deploy registers the first target the same way. Containers of
 * services the Compose file no longer has go with the new copy's start. When the new copy never
 * becomes healthy, the `failed` lines run (they print why), the copy is removed and the script
 * exits 1. `hosts` are kamal-proxy's for the service ({@link proxyHosts}). On OpenLiteSpeed the
 * switch ends with {@link afterSwitch}. `hooks` change how `.env` is written and add the lines once
 * kamal-proxy sends the requests to the new copy (OpsCrew's agent's).
 */
export function switchApp(
  plan: DeployPlan,
  hosts: string,
  failed: readonly string[],
  onExit: readonly string[] = [],
  hooks: SwitchHooks = {},
): string[] {
  return [...switchLines(plan, hosts, failed, onExit, hooks), ...afterSwitch(plan)];
}

/** How {@link switchApp} installs edge config, writes `.env`, and runs post-switch hooks. */
export interface SwitchHooks {
  /** Install the app's edge config during the switch (true on server deploys). */
  installEdge?: boolean;
  /** The line that writes `$APP_IMAGE` to `.env`; by default the image alone. */
  writeEnv?: string;
  /**
   * `recreate` only: a lost connection doesn't cut the new copy's start short ({@link QUIETLY},
   * which the script then has).
   */
  quiet?: boolean;
  /** `recreate` only: the lines right before kamal-proxy holds the requests. */
  beforeHold?: readonly string[];
  /** The lines once kamal-proxy sends the requests to the new copy. */
  switched?: readonly string[];
  /** No-web plans only: lines printed when the 30-second stability check fails (defaults to `failed`). */
  processFailed?: readonly string[];
}

/**
 * Takes the server's edge lock (fd 9 on `/srv/edge/.lock`), which every app's deploy holds while
 * it changes the edge; on this computer only where `flock` exists (Git for Windows and macOS have
 * none; the local deploy serialises itself there).
 */
function takeEdgeLock(plan: DeployPlan): string {
  return plan.target.provider === "localhost"
    ? "if command -v flock > /dev/null 2>&1; then flock 9; fi"
    : "flock 9";
}

/**
 * On OpenLiteSpeed, once the new copy serves, under the edge's lock (so another app's deploy is
 * never halfway through copying its site files): the app's page cache emptied, so nobody gets a
 * page the version before left there (ADR 0031 D4), then the checked graceful restart that follows
 * every change that moves a backend (D3). A refusal only says so: the new version serves, and
 * OpenLiteSpeed keeps its running configuration. Nothing on Caddy and nginx.
 */
function afterSwitch(plan: DeployPlan): string[] {
  if (webProcessOf(plan) === undefined || edgeProxy(plan) !== "openlitespeed") return [];
  const purge = `edge exec -T openlitespeed sh -c ${shellQuote(openlitespeedCachePurge(plan.app.name))} < /dev/null`;
  return [
    "(",
    `  ${takeEdgeLock(plan)}`,
    `  if ! ${purge} || ! ${RELOAD.openlitespeed}; then`,
    `    echo ${shellQuote(`::error::The new version of ${plan.app.name} serves, but OpenLiteSpeed did not empty the app's page cache or did not restart after the switch, so it keeps its running configuration. The reason is above: fix its cause and deploy again.`)}`,
    "  fi",
    `) 9> ${EDGE}/.lock`,
  ];
}

/**
 * True when `plan` declares `adminPorts` now or previously provisioned `deployment.publicAdminPages`.
 * Plans with neither keep rendered deploy scripts byte-identical (SC-12002), while plans that
 * remove `public` (or even drop `adminPorts` after provisioning a public page) still run stale
 * admin-page cleanup for `app-proxy` routes and OpenLiteSpeed `_admin_*.vhconf` files (L6, B3).
 */
function hasAdminPagesOrHistory(plan: DeployPlan): boolean {
  return adminPortsOf(plan).length > 0 || (plan.deployment.publicAdminPages?.length ?? 0) > 0;
}

/**
 * Registers every Docker public admin page (`adminPorts[].public`, non-native) as its own
 * host-routed service on this app's `app-proxy` (kamal-proxy), and removes stale
 * `<app>-admin-*` routes (feature 120 wave 2, B1). Keeps every app and companion container
 * strictly off `opscrew-edge`. Empty when the plan has no `adminPorts` or prior public pages (SC-12002).
 */
function deployAdminPagesToProxy(plan: DeployPlan): string[] {
  if (!hasAdminPagesOrHistory(plan)) return [];
  const dockerPages = publicAdminPortsOf(plan).filter((page) => !isNativeGamePage(plan, page));
  const app = plan.app.name;
  const wantedRoutes = dockerPages.map((page) => `${app}-admin-${page.name}`).join(" ");
  // Prune stale `<app>-admin-*` routes BEFORE deploying new routes (Round-2 B1): renaming a page
  // while keeping its hostname fails in kamal-proxy ("host settings conflict with another service")
  // if the old route still holds that hostname during `kamal-proxy deploy`.
  const lines: string[] = [
    `for _ap_svc in $(${kamalProxy("list")} 2> /dev/null | awk '{gsub(/\\033\\[[0-9;]*m/, ""); if (NR>1) print $1}' | grep '^${app}-admin-' || true); do`,
    `  case " ${wantedRoutes} " in *" $_ap_svc "*) ;; *) ${kamalProxy('remove "$_ap_svc"')} > /dev/null 2>&1 || true ;; esac`,
    "done",
  ];
  for (const page of dockerPages) {
    const svc = page.companion ?? "app";
    const routeName = `${app}-admin-${page.name}`;
    lines.push(
      `_ap_id="$(docker compose ps -aq ${svc} | head -n 1)"`,
      'if [ -z "$_ap_id" ]; then',
      `  echo ${shellQuote(`::error::The ${svc} container is not running, so OpsCrew could not route admin page ${page.name} (${page.public.hostname}) through ${APP_KAMAL_PROXY_SERVICE}.`)}`,
      "  exit 1",
      "fi",
      '_ap_name="$(docker inspect --format \'{{.Name}}\' "$_ap_id")"',
      kamalProxy(
        `deploy ${routeName} --target "\${_ap_name#/}:${page.port}" --host ${page.public.hostname} --force --drain-timeout ${drainSecondsOf(plan)}s --target-timeout ${TARGET_TIMEOUT_SECONDS}s`,
      ),
    );
  }
  return lines;
}

/** Hands the container `$name` to the app's own kamal-proxy, which checks it before it gets a request. */
export function deployToProxy(plan: DeployPlan, hosts: string): string {
  const { port } = requireWebProcess(plan, "the deploy switch");
  return kamalProxy(
    `deploy ${plan.app.name} --target "\${name#/}:${port}"${hosts} ${deployOptions(plan)}`,
  );
}

/** The switch of {@link switchApp}, by `deploy.strategy`. */
function switchLines(
  plan: DeployPlan,
  hosts: string,
  failed: readonly string[],
  onExit: readonly string[],
  hooks: SwitchHooks = {},
): string[] {
  const { strategy } = plan.deploy;
  const app = plan.app.name;
  // An old companion that this deploy stopped stays until the deploy is over ({@link takeoverLines}).
  const keepsOld = companionsWrite(plan);
  const orphans = keepsOld
    ? '$(test -n "${_keep_old:-}" || echo --remove-orphans)'
    : "--remove-orphans";
  const leftovers = keepsOld ? ['if [ -n "${_keep_old:-}" ]; then other_leftovers; fi'] : [];
  const writeEnv = hooks.writeEnv ?? writeEnvFor(plan, APP_SERVER);
  const healthCheck = plan.app.healthCheck;
  if (webProcessOf(plan) === undefined && healthCheck !== undefined) {
    const waitCommand =
      healthCheck.kind === "command"
        ? [
            'id="$(docker compose ps -aq app | head -n 1)"',
            'if [ -z "$id" ]; then',
            ...failed.map((line) => `  ${line}`),
            "  exit 1",
            "fi",
            'start_restarts="$(docker inspect --format \'{{.RestartCount}}\' "$id")"',
            `_deadline=$(( $(date +%s) + ${commandHealthWaitSeconds(healthCheck, plan.deploy.healthTimeoutSeconds)} ))`,
            "_healthy=0",
            'while [ "$(date +%s)" -lt "$_deadline" ]; do',
            `  _state="$(docker inspect --format '{{.State.Status}}:{{.RestartCount}}:{{if .State.Health}}{{.State.Health.Status}}{{end}}' "$id")"`,
            '  case "$_state" in',
            '    running:"$start_restarts":healthy) _healthy=1; break ;;',
            '    running:"$start_restarts":starting | running:"$start_restarts":) sleep 2 ;;',
            "    *) break ;;",
            "  esac",
            "done",
            'if [ "$_healthy" -ne 1 ]; then',
            ...failed.map((line) => `  ${line}`),
            '  docker rm -f "$id" > /dev/null 2>&1 || true',
            "  exit 1",
            "fi",
          ]
        : [];
    const processLines = hooks.processFailed ?? failed;
    if (healthCheck.kind === "linuxgsm") {
      return [
        writeEnv,
        ...linuxgsmRecreate(),
        `docker compose up -d --no-deps ${orphans} $_recreate app`,
        ...leftovers,
        ...linuxgsmWait(plan, failed),
        ...(hooks.switched ?? []),
      ];
    }
    const start = [writeEnv, `docker compose up -d --no-deps ${orphans} app`, ...leftovers];
    return [
      ...start,
      ...waitCommand,
      'id="$(docker compose ps -aq app | head -n 1)"',
      'if [ -z "$id" ]; then',
      ...processLines.map((line) => `  ${line}`),
      "  exit 1",
      "fi",
      'started="$id=running:$(docker inspect --format \'{{.RestartCount}}\' "$id")"',
      `sleep ${PROCESS_CHECK_SECONDS}`,
      'now="$id=$(docker inspect --format \'{{.State.Status}}:{{.RestartCount}}\' "$id")"',
      'if [ "$now" != "$started" ]; then',
      ...processLines.map((line) => `  ${line}`),
      "  exit 1",
      "fi",
      ...(hooks.switched ?? []),
    ];
  }
  const kamal = [
    'name="$(docker inspect --format \'{{.Name}}\' "$new")"',
    `if ! ${deployToProxy(plan, hosts)}; then`,
    ...failed.map((line) => `  ${line}`),
    '  docker rm -f "$new" > /dev/null',
    "  exit 1",
    "fi",
    ...(hooks.switched ?? []),
  ];
  const rollingInstallEdge =
    hooks.installEdge === true ? ["_switch_mode=rolling", "install_edge", '_switch_mode=""'] : [];
  const dropSharedRoute =
    hooks.installEdge === true
      ? [`${sharedKamalProxy(`remove ${app}`)} > /dev/null 2>&1 || true`]
      : [];
  if (strategy === "recreate") {
    return [
      ...ensureAppProxy(plan),
      // When per-app `app-proxy` already holds this app's route (0.2.13+ steady-state), install
      // the edge BEFORE pausing or replacing `app` so a failed edge reload leaves the live
      // container and `.env` untouched. On a first deploy or 0.2.12 -> 0.2.13 upgrade (no route
      // on `app-proxy` yet), defer `install_edge` until after `kamal-proxy deploy` so requests
      // stay held on the legacy shared proxy instead of hitting an empty per-app proxy.
      ...(hooks.installEdge === true
        ? [
            '_edge_installed=""',
            `if ${kamalProxy("list")} 2> /dev/null | grep -Eq ${shellQuote(`(^|[[:space:]])${app}([[:space:]]|$)`)}; then`,
            "  install_edge",
            "  _edge_installed=1",
            "fi",
          ]
        : []),
      // Before the hold, which visitors wait through: the workers may take long to stop.
      ...(hooks.beforeHold ?? []),
      ...holdRequests(plan, onExit),
      writeEnv,
      `${hooks.quiet === true ? "quietly " : ""}docker compose up -d --no-deps ${orphans} app`,
      ...leftovers,
      'new="$(docker compose ps -aq app)"',
      ...kamal,
      ...deployAdminPagesToProxy(plan),
      ...(hooks.installEdge === true
        ? ['if [ -z "$_edge_installed" ]; then', "  install_edge", "fi"]
        : []),
      unlessClosed(plan, kamalProxy(`resume ${app}`)),
      ...dropSharedRoute,
    ];
  }
  return [
    ...ensureAppProxy(plan),
    "old=\"$(docker compose ps -aq app | tr '\\n' ' ')\"",
    `docker compose up -d --no-deps --no-recreate ${orphans} --scale "app=$(( $(echo $old | wc -w) + 1 ))" app`,
    ...leftovers,
    'new=""',
    "for id in $(docker compose ps -aq app); do",
    '  case " $old " in *" $id "*) ;; *) new="$id" ;; esac',
    "done",
    ...kamal,
    ...deployAdminPagesToProxy(plan),
    ...rollingInstallEdge,
    writeEnv,
    "for id in $old; do",
    '  docker stop "$id" > /dev/null',
    '  docker rm "$id" > /dev/null',
    "done",
    ...dropSharedRoute,
  ];
}

/**
 * Why a new copy failed: what happened to traffic (`rolling` keeps serving the previous version,
 * `recreate` is down until rollback puts it back, and a first deploy has no previous version),
 * where its lines are, what to check, and the builder hint.
 */
function healthFailed(plan: DeployPlan, stays = false, hasPrevious = true): string {
  const path = healthPath(plan);
  const traffic = !hasPrevious
    ? " This is the first deploy, so there is no previous version to serve."
    : plan.deploy.strategy === "rolling"
      ? " It received no traffic: the previous version keeps serving."
      : stays
        ? " The app is down."
        : " The app is down until OpsCrew puts the previous version back.";
  const { port } = requireWebProcess(plan, "the deploy switch");
  return `::error::The new version did not pass its health check (GET ${path} on port ${port}) within ${deployTimeoutSeconds(plan)} seconds, so OpsCrew removed it.${traffic} Its last lines are kept on the server: \`${failedLogs(plan)}\`. Check that the app listens on port ${port} (app.port in ${planFilePath(plan)}, passed to the app as PORT) and answers ${path}. ${builderHint(plan)}`;
}

/** Shown when an app without a web process exits or restarts within 30 seconds (FR-6807). */
function appProcessFailed(plan: DeployPlan, stays = false, hasPrevious = true): string {
  const next = stays
    ? "so the deploy failed."
    : hasPrevious
      ? "so the deploy failed and OpsCrew puts the previous version back, if there is one."
      : "so the deploy failed, and there is no previous version to restore (first deploy).";
  return `::error::The app container did not keep running for ${PROCESS_CHECK_SECONDS} seconds after it started with the new version, ${next} Read its last lines with \`${failedLogs(plan)}\`, then fix the app or its command and push again.`;
}

/** Shown when an app without a web process fails its command health check (FR-6807, #300). */
function appCommandFailed(
  plan: DeployPlan,
  command: string,
  waitSeconds: number,
  stays = false,
  hasPrevious = true,
): string {
  const next = stays
    ? "so OpsCrew removed it and the app is not running."
    : hasPrevious
      ? "so OpsCrew removed it and puts the previous version back."
      : "so OpsCrew removed it. There is no previous version to restore (first deploy), so the app is not running.";
  return `::error::The new version did not pass its health check (\`${command}\`, app.healthCheck in ${planFilePath(plan)}) within ${waitSeconds} seconds, ${next} Its last lines are kept on the server: \`${failedLogs(plan)}\`. Run the command in the container to see why it fails.`;
}

/** The app's site as the server had it before this deploy, while the edge takes the new one. */
const PREVIOUS_SITE = ".site.previous";

/** The app's additions as the server had them before this deploy, as {@link PREVIOUS_SITE}. */
const PREVIOUS_ADDITIONS = ".additions.previous";

/** The server's edge Compose file before this deploy switched its proxy. */
const PREVIOUS_EDGE = ".edge.previous";

/**
 * Makes the certificate the server signs itself (`usesSelfSignedOriginCertificate`, #607), under the
 * edge's lock: when there is none, when the site's hostnames changed, and a year before it ends.
 */
function selfSignedCertificate(plan: DeployPlan, restoreRoute: readonly string[]): string[] {
  const dir = `${EDGE}/tls/${originCertificateFolder(plan)}`;
  const hosts = siteHosts(plan);
  const names = shellQuote(hosts.join(" "));
  const san = shellQuote(`subjectAltName=${hosts.map((host) => `DNS:${host}`).join(",")}`);
  return [
    `  if [ ! -s ${dir}/origin.key ] || [ "$(cat ${dir}/names 2> /dev/null)" != ${names} ] ||`,
    `    ! openssl x509 -checkend 31536000 -noout -in ${dir}/origin.pem > /dev/null 2>&1; then`,
    "    if ! (",
    `      umask 077 && mkdir -p ${dir} &&`,
    `        openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -sha256 -days 3650 -subj ${shellQuote(`/CN=${plan.app.name}`)} -addext ${san} -keyout ${dir}/origin.key.new -out ${dir}/origin.pem.new 2> /dev/null &&`,
    `        mkdir -p ${dir}/${RELOAD_MARKER} && mv -f ${dir}/origin.key.new ${dir}/origin.key && mv -f ${dir}/origin.pem.new ${dir}/origin.pem &&`,
    `        printf '%s\\n' ${names} > ${dir}/names`,
    "    ); then",
    ...restoreRoute.map((line) => `      ${line}`),
    `      echo "The server could not make the certificate it serves to its edge, so the site stays as it was. Install openssl on the server (apt-get install openssl), then deploy again."`,
    "      exit 1",
    "    fi",
    "  fi",
  ];
}

/**
 * The uploaded edge Compose file with the server's larger Caddy memory limit
 * ({@link caddyLimitCommands}), which the deploy compares and installs in its place.
 */
const RESOLVED_EDGE = ".edge.resolved";

/**
 * Caddy's lines in the edge's Compose file, as a `sed` address: from its service's key to the next
 * line indented less than its settings (the next service, or the file's next key).
 */
const CADDY_SERVICE = "/^  caddy:$/,/^ \\{0,2\\}[^ ]/";

/**
 * Before a deploy compares its uploaded edge file with the server's: Caddy's memory limit, the
 * app's `target.caddyMemoryMb` in the uploaded file, else the server's when that is larger and
 * another app has a site on the edge. Every app on a server shares its Caddy, so a deploy never
 * lowers a limit another app raised, and the server's file stays the same whichever app deploys
 * (a smaller copy would otherwise replace it at every deploy, and recreate Caddy). With no other
 * app on the edge, the app's own limit is the server's, so lowering it takes effect.
 * `$_edge_file` is then the file to compare and install: the upload, or {@link RESOLVED_EDGE}.
 */
function caddyLimitCommands(app: string): string[] {
  const limit = (file: string) =>
    `sed -n '${CADDY_SERVICE}s/^    mem_limit: \\([0-9][0-9]*\\)m$/\\1/p' ${file} 2> /dev/null | head -n 1`;
  const set = (key: string) =>
    `-e '${CADDY_SERVICE}s/^    ${key}: .*/    ${key}: '"$_caddy_server"'m/'`;
  return [
    "  _edge_file=edge/compose.yaml",
    `  _caddy_mine="$(${limit("edge/compose.yaml")})"`,
    `  _caddy_server="$(${limit(`${EDGE}/compose.yaml`)})"`,
    '  _caddy_others=""',
    `  for _site in ${EDGE}/sites/*.caddy; do`,
    `    if [ -f "$_site" ] && [ "$_site" != ${EDGE}/sites/${app}.caddy ]; then _caddy_others=1; fi`,
    "  done",
    '  if [ -n "$_caddy_others" ] && [ -n "$_caddy_mine" ] && [ -n "$_caddy_server" ] && [ "$_caddy_server" -gt "$_caddy_mine" ]; then',
    `    sed ${set("mem_limit")} ${set("memswap_limit")} edge/compose.yaml > ${RESOLVED_EDGE}`,
    `    _edge_file=${RESOLVED_EDGE}`,
    `    echo "Caddy keeps this server's memory limit of $_caddy_server MB, which is larger than this app's $_caddy_mine MB (target.caddyMemoryMb): the OpsCrew apps on the server share it."`,
    "  fi",
  ];
}

/**
 * Preserves the `/run/opscrew/unlocked` read-only bind mount in the shared edge Compose file on
 * Caddy and nginx whenever ANY app on the server has encryption at rest (a sibling `.crypt`
 * folder), so a second, unencrypted app's deploy never drops the mount (feature 081, shared
 * servers).
 */
function cryptEdgeMountCommands(initializeEdgeFile: boolean): string[] {
  return [
    ...(initializeEdgeFile ? ["  _edge_file=edge/compose.yaml"] : []),
    '  _edge_crypt=""',
    "  for _cd in ../*/.crypt; do",
    '    if [ -d "$_cd" ]; then _edge_crypt=1; break; fi',
    "  done",
    `  if [ -n "$_edge_crypt" ] && ! grep -Fq ${shellQuote(UNLOCKED_EDGE_MOUNT)} "$_edge_file" 2> /dev/null; then`,
    `    awk '/^[ ]*- \\.\\/tls:.*:ro$/ { print; print "      - ${UNLOCKED_EDGE_MOUNT}"; next } { print }' "$_edge_file" > ${RESOLVED_EDGE}.crypt && mv -f ${RESOLVED_EDGE}.crypt ${RESOLVED_EDGE}`,
    `    if ! grep -Fq ${shellQuote(UNLOCKED_EDGE_MOUNT)} ${RESOLVED_EDGE} 2> /dev/null; then echo "::error::Could not add ${UNLOCKED_EDGE_MOUNT} to the shared edge Compose file." >&2; exit 1; fi`,
    `    _edge_file=${RESOLVED_EDGE}`,
    "  fi",
  ];
}

/**
 * Preserves the dedicated `opscrew-edge-host` network on the shared edge proxy service, and on
 * OpenLiteSpeed's relay (never on `kamal-proxy` or `certbot`), when another app on the same server
 * deploys without a native public admin page (feature 120 wave 2, Round-2 L1). Triggers if `opscrew-edge-host` already exists on
 * Docker or the server's `/srv/edge/compose.yaml` already attaches it. The proxy then stays on it
 * after the last such page is gone, on purpose: nothing but the proxy and that relay ever joins it,
 * the relay sends only the proxy's requests to the host, and closing a page removes its firewall
 * rules, so the network alone reaches nothing.
 */
function edgeHostNetworkCommands(proxy: EdgeProxy, initializeEdgeFile: boolean): string[] {
  // OpenLiteSpeed's relay takes the page's WebSockets there.
  const relay = proxy === "openlitespeed" ? ` || ($1 == "${RELAY_SERVICE}:")` : "";
  const awkProgram = `/^  [a-z0-9-]+:$/ { s = ($1 == "${proxy}:")${relay} } /^[^ ]/ { s = 0; n = ($0 == "networks:") } s && /^      - ${EDGE_PROJECT}$/ { print; print "      - ${EDGE_HOST_NETWORK}"; next } n && /^    external: true$/ { print; print "  ${EDGE_HOST_NETWORK}:\\n    external: true"; n = 0; next } { print }`;
  return [
    ...(initializeEdgeFile ? ["  _edge_file=edge/compose.yaml"] : []),
    `  if ! grep -Fq ${shellQuote(EDGE_HOST_NETWORK)} "$_edge_file" 2> /dev/null && { grep -Fq ${shellQuote(EDGE_HOST_NETWORK)} ${EDGE}/compose.yaml 2> /dev/null || [ "$(docker network inspect ${EDGE_HOST_NETWORK} --format '{{(index .IPAM.Config 0).Subnet}}' 2> /dev/null || true)" = ${shellQuote(EDGE_HOST_SUBNET)} ]; }; then`,
    `    awk ${shellQuote(awkProgram)} "$_edge_file" > ${RESOLVED_EDGE}.hostnet && mv -f ${RESOLVED_EDGE}.hostnet ${RESOLVED_EDGE}`,
    // Both places: with only the list at the end, Compose would take the proxy off the network.
    `    if ! grep -Fxq ${shellQuote(`      - ${EDGE_HOST_NETWORK}`)} ${RESOLVED_EDGE} 2> /dev/null || ! grep -Fxq ${shellQuote(`  ${EDGE_HOST_NETWORK}:`)} ${RESOLVED_EDGE}; then echo "::error::Could not preserve ${EDGE_HOST_NETWORK} in the shared edge Compose file." >&2; exit 1; fi`,
    `    _edge_file=${RESOLVED_EDGE}`,
    "  fi",
  ];
}

/** The app's site file in the repository, for the messages. */
function siteFile(plan: DeployPlan): string {
  return `${runtimeDir(plan)}/edge/sites/${plan.app.name}.${EDGE_PROXIES[edgeProxy(plan)].site}`;
}

/** Shown when the edge did not start or refused the app's site; names no server and no secret. */
function edgeFailed(plan: DeployPlan, additions: boolean): string {
  const { label } = EDGE_PROXIES[edgeProxy(plan)];
  const yours = additions ? ` or your additions (${additionsPath(plan)})` : "";
  return `::error::OpsCrew's shared edge on the server (${label} and kamal-proxy, in ${EDGE}) did not start or did not accept this app's site (${siteFile(plan)})${yours}, so the new version was not started, the previous version keeps serving and ${label} keeps the site it had. The error is above: fix its cause (for example a port another program uses, or a hostname another app on the server serves) and push again.`;
}

/**
 * The proxies a switch to `proxy` replaces, as its script knows them: OpenLiteSpeed's any other;
 * Caddy's and nginx's only each other, as before OpenLiteSpeed (FR-2714 keeps their files as they
 * were), so after a switch from OpenLiteSpeed to either, its site files stay unused and the
 * messages name the other one.
 */
function replacedProxies(proxy: EdgeProxy): EdgeProxy[] {
  return proxy === "openlitespeed" ? otherProxies(proxy) : [proxy === "caddy" ? "nginx" : "caddy"];
}

/**
 * A line that prints `message(from)`, `from` naming the proxy a switch replaces: on OpenLiteSpeed
 * the one the server ran (`$from`, from the stamp of its edge file), else
 * {@link replacedProxies}' one.
 */
function sayFrom(plan: DeployPlan, message: (from: string) => string): string {
  const proxy = edgeProxy(plan);
  if (proxy === "openlitespeed") return `printf ${printfFormat(message("%s"))} "$from"`;
  const [from = proxy] = replacedProxies(proxy);
  return `echo ${shellQuote(message(EDGE_PROXIES[from].label))}`;
}

/**
 * Shown when the deploy switches the server's proxy from `from` (research.md R5): the
 * interruption, which the plan stated before its approval.
 */
function switchNotice(plan: DeployPlan, from: string): string {
  const proxy = edgeProxy(plan);
  const to = EDGE_PROXIES[proxy].label;
  const issuer = proxy === "caddy" ? "Caddy gets" : "certbot gets";
  return `::notice::OpsCrew switches this server's proxy from ${from} to ${to} (target.edge in ${planFilePath(plan)}). kamal-proxy and the apps keep running; the sites stop for a few seconds while ${to} starts, and hostnames not proxied by Cloudflare have no HTTPS for under a minute while ${issuer} their certificates.`;
}

/** Shown when the switch failed and the server's previous proxy, `from`, is back. */
function switchFailed(plan: DeployPlan, from: string): string {
  const to = EDGE_PROXIES[edgeProxy(plan)].label;
  return `::error::The switch to ${to} did not work, so the server keeps ${from} as its proxy.`;
}

/**
 * Let's Encrypt's limits that a failed first certificate can meet (https://letsencrypt.org/docs/rate-limits/,
 * checked 2026-10-21).
 */
const LETS_ENCRYPT_LIMITS =
  "Let's Encrypt issues at most 5 certificates a week for the same hostnames and allows 5 failed validations an hour for each hostname: when certbot's reason names a rate limit, wait until it passes, then push again. Otherwise check that the hostnames' DNS records point to this server and that port 80 reaches it, then push again.";

/**
 * Shown when certbot did not get the app's certificate; `site` says what visitors get meanwhile.
 */
function certbotFailed(hosts: readonly string[], site: string): string {
  return `::error::certbot could not get the certificate for ${hosts.join(", ")}, so ${site}, and the new version was not started. certbot's reason is above. ${LETS_ENCRYPT_LIMITS}`;
}

/** Shown when the proxy refused the site with certbot's new certificate, after certbot got it. */
function tlsSiteFailed(plan: DeployPlan): string {
  const { label } = EDGE_PROXIES[edgeProxy(plan)];
  return `::error::${label} did not accept this app's site (${siteFile(plan)}) with certbot's certificate, so the site it had stays (on HTTP only before its first certificate), and the new version was not started. ${label}'s error is above: fix its cause and push again.`;
}

/** The app's origin TLS files in `/srv/edge/tls/<app>`, as a shell word list. */
const TLS_FILES = "origin.pem origin.key pull.pem";

/** On this computer, the app's leaf certificate and key in the edge's `tls/<app>`, the same way. */
const LOCAL_TLS_FILES = `${LOCALHOST_TLS.certificate} ${LOCALHOST_TLS.key}`;

/**
 * How the deploy reloads the server's proxy: each keeps its running configuration on an error.
 * Caddy loads it through its admin API ({@link CADDY_RELOAD}). OpenLiteSpeed runs its edge's own
 * check and graceful restart (ADR 0031 D2).
 */
const RELOAD: Record<EdgeProxy, string> = {
  caddy: `edge exec -T caddy ${CADDY_RELOAD} < /dev/null`,
  nginx: "edge exec -T nginx sh -c 'nginx -t -q && nginx -s reload' < /dev/null",
  openlitespeed: `edge exec -T openlitespeed ${OPENLITESPEED_COMMAND.reload} < /dev/null`,
};

/**
 * A folder beside a certificate that is there from before its files change until the proxy has
 * loaded them (#607), so that a deploy cut off in between, or a reload that failed, is made up for.
 * The server's own renewals keep one of the same name.
 */
const RELOAD_MARKER = ".reload";

/**
 * Set by the deploy while a certificate has its {@link RELOAD_MARKER}: Caddy skips a configuration
 * that didn't change, and with it the new files, unless told to load it again; a reload for nothing
 * would end the open connections of the server's other apps.
 */
const NEW_CERTIFICATE = "_new_certificate";
const CADDY_RELOAD_FILES = `edge exec -T caddy ${CADDY_RELOAD} \${${NEW_CERTIFICATE}:+-H Cache-Control:must-revalidate} < /dev/null`;

/** What the upload left for the app's edge besides its site. */
export interface EdgeFiles {
  /**
   * The upload left the app's origin certificate and key in `/srv/edge/tls/<app>/` as
   * `origin.pem.new` and `origin.key.new`, and `pull.pem` in the app's `edge/tls/`.
   */
  originTls: boolean;
  /**
   * The upload left the app's shared-header origin-verification snippet in `/srv/edge/tls/<app>/`
   * as `origin-token.<ext>.new`, swapped into place under the edge lock before reloading the proxy.
   */
  originToken?: boolean;
  /**
   * The upload left the user's additions in the app's folder (`additions.caddy`, `.nginx` or
   * `.openlitespeed`).
   */
  additions: boolean;
  /**
   * HTTP Basic Auth (055): `true` swaps `basic-auth.<ext>.new` into `/srv/edge/tls/<app>/` under
   * the edge lock (restoring on reload failure and cleaning up another proxy's stale basic-auth
   * file on proxy switch); absent/`false` emits no basic-auth lines.
   */
  basicAuth?: boolean;
  /**
   * nginx and OpenLiteSpeed: the hostnames certbot gets the app's certificate for, and the
   * account's contact email; the upload left the app's site before its first certificate as
   * `edge/sites/<app>.http.conf` (`.http.vhconf`).
   */
  certbot?: { hosts: readonly string[]; email?: string | undefined } | undefined;
  /**
   * The localhost target (required there): the app's hostname on this computer. `opscrew provision`
   * leaves its new leaf certificate and key where `localhostTlsUpload` says.
   */
  localhost?: LocalhostSite | undefined;
}

/**
 * The shared edge, under a lock other apps' deploys wait for:
 * 1. creates the network `opscrew-edge` when missing; on nginx, writes the deploy user's uid and
 *    gid to `/srv/edge/.env`, which the edge's Compose file runs nginx and certbot as (on
 *    OpenLiteSpeed certbot only, on a server);
 * 2. puts the uploaded edge Compose file (`edge/compose.yaml` in the app's folder) in `/srv/edge`
 *    when the server's runs another proxy (the switch, offered only while the server holds this
 *    one OpsCrew app), when its {@link EDGE_VERSION_KEY} is larger than the server's, so an app
 *    with an older OpsCrew never downgrades the edge, or when it is the same version with other
 *    content (the ports of another access mode, or Cloudflare's addresses, which all the server's
 *    apps share);
 * 3. puts the app's new origin certificate, its key and `pull.pem` in `/srv/edge/tls/<app>`, so no
 *    other app's reload sees a certificate without its key, or, without origin TLS, takes the
 *    app's old ones out;
 * 4. on nginx and OpenLiteSpeed, gives the deploy user certbot's volumes (Docker creates them owned
 *    by root);
 * 5. puts the app's site and its additions in `/srv/edge/sites`, or takes old additions out
 *    (OpenLiteSpeed's site is three files, `<app>.vhconf`, `.vhost` and `.map`); with certbot's
 *    hostnames, the site before the first certificate until certbot has it;
 * 6. starts the edge (Compose recreates only what changed, and removes the replaced proxy's
 *    containers after a switch) and reloads the proxy;
 * 7. with certbot's hostnames, certbot gets or renews the app's certificate (the first one, and
 *    hostnames added since; once more when another certbot held its lock), then the HTTPS site
 *    goes in;
 * 8. the site files of the app for the proxies a switch replaces go ({@link replacedProxies}), and
 *    the app's earlier origin TLS files.
 *
 * When the start or the reload fails, the app's previous site, additions and origin TLS files go
 * back (or the new ones go, when it had none), so the proxy never keeps a site it refused. After a
 * switch, any failure, also certbot's, puts the previous proxy back with its files, so it serves
 * HTTPS as before. On this computer the app's leaf certificate and key take the origin files'
 * place, swapped in only when the deploy left new ones (`opscrew provision` does; a deploy on the
 * local runner keeps the edge's), there is no certbot, and the lock is taken only where `flock`
 * exists (Git for Windows and macOS have none; the local deploy serialises itself there).
 */
/**
 * POSIX sh function `filter_active_upstreams <site-file>` emitted for multi-copy edge apps
 * (ADR 0042 D8): when {@link ACTIVE_COPIES_FILE} exists on `app`, filters the copied edge site
 * file so only primary `app` plus the copy servers listed in `active-copies` receive traffic.
 * When `active-copies` is absent, all kept copies stay active; a copy on a created server
 * (feature 100) gets traffic only while the file names it.
 */
function filterActiveUpstreamsFunction(plan: DeployPlan): string[] {
  const proxy = edgeProxy(plan);
  const alias = appProxyAlias(plan.app.name);
  const remote = remoteWebCopies(plan);
  const copies = remote.map(({ name, upstream }, idx) => ({
    name,
    upstream,
    worker: `proxy::${alias}-${idx + 1}`,
  }));
  const read = [
    '  _active=" "',
    '  while IFS= read -r _ac_line || [ -n "$_ac_line" ]; do',
    '    case "$_ac_line" in "" | -* | *[!a-z0-9-]*) continue ;; esac',
    '    _active="${_active}${_ac_line} "',
    `  done < ${ACTIVE_COPIES_FILE}`,
  ];
  const kept = remote.filter((copy) => !copy.created).map((copy) => copy.name);
  const active =
    kept.length === remote.length
      ? [`  [ -f ${ACTIVE_COPIES_FILE} ] || return 0`, ...read]
      : [
          `  if [ -f ${ACTIVE_COPIES_FILE} ]; then`,
          ...read.map((line) => `  ${line}`),
          "  else",
          `    _active="${[" ", ...kept.map((name) => `${name} `)].join("")}"`,
          "  fi",
        ];
  const body =
    proxy === "openlitespeed"
      ? [
          `  _workers="proxy::${alias}-0"`,
          ...copies.map(
            (copy) =>
              `  case "$_active" in *" ${copy.name} "*) _workers="$_workers, ${copy.worker}" ;; esac`,
          ),
          '  _tmp="${_site}.upstreams"',
          `  WORKERS="$_workers" awk '/^[ \\t]*workers[ \\t]+/ { match($0, /^[ \\t]*workers[ \\t]+/); print substr($0, 1, RLENGTH) ENVIRON["WORKERS"]; next } { print }' "$_site" > "$_tmp" && mv -f "$_tmp" "$_site"`,
        ]
      : [
          '  _drop=" "',
          ...copies.map(
            (copy) =>
              `  case "$_active" in *" ${copy.name} "*) ;; *) _drop="\${_drop}${copy.upstream} " ;; esac`,
          ),
          '  if [ "$_drop" != " " ]; then',
          '    _tmp="${_site}.upstreams"',
          ...(proxy === "caddy"
            ? [
                `    DROP="$_drop" awk '/^[ \\t]*reverse_proxy / { out = ""; match($0, /^[ \\t]*/); indent = substr($0, 1, RLENGTH); n = split($0, parts, /[ \\t]+/); for (i = 1; i <= n; i++) { if (parts[i] == "") continue; if (index(ENVIRON["DROP"], " " parts[i] " ") > 0) continue; out = (out == "" ? parts[i] : out " " parts[i]) } print indent out; next } { print }' "$_site" > "$_tmp" && mv -f "$_tmp" "$_site"`,
              ]
            : [
                `    DROP="$_drop" awk '/^[ \\t]*server[ \\t]+/ { if (index(ENVIRON["DROP"], " " $2 " ") > 0) next } { print }' "$_site" > "$_tmp" && mv -f "$_tmp" "$_site"`,
              ]),
          "  fi",
        ];
  return ["filter_active_upstreams() {", '  _site="$1"', ...active, ...body, "}"];
}

/**
 * The shell functions of the Docker networks with IPv6, for a script of a deploy that makes one. On
 * a server OpsCrew didn't create they act only once the user approved what Docker changes there.
 * The script decides that on the server, so a move between the two keeps the same workflow.
 */
function publicNetworkFunctions(plan: DeployPlan): string[] {
  if (!makesIpv6Network(plan)) return [];
  return publicNetworkShell({ approved: IPV6_APPROVED_FILE, created: CREATED_SERVER_MARK });
}

/** The front proxy's public network, as `public_network` and its check take it. */
const EDGE_PUBLIC = `${EDGE_PUBLIC_NETWORK} ${EDGE_PROJECT}`;

/**
 * The front proxy's public network, before anything uses the edge. On nginx it has IPv6 only once
 * every other app's site listens there (one an older OpsCrew wrote doesn't, and nginx would refuse
 * its visitors over IPv6).
 */
function edgePublicNetwork(plan: DeployPlan): string[] {
  if (!ipv6Edge(plan)) return [];
  if (edgeProxy(plan) !== "nginx") return [`  public_network ${EDGE_PUBLIC}`];
  return [
    "  _older=",
    `  for f in ${EDGE}/sites/*.conf; do`,
    `    case "$f" in */${plan.app.name}.conf) continue ;; esac`,
    `    if [ -f "$f" ] && ! grep -Fq ${NGINX_IPV6_DIR}/ "$f"; then _older="$_older $(basename "$f" .conf)"; fi`,
    "  done",
    '  if [ -n "$_older" ]; then',
    `    if [ -e /proc/net/if_inet6 ]; then echo "::notice::Visitors over IPv6 reach this server's apps from an address of Docker's until each of these is deployed with this OpsCrew too:$_older."; fi`,
    `    public_network ${EDGE_PUBLIC} no`,
    "  else",
    `    public_network ${EDGE_PUBLIC}`,
    "  fi",
  ];
}

/**
 * `put <new> <live> [<change>]` (POSIX sh): a copy of `<new>` in the edge's folder in place of the
 * file `<live>`, whole or not at all (#789): every app on the server is served from these, and a
 * full disk would leave a file written in place cut short. The copy is made beside it under a name
 * no proxy includes, changed there by the function `<change>` if one is named, and renamed. Each
 * proxy mounts the folders `sites` and `tls`, so it sees the renamed file, and only the server's
 * own `docker compose` reads the other files.
 */
const PUT_BESIDE: readonly string[] = [
  "put() {",
  '  if cp "$1" "$2.new" && { [ -z "${3:-}" ] || "$3" "$2.new"; } && mv -f "$2.new" "$2"; then return 0; fi',
  '  rm -f "$2.new" "$2.new.upstreams"',
  "  return 1",
  "}",
];

/**
 * Before the edge step changes anything: whether the disk has room for its files, once new and once
 * for the copies it keeps of the earlier ones. The files belong together (a site names its
 * certificate), so a disk that fills up between two of them would break the edge's next reload.
 */
function edgeRoom(
  plan: DeployPlan,
  more: readonly string[],
  restoreRoute: readonly string[],
): string[] {
  const room = `${EDGE}/.room-${plan.app.name}`;
  const files = ["edge", ...more].join(" ");
  return [
    `  rm -rf ${room}`,
    `  if ! (umask 077 && mkdir -p ${room}/new ${room}/kept && cp -R ${files} ${room}/new/ && cp -R ${files} ${room}/kept/); then`,
    `    rm -rf ${room}`,
    ...restoreRoute.map((line) => `    ${line}`),
    `    echo ${shellQuote("The server's disk is full, so its shared edge and this app's site stay as they were. Free some space on it (docker system df shows what Docker uses) or give it a larger disk, then run the deploy again.")}`,
    "    exit 1",
    "  fi",
    `  rm -rf ${room}`,
  ];
}

function edgeCommands(plan: DeployPlan, o: EdgeFiles): string[] {
  const hasWebSite = linuxGsmOf(plan) === undefined && webProcessOf(plan) !== undefined;
  const publicPages = publicAdminPortsOf(plan);
  if (!hasWebSite && publicPages.length === 0) {
    const app = plan.app.name;
    const exts = [
      ...new Set([
        ...Object.values(EDGE_PROXIES).map((p) => p.site),
        ...OPENLITESPEED_SITE_FILES,
        "additions",
      ]),
    ].join(" ");
    return [
      `if [ -d ${EDGE}/sites ]; then`,
      "  (",
      `    ${takeEdgeLock(plan)}`,
      "    _had_site=0",
      `    for _ext in ${exts}; do`,
      `      if [ -f ${EDGE}/sites/${app}.$_ext ]; then`,
      `        rm -f ${EDGE}/sites/${app}.$_ext`,
      "        _had_site=1",
      "      fi",
      "    done",
      ...(hasAdminPagesOrHistory(plan)
        ? [
            `    for _vh in ${EDGE}/sites/${app}_admin_*.vhconf; do`,
            '      if [ -e "$_vh" ] || [ -L "$_vh" ]; then',
            '        rm -f "$_vh"',
            "        _had_site=1",
            "      fi",
            "    done",
          ]
        : []),
      `    if [ "$_had_site" -eq 1 ] && [ -f ${EDGE}/compose.yaml ]; then`,
      `      _proxy="$(sed -n 's/^${EDGE_PROXY_KEY}: //p' ${EDGE}/compose.yaml 2> /dev/null || true)"`,
      '      case "$_proxy" in',
      `        caddy) ${RELOAD.caddy} || true ;;`,
      `        nginx) ${RELOAD.nginx} || true ;;`,
      `        openlitespeed) ${RELOAD.openlitespeed} || true ;;`,
      "      esac",
      `      ${sharedKamalProxy(`remove ${app}`)} > /dev/null 2>&1 || true`,
      "    fi",
      `  ) 9> ${EDGE}/.lock`,
      "fi",
    ];
  }
  const proxy = edgeProxy(plan);
  const { site: ext } = EDGE_PROXIES[proxy];
  const app = plan.app.name;
  const site = `${EDGE}/sites/${app}.${ext}`;
  const adminOlsVhosts =
    proxy === "openlitespeed" ? publicPages.map((page) => adminPageOlsVhost(app, page.name)) : [];
  const local = plan.target.provider === "localhost";
  const hasCryptEdge = !local && (proxy === "caddy" || proxy === "nginx");
  const hasEdgeHostPreserve = !local;
  /** The edge file the deploy compares and installs: resolved when Caddy limits, shared crypt mounts, or shared opscrew-edge-host apply. */
  const edgeUpload =
    proxy === "caddy" || hasCryptEdge || hasEdgeHostPreserve
      ? '"$_edge_file"'
      : "edge/compose.yaml";
  /**
   * OpenLiteSpeed's other site files, the same before and after certbot's first certificate: kept
   * as the server had them as `.site.previous.<file>`.
   */
  const shared = proxy === "openlitespeed" ? OPENLITESPEED_SITE_FILES.join(" ") : undefined;
  const additions = `${EDGE}/sites/${app}.additions`;
  const tls = `${EDGE}/tls/${app}`;
  const tlsFiles = local ? LOCAL_TLS_FILES : TLS_FILES;
  const originTokenFile = o.originToken === true && !local ? ORIGIN_TOKEN_FILE[proxy] : undefined;
  const basicAuthFile = BASIC_AUTH_FILE[proxy];
  const hasBasicAuth = o.basicAuth === true;
  const otherBasicAuthFiles = [
    ...new Set(
      replacedProxies(proxy)
        .map((p) => BASIC_AUTH_FILE[p])
        .filter((f) => f !== basicAuthFile),
    ),
  ];
  /** The upload left new TLS files as `<file>.new`. */
  const newTls = local || o.originTls;
  const replacesCertificate =
    proxy === "caddy" && !local && (o.originTls || usesSelfSignedOriginCertificate(plan));
  const marker = `${
    usesSelfSignedOriginCertificate(plan) ? `${EDGE}/tls/${originCertificateFolder(plan)}` : tls
  }/${RELOAD_MARKER}`;
  const stamp = (key: string, file: string) => `sed -n 's/^${key}: //p' ${file}`;
  /** Puts `previous` back as `file`, or removes `file` when it had none. */
  const restore = (previous: string, file: string) =>
    `if [ -f ${previous} ]; then mv -f ${previous} ${file}; else rm -f ${file}; fi`;
  /**
   * The app's previous route, site, additions and TLS files back, indented by `pad`: restores the
   * route on this app's kamal-proxy to `$old` (if rolling had a previous container) BEFORE putting
   * the previous site file back, so traffic never points at a removed container or a missing route.
   */
  const hosts = hasWebSite ? proxyHosts(plan, o.localhost) : "";
  const restoreRoute = hasWebSite
    ? [
        'if [ "${_switch_mode:-}" = rolling ]; then',
        '  if [ -n "${old:-}" ]; then',
        "    _old_first=\"$(printf '%s' \"$old\" | awk '{print $1}')\"",
        '    _old_name="$(docker inspect --format \'{{.Name}}\' "$_old_first" 2> /dev/null || true)"',
        '    if [ -n "$_old_name" ]; then',
        `      ${kamalProxy(`deploy ${app} --target "\${_old_name#/}:${requireWebProcess(plan, "the deploy switch").port}"${hosts} ${deployOptions(plan, "the deploy switch")}`)} > /dev/null 2>&1 || true`,
        "    fi",
        "  else",
        `    ${kamalProxy(`remove ${app}`)} > /dev/null 2>&1 || true`,
        "  fi",
        '  if [ -n "${new:-}" ]; then docker rm -f "$new" > /dev/null 2>&1 || true; fi',
        "fi",
      ]
    : [];
  const restoreFiles = (pad: string) =>
    [
      ...restoreRoute,
      restore(PREVIOUS_SITE, site),
      ...(shared === undefined
        ? []
        : [
            `for f in ${shared}; do`,
            `  ${restore(`${PREVIOUS_SITE}.$f`, `${EDGE}/sites/${app}.$f`)}`,
            "done",
          ]),
      ...(proxy === "nginx" && ipv6Edge(plan)
        ? [
            `if [ -f ${site} ] && ! grep -Fq ${NGINX_IPV6_DIR}/ ${site}; then public_network ${EDGE_PUBLIC} no || true; fi`,
          ]
        : []),
      restore(PREVIOUS_ADDITIONS, additions),
      `for f in ${tlsFiles}; do`,
      `  if [ -f ${tls}/$f.previous ]; then mv -f ${tls}/$f.previous ${tls}/$f; else rm -f ${tls}/$f; fi`,
      "done",
      ...(originTokenFile === undefined
        ? []
        : [
            `if [ -f ${tls}/${originTokenFile}.previous ]; then mv -f ${tls}/${originTokenFile}.previous ${tls}/${originTokenFile}; else rm -f ${tls}/${originTokenFile}; fi`,
          ]),
      ...(hasBasicAuth
        ? [
            `if [ -f ${tls}/${basicAuthFile}.previous ]; then mv -f ${tls}/${basicAuthFile}.previous ${tls}/${basicAuthFile}; else rm -f ${tls}/${basicAuthFile}; fi`,
          ]
        : []),
    ].map((line) => `${pad}${line}`);
  /** After a switch: the server's previous edge file back, which starts its proxy again. */
  const restoreEdge = (pad: string) =>
    [
      `mv -f ${PREVIOUS_EDGE} ${EDGE}/compose.yaml`,
      "edge up -d --wait --remove-orphans || true",
    ].map((line) => `${pad}${line}`);
  const certbot =
    !local && proxy !== "caddy" && o.certbot !== undefined && o.certbot.hosts.length > 0;
  /** A one-off container of the edge's certbot service. */
  const certbotRun = (args: string) => `edge run --rm --no-deps -T ${args} < /dev/null`;
  // nginx runs as the deploy user, and certbot beside nginx and OpenLiteSpeed on a server.
  const deployUser =
    proxy === "nginx" || (proxy === "openlitespeed" && !local)
      ? [
          `  printf 'OPSCREW_DEPLOY_UID=%s\\nOPSCREW_DEPLOY_GID=%s\\n' "$(id -u)" "$(id -g)" > ${EDGE}/.env.new`,
          `  mv -f ${EDGE}/.env.new ${EDGE}/.env`,
        ]
      : [];
  const filter = edgeAutoscaleCopies(plan) ? " filter_active_upstreams" : "";
  /** The app's uploaded site files in place. */
  const putSites = (suffix: string) => [
    ...(hasWebSite || proxy !== "openlitespeed"
      ? [`  put edge/sites/${app}.${suffix} ${site}${filter}`]
      : []),
    ...adminOlsVhosts.map(
      (vhost) => `  put edge/sites/${vhost}.${suffix} ${EDGE}/sites/${vhost}.vhconf`,
    ),
  ];
  const installSite = certbot
    ? [
        `  if ${certbotRun(`--entrypoint test certbot -f ${certbotLive(app)}/fullchain.pem`)}; then`,
        ...putSites(ext).map((line) => `  ${line}`),
        "    first=0",
        "  else",
        ...putSites(`http.${ext}`).map((line) => `  ${line}`),
        "    first=1",
        "  fi",
      ]
    : putSites(ext);
  let certificate: string[] = [];
  if (certbot && o.certbot !== undefined) {
    const hosts = o.certbot.hosts;
    // certbot's output is kept to tell its lock apart, and printed: it holds certbot's reason.
    const certonly = `out="$(${certbotRun(`--entrypoint certbot certbot ${certbotCertonly(app, hosts, o.certbot.email)}`)} 2>&1)" || status=$?`;
    certificate = [
      "  status=0",
      `  ${certonly}`,
      '  case "$status:$out" in',
      "    0:*) ;;",
      `    *${shellQuote(CERTBOT_LOCKED)}*)`,
      `      printf '%s\\n' "$out"`,
      "      sleep 10",
      "      status=0",
      `      ${certonly}`,
      "      ;;",
      "  esac",
      `  printf '%s\\n' "$out"`,
      '  if [ "$status" -ne 0 ]; then',
      `    if [ -f ${PREVIOUS_EDGE} ]; then`,
      ...restoreFiles("      "),
      ...restoreEdge("      "),
      `      ${sayFrom(plan, (from) => certbotFailed(hosts, `the server keeps ${from} as its proxy`))}`,
      '    elif [ "$first" -eq 1 ]; then',
      ...restoreRoute.map((line) => `      ${line}`),
      `      echo ${shellQuote(certbotFailed(hosts, "the site stays on HTTP only"))}`,
      "    else",
      ...restoreRoute.map((line) => `      ${line}`),
      `      echo ${shellQuote(certbotFailed(hosts, "the site keeps its current certificate (which may not cover every hostname)"))}`,
      "    fi",
      "    exit 1",
      "  fi",
      `  ${certbotRun(`--entrypoint sh certbot -c ${shellQuote(certbotRenewBefore(app))}`)}`,
      ...putSites(ext),
      `  if ! ${RELOAD[proxy]}; then`,
      `    if [ -f ${PREVIOUS_EDGE} ]; then`,
      ...restoreFiles("      "),
      ...restoreEdge("      "),
      `      ${sayFrom(plan, (from) => switchFailed(plan, from))}`,
      `    elif [ "$first" -eq 0 ] && [ -f ${PREVIOUS_SITE} ]; then`,
      ...restoreRoute.map((line) => `      ${line}`),
      `      mv -f ${PREVIOUS_SITE} ${site}`,
      `      ${RELOAD[proxy]} || true`,
      "    else",
      ...restoreRoute.map((line) => `      ${line}`),
      `      put edge/sites/${app}.http.${ext} ${site}`,
      `      ${RELOAD[proxy]} || true`,
      "    fi",
      `    echo ${shellQuote(tlsSiteFailed(plan))}`,
      "    exit 1",
      "  fi",
    ];
  }
  return [
    // Before the edge's Compose mounts them: Docker would create them owned by root.
    `mkdir -p ${EDGE}/sites ${EDGE}/tls`,
    "(",
    `  ${takeEdgeLock(plan)}`,
    ...PUT_BESIDE.map((line) => `  ${line}`),
    ...edgeRoom(plan, o.additions ? [`additions.${proxy}`] : [], restoreRoute),
    `  docker network inspect ${EDGE_PROJECT} > /dev/null 2>&1 || docker network create ${EDGE_PROJECT} > /dev/null`,
    ...(hasPublicNativeAdminPage(plan)
      ? [
          `  docker network inspect ${EDGE_HOST_NETWORK} > /dev/null 2>&1 || docker network create --subnet ${EDGE_HOST_SUBNET} --gateway ${EDGE_HOST_GATEWAY} ${EDGE_HOST_NETWORK} > /dev/null`,
        ]
      : []),
    ...edgePublicNetwork(plan),
    ...deployUser,
    ...(replacesCertificate ? [`  ${NEW_CERTIFICATE}=`] : []),
    ...(usesSelfSignedOriginCertificate(plan) ? selfSignedCertificate(plan, restoreRoute) : []),
    `  uploaded="$(${stamp(EDGE_VERSION_KEY, "edge/compose.yaml")})"`,
    `  current="$(${stamp(EDGE_VERSION_KEY, `${EDGE}/compose.yaml`)} 2> /dev/null || true)"`,
    `  proxy="$(${stamp(EDGE_PROXY_KEY, `${EDGE}/compose.yaml`)} 2> /dev/null || true)"`,
    // OpenLiteSpeed's messages name the proxy the server ran.
    ...(proxy === "openlitespeed"
      ? [
          `  case "$proxy" in ${replacedProxies(proxy)
            .map((p) => `${p}) from=${shellQuote(EDGE_PROXIES[p].label)} ;;`)
            .join(" ")} *) from="$proxy" ;; esac`,
        ]
      : []),
    ...(proxy === "caddy" ? caddyLimitCommands(app) : []),
    ...(hasCryptEdge ? cryptEdgeMountCommands(proxy !== "caddy") : []),
    ...(hasEdgeHostPreserve
      ? edgeHostNetworkCommands(proxy, proxy !== "caddy" && !hasCryptEdge)
      : []),
    `  rm -f ${PREVIOUS_EDGE}`,
    `  if [ -n "$proxy" ] && [ "$proxy" != ${proxy} ]; then`,
    `    ${sayFrom(plan, (from) => switchNotice(plan, from))}`,
    `    cp ${EDGE}/compose.yaml ${PREVIOUS_EDGE}`,
    `    put ${edgeUpload} ${EDGE}/compose.yaml`,
    '  elif [ "$uploaded" -gt "${current:-0}" ]; then',
    `    put ${edgeUpload} ${EDGE}/compose.yaml`,
    `    echo "OpsCrew's shared edge on this server is now version $uploaded."`,
    // The same version with other content: how the server's apps are served changed (they all are
    // served the same way, the host plan refuses anything else), or Cloudflare's addresses did, so
    // this app's copy is the one.
    `  elif [ "$uploaded" -eq "\${current:-0}" ] && ! cmp -s ${edgeUpload} ${EDGE}/compose.yaml; then`,
    `    put ${edgeUpload} ${EDGE}/compose.yaml`,
    `    echo "OpsCrew's shared edge on this server now has this app's settings (its ports, and the Cloudflare addresses it trusts)."`,
    '  elif [ "$uploaded" -lt "${current:-0}" ]; then',
    `    echo "The server's shared edge (version $current) is newer than this app's ($uploaded), so it stays."`,
    "  fi",
    ...(proxy === "caddy" || hasCryptEdge || hasEdgeHostPreserve
      ? [`  rm -f ${RESOLVED_EDGE}`]
      : []),
    ...(caddyDnsModule(plan) !== undefined
      ? [
          `  if [ -f edge/Dockerfile.caddy ]; then put edge/Dockerfile.caddy ${EDGE}/Dockerfile.caddy; fi`,
        ]
      : []),
    // Each file the server has is kept as `<file>.previous` (a stale one goes when it has none),
    // and the uploaded one, if any, takes its place.
    ...(o.originTls && !local ? [`  cp edge/tls/pull.pem ${tls}/pull.pem.new`] : []),
    `  for f in ${tlsFiles}; do`,
    ...(local
      ? [
          // A deploy on the local runner brings no leaf: the edge keeps the one it has.
          `    if [ -f ${tls}/$f ]; then cp ${tls}/$f ${tls}/$f.previous; else rm -f ${tls}/$f.previous; fi`,
          `    if [ -f ${tls}/$f.new ]; then mv -f ${tls}/$f.new ${tls}/$f; fi`,
        ]
      : newTls
        ? [
            // A local rollback (.controllers/start.sh) brings no uploaded .new files: keep the live ones.
            `    if [ -f ${tls}/$f.new ]; then`,
            ...(replacesCertificate && o.originTls
              ? [`      cmp -s ${tls}/$f.new ${tls}/$f || mkdir -p ${marker}`]
              : []),
            `      if [ -f ${tls}/$f ]; then mv -f ${tls}/$f ${tls}/$f.previous; else rm -f ${tls}/$f.previous; fi`,
            `      mv -f ${tls}/$f.new ${tls}/$f`,
            `    elif [ -f ${tls}/$f ]; then`,
            `      (umask 077; cp ${tls}/$f ${tls}/$f.previous)`,
            "    else",
            `      rm -f ${tls}/$f.previous`,
            "    fi",
          ]
        : [
            `    if [ -f ${tls}/$f ]; then mv -f ${tls}/$f ${tls}/$f.previous; else rm -f ${tls}/$f.previous; fi`,
          ]),
    "  done",
    ...(originTokenFile === undefined
      ? []
      : [
          `  if [ -f ${tls}/${originTokenFile}.new ]; then`,
          `    if [ -f ${tls}/${originTokenFile} ]; then mv -f ${tls}/${originTokenFile} ${tls}/${originTokenFile}.previous; else rm -f ${tls}/${originTokenFile}.previous; fi`,
          `    mv -f ${tls}/${originTokenFile}.new ${tls}/${originTokenFile}`,
          `  elif [ -f ${tls}/${originTokenFile} ]; then`,
          `    (umask 077; cp ${tls}/${originTokenFile} ${tls}/${originTokenFile}.previous)`,
          "  else",
          `    rm -f ${tls}/${originTokenFile}.previous`,
          "  fi",
        ]),
    ...(hasBasicAuth
      ? [
          `  if [ -f ${tls}/${basicAuthFile}.new ]; then`,
          `    if [ -f ${tls}/${basicAuthFile} ]; then mv -f ${tls}/${basicAuthFile} ${tls}/${basicAuthFile}.previous; else rm -f ${tls}/${basicAuthFile}.previous; fi`,
          `    mv -f ${tls}/${basicAuthFile}.new ${tls}/${basicAuthFile}`,
          `  elif [ -f ${tls}/${basicAuthFile} ]; then`,
          `    (umask 077; cp ${tls}/${basicAuthFile} ${tls}/${basicAuthFile}.previous)`,
          "  else",
          `    rm -f ${tls}/${basicAuthFile}.previous`,
          "  fi",
        ]
      : []),
    ...(proxy !== "caddy" && !local
      ? [
          `  ${certbotRun(`--user 0:0 --cap-add CHOWN --entrypoint chown certbot "$(id -u):$(id -g)" ${LETSENCRYPT} ${ACME_WEBROOT} ${RELOAD_DIR}`)}`,
        ]
      : []),
    `  rm -f ${PREVIOUS_SITE} ${PREVIOUS_ADDITIONS}`,
    `  if [ -f ${site} ]; then cp ${site} ${PREVIOUS_SITE}; fi`,
    ...(shared === undefined
      ? []
      : [
          `  for f in ${shared}; do`,
          `    rm -f ${PREVIOUS_SITE}.$f`,
          `    if [ -f ${EDGE}/sites/${app}.$f ]; then cp ${EDGE}/sites/${app}.$f ${PREVIOUS_SITE}.$f; fi`,
          "  done",
          `  for f in ${shared}; do put edge/sites/${app}.$f ${EDGE}/sites/${app}.$f; done`,
        ]),
    `  if [ -f ${additions} ]; then cp ${additions} ${PREVIOUS_ADDITIONS}; fi`,
    ...installSite,
    o.additions ? `  put additions.${proxy} ${additions}` : `  rm -f ${additions}`,
    ...(replacesCertificate ? [`  if [ -d ${marker} ]; then ${NEW_CERTIFICATE}=yes; fi`] : []),
    `  if ! edge up -d --wait --remove-orphans || ! ${replacesCertificate ? CADDY_RELOAD_FILES : RELOAD[proxy]}; then`,
    ...restoreFiles("    "),
    `    if [ -f ${PREVIOUS_EDGE} ]; then`,
    ...restoreEdge("      "),
    `      ${sayFrom(plan, (from) => switchFailed(plan, from))}`,
    "    fi",
    `    echo ${shellMessage(edgeFailed(plan, o.additions))}`,
    "    exit 1",
    "  fi",
    ...(ipv6Edge(plan) ? [`  public_network_check ${EDGE_PUBLIC}`] : []),
    ...(replacesCertificate || usesSelfSignedOriginCertificate(plan)
      ? [`  rmdir ${marker} 2> /dev/null || true`]
      : []),
    ...certificate,
    ...(hasAdminPagesOrHistory(plan)
      ? proxy === "openlitespeed"
        ? [
            `  for _vh in ${EDGE}/sites/${app}_admin_*.vhconf; do`,
            '    [ -e "$_vh" ] || [ -L "$_vh" ] || continue',
            `    case " ${adminOlsVhosts.map((v) => `${v}.vhconf`).join(" ")} " in *" $(basename "$_vh") "*) ;; *) rm -f "$_vh" ;; esac`,
            "  done",
          ]
        : [`  rm -f ${EDGE}/sites/${app}_admin_*.vhconf`]
      : []),
    // Only now: a switch that failed above puts the previous proxy back with these files.
    `  rm -f ${replacedProxies(proxy)
      .map((p) => `${EDGE}/sites/${app}.${EDGE_PROXIES[p].site}`)
      .join(
        " ",
      )}${hasBasicAuth && otherBasicAuthFiles.length > 0 ? ` ${otherBasicAuthFiles.map((f) => `${tls}/${f}`).join(" ")}` : ""}`,
    newTls || originTokenFile !== undefined || hasBasicAuth
      ? `  rm -f ${[
          ...tlsFiles.split(" "),
          ...(originTokenFile === undefined ? [] : [originTokenFile]),
          ...(hasBasicAuth ? [basicAuthFile] : []),
        ]
          .map((f) => `${tls}/${f}.previous`)
          .join(" ")}`
      : `  rm -rf ${tls}`,
    `) 9> ${EDGE}/.lock`,
  ];
}

/** How {@link switchCommands} and {@link rollbackCommands} render a script. */
export interface ScriptOptions {
  /** A preview's scripts: no rollback changes a preview's data. */
  preview?: boolean;
  /** OpsCrew's agent (`RenderContext.serverAgent`): its deploy lines, or its removal. */
  serverAgent?: "on" | "removed" | undefined;
  /** Game-server action agent (`RenderContext.gameAgent`): `removed` when deleted from plan. */
  gameAgent?: "removed" | undefined;
  /** No {@link rollbackCommands} runs after a failure: what stopped starts again in this script. */
  noRollbackStep?: boolean;
  /** Logs out of the registry the image (`$1`) names, which isn't always GitHub's. */
  imageRegistry?: boolean;
  /** The image is only on this server (`environment.runner: none`): no registry to log out of. */
  localImage?: boolean;
  /** A deploy job's script: it prints the `opscrew-deployed:` line when it puts nothing live. */
  deployedLine?: boolean;
}

function logout(o: ScriptOptions): string {
  if (o.localImage === true) return ":";
  return o.imageRegistry === true ? IMAGE_REGISTRY_LOGOUT : LOGOUT;
}

/**
 * What the start script's EXIT trap runs: with OpsCrew's agent, the progress's
 * {@link PROGRESS_EXIT} first, then {@link PROCESSES_BACK}, {@link closedExit} and the registry
 * logout.
 */
function exitCommands(plan: DeployPlan, o: ScriptOptions): string[] {
  return [
    ...(o.serverAgent === "on" ? [PROGRESS_EXIT] : []),
    ...(stopsProcessesFirst(plan) ? [PROCESSES_BACK] : []),
    ...(o.preview === true ? [] : closedExit(plan, APP_SERVER)),
    logout(o),
  ];
}

/**
 * Whether a rollback can change the app's data (plan.md 12.4): not in a preview's scripts, with a
 * part a snapshot holds on the app's server ({@link snapshotParts}), down migrations, or data on
 * an extra server a rollback changes ({@link changesOthers}).
 */
function databaseRollback(plan: DeployPlan, o: ScriptOptions): boolean {
  if (o.preview === true) return false;
  return (
    snapshotParts(plan).length > 0 || plan.app.migrations !== undefined || changesOthers(plan, o)
  );
}

/**
 * Whether a rollback can change the data on the app's extra servers (plan.md D7, D13): not in a
 * preview's scripts, with an extra server a rollback's choice changes ({@link rollbackServers}).
 * The workflow saves, and for the snapshot restores, their data from the runner before the start
 * step, and names those it changed in the start script's `$3`, comma-joined.
 */
function changesOthers(plan: DeployPlan, o: ScriptOptions): boolean {
  return o.preview !== true && rollbackServers(plan).length > 0;
}

/** The marker of a rollback's database step, in the app's folder (plan.md 12.4). */
export const DATABASE_CHANGED = ".database.changed";

/**
 * Reads a one-time approval `file` (`<what> <choice> <expiry>`) into `$approved`, `$choice` and
 * `$expiry`, and removes it at once, so it is used once.
 */
export function readApproval(file: string): string[] {
  return [
    'approved=""; choice=""; expiry=""; kept=""',
    `read -r approved choice expiry kept < ${file} || true`,
    `rm -f ${file}`,
  ];
}

/**
 * Runs `refuse` (lines that stop the script) unless `$expiry` is a time after now, in seconds; an
 * expiry of more than ten digits is none.
 */
export function approvalExpiry(refuse: readonly string[]): string[] {
  return [
    'case "$expiry" in "" | *[!0-9]* | ???????????*) expiry=0 ;; esac',
    'if [ "$expiry" -le "$(date +%s)" ]; then',
    ...refuse.map((line) => `  ${line}`),
    "fi",
  ];
}

/**
 * Runs `refuse` (lines that stop the script) when the approval's `$kept` names anything but the
 * app's queues ({@link queueServices}), comma-joined: only those a rollback keeps as they are. None
 * without queues, whose restore reads no `$kept`. Indented by 4 spaces, as its callers' blocks.
 */
function keptCheck(plan: DeployPlan, refuse: readonly string[]): string[] {
  const queues = queueServices(plan);
  if (queues.length === 0) return [];
  return [
    'kept_rest="$kept"',
    'while [ -n "$kept_rest" ]; do',
    `  case "\${kept_rest%%,*}" in ${queues.join(" | ")}) ;; *)`,
    ...refuse.map((line) => `    ${line}`),
    "  ;; esac",
    '  case "$kept_rest" in *,*) kept_rest="${kept_rest#*,}" ;; *) kept_rest="" ;; esac',
    "done",
  ].map((line) => `    ${line}`);
}

/** True when `server` holds a part of one of the app's queues, which a rollback may keep. */
function keepsQueues(plan: DeployPlan, server: string): boolean {
  const queues = queueServices(plan);
  return snapshotParts(plan, server).some((part) => queues.includes(part.name));
}

/**
 * The file in the app's folder on an extra server where `check` leaves the queues the approval
 * keeps, `<target> <kept>`, for `change` ({@link serverRollbackCommands}).
 */
const ROLLBACK_KEPT_FILE = ".rollback-kept";

/** `$parts` without the queues the approval's `$kept` names. */
const KEPT_OUT =
  'parts="$(for kept_part in $parts; do case ",$kept," in *",$kept_part,"*) ;; *) echo "$kept_part" ;; esac; done)"';

/**
 * The approval's check, first in the script: `$target` is `$1`'s digest and `$running` the one
 * `.env` names, if any. In `MODE` `rollback`, {@link ROLLBACK_APPROVAL_FILE} is read and removed
 * at once ({@link readApproval}), so it is used once:
 * - one for another version is ignored with a note, and the rollback keeps the data;
 * - one for `$target` sets `$database` to its choice (`snapshot` with a part a snapshot holds on
 *   the app's server or an extra server's; `migrations` with `app.migrations`), or, past its time
 *   ({@link approvalExpiry}), with another choice, or keeping a service that is not one of the
 *   app's queues ({@link keptCheck}), stops the script before any change: the user approved the
 *   switch and the database step together.
 * With `others` ({@link changesOthers}), `$others` is `$3` with its commas as spaces: the extra
 * servers whose data the workflow changed for this rollback. They must be exactly those the
 * choice changes ({@link rollbackServers}; none to keep the data); otherwise the script stops
 * before any change here, and the workflow's rollback step puts their data back.
 * The deploy's snapshot uses `$target` and `$running` too.
 */
function approvalCheck(plan: DeployPlan, others: boolean, othersAt: number): string[] {
  const snapshotServers = rollbackServers(plan, "snapshot").join(" ");
  const choices = [
    ...(snapshotParts(plan).length > 0 || snapshotServers !== "" ? ["snapshot"] : []),
    ...(plan.app.migrations === undefined ? [] : ["migrations"]),
  ];
  const file = ROLLBACK_APPROVAL_FILE;
  const checkOthers = others
    ? [
        `others="$(printf '%s' "\${${othersAt}:-}" | tr , ' ')"`,
        'case "$database" in',
        `  snapshot) expected=${shellQuote(snapshotServers)} ;;`,
        `  migrations) expected=${shellQuote(rollbackServers(plan, "migrations").join(" "))} ;;`,
        '  *) expected="" ;;',
        "esac",
        'if [ "$others" != "$expected" ]; then',
        `  printf ${printfFormat(`::error::The app's other servers this rollback changed (%s) aren't those this server's one-time approval (${file}) needs (%s), so nothing was changed here, and the rollback step puts their data back. Run opscrew rollback again.`)} "\${others:-none}" "\${expected:-none}"`,
        "  exit 1",
        "fi",
      ]
    : [];
  return [
    `rm -f ${DATABASE_CHANGED}`,
    "database=keep",
    `target="${versionHex(plan, "1")}"`,
    ...snapshotRunning(plan),
    'running="$(snapshot_running)"',
    `if [ "$MODE" = rollback ] && [ "\${OPSCREW_CONTROLLER_ROLLBACK:-}" != 1 ] && [ -f ${file} ]; then`,
    ...readApproval(file).map((line) => `  ${line}`),
    '  if [ "$approved" != "$target" ]; then',
    `    echo ${shellQuote(`::warning::The approval to change the database on a rollback (${file} on the server) is for another version, so OpsCrew removed it: this rollback keeps the database as it is.`)}`,
    "  else",
    `    case "$choice" in ${choices.join(" | ")}) ;; *)`,
    `      echo ${shellQuote(`::error::The one-time approval to change the database on this rollback (${file} on the server) names a choice this server can't carry out, so nothing was changed. Run opscrew rollback again.`)}`,
    "      exit 1 ;;",
    "    esac",
    ...keptCheck(plan, [
      `echo ${shellQuote(`::error::The one-time approval to change the database on this rollback (${file} on the server) keeps a service that isn't one of the app's queues, so nothing was changed. Run opscrew rollback again.`)}`,
      "exit 1",
    ]),
    ...approvalExpiry([
      `echo ${shellQuote("::error::The one-time approval to restore or migrate the database on this rollback expired before the run started, so nothing was changed. Run opscrew rollback again.")}`,
      "exit 1",
    ]).map((line) => `    ${line}`),
    '    database="$choice"',
    "  fi",
    "fi",
    ...checkOthers,
  ];
}

/** A rollback that can't write its own record on `where`, before it changes anything there. */
function cannotRecord(where: string): string {
  return `::error::OpsCrew could not write to the disk of ${where}, which may be full, so the rollback changed nothing there. Free some space and run opscrew rollback again.`;
}

/**
 * True in a script when it has parts to save (the word `parts`) and the disk has no room for them,
 * counted without what an earlier copy left there, which goes.
 */
function noRoomToSave(parts: string): string {
  return `[ -n "${parts}" ] && ! { snapshot_leftovers && snapshot_room; }`;
}

/** Where the dumps' and restores' output is, in a printf format whose `%s` is the app's folder. */
function snapshotLogNote(plan: DeployPlan): string {
  return `The output of the dumps and restores ${serverLogNote(plan, SNAPSHOT_LOG)}`;
}

/**
 * The rollback's database step (plan.md 12.4, FR-1927), in `MODE` `rollback` with an approval
 * (`$database` `snapshot` or `migrations`), before the switch; only with {@link
 * databaseRollback}. It refuses before any change when `.env` names no other version by digest,
 * when the snapshot to restore is not complete on the server, or when the disk has no room for step
 * 3's copy ({@link noRoomToSave}). Then, with {@link DATABASE_CHANGED} written first (`changed=0`):
 * 1. kamal-proxy holds the app's requests ({@link holdRequests}, with the EXIT trap);
 * 2. the web, the workers and cron stop;
 * 3. the data the step changes on the app's server (the parts the snapshot holds, or for the down
 *    migrations the databases and SQLite) is copied under the running version, as at a deploy,
 *    whether or not snapshots are on (`$saved`; none without such a part); a failed copy, or one
 *    that leaves the disk too full, changes nothing: the running version starts again and the script
 *    exits 1;
 * 4. the marker says `changed=1`, and the snapshot is restored (`snapshot_restore`), or the down
 *    migrations run ({@link migrationDown}) in a subshell.
 * A snapshot's copy and restore leave out the queues the approval keeps ({@link KEPT_OUT}).
 * The copies and restores are {@link SNAPSHOT_FUNCTIONS}'. The switch to `$1` that follows is always
 * `recreate`'s. When step 4 fails, step 3's copy is restored, the running version's web, workers
 * and cron start again (the ones {@link PREVIOUS_PROCESSES} lists), the marker goes, and the script
 * exits 1 with `.env` unchanged; the requests resume on the exit. When that restore fails too, no
 * version starts on the database and the marker stays, so the rollback script tries once more
 * ({@link databaseBack}). Without a copy, the running version starts on the database as step 4
 * left it.
 *
 * With `others` ({@link changesOthers}), the workflow saved, and for the snapshot restored, the
 * data on the extra servers `$others` names before this step, the app held and stopped. When this
 * step fails, the running version doesn't start here: the workflow's rollback step puts those
 * servers' data back first, then starts it. Without a part on the app's server, the marker never
 * says `changed=1`: the extra servers' own markers cover the data the step changes.
 *
 * With OpsCrew's agent (`agent`), the step is the deploy's `release` in `.deploy-progress`, and
 * the EXIT trap also writes the progress ({@link exitCommands}).
 */
function databaseStep(plan: DeployPlan, others: boolean, o: ScriptOptions): string[] {
  const agent = o.serverAgent === "on";
  const folder = appFolder(plan);
  const parts = snapshotParts(plan);
  const { migrations } = plan.app;
  const note = snapshotLogNote(plan);
  /** The marker with `changed` (0 before step 4, 1 from it on). */
  const mark = (changed: 0 | 1) =>
    `  (umask 077; printf 'target=%s\\nAPP_IMAGE=%s\\nsaved=%s\\nchanged=%s\\n' "$target" "$before" "$saved" ${changed} > ${DATABASE_CHANGED})`;
  // The app's queues here the approval may keep as they are ({@link KEPT_OUT}).
  const keeps = keepsQueues(plan, APP_SERVER);
  const changing =
    // Without a part here, the extra servers' own markers cover the data the step changes.
    parts.length > 0 || !others
      ? keeps
        ? // A snapshot whose every part here is a kept queue changes nothing here.
          ['  if [ "$database" != snapshot ] || [ -n "$parts" ]; then', `  ${mark(1)}`, "  fi"]
        : [mark(1)]
      : [];
  /** Changes nothing more: the running version starts again, the marker goes, the script stops. */
  const giveUp = [
    `rm -f ${DATABASE_CHANGED}`,
    others ? `if [ -z "$others" ]; then ${startApp(plan)}; fi` : startApp(plan),
    "exit 1",
  ];
  /** The parts the down migrations change: the databases and SQLite. */
  const migrated = migratedParts(plan, APP_SERVER).map((part) => part.name);
  // What is saved first. Without room for it, nothing stops (#786).
  const room =
    parts.length > 0
      ? [
          '  parts=""',
          '  case "$database" in',
          `    snapshot) parts="$(snapshot_parts "$target")"${keeps ? `; ${KEPT_OUT}` : ""} ;;`,
          ...(migrations === undefined
            ? []
            : [`    migrations) parts=${shellQuote(migrated.join(" "))} ;;`]),
          "  esac",
          `  if ${noRoomToSave("$parts")}; then`,
          `    echo ${shellQuote("::error::The server has too little free disk to save the current database before changing it, so the rollback changed nothing there. Free some space and run opscrew rollback again.")}`,
          "    exit 1",
          "  fi",
        ]
      : [];
  const save =
    parts.length > 0
      ? [
          '  if [ -n "$parts" ]; then',
          "    snap=0",
          '    snapshot_take "$running" release "$running" $parts || snap=$?',
          '    if [ "$snap" -eq 1 ]; then',
          `      printf ${printfFormat(`::error::OpsCrew could not save the current database before changing it, so the rollback changed nothing and the running version starts again. ${note} Fix the cause and run opscrew rollback again, or keep the database as it is.`)} ${folder}`,
          `      ${giveUp.join("; ")}`,
          "    fi",
          '    if [ "$snap" -eq 2 ]; then',
          `      echo ${shellQuote("::error::The server has too little free disk to save the current database before changing it, so the rollback changed nothing and the running version starts again. Free some space and run opscrew rollback again.")}`,
          `      ${giveUp.join("; ")}`,
          "    fi",
          '    saved="$running"',
          "  fi",
        ]
      : [];
  const alone = `printf ${printfFormat(`::error::%s failed, and no copy of the database from before the rollback was saved (OpsCrew saves only the PostgreSQL, MySQL, MariaDB, MongoDB and SQLite databases on the app's server), so the database may be partly changed; the running version starts again. ${note} Fix the cause, then run opscrew rollback again or restore a backup.`)} "$what" ${folder}`;
  const noCopy = [
    others
      ? `if [ -n "$others" ]; then printf ${printfFormat(`::error::%s failed: the rollback step puts the data on the app's other servers back from the copies this run saved there, then starts the running version again. ${note}`)} "$what" ${folder}; else ${alone}; fi`
      : alone,
    giveUp.join("; "),
  ];
  const putBack =
    parts.length > 0
      ? [
          ...(migrations === undefined
            ? []
            : ['    if [ -z "$saved" ]; then', ...noCopy.map((line) => `      ${line}`), "    fi"]),
          `    if ${putBackPrefix(plan)}snapshot_restore "$saved" $parts; then`,
          `      printf ${printfFormat(`::error::%s failed, so OpsCrew put the database back as it was before the rollback, and the running version starts again: the rollback changed nothing. ${note} Fix the cause and run opscrew rollback again.`)} "$what" ${folder}`,
          `      ${giveUp.join("; ")}`,
          "    fi",
          `    printf ${printfFormat(`::error::%s failed, and putting the database back as it was before the rollback failed too, so it may be partly changed, and no version of the app starts on it. Its copy from before the rollback stays in %s/${SNAPSHOTS_DIR}/%s: the rollback step tries once more to restore it. ${note}`)} "$what" ${folder} "$saved" ${folder}`,
          "    exit 1",
        ]
      : noCopy.map((line) => `    ${line}`);
  const restore =
    parts.length === 0
      ? []
      : [
          "    snapshot)",
          '      what="Restoring the snapshot of the database"',
          ...(keeps
            ? [
                '      if [ -z "$parts" ]; then',
                `        echo ${shellQuote("OpsCrew kept the data on the server as it is: the rollback keeps the app's queues.")}`,
                '      elif snapshot_restore "$target" $parts; then',
              ]
            : ['      if snapshot_restore "$target" $parts; then']),
          `        echo "OpsCrew restored the database from the snapshot taken $(cat ${snapshotTakenPath('"$target"')})."`,
          "      else",
          "        failed=1",
          "      fi ;;",
        ];
  return [
    'if [ "$database" != keep ]; then',
    ...(agent ? ["  progress release running"] : []),
    ...(hasRemoteAppCopies(plan)
      ? [
          `  echo ${shellQuote("::error::This environment runs copies across several servers, which would keep serving while the database changes, so OpsCrew refused the database step and changed nothing. Scale back to one server before rolling back the database, or run opscrew rollback --database keep.")}`,
          "  exit 1",
        ]
      : []),
    '  if [ -z "$running" ] || [ "$running" = "$target" ]; then',
    `    echo ${shellQuote("::error::The server's .env names no other version by its image digest, so OpsCrew can't save its database before changing it, and the rollback changed nothing. Run opscrew rollback again and keep the database as it is.")}`,
    "    exit 1",
    "  fi",
    ...(parts.length === 0
      ? []
      : [
          `  ${SNAPSHOT_FUNCTIONS}`,
          '  if [ "$database" = snapshot ] && ! snapshot_complete "$target"; then',
          `    echo ${shellQuote(`::error::The snapshot this rollback was approved to restore is no longer complete on the server (in ${SNAPSHOTS_DIR}), so the rollback changed nothing. Run opscrew rollback again to choose again.`)}`,
          "    exit 1",
          "  fi",
          ...aloneLines(
            plan,
            APP_SERVER,
            '$(if [ "$database" = snapshot ]; then snapshot_parts "$target"; else echo "$SNAPSHOT_PARTS"; fi)',
            'echo "::error::The reason is above."; exit 1',
          ).map((line) => `  ${line}`),
          ...room,
        ]),
    ...(stopsProcessesFirst(plan)
      ? goesOnFromHere(
          `echo ${shellQuote("The rollback changes the database: the app's requests wait, and the app stops until the earlier version starts.")}`,
        )
      : [
          `echo ${shellQuote("The rollback changes the database: the app's requests wait, and the app stops until the earlier version starts.")}`,
        ]
    ).map((line) => `  ${line}`),
    '  saved=""',
    "  before=\"$(sed -n 's/^APP_IMAGE=//p' .env)\"",
    // A full disk takes no marker: the app still runs then, and nothing changed (#786).
    `${mark(0)} || {`,
    `    rm -f ${DATABASE_CHANGED}`,
    `    echo ${shellQuote(cannotRecord("the server"))}`,
    "    exit 1",
    "  }",
    ...holdRequests(plan, exitCommands(plan, o)).map((line) => `  ${line}`),
    `  ${stopApp(plan)}`,
    ...save,
    ...changing,
    "  failed=0",
    '  case "$database" in',
    ...restore,
    ...(migrations === undefined
      ? []
      : [
          "    migrations)",
          '      what="Migrating the database down"',
          "      if ! (",
          ...migrationCompanionLines(plan).map((line) => `        ${line}`),
          ...migrationDown(plan, migrations).map((line) => `        ${line}`),
          "      ); then failed=1; fi ;;",
        ]),
    "  esac",
    '  if [ "$failed" -ne 0 ]; then',
    ...putBack,
    "  fi",
    "fi",
  ];
}

/** Where one part of an encrypted app's data is, and where it was before encryption was on. */
export interface CryptDataPlace {
  /** The folder in the opened volume. */
  encrypted: string;
  /** The folder (an absolute path) or the Docker volume that held it without encryption. */
  plain: string;
}

/**
 * Every folder inside `/srv/crypt/<app>` the app's containers mount, with where its data was before
 * encryption was turned on. Empty when `plan.dataEncryption` is absent.
 */
export function cryptDataPlaces(plan: DeployPlan): CryptDataPlace[] {
  if (plan.dataEncryption === undefined) return [];
  const unencrypted: DeployPlan = { ...plan, dataEncryption: undefined };
  const places = new Map<string, CryptDataPlace>();
  const add = (encrypted: string, plain: string) => places.set(encrypted, { encrypted, plain });
  const addVolume = (volume: string) =>
    add(cryptVolumeDevice(plan.app.name, volume), `${plan.app.name}_${volume}`);
  for (const service of servicesRunningOn(plan, APP_SERVER)) {
    const spec = serviceSpec(service.kind);
    const entries = dataDirs(spec);
    if (spec.namedVolume) {
      for (const [name] of entries) {
        addVolume(`${service.name}_${name}`);
      }
    } else {
      const base = serverDataFolder(plan, service.name);
      const plain = serverDataFolder(unencrypted, service.name);
      if (typeof spec.dataDir === "string") {
        add(base, plain);
      } else {
        for (const [name] of entries) {
          add(`${base}/${name}`, `${plain}/${name}`);
        }
      }
    }
  }
  if (plan.storage?.sqlite !== undefined) addVolume(SQLITE_VOLUME);
  if (plan.storage?.files !== undefined) addVolume(FILES_VOLUME);
  for (const volume of storageVolumesOf(plan)) {
    addVolume(storageVolumeKey(volume.name));
  }
  for (const companion of companionsOf(plan)) {
    for (const mount of companion.volumes ?? []) {
      addVolume(storageVolumeKey(mount.volume));
    }
  }
  return [...places.values()];
}

/**
 * Host directories inside `/srv/crypt/<app>` that must exist before `docker compose up` on an
 * encrypted environment (since binds use `create_host_path: false` and named volumes use
 * `driver: local` with `o: bind`). Empty when `plan.dataEncryption` is absent.
 */
function cryptHostDirs(plan: DeployPlan): string[] {
  return cryptDataPlaces(plan).map(({ encrypted }) => encrypted);
}

/**
 * The server script of the start step (POSIX sh, in the app's folder `/srv/apps/<app>`; the image
 * is `$1`, already checked to be a GHCR digest reference, and `$2` the mode, `deploy` (the default)
 * or `rollback`), in this order:
 * 1. pull the app's images;
 * 2. the shared edge with the app's site and the `edgeFiles` the upload left ({@link edgeCommands});
 * 3. a PostgreSQL standby there (057, after a promotion) by its own rule ({@link standbyStart}),
 *    in mode `deploy` the release's snapshot already here when a service with data moves to another
 *    image ({@link movedImageSnapshotStep}),
 *    then start the plan's services when they are not running (Compose recreates one only when
 *    its own configuration changed; nothing forces it), then recreate any of them published on
 *    the server's private address that came up without its port ({@link portRepair}), which
 *    never names a standby;
 * 4. the services' one-time setup, `init` (the catalog's steps, see {@link ServiceInitStep}); in
 *    mode `deploy` while a move's marker is in the app's folder, the script ends here, successfully
 *    ({@link moveWaiting}); then the deploy user's crontab line for scheduled snapshots, written or
 *    removed ({@link snapshotScheduleLines}); neither in a preview's scripts;
 * 5. in mode `deploy`, unless step 3 took it, the snapshot of the data under the running version ({@link
 *    snapshotStep}, through the uploaded `snapshot.sh`);
 * 6. the release command in a one-off container of the new image, never in mode `rollback`: an
 *    earlier version's migrations must not run against a newer schema; before it the companions it
 *    needs, up and healthy ({@link releaseCompanionLines}); then the migrations' record
 *    ({@link migrationRecord});
 * 7. in mode `rollback` with the one-time approval ({@link approvalCheck}, first in the script),
 *    the database step ({@link databaseStep}), after recording which workers and cron run
 *    ({@link PREVIOUS_PROCESSES});
 * 8. the switch to the new image by `deploy.strategy` (`recreate` for SQLite apps, and after the
 *    database step);
 * 9. the workers and cron on the new image;
 * 10. a check that every worker and cron container keeps running for 30 seconds;
 * 11. with a pool (feature 100), what the created servers follow becomes this release
 *    ({@link activateCreatedSet}); the deploy's last step has `app` bring them to it.
 * A copy that fails its health check, or a worker that stops, leaves its last lines in
 * {@link FAILED_DEPLOY_DIR} ({@link keepFailed}) before it goes, and the script records how far it
 * got in {@link START_OUTCOME}. A failure before the switch leaves
 * the running version untouched; after it, the workflow's
 * rollback ({@link rollbackCommands}) puts the web and the workers back. The services are never
 * named after the setup, and no Compose command names another app's folder or project. The script
 * reaches `sh` on its stdin, so the commands that read stdin (`docker compose exec` and `run`) get
 * `/dev/null`; otherwise they would swallow the rest of the script. It starts with
 * {@link SCRIPT_ROOTS}, so the local executor runs it on this computer under its own folders, and
 * holds {@link START_LOCK} from its first lines in the app's folder to its end. While a restore or a
 * rotation holds the app ({@link RESTORE_HELD}) it changes nothing and fails, saying which.
 *
 * With `o.serverAgent` `on` (OpsCrew's agent, ADR 0036), it writes the deploy's progress
 * ({@link progressFunctions}): `release running` before the release command (in mode `rollback`,
 * before the database step), `start running` before the switch, `switch running` once kamal-proxy
 * sends the requests to the new copy (each step before `done` as the next begins), then `switch
 * done` at the end, the current step `done` when a move's marker holds the app, or the current
 * step `failed` on any other exit; `.env` keeps the deploy user's ids; the pull leaves out the
 * agent's images ({@link AGENT_PULL}); and after the switch the agent and its proxy are recreated
 * ({@link agentRestart}). With `removed`, the agent's containers and files go first
 * ({@link agentRemoval}).
 */
export function switchCommands(
  plan: DeployPlan,
  init: readonly ServiceInitStep[],
  edgeFiles: EdgeFiles = { originTls: false, additions: false },
  o: ScriptOptions = {},
): string[] {
  const steady = steadyServices(plan);
  const publicNetwork = publicPortNetwork(plan);
  const agent = o.serverAgent === "on";
  const gameAgent = gameServerAgentOf(plan) !== undefined;
  const gameAgentDisabled =
    !gameAgent && (plan.gameServer?.agent?.enabled === false || o.gameAgent === "removed");
  const keepIds = agent || gameAgent;
  const canary = o.preview !== true && canaryOnServer(plan);
  const data = databaseRollback(plan, o);
  const others = changesOthers(plan, o);
  const scaled = scaledWorkers(plan).length > 0;
  const record = recordProcesses(processServices(plan), scaled);
  const release =
    plan.app.releaseCommand === undefined
      ? []
      : [
          'if [ "$MODE" = rollback ]; then',
          data
            ? `  if [ "$database" = keep ]; then echo ${shellQuote(NO_RELEASE)}; else echo ${shellQuote("A rollback runs no release command.")}; fi`
            : `  echo ${shellQuote(NO_RELEASE)}`,
          "else",
          ...(agent ? ["  progress release running"] : []),
          ...(hasManagedRelease(plan)
            ? [
                ...releaseCompanionLines(plan).map((line) => `  ${line}`),
                ...managedReleaseCommands(plan, plan.app.releaseCommand),
              ]
            : [
                // One left by a deploy that was cut off would run beside this one.
                `  ${releaseGone(composeProject(plan))}`,
                `  if ! release_gone; then echo ${shellMessage(releaseLeft(plan))}; exit 1; fi`,
                ...releaseCompanionLines(plan).map((line) => `  ${line}`),
                ...releaseLimit(releaseLimitMinutes(plan) * 60),
                `  if ! (umask 077; $_release_limit docker compose run --rm --no-deps -T release < /dev/null > ${releaseLog(plan)} 2>&1); then`,
                `    if [ -n "$_release_limit" ] && [ "$(($(date +%s) - _release_began))" -ge ${releaseLimitMinutes(plan) * 60} ]; then`,
                // The limit ends Docker's client: its container goes on until it is removed.
                `      if release_gone; then echo ${shellMessage(releaseLate(plan, true))}; else echo ${shellMessage(releaseLate(plan, false))}; fi`,
                "    else",
                `      echo ${shellMessage(releaseFailed(plan))}`,
                "    fi",
                "    exit 1",
                "  fi",
              ]),
          "  _release_ran=true",
          `  echo ${shellMessage(`The release command finished; its output is in ${releaseLog(plan)} on the server.`)}`,
          ...(data ? migrationRecord(plan) : []).map((line) => `  ${line}`),
          "fi",
        ];
  const hasWeb = webProcessOf(plan) !== undefined;
  const isDockerGame = plan.gameServer?.runtime === "docker";
  const autoscaleCopies = o.preview !== true && hasWeb && tracksActiveCopies(plan);
  const hosts = hasWeb ? proxyHosts(plan, edgeFiles.localhost) : "";
  const writeEnv = markSwitched(
    plan,
    writeEnvFor(plan, APP_SERVER, keepIds ? WRITE_ENV_WITH_IDS : WRITE_ENV),
    { preview: o.preview === true },
  );
  const single = stopsProcessesFirst(plan);
  const stays = o.noRollbackStep === true;
  const stopLines = stopProcesses(plan, exitCommands(plan, o));
  // The database step stopped them with the app already, and its rollback starts them.
  const stopFirst = data
    ? ['if [ "$database" = keep ]; then', ...stopLines.map((line) => `  ${line}`), "fi"]
    : stopLines;
  /** The switch by `p`'s strategy, which names it when the new copy fails its health check. */
  const switchBy = (p: DeployPlan) => {
    const noWebCheck = webProcessOf(p) === undefined ? p.app.healthCheck : undefined;
    if (noWebCheck !== undefined) {
      const procMsg = stays
        ? `(echo ${shellQuote(appProcessFailed(p, true))}) || true`
        : `if [ -f .env.previous ]; then (echo ${shellQuote(appProcessFailed(p, false, true))}) || true; else (echo ${shellQuote(appProcessFailed(p, false, false))}) || true; fi`;
      const keepCmd = 'if [ -n "$id" ]; then keep_failed app "$id" health; fi';
      const keepProc = 'if [ -n "$id" ]; then keep_failed app "$id" process; fi';
      // Break any `${{` in the user's health command into adjacent POSIX single-quoted strings
      // (`'$''{{'`) so GitHub/Forgejo Actions never parses it as an expression inside `run:`.
      const cmdQuote = (text: string) => shellQuote(text).replaceAll("${{", "$''{{");
      const failedLines =
        noWebCheck.kind === "command"
          ? [
              keepCmd,
              stays
                ? `(echo ${cmdQuote(appCommandFailed(p, noWebCheck.command, commandHealthWaitSeconds(noWebCheck, plan.deploy.healthTimeoutSeconds), true))}) || true`
                : `if [ -f .env.previous ]; then (echo ${cmdQuote(appCommandFailed(p, noWebCheck.command, commandHealthWaitSeconds(noWebCheck, plan.deploy.healthTimeoutSeconds), false, true))}) || true; else (echo ${cmdQuote(appCommandFailed(p, noWebCheck.command, commandHealthWaitSeconds(noWebCheck, plan.deploy.healthTimeoutSeconds), false, false))}) || true; fi`,
            ]
          : noWebCheck.kind === "linuxgsm"
            ? [keepCmd, ...linuxgsmFailed(p, failedLogs(p))]
            : [keepProc, procMsg];
      return switchApp(p, "", failedLines, exitCommands(plan, o), {
        processFailed: [keepProc, procMsg],
        writeEnv,
        ...(agent ? { switched: ["progress switch running"] } : {}),
      });
    }
    return switchApp(
      p,
      hosts,
      [
        'keep_failed app "$new" health',
        `if [ -f .env.previous ]; then (echo ${shellQuote(healthFailed(p, stays, true))}) || true; else (echo ${shellQuote(healthFailed(p, stays, false))}) || true; fi`,
      ],
      exitCommands(plan, o),
      {
        installEdge: true,
        ...(single ? { beforeHold: stopFirst, quiet: true } : {}),
        writeEnv: single ? [MARK_SWITCH, writeEnv, leaveProcesses(stays)].join("\n") : writeEnv,
        ...(agent ? { switched: ["progress switch running"] } : {}),
      },
    );
  };
  // The database step always recreates: the newer version must not write to a database being replaced.
  const switching =
    !data || plan.deploy.strategy === "recreate"
      ? switchBy(plan)
      : [
          'if [ "$database" = keep ]; then',
          ...switchBy(plan).map((line) => `  ${line}`),
          "else",
          ...switchBy(recreatePlan(plan)).map((line) => `  ${line}`),
          "fi",
        ];
  const pullCmd = agent ? AGENT_PULL : "docker compose pull";
  // On a local crash-loop rollback (.controllers/start.sh <digest> rollback), the target image is
  // already present on the server and no registry login is held there (ADR 0042 D4, D7): skip
  // pulling when the exact pinned digest is already local; CI rollbacks to older images still pull.
  const pull = canary
    ? [
        'if [ "$MODE" = canary ]; then',
        '  CANARY_IMAGE="$APP_IMAGE" docker compose --profile canary pull canary',
        'elif [ "$MODE" != rollback ] || ! docker image inspect "$APP_IMAGE" > /dev/null 2>&1; then',
        `  ${pullCmd}`,
        "fi",
      ]
    : [
        'if [ "$MODE" != rollback ] || ! docker image inspect "$APP_IMAGE" > /dev/null 2>&1; then',
        `  ${pullCmd}`,
        "fi",
      ];
  const cryptDirs = cryptHostDirs(plan);
  const preReleaseServices = [
    ...(cryptDirs.length === 0 ? [] : [`mkdir -p ${cryptDirs.map(shellQuote).join(" ")}`]),
    // A standby there (after a promotion) starts only by its own rule, before the other services.
    ...standbyStart(plan, APP_SERVER),
    ...(data && o.preview !== true ? movedImageSnapshotStep(plan, appFolder(plan)) : []),
    ...(steady.length === 0 ? [] : [`docker compose up -d --no-deps --wait ${steady.join(" ")}`]),
    ...portRepair(plan, APP_SERVER),
    ...serviceInit(plan, init, initLog(plan)),
    ...(o.preview === true || wakesCompanion(plan) ? [] : wokenLines(plan)),
  ];
  return [
    ...SCRIPT_ROOTS,
    "set -eu",
    // The same folder as `dockerConfig`, where the workflow logs in to the registry.
    `export DOCKER_CONFIG=${appFolder(plan)}/.docker`,
    ...(o.imageRegistry === true ? ['_registry="${1:-}"', '_registry="${_registry%%/*}"'] : []),
    `trap '${logout(o)}' EXIT`,
    `cd ${appFolder(plan)}`,
    ...(agent ? [RUN_ID_OR_NONE, ...progressFunctions(logout(o))] : []),
    ...startLock(plan),
    ...(autoscaleCopies
      ? [
          EDGE_FUNCTION,
          ...publicNetworkFunctions(plan),
          ...filterActiveUpstreamsFunction(plan),
          "install_edge() {",
          ...edgeCommands(plan, edgeFiles),
          "}",
          'if [ "${1:-}" = upstreams ]; then',
          '  _switch_mode=""; old=""; new=""',
          "  install_edge",
          "  exit 0",
          "fi",
        ]
      : []),
    ...heldRefusal(plan, o),
    ...(autoscaleCopies ? [] : publicNetworkFunctions(plan)),
    ...(single ? processesBack(plan, o.preview !== true && canClose(plan), { stays }) : []),
    ...(o.preview === true ? [] : staysClosed(plan, APP_SERVER, exitCommands(plan, o))),
    ...(single ? START_LEFT_PROCESSES : []),
    ...(o.preview === true ? [] : moveRollbackRefusal(plan, o)),
    ...controllerPauseRefusal(plan, o),
    `rm -f ${START_SWITCHED}`,
    ...forgetPreviousCreatedSet(plan),
    `echo started > ${START_OUTCOME}`,
    ...(o.serverAgent === "removed" ? agentRemoval(plan.app.name) : []),
    ...(gameAgentDisabled ? gameAgentRemoval(plan.app.name) : []),
    'export APP_IMAGE="$1"',
    'RUN_IMAGE="$1"',
    'MODE="${2:-deploy}"',
    ...(o.preview === true ? [] : ["_release_ran=false"]),
    // Before the other servers, which may be none: ssh drops an empty word, so only the last may be one.
    ...(canary ? ['CANARY_PERCENT="${3:-}"', '_canary_run="${4:-}"'] : []),
    ...(data ? approvalCheck(plan, others, canary ? 5 : 3) : []),
    ...activeRolloutRefusal(plan, o),
    ...(canary
      ? [...canaryPercentCheck(), ...closedCanaryRefusal(plan), ...createdCopiesRefusal(plan)]
      : []),
    ...(o.preview === true ? [] : wakeStoppedLines(plan, APP_SERVER, { canary })),
    ...keepFailed(plan),
    ...idleWorkerFunctions(plan),
    ...takeoverFunctions(plan),
    ...forgetReplacedLines(plan),
    ...(autoscaleCopies ? [] : [EDGE_FUNCTION]),
    // Before Compose starts anything: the app's file names this network as one already there.
    ...(publicNetwork === undefined
      ? []
      : [`public_network ${publicNetwork} ${composeProject(plan)}`]),
    ...pull,
    ...hiddenByFilesCheck(plan),
    ...linuxgsmImageCheck(plan),
    ...(canary && preReleaseServices.length > 0
      ? ['if [ "$MODE" != canary ]; then', ...preReleaseServices.map((line) => `  ${line}`), "fi"]
      : preReleaseServices),
    ...(hasWeb && !autoscaleCopies
      ? ["install_edge() {", ...edgeCommands(plan, edgeFiles), "}"]
      : []),
    ...(o.preview !== true && (hasWeb || isDockerGame)
      ? moveWaiting(
          plan,
          { agent, keepIds, hasWeb, sentinel: isDockerGame, deployedLine: o.deployedLine === true },
          hasWeb
            ? [
                // A move to the server keeps the app off its empty services until its data is copied;
                // start per-app kamal-proxy (empty, no routes) before install_edge so OpenLiteSpeed resolves
                // <app>-kamal-proxy on opscrew-edge during reload without starting `app`.
                '_switch_mode=""; old=""; new=""',
                ...ensureAppProxy(plan),
                "install_edge",
              ]
            : [],
        )
      : []),
    ...(o.preview === true
      ? []
      : canary
        ? [
            'if [ "$MODE" != canary ]; then',
            ...snapshotScheduleLines(plan, APP_SERVER).map((line) => `  ${line}`),
            "fi",
          ]
        : snapshotScheduleLines(plan, APP_SERVER)),
    ...(data ? snapshotStep(plan, appFolder(plan)) : []),
    ...release,
    ...(canary ? canaryStartLines(plan, agent) : []),
    // Before the switch: `recreate` writes `.env` first, and from then on the rollback acts.
    // A rollback that changes the extra servers' data finds the app held and stopped by the
    // workflow (`others`): the hold's record stays.
    ...(others && record.length > 0
      ? [
          'if [ "$MODE" = rollback ]; then',
          ...recordRunning(plan).map((line) => `  ${line}`),
          "else",
          ...record.map((line) => `  ${line}`),
          "fi",
        ]
      : record),
    // An app with `app.single` stops its workers first and has its own way back until its switch.
    ...(single ? [] : goesOnFromHere()),
    ...(data ? databaseStep(plan, others, o) : []),
    ...writeCompanionEnvFilesScript(plan),
    ...takeoverLines(plan),
    ...companionFolderLines(plan, takenBackLines(plan)),
    ...allCompanionLines(plan),
    ...companionsStartedLines(plan),
    ...(o.preview !== true && wakesCompanion(plan) ? wokenLines(plan) : []),
    ...(agent ? ["progress start running"] : []),
    ...switching,
    // B1 / L4: no-web Docker apps with Docker public admin pages route them through their own
    // app-proxy; once all public pages are removed (while adminPorts or history still exists),
    // prune any leftover `<app>-admin-*` routes if app-proxy is already running.
    ...(!hasWeb && publicAdminPortsOf(plan).some((page) => !isNativeGamePage(plan, page))
      ? [...ensureAppProxy(plan), ...deployAdminPagesToProxy(plan)]
      : !hasWeb && hasAdminPagesOrHistory(plan)
        ? [
            `if [ -n "$(docker compose ps -q ${APP_KAMAL_PROXY_SERVICE} 2> /dev/null || true)" ]; then`,
            ...deployAdminPagesToProxy(plan).map((line) => `  ${line}`),
            "fi",
          ]
        : []),
    // FR-6808: only once the no-web container passes its checks, remove any earlier web site files
    // from the shared edge under the edge lock and drop its shared route (so a failed migration
    // deploy leaves the previous web app serving).
    ...(hasWeb ? [] : edgeCommands(plan, edgeFiles)),
    ...(agent ? agentRestart(appFolder(plan)) : []),
    ...(gameAgent ? gameAgentRestart(plan, appFolder(plan)) : []),
    ...startProcesses(
      processServices(plan),
      [
        'keep_failed "$service" "$id" "process $service"',
        ...(stays
          ? [`(printf ${shellMessage(processFailed(plan, true))} "$service" "$service") || true`]
          : [
              `if [ -f .env.previous ]; then (printf ${shellMessage(processFailed(plan, false, true))} "$service" "$service") || true; else (printf ${shellMessage(processFailed(plan, false, false))} "$service" "$service") || true; fi`,
            ]),
      ],
      scaled,
      o.preview !== true && canClose(plan),
      true,
    ),
    ...(single ? [`rm -f ${STOPPED_PROCESSES}`] : []),
    ...(publicNetwork === undefined
      ? []
      : [
          `public_network_check ${publicNetwork} ${composeProject(plan)}`,
          `public_network_ports ${publicNetwork}`,
        ]),
    ...activateCreatedSet(plan),
    ...writeReleaseRecord(plan, o, { includeSettingsHash: hasRemoteAppCopies(plan) }),
    ...(o.preview === true
      ? []
      : canary
        ? [
            'if [ "$MODE" != canary ]; then',
            ...pruneVersions(plan).map((line) => `  ${line}`),
            "fi",
          ]
        : pruneVersions(plan)),
    ...(autoscaleCopies
      ? [
          `if [ -f ${ACTIVE_COPIES_FILE} ]; then`,
          '  _ac_csv=""',
          '  while IFS= read -r _ac_name || [ -n "$_ac_name" ]; do',
          '    case "$_ac_name" in "" | -* | *[!a-z0-9-]*) continue ;; esac',
          '    _ac_csv="${_ac_csv:+$_ac_csv,}$_ac_name"',
          `  done < ${ACTIVE_COPIES_FILE}`,
          `  printf '%s%s\\n' ${shellQuote(ACTIVE_COPIES_NOTICE_PREFIX)} "$_ac_csv"`,
          "fi",
        ]
      : []),
    ...activeWorkersNotice(plan),
    ...(o.preview === true ? [] : [...endEncryptionHold(plan), ...stayClosed(plan, APP_SERVER)]),
    ...takeoverDone(plan),
    `echo finished > ${START_OUTCOME}`,
    ...(agent ? ["progress switch done"] : []),
  ];
}

/**
 * Installs `/srv/edge` and the app's public admin page sites on a native LinuxGSM game host
 * (feature 120 wave 2, T12007), or removes leftover site files and companion `app-proxy` routes
 * when previously provisioned public admin pages (`deployment.publicAdminPages`) are removed (B3,
 * L4). Empty for native games with no public admin pages and no prior public admin pages (SC-12002,
 * Round-2 Nit 2).
 */
export function nativeEdgeCommands(plan: DeployPlan, edgeFiles: EdgeFiles): string[] {
  if (linuxGsmOf(plan) === undefined) return [];
  const hasPublic = hasPublicAdminPorts(plan);
  const hadPublic = (plan.deployment.publicAdminPages?.length ?? 0) > 0;
  if (!hasPublic && !hadPublic) return [];
  const dockerPages = publicAdminPortsOf(plan).filter((page) => !isNativeGamePage(plan, page));
  return [
    ...SCRIPT_ROOTS,
    "set -eu",
    hasPublic ? `cd ${appFolder(plan)}` : `[ ! -d ${appFolder(plan)} ] || cd ${appFolder(plan)}`,
    EDGE_FUNCTION,
    ...publicNetworkFunctions(plan),
    ...(dockerPages.length > 0
      ? [...ensureAppProxy(plan), ...deployAdminPagesToProxy(plan)]
      : hadPublic
        ? [
            `if [ -f compose.yaml ] && [ -n "$(docker compose ps -q ${APP_KAMAL_PROXY_SERVICE} 2> /dev/null || true)" ]; then`,
            ...deployAdminPagesToProxy(plan).map((line) => `  ${line}`),
            "fi",
          ]
        : []),
    ...edgeCommands(plan, edgeFiles),
  ];
}

/**
 * {@link recordProcesses} only while the web runs: after a hold, which stopped the workers and
 * cron, its record stays.
 */
export function recordRunning(plan: DeployPlan): string[] {
  const record = recordProcesses(processServices(plan));
  if (record.length === 0) return [];
  return [
    'if [ -n "$(docker compose ps -q app)" ]; then',
    ...record.map((line) => `  ${line}`),
    "fi",
  ];
}

/**
 * `image_ref <word>`: true for an image reference by digest that a script may pass on and write
 * (`<name>@sha256:<64 lower-case hex>`, of letters, digits and `./:@_-` only), and for an empty
 * word, which names none.
 */
const IMAGE_REF = [
  "image_ref() {",
  '  case "$1" in',
  '    "") return 0 ;;',
  "    *[!A-Za-z0-9./:@_-]* | *@*@*) return 1 ;;",
  "    *@sha256:*) ;;",
  "    *) return 1 ;;",
  "  esac",
  '  _ref_hex="${1##*@sha256:}"',
  '  case "$_ref_hex" in *[!0-9a-f]*) return 1 ;; esac',
  '  [ "${#_ref_hex}" -eq 64 ]',
  "}",
];

/** `server` in a message: "the app's server" or "the server <name>". */
export function serverWords(server: string): string {
  return server === APP_SERVER ? "the app's server" : `the server ${server}`;
}

/** Where the copies' and restores' output stays on `server`; `%s` is the app's folder. */
function serverLogWords(server: string): string {
  return `The output of the copies and restores stays on ${serverWords(server)} in %s/${SNAPSHOT_LOG} (it can quote data, so it is not printed here).`;
}

/**
 * The release snapshot on the extra server `server` (plan.md D7), before its services change:
 * in `MODE` `deploy`, when `$running` (the image the app's server runs, which the workflow read
 * there) is another version than `$target` (the new one), {@link SNAPSHOT_SCRIPT}'s
 * `take release --version` copies the server's data under the running version, read for its
 * functions ({@link SNAPSHOT_FUNCTIONS}) under the start lock the script holds. A service with no
 * container yet (new on the server) has nothing to copy and is left out. A failed copy stops the
 * deploy before anything changes; too little disk warns, and the deploy goes on without its part. The
 * same version of the app is copied too when a service there moves to another image ({@link
 * movedImages}), and pgvector never moves without its copy ({@link vectorStays}). A service that
 * isn't healthy is left out ({@link fitServices}), and the lines `after` the services' start then take
 * the whole snapshot. A storage server's files (076) are no Compose service, so they are never left
 * out; the disk and the log its messages name are its storage folder's ({@link storageFolder}).
 * With too little disk, and in `MODE` `rollback`, an earlier copy of the running version here is
 * marked ({@link snapshotOlderPath}), so no rollback mixes it with the other servers' newer ones.
 */
function serverSnapshotStep(
  plan: DeployPlan,
  server: string,
): { before: string[]; after: string[] } {
  const folder = storageFolder(plan, server)?.root ?? appFolder(plan);
  const where = serverWords(server);
  const parts = snapshotParts(plan, server);
  const services = servicesOn(plan, server).map((service) => service.name);
  const names = parts.map((part) => part.name).filter((name) => services.includes(name));
  const modeCond = canaryOnServer(plan)
    ? '{ [ "$MODE" = deploy ] || [ "$MODE" = canary ]; }'
    : '[ "$MODE" = deploy ]';
  const find = movedImages(plan, server);
  const another = '[ "${running##*@sha256:}" != "${target##*@sha256:}" ]';
  const log = serverLogWords(server);
  const vectorFailed = `::error::OpsCrew could not take a snapshot on ${where} before upgrading pgvector, because the disk that holds %s has less than 1 GiB or 10%% free. The database image was not changed and the previous version keeps serving. Free some space and run the deploy again.`;
  const taken = `OpsCrew took a snapshot of the data on ${where} before this release`;
  // The files' copy is measured before it is made.
  const afterCopy = parts.some((part) => part.kind === "storage-files")
    ? ", or would have after this copy"
    : "";
  const outgoing = '"${running##*@sha256:}"';
  const about = snapshotAboutPath(outgoing, storageSnapshotsDir(plan, server));
  const olderFile = snapshotOlderPath(outgoing, storageSnapshotsDir(plan, server));
  // Marks an earlier copy of the running version here. Without room for even an empty file, its
  // `about.json` is renamed instead, so a full disk never stops the deploy and the copy's data stays.
  const older = `if [ -f ${about} ]; then (: > ${olderFile}) 2> /dev/null || mv -f ${about} ${olderFile}; fi`;
  // A rollback takes a new copy only where it changes data: an earlier one elsewhere is of another
  // moment than those. Where it does, the new copy replaces this one and its mark.
  const leaving = [
    `if [ "$MODE" = rollback ] && [ -n "$running" ] && ${another}; then`,
    `  ${older}`,
    "fi",
  ];
  const take = [
    "snap=0",
    // In this shell, which holds the start lock: `snapshot.sh` as a script would wait for it.
    SNAPSHOT_FUNCTIONS,
    `snapshot_cmd_take release --version "sha256:\${running##*@sha256:}"${names.length === 0 ? "" : " $skip"} > /dev/null || snap=$?`,
    'case "$snap" in',
    find.length === 0
      ? `  0) echo ${shellQuote(`${taken}: a rollback to the previous version can restore it.`)} ;;`
      : `  0) if ${another}; then echo ${shellQuote(`${taken}: a rollback to the previous version can restore it.`)}; else echo ${shellQuote(`${taken}. ${RESTORED_BY_HAND}`)}; fi ;;`,
    "  2)",
    ...(find.length === 0
      ? []
      : ['_again=""', ...vectorStays(plan, server, vectorFailed, folder)].map(
          (line) => `    ${line}`,
        )),
    // The other servers still take their part: an earlier one here is none of this deploy's.
    `    ${older}`,
    `    printf ${printfFormat(`::warning::The disk that holds %s on ${where} has less than 1 GiB or 10%% free${afterCopy}, so OpsCrew takes no snapshot of the data there this time, and a rollback can't restore it to this moment. Free some space, or keep fewer snapshots (deploy.keepSnapshots in ${planFilePath(plan)}).`)} ${folder} ;;`,
    "  *)",
    `    printf ${printfFormat(`::error::The snapshot of the data on ${where} before this release failed, so the new version was not started and the previous version keeps serving. ${log} Fix its cause and push again, or set deploy.snapshots: false in ${planFilePath(plan)} to deploy without snapshots.`)} ${folder}`,
    "    exit 1 ;;",
    "esac",
  ];
  const withoutContainer =
    names.length === 0
      ? []
      : [
          'skip=""',
          `for part in ${names.join(" ")}; do`,
          '  if [ -z "$(docker compose ps -aq "$part")" ]; then skip="$skip --skip $part"; fi',
          "done",
        ];
  const inside = (lines: readonly string[]) => lines.map((line) => `  ${line}`);
  if (find.length === 0) {
    const before = [
      ...leaving,
      `if ${modeCond} && [ -n "$running" ] && ${another}; then`,
      ...inside([...withoutContainer, ...take]),
      "fi",
    ];
    return { before, after: [] };
  }
  return {
    before: [
      ...leaving,
      '_moved=""; _again=""',
      `if ${modeCond} && [ -n "$running" ]; then`,
      ...inside(find),
      "fi",
      `if ${modeCond} && [ -n "$running" ] && { ${another} || [ -n "$_moved" ]; }; then`,
      ...inside([
        ...fitServices(plan, server, where),
        ...withoutContainer,
        'for part in $_unfit; do skip="$skip --skip $part"; done',
        // With none that can be copied now, `after` takes the whole snapshot.
        'if [ -z "$_unfit" ] || [ -n "$_fit" ]; then',
        ...inside(take),
        "fi",
      ]),
      "fi",
    ],
    after: [
      'if [ -n "$_again" ]; then',
      ...inside(['_moved=""; _unfit=""', ...withoutContainer, ...take]),
      "fi",
    ],
  };
}

/**
 * The arguments of the deploy's script on the extra server `server` with the release snapshot, each
 * checked before use: the new image, the mode and the image the app's server runs.
 */
function releaseArguments(plan: DeployPlan, server: string): string[] {
  const modeReject = canaryOnServer(plan)
    ? '{ [ "$MODE" != deploy ] && [ "$MODE" != rollback ] && [ "$MODE" != canary ]; }'
    : '{ [ "$MODE" != deploy ] && [ "$MODE" != rollback ]; }';
  return [
    'target="${1:-}"',
    'MODE="${2:-}"',
    'running="${3:-}"',
    ...IMAGE_REF,
    `if [ -z "$target" ] || ! image_ref "$target" || ! image_ref "$running" || ${modeReject}; then`,
    `  echo ${shellQuote(`::error::The deploy step of the server ${server} was given no image digests or mode it can use, so nothing changed there. Run the workflow again.`)}`,
    "  exit 1",
    "fi",
  ];
}

/**
 * The deploy's script on the storage server `server` that runs no Compose service (076,
 * `sftp-links`; POSIX sh, in the app's folder there): with the `release` snapshot, as
 * {@link serverCommands}, the app's lock on that server, an earlier run's {@link DATABASE_CHANGED}
 * gone, the arguments checked and the server's part of the snapshot taken
 * ({@link serverSnapshotStep}), a failed copy ending it before the app's switch; then the server's
 * line for scheduled snapshots, written or removed.
 */
export function storageServerCommands(
  plan: DeployPlan,
  server: string,
  release: boolean,
): string[] {
  return [
    ...SCRIPT_ROOTS,
    "set -eu",
    `cd ${appFolder(plan)}`,
    ...(release
      ? [
          ...serverStartLock(server),
          `rm -f ${DATABASE_CHANGED}`,
          ...releaseArguments(plan, server),
          ...serverSnapshotStep(plan, server).before,
        ]
      : []),
    ...snapshotScheduleLines(plan, server),
  ];
}

/**
 * The script that updates the services on the extra server `server` (POSIX sh, in the app's folder
 * there, where the deploy uploaded the server's Compose file and its services' env files): takes
 * the app's lock on that server ({@link serverStartLock}, waiting as long as it takes) and holds it until it ends, before the app's own step begins, so it never runs beside a
 * restore, a snapshot or a drill there; pulls their images, takes the server's part of the release
 * snapshot when it has one ({@link releaseSnapshotOn}, {@link serverSnapshotStep}), starts them
 * (Compose recreates only what
 * changed and removes the containers of services that left the server) and waits until they are
 * healthy, repairs a port that came up unpublished ({@link portRepair}), runs their one-time setup
 * steps (`init`), then writes or removes the server's line for scheduled snapshots
 * ({@link snapshotScheduleLines}). With the release snapshot, its arguments are the new image, the
 * mode and the image the app's server runs (absent on a first deploy: ssh drops an empty word),
 * each checked before use. On a server a rollback changes ({@link rollbackServers}), an earlier
 * run's {@link DATABASE_CHANGED} goes first, as on the app's server. Any failure exits non-zero,
 * before the app's switch.
 */
export function serverCommands(
  plan: DeployPlan,
  server: string,
  init: readonly ServiceInitStep[],
): string[] {
  const release = releaseSnapshotOn(plan, server);
  const snapshot = release ? serverSnapshotStep(plan, server) : undefined;
  const isCopy = appCopyServers(plan).includes(server);
  // Empty beside a standby alone. Compose takes no name for every service, the app's new version
  // too, which starts only after the release command.
  const steady = isCopy ? steadyServices(plan, server) : [];
  return [
    ...SCRIPT_ROOTS,
    "set -eu",
    `cd ${appFolder(plan)}`,
    ...serverStartLock(server),
    ...(rollbackServers(plan).includes(server) ? [`rm -f ${DATABASE_CHANGED}`] : []),
    ...(release
      ? [...releaseArguments(plan, server), ...(isCopy ? ['export APP_IMAGE="$target"'] : [])]
      : isCopy
        ? [
            'target="${1:-}"',
            ...IMAGE_REF,
            'if [ -z "$target" ] || ! image_ref "$target"; then',
            `  echo ${shellQuote(`::error::The deploy step of the server ${server} was given no image digest it can use, so nothing changed there. Run the workflow again.`)}`,
            "  exit 1",
            "fi",
            'export APP_IMAGE="$target"',
          ]
        : []),
    ...(isCopy
      ? steady.length === 0
        ? []
        : [`docker compose pull ${steady.join(" ")}`]
      : ["docker compose pull"]),
    ...wakeStoppedLines(plan, server),
    ...(snapshot?.before ?? []),
    ...(isCopy
      ? steady.length === 0
        ? []
        : [`docker compose up -d --no-deps --wait ${steady.join(" ")}`]
      : ["docker compose up -d --wait --remove-orphans"]),
    ...wokenLines(plan, server),
    ...(snapshot?.after ?? []),
    ...portRepair(plan, server),
    ...serviceInit(plan, init, initLog(plan), server),
    ...snapshotScheduleLines(plan, server),
  ];
}

/**
 * The rollback's script on the extra server `server` (POSIX sh, in the app's folder there; plan.md
 * D7, D13), which the workflow runs from the runner with the snapshot functions of the server's
 * {@link SNAPSHOT_SCRIPT}, under the app's start lock there. Its arguments are checked first. A
 * rollback that changes the data there leaves {@link DATABASE_CHANGED}, as the app's server does:
 * `target=`, `saved=` (the running version, whose copy it saved), `changed=` (1 once the data
 * may differ from that copy) and `choice=` (`snapshot` or `migrations`).
 * - `check <target>` reads and removes the server's one-time approval
 *   ({@link ROLLBACK_APPROVAL_FILE}) and prints its choice, `snapshot` (the target's snapshot there
 *   must be complete) or `migrations`, or `keep` without one (one for another version is removed
 *   with a note); an expired one, a choice it can't carry out, or one keeping a service that is not
 *   one of the app's queues ({@link keptCheck}), exits 1, as does a disk without room for the copy
 *   `change` makes ({@link noRoomToSave}): the app is not stopped yet. It leaves the queues a snapshot's
 *   approval keeps for `change` ({@link ROLLBACK_KEPT_FILE});
 * - `change <choice> <target> <running>` (the app held and stopped): writes the marker, copies the
 *   parts the choice changes under the running version, as the app's server does (the target
 *   snapshot's parts, or the databases the down migrations change), marks `changed=1`, and for
 *   the snapshot restores it, leaving out the queues `check` left (with none other there, it
 *   changes nothing and exits 0). It exits 1 when nothing was changed (the copy failed, or the restore
 *   failed and the copy is back; the marker goes), 2 when putting the copy back failed too (the
 *   marker stays);
 * - `marked <target> <running>` prints `marked <choice>` when this run's marker (the same target and
 *   running version) says the data may have changed, `none` otherwise;
 * - `back <target> <running>` restores this run's copy where its marker says the data may have
 *   changed, and removes the marker; with no such marker it changes nothing.
 * Messages go to stderr and never quote data. It goes on to its end when the connection is lost
 * ({@link finishesAlone}).
 */
export function serverRollbackCommands(plan: DeployPlan, server: string): string[] {
  const folder = appFolder(plan);
  const where = serverWords(server);
  // The storage server's snapshots are in its storage folder (076).
  const place = storageFolder(plan, server)?.root ?? folder;
  const snapshots = storageSnapshotsDir(plan, server);
  const file = ROLLBACK_APPROVAL_FILE;
  const marker = DATABASE_CHANGED;
  const log = serverLogWords(server);
  const migrated = migratedParts(plan, server).map((part) => part.name);
  // The app's queues here the approval may keep as they are ({@link KEPT_OUT}).
  const keeps = keepsQueues(plan, server);
  const choices = (["snapshot", "migrations"] as const).filter((choice) =>
    rollbackServers(plan, choice).includes(server),
  );
  const usage = (args: string, check: string) => [
    `    if ${check}; then`,
    `      echo ${shellQuote(`::error::The rollback's script on ${where} needs ${args}, so nothing was changed there.`)} >&2`,
    "      exit 1",
    "    fi",
  ];
  /** `$parts`: what the choice (the word `choice`) changes here. */
  const changedParts = (choice: string) => [
    `    case "${choice}" in`,
    `      snapshot) parts="$(snapshot_parts "$target")"${keeps ? `; ${KEPT_OUT}` : ""} ;;`,
    `      migrations) parts=${shellQuote(migrated.join(" "))} ;;`,
    "      *) exit 1 ;;",
    "    esac",
  ];
  /** `$2`, `$3`… as `target` and `running`, both images by digest of other versions. */
  const versions = ['    target="${2##*@sha256:}"', '    running="${3##*@sha256:}"'];
  return [
    ...SCRIPT_ROOTS,
    ...finishesAlone(
      [
        "set -eu",
        // The storage server's volume first: nothing changes there without it (076).
        ...storageVolumeCheck(plan, server),
        `cd ${folder}`,
        ...IMAGE_REF,
        SNAPSHOT_FUNCTIONS,
        ...startLock(
          plan,
          `::error::A deploy, a snapshot or a restore on ${where} kept the app's start lock there for 15 minutes, so the rollback changed nothing there. Let it end, then run opscrew rollback again.`,
        ),
        "mark() {",
        `  (umask 077; printf 'target=%s\\nsaved=%s\\nchanged=%s\\nchoice=%s\\n' "$target" "$running" "$1" "$2" > ${marker})`,
        "}",
        "ours() {",
        `  [ -f ${marker} ] && [ "$(sed -n 's/^target=//p' ${marker})" = "$target" ] && [ "$(sed -n 's/^saved=//p' ${marker})" = "$running" ]`,
        "}",
        "changed() {",
        `  ours && [ "$(sed -n 's/^changed=//p' ${marker})" = 1 ]`,
        "}",
        'case "${1:-}" in',
        "  check)",
        ...usage("the image it goes back to", '[ "$#" -ne 2 ] || [ -z "$2" ] || ! image_ref "$2"'),
        '    target="${2##*@sha256:}"',
        `    if [ ! -f ${file} ]; then echo keep; exit 0; fi`,
        ...readApproval(file).map((line) => `    ${line}`),
        '    if [ "$approved" != "$target" ]; then',
        `      echo ${shellQuote(`::warning::The approval to change the data on ${where} on a rollback (${file} there) is for another version, so OpsCrew removed it: this rollback keeps the data there as it is.`)} >&2`,
        "      echo keep",
        "      exit 0",
        "    fi",
        // A server a rollback changes ({@link rollbackServers}) has at least one of them.
        `    case "$choice" in ${choices.join(" | ")}) ;; *)`,
        `      echo ${shellQuote(`::error::The one-time approval on ${where} (${file}) names a choice it can't carry out, so nothing was changed. Run opscrew rollback again.`)} >&2`,
        "      exit 1 ;;",
        "    esac",
        ...keptCheck(plan, [
          `echo ${shellQuote(`::error::The one-time approval on ${where} (${file}) keeps a service that isn't one of the app's queues, so nothing was changed. Run opscrew rollback again.`)} >&2`,
          "exit 1",
        ]),
        ...approvalExpiry([
          `echo ${shellQuote(`::error::The one-time approval to change the data on ${where} on this rollback expired before the run started, so nothing was changed. Run opscrew rollback again.`)} >&2`,
          "exit 1",
        ]).map((line) => `    ${line}`),
        '    if [ "$choice" = snapshot ] && ! snapshot_complete "$target"; then',
        `      echo ${shellQuote(`::error::The snapshot this rollback was approved to restore is no longer complete on ${where} (in ${snapshots}), so the rollback changed nothing. Run opscrew rollback again to choose again.`)} >&2`,
        "      exit 1",
        "    fi",
        // `change` saves the data once the app is stopped: without room for it, nothing stops (#786).
        ...changedParts("$choice"),
        `    if ${noRoomToSave("$parts")}; then`,
        `      echo ${shellQuote(`::error::The disk of ${where} has too little free space to save its data before changing it, so the rollback changed nothing. Free some space and run opscrew rollback again.`)} >&2`,
        "      exit 1",
        "    fi",
        // `change` runs after `check` removed the approval: it reads the queues kept there.
        ...(keeps
          ? [
              `    rm -f ${ROLLBACK_KEPT_FILE}`,
              '    if [ "$choice" = snapshot ] && [ -n "$kept" ]; then',
              `      (umask 077; printf '%s %s\\n' "$target" "$kept" > ${ROLLBACK_KEPT_FILE}) || { echo ${shellQuote(cannotRecord(where))} >&2; exit 1; }`,
              "    fi",
            ]
          : []),
        '    echo "$choice" ;;',
        "  change)",
        ...usage(
          "a choice, the image it goes back to and the one that runs",
          '[ "$#" -ne 4 ] || [ -z "$3" ] || [ -z "$4" ] || ! image_ref "$3" || ! image_ref "$4" || [ "${3##*@sha256:}" = "${4##*@sha256:}" ]',
        ),
        '    target="${3##*@sha256:}"',
        '    running="${4##*@sha256:}"',
        ...(keeps
          ? [
              '    kept=""; kept_for=""',
              `    if [ -f ${ROLLBACK_KEPT_FILE} ]; then read -r kept_for kept < ${ROLLBACK_KEPT_FILE} || true; rm -f ${ROLLBACK_KEPT_FILE}; fi`,
              '    if [ "$kept_for" != "$target" ]; then kept=""; fi',
              ...keptCheck(plan, [
                `echo ${shellQuote(`::error::The queues the rollback keeps on ${where} (${ROLLBACK_KEPT_FILE}) name a service that isn't one of the app's queues, so nothing was changed there. Run opscrew rollback again.`)} >&2`,
                "exit 1",
              ]),
            ]
          : []),
        '    if [ "$2" = snapshot ] && ! snapshot_complete "$target"; then exit 1; fi',
        ...changedParts("$2"),
        ...(keeps
          ? [
              '    if [ -z "$parts" ]; then',
              `      echo ${shellQuote(`OpsCrew kept the data on ${where} as it is: the rollback keeps the app's queues there.`)} >&2`,
              "      exit 0",
              "    fi",
            ]
          : []),
        // A full disk takes no marker either (#786).
        '    if ! mark 0 "$2" || ! snapshot_take "$running" release "$running" $parts; then',
        `      rm -f ${marker}`,
        `      ${said(`::error::OpsCrew could not save the data on ${where} before changing it (a copy failed, or the disk is too full), so the rollback changed nothing there. ${log}`)} ${place} >&2`,
        "      exit 1",
        "    fi",
        '    mark 1 "$2"',
        '    if [ "$2" = migrations ]; then',
        `      echo ${shellQuote(`OpsCrew saved the data on ${where} before the down migrations change it.`)} >&2`,
        "      exit 0",
        "    fi",
        '    if snapshot_restore "$target" $parts; then',
        `      echo "OpsCrew restored the data on ${where} from the snapshot taken $(cat ${snapshotTakenPath('"$target"', snapshots)})." >&2`,
        "      exit 0",
        "    fi",
        '    if snapshot_restore "$running" $parts; then',
        `      rm -f ${marker}`,
        `      ${said(`::error::Restoring the snapshot on ${where} failed, so OpsCrew put its data back as it was before the rollback. ${log}`)} ${place} >&2`,
        "      exit 1",
        "    fi",
        `    ${said(`::error::Restoring the snapshot on ${where} failed, and putting its data back as it was before the rollback failed too, so it may be partly changed. Its copy from before the rollback stays there in %s/${SNAPSHOTS_DIR}/%s. ${log}`)} ${place} "$running" ${place} >&2`,
        "    exit 2 ;;",
        "  marked)",
        ...usage(
          "the image it goes back to and the one that ran before",
          '[ "$#" -ne 3 ] || [ -z "$2" ] || [ -z "$3" ] || ! image_ref "$2" || ! image_ref "$3"',
        ),
        ...versions,
        `    if changed; then echo "marked $(sed -n 's/^choice=//p' ${marker})"; else echo none; fi ;;`,
        "  back)",
        ...usage(
          "the image it went back to and the one that ran before",
          '[ "$#" -ne 3 ] || [ -z "$2" ] || [ -z "$3" ] || ! image_ref "$2" || ! image_ref "$3"',
        ),
        ...versions,
        "    if ! changed; then",
        `      if ours; then rm -f ${marker}; fi`,
        "      exit 0",
        "    fi",
        '    if snapshot_complete "$running" && snapshot_restore "$running" $(snapshot_parts "$running"); then',
        `      rm -f ${marker}`,
        `      echo ${shellQuote(`OpsCrew put the data on ${where} back as it was before the rollback.`)} >&2`,
        "      exit 0",
        "    fi",
        `    ${said(`::error::Putting the data on ${where} back as it was before the rollback failed, so it may be partly changed. Its copy from before the rollback stays there in %s/${SNAPSHOTS_DIR}/%s. ${log}`)} ${place} "$running" ${place} >&2`,
        "    exit 1 ;;",
        "  *)",
        `    echo ${shellQuote(`::error::The rollback's script on ${where} knows only check, change, marked and back, so nothing was changed there.`)} >&2`,
        "    exit 1 ;;",
        "esac",
      ],
      { resultsMidway: true },
    ),
  ];
}

/**
 * The file in the app's folder on the app's server that says which workflow run
 * (`<run id>.<attempt>`) held the app to change the data on its extra servers: written by
 * `hold`, removed by `resume` and `forget` ({@link appHoldCommands}). Without it for this run, no
 * extra server's data was changed, and the rollback step asks none of them.
 */
export const OTHERS_HELD = ".others.held";

/**
 * The app's server's script that holds and resumes the app around the changes on its extra
 * servers (POSIX sh, in the app's folder; 019's code, as `snapshot.sh hold` and `resume`), which
 * the workflow runs from the runner with one command:
 * - `hold <run>`: under the start lock (waiting up to 15 minutes), records the run in
 *   {@link OTHERS_HELD} and which workers and cron run while the web runs
 *   ({@link recordRunning}), holds the requests ({@link pauseRequests}) and stops the web, workers
 *   and cron ({@link stopApp});
 * - `stop`: holds the requests and stops them, under the lock, keeping the earlier record;
 * - `resume`: starts them again ({@link startApp}), lets the requests through and removes the
 *   run's record;
 * - `requests`: lets the requests through, the app left stopped;
 * - `held <run>` prints `held` when the record names the run, `none` otherwise;
 * - `forget` removes the record.
 * It goes on to its end when the connection is lost ({@link finishesAlone}). kamal-proxy lets the
 * requests through itself after its longest hold. While a restore or a rotation
 * holds the app ({@link RESTORE_HELD}), `hold`, `stop`, `resume` and `requests` fail before any
 * change.
 */
export function appHoldCommands(plan: DeployPlan): string[] {
  const lock = startLock(
    plan,
    `::error::The start script is still running on the app's server after ${startLockWaitMinutes(plan)} minutes, so OpsCrew changed nothing. Check the app on the server (${runbookFilePath(plan)} has the SSH command), then run the deploy or opscrew rollback again.`,
  );
  const record = recordRunning(plan);
  // The hold may have come while this waited for the lock. Only for an app with a controller or a
  // standby: every other app's script stays as it is.
  const { autoscale, workerAutoscale } = plan.scaling ?? {};
  const again = autoscale !== undefined || workerAutoscale !== undefined || hasStandby(plan);
  // Only `hold` begins the run's change, so only it prints the `opscrew-deployed:` line.
  const refusal = heldRefusal(
    plan,
    {},
    undefined,
    saysDeployed(plan) ? `if [ "$1" = hold ]; then ${sayHeld(plan, "held")}; fi` : undefined,
  );
  return [
    ...SCRIPT_ROOTS,
    ...finishesAlone(
      [
        "set -eu",
        `cd ${appFolder(plan)}`,
        EDGE_FUNCTION,
        ...refusal.map(
          (line) => `case "\${1:-}" in hold | stop | resume | requests) ${line} ;; esac`,
        ),
        'case "${1:-}" in',
        "  hold | stop)",
        ...[...lock, ...(again ? refusal : [])].map((line) => `    ${line}`),
        '    if [ "$1" = hold ]; then',
        '      case "${2:-}" in "" | *[!0-9.]*)',
        `        echo ${shellQuote("::error::The app's hold script needs the workflow run that holds the app, so nothing was changed.")} >&2`,
        "        exit 1 ;;",
        "      esac",
        `      (umask 077; printf '%s\\n' "$2" > ${OTHERS_HELD})`,
        ...record.map((line) => `      ${line}`),
        "    fi",
        ...holdApp(plan).map((line) => `    ${line}`),
        "    ;;",
        "  resume)",
        ...resumeApp(plan).map((line) => `    ${line}`),
        `    rm -f ${OTHERS_HELD} ;;`,
        `  requests) ${resumeRequests(plan)} ;;`,
        `  held) if [ -n "\${2:-}" ] && [ "$(cat ${OTHERS_HELD} 2> /dev/null)" = "$2" ]; then echo held; else echo none; fi ;;`,
        `  forget) rm -f ${OTHERS_HELD} ;;`,
        "  *)",
        `    echo ${shellQuote("::error::The app's hold script knows only hold, stop, resume, requests, held and forget.")} >&2`,
        "    exit 1 ;;",
        "esac",
      ],
      { resultsMidway: true },
    ),
  ];
}

/**
 * The script that writes {@link RUNNING_FILE} in the app's folder on an extra server (POSIX sh):
 * `$1`, the image the app's server runs, checked first; with none, the file goes, so the server's
 * snapshots record no version rather than a wrong one (plan.md D7). On the storage server
 * `server` (076), the volume's check ({@link storageVolumeCheck}) comes before anything else.
 */
export function runningCommands(plan: DeployPlan, server?: string): string[] {
  return [
    ...SCRIPT_ROOTS,
    "set -eu",
    ...(server === undefined ? [] : storageVolumeCheck(plan, server)),
    `cd ${appFolder(plan)}`,
    ...IMAGE_REF,
    'if ! image_ref "${1:-}"; then',
    `  echo ${shellQuote(`::error::The version the app's server runs is no image digest, so OpsCrew left ${RUNNING_FILE} as it was.`)} >&2`,
    "  exit 1",
    "fi",
    `if [ -z "\${1:-}" ]; then rm -f ${RUNNING_FILE}; exit 0; fi`,
    `(umask 077; printf '%s\\n' "$1" > ${RUNNING_FILE}.new && mv -f ${RUNNING_FILE}.new ${RUNNING_FILE})`,
  ];
}

/**
 * The server script of the rollback (POSIX sh; the failed image is `$1`): when `.env` names it and
 * `.env.previous` holds another image, switches the web back to that one the same way as the
 * deploy, starts on it the workers and cron that ran before the deploy and stops the others, and
 * prints `restored`; prints `unchanged` when this run never switched, `no-previous` when there is
 * nothing to go back to, and nothing when the switch back failed. Before the switch back it keeps
 * the lines of the app containers it replaces, unless this run's start script already kept its
 * failure (a health check or a worker; {@link START_OUTCOME}): `failed=check` when the start script
 * finished and the check from outside failed, `failed=start` when it stopped after the switch.
 * Before all of that, when this run's database step changed the database ({@link
 * DATABASE_CHANGED}), it puts the database back and starts the version that ran before
 * ({@link databaseBack}). First of all it takes {@link START_LOCK}, waiting for a start script
 * that still runs for up to 15 minutes, after which it stops with nothing changed. On this
 * computer `localhost` is the app's hostname there, as the start script had it. Once it holds the
 * lock, while the app is held ({@link RESTORE_HELD}), it prints `held` and what holds it, and
 * changes nothing. With `o.serverAgent` `on`, `.env` keeps the deploy user's ids, and after a
 * start script that finished, the progress says the switch failed ({@link rollbackProgress}).
 * Whenever it goes back, and when this run never switched, the values the app ran with before
 * this run's upload come back to `app.env` ({@link valuesChanged}); a rollout of new values with
 * the running image goes back as one of a new image does ({@link BEFORE_SWITCH_BACK}). It goes on to
 * its end when the connection is lost ({@link finishesAlone}).
 */
export function rollbackCommands(
  plan: DeployPlan,
  localhost?: LocalhostSite,
  o: ScriptOptions = {},
): string[] {
  const keepLines = [
    `outcome="$(cat ${START_OUTCOME} 2> /dev/null || true)"`,
    'if [ "$outcome" != kept ]; then',
    '  why=start; if [ "$outcome" = finished ]; then why=check; fi',
    '  for id in $(docker compose ps -aq app); do keep_failed app "$id" "$why"; done',
    "fi",
  ];
  const agent = o.serverAgent === "on";
  const closes = o.preview !== true && canClose(plan);
  const single = stopsProcessesFirst(plan);
  const onExit = [
    ...(single ? [PROCESSES_BACK] : []),
    ...(closes ? closedExit(plan, APP_SERVER) : []),
  ];
  const scaled = scaledWorkers(plan).length > 0;
  const restore = restoreProcesses(processServices(plan), scaled, closes, single);
  const keepIds = agent || gameServerAgentOf(plan) !== undefined;
  const writeEnv = writeEnvFor(plan, APP_SERVER, keepIds ? WRITE_ENV_WITH_IDS : WRITE_ENV);
  /** The switch to `$APP_IMAGE` by `p`'s strategy, then the workers and cron that ran. */
  const game = startGameAgent(plan);
  const alsoFailed = `echo ${shellQuote("::error::The previous version did not pass its health check either.")}`;
  const back = (p: DeployPlan) => [
    ...switchApp(p, proxyHosts(plan, localhost), [`(${alsoFailed}) || true`], onExit, {
      writeEnv: single ? [writeEnv, "_processes=restore"].join("\n") : writeEnv,
      ...(single
        ? {
            beforeHold: stopProcesses(p, onExit, recordBeforeBack(plan, scaled)),
            quiet: true,
          }
        : {}),
    }),
    ...(single ? ["processes_back"] : restore),
    // The game-server agent a database rollback stopped with the app (stopApp).
    ...(game === undefined ? [] : [game]),
    ...(o.preview === true ? [] : stayClosed(plan, APP_SERVER)),
  ];
  const data = databaseRollback(plan, o);
  const takenBack = (file: string) =>
    companionsWrite(plan) ? [`companions_back ${file} >&2 || true`] : [];
  return [
    ...SCRIPT_ROOTS,
    ...finishesAlone([
      "set -eu",
      `cd ${appFolder(plan)}`,
      ...startLock(
        plan,
        `::error::The start script of this run is still running on the server after ${startLockWaitMinutes(plan)} minutes, so the rollback step changed nothing. Check the app on the server (${runbookFilePath(plan)} has the SSH command), then run the deploy or opscrew rollback again.`,
      ),
      ...heldRefusal(plan, o, "held"),
      ...forgetFilesCommands(plan),
      ...(single
        ? [
            ...processesBack(plan, closes, { restore }),
            `trap '${PROCESSES_BACK}' EXIT`,
            ...EXIT_ON_SIGNALS,
          ]
        : []),
      ...(closes ? staysClosed(plan, APP_SERVER, onExit) : []),
      ...(agent ? [rollbackProgress(START_OUTCOME)] : []),
      'RUN_IMAGE="$1"',
      ...keepFailed(plan),
      ...idleWorkerFunctions(plan),
      EDGE_FUNCTION,
      ...takeoverFunctions(plan),
      ...takenBack(COMPANIONS_OLD),
      ...valuesChanged(plan, APP_SERVER, o.preview === true),
      ...(data
        ? databaseBack(
            plan,
            keepLines,
            [...takenBack(COMPANIONS_REPLACED), "restore_values", ...back(recreatePlan(plan))],
            o,
          )
        : []),
      ...BEFORE_SWITCH_BACK,
      // The deploy finished, and the check after it failed: the version before had these.
      ...takenBack(COMPANIONS_REPLACED),
      ...keepLines,
      "APP_IMAGE=\"$(sed -n 's/^APP_IMAGE=//p' .env.previous)\"",
      "export APP_IMAGE",
      "restore_values",
      "{",
      ...back(plan).map((line) => `  ${line}`),
      "} >&2",
      ...restoreCreatedSet(plan),
      ...restoreReleaseRecord(o),
      `rm -f .env.previous ${PREVIOUS_PROCESSES} ${START_SWITCHED}`,
      "echo restored",
    ]),
  ];
}

/** `plan` with the `recreate` strategy: a rollback that changes the database always recreates. */
function recreatePlan(plan: DeployPlan): DeployPlan {
  return { ...plan, deploy: { ...plan.deploy, strategy: "recreate" } };
}

/**
 * The rollback script's lines for a run whose database step began (plan.md 12.4, {@link
 * DATABASE_CHANGED}), before any other check, so the app never stays stopped: the earlier version
 * failed, or the start script stopped, after the step stopped the app. They act only on this
 * run's marker, which names `$1` as its target and the version `.env.previous` (this run's start
 * step) names; another is an earlier run's and goes. The app's requests wait and its containers
 * stop; once step 4 began (`changed=1`), step 3's dump is restored (without one, the database
 * stays as the step left it, and the next deploy's release command migrates it up again; when the
 * restore fails, the script stops with no version on the database). Then the version that ran
 * before the run starts again by `back` (the recreate switch and the workers and cron that ran).
 * It prints `restored` when the earlier version had taken over (whose app containers' lines
 * `keepLines` keeps first), and `unchanged` otherwise.
 */
function databaseBack(
  plan: DeployPlan,
  keepLines: readonly string[],
  back: readonly string[],
  o: ScriptOptions = {},
): string[] {
  const folder = appFolder(plan);
  const failed = `::error::The earlier version failed after the rollback changed the database, and putting the database back as it was before the rollback failed, so it may be partly changed, and no version of the app starts on it. Its copy from before the rollback stays in %s/${SNAPSHOTS_DIR}/%s: restore it, then start the app. ${snapshotLogNote(plan)}`;
  const parts = snapshotParts(plan).length > 0;
  const restore = !parts
    ? []
    : [
        `  elif ${putBackPrefix(plan)}snapshot_restore "$saved"; then`,
        `    echo ${shellQuote("The earlier version failed after the rollback changed the database, so OpsCrew put the database back as it was before the rollback.")}`,
        "  else",
        `    printf ${printfFormat(failed)} ${folder} "$saved" ${folder}`,
        "    exit 1",
      ];
  const field = (name: string) => `"$(sed -n 's/^${name}=//p' ${DATABASE_CHANGED})"`;
  return [
    `if [ -f ${DATABASE_CHANGED} ]; then`,
    `  marked=${field("target")}`,
    `  before=${field("APP_IMAGE")}`,
    `  if [ "$marked" != "${versionHex(plan, "1")}" ] || ! grep -qxF "APP_IMAGE=$before" .env.previous 2> /dev/null; then`,
    `    rm -f ${DATABASE_CHANGED}`,
    "  fi",
    "fi",
    `if [ -f ${DATABASE_CHANGED} ]; then`,
    ...(parts ? [`  ${SNAPSHOT_FUNCTIONS}`] : []),
    "  result=unchanged",
    '  if grep -qxF "APP_IMAGE=$1" .env 2> /dev/null; then',
    "    result=restored",
    ...keepLines.map((line) => `    ${line}`),
    "  fi",
    `  saved=${field("saved")}`,
    `  changed=${field("changed")}`,
    '  APP_IMAGE="$before"',
    "  export APP_IMAGE",
    "  {",
    ...[
      ...holdRequests(plan, o.preview === true ? [] : closedExit(plan, APP_SERVER)),
      stopApp(plan),
      'if [ "$changed" = 1 ]; then',
      '  if [ -z "$saved" ]; then',
      `    echo ${shellQuote("::warning::The earlier version failed after the rollback changed the database, and no copy of the database from before the rollback was saved, so it stays as the rollback left it while the version that ran before starts again. The next deploy's release command migrates it up again.")}`,
      ...restore,
      "  fi",
      "fi",
      `rm -f ${DATABASE_CHANGED}`,
      ...back,
    ].map((line) => `    ${line}`),
    "  } >&2",
    ...[...restoreCreatedSet(plan), ...restoreReleaseRecord(o)].map((line) => `  ${line}`),
    `  rm -f .env.previous ${PREVIOUS_PROCESSES} ${START_SWITCHED}`,
    '  echo "$result"',
    "  exit 0",
    "fi",
  ];
}

/**
 * True in the shell when `app-proxy` on the copy `server` isn't published on `binding`. With a
 * provider's load balancer the same port is published on a second address as well, and `docker
 * compose port` names only the lowest one, which is mostly the balancer's: then all are read (126).
 */
function copyProxyUnpublished(plan: DeployPlan, server: string, binding: string): string {
  return loadBalancerPrivateBind(plan, server) === undefined
    ? `[ "$(docker compose port ${APP_KAMAL_PROXY_SERVICE} 80 2> /dev/null)" != ${shellQuote(binding)} ]`
    : `! docker port "$(docker compose ps -q ${APP_KAMAL_PROXY_SERVICE})" 80/tcp 2> /dev/null | grep -qxF ${shellQuote(binding)}`;
}

/**
 * Ensures the copy server's own `app-proxy` container is running and bound to its WireGuard
 * address on {@link APP_COPY_PROXY_PORT}, recreating it once if Docker started before WireGuard
 * was up (same resilience pattern as {@link portRepair}). `notPublished` says it didn't help, in
 * place of the deploy's own words.
 */
function ensureCopyAppProxy(plan: DeployPlan, server: string, notPublished?: string): string[] {
  const wgIp = privateAddress(plan, server);
  const binding = `${wgIp}:${APP_COPY_PROXY_PORT}`;
  const lbBind = loadBalancerPrivateBind(plan, server);
  const withGate = lbBind !== undefined && balancerCheck(plan) === "own";
  const gateBinding = withGate ? `${lbBind.bindAddress}:${APP_COPY_HEALTH_GATE_PORT}` : undefined;
  const recreated = `::warning::The ${APP_KAMAL_PROXY_SERVICE} service on the server ${server} was running without its port ${binding} on the private network (Docker starts it so when the network was not up yet), so OpsCrew recreated it.`;
  const failed =
    notPublished ??
    `::error::The ${APP_KAMAL_PROXY_SERVICE} service on the server ${server} is still not published on ${binding} after OpsCrew recreated it, so the deploy stopped. Check that the private network is up on that server (opscrew status), then deploy again.`;
  const gateCheck =
    gateBinding === undefined
      ? ""
      : lbBind?.deterministic === true
        ? ` || [ "$(docker compose port ${APP_KAMAL_PROXY_SERVICE} ${APP_COPY_HEALTH_GATE_CONTAINER_PORT} 2> /dev/null)" != ${shellQuote(gateBinding)} ]`
        : ` || [ "$(docker compose port ${APP_KAMAL_PROXY_SERVICE} ${APP_COPY_HEALTH_GATE_CONTAINER_PORT} 2> /dev/null)" != "\${OPSCREW_PRIVATE_IPV4}:${APP_COPY_HEALTH_GATE_PORT}" ]`;
  const unpublished = copyProxyUnpublished(plan, server, binding);
  const front = canaryFrontLines(plan, server);
  return [
    ...ensureLbPrivateIp(plan, server),
    ...ensureHealthGateDir(plan, server),
    ...front.before,
    `docker compose up -d --no-deps ${APP_KAMAL_PROXY_SERVICE}`,
    `if ${unpublished}${gateCheck}; then`,
    `  echo ${shellQuote(recreated)}`,
    `  docker compose up -d --force-recreate --no-deps ${APP_KAMAL_PROXY_SERVICE}`,
    `  if ${unpublished}${gateCheck}; then`,
    `    echo ${shellQuote(failed)}`,
    "    exit 1",
    "  fi",
    "fi",
    ...balancerCheckRoute(plan, server),
    ...front.after,
  ];
}

/**
 * Switches traffic to a copy of `$APP_IMAGE` on the copy server `server` (033), using only its
 * own WireGuard-bound `app-proxy` (no shared edge, no `opscrew-edge` network, no OpenLiteSpeed
 * cache purge). `writeEnv` is the line that writes `$APP_IMAGE` to `.env`, and `notPublished` what
 * to say when the proxy can't get its port.
 */
export function switchCopyApp(
  plan: DeployPlan,
  server: string,
  hosts: string,
  failed: readonly string[],
  onExit: readonly string[] = [],
  writeEnv: string = writeEnvFor(plan, server),
  notPublished?: string,
): string[] {
  const { strategy } = plan.deploy;
  const drainSeconds = drainSecondsOf(plan);
  const app = plan.app.name;
  const kamal = [
    'name="$(docker inspect --format \'{{.Name}}\' "$new")"',
    `if ! ${deployToProxy(plan, hosts)}; then`,
    ...failed.map((line) => `  ${line}`),
    '  docker rm -f "$new" > /dev/null',
    "  exit 1",
    "fi",
  ];
  if (strategy === "recreate") {
    const pause = unlessClosed(
      plan,
      `${kamalProxy(`pause ${app} --drain-timeout ${drainSeconds}s --max-pause ${maxPauseSeconds(plan)}s`)} > /dev/null 2>&1 || true`,
    );
    const resume = unlessClosed(plan, `${kamalProxy(`resume ${app}`)} > /dev/null 2>&1 || true`);
    const trap = [resume, ...onExit].join("; ");
    return [
      ...ensureCopyAppProxy(plan, server, notPublished),
      `trap '${trap}' EXIT`,
      pause,
      writeEnv,
      "docker compose up -d --no-deps app",
      'new="$(docker compose ps -aq app)"',
      ...kamal,
      unlessClosed(plan, kamalProxy(`resume ${app}`)),
    ];
  }
  return [
    ...ensureCopyAppProxy(plan, server, notPublished),
    "old=\"$(docker compose ps -aq app | tr '\\n' ' ')\"",
    'docker compose up -d --no-deps --no-recreate --scale "app=$(( $(echo $old | wc -w) + 1 ))" app',
    'new=""',
    "for id in $(docker compose ps -aq app); do",
    '  case " $old " in *" $id "*) ;; *) new="$id" ;; esac',
    "done",
    ...kamal,
    writeEnv,
    "for id in $old; do",
    '  docker stop "$id" > /dev/null',
    '  docker rm "$id" > /dev/null',
    "done",
  ];
}

/**
 * The pre-pull script on the copy server `server` (033, POSIX sh): logs out of the app's own
 * Docker settings on exit, validates `$1` as a GHCR digest ref, and pulls the app image (plus
 * `app-proxy` on web copies) before `APP_SERVER` runs any migration or switches traffic.
 */
export function copyServerPrepullCommands(plan: DeployPlan, server: string): string[] {
  const isWebCopy = plan.app.servers?.includes(server) ?? false;
  const workers = processServices(plan, server);
  const fronted = usesCanaryFront(plan) && loadBalancerPrivateBind(plan, server) !== undefined;
  const services = [
    ...(isWebCopy ? ["app", APP_KAMAL_PROXY_SERVICE] : []),
    ...(fronted ? [CANARY_FRONT_SERVICE] : []),
    ...workers,
  ];
  return [
    ...SCRIPT_ROOTS,
    "set -eu",
    `export DOCKER_CONFIG=${appFolder(plan)}/.docker`,
    `trap '${LOGOUT}' EXIT`,
    `cd ${appFolder(plan)}`,
    'target="${1:-}"',
    ...IMAGE_REF,
    'if [ -z "$target" ] || ! image_ref "$target"; then',
    `  echo ${shellQuote(`::error::The pre-pull step of the copy server ${server} was given no image digest it can use, so nothing changed there. Run the workflow again.`)}`,
    "  exit 1",
    "fi",
    'export APP_IMAGE="$target"',
    `docker compose pull ${services.join(" ")}`,
  ];
}

/**
 * The serial rolling switch script on the copy server `server` (033, POSIX sh, `$1` = `$IMAGE`):
 * saves `.env` to `.env.previous`, switches the web copy through its WireGuard-bound `app-proxy`
 * and verifies HTTP health on `<wg_ip>:18090` (for web copies), starts and checks any workers
 * placed on `server`, and writes `finished` to `.start.outcome`. Never runs `release` or `cron`.
 * With scaled workers there (feature 100), the word after the mode holds the app server's lists, and
 * the one after that says whether the app is closed ({@link closedLikeApp}).
 */
export function copyServerSwitchCommands(plan: DeployPlan, server: string): string[] {
  const isWebCopy = plan.app.servers?.includes(server) ?? false;
  const edgeCopy = isWebCopy && !usesManagedLoadBalancer(plan);
  const inactiveCopy = edgeCopy || (isWebCopy && usesProviderBalancerGate(plan));
  const canary = isWebCopy && canaryOnServer(plan);
  const closes = canClose(plan);
  const onExit = closedExit(plan, server);
  const workers = processServices(plan, server);
  const scaled = scaledWorkers(plan, server).length > 0;
  const hosts = proxyHosts(plan, undefined);
  const writeEnv = markSwitched(plan, writeEnvFor(plan, server));
  const [primaryHost] = siteHosts(plan);
  const wgIp = privateAddress(plan, server);
  const copyUrl = isWebCopy ? `http://${wgIp}:${APP_COPY_PROXY_PORT}${healthPath(plan)}` : "";
  const hostArg = primaryHost === undefined ? "" : ` -H ${shellQuote(`Host: ${primaryHost}`)}`;
  const copyHealthCheck = isWebCopy
    ? [
        ...(loadBalancerPrivateBind(plan, server) === undefined
          ? [
              `proxy_port="$(docker compose port ${APP_KAMAL_PROXY_SERVICE} 80 2> /dev/null || true)"`,
            ]
          : []),
        `if ${
          loadBalancerPrivateBind(plan, server) === undefined
            ? `[ "$proxy_port" != ${shellQuote(`${wgIp}:${APP_COPY_PROXY_PORT}`)} ]`
            : copyProxyUnpublished(plan, server, `${wgIp}:${APP_COPY_PROXY_PORT}`)
        } || ! ${kamalProxy("list")} | grep -Fq ${shellQuote(plan.app.name)}; then`,
        '  for id in $(docker compose ps -aq app); do keep_failed app "$id" health; done',
        `  echo ${shellQuote(`::error::The copy on the server ${server} switched its container, but its app-proxy is not serving ${plan.app.name} on ${wgIp}:${APP_COPY_PROXY_PORT}, so OpsCrew will roll back.`)}`,
        "  exit 1",
        "fi",
        "if command -v curl > /dev/null 2>&1; then",
        "  copy_ok=0",
        "  for attempt in 1 2 3 4 5; do",
        `    if curl -fsS --max-time 10${hostArg} ${shellQuote(copyUrl)} > /dev/null; then copy_ok=1; break; fi`,
        "    sleep 2",
        "  done",
        '  if [ "$copy_ok" -ne 1 ]; then',
        '    for id in $(docker compose ps -aq app); do keep_failed app "$id" health; done',
        `    echo ${shellQuote(`::error::The copy on the server ${server} switched its container, but did not answer health checks on ${copyUrl}, so OpsCrew will roll back.`)}`,
        "    exit 1",
        "  fi",
        "fi",
      ]
    : [];
  const inactiveBranch = inactiveCopy
    ? [
        'if [ "$MODE" = inactive ]; then',
        `  ${markSwitched(plan, writeEnvFor(plan, server), { mark: `echo ${INACTIVE_SWITCH} > ${START_SWITCHED}` })}`,
        ...(usesProviderBalancerGate(plan)
          ? ensureCopyAppProxy(plan, server).map((line) => `  ${line}`)
          : []),
        "  docker compose up --no-start --no-deps app",
        ...recordProcesses(workers, scaled).map((line) => `  ${line}`),
        ...startProcesses(
          workers,
          [
            `printf ${shellMessage(processFailed(plan))} "$service" "$service"`,
            'keep_failed "$service" "$id" "process $service"',
          ],
          scaled,
          closes,
        ).map((line) => `  ${line}`),
        "  _release_ran=false",
        ...writeReleaseRecord(plan, {}, { includeSettingsHash: true }).map((line) => `  ${line}`),
        ...pruneVersions(plan).map((line) => `  ${line}`),
        `  echo finished > ${START_OUTCOME}`,
        "  exit 0",
        "fi",
      ]
    : [];
  const positionalArgs = [
    ...(canary || inactiveCopy ? [["MODE", "deploy"]] : []),
    ...(scaled ? [["_active_workers", ""]] : []),
    ...(closes ? [["closed", "open"]] : []),
    ...(canary
      ? [
          ["CANARY_PERCENT", ""],
          ["_canary_run", ""],
        ]
      : []),
  ];
  return [
    ...SCRIPT_ROOTS,
    "set -eu",
    `cd ${appFolder(plan)}`,
    ...startLock(plan),
    ...heldRefusal(plan, {}),
    `echo started > ${START_OUTCOME}`,
    ...(isWebCopy ? activeRolloutRefusal(plan) : []),
    'target="${1:-}"',
    'if [ "${OPSCREW_CONTROLLER_ROLLBACK:-}" = 1 ] && [ "${2:-}" = rollback ]; then',
    "  _ctrl_rb=1",
    ...(canary || inactiveCopy ? ["  MODE=rollback"] : []),
    ...(scaled ? ['  _active_workers=""'] : []),
    ...(closes ? ["  closed=open"] : []),
    ...(canary ? ['  CANARY_PERCENT=""', '  _canary_run=""'] : []),
    "else",
    "  _ctrl_rb=0",
    ...positionalArgs.map(([name, otherwise], at) => `  ${name}="\${${at + 2}:-${otherwise}}"`),
    "fi",
    ...IMAGE_REF,
    'if [ -z "$target" ] || ! image_ref "$target"; then',
    `  echo ${shellQuote(`::error::The deploy step of the copy server ${server} was given no image digest it can use, so nothing changed there. Run the workflow again.`)}`,
    "  exit 1",
    "fi",
    ...closedLikeApp(plan, server),
    ...staysClosed(plan, server, onExit),
    ...(canary ? [...canaryPercentCheck(), ...closedCanaryRefusal(plan)] : []),
    ...(canary
      ? [
          `if [ "$_ctrl_rb" != 1 ] && [ "$MODE" != canary ]; then if [ -f .env ]; then ${KEEP_ENV}; else rm -f .env.previous; fi; fi`,
        ]
      : [
          `if [ "$_ctrl_rb" != 1 ]; then if [ -f .env ]; then ${KEEP_ENV}; else rm -f .env.previous; fi; fi`,
        ]),
    'export APP_IMAGE="$target"',
    'RUN_IMAGE="$target"',
    ...keepFailed(plan),
    ...idleWorkerFunctions(plan, server),
    ...wakeStoppedLines(plan, server),
    ...inactiveBranch,
    ...(canary ? canaryStartLines(plan, false) : []),
    // Behind a load balancer visitors come in here: they get the page before a copy runs.
    ...(closes && isWebCopy && !edgeCopy
      ? [
          `if ${closedTest()}; then`,
          ...[...ensureCopyAppProxy(plan, server), ...closedPagePlace(plan, server)].map(
            (line) => `  ${line}`,
          ),
          "fi",
        ]
      : []),
    ...recordProcesses(workers, scaled),
    ...goesOnFromHere(),
    ...(isWebCopy
      ? switchCopyApp(
          plan,
          server,
          hosts,
          [
            'keep_failed app "$new" health',
            `echo ${shellQuote(`::error::The new version on the copy server ${server} did not pass its health check (GET ${healthPath(plan, "the copy server deploy")} on port ${requireWebProcess(plan, "the copy server deploy").port}) within ${deployTimeoutSeconds(plan)} seconds, so OpsCrew removed it and will roll back.`)}`,
          ],
          onExit,
          writeEnv,
        )
      : [writeEnv]),
    ...copyHealthCheck,
    ...startProcesses(
      workers,
      [
        `printf ${shellMessage(processFailed(plan))} "$service" "$service"`,
        'keep_failed "$service" "$id" "process $service"',
      ],
      scaled,
      closes,
    ),
    ...stayClosed(plan, server),
    "_release_ran=false",
    ...writeReleaseRecord(plan, {}, { includeSettingsHash: true }),
    ...(canary
      ? ['if [ "$MODE" != canary ]; then', ...pruneVersions(plan).map((line) => `  ${line}`), "fi"]
      : pruneVersions(plan)),
    `echo finished > ${START_OUTCOME}`,
  ];
}

/**
 * The rollback script on the copy server `server` (033, POSIX sh, `$1` = failed `$IMAGE`):
 * prints `unchanged` if this copy never switched to `$1`, `no-previous` if `.env.previous` is
 * absent or identical, or switches the copy's web container and workers back to `.env.previous`
 * and prints `restored`. The values of `app.env` come back as on the app's server
 * ({@link BEFORE_SWITCH_BACK}). A web copy the autoscaler keeps stopped ({@link INACTIVE_SWITCH})
 * gets its container created again on the version and values from before, still not started.
 */
export function copyServerRollbackCommands(plan: DeployPlan, server: string): string[] {
  const isWebCopy = plan.app.servers?.includes(server) ?? false;
  const workers = processServices(plan, server);
  const hosts = proxyHosts(plan, undefined);
  const keepLines = isWebCopy
    ? [
        `outcome="$(cat ${START_OUTCOME} 2> /dev/null || true)"`,
        'if [ "$outcome" != kept ]; then',
        '  why=start; if [ "$outcome" = finished ]; then why=check; fi',
        '  for id in $(docker compose ps -aq app); do keep_failed app "$id" "$why"; done',
        "fi",
      ]
    : [];
  const onExit = closedExit(plan, server);
  const switchBack = () =>
    switchCopyApp(
      plan,
      server,
      hosts,
      [
        `echo ${shellQuote(`::error::The previous version on the copy server ${server} did not pass its health check either.`)}`,
      ],
      onExit,
    );
  const back = [
    ...(!isWebCopy
      ? [writeEnvFor(plan, server)]
      : usesManagedLoadBalancer(plan)
        ? switchBack()
        : [
            `if [ "$(cat ${START_SWITCHED})" = ${INACTIVE_SWITCH} ]; then`,
            `  ${writeEnvFor(plan, server)}`,
            "  docker compose up --no-start --no-deps app",
            "else",
            ...switchBack().map((line) => `  ${line}`),
            "fi",
          ]),
    ...restoreProcesses(workers, scaledWorkers(plan, server).length > 0, canClose(plan)),
    ...stayClosed(plan, server),
  ];
  return [
    ...SCRIPT_ROOTS,
    ...finishesAlone([
      "set -eu",
      `cd ${appFolder(plan)}`,
      ...startLock(
        plan,
        `::error::The start script of this run is still running on the copy server ${server} after ${startLockWaitMinutes(plan)} minutes, so the rollback step changed nothing there.`,
      ),
      ...heldRefusal(plan, {}, "held"),
      ...forgetFilesCommands(plan),
      ...staysClosed(plan, server, onExit),
      'RUN_IMAGE="$1"',
      ...keepFailed(plan),
      ...idleWorkerFunctions(plan, server),
      ...valuesChanged(plan, server),
      ...BEFORE_SWITCH_BACK,
      ...keepLines,
      "APP_IMAGE=\"$(sed -n 's/^APP_IMAGE=//p' .env.previous)\"",
      "export APP_IMAGE",
      "restore_values",
      "{",
      ...back.map((line) => `  ${line}`),
      "} >&2",
      ...restoreReleaseRecord({}),
      `rm -f .env.previous ${PREVIOUS_PROCESSES} ${START_SWITCHED}`,
      "echo restored",
    ]),
  ];
}
