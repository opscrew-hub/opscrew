/**
 * What the copies on created servers run, and how they follow a release (feature 100, T10020;
 * ADR 0042, amendment of 2026-12-23, points 10 and 11). The deploy reaches only `app`: it uploads
 * the created servers' Compose files, start scripts and settings there ({@link createdFiles},
 * {@link createdEnvFiles}), the start script makes them current once `app` itself runs the release
 * ({@link activateCreatedSet}), and `app` brings each created server to them. An app without a pool
 * renders none of it.
 */
import { APP_SERVER, type DeployPlan, type PoolServer, poolServers } from "@opscrew/plan-schema";
import { parse, stringify } from "yaml";
import { APP_COPY_PROXY_PORT } from "../edge";
import { renderServerCompose, siteHosts } from "../runtime";
import { shellQuote } from "../runtime/services";
import { runtimeDir } from "../runtime-dir";
import type { RenderedFile } from "../types";
import { createdFilesPlace, fillCreatedFiles, forgetFilesCommands } from "./encrypted-files";
import { CONTROLLERS_DIR, hasWorkerDbEnv, healthPath, planFilePath, WORKER_DB_ENV } from "./shared";
import { startProcesses, switchCopyApp, WRITE_ENV } from "./switch";

/** The folder beside `compose.yaml` that the upload puts the created servers' files in. */
export const CREATED_DIR = "created";

/**
 * On `app`, the files the created servers follow now, each `<service>.compose.yaml`,
 * `<service>.start.sh`, the env files, and `image` with the release's image reference. A folder
 * without `image` is no release to follow.
 */
export const CREATED_SET = `${CONTROLLERS_DIR}/created`;

/** The set before this run's, until the next deploy: what the rollback puts back. */
export const CREATED_SET_PREVIOUS = `${CREATED_SET}.previous`;

/** What stands in the files for the created server's name and private address; `app` fills both in. */
export const CREATED_SERVER_NAME = "@@OPSCREW_SERVER@@";
export const CREATED_SERVER_ADDRESS = "@@OPSCREW_ADDRESS@@";

/**
 * An empty folder on a created server that lasts until it restarts, and which its copy's container
 * needs to start ({@link createdCompose}).
 */
export const CREATED_GATE = "/run/opscrew-created/on";

/**
 * What the start scripts put before a reason of their own. The created server's command passes on
 * nothing else of what they print: an error of Docker's can quote a line of an env file.
 */
export const CREATED_WHY = "why: ";

/** The program on `app` that brings the created servers to the current set, installed with the pool. */
export const CREATED_COPIES_PROGRAM = "/usr/local/lib/opscrew/created-copies.sh";

/** How long the deploy's last step may take for all created servers together. */
export const CREATED_STEP_SECONDS = 900;

/**
 * The deploy secrets with the created copies' env files, before `deploySecretName`'s prefix: one of
 * each for all of them, since they all reach the app's services at the same private addresses.
 */
export const CREATED_ENV_SECRETS = {
  appEnv: "OPSCREW_POOL_APP_ENV",
  workerDbEnv: "OPSCREW_POOL_WORKER_DB_ENV",
} as const;

/** The services that run on created servers, each on servers of its own: `app`, or a worker. */
export function createdServices(plan: DeployPlan): string[] {
  return [...new Set(poolServers(plan).map((server) => server.runs))];
}

/** The servers the pool may create for the web copies. */
export function createdWebServers(plan: DeployPlan): PoolServer[] {
  return poolServers(plan).filter((server) => server.runs === APP_SERVER);
}

/** True when a worker on a created server reads the workers' own database settings (050). */
function createdWorkerDbEnv(plan: DeployPlan): boolean {
  return hasWorkerDbEnv(plan) && createdServices(plan).some((service) => service !== APP_SERVER);
}

/** The env files of the created copies, in the app's folder on `app`, each from its deploy secret. */
export function createdEnvFiles(plan: DeployPlan): { file: string; secret: string }[] {
  if (createdServices(plan).length === 0) return [];
  return [
    { file: `${CREATED_DIR}/app.env`, secret: CREATED_ENV_SECRETS.appEnv },
    ...(createdWorkerDbEnv(plan)
      ? [{ file: `${CREATED_DIR}/${WORKER_DB_ENV.file}`, secret: CREATED_ENV_SECRETS.workerDbEnv }]
      : []),
  ];
}

/** The deploy secret with the created copies' `app.env`; none without created copies. */
export function createdAppEnvSecrets(plan: DeployPlan): string[] {
  return createdServices(plan).length === 0 ? [] : [CREATED_ENV_SECRETS.appEnv];
}

/** The same files in {@link CREATED_SET}, where a rotation changes them. */
export function createdSetEnvFiles(plan: DeployPlan): { file: string; secret: string }[] {
  return createdEnvFiles(plan).map(({ file, secret }) => ({
    file: `${CREATED_SET}/${file.slice(CREATED_DIR.length + 1)}`,
    secret,
  }));
}

/**
 * `plan` with one kept server that stands for every created one of `service`, so that a created
 * copy runs exactly what a copy on a server from `servers[]` runs. It has no canary and no scaled
 * workers: neither reaches a created server.
 */
function planOfCreated(plan: DeployPlan, service: string): DeployPlan {
  const { scaling: _scaling, network, ...rest } = plan;
  if (network === undefined) {
    throw new Error("A plan with a pool has no private network, which its schema refuses.");
  }
  const servers = (runs: boolean) => (runs ? [CREATED_SERVER_NAME] : []);
  return {
    ...rest,
    app: { ...plan.app, servers: servers(service === APP_SERVER) },
    processes: {
      ...plan.processes,
      workers: plan.processes.workers.map((worker) => ({
        ...worker,
        servers: servers(worker.name === service),
      })),
    },
    servers: [{ name: CREATED_SERVER_NAME }] as unknown as DeployPlan["servers"],
    network: {
      ...network,
      members: [
        ...network.members,
        {
          name: CREATED_SERVER_NAME,
          address: CREATED_SERVER_ADDRESS,
          port: network.members[0]?.port ?? 51820,
          publicKey: "",
        },
      ],
    },
  };
}

/**
 * The Compose file of `service` on a created server. Its container can't start without
 * {@link CREATED_GATE}, which is gone once the server restarts: a server that was off may have
 * missed a release or a new password, so `app` brings it up to date first and only then makes the
 * folder again. A restart policy can't say that: `on-failure` leaves a worker that ends by itself
 * to be started again (Laravel's `--max-time`) stopped for good.
 */
function createdCompose(plan: DeployPlan, service: string): string {
  const document = parse(
    renderServerCompose(planOfCreated(plan, service), CREATED_SERVER_NAME).content,
  ) as { services: Record<string, { volumes?: unknown[] }> };
  const container = document.services[service];
  if (container === undefined) throw new Error(`The plan runs no ${service} on created servers.`);
  container.volumes = [
    ...(container.volumes ?? []),
    {
      type: "bind",
      source: CREATED_GATE,
      target: "/.opscrew",
      read_only: true,
      bind: { create_host_path: false },
    },
  ];
  const what = service === APP_SERVER ? "A web copy" : `The worker ${service}`;
  return [
    `# Generated by OpsCrew from ${planFilePath(plan)}; \`opscrew provision\` regenerates it.`,
    `# ${what} on a server the pool creates. The app's server sends it there with that server's`,
    "# name and private address in it, and starts it with the script beside it.",
    stringify(document, { lineWidth: 0 }),
  ].join("\n");
}

/**
 * The start script of `service` on a created server (POSIX sh, in the app's folder there, `$1` the
 * image as Docker has it): the switch of a copy on a kept server without its records, since the
 * pool's program holds the lock and knows how far a server got. The web copy's containers that
 * don't run go first, or the switch would start them beside the new one.
 */
function createdStart(plan: DeployPlan, service: string): string[] {
  const own = planOfCreated(plan, service);
  const [host] = siteHosts(plan);
  const start = ["set -eu", 'export APP_IMAGE="$1"', ...createdFilesPlace(plan)];
  if (service !== APP_SERVER) {
    return [
      ...start,
      WRITE_ENV,
      ...startProcesses(
        [service],
        [
          `echo ${shellQuote(`${CREATED_WHY}The worker ${service} stopped right after its start on the server ${CREATED_SERVER_NAME}.`)}`,
        ],
      ),
      ...forgetFilesCommands(plan),
    ];
  }
  const route = healthPath(plan, "a web copy on a created server");
  const url = `http://${CREATED_SERVER_ADDRESS}:${APP_COPY_PROXY_PORT}${route}`;
  const header = host === undefined ? "" : ` -H ${shellQuote(`Host: ${host}`)}`;
  const unhealthy = `${CREATED_WHY}The new version did not pass its health check (GET ${route}) on the server ${CREATED_SERVER_NAME}.`;
  return [
    ...start,
    "for id in $(docker compose ps -aq app); do",
    `  if [ "$(docker inspect --format '{{.State.Running}}' "$id")" != true ]; then docker rm -f "$id" > /dev/null; fi`,
    "done",
    ...switchCopyApp(
      own,
      CREATED_SERVER_NAME,
      host === undefined ? "" : ` --host ${host}`,
      [`echo ${shellQuote(unhealthy)}`],
      [],
      WRITE_ENV,
      `${CREATED_WHY}The copy's proxy is not published on ${CREATED_SERVER_ADDRESS}:${APP_COPY_PROXY_PORT} on the server ${CREATED_SERVER_NAME}: its private network is not up.`,
    ),
    "answered=0",
    "for attempt in 1 2 3 4 5; do",
    `  if curl -fsS --max-time 10${header} ${shellQuote(url)} > /dev/null; then answered=1; break; fi`,
    "  sleep 2",
    "done",
    `if [ "$answered" -ne 1 ]; then echo ${shellQuote(unhealthy)}; exit 1; fi`,
    ...forgetFilesCommands(plan),
  ];
}

/** Each created service's Compose file and start script, in {@link CREATED_DIR} of the runtime files. */
export function createdFiles(plan: DeployPlan): RenderedFile[] {
  const dir = `${runtimeDir(plan)}/${CREATED_DIR}`;
  return createdServices(plan).flatMap((service) => [
    {
      path: `${dir}/${service}.compose.yaml`,
      content: createdCompose(plan, service),
      kind: "runtime" as const,
    },
    {
      path: `${dir}/${service}.start.sh`,
      content: `${createdStart(plan, service).join("\n")}\n`,
      kind: "runtime" as const,
    },
  ]);
}

/** The start script's first line about the set: from here on, no set of an earlier run goes back. */
export function forgetPreviousCreatedSet(plan: DeployPlan): string[] {
  return createdServices(plan).length === 0 ? [] : [`rm -rf ${CREATED_SET_PREVIOUS}`];
}

/**
 * The start script's lines that make the uploaded files, with `$APP_IMAGE`, what the created
 * servers follow, once `app` runs the release: until then `app` keeps bringing them to the one
 * before. The set before stays for the rollback, empty when there was none. A crash-loop rollback
 * on the server keeps the settings the created copies have, as an upload may have left others
 * behind, and changes only the image.
 */
export function activateCreatedSet(plan: DeployPlan): string[] {
  const services = createdServices(plan);
  if (services.length === 0) return [];
  const files = [
    ...services.flatMap((service) => [`${service}.compose.yaml`, `${service}.start.sh`]),
    ...createdEnvFiles(plan).map(({ file }) => file.slice(CREATED_DIR.length + 1)),
  ];
  return [
    "(",
    "  umask 077",
    `  from=${CREATED_DIR}`,
    `  if [ "\${OPSCREW_CONTROLLER_ROLLBACK:-}" = 1 ] && [ -f ${CREATED_SET}/image ]; then from=${CREATED_SET}; fi`,
    `  rm -rf ${CREATED_SET}.new`,
    `  mkdir -p ${CREATED_SET}.new`,
    `  for file in ${files.join(" ")}; do cat "$from/$file" > "${CREATED_SET}.new/$file"; done`,
    ...fillCreatedFiles(
      plan,
      services.map((service) => `${CREATED_SET}.new/${service}.start.sh`),
    ),
    `  printf '%s\\n' "$APP_IMAGE" > ${CREATED_SET}.new/image`,
    `  rm -rf ${CREATED_SET_PREVIOUS}`,
    `  if [ -d ${CREATED_SET} ]; then mv ${CREATED_SET} ${CREATED_SET_PREVIOUS}; else mkdir ${CREATED_SET_PREVIOUS}; fi`,
    `  mv ${CREATED_SET}.new ${CREATED_SET}`,
    ")",
  ];
}

/** The rollback script's lines that put the set from before this run back, when this run changed it. */
export function restoreCreatedSet(plan: DeployPlan): string[] {
  if (createdServices(plan).length === 0) return [];
  return [
    `if [ -d ${CREATED_SET_PREVIOUS} ]; then rm -rf ${CREATED_SET} && mv ${CREATED_SET_PREVIOUS} ${CREATED_SET}; fi`,
  ];
}

/**
 * The deploy's last step asks `app` to bring its created servers to what `app` runs now, after a
 * deploy and after a rollback alike. It never fails the deploy: a server it could not bring gets no
 * traffic and no jobs, and the controller's next run goes on.
 */
export function bringCreatedCommands(plan: DeployPlan): string[] {
  return [
    // Before the pool is installed there is no created server.
    `if [ ! -f ${CREATED_COPIES_PROGRAM} ]; then exit 0; fi`,
    `sh ${CREATED_COPIES_PROGRAM} ${plan.app.name} bring-all ${CREATED_STEP_SECONDS} | sed 's/^warning: /::warning::/'`,
  ];
}
