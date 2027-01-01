// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are Compose syntax, not JavaScript templates.
/**
 * The app's components in Compose, for a server's project and for a Portainer stack: the
 * catalog's services, the workers and the `cron` service with its crontab (contracts/components.md).
 */
import { OpsCrewError, sha256Hex } from "@opscrew/core";
import {
  APP_SERVER,
  adminPortsOf,
  type DeployPlan,
  hasRemoteAppCopies,
  MONITORING_GRAFANA_PORT,
  MONITORING_PUSH_PORT,
  monitoringServerName,
  type PlanService,
  poolerName,
  postgresPooler,
  replicasOn,
  requireWebProcess,
  serviceTuning,
  storageVolumeKey,
  storageVolumesOf,
  webProcessOf,
} from "@opscrew/plan-schema";
import {
  checkServiceVersion,
  dataDirs,
  hostSysctl,
  renderContext,
  serviceImageRef,
  serviceSpec,
} from "../catalog";
import { POOLER_HEALTHCHECK, POOLER_MEMORY_MB, POOLER_PORT, poolerStart } from "../catalog/pooler";
import { RUNTIME_PASSWORD_ENV } from "../catalog/postgres-logins";
import type { ServiceHealthcheck, ServiceSpec } from "../catalog/types";
import { GENERATED_USERS } from "../docker/stacks";
import { APP_COPY_PROXY_PORT, APP_KAMAL_PROXY_SERVICE } from "../edge";
import { ELIXIR_RUNTIME_USER } from "../elixir/dockerfile";
import { elixirReadOnly, elixirTmpfs, isElixirPlan } from "../elixir/server";
import { JS_RUNTIME_USER } from "../js/entrypoint";
import { jsRuntimeOf, jsRuntimeSecurity } from "../js/server";
import { PHP_RUNTIME_USER, phpRuntimeOf } from "../php/server";
import { IMAGES } from "../pins";
import { RUBY_RUNTIME_USER } from "../ruby/entrypoint";
import { rubyRuntimeOf } from "../ruby/server";
import { runtimeDir } from "../runtime-dir";
import { BESZEL_PORT, PORTAINER_PORT } from "../tunnel";
import type { RenderContext, RenderedFile } from "../types";
import { BUILDPACKS_RUN_USER, RAILPACK_USER } from "../workflow/build";
import {
  CRON_STOP_SECONDS,
  filesFolder,
  planFilePath,
  sqliteFolder,
  storageVolumeFolders,
} from "../workflow/shared";
import { dataRoot, postgresDataFolder } from "./data-root";
import { type EncryptedFileVolume, encryptedFileVolumes } from "./encrypted-files";
import { DENO_SCRIPT, denoScript, RUBY_WITHOUT_RUBYOPT } from "./healthcheck";
import { placedReplica, servicesRunningOn } from "./move";
import {
  dashboardAddress,
  NATIVE_GAME_LOOPBACK,
  nativeHostLoopback,
  publishablePrivateAddress,
  publishedAddress,
} from "./network";
import { composeLiteral, hardened, scriptLiteral, shellQuote } from "./services";

/** `mem_limit` and an equal `memswap_limit`: Docker's default lets a container swap as much again. */
export function memoryLimit(mb: number): { mem_limit: string; memswap_limit: string } {
  return { mem_limit: `${mb}m`, memswap_limit: `${mb}m` };
}

/**
 * Where the services run. `portainer`: a stack, with named volumes, settings files inline, and
 * `environment` giving each service its environment with secrets as the stack's variables.
 */
export type ComponentTarget =
  | { kind: "server" }
  | {
      kind: "portainer";
      environment: (service: PlanService, spec: ServiceSpec) => Record<string, string>;
    };

/** The catalog's services in Compose, with what the stack around them needs. */
export interface RenderedServices {
  /** By name, in the plan's order. */
  services: Record<string, object>;
  /** What the app, its workers and cron wait for. */
  dependsOn: Record<string, { condition: string }>;
  /**
   * Named volumes to declare: the services', then the SQLite volume and the kept folder's (see
   * {@link appVolumes}).
   */
  volumes: string[];
  /** Portainer and this computer: the settings files, inline (`configs.<name>.content`). */
  configs: Record<string, { content: string }>;
  /** Server: the settings files next to compose.yaml, in `<runtimeDir>/services/<name>/`. */
  files: RenderedFile[];
}

/**
 * The folder on a server that holds the data of the service named `service` (a catalog service
 * kept in a folder, not a Docker volume): `/srv/data/<app>/<service>`, or the folder of the
 * PostgreSQL generation `deployment.postgresDataGenerations` records for it. With several data
 * folders, their parent.
 */
export function serverDataFolder(
  plan: Pick<DeployPlan, "app" | "deployment"> & Partial<Pick<DeployPlan, "dataEncryption">>,
  service: string,
): string {
  const generation = plan.deployment.postgresDataGenerations?.[service];
  return generation === undefined
    ? `${dataRoot(plan)}/${service}`
    : postgresDataFolder(plan, service, generation);
}

/**
 * The service's data mounts on `server`: on a server the folder `${dataRoot(plan)}/<service>`
 * (long syntax with `create_host_path: false` when `plan.dataEncryption` is set), with a subfolder
 * per data folder when there are several; in Portainer, on this computer (the localhost target),
 * on a server for an image that runs as its own user, and on the storage server (076, whose Compose
 * file binds it to the storage folder), the volume `<service>_data` (`<service>_<name>` when there
 * are several).
 */
function dataMounts(
  plan: DeployPlan,
  service: PlanService,
  spec: ServiceSpec,
  target: ComponentTarget,
  server: string,
  dataRootOverride?: string,
): {
  mounts: (
    | string
    | {
        type: "bind";
        source: string;
        target: string;
        read_only?: true;
        bind: { create_host_path: false };
      }
  )[];
  volumes: string[];
} {
  const single = typeof spec.dataDir === "string";
  const dirs = dataDirs(spec);
  if (
    target.kind === "portainer" ||
    spec.namedVolume ||
    plan.target.provider === "localhost" ||
    storageFolder(plan, server) !== undefined
  ) {
    const volumes = dirs.map(([name]) => `${service.name}_${name}`);
    return { mounts: dirs.map(([, dir], i) => `${volumes[i]}:${dir}`), volumes };
  }
  const generation = plan.deployment.postgresDataGenerations?.[service.name];
  if (generation !== undefined) {
    const folder =
      dataRootOverride === undefined
        ? postgresDataFolder(plan, service.name, generation)
        : generation.startsWith("private-")
          ? `${dataRootOverride}/.opscrew-rebuild.${plan.app.name}.${service.name}/live-${generation.slice("private-".length)}`
          : `${dataRootOverride}/${service.name}.pgvector-17-${generation}`;
    return {
      mounts: [...migratedPostgresMountsAt(folder)],
      volumes: [],
    };
  }
  const base =
    dataRootOverride === undefined
      ? serverDataFolder(plan, service.name)
      : `${dataRootOverride}/${service.name}`;
  if (plan.dataEncryption !== undefined) {
    return {
      mounts: dirs.map(([name, dir]) => ({
        type: "bind" as const,
        source: single ? base : `${base}/${name}`,
        target: dir,
        bind: { create_host_path: false as const },
      })),
      volumes: [],
    };
  }
  return {
    mounts: dirs.map(([name, dir]) => `${single ? base : `${base}/${name}`}:${dir}`),
    volumes: [],
  };
}

/**
 * A service's environment: on a server, it reads all of it from `<name>.env` next to compose.yaml
 * (every catalog service has secrets; the deploy writes the file, OpsCrew keeps the values); in
 * Portainer, as the target gives it.
 */
function serviceEnvironment(
  service: PlanService,
  spec: ServiceSpec,
  target: ComponentTarget,
): object {
  if (target.kind === "server") return { env_file: [`${service.name}.env`] };
  const environment = target.environment(service, spec);
  return Object.keys(environment).length > 0 ? { environment } : {};
}

/**
 * The label of a service's settings: a changed file changes it, so Compose recreates the service
 * (a mounted file alone would not, and the service would keep its old settings).
 */
function configLabel(settings: string): { labels: Record<string, string> } {
  return { labels: { "dev.opscrew.config-sha256": sha256Hex(settings) } };
}

/** A catalog health check: every 10 seconds, unhealthy after 6 failures. */
function healthcheck(check: ServiceHealthcheck): object {
  const { test, timeoutSeconds, startSeconds } = check;
  return {
    test: test.map(composeLiteral),
    interval: "10s",
    timeout: `${timeoutSeconds ?? 5}s`,
    retries: 6,
    ...(startSeconds === undefined ? {} : { start_period: `${startSeconds}s` }),
  };
}

/** The app's one-shot container that sets the host kernel settings its services need. */
const SYSCTL_SERVICE = "sysctl";

/** OpsCrew's file of kernel settings, the same as the own-server host plan's. */
const HOST_SYSCTL_FILE = "/etc/sysctl.d/90-opscrew.conf";

const SYSCTL_MEMORY_MB = 16;

/**
 * `["sysctl"]` when the services on `server` (the app's by default, or an extra server's name)
 * need host kernel settings on a server OpsCrew created ({@link sysctlService}), which the deploy
 * starts with the services; else none. On a server the user owns the host plan sets them (in
 * `/etc/sysctl.d`, approved by its hash).
 */
export function hostSettingsServices(plan: DeployPlan, server = APP_SERVER): string[] {
  return Object.keys(hostSysctl(plan, server)).length > 0 && serverProvider(plan, server) !== "own"
    ? [SYSCTL_SERVICE]
    : [];
}

/** The provider of `server`: the plan's target for the app's, else the extra server's. */
function serverProvider(plan: DeployPlan, server: string): string {
  return server === APP_SERVER ? plan.target.provider : extraServer(plan, server).target.provider;
}

/**
 * The plan's extra server `name`.
 * @throws Error when the plan has none of that name.
 */
export function extraServer(
  plan: DeployPlan,
  name: string,
): NonNullable<DeployPlan["servers"]>[number] {
  const server = plan.servers?.find((s) => s.name === name);
  if (server === undefined) throw new Error(`The plan has no extra server named ${name}.`);
  return server;
}

/** Where the `data-volume` step mounts a created storage server's volume (076). */
export const STORAGE_MOUNT = "/srv/storage";

/**
 * The storage folder of `server` when it is the plan's storage server (076): `root`, the volume's
 * mount point on a server OpsCrew creates or the user's `dir` on their own, and `mount`, whether it
 * must be a mount point there (always on a created server, with `storage.mount` on the user's).
 * Undefined for any other server.
 */
export function storageFolder(
  plan: Pick<DeployPlan, "servers">,
  server: string,
): { root: string; mount: boolean } | undefined {
  const found = plan.servers?.find((s) => s.name === server);
  const storage = found?.storage;
  if (found === undefined || storage === undefined) return undefined;
  if (found.target.provider !== "own") return { root: STORAGE_MOUNT, mount: true };
  // plan-schema requires it on a server the user owns.
  if (storage.dir === undefined) throw new Error(`The storage server ${server} has no dir.`);
  return { root: storage.dir, mount: storage.mount === true };
}

/**
 * The folder Garage's volume is bound to on `server` when it is the plan's storage server (076):
 * `<root>/<app>/garage` in its storage folder ({@link storageFolder}). Undefined for any other
 * server.
 */
export function garageFolder(
  plan: Pick<DeployPlan, "servers" | "app">,
  server: string,
): string | undefined {
  const storage = storageFolder(plan, server);
  return storage === undefined ? undefined : `${storage.root}/${plan.app.name}/garage`;
}

/**
 * The container that raises the host kernel settings of all the services on `server`
 * ({@link hostSysctl}: `vm.max_map_count` for the search engines) once before they start on each
 * deploy; a value already at least as high stays. Privileged because these settings belong to the
 * host kernel, not the container: Docker's `sysctls` takes only the per-container ones. It runs
 * the edge's Caddy image, which is on every server, with no network, sets only these settings and
 * exits.
 *
 * It also writes them to the host's {@link HOST_SYSCTL_FILE} (through a mount of
 * `/etc/sysctl.d`), so a restart of the server keeps them: cloud-init runs only when a server is
 * created, so it would not cover an engine added later. Each value is the higher of the wanted one
 * and the kernel's, as on a server the user owns.
 */
function sysctlService(plan: DeployPlan, server: string): object {
  const file = HOST_SYSCTL_FILE;
  const raise = Object.entries(hostSysctl(plan, server)).map(
    ([key, value]) =>
      `v=$(sysctl -n ${key}); if [ "$v" -lt ${value} ]; then v=${value}; sysctl -w ${key}=$v; fi; echo "${key} = $v" >> ${file}.tmp`,
  );
  const script = [
    "set -e",
    `echo '# Managed by OpsCrew: kernel settings the services of its apps need.' > ${file}.tmp`,
    ...raise,
    `mv ${file}.tmp ${file}`,
  ];
  return {
    // No restart policy: it runs once and exits.
    image: IMAGES.caddy.ref,
    privileged: true,
    network_mode: "none",
    command: ["sh", "-c", composeLiteral(script.join("; "))],
    volumes: ["/etc/sysctl.d:/etc/sysctl.d"],
    read_only: true,
    ...memoryLimit(SYSCTL_MEMORY_MB),
    ...hardened(),
  };
}

/**
 * The plan's services on `server` (the app's by default, or an extra server's name) in Compose,
 * during a move until its switch with the moved service's old copy on `move.from`
 * ({@link servicesRunningOn}): each with its pinned image, its environment, its data and settings
 * files, health check, memory limit, `restart: unless-stopped` and the app's internal network. A
 * service is published only on a private address ({@link publishedAddress}): on an extra server
 * always, on the app's server for a device's grant. A changed settings file changes the service's
 * label, so Compose recreates only that service.
 *
 * Then each PostgreSQL standby there (057, {@link placedReplica}): its primary's service under the
 * same name, with the same image, command, settings files (rendered with the primary's), env file
 * and data folder `/srv/data/<app>/<db>`, published on this server's private address, and its
 * pooler beside it. Both are in the Compose profile `standby`, so only the deploy's own rule
 * (`standbyStart`) starts them, and nothing waits for them.
 * @throws OpsCrewError `INVALID_INPUT` for a version OpsCrew does not pin, a kind it cannot run, or
 * two services, or a service and an admin page ({@link checkAdminPagePorts}), on the same port.
 */
export function renderServices(
  plan: DeployPlan,
  target: ComponentTarget,
  server = APP_SERVER,
  options?: { dataRoot?: string | undefined },
): RenderedServices {
  const rendered: RenderedServices = {
    services: {},
    dependsOn: {},
    volumes: [],
    configs: {},
    files: [],
  };
  if (target.kind === "server" && server === APP_SERVER) checkAdminPagePorts(plan);
  const sysctl = target.kind === "server" && hostSettingsServices(plan, server).length > 0;
  if (sysctl) rendered.services[SYSCTL_SERVICE] = sysctlService(plan, server);
  /** The service published on each address:port binding. */
  const published = new Map<string, string>();
  const standbys = replicasOn(plan, server).filter(
    (service) => placedReplica(plan, service) !== undefined,
  );
  for (const [service, standby] of [
    ...servicesRunningOn(plan, server).map((service) => [service, false] as const),
    ...standbys.map((service) => [service, true] as const),
  ]) {
    const spec = serviceSpec(service.kind);
    const pooled = postgresPooler(service);
    const privateAddr = standby
      ? publishablePrivateAddress(plan, server)
      : publishedAddress(plan, service);
    // When PgBouncer fronts PostgreSQL on a native LinuxGSM host, publish loopback only on the
    // pooler (least privilege: raw Postgres stays internal unless a private grant/standby needs it).
    const loopbackAddr =
      !standby && target.kind === "server" && !pooled
        ? nativeHostLoopback(plan, server)
        : undefined;
    const addresses = [
      ...(privateAddr === undefined ? [] : [privateAddr]),
      ...(loopbackAddr === undefined ? [] : [loopbackAddr]),
    ];
    for (const address of addresses) {
      const binding = `${address}:${spec.port}`;
      const other = published.get(binding);
      if (other !== undefined) {
        throw portTaken(plan, server, [other, service.name], spec.port, address);
      }
      published.set(binding, service.name);
    }
    checkServiceVersion(plan, service, spec);
    const ctx = renderContext(plan, service);
    const data = dataMounts(plan, service, spec, target, server, options?.dataRoot);
    rendered.volumes.push(...data.volumes);
    const files = spec.configFiles?.(ctx) ?? [];
    const mounts: string[] = [];
    const configs: { source: string; target: string }[] = [];
    for (const file of files) {
      // Inline in a Portainer stack, which has no folder, and on this computer, where Docker
      // Desktop shows a file mounted from Windows as writable by everyone (MySQL ignores it).
      if (target.kind === "portainer" || plan.target.provider === "localhost") {
        const source = `${service.name}-${file.name}`;
        rendered.configs[source] = { content: composeLiteral(file.content) };
        configs.push({ source, target: file.target });
      } else {
        const path = `services/${service.name}/${file.name}`;
        // A standby mounts the file its primary's server renders: the same on both.
        if (!standby) {
          rendered.files.push({
            path: `${runtimeDir(plan)}/${path}`,
            content: file.content,
            kind: "runtime",
          });
        }
        mounts.push(`./${path}:${file.target}:ro`);
      }
    }
    const entrypoint = spec.entrypoint?.(ctx);
    const command = spec.command?.(ctx);
    rendered.services[service.name] = {
      image: serviceImageRef(service),
      ...(standby ? { profiles: [STANDBY_PROFILE] } : {}),
      restart: "unless-stopped",
      ...(spec.hostname ? { hostname: service.name } : {}),
      ...(entrypoint === undefined ? {} : { entrypoint: entrypoint.map(composeLiteral) }),
      ...(command === undefined ? {} : { command: command.map(composeLiteral) }),
      ...serviceEnvironment(service, spec, target),
      volumes: [...data.mounts, ...mounts],
      ...(configs.length > 0 ? { configs } : {}),
      ...(files.length > 0
        ? configLabel(files.map((file) => `${file.name}\n${file.content}`).join("\n"))
        : {}),
      ...(addresses.length === 0
        ? {}
        : { ports: addresses.map((address) => `${address}:${spec.port}:${spec.port}`) }),
      healthcheck: healthcheck(spec.healthcheck(ctx)),
      ...(spec.stopGraceSeconds === undefined
        ? {}
        : { stop_grace_period: `${spec.stopGraceSeconds}s` }),
      ...memoryLimit(service.memoryMb),
      ...containerTuning(plan, service.name, spec.ulimits?.nofile),
      ...hardened({ internal: true }),
      ...(sysctl && spec.hostSettings !== undefined
        ? { depends_on: { [SYSCTL_SERVICE]: { condition: "service_completed_successfully" } } }
        : {}),
    };
    if (!standby) rendered.dependsOn[service.name] = { condition: "service_healthy" };
    if (pooled) {
      const name = poolerName(service);
      const poolerPrivate = standby
        ? standbyPoolerAddress(plan, server)
        : poolerAddress(plan, service);
      const poolerLoopback =
        !standby && target.kind === "server" ? nativeHostLoopback(plan, server) : undefined;
      const poolerAddresses = [
        ...(poolerPrivate === undefined ? [] : [poolerPrivate]),
        ...(poolerLoopback === undefined ? [] : [poolerLoopback]),
      ];
      for (const address of poolerAddresses) {
        const binding = `${address}:${POOLER_PORT}`;
        const other = published.get(binding);
        if (other !== undefined) {
          throw portTaken(plan, server, [other, name], POOLER_PORT, address);
        }
        published.set(binding, name);
      }
      rendered.services[name] = poolerService(plan, service, spec, target, {
        standby,
        addresses: poolerAddresses,
      });
      if (!standby) rendered.dependsOn[name] = { condition: "service_healthy" };
    }
  }
  // Named from the plan alone, so destroy can list them even when the plan cannot be rendered.
  if (server === APP_SERVER) {
    if (plan.storage?.sqlite !== undefined) rendered.volumes.push(SQLITE_VOLUME);
    if (plan.storage?.files !== undefined) rendered.volumes.push(FILES_VOLUME);
    for (const volume of storageVolumesOf(plan)) {
      rendered.volumes.push(storageVolumeKey(volume.name));
    }
  }
  return rendered;
}

/**
 * The private address `service`'s pooler is published on: its extra server's, where the app's
 * server reaches it; none on the app's server, where the app reaches it on the internal network.
 */
function poolerAddress(
  plan: DeployPlan,
  service: PlanService,
  options: { includeUnfilteredMesh?: boolean } = {},
): string | undefined {
  return service.server === undefined && !hasRemoteAppCopies(plan)
    ? undefined
    : publishedAddress(plan, service, options);
}

/**
 * The private address a standby's pooler is published on (057): that of the standby's `server`,
 * as an extra server's pooler is, but none on the app's server without copies elsewhere.
 */
function standbyPoolerAddress(
  plan: DeployPlan,
  server: string,
  options: { includeUnfilteredMesh?: boolean } = {},
): string | undefined {
  return server === APP_SERVER && !hasRemoteAppCopies(plan)
    ? undefined
    : publishablePrivateAddress(plan, server, options);
}

/** The Compose profile of a standby and its pooler, which only the deploy's own rule starts (057). */
const STANDBY_PROFILE = "standby";

/**
 * The PostgreSQL `service`'s pooler (`pooler: pgbouncer`, 050, plan 2.): the pinned PgBouncer
 * beside it, started once the database is healthy, with the database's restart policy, its own
 * start command and health check ({@link poolerStart}), a memory limit and no capabilities. On a
 * server it reads the database's env file; in a Portainer stack it gets the runtime login's
 * password alone. A standby's (057) has the `standby` address given, and is in its profile.
 */
function poolerService(
  plan: DeployPlan,
  service: PlanService,
  spec: ServiceSpec,
  target: ComponentTarget,
  binding: { standby: boolean; addresses: readonly string[] },
): object {
  const { standby, addresses } = binding;
  return {
    image: IMAGES.pgbouncer.ref,
    ...(standby ? { profiles: [STANDBY_PROFILE] } : {}),
    restart: "unless-stopped",
    entrypoint: poolerStart(service, placedReplica(plan, service) !== undefined).map(
      composeLiteral,
    ),
    ...(target.kind === "server"
      ? { env_file: [`${service.name}.env`] }
      : {
          environment: {
            [RUNTIME_PASSWORD_ENV]: target.environment(service, spec)[RUNTIME_PASSWORD_ENV],
          },
        }),
    depends_on: { [service.name]: { condition: "service_healthy" } },
    ...(addresses.length === 0
      ? {}
      : { ports: addresses.map((address) => `${address}:${POOLER_PORT}:${POOLER_PORT}`) }),
    healthcheck: healthcheck(POOLER_HEALTHCHECK),
    ...memoryLimit(POOLER_MEMORY_MB),
    ...containerTuning(plan, poolerName(service)),
    ...hardened({ noCapabilities: true, internal: true }),
  };
}

/**
 * Refuses an admin page (`adminPorts`, feature 120) on the port of a service or dashboard of the
 * app (FR-12006), which the server's private address publishes too.
 * @throws OpsCrewError `INVALID_INPUT`.
 */
export function checkAdminPagePorts(plan: DeployPlan): void {
  const services = plan.services.filter((service) => service.enabled);
  const { beszel } = plan.observability ?? {};
  const taken = new Map<number, string>([
    ...services.map(
      ({ name, kind }) => [serviceSpec(kind).port, `the service ${name}'s port`] as const,
    ),
    ...services
      .filter((service) => postgresPooler(service))
      .map(({ name }) => [POOLER_PORT, `the port of the service ${name}'s pooler`] as const),
    ...(beszel?.enabled && beszel.mode === "hub" ? [[BESZEL_PORT, "Beszel's port"] as const] : []),
    ...(plan.portainer?.enabled ? [[PORTAINER_PORT, "Portainer's port"] as const] : []),
    ...(monitoringServerName(plan) === APP_SERVER
      ? [
          [MONITORING_GRAFANA_PORT, "Grafana's port"] as const,
          [MONITORING_PUSH_PORT, "the monitoring's port"] as const,
        ]
      : []),
  ]);
  for (const page of adminPortsOf(plan)) {
    const what = taken.get(page.port);
    if (what === undefined) continue;
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The admin page ${page.name} can't use port ${page.port}: it is ${what}.`,
      {
        hint: `Move the page to another port in the app's own settings, then set the same port in adminPorts in ${planFilePath(plan)}.`,
      },
    );
  }
}

/** Refuses `services`, both listening on `port`, published at `address` on `server`. */
function portTaken(
  plan: DeployPlan,
  server: string,
  services: [string, string],
  port: number,
  address: string,
): OpsCrewError {
  const file = planFilePath(plan);
  const elsewhere = `on another server (services[].server in ${file}), then run the command again.`;
  return new OpsCrewError(
    "INVALID_INPUT",
    `The services ${services.join(" and ")} both listen on port ${port}, and both would be published at ${address} on ${server === APP_SERVER ? "the app's server" : `the server ${server}`}.`,
    {
      hint:
        server === APP_SERVER && address !== NATIVE_GAME_LOOPBACK
          ? `Grant devices only one of them (opscrew vpn revoke <device> <service> for the other), or place one ${elsewhere}`
          : `Place one of them ${elsewhere}`,
    },
  );
}

/**
 * Each port published on `server`'s private address, with that address, in the plan's order:
 * - the app's services in its Compose project there ({@link servicesRunningOn}, so a moving
 *   service's old copy too): on an extra server every one, on the app's server
 *   ({@link APP_SERVER}) those a device was granted;
 * - on an extra server, each PostgreSQL's pooler ({@link poolerAddress}) after its database;
 * - then on the app's server, with `options.dashboardsOnNetwork`, the dashboards
 *   (`dashboard: true`, `service` the add-on's name), which every device may reach: Beszel's hub
 *   (`beszel`, in hub mode) and Portainer's web UI (`portainer`), each a Compose project of its
 *   own.
 */
export function publishedOnNetwork(
  plan: DeployPlan,
  server: string,
  options: Pick<RenderContext, "dashboardsOnNetwork"> & { includeUnfilteredMesh?: boolean } = {},
): { service: string; port: number; address: string; dashboard?: true }[] {
  const publishOpts = options.includeUnfilteredMesh === true ? { includeUnfilteredMesh: true } : {};
  const services = servicesRunningOn(plan, server).flatMap((service) => {
    const address = publishedAddress(plan, service, publishOpts);
    const pooler = postgresPooler(service) ? poolerAddress(plan, service, publishOpts) : undefined;
    return [
      ...(address === undefined
        ? []
        : [{ service: service.name, port: serviceSpec(service.kind).port, address }]),
      ...(pooler === undefined
        ? []
        : [{ service: poolerName(service), port: POOLER_PORT, address: pooler }]),
    ];
  });
  const copyProxyAddress =
    server !== APP_SERVER && (plan.app.servers?.includes(server) ?? false)
      ? publishablePrivateAddress(plan, server, publishOpts)
      : undefined;
  const copyProxy =
    copyProxyAddress !== undefined
      ? [
          {
            service: APP_KAMAL_PROXY_SERVICE,
            port: APP_COPY_PROXY_PORT,
            address: copyProxyAddress,
          },
        ]
      : [];
  const address = server === APP_SERVER ? dashboardAddress(plan, options) : undefined;
  if (address === undefined) return [...services, ...copyProxy];
  const beszel = plan.observability?.beszel;
  const dashboard = (service: string, port: number) => ({
    service,
    port,
    address,
    dashboard: true as const,
  });
  return [
    ...services,
    ...copyProxy,
    ...(beszel?.enabled && beszel.mode === "hub" ? [dashboard("beszel", BESZEL_PORT)] : []),
    ...(plan.portainer?.enabled ? [dashboard("portainer", PORTAINER_PORT)] : []),
  ];
}

/** The volume of the app's Compose project that keeps a SQLite database's folder. */
export const SQLITE_VOLUME = "sqlite";

/** The volume of the app's Compose project that keeps the app's kept folder (`storage.files`). */
export const FILES_VOLUME = "files";

/**
 * The owner (`uid:gid`) Docker gives the SQLite volume when it creates it: the user the app's
 * image runs as, for the plan's builder ({@link PHP_RUNTIME_USER} for a PHP runtime's generated
 * image, {@link RUBY_RUNTIME_USER} for a Ruby runtime's, {@link JS_RUNTIME_USER} for a JavaScript
 * runtime's). Undefined for the user's own Dockerfile,
 * whose user OpsCrew does not read.
 */
export function sqliteVolumeOwner(plan: DeployPlan): string | undefined {
  const build = plan.app.build;
  switch (build?.builder) {
    case "buildpacks":
      return BUILDPACKS_RUN_USER;
    case "railpack":
      return RAILPACK_USER;
    case "generated-dockerfile":
      if (phpRuntimeOf(plan) !== undefined) return PHP_RUNTIME_USER;
      if (rubyRuntimeOf(plan) !== undefined) return RUBY_RUNTIME_USER;
      if (jsRuntimeOf(plan) !== undefined) return JS_RUNTIME_USER;
      if (isElixirPlan(plan)) return ELIXIR_RUNTIME_USER;
      return GENERATED_USERS[build.runtime.language === "python" ? "python" : "node"].owner;
    default:
      return undefined;
  }
}

/**
 * The `volumes` of a container of the app's image (the app, the release command, the workers and
 * cron): its `own` mounts, then for an app on SQLite the volume `sqlite` on the database's folder
 * ({@link sqliteFolder}), then with a kept folder the volume `files` on it ({@link filesFolder});
 * `{}` when there are none. Docker gives a new volume the owner of that folder in the image, which
 * the image makes the app's user's (the generated Dockerfile, or the seal of the other builders).
 * Last come the repository's encrypted files ({@link encryptedFileVolumes}).
 * @throws OpsCrewError `INVALID_INPUT` for a folder OpsCrew cannot mount.
 */
export function appVolumes(
  plan: DeployPlan,
  own: readonly string[] = [],
): { volumes?: (string | EncryptedFileVolume)[] } {
  const sqlite = sqliteFolder(plan);
  const files = filesFolder(plan);
  const extra = storageVolumeFolders(plan);
  const all = [
    ...own,
    ...(sqlite === undefined ? [] : [`${SQLITE_VOLUME}:${sqlite}`]),
    ...(files === undefined ? [] : [`${FILES_VOLUME}:${files}`]),
    ...extra.map((volume) => `${volume.key}:${volume.folder}`),
    ...encryptedFileVolumes(plan, own),
  ];
  return all.length > 0 ? { volumes: all } : {};
}

/**
 * The app service's `cap_add` from `app.capAdd` (the companions' allowlist), placed after
 * {@link hardened}'s `cap_drop: [ALL]`; nothing without it.
 */
export function appCapAdd(plan: DeployPlan): { cap_add?: string[] } {
  return plan.app.capAdd === undefined ? {} : { cap_add: [...plan.app.capAdd] };
}

/** The most open files the kernel lets one process have (`fs.nr_open`'s usual value). */
const MOST_OPEN_FILES = 1_048_576;

/**
 * The settings of the one container `name` from `plan.tuning` (106): the kernel's in its own
 * network namespace, and its open files. The ports the app listens on inside its container are
 * kept out of a widened range of outgoing ports. Nothing without them; `openFiles` is the
 * service's own limit.
 *
 * Only the soft limit of open files is the plan's: many programs raise theirs to the hard one by
 * themselves, which a lower hard limit would take away from them.
 */
export function containerTuning(
  plan: DeployPlan,
  name: string,
  openFiles?: number,
): { sysctls?: Record<string, string>; ulimits?: object } {
  const { "open-files": files, ...tuned } = serviceTuning(plan, name);
  const range = tuned["net.ipv4.ip_local_port_range"];
  const [low = 0, high = 0] = range?.split(" ").map(Number) ?? [];
  const listens =
    name === "app"
      ? [
          webProcessOf(plan)?.port ?? 0,
          ...(plan.app.publicPorts ?? []).map((entry) => entry.containerPort ?? entry.port),
          ...adminPortsOf(plan).flatMap((page) =>
            page.companion === undefined ? [page.port] : [],
          ),
        ].filter((port) => port >= low && port <= high && range !== undefined)
      : [];
  const sysctls = {
    ...tuned,
    ...(listens.length === 0
      ? {}
      : {
          "net.ipv4.ip_local_reserved_ports": [...new Set(listens)].sort((a, b) => a - b).join(","),
        }),
  };
  // Never fewer than the service needs by itself.
  const nofile = files === undefined ? openFiles : Math.max(Number(files), openFiles ?? 0);
  const hard = files === undefined ? openFiles : MOST_OPEN_FILES;
  return {
    ...(Object.keys(sysctls).length === 0 ? {} : { sysctls }),
    ...(nofile === undefined ? {} : { ulimits: { nofile: { soft: nofile, hard } } }),
  };
}

/** Where supercronic finds the crontab in the cron container. */
const CRONTAB = "/etc/opscrew/crontab";

/** A double-quoted shell word: `\`, `"`, `` ` `` and `$` escaped. */
function doubleQuoted(text: string): string {
  return `"${text.replace(/[\\"`$]/g, "\\$&")}"`;
}

type RouteTool = "node" | "bun" | "deno" | "python" | "ruby" | "php";

/** A JavaScript runtime's call of `url`, which reads its variables with `env`. */
const fetchCall = (runtime: "process" | "Deno", url: string, secret: string) =>
  `fetch(${url},{headers:{Authorization:'Bearer '+${secret}}}).then(r=>${runtime}.exit(r.ok?0:1),()=>${runtime}.exit(1))`;

/**
 * How each tool of an image calls the address `url`, an expression in the tool's own language, with
 * `Authorization: Bearer $CRON_SECRET` (as Vercel sends it), failing on a status other than 2xx. The
 * tools are the image's own (research "Spike results" 6). `allow` is what Deno may read and reach.
 */
const CALLS: Record<RouteTool, (url: string, allow: { net: string; env: string }) => string> = {
  node: (url) => `node -e ${doubleQuoted(fetchCall("process", url, "process.env.CRON_SECRET"))}`,
  bun: (url) => `bun -e ${doubleQuoted(fetchCall("process", url, "process.env.CRON_SECRET"))}`,
  deno: (url, { net, env }) =>
    `${DENO_SCRIPT.join(" ")} --allow-net${net} --allow-env=${env} ${doubleQuoted(denoScript(fetchCall("Deno", url, "Deno.env.get('CRON_SECRET')")))}`,
  python: (url) =>
    `python -c ${doubleQuoted(`import os,urllib.request as u;u.urlopen(u.Request(${url},headers={'Authorization':'Bearer '+os.environ['CRON_SECRET']}))`)}`,
  ruby: (url) =>
    `${RUBY_WITHOUT_RUBYOPT.join(" ")} ruby -rnet/http -e ${doubleQuoted(`exit Net::HTTP.get_response(URI(${url}),{'Authorization'=>'Bearer '+ENV['CRON_SECRET']}).is_a?(Net::HTTPSuccess)`)}`,
  php: (url) =>
    `php -r ${doubleQuoted(`exit(@file_get_contents(${url},false,stream_context_create(['http'=>['header'=>'Authorization: Bearer '.getenv('CRON_SECRET')]]))===false?1:0);`)}`,
};

/** The crontab command of a `route` job: a GET of `http://app:<port><route>` ({@link CALLS}). */
function routeCall(probe: RouteTool | "bash", port: number, route: string): string {
  if (probe !== "bash") {
    return CALLS[probe](scriptLiteral(`http://app:${port}${route}`), {
      net: `=app:${port}`,
      env: "CRON_SECRET",
    });
  }
  return `bash -c ${shellQuote(
    `exec 3<>/dev/tcp/app/${port} && printf 'GET %s HTTP/1.1\\r\\nHost: app\\r\\nAuthorization: Bearer %s\\r\\nConnection: close\\r\\n\\r\\n' ${shellQuote(route)} "$CRON_SECRET" >&3 && read -r _ code _ <&3 && [ "\${code#2}" != "$code" ]`,
  )}`;
}

/** The variable that tells a job on a cloud the app's own address there, such as `https://…`. */
export const APP_URL_VARIABLE = "OPSCREW_APP_URL";

/** The address of `route` at {@link APP_URL_VARIABLE}, in each tool's language. */
const AT_APP_URL: Record<RouteTool, (route: string) => string> = {
  node: (route) => `process.env.${APP_URL_VARIABLE}+${route}`,
  bun: (route) => `process.env.${APP_URL_VARIABLE}+${route}`,
  deno: (route) => `Deno.env.get('${APP_URL_VARIABLE}')+${route}`,
  python: (route) => `os.environ['${APP_URL_VARIABLE}']+${route}`,
  ruby: (route) => `ENV['${APP_URL_VARIABLE}']+${route}`,
  php: (route) => `getenv('${APP_URL_VARIABLE}').${route}`,
};

type Probe = NonNullable<DeployPlan["app"]["build"]>["probe"] | undefined;

/** Whether an image with this probe tool can call an HTTPS address: bash alone can't. */
export const callsHttpsWith = (probe: Probe): probe is RouteTool =>
  callsRoutesWith(probe) && probe !== "bash";

/**
 * How a container of the app's image runs the scheduled `job` where the cloud starts it (feature
 * 110): its command, or a call of its route at the address in {@link APP_URL_VARIABLE}.
 * @throws OpsCrewError `INVALID_INPUT` for a route when the image has no tool to call it.
 */
export function jobStart(
  plan: DeployPlan,
  job: DeployPlan["processes"]["cron"][number],
): readonly string[] {
  if (job.route === undefined) return imageStart(plan, job.command ?? "", { exec: true });
  const probe = plan.app.build?.probe;
  if (!callsHttpsWith(probe)) throw noRouteTool(plan, job.name, job.route, "call an HTTPS address");
  const url = AT_APP_URL[probe](scriptLiteral(job.route));
  const call = CALLS[probe](url, { net: "", env: `CRON_SECRET,${APP_URL_VARIABLE}` });
  return imageStart(plan, call, { exec: true });
}

function noRouteTool(plan: DeployPlan, name: string, route: string, what: string): OpsCrewError {
  const file = planFilePath(plan);
  return new OpsCrewError(
    "INVALID_INPUT",
    `The cron job ${name} calls the app's route ${route}, but the app's image has no tool OpsCrew can ${what} with (app.build.probe is ${plan.app.build?.probe ?? "none"} in ${file}).`,
    {
      hint: `Give the job a command instead of a route in ${file} (processes.cron), one that runs the job's code in the app's image, then run the command again.`,
    },
  );
}

/** Whether an image with this probe tool can call a route with the job's secret. */
export const callsRoutesWith = (probe: Probe): probe is RouteTool | "bash" =>
  probe !== undefined && probe !== "none" && probe !== "wget";

/**
 * The crontab (`<runtimeDir>/crontab` on a server), the cron service's jobs for supercronic:
 * every enabled job of `processes.cron`, in UTC (`CRON_TZ` covers the whole file, and Alpine
 * images have no other time zone); a run is skipped while the job's last one still runs.
 * @throws OpsCrewError `INVALID_INPUT` for a `route` job when the image has no probe tool that can
 * send the Authorization header (`app.build.probe` `none` or `wget`).
 */
export function crontab(plan: DeployPlan): string {
  const file = planFilePath(plan);
  const lines = [
    `# Generated by OpsCrew from ${file} (processes.cron); \`opscrew provision\` regenerates it.`,
    "# supercronic runs each job in the app's image and skips a run while the job's last one runs.",
    "CRON_TZ=UTC",
  ];
  const probe = plan.app.build?.probe ?? "none";
  for (const job of plan.processes.cron.filter((job) => job.enabled)) {
    const { route } = job;
    if (route === undefined) {
      lines.push("", `# ${job.name}`, `${job.schedule} ${job.command}`);
      continue;
    }
    if (!callsRoutesWith(probe))
      throw noRouteTool(plan, job.name, route, "send the job's Authorization header");
    const { port } = requireWebProcess(plan, "a cron route");
    lines.push(
      "",
      `# ${job.name}: GET ${route} with the CRON_SECRET bearer token`,
      `${job.schedule} ${routeCall(probe, port, route)}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

/**
 * How a worker's command starts per builder ({@link oneOffStart}), as PID 1 so it gets SIGTERM
 * (contracts/components.md "Process start forms"): in exec form, or through a shell that starts it
 * with `exec`. Under Buildpacks it runs through the launcher, also for a Procfile worker, whose
 * name need not be its Procfile type.
 */
function workerStart(plan: DeployPlan, worker: DeployPlan["processes"]["workers"][number]): object {
  return oneOffStart(plan, worker.command, { exec: true });
}

/** A word that means nothing to a POSIX shell: no quotes, variables, globs, `~` or operators. */
const PLAIN_WORD = /^[A-Za-z0-9_@%+=:,./-]+$/;

/**
 * POSIX's special builtins, the builtins scripts use most, and the reserved words: a shell runs
 * them itself, and an image has no program by these names.
 */
const SHELL_WORDS = new Set([
  ...[".", ":", "break", "continue", "eval", "exec", "exit", "export", "readonly", "return"],
  ...["set", "shift", "times", "trap", "unset", "source", "cd", "ulimit", "umask", "alias"],
  ...["command", "wait", "read", "!", "{", "}", "if", "then", "else", "elif", "fi", "for"],
  ...["while", "until", "do", "done", "case", "esac", "in"],
]);

/**
 * `command`'s words when it needs no shell: plain words ({@link PLAIN_WORD}) on one line, the
 * first no `VAR=value` assignment and no shell builtin or keyword ({@link SHELL_WORDS});
 * undefined otherwise (`&&`, `|`, `;`, redirections, `$`, backticks, quotes, globs, `~`, a line
 * break, a leading assignment, `exec`, `cd`, `if`…).
 */
export function plainWords(command: string): string[] | undefined {
  const words = command.trim().split(/[ \t]+/);
  if (!words.every((word) => PLAIN_WORD.test(word))) return undefined;
  const first = words[0] ?? "";
  return first.includes("=") || SHELL_WORDS.has(first) ? undefined : words;
}

/** Leading `VAR=value` assignments whose values need no shell to read, each with its space. */
const PLAIN_ASSIGNMENTS = /^(?:[A-Za-z_][A-Za-z0-9_]*=[A-Za-z0-9_@%+=:,./-]*[ \t]+)*/;

/**
 * `script` started with `exec`, so the command it runs is PID 1 and gets SIGTERM: after its leading
 * plain `VAR=value` assignments, which exec passes to the command. As it is when exec can't run
 * it: a chain or a pipeline (`&&`, `||`, `;`, `|`), whose later commands exec would never reach,
 * or a subshell, a shell builtin, keyword or other assignment first (`(…)`, `cd`, `if`,
 * `A="x y"`; `exec (` is a syntax error in dash, bash and ash). The same rule as
 * `@opscrew/provider-aws`'s for ECS workers, with the same cases tested (#87).
 */
function execScript(script: string): string {
  const trimmed = script.trim();
  if (/&&|[;|]/.test(trimmed)) return trimmed;
  const assignments = PLAIN_ASSIGNMENTS.exec(trimmed)?.[0] ?? "";
  const rest = trimmed.slice(assignments.length);
  const first = rest.split(/[ \t]/, 1)[0] ?? "";
  if (
    first === "" ||
    rest.startsWith("(") ||
    /^[A-Za-z_][A-Za-z0-9_]*=/.test(first) ||
    SHELL_WORDS.has(first)
  ) {
    return trimmed;
  }
  return `${assignments}exec ${rest}`;
}

/**
 * The words before a one-off's script per builder, in its Compose service and in a `docker compose
 * run <service> …` that replaces its command: none for Railpack, whose image runs `bash -c`
 * itself, and Buildpacks, whose launcher runs one string with bash; `sh -c` otherwise. `sh -c`
 * under those two would make the image's shell run a bare `sh`, which reads stdin and ends at once
 * without running the script.
 */
export function oneOffShell(plan: DeployPlan): readonly string[] {
  const builder = plan.app.build?.builder;
  return builder === "railpack" || builder === "buildpacks" ? [] : ["sh", "-c"];
}

/**
 * The arguments with which a container of the app's image runs `script`, as {@link oneOffStart} says
 * it, for a compute that isn't Docker Compose: each is the text itself, with no `$` escaped.
 */
export function imageStart(plan: DeployPlan, script: string, o: { exec?: boolean } = {}): string[] {
  const shell = oneOffShell(plan);
  const words = shell.length > 0 ? plainWords(script) : undefined;
  return words ?? [...shell, o.exec === true ? execScript(script) : script];
}

/**
 * How a container of the app's image runs `script` (a worker's command, the release command, a
 * preview's seed) per builder ({@link oneOffShell}): with `sh -c`, plain words ({@link plainWords})
 * run in exec form instead, so the image's own `ENTRYPOINT` gets the command itself; otherwise the
 * shell runs it, with `o.exec` (a worker's, which must be PID 1) after `exec` where exec can run it
 * ({@link execScript}), and without it for a one-off, whose script may chain commands. Buildpacks'
 * runs through its launcher.
 */
export function oneOffStart(
  plan: DeployPlan,
  script: string,
  o: { exec?: boolean } = {},
): { entrypoint?: string[]; command: string[] } {
  const command = imageStart(plan, script, o).map(composeLiteral);
  return plan.app.build?.builder === "buildpacks"
    ? { entrypoint: ["/cnb/lifecycle/launcher"], command }
    : { command };
}

/** How the cron service starts supercronic per builder. */
function cronStart(plan: DeployPlan): object {
  const supercronic = ["supercronic", CRONTAB];
  switch (plan.app.build?.builder) {
    case "buildpacks":
      return { entrypoint: ["/cnb/lifecycle/launcher", "--"], command: supercronic };
    case "railpack":
      return { command: [`exec ${supercronic.join(" ")}`] };
    default:
      return { command: supercronic };
  }
}

/**
 * Cron's memory limit when every enabled job calls one of the app's routes: supercronic and one
 * probe at a time. Measured in Docker with supercronic 0.2.50 calling a route every 2 seconds
 * (T1318, 2026-10-20), peaks with page cache: Node's probe 46 MiB, Python's 50 MiB, Ruby's
 * 35 MiB (34 MiB with `RUBYOPT=-rbundler/setup` and a Rails 8 bundle), PHP's 26 MiB; at 32 MB
 * the kernel kills Node's.
 */
export const CRON_ROUTE_MEMORY_MB = 64;

/**
 * The same for a Bun or Deno image, whose probes are not measured in it yet (feature 086): twice as
 * much, since each starts a whole runtime.
 */
export const JS_CRON_ROUTE_MEMORY_MB = 128;

/**
 * The `cron` container's memory limit: the app's when an enabled job runs a command (the app's code
 * runs there), else {@link CRON_ROUTE_MEMORY_MB}, or {@link JS_CRON_ROUTE_MEMORY_MB} where the
 * probe is Bun's or Deno's; undefined without an enabled job.
 */
export function cronMemoryMb(plan: {
  app: Pick<DeployPlan["app"], "memoryMb"> & Partial<Pick<DeployPlan["app"], "build">>;
  processes: Pick<DeployPlan["processes"], "cron">;
}): number | undefined {
  const jobs = plan.processes.cron.filter((job) => job.enabled);
  if (jobs.length === 0) return undefined;
  if (jobs.some((job) => job.route === undefined)) return plan.app.memoryMb;
  const probe = plan.app.build?.probe;
  return probe === "bun" || probe === "deno" ? JS_CRON_ROUTE_MEMORY_MB : CRON_ROUTE_MEMORY_MB;
}

/** What the workers and cron share with the app's service. */
export interface ProcessBase {
  image: string;
  /** The app service's `pull_policy`, when it has one (an image built on this computer). */
  pull?: { pull_policy?: string };
  /**
   * The `env_file` and `environment` of a worker or of cron: the app's, and a worker's own database
   * variables beside a PostgreSQL's pooler (050); a new object each time (no YAML aliases).
   */
  environment: (process: "worker" | "cron") => object;
  dependsOn: Record<string, { condition: string }>;
  /** How the crontab reaches the cron service: a mounted file, or a config. */
  crontab: { volumes: string[] } | { configs: { source: string; target: string }[] };
  /** A worker's own mounts before {@link appVolumes}'s: the game's folders, read-only (162). */
  workerVolumes?: readonly string[];
  /**
   * False on Docker Swarm, where `docker stack deploy` does not support `tmpfs:` uid/mode options
   * required by read-only Elixir containers (`RELEASE_TMP=/tmp/elixir`). Default true.
   */
  allowTmpfs?: boolean;
}

/**
 * The enabled workers, each its own service of the app's image, and the `cron` service when a
 * cron job is enabled: no published port, no health check (an image's own would only mark them
 * unhealthy), a memory limit (cron's from {@link cronMemoryMb}), a stop grace
 * period, `deploy.replicas` for a worker's count, and the SQLite and kept folder's volumes
 * ({@link appVolumes}).
 */
export function renderProcesses(
  plan: DeployPlan,
  base: ProcessBase,
  server = APP_SERVER,
): Record<string, object> {
  const end = (memoryMb: number) => ({
    healthcheck: { disable: true },
    ...memoryLimit(memoryMb),
    ...hardened({ noCapabilities: true, internal: true }),
    ...(Object.keys(base.dependsOn).length > 0
      ? { depends_on: structuredClone(base.dependsOn) }
      : {}),
  });
  const services: Record<string, object> = {};
  const workers = plan.processes.workers.filter(
    (worker) =>
      worker.enabled &&
      (server === APP_SERVER ? true : (worker.servers?.includes(server) ?? false)),
  );
  const readOnly: { read_only?: true; tmpfs?: string[] } =
    base.allowTmpfs === false
      ? {}
      : { ...elixirReadOnly(plan), ...elixirTmpfs(plan), ...jsRuntimeSecurity(plan) };
  for (const worker of workers) {
    services[worker.name] = {
      image: base.image,
      ...base.pull,
      restart: "unless-stopped",
      ...base.environment("worker"),
      ...workerStart(plan, worker),
      ...appVolumes(plan, base.workerVolumes),
      ...readOnly,
      stop_grace_period: `${worker.stopGraceSeconds}s`,
      deploy: { replicas: worker.count },
      ...end(worker.memoryMb),
      ...containerTuning(plan, worker.name),
    };
  }
  // Cron jobs run on the primary app server only — never duplicated across copy servers (033).
  const cronMb = server === APP_SERVER ? cronMemoryMb(plan) : undefined;
  if (cronMb !== undefined) {
    // Compose writes an inline config into the container, and refuses that beside a read-only root.
    const { read_only: _root, ...writable } = readOnly;
    services.cron = {
      image: base.image,
      ...base.pull,
      restart: "unless-stopped",
      ...base.environment("cron"),
      ...cronStart(plan),
      ...base.crontab,
      ...appVolumes(plan, "volumes" in base.crontab ? base.crontab.volumes : []),
      ...("configs" in base.crontab ? writable : readOnly),
      // supercronic reads its crontab once, when it starts.
      ...configLabel(crontab(plan)),
      stop_grace_period: `${CRON_STOP_SECONDS}s`,
      ...end(cronMb),
    };
  }
  return services;
}

/** The crontab's file name next to compose.yaml on a server, and its mount. */
export const SERVER_CRONTAB = { file: "crontab", mount: `./crontab:${CRONTAB}:ro` };

/** The crontab's config in a Portainer stack and on this computer. */
export const STACK_CRONTAB = { source: "crontab", target: CRONTAB };

/** The durable explicit binds shared by the generated Compose and the cutover release. */
export function migratedPostgresMounts(
  app: string,
  service: string,
  generation: string,
  dataEncryption?: DeployPlan["dataEncryption"],
) {
  return migratedPostgresMountsAt(
    postgresDataFolder({ app: { name: app }, dataEncryption }, service, generation),
  );
}

function migratedPostgresMountsAt(folder: string) {
  return [
    {
      type: "bind",
      source: folder,
      target: "/var/lib/postgresql/data",
      bind: { create_host_path: false },
    },
    {
      type: "bind",
      source: `${folder}/PG_VERSION`,
      target: "/run/opscrew-migrated-pg-version",
      read_only: true,
      bind: { create_host_path: false },
    },
  ] as const;
}
