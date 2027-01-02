/**
 * `opscrew rotate <service>…` on servers, cloud and the user's own (025 plan.md 3., US1, FR-2501 to
 * FR-2505, FR-2512): new values for the services' generated secrets, kept beside the old ones on
 * this computer until done; one plan approved by its hash (`remote-exec`, as 024's restore); then,
 * with the app's deploys kept away (`./services-host`), the deploy secrets replaced and each server's `rotate.sh`
 * run over SSH with the env files and values on its stdin (the extra servers' `begin` before the
 * app's server's whole run and their `finish` after); the record and the recovery copy after.
 * A failure keeps the values and the deploys away, and says the step and how to go on or put the
 * old values back (`--undo`). Nothing it prints, audits or asks holds a value or a server's address.
 */
import type { CommandResult, RemoteRunOptions } from "@opscrew/contracts";
import { isUserFacingError, listText, OpsCrewError, parseHold, upperFirst } from "@opscrew/core";
import { gitPlatformByCicdProvider } from "@opscrew/git-platforms";
import {
  appDir,
  CREATED_DIR,
  CREATED_SET,
  CREATED_SET_KEPT,
  copyServerEnvSecrets,
  createdSetEnvFiles,
  DEPLOY_SECRETS,
  hasLogin,
  hasRemoteServices,
  hasSupportingServices,
  hasWorkerDbEnv,
  nativeRconVariable,
  oldCompanionText,
  processServices,
  RELEASE_DB_ENV,
  ROTATE_APPROVAL_FILE,
  ROTATE_DIR,
  renderRotateCheck,
  rotateApprovalLine,
  rotateInput,
  serviceEnvSecret,
  serviceSecrets,
  serviceSpec,
  shellQuote,
  WORKER_DB_ENV,
} from "@opscrew/iac-templates";
import {
  APP_SERVER,
  appCopyServers,
  type DeployPlan,
  hasRemoteAppCopies,
  linuxGsmOf,
  linuxGsmRconToken,
  onOneServer,
  type PlanService,
  poolServers,
  postgresLogins,
  postgresPooler,
  releasedByUser,
  secretsOnServer,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { requireNoUnmigratedRuntimeSwitch } from "../game-migrate/guard";
import type { MoveShell } from "../move/shells";
import { isOwnSwarmPlan, refuseOnOwnSwarm, SWARM_SHOWS } from "../own/swarm";
import { requireNoCloudflareMove } from "../provision/guard";
import { requireNewestStore } from "../provision/known-values";
import { dbEnvFiles, deploySecretPlace } from "../provision/secrets";
import {
  type ApprovedStoreWrite,
  approveServerSecrets,
  type CoveringApproval,
  requireMovedBack,
  type ServerSecretsServices,
} from "../provision/server-secrets";
import type { ProvisionServices } from "../provision/types";
import { type RefreshRecoveryResult, refreshRecoveryCopy } from "../secrets/copy";
import {
  readServerEncryptedEnvNames,
  requireDeployedEncryptedNames,
  stripEncryptedEnvText,
} from "../shared/app-env";
import { registerAppSecrets } from "../shared/app-secrets";
import { APPROVAL_SECONDS } from "../shared/approvals";
import { bringCreatedCopies } from "../shared/created-copies";
import { deployText } from "../shared/deploy-words";
import { codeOf, continued, hintOf } from "../shared/errors";
import { holdWords } from "../shared/hold-unit";
import { requireNoLeftPool } from "../shared/pool-record";
import { serverWords } from "../shared/server-address";
import { readEncryptedEnvNames } from "../shared/values-file";
import { READ_TIMEOUT_MS, scriptSaid } from "../snapshot/hosts";
import { requireNoDeployOrMove, type SnapshotRun, unseenDeployLines } from "../snapshot/run";
import { serverShell } from "../status/servers";
import { recordAppEnvText } from "../values/record";
import { passwordKey } from "../vpn/grants";
import { appSecretNames, appSuccessNote, isAppName, newAppValues, withAppEnv } from "./app-values";
import { type RotationOf, rotatesAtHost } from "./on-platform";
import { rotateOwnSwarmServices } from "./own-swarm";
import {
  approveRotation,
  approveUndo,
  grantSteps,
  type RotationPlan,
  rotationHash,
  type ServerRun,
  type ServiceStep,
  serverRuns,
  serviceSteps,
  startsMatch,
  stepValues,
} from "./plan";
import { refusePreviewServices } from "./previews";
import { assertValuesCurrent } from "./record";
import {
  type HeldRun,
  type RotationRepository,
  type ServicesHost,
  servicesHost,
} from "./services-host";
import {
  completePendingRotation,
  type GrantLogin,
  grantName,
  newRotationValues,
  recordedGeneration,
  serviceEnvTexts,
  serviceSides,
  swapAppEnv,
} from "./values";
import {
  ADDON_ROTATION_HASH,
  asItBegan,
  beganElsewhere,
  dropPendingRotation,
  forgetPlannedRotation,
  keepPendingRotation,
  nothingToUndo,
  type PendingRotation,
  type RotationValues,
  readPendingRotation,
  rotateCommand,
  sameNames,
  unfinishedRotation,
} from "./values-pending";

const noEncryption = (host: string) =>
  `OpsCrew encrypts an app's data at rest only for a repository on GitHub, whose scheduled run unlocks it after a restart. This one is on ${host}, so it has no such key.`;

/** Why a repository on `host`, which isn't GitHub, has no such credential (#775). */
const ONLY_ON_GITHUB: Readonly<Record<string, (host: string) => string>> = {
  "check-key": (host) =>
    `Only the scheduled check in GitHub Actions logs in with a check key. This repository is on ${host}, so it has none.`,
  "preview-key": (host) =>
    `A preview key belongs to a preview environment. This repository is on ${host}, where OpsCrew runs no previews, so it has none.`,
  "data-key": noEncryption,
  "unlock-key": noEncryption,
  "preview-token": (host) =>
    `A preview token belongs to previews on a Docker Swarm in a Portainer, which OpsCrew deploys to only from GitHub. This repository is on ${host}, so it has none.`,
  github: (host) =>
    `OpsCrew uses a GitHub token only for a repository on GitHub, and this one is on ${host}.`,
  ghcr: (host) =>
    `\`ghcr\` is the token a Portainer, or a preview environment in one, pulls a private image with, and OpsCrew deploys there only from GitHub. This repository is on ${host}. If its pipeline pushes to GitHub Container Registry, that login is \`registry-token\`.`,
  "cloudflare-deploy": (host) =>
    `OpsCrew deploys to Cloudflare's hosting only from a repository on GitHub, and this one is on ${host}.`,
  ntfy: (host) =>
    `The scheduled check holds ntfy's token in GitHub Actions or in the Cloudflare uptime Worker. This repository is on ${host}, and this environment doesn't use the Worker, so nothing holds one.`,
  "registry-token": (host) =>
    `The deploy pipeline on ${host} logs in to this app's registry by itself, so OpsCrew keeps no login of it.`,
};

/**
 * Stops the rotation of what exists only for a repository on GitHub, or only for a deploy pipeline
 * in an environment without one (feature 123), before anything changes, and
 * says why this one has none.
 * @throws OpsCrewError `PHASE_PRECONDITION`; `flags` are the hint's command's.
 */
export function requireRotationOnGitHub(
  plan: Pick<DeployPlan, "cicd" | "target" | "observability" | "environment">,
  what: RotationOf,
  flags: string,
): void {
  if (rotatesAtHost(plan, what)) return;
  const { displayName } = gitPlatformByCicdProvider(plan.cicd.provider);
  const named = what.name ?? what.kind;
  const why =
    (releasedByUser(plan) && named !== "check-key"
      ? `You release this environment yourself, and only a deploy pipeline uses \`${named}\`, so it has none.`
      : ONLY_ON_GITHUB[named]?.(displayName)) ??
    `OpsCrew rotates this only for a repository on GitHub, and this one is on ${displayName}.`;
  throw new OpsCrewError("PHASE_PRECONDITION", `${why} Nothing was changed.`, {
    hint: `\`opscrew rotate${flags}\` lists every credential this environment has and its age. For a secret you made yourself, give the app a new one with \`opscrew values set <name>${flags}\`.`,
  });
}

/** What {@link rotateServices} reaches besides this computer. */
export interface RotateServicesOptions extends RotationRepository {
  /** `--undo`: puts the old values of the unfinished rotation back instead. */
  undo?: boolean;
  /** Tests: a server's shell, given its address (default: ssh with the login `opscrew logs` uses). */
  remote?: ProvisionServices["remote"];
  /** Tests: the host adapter that writes the deploy secrets kept on the app's server (122). */
  host?: ServerSecretsServices["host"];
  /** Tests: how the user's own Docker Swarm is reached (default: the login provision uses). */
  own?: ProvisionServices["own"];
  /** Tests: the wait for a running deploy. */
  sleep?: ProvisionServices["sleep"];
  now?: ProvisionServices["now"];
}

/** A finished rotation, or its undo. */
export interface ServicesRotation {
  /** The hash its plan was approved by. */
  hash: string;
  /** The recovery copy, refreshed: its files for the caller's pull request. */
  copy: RefreshRecoveryResult;
}

/** A finished rotation of a device's login, or its undo. */
export interface DeviceLoginRotation extends ServicesRotation {
  /** The login's new password, to show once and never log; absent after an undo. */
  password?: string;
}

/**
 * What one rotation changes: the services' generated secrets, the device logins and the app's own
 * secrets (`app:<NAME>`, `./app-values`).
 */
interface RotationRequest {
  services: readonly PlanService[];
  grants: readonly GrantLogin[];
  app?: readonly string[];
}

/** The exit code of a command whose server has no app's folder. */
const NO_FOLDER = 3;
/** The exit code of the read of the app's settings on a server that has none. */
const NO_APP_ENV = 4;
/** How long one run of `rotate.sh` may take: its restarts and the app's switch, each waited for. */
const RUN_TIMEOUT_MS = 30 * 60_000;
/** `rotate.sh` in the rotation's folder on each server. */
const SCRIPT = `${ROTATE_DIR}/rotate.sh`;
/** What a refusal before any change ends with. */
const UNCHANGED = "Nothing was changed.";

/** What `rotate.sh` is asked to do (`rotateApprovalLine`'s runs). */
type RotateAction = Parameters<typeof rotateApprovalLine>[1];

/** One server of the rotation, as the deploy user in the app's folder. */
interface RotateHost {
  server: string;
  /** `the app's server`, `server data`. */
  words: string;
  run(command: string, options: RemoteRunOptions): Promise<CommandResult>;
  /** The same as the app's hold takes it (`shared/app-hold`). */
  shell: MoveShell;
}

/**
 * `command` as the deploy user, the app's folder's owner: through `runuser` in a root shell (the
 * user's own server through its admin login), as it is otherwise (`deploy` itself). Its stdin
 * stays the command's.
 */
function asDeploy(command: string): string {
  const quoted = shellQuote(command);
  return `if [ "$(id -u)" = 0 ]; then runuser -u deploy -- sh -c ${quoted}; else sh -c ${quoted}; fi`;
}

/** The server `server` of `plan` through the login `opscrew logs` uses; its address redacted. */
async function rotateHost(
  deps: PhaseDeps,
  plan: DeployPlan,
  server: string,
  options: Pick<RotateServicesOptions, "remote">,
): Promise<RotateHost> {
  const { docker, login } = await serverShell(
    deps,
    plan,
    server,
    options.remote === undefined ? {} : { remote: options.remote },
  );
  deps.redactor.addName(login.host, "server-address");
  const dir = appDir(plan);
  const run = (command: string, runOptions?: RemoteRunOptions) =>
    docker.run(`cd ${shellQuote(dir)} || exit ${NO_FOLDER}; ${asDeploy(command)}`, runOptions);
  return {
    server,
    words: serverWords(server),
    run,
    shell: { name: server, port: login.port, remote: { host: login.host, run } },
  };
}

/**
 * The plain error of a command on `host` that failed (`what` follows "could not"), with `after`
 * (`Nothing was changed.` before the rotation began).
 */
function hostFailure(
  deps: PhaseDeps,
  host: Pick<RotateHost, "words">,
  result: CommandResult,
  what: string,
  after = "",
): OpsCrewError {
  const tail = after === "" ? "" : ` ${after}`;
  if (result.exitCode === 255 || result.timedOut === true) {
    return new OpsCrewError(
      "COMMAND_FAILED",
      `${upperFirst(host.words)} did not answer over SSH, so OpsCrew could not ${what}.${tail}`,
      { hint: "Check that it is on and reachable (`opscrew status`)." },
    );
  }
  if (result.exitCode === NO_FOLDER) {
    return new OpsCrewError(
      "PHASE_PRECONDITION",
      `There is no folder of the app on ${host.words}, so OpsCrew could not ${what}.${tail}`,
      { hint: "Deploy the app first (`opscrew provision`)." },
    );
  }
  const said = scriptSaid(result, deps.redactor.redact);
  return new OpsCrewError(
    "COMMAND_FAILED",
    `OpsCrew could not ${what} on ${host.words} (exit code ${result.exitCode})${said === "" ? "." : `: ${said.replace(/\.?$/, ".")}`}${tail}`,
    { hint: "Fix what it names." },
  );
}

/**
 * The named services of `plan`, in the plan's order.
 * @throws OpsCrewError `INVALID_INPUT` for a name of no service, or of one without a login OpsCrew
 * made (Kafka and Redpanda without theirs).
 */
function namedServices(plan: DeployPlan, names: readonly string[], flags: string): PlanService[] {
  const unknown = names.filter((name) => !plan.services.some((s) => s.name === name));
  const list = `\`opscrew rotate${flags}\` lists what can be rotated.`;
  if (unknown.length > 0) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${listText(unknown)} ${unknown.length === 1 ? "is no service" : "are no services"} of ${plan.app.name}. Nothing was changed.`,
      { hint: list },
    );
  }
  const services = plan.services.filter((service) => names.includes(service.name));
  for (const service of services) {
    if (serviceSecrets(service).length > 0 && hasLogin(service)) continue;
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${service.name} has no login OpsCrew made, so there is nothing of it to rotate. Nothing was changed.`,
      { hint: list },
    );
  }
  if (services.length === 0) throw new Error("rotateServices needs a service to rotate.");
  return services;
}

/** The read-only script that prints each running service's start command, by service. */
function startsScript(services: readonly string[]): string {
  return [
    `for s in ${services.join(" ")}; do`,
    '  c="$(docker compose ps -q "$s" 2> /dev/null | head -n 1)"',
    '  if [ -z "$c" ]; then continue; fi',
    `  printf 'entrypoint %s %s\\n' "$s" "$(docker inspect --format '{{json .Config.Entrypoint}}' "$c")"`,
    `  printf 'cmd %s %s\\n' "$s" "$(docker inspect --format '{{json .Config.Cmd}}' "$c")"`,
    "done",
  ].join("\n");
}

/** {@link startsScript}'s answer: each service's entrypoint and command, as Docker holds them. */
function readStarts(stdout: string): Map<string, { entrypoint?: unknown; command?: unknown }> {
  const starts = new Map<string, { entrypoint?: unknown; command?: unknown }>();
  for (const match of stdout.matchAll(/^(entrypoint|cmd) ([a-z0-9-]+) (.*)$/gm)) {
    const service = match[2] ?? "";
    let value: unknown;
    try {
      value = JSON.parse(match[3] ?? "");
    } catch {
      value = match[3];
    }
    const key = match[1] === "cmd" ? "command" : "entrypoint";
    starts.set(service, { ...starts.get(service), [key]: value });
  }
  return starts;
}

/**
 * The services of `services` on `host` that don't run there (`missing`), or run on a start command
 * other than the catalog's (`outdated`: one from before 025, which keeps no copy of its value in its
 * container, so a restart would put the old value back), by name; none for one that is current.
 * Read-only, one command; a failed read ends with `after` (what is true then).
 * @throws OpsCrewError when the read fails.
 */
export async function startStates(
  deps: PhaseDeps,
  plan: DeployPlan,
  host: Pick<RotateHost, "words" | "run">,
  services: readonly PlanService[],
  after = UNCHANGED,
): Promise<Map<string, "missing" | "outdated">> {
  const result = await host.run(startsScript(services.map((s) => s.name)), {
    timeoutMs: READ_TIMEOUT_MS,
  });
  if (result.exitCode !== 0) {
    throw hostFailure(deps, host, result, "read the services' start commands", after);
  }
  const starts = readStarts(result.stdout);
  const states = new Map<string, "missing" | "outdated">();
  for (const service of services) {
    const found = starts.get(service.name);
    if (found === undefined) states.set(service.name, "missing");
    else if (!startsMatch(plan, service, found)) states.set(service.name, "outdated");
  }
  return states;
}

/**
 * Refuses, before any change, a rotated service that does not run on its server while the
 * rotation has not `begun` (one that began goes on, and its switch starts the service again;
 * provision refuses while it is unfinished), or one that runs on a start command other than the
 * catalog's ({@link startStates}): a deploy first starts it on the new one, or once the rotation
 * began, the version of OpsCrew it began with goes on. Read-only, one command per server.
 */
async function requireCurrentStarts(
  deps: PhaseDeps,
  plan: DeployPlan,
  runs: readonly ServerRun[],
  hosts: ReadonlyMap<string, RotateHost>,
  rotation: { again: string; flags: string; step: PendingRotation["step"] | undefined },
): Promise<void> {
  const { again, flags, step } = rotation;
  const begun = step !== undefined;
  for (const run of runs) {
    // A standby's step changes only its env file: nothing in its container is read or changed.
    const services = [
      ...new Map(
        run.steps
          .filter((step) => step.standby !== true)
          .map((step) => [step.service.name, step.service]),
      ).values(),
    ];
    if (services.length === 0) continue;
    const host = hosts.get(run.server) as RotateHost;
    deps.reporter.step(`Reading what runs on ${host.words}`);
    const states = await startStates(deps, plan, host, services);
    for (const service of services) {
      const spec = serviceSpec(service.kind);
      const state = states.get(service.name);
      if (state === "missing") {
        if (begun) continue;
        throw new OpsCrewError(
          "PHASE_PRECONDITION",
          `${service.name} (${spec.title}) is not running on ${host.words}, so OpsCrew can't change its value. Nothing was changed.`,
          {
            hint: `Start it with a deploy (${deployText(plan, flags)}), then run \`${again}\` again.`,
          },
        );
      }
      if (state === undefined) continue;
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `${service.name} (${spec.title}) on ${host.words} still runs on a start command from before this version of OpsCrew, which keeps no copy of its value in the container: a restart would bring the old value back. Nothing was changed.`,
        {
          // Provision refuses while a rotation is unfinished.
          hint: begun
            ? await asItBegan(deps, again, step, "opscrew/")
            : `Run \`opscrew provision${flags}\` and let its deploy finish, which starts ${service.name} on its new start command, then run \`${again}\` again.`,
        },
      );
    }
  }
}

/**
 * Refuses, before the first secret or password changes, a rotation that `rotate.sh` would refuse on
 * any of its servers ({@link renderRotateCheck}): with several servers, one has its new values by
 * the time the next one refuses. Read-only, one command per server.
 */
async function requireReadyServers(
  deps: PhaseDeps,
  plan: DeployPlan,
  runs: readonly ServerRun[],
  hosts: ReadonlyMap<string, RotateHost>,
  { again, flags }: { again: string; flags: string },
): Promise<void> {
  const deploy = `Deploy the app (${deployText(plan, flags)}), then run \`${again}\` again.`;
  for (const run of runs) {
    const host = hosts.get(run.server) as RotateHost;
    deps.reporter.step(`Checking that ${host.words} is ready for the rotation`);
    const check = renderRotateCheck(
      plan,
      run.steps.map((step) => step.step),
      run.server,
    ).join("\n");
    const result = await host.run(check, { timeoutMs: READ_TIMEOUT_MS });
    if (result.exitCode !== 0) {
      throw hostFailure(deps, host, result, "check what the rotation needs", UNCHANGED);
    }
    const [line] = result.stdout.split("\n").filter((each) => each !== "");
    if (line === undefined) continue;
    const refuse = (text: string, hint: string) =>
      new OpsCrewError("PHASE_PRECONDITION", `${text} ${UNCHANGED}`, { hint });
    const [word, ...rest] = line.split(" ");
    const what = rest.join(" ");
    switch (word) {
      case "unfinished":
        throw refuse(
          `An earlier rotation stopped on ${host.words} before it finished.`,
          `Finish it by running its \`opscrew rotate\` again, or put its old values back with its \`--undo\`, then run \`${again}\`.`,
        );
      case "held": {
        const { who, end } = await holdWords(deps, parseHold(what), flags, plan);
        throw refuse(
          `On ${host.words}, ${who.charAt(0).toLowerCase()}${who.slice(1)} holds the app, so its credentials can't change now.`,
          end,
        );
      }
      case "busy":
        throw refuse(
          `A deploy, a rollback, a restore or a snapshot is running on ${host.words}, which holds the app's start lock.`,
          `Wait until it has finished, then run \`${again}\` again.`,
        );
      case "companion": {
        const [service = "", companion = "", folder = ""] = rest;
        const { problem, wayOut } = oldCompanionText(plan, { service, companion, folder });
        throw refuse(
          `On ${host.words}, ${problem}, so OpsCrew does not start ${companion} again with a new value.`,
          `${wayOut}. Then run \`${again}\` again.`,
        );
      }
      case "missing":
        throw refuse(
          `${upperFirst(host.words)} has no ${what} in the app's folder (each deploy writes it), so OpsCrew can't change it there.`,
          deploy,
        );
      case "no-image":
        throw refuse(
          `${upperFirst(host.words)} runs no version of the app yet (its .env there names no image), so OpsCrew can't start the app on the new values.`,
          deploy,
        );
      default:
        throw refuse(
          `The deploy user can't write in the app's folder on ${host.words}.`,
          `Give that folder back to the user deploy there, then run \`${again}\` again.`,
        );
    }
  }
}

/**
 * The app's settings (`file` in its folder, or else the first of `others` that is there) on a server, as
 * the deploy wrote them; never shown.
 * @throws OpsCrewError `PHASE_PRECONDITION` when the server has none (no deploy finished there).
 */
async function readAppEnv(
  deps: PhaseDeps,
  host: RotateHost,
  plan: DeployPlan,
  again: string,
  flags: string,
  file = "app.env",
  others: readonly string[] = [],
): Promise<string> {
  const read =
    others.length === 0
      ? `[ -f ${file} ] || exit ${NO_APP_ENV}; cat ${file}`
      : `for f in ${[file, ...others].join(" ")}; do if [ -f "$f" ]; then cat "$f"; exit 0; fi; done; exit ${NO_APP_ENV}`;
  const result = await host.run(read, { timeoutMs: READ_TIMEOUT_MS });
  if (result.exitCode === NO_APP_ENV) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The app's server has no ${file} in the app's folder (each deploy writes it), so OpsCrew can't give the app its new values. Nothing was changed.`,
      {
        // A native game without a service has none to read, and no deploy writes one (093).
        hint: !readsAppEnv(plan)
          ? "This LinuxGSM game has no service whose login app.env holds, and OpsCrew writes nothing into the game's own config: change the value there."
          : `Deploy the app (${deployText(plan, flags)}), then run \`${again}\` again.`,
      },
    );
  }
  if (result.exitCode !== 0) {
    throw hostFailure(deps, host, result, `read the app's settings (${file})`, UNCHANGED);
  }
  return result.stdout;
}

/** False for a native LinuxGSM game whose host gets no `app.env`: no service, no companion (093). */
function readsAppEnv(plan: DeployPlan): boolean {
  return linuxGsmOf(plan) === undefined || hasSupportingServices(plan) || hasRemoteServices(plan);
}

/** The database env files beside `app.env` (047, 050), each with its deploy secret. */
const DB_ENV_FILES = [RELEASE_DB_ENV, WORKER_DB_ENV];

/**
 * The deploy secrets a rotation of `services` replaces, by their unprefixed names: the app's
 * settings, the release's with a PostgreSQL's own logins, the workers' beside its pooler, those of
 * the copies on other servers, kept and created, and each running one's env file.
 */
function rotatedSecrets(plan: DeployPlan, services: readonly PlanService[]): string[] {
  const running = services.filter((s) => s.enabled);
  const copySecrets = appCopyServers(plan).flatMap((server) => {
    const names = copyServerEnvSecrets(server);
    return [
      names.appEnv,
      ...(running.some(postgresPooler) &&
      hasWorkerDbEnv(plan) &&
      processServices(plan, server).length > 0
        ? [names.workerDbEnv]
        : []),
    ];
  });
  return [
    DEPLOY_SECRETS.appEnv,
    // A PostgreSQL's own logins change the release's env file too (047), and its runtime login
    // the workers' beside its pooler (050).
    ...(running.some(postgresLogins) ? [RELEASE_DB_ENV.secret] : []),
    ...(running.some(postgresPooler) ? [WORKER_DB_ENV.secret] : []),
    ...copySecrets,
    ...createdSetEnvFiles(plan)
      .filter(
        ({ file }) => !file.endsWith(`/${WORKER_DB_ENV.file}`) || running.some(postgresPooler),
      )
      .map(({ secret }) => secret),
    ...running.map((s) => serviceEnvSecret(s.name)),
  ];
}

/**
 * `secrets` as they are stored: without the values of the encrypted file, which the server's own
 * settings hold ({@link replaceSecrets}).
 */
async function storedSecrets(
  deps: PhaseDeps,
  plan: DeployPlan,
  secrets: Readonly<Record<string, string>>,
  serverNames?: ReadonlySet<string>,
): Promise<Record<string, string>> {
  const appEnvSecretNames = new Set<string>([
    DEPLOY_SECRETS.appEnv,
    ...appCopyServers(plan).map((server) => copyServerEnvSecrets(server).appEnv),
    ...createdSetEnvFiles(plan)
      .filter(({ file }) => file.endsWith("/app.env"))
      .map(({ secret }) => secret),
  ]);
  const sanitized: Record<string, string> = {};
  for (const [name, value] of Object.entries(secrets)) {
    sanitized[name] = appEnvSecretNames.has(name)
      ? await stripEncryptedEnvText(
          deps,
          plan,
          value,
          releasedByUser(plan)
            ? "OpsCrew stopped before updating the deploy secrets on the server, so decrypted values are not stored with them."
            : "OpsCrew stopped before updating the Git host's deploy secrets so decrypted values are not stored there.",
          serverNames,
        )
      : value;
  }
  return sanitized;
}

/**
 * Has the write of a rotation's `secrets` on the app's server approved, for a plan that keeps them
 * there (`environment.secrets: server`): before the rotation changes anything. None for another plan.
 * With `covered` it is only planned: the rotation's approval shows and covers it.
 */
async function approveStore(
  deps: PhaseDeps,
  plan: DeployPlan,
  secrets: Readonly<Record<string, string>>,
  serverNames: ReadonlySet<string>,
  input: {
    command: string;
    services: ServerSecretsServices | undefined;
    /** The rotation's own approval covers it. */
    covered?: true;
  },
): Promise<ApprovedStoreWrite | undefined> {
  if (!secretsOnServer(plan)) return undefined;
  const { first } = await approveServerSecrets(deps, plan, {
    values: await storedSecrets(deps, plan, secrets, serverNames),
    remove: [],
    command: input.command,
    phase: "provision",
    services: input.services,
    ...(input.covered === undefined ? {} : { covered: input.covered }),
  });
  return first;
}

/**
 * Sets each of `secrets` (unprefixed name → value) where the Git host holds it, audited by name, or on the
 * app's server with the write `store` approved for them. The
 * app's settings also go into OpsCrew's record of the app's values (048). When
 * `plan.environment.encryptedEnvFile` is set, strips every variable belonging to the encrypted
 * file from `OPSCREW_APP_ENV` and every copy server's `app.env` secret BEFORE storing anything so
 * decrypted values on the server never reach the Git host or local disk (feature 116, SC-11602).
 */
async function replaceSecrets(
  { deps, plan, host, store, approval, encryptedServerNames }: Rotation,
  secrets: Readonly<Record<string, string>>,
): Promise<void> {
  const sanitized = await storedSecrets(deps, plan, secrets, encryptedServerNames);
  await store?.write(approval);
  if (store === undefined) {
    await host.limit();
    for (const [name, value] of Object.entries(sanitized)) await host.store(name, value);
  }
  const appEnv = sanitized[DEPLOY_SECRETS.appEnv];
  if (appEnv !== undefined) await recordAppEnvText(deps, plan, appEnv);
}

/** One rotation's facts the runs on the servers need. */
interface ServersRotation {
  deps: PhaseDeps;
  plan: DeployPlan;
  hash: string;
  pending: PendingRotation;
  /** How far the rotation had got before this run (`planned` for a new one). */
  from: PendingRotation["step"];
  runs: readonly ServerRun[];
  hosts: ReadonlyMap<string, RotateHost>;
  /**
   * The new env files by file name: the app's settings, the database env files beside them, every
   * running service's, and the created copies' in their folder on the app's server.
   */
  envFiles: Readonly<Record<string, string>>;
  /** Per-copy-server env files (`app.env`, optional `worker.db.env`) with WireGuard addresses (033). */
  copyEnvFiles?: ReadonlyMap<string, Readonly<Record<string, string>>>;
  /** Deployed encrypted variable names read from app and copy servers before pausing deploys (116, M1). */
  encryptedServerNames?: ReadonlySet<string>;
  /** The approved write of the new (or, for an undo, the old) values on the app's server (122). */
  store?: ApprovedStoreWrite | undefined;
  /** The rotation's approval, which covers {@link store} where the user releases the app (123). */
  approval?: CoveringApproval;
  /** `opscrew rotate <names> [flags]`. */
  again: string;
}

/** A rotation the repository's Git host has a part in: every one but {@link rotateOnServer}'s. */
interface Rotation extends ServersRotation {
  host: ServicesHost;
  /** How the host keeps the deploys away from it. */
  held: HeldRun;
}

/**
 * `rotate.sh <action>` of `run`, after writing it with its one-time approval of exactly this run
 * and hash (the deploy user's, owner-only), with its env files and values on stdin; audited. The
 * approval is removed again when the run failed, should it not have been read.
 * @throws OpsCrewError when the approval can't be left, or the run fails, with what it said.
 */
async function runScript(
  rotation: ServersRotation,
  run: ServerRun,
  action: RotateAction,
): Promise<void> {
  const { deps, hash, pending } = rotation;
  const host = hostOf(rotation, run.server);
  const expiry = Math.floor(deps.clock.now().getTime() / 1000) + APPROVAL_SECONDS;
  const line = rotateApprovalLine(hash, action, expiry);
  const left = await host.run(
    `umask 077 && mkdir -p ${ROTATE_DIR} && cat > ${SCRIPT} && printf '%s\\n' ${shellQuote(line)} > ${ROTATE_APPROVAL_FILE}`,
    { input: run.script, timeoutMs: READ_TIMEOUT_MS },
  );
  if (left.exitCode !== 0) {
    throw hostFailure(deps, host, left, "leave the rotation's script and its one-time approval");
  }
  const steps = run.steps.map((step) => step.step);
  const isCopy = run.server !== APP_SERVER && appCopyServers(rotation.plan).includes(run.server);
  const envFiles = isCopy ? rotation.copyEnvFiles?.get(run.server) : rotation.envFiles;
  if (envFiles === undefined) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `OpsCrew did not prepare the copy server ${run.server}'s env files for this rotation, so nothing was written there.`,
    );
  }
  const input = rotateInput(
    rotation.plan,
    steps,
    { envFiles, values: run.steps.map((step) => stepValues(step, pending)) },
    run.server,
  );
  const args = action === "rotate" ? [hash] : [action === "undo" ? "--undo" : action, hash];
  const result = await host.run(`sh ${SCRIPT} ${args.join(" ")}`, {
    input,
    timeoutMs: RUN_TIMEOUT_MS,
  });
  if (result.exitCode !== 0) {
    await host
      .run(`rm -f ${ROTATE_APPROVAL_FILE}`, { timeoutMs: READ_TIMEOUT_MS })
      .catch(() => undefined);
  }
  const services = [...new Set(run.steps.map((step) => step.service.name))];
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: `rotate credentials (rotate.sh ${action})`,
    target: `${deps.paths.environment} server ${run.server}`,
    decision: "approved",
    detail: `rotation ${hash}${services.length === 0 ? "" : `: ${services.join(", ")}`}: ${result.exitCode === 0 ? "done" : `exit code ${result.exitCode}`}`,
  });
  if (result.exitCode === 0) return;
  if (result.exitCode === 255 || result.timedOut === true) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `${upperFirst(host.words)} did not answer over SSH during its rotate.sh ${action}, so OpsCrew does not know how far it got there.`,
      { hint: "Check that it is on and reachable (`opscrew status`)." },
    );
  }
  const said = scriptSaid(result, deps.redactor.redact);
  throw new OpsCrewError(
    "COMMAND_FAILED",
    `The rotation's rotate.sh ${action} stopped on ${host.words} (exit code ${result.exitCode})${said === "" ? "." : `: ${said}`}`,
  );
}

/**
 * `error` of the rotation's `stage` with what is true after it and how to go on: until the app's
 * server finished its run the rotation goes on or is undone; after it (`finish`, or a run that
 * found it `switched`) it only goes on. The Git host's failure is named before the error's words.
 */
function stopped(error: unknown, rotation: Rotation, stage: "secrets" | "servers" | "finish") {
  const { again, from } = rotation;
  const forward = stage === "finish" || from === "switched";
  const until = forward ? `\`${again}\`` : `\`${again}\` or \`${again} --undo\``;
  const said = `The old and the new values stay on this computer until the rotation is done or undone, and ${rotation.host.stays} until ${until} finishes.`;
  const fallback = "Fix what it names. ";
  const next = forward
    ? `${linuxGsmOf(rotation.plan) === undefined ? "The app runs on the new values" : "app.env on the game's server has the new values"}, so the rotation only goes forward: run \`${again}\` again to finish it.`
    : `Then run \`${again}\` again to go on from where it stopped, or \`${again} --undo\` to put the old values back.`;
  if (stage !== "secrets") return continued(error, { said, fallback, next });
  if (!isUserFacingError(error)) return error;
  return new OpsCrewError(
    codeOf(error),
    `OpsCrew could not replace the deploy secrets ${placeOf(rotation)}: ${error.message.replace(/\s+$/, "")}${from === "planned" ? " No server was changed yet." : ""} ${said}`,
    { hint: `${hintOf(error) || fallback}${next}`, cause: error },
  );
}

/** Where the deploy secrets are: at the Git host, or on the app's own server (122). */
function placeOf({ host, store }: Pick<Rotation, "host" | "store">): string {
  return store === undefined ? `in ${host.name}` : "on the app's server";
}

/** The rotation's server `server`. */
function hostOf(rotation: ServersRotation, server: string): RotateHost {
  return rotation.hosts.get(server) as RotateHost;
}

/**
 * The rotation's changes, with the app's deploys kept away: the deploy secrets, each extra server's
 * `begin`, the app's server's whole run (then the rotation is kept as `switched`: it only goes
 * forward), each extra server's `finish`. With copies on other servers the app's server's run has
 * two halves, and the copies switch in between: the kept ones each by its own run, the created ones
 * by the app's server.
 */
async function rotateOnServers(
  rotation: Rotation,
  secrets: Readonly<Record<string, string>>,
): Promise<void> {
  const { deps, plan, runs } = rotation;
  const app = runs.find((run) => run.server === APP_SERVER) as ServerRun;
  const extras = runs.filter((run) => run.server !== APP_SERVER);
  const copies = appCopyServers(plan);
  const multiCopy = hasRemoteAppCopies(plan);
  let stage: "secrets" | "servers" | "finish" = "secrets";
  try {
    deps.reporter.step(`Replacing the deploy secrets ${placeOf(rotation)} with the new values`);
    await replaceSecrets(rotation, secrets);
    await rotation.host.settled(rotation.held);
    stage = "servers";
    if (!multiCopy) {
      for (const run of extras) {
        deps.reporter.step(`Giving the services on ${serverWords(run.server)} their new values`);
        await runScript(rotation, run, "begin");
      }
      deps.reporter.step(
        linuxGsmOf(plan) === undefined
          ? "Rotating on the app's server: the services, the env files, the app's switch"
          : "Rotating on the app's server: the services and the env files",
      );
      await runScript(rotation, app, "rotate");
      await keepPendingRotation(deps, { ...rotation.pending, step: "switched" });
      stage = "finish";
      for (const run of extras) {
        deps.reporter.step(`Dropping the old values on ${serverWords(run.server)}`);
        await runScript(rotation, run, "finish");
      }
      return;
    }
    const serviceExtras = extras.filter((run) => run.steps.length > 0);
    for (const run of serviceExtras) {
      deps.reporter.step(`Giving the services on ${serverWords(run.server)} their new values`);
      await runScript(rotation, run, "begin");
    }
    deps.reporter.step("Switching the app's server: the services, the env files, the app's switch");
    await runScript(rotation, app, "begin");
    for (const name of copies) {
      const run = extras.find((each) => each.server === name);
      if (run === undefined) continue;
      deps.reporter.step(`Switching copy server ${name} to the new values`);
      await runScript(rotation, run, run.steps.length > 0 ? "switch" : "begin");
    }
    const all = await bringCreatedCopies(deps, plan, hostOf(rotation, APP_SERVER).run);
    await keepPendingRotation(deps, { ...rotation.pending, step: "switched" });
    stage = "finish";
    deps.reporter.step("Dropping the old values on the app's server");
    await runScript(rotation, app, "finish");
    for (const run of extras) {
      deps.reporter.step(`Dropping the old values on ${serverWords(run.server)}`);
      await runScript(rotation, run, "finish");
    }
    if (!all) {
      deps.reporter.warn(
        "Until the app's server updates or deletes it, such a server may hold the old values, which no longer work.",
      );
    }
  } catch (error) {
    throw stopped(error, rotation, stage);
  }
}

/**
 * The undo of the unfinished rotation, with the app's deploys kept away: the deploy secrets with the
 * old values first, as each server's undo ends its hold and a deploy may run there again. Then on
 * multi-copy plans the copy servers in reverse order, the app's server and the backing extra
 * servers; otherwise the app's server and each extra server.
 */
async function undoOnServers(
  rotation: Rotation,
  secrets: Readonly<Record<string, string>>,
): Promise<void> {
  const { deps, plan, runs, again } = rotation;
  const copies = appCopyServers(plan);
  const ordered = hasRemoteAppCopies(plan)
    ? [
        ...[...copies]
          .reverse()
          .map((name) => runs.find((run) => run.server === name))
          .filter((run): run is ServerRun => run !== undefined),
        ...runs.filter((run) => !copies.includes(run.server)),
      ]
    : runs;
  try {
    deps.reporter.step(`Putting the old values back in the deploy secrets ${placeOf(rotation)}`);
    await replaceSecrets(rotation, secrets);
    await rotation.host.settled(rotation.held);
    for (const run of ordered) {
      deps.reporter.step(`Putting the old values back on ${serverWords(run.server)}`);
      await runScript(rotation, run, "undo");
    }
    await bringCreatedCopies(deps, plan, hostOf(rotation, APP_SERVER).run);
  } catch (error) {
    throw continued(error, {
      said: `The old and the new values stay on this computer until the rotation is done or undone, and ${rotation.host.stays} until \`${again} --undo\` or \`${again}\` finishes.`,
      fallback: "Fix what it names. ",
      next: `Then run \`${again} --undo\` again to finish the undo. If it says the rotation finished on the app's server, it can only go forward: run \`${again}\` to finish it.`,
    });
  }
}

/** The env files on the servers and in the deploy secrets with `side`'s values, by file name. */
async function envFilesWith(
  deps: PhaseDeps,
  plan: DeployPlan,
  values: RotationValues,
  appEnv: string | undefined,
  side: "old" | "new",
  consumerServer?: string,
): Promise<Record<string, string>> {
  const { from, to } = await serviceSides(deps, plan, values, side);
  return {
    ...serviceEnvTexts(plan, to),
    ...dbEnvFiles(plan, to, consumerServer),
    ...(appEnv === undefined
      ? {}
      : {
          "app.env": withAppEnv(
            swapAppEnv(plan, appEnv, values, from, to, consumerServer),
            values.app,
            side,
          ),
        }),
  };
}

/** The created copies' settings on the app's server. */
const CREATED_APP_ENV = `${CREATED_SET}/app.env`;
/**
 * Where else they are once a rotation has begun: as `rotate.sh` kept them, when it was cut off while it
 * moved the new ones in; then as the last deploy uploaded them, when they went before it kept any. Each
 * has the old or the new values, which is all that a rotation that goes on, or its undo, changes.
 */
const CREATED_APP_ENV_BEGUN = [`${CREATED_SET_KEPT}/app.env`, `${CREATED_DIR}/app.env`];

/**
 * The same for the created copies, by their names in the app's folder on the app's server: one set
 * for all of them, since they reach the services at the same addresses.
 */
async function createdFilesWith(
  deps: PhaseDeps,
  plan: DeployPlan,
  values: RotationValues,
  appEnv: string,
  side: "old" | "new",
): Promise<Record<string, string>> {
  const files = await envFilesWith(deps, plan, values, appEnv, side, poolServers(plan)[0]?.name);
  return Object.fromEntries(
    createdSetEnvFiles(plan).map(({ file }) => [
      file,
      files[file.slice(CREATED_SET.length + 1)] as string,
    ]),
  );
}

/** The deploy secrets of {@link rotatedSecrets} with the env files `files` (and per-copy files). */
function secretValues(
  plan: DeployPlan,
  services: readonly PlanService[],
  files: Readonly<Record<string, string>>,
  copyFiles?: ReadonlyMap<string, Readonly<Record<string, string>>>,
): Record<string, string> {
  const copyMap = new Map<string, string>();
  for (const server of appCopyServers(plan)) {
    const names = copyServerEnvSecrets(server);
    const serverFiles = copyFiles?.get(server);
    if (serverFiles?.["app.env"] !== undefined) copyMap.set(names.appEnv, serverFiles["app.env"]);
    if (serverFiles?.[WORKER_DB_ENV.file] !== undefined) {
      copyMap.set(names.workerDbEnv, serverFiles[WORKER_DB_ENV.file] as string);
    }
  }
  return Object.fromEntries(
    rotatedSecrets(plan, services).map((name) => {
      const copyVal = copyMap.get(name);
      if (copyVal !== undefined) return [name, copyVal];
      const file =
        name === DEPLOY_SECRETS.appEnv
          ? "app.env"
          : ([...DB_ENV_FILES, ...createdSetEnvFiles(plan)].find((env) => env.secret === name)
              ?.file ?? `${services.find((s) => serviceEnvSecret(s.name) === name)?.name}.env`);
      return [name, files[file] as string];
    }),
  );
}

/**
 * `rotate.sh` on `server` alone, for `steps` (each on it) from the old to the new values of
 * `values`, under the one-time approval of `hash`: on the app's server its whole run (the services,
 * the env files, the app's switch, then the old values dropped), on an extra server `begin` then
 * `finish`, as the app runs on the new values already. On the app's server it runs with no step
 * too: the app's settings then get the new values of `values` (services elsewhere) and the app's
 * switch. The env files (the app's settings `appEnv` the caller read there, `values`' old ones
 * swapped for the new) and the values go on stdin. Nothing at the Git host, on this computer or in the record
 * changes, and the caller keeps the deploys away (T2520: a whole-server restore's services rotated
 * since its snapshot). `again` is the command the messages name.
 * @throws OpsCrewError when a run fails, with what it said.
 */
export async function rotateOnServer(
  deps: PhaseDeps,
  plan: DeployPlan,
  input: {
    server: string;
    steps: readonly ServiceStep[];
    values: RotationValues;
    hash: string;
    again: string;
    /** The app's settings on the app's server, as the caller read them there; never shown. */
    appEnv: string | undefined;
    /** The app's own secrets change too, so a copy server without a step also gets them. */
    app?: boolean;
  },
  options: Pick<RotateServicesOptions, "remote">,
): Promise<void> {
  const { server, values, hash, again, appEnv } = input;
  const app = server === APP_SERVER;
  const host = await rotateHost(deps, plan, server, options);
  let createdAppEnv: string | undefined;
  if (app && poolServers(plan).length > 0) {
    // The one `rotate.sh` kept: an earlier run of this was cut off while it moved the new one in.
    const read = await host.run(
      `for d in ${CREATED_SET} ${CREATED_SET_KEPT}; do if [ -f "$d/image" ]; then cat "$d/app.env"; exit; fi; done`,
      { timeoutMs: READ_TIMEOUT_MS },
    );
    if (read.exitCode !== 0) {
      throw hostFailure(deps, host, read, `read the created copies' settings (${CREATED_APP_ENV})`);
    }
    if (read.stdout !== "") createdAppEnv = read.stdout;
  }
  // A server from before the app had created copies has no settings of theirs to change.
  const known =
    createdAppEnv === undefined && plan.scaling?.pool !== undefined
      ? { ...plan, scaling: { ...plan.scaling, pool: undefined } }
      : plan;
  const run = serverRuns(known, input.steps, app || input.app === true).find(
    (each) => each.server === server,
  );
  if (run === undefined) return;
  const isCopy = !app && appCopyServers(plan).includes(server);
  const envFiles = {
    ...(await envFilesWith(deps, plan, values, appEnv, "new", app ? undefined : server)),
    ...(createdAppEnv === undefined
      ? {}
      : await createdFilesWith(deps, plan, values, createdAppEnv, "new")),
  };
  const rotation: ServersRotation = {
    deps,
    plan: known,
    hash,
    pending: { ...values, hash, step: "started" },
    from: "started",
    runs: [run],
    hosts: new Map([[server, host]]),
    envFiles,
    ...(isCopy ? { copyEnvFiles: new Map([[server, envFiles]]) } : {}),
    again,
  };
  if (app && !hasRemoteAppCopies(plan)) return runScript(rotation, run, "rotate");
  await runScript(rotation, run, "begin");
  if (isCopy && run.steps.length > 0) await runScript(rotation, run, "switch");
  if (createdAppEnv !== undefined) await bringCreatedCopies(deps, plan, host.run);
  await runScript(rotation, run, "finish");
}

/** The steps of the unfinished rotation `pending`, by the services of `plan` it names. */
function pendingSteps(plan: DeployPlan, pending: PendingRotation): ServiceStep[] {
  const grants = Object.keys(pending.grants ?? {}).flatMap((key) =>
    plan.services.flatMap((service) =>
      key.endsWith(`/${service.name}`)
        ? [{ device: key.slice(0, -service.name.length - 1), service }]
        : [],
    ),
  );
  return [
    ...serviceSteps(
      plan,
      plan.services.filter((service) => pending.services[service.name] !== undefined),
    ),
    ...grantSteps(grants),
  ];
}

/** The servers beside the app's own that the unfinished rotation `pending` changes. */
export function serversBesidesApp(plan: DeployPlan, pending: PendingRotation): string[] {
  return serverRuns(plan, pendingSteps(plan, pending), pending.app !== undefined)
    .map((run) => run.server)
    .filter((server) => server !== APP_SERVER);
}

/**
 * Finishes the approved, unfinished rotation `pending` on the app's servers beside its own, which
 * is lost for good (105): each goes on from where it stopped, to the new values
 * ({@link rotateOnServer}). Nothing at the Git host or on this computer changes here.
 * @throws OpsCrewError when a server doesn't answer or its script stops.
 */
export async function rotateBesidesApp(
  deps: PhaseDeps,
  plan: DeployPlan,
  pending: PendingRotation,
  words: { again: string; flags: string },
  options: Pick<RotateServicesOptions, "remote">,
): Promise<void> {
  const generation = await recordedGeneration(deps);
  const steps = pendingSteps(plan, pending).map((each) =>
    each.device === undefined
      ? { ...each, step: { ...each.step, generation: generation(each.service.name) + 1 } }
      : each,
  );
  const { hash, step: _step, ...values } = pending;
  for (const server of serversBesidesApp(plan, pending)) {
    deps.reporter.step(
      `Finishing the rotation of ${listText(pending.names)} on ${serverWords(server)}`,
    );
    const appEnv = appCopyServers(plan).includes(server)
      ? await readAppEnv(
          deps,
          await rotateHost(deps, plan, server, options),
          plan,
          words.again,
          words.flags,
        )
      : undefined;
    await rotateOnServer(
      deps,
      plan,
      { server, steps, values, hash, again: words.again, appEnv, app: pending.app !== undefined },
      options,
    );
  }
}

/**
 * Rotates the generated secrets of the services `names` of `plan`'s environment (`deps.paths`;
 * on its servers, cloud or the user's own), and the app's own secrets they name (`app`,
 * `app:<NAME>`, `./app-values`: the app's settings and its switch only), or with `options.undo`
 * puts the old values of the unfinished rotation of them back. Refused before any change, with the
 * next step: for a name of no rotatable service or app secret, a preview environment, by the two-computer guard, while another rotation
 * is unfinished, while a deploy runs or a move is in progress or pauses the deploys, while a
 * rollback pins them, and when a service does not run or runs on a start command from before 025.
 * New values (the catalog's formats) are registered with the redactor and kept beside the old in
 * the environment's unfinished rotation (`pending_rotation.json`, with the plan's hash and how far
 * it got) until done; an unfinished rotation's are reused, so its plan has the same hash (one only
 * planned, of other services, is replaced and its undo only forgets it; one that began under another
 * plan is refused, and so is the undo of one the app's server finished). After the approval, with
 * the deploys paused until the rotation or its undo is run to its end: GitHub's secrets (the app's
 * settings and the services' env files, as provision renders them), each extra server's
 * `rotate.sh begin`, the app's server's `rotate.sh`, each extra server's `rotate.sh finish`, each
 * after its one-time approval, all with the env files and values on stdin. Then the new values
 * become the services' own (the old kept by generation), the rotation is recorded and the recovery
 * copy refreshed. An off service changes on this computer only. On the user's own Docker Swarm it
 * is `rotateOwnSwarmServices`, which GitHub has no part in.
 * @throws OpsCrewError `INVALID_INPUT`, `PHASE_PRECONDITION` for the refusals, `APPROVAL_REFUSED`,
 * and the failed step's error, saying how to go on or undo.
 */
export async function rotateServices(
  deps: PhaseDeps,
  plan: DeployPlan,
  names: readonly string[],
  options: RotateServicesOptions,
): Promise<ServicesRotation> {
  requireNoCloudflareMove(plan);
  if (isOwnSwarmPlan(plan)) {
    const { undo = false, own, sleep } = options;
    const services = { ...(own && { own }), ...(sleep && { sleep }) };
    const done = await rotateOwnSwarmServices(deps, plan, names, { undo, services });
    return { hash: done.hash, copy: "copy" in done ? done.copy : { changed: false } };
  }
  const { root, environment, app: key } = deps.paths;
  const flags = await commandFlags(root, environment, key);
  await requireNoUnmigratedRuntimeSwitch(deps, plan, `opscrew rotate${flags}`, { flags });
  const serviceNames = names.filter((name) => !isAppName(name));
  const appNames = names.filter(isAppName);
  const services = serviceNames.length === 0 ? [] : namedServices(plan, serviceNames, flags);
  const rcon = nativeRconVariable(plan);
  if (rcon !== undefined && linuxGsmRconToken(plan) && appNames.includes(`app:${rcon}`)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${rcon} is a token the game makes for its own console, so OpsCrew can't make a new one. Nothing was changed.`,
      {
        hint: `In the game's own console, run server.InvalidateAPITokens, which ends every token, then server.GenerateAPIToken. Store the new token with \`opscrew values set ${rcon}${flags} --redeploy\`.`,
      },
    );
  }
  const app = appNames.length === 0 ? [] : await appSecretNames(deps, plan, appNames);
  // Its agent's deploy step reads it from a secret of its own, which this rotation doesn't set.
  if (rcon !== undefined && app.includes(`app:${rcon}`)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${rcon}, RCON's password of a LinuxGSM game on the server, rotates on its own. Nothing was changed.`,
      { hint: `Run \`opscrew rotate app:${rcon}${flags}\`, then the others by their names.` },
    );
  }
  const { values: _values, ...rotation } = await runRotation(
    deps,
    plan,
    {
      services,
      grants: [],
      ...(app.length === 0 ? {} : { app }),
    },
    flags,
    options,
  );
  return rotation;
}

/**
 * Rotates the password of `grant`, a device's own login to a Valkey, Redis or Dragonfly service of
 * `plan` (018's grants), or with `options.undo` puts the old one back: {@link rotateServices}'s
 * flow, refusals, approval, pause, resume and undo, with the catalog's `rotation.grant` as the
 * only step (the new password added beside the old, the service's env file with the new one's
 * SHA-256, the app's switch, then the old one dropped). Returns the new password, to show once.
 * @throws OpsCrewError as {@link rotateServices}, and `PHASE_PRECONDITION` when this computer keeps
 * no password of the login.
 */
export async function rotateDeviceLogin(
  deps: PhaseDeps,
  plan: DeployPlan,
  grant: GrantLogin,
  options: RotateServicesOptions,
): Promise<DeviceLoginRotation> {
  requireNoCloudflareMove(plan);
  refuseOnOwnSwarm(plan, "give a device its own login to a service", SWARM_SHOWS);
  const { root, environment, app } = deps.paths;
  const flags = await commandFlags(root, environment, app);
  await requireNoUnmigratedRuntimeSwitch(deps, plan, `opscrew rotate${flags}`, { flags });
  const { values, ...rotation } = await runRotation(
    deps,
    plan,
    { services: [], grants: [grant] },
    flags,
    options,
  );
  const password =
    options.undo === true
      ? undefined
      : values.grants?.[passwordKey(grant.device, grant.service.name)]?.new;
  return { ...rotation, ...(password === undefined ? {} : { password }) };
}

/**
 * The rotation of `request` ({@link rotateServices}, {@link rotateDeviceLogin}), with its values.
 */
async function runRotation(
  deps: PhaseDeps,
  plan: DeployPlan,
  request: RotationRequest,
  flags: string,
  options: RotateServicesOptions,
): Promise<ServicesRotation & { values: RotationValues }> {
  const { environment } = deps.paths;
  const { services, grants, app = [] } = request;
  const named = [...services.map((service) => service.name), ...grants.map(grantName), ...app];
  // The services whose env files change: those rotated, and those of the device logins.
  const changed = plan.services.filter(
    (s) => services.includes(s) || grants.some((grant) => grant.service.name === s.name),
  );
  const again = rotateCommand(named, flags);
  const native = linuxGsmOf(plan) !== undefined;
  if (!onOneServer(plan.target.provider)) {
    throw new Error(`rotateServices rotates on servers, not on ${plan.target.provider}.`);
  }
  refusePreviewServices(plan, environment, flags);
  await assertValuesCurrent(deps);
  await registerAppSecrets(deps, plan);
  const existing = await readPendingRotation(deps);
  const same = existing !== undefined && sameNames(existing.names, named);
  // An add-on's rotation (`monitoring`, `beszel`) is another rotation, whatever its name.
  const addon = existing?.hash === ADDON_ROTATION_HASH;
  const reused = same && !addon ? existing : undefined;
  // One that began in the user's Portainer or on this computer keeps its state there (T2507).
  if (reused !== undefined && reused.step !== "planned" && reused.target !== undefined) {
    throw beganElsewhere(reused, "server", again);
  }
  // A rotation only planned changed nothing yet: one of other services replaces it, but never an
  // add-on's of the same name, which this command could not finish.
  if (
    existing !== undefined &&
    reused === undefined &&
    (existing.step !== "planned" || (addon && same))
  ) {
    throw unfinishedRotation(existing, environment, flags);
  }
  if (options.undo === true && reused === undefined) throw nothingToUndo(named, environment);
  if (options.undo === true && reused?.step === "planned") {
    await forgetPlannedRotation(deps, named);
    return { hash: reused.hash, copy: { changed: false }, values: reused };
  }
  if (options.undo === true && reused?.step === "switched") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The app's server finished the rotation of ${listText(named)}: ${native ? "app.env there has" : "the app runs on"} the new values and the old ones may be gone, so it can't be undone. Nothing was changed.`,
      { hint: `It only goes forward: run \`${again}\` to finish it.` },
    );
  }
  const look: SnapshotRun = {
    deps,
    plan,
    environment,
    flags,
    services: {
      ...(options.github === undefined ? {} : { github: options.github.api }),
      // The look at the server's own lock, in the same shell as the rotation's.
      ...(releasedByUser(plan) && options.remote !== undefined ? { remote: options.remote } : {}),
    },
    ...(options.platform === undefined ? {} : { gitPlatform: options.platform }),
  };
  await requireNoDeployOrMove(look, "rotate credentials");
  const host = await servicesHost(deps, plan, options, options);
  const begun = reused !== undefined && reused.step !== "planned";
  // No created copy has a device's own login.
  if (!begun && (services.length > 0 || app.length > 0)) {
    await requireNoLeftPool(deps, plan, {
      why: `it does not rotate ${listText(named)}: copies there would keep the old values`,
      again,
    });
  }
  await host.requireFree(begun ? reused.hash : undefined, again, flags);
  await requireMovedBack(deps, plan);
  // One that began wrote some of them itself, and goes on with the values it kept.
  if (!begun) {
    await host.requireNewest(again, rotatedSecrets(plan, changed));
    if (secretsOnServer(plan)) {
      await requireNewestStore(deps, plan, { again, services: options });
    }
  }
  // Each service's generation once rotated, which `rotate.sh` records for the snapshots (T2514);
  // a device login touches no snapshot's data.
  const generation = await recordedGeneration(deps);
  const runs = serverRuns(
    plan,
    [
      ...serviceSteps(plan, services).map((s) => ({
        ...s,
        step: { ...s.step, generation: generation(s.service.name) + 1 },
      })),
      ...grantSteps(grants),
    ],
    app.length > 0,
  );
  const hosts = new Map<string, RotateHost>();
  for (const run of runs) hosts.set(run.server, await rotateHost(deps, plan, run.server, options));
  if (options.undo !== true) {
    await requireCurrentStarts(deps, plan, runs, hosts, {
      again,
      flags,
      step: begun ? reused?.step : undefined,
    });
  }
  // One that began finds its own state and hold there, which its rotate.sh goes on from.
  if (options.undo !== true && !begun && readsAppEnv(plan)) {
    await requireReadyServers(deps, plan, runs, hosts, { again, flags });
  }
  // What each read gave: a deploy may change it until the deploys are kept away.
  const settings: { server: string; read: () => Promise<string>; text: string }[] = [];
  const readSettings = async (server: string, ...files: [string?, (readonly string[])?]) => {
    const read = () =>
      readAppEnv(deps, hosts.get(server) as RotateHost, plan, again, flags, ...files);
    const text = await read();
    settings.push({ server, read, text });
    return text;
  };
  const appEnv = runs.length === 0 ? undefined : await readSettings(APP_SERVER);
  const copyAppEnvs = new Map<string, string>();
  const encryptedServerNames = new Set<string>();
  if (runs.length > 0) {
    const encStopped = releasedByUser(plan)
      ? "OpsCrew stopped before updating the deploy secrets on the server, so decrypted values are not stored with them."
      : "OpsCrew stopped before pausing deploys or updating the Git host's deploy secrets so decrypted values are not stored there.";
    const local = await readEncryptedEnvNames(deps, plan, encStopped);
    const held = begun ? "the rotation is done" : undefined;
    /** The names one server decrypted. A rotation that began holds the deploys, so it goes on. */
    const addNames = async (host: RotateHost, appEnv: string) => {
      const names = await readServerEncryptedEnvNames(host, plan, encStopped, held);
      if (!begun) requireDeployedEncryptedNames(plan, local, { names, appEnv }, encStopped);
      for (const name of names ?? []) encryptedServerNames.add(name);
    };
    await addNames(hosts.get(APP_SERVER) as RotateHost, appEnv ?? "");
    for (const server of appCopyServers(plan)) {
      const host = hosts.get(server);
      if (host !== undefined) {
        const copyAppEnv = await readSettings(server);
        copyAppEnvs.set(server, copyAppEnv);
        await addNames(host, copyAppEnv);
      }
    }
  }
  // Only the values of a reused file: a planned one of Portainer or this computer (T2507) also
  // holds that path's progress, which the servers' rotation must not carry.
  const values: RotationValues =
    reused === undefined
      ? {
          ...(await newRotationValues(deps, services, grants)),
          names: named,
          ...(app.length === 0 ? {} : { app: await newAppValues(deps, plan, app) }),
        }
      : {
          names: reused.names,
          services: reused.services,
          ...(reused.grants ? { grants: reused.grants } : {}),
          ...(reused.app ? { app: reused.app } : {}),
        };
  const createdAppEnv =
    runs.length === 0 || poolServers(plan).length === 0
      ? undefined
      : await readSettings(APP_SERVER, CREATED_APP_ENV, begun ? CREATED_APP_ENV_BEGUN : []);
  const appFilesWith = async (side: "old" | "new") => ({
    ...(await envFilesWith(deps, plan, values, appEnv, side)),
    ...(createdAppEnv === undefined
      ? {}
      : await createdFilesWith(deps, plan, values, createdAppEnv, side)),
  });
  const envFiles = await appFilesWith("new");
  const copyEnvFilesWith = async (side: "old" | "new") => {
    const map = new Map<string, Readonly<Record<string, string>>>();
    for (const [server, text] of copyAppEnvs) {
      map.set(server, await envFilesWith(deps, plan, values, text, side, server));
    }
    return map;
  };
  const copyEnvFiles = await copyEnvFilesWith("new");
  const input: RotationPlan = {
    services,
    values,
    runs,
    secrets:
      runs.length === 0 ? [] : rotatedSecrets(plan, changed).map((n) => deploySecretPlace(plan, n)),
    host,
    unseen: unseenDeployLines(look),
  };
  const hash = rotationHash(deps, plan, input);
  // The servers' state of a rotation that began is bound to its hash.
  if (reused !== undefined && reused.step !== "planned" && reused.hash !== hash) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The rotation of ${listText(named)} began under another plan (the plan, its servers or the version of OpsCrew changed since), and its servers hold that rotation's state. Nothing was changed.`,
      { hint: await asItBegan(deps, again, reused.step, "opscrew/") },
    );
  }
  const from = reused?.step ?? "planned";
  // Kept before the approval, so a run approved by the hash shown reuses the same values.
  const pending: PendingRotation = {
    ...values,
    hash,
    step: from,
    version: from === "planned" ? deps.version : reused?.version,
  };
  await keepPendingRotation(deps, pending);
  const rotation: Rotation = {
    deps,
    plan,
    hash,
    pending,
    from,
    runs,
    hosts,
    envFiles,
    ...(copyEnvFiles.size > 0 ? { copyEnvFiles } : {}),
    encryptedServerNames,
    again,
    host,
    held: {
      hash,
      again,
      flags,
      undo: options.undo === true,
      began: from !== "planned",
      switched: from === "switched",
      servers: [...hosts.values()].map(({ shell }) => shell),
      unseen: look.unseenDeploy !== undefined,
      requireCurrent: async () => {
        for (const { server, read, text } of settings) {
          if ((await read()) === text) continue;
          throw new OpsCrewError(
            "PHASE_PRECONDITION",
            `A deploy changed the app's settings on ${serverWords(server)} after OpsCrew read them for this plan, so going on would put the older ones back. This run changed nothing.`,
            {
              hint: `Run \`${again}${options.undo === true ? " --undo" : ""}\` again: it makes its plan from the new settings.`,
            },
          );
        }
      },
      // Nothing changed, so this rotation is again one that was only planned.
      onUnchanged: async () => {
        if (from === "planned") await keepPendingRotation(deps, pending);
      },
    },
  };

  /**
   * Has the rotation, or its undo, and the write of `secrets` on the app's server approved by
   * `approve`, in one approval where the user releases the app; answers the hash of it.
   */
  const approved = async (
    secrets: Readonly<Record<string, string>>,
    command: string,
    approve: typeof approveRotation,
  ): Promise<string> => {
    const to = { command, services: options };
    const storeOf = (covered?: true) =>
      approveStore(deps, plan, secrets, encryptedServerNames, {
        ...to,
        ...(covered === undefined ? {} : { covered }),
      });
    if (!releasedByUser(plan)) {
      const { approvedAs } = await approve(deps, plan, input, hash, again);
      rotation.store = await storeOf();
      return approvedAs;
    }
    rotation.store = await storeOf(true);
    rotation.approval = await approve(
      deps,
      plan,
      { ...input, ...(rotation.store === undefined ? {} : { store: rotation.store }) },
      hash,
      again,
    );
    return rotation.approval.approvedAs;
  };

  if (options.undo === true) {
    let undo: string;
    if (runs.length === 0) {
      undo = (await approveUndo(deps, plan, input, hash, again)).approvedAs;
    } else {
      const old = await appFilesWith("old");
      const oldCopies = await copyEnvFilesWith("old");
      const oldSecrets = secretValues(plan, changed, old, oldCopies);
      undo = await approved(oldSecrets, `${again} --undo`, approveUndo);
      await host.whileHeld(rotation.held, () => undoOnServers(rotation, oldSecrets));
    }
    await dropPendingRotation(deps);
    deps.reporter.success(
      `Put the old values of ${listText(named)} back in ${environment}: ${native ? "app.env on the game's server has them again" : "the app runs on them again"}, and the new ones are forgotten.`,
    );
    return { hash: undo, copy: await refreshRecoveryCopy(deps, plan), values };
  }

  if (runs.length === 0) await approveRotation(deps, plan, input, hash, again);
  else {
    const newSecrets = secretValues(plan, changed, envFiles, copyEnvFiles);
    await approved(newSecrets, again, approveRotation);
    rotation.pending = { ...pending, step: from === "planned" ? "started" : from };
    await keepPendingRotation(deps, rotation.pending);
    await host.whileHeld(rotation.held, () => rotateOnServers(rotation, newSecrets));
  }
  await completePendingRotation(deps, plan, values);
  deps.reporter.success(
    runs.length === 0
      ? `Made new values for ${listText(named)} in ${environment} on this computer: ${named.length === 1 ? "it is" : "they are"} off and start with them.`
      : native
        ? `Rotated the credentials of ${listText(named)} in ${environment}: app.env on the game's server has the new values, and the old ones no longer work.${appSuccessNote(values.app)} Copy the new values into the game's or the plugin's config, then restart the game: it can't log in with the old ones.`
        : `Rotated the credentials of ${listText(named)} in ${environment}: the app runs on the new values, and the old ones no longer work.${appSuccessNote(values.app)}`,
  );
  return { hash, copy: await refreshRecoveryCopy(deps, plan), values };
}
