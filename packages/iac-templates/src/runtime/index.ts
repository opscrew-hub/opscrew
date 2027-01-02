// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are Compose syntax, not JavaScript templates.

import { OpsCrewError } from "@opscrew/core";
import { edgeProvider } from "@opscrew/edge-providers";
import {
  APP_SERVER,
  activeEdgeProvider,
  canaryEnabled,
  type DeployPlan,
  gameServerAgentOf,
  hasCloudFront,
  hasPublicAdminPorts,
  isNativeGamePage,
  isServerlessTarget,
  linuxGsmOf,
  type PublicAdminPort,
  publicAdminPortsOf,
  publicPortsOf,
  releasedByUser,
  requireWebProcess,
  webProcessOf,
} from "@opscrew/plan-schema";
import { stringify } from "yaml";
import { compiledRuntimeEnvironment, compiledRuntimeSecurity } from "../compiled/server";
import {
  APP_COPY_PROXY_PORT,
  APP_KAMAL_PROXY_SERVICE,
  additionsPath,
  appDir,
  appProxyAlias,
  appProxyUpstream,
  basicAuthSiteFor,
  caddyAdditionsFile,
  caddyDnsModule,
  canClose,
  copyProxyUpstreams,
  EDGE_PROJECT,
  type EdgeProxy,
  edgeProxy,
  ipv6Edge,
  KAMAL_PROXY_MEMORY_MB,
  kamalProxyBase,
  type LocalhostSite,
  loadBalancerPolicy,
  originTokenContainerPath,
  renderCaddyDnsDockerfile,
  renderEdgeCompose,
  type SharedOriginHeader,
} from "../edge";
import type { EdgeAddressHeader } from "../edge/client-address";
import { localhostSite } from "../edge/localhost";
import { type NginxSite, nginxAdditionsFile, nginxSite } from "../edge/nginx";
import {
  OPENLITESPEED_SITE_FILES,
  type OpenLiteSpeedSite,
  openlitespeedAdditionsFile,
  openlitespeedSite,
} from "../edge/openlitespeed";
import { elixirReadOnly, elixirTmpfs } from "../elixir/server";
import { jsRuntimeEnvironment, jsRuntimeSecurity } from "../js/server";
import { loadBalancerPrivateBind, managedLoadBalancerActive } from "../load-balancer";
import { phpTmpfs } from "../php/server";
import {
  originCertificateFolder,
  trustsCompactEdgeRealIp,
  usesSharedOriginHeader,
  webOnlyFromCloudflare,
} from "../predicates";
import { notOnServer, wrongTarget } from "../providers";
import { appStopGraceSeconds, pythonRuntimeEnvironment, pythonTmpfs } from "../python/server";
import { imageEnvironment } from "../railpack-laravel";
import { rubyRuntimeEnvironment, rubyTmpfs } from "../ruby/server";
import { runtimeDir } from "../runtime-dir";
import { STORAGE_EDGE_NETWORK } from "../storage/compose";
import { CONNECTOR_MEMORY_MB, CONNECTOR_METRICS, tunnelMode } from "../tunnel";
import type { RenderContext, RenderedFile } from "../types";
import { createdFiles } from "../workflow/created";
import {
  hasCronJobs,
  hasReleaseDbEnv,
  hasWorkerDbEnv,
  planFilePath,
  RELEASE_DB_ENV,
  WORKER_DB_ENV,
} from "../workflow/shared";
import { agentFiles, agentServices, checkServerAgent } from "./agent";
import { CANARY_FRONT_SERVICE, canaryFrontService, usesCanaryFront } from "./canary-front";
import { renderCompanions } from "./companions";
import {
  appCapAdd,
  appVolumes,
  containerTuning,
  crontab,
  extraServer,
  garageFolder,
  memoryLimit,
  oneOffStart,
  renderProcesses,
  renderServices,
  SERVER_CRONTAB,
  STACK_CRONTAB,
} from "./components";
import { composeEnvironmentMap } from "./compose-environment";
import { cryptVolumeDevice, cryptVolumeName } from "./crypt-paths";
import { APP_IMAGE_REF, type EncryptedFileVolume, encryptedFileVolumes } from "./encrypted-files";
import {
  checkGameServerAgent,
  gameAgentAppNetworks,
  gameAgentAppVolumes,
  gameAgentBoundsHash,
  gameAgentServices,
  gameAgentWorkerVolumes,
  gameConsoleOf,
  renderGameAgentFiles,
} from "./game-agent";
import {
  APP_COPY_HEALTH_GATE_CONTAINER_PORT,
  APP_COPY_HEALTH_GATE_PORT,
  balancerCheck,
  HEALTH_GATE_CONTAINER_DIR,
  HEALTH_GATE_DIR_REL,
  HEALTH_GATE_MEMORY_MB,
  healthGatePerlScript,
  kamalProxyWithGateBase,
  trafficCheckPerlScript,
} from "./health-gate";
import { appHealthcheck } from "./healthcheck";
import { servicesRunningOn } from "./move";
import {
  adminPageOlsVhost,
  adminPageUpstream,
  hasPublicNativeAdminPage,
  pagePorts,
  publishablePrivateAddress,
} from "./network";
import { publicPortNetwork } from "./public-network";

export {
  CANARY_FRONT_MEMORY_MB,
  CANARY_FRONT_SERVICE,
  mayHaveCanaryFront,
  usesCanaryFront,
} from "./canary-front";
export { cloudProcesses } from "./cloud-processes";
export {
  APP_URL_VARIABLE,
  CRON_ROUTE_MEMORY_MB,
  callsHttpsWith,
  callsRoutesWith,
  checkAdminPagePorts,
  cronMemoryMb,
  FILES_VOLUME,
  hostSettingsServices,
  imageStart,
  jobStart,
  migratedPostgresMounts,
  publishedOnNetwork,
  SQLITE_VOLUME,
  serverDataFolder,
  sqliteVolumeOwner,
} from "./components";
export { composeEnvironmentMap, composeEnvironmentNames } from "./compose-environment";
export {
  CRYPT_DIR,
  CRYPT_FILE_DIR,
  CRYPT_LOG,
  CRYPT_MARKER_FILE,
  CRYPT_MOVE_FILE,
  CRYPT_TMPFILES_LINE,
  cryptDrillDir,
  cryptMountPoint,
  cryptUnlockedMarker,
  cryptVolumeDevice,
  cryptVolumeName,
  HEADER_SCRIPT,
  UNLOCK_SCRIPT,
  UNLOCKED_DIR,
} from "./crypt-paths";
export {
  DATA_DIR,
  dataRoot,
  drillDataHostMount,
  drillDataRoot,
  postgresDataFolder,
} from "./data-root";
export {
  APP_COPY_HEALTH_GATE_CONTAINER_PORT,
  APP_COPY_HEALTH_GATE_PORT,
  balancerCheck,
  HEALTH_GATE_CONTAINER_DIR,
  HEALTH_GATE_CONTAINER_OUT_FILE,
  HEALTH_GATE_DIR_REL,
  HEALTH_GATE_MEMORY_MB,
  HEALTH_GATE_OUT_FILE_REL,
  healthGatePerlScript,
  kamalProxyWithGateBase,
  LB_HEALTH_CHECK_RETRIES,
  usesProviderBalancerGate,
} from "./health-gate";

import {
  type CaddySite,
  caddySite,
  cloudflaredService,
  composeLiteral,
  hardened,
  originTlsDir,
  releaseNote,
} from "./services";

export {
  adminPageUpstream,
  hasPublicNativeAdminPage,
  type PublishedPage,
  publishedPages,
} from "./network";
export { shellQuote } from "./services";

/** The app's Compose project on this computer: `opscrew-<app>`, apart from the user's own. */
export function localComposeProject(plan: Pick<DeployPlan, "app">): string {
  return `opscrew-${plan.app.name}`;
}

/**
 * What the app's site and its deploy need from provision besides the plan, in addition to the
 * {@link RenderContext}. Never a secret: the origin certificate's key reaches the server only as a
 * deploy secret or a Portainer stack variable.
 */
export interface RuntimeContext extends RenderContext {
  /**
   * Non-secret target SSH host and `known_hosts` lines pinned directly into pipeline files on
   * platforms where run-time variables can override deployment variables (Bitbucket Cloud, 062).
   */
  pinnedTarget?: { host: string; knownHosts: string } | undefined;
  /**
   * The app's proxied hostnames that have a Cloudflare origin certificate: the server's proxy
   * serves it for them and requires the client certificate Cloudflare sends for the app. Absent
   * without origin TLS (DNS-only hostnames, a token without the certificate permissions); ignored
   * behind a Cloudflare Tunnel, where the server has no public origin, and in a stack behind the
   * user's own proxy.
   */
  originTls?: { hostnames: readonly string[] } | undefined;
  /**
   * The app has its own additions for the plan's proxy (`additionsPath`: the first app's
   * `opscrew/proxy/additions.caddy`, `.nginx` or `.openlitespeed`), which its site includes.
   */
  additions?: boolean | undefined;
  /** The app's additions for nginx send `X-Real-IP` themselves (`nginxSendsHeader`). */
  additionsRealIp?: boolean | undefined;
  /**
   * The localhost target: the app's hostname on this computer, which its site serves with the leaf
   * certificate of OpsCrew's local CA. Required there; origin TLS, the ACME email and Cloudflare's
   * addresses do not apply.
   */
  localhost?: LocalhostSite | undefined;
  /**
   * A preview's site (Caddy) on the server of the preview environment `app`: its hostnames are
   * served with that environment's Origin CA certificate from `/srv/edge/tls/<app>`, without a
   * client certificate (the preview server's web ports accept only Cloudflare), and every
   * response carries `X-Robots-Tag: noindex`.
   */
  preview?: { app: string } | undefined;
}

/** What the app's site files read from the {@link RuntimeContext}. */
export type SiteContext = Pick<
  RuntimeContext,
  | "acmeEmail"
  | "originTls"
  | "additions"
  | "additionsRealIp"
  | "localhost"
  | "cloudflareRanges"
  | "edgeRanges"
  | "preview"
  | "loadBalancerStage"
>;

/** A Portainer target's stack holds both files: reaching these renderers with one is a bug. */
function notForPortainer(): OpsCrewError {
  return wrongTarget(
    "An app in your existing Portainer has no server Compose file or Caddyfile: OpsCrew writes its Portainer stack (opscrew/runtime/compose.yaml) instead.",
  );
}

/** Hostnames Caddy serves; empty when the plan has no domain yet. */
export function siteHosts(plan: DeployPlan): string[] {
  const domain = plan.dns.domain;
  if (!domain) return [];
  return plan.dns.www ? [domain, `www.${domain}`] : [domain];
}

/** kamal-proxy with the listener that answers the load balancer's check beside it ({@link balancerCheck}). */
function checkedKamalProxy(plan: DeployPlan, check: "own" | "traffic") {
  const healthPath = webProcessOf(plan)?.healthPath ?? "/health";
  return kamalProxyWithGateBase(
    check === "own"
      ? healthGatePerlScript({
          healthPath,
          // What the balancer sends goes through the front, so its check does too (126, D6).
          ...(usesCanaryFront(plan) ? { upstreamHost: CANARY_FRONT_SERVICE } : {}),
        })
      : trafficCheckPerlScript({ healthPath, host: siteHosts(plan)[0] ?? "localhost" }),
  );
}

/**
 * `<runtimeDir>/compose.yaml`, the app's own Compose project on the server (`/srv/apps/<app>`,
 * project `<app>`): the app, its workers and cron, and the plan's services on the app's server
 * (see {@link renderServices}; those placed on an extra server are in its own file,
 * {@link renderServerCompose}), on the app's internal network. The app's web service also joins the
 * shared edge's network, where kamal-proxy switches between its copies; the edge's Caddy and
 * kamal-proxy are not in this file ({@link renderEdgeCompose}). The app has no container name and
 * no host port, so a second copy can start next to it. Every container of the app's image has the
 * memory limit its plan entry gives (`app.memoryMb` for the app and the release command; cron's
 * from `cronMemoryMb`),
 * on SQLite the volume `sqlite` on the database's folder, and with a kept folder the volume `files`
 * on it ({@link appVolumes}).
 * On this computer (the localhost target) the project is `opscrew-<app>`, apart from any Compose
 * project of the user's own, the services keep their data in its named volumes, their settings
 * files and the crontab are inline configs, and the app's images are pulled only when this computer
 * does not have them (`pull_policy: missing`): an image built here is never pulled, since no
 * registry has it, and the image GitHub Actions built is pulled by its digest the first time.
 * Throws for a Portainer target, whose stack `renderPortainerStack` renders.
 * With `o.seed` (a preview's seed command) a `seed` service like `release` runs it, also only
 * through `docker compose run seed`.
 * With `o.serverAgent: "on"` it also runs OpsCrew's agent and its read-only Docker proxy
 * ({@link agentServices}), which report `o.opscrewVersion`; either value refuses a target or a
 * plan the agent can't run with ({@link checkServerAgent}).
 * @throws OpsCrewError `INVALID_INPUT` for a service OpsCrew cannot run as planned, or a SQLite
 * or kept folder in an image whose app folder OpsCrew does not know.
 */
/** The mounts of {@link encryptedFileVolumes} from the set of the version `image`; `{}` without any. */
function versionVolumes(volumes: unknown, image: string): { volumes?: unknown[] } {
  if (!Array.isArray(volumes) || volumes.every((volume) => typeof volume === "string")) return {};
  return {
    volumes: (volumes as (string | EncryptedFileVolume)[]).map((volume) =>
      typeof volume === "string"
        ? volume
        : {
            ...structuredClone(volume),
            source: volume.source.replace(APP_IMAGE_REF, () => image),
          },
    ),
  };
}

/** Derives the Compose `canary` profile service from `app` with its own image and deep-cloned `depends_on`. */
function canaryServiceOf(
  app: Record<string, unknown>,
  canaryImage: string,
): Record<string, unknown> {
  const { pull_policy: _pull, depends_on: dependsOn, ...rest } = app;
  const clonedDependsOn =
    dependsOn !== undefined && typeof dependsOn === "object"
      ? Object.fromEntries(
          Object.entries(dependsOn as Record<string, Record<string, unknown>>).map(([k, v]) => [
            k,
            { ...v },
          ]),
        )
      : undefined;
  return {
    ...rest,
    ...versionVolumes(rest.volumes, canaryImage),
    image: canaryImage,
    profiles: ["canary"],
    ...(clonedDependsOn !== undefined ? { depends_on: clonedDependsOn } : {}),
  };
}

export function renderCompose(
  plan: DeployPlan,
  o: {
    seed?: string;
    /** Internal override for restore drills of encrypted apps: host root for service binds. */
    dataRoot?: string;
    /** Internal override for restore drills of encrypted apps: host root for named-volume binds. */
    volumesRoot?: string;
  } & Partial<Pick<RenderContext, "serverAgent" | "opscrewVersion" | "loadBalancerStage">> = {},
): RenderedFile {
  checkServerAgent(plan, o.serverAgent);
  checkGameServerAgent(plan);
  if (plan.target.provider === "portainer") throw notForPortainer();
  if (isServerlessTarget(plan.target)) throw notOnServer(plan.target.provider, "Compose file");
  const local = plan.target.provider === "localhost";
  const native = linuxGsmOf(plan) !== undefined;
  if (
    native &&
    (plan.app.releaseCommand ||
      hasCronJobs(plan) ||
      plan.processes.workers.some((w) => w.enabled) ||
      o.seed !== undefined)
  ) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "Bare-metal LinuxGSM has no app image for workers, cron jobs, a release command or a preview seed.",
      { hint: "Remove the image-based processes or select the Docker game runtime." },
    );
  }
  // No registry has an image built on this computer, or one its user releases (feature 123).
  const released = releasedByUser(plan);
  const pull = local || released ? { pull_policy: "missing" } : {};
  const boundsHash = gameAgentBoundsHash(plan);
  const header = [
    `# Generated by OpsCrew from ${planFilePath(plan)}; \`opscrew provision\` regenerates it.`,
    native
      ? "# LinuxGSM runs under systemd. Only separate supporting services belong in this file."
      : local
        ? "# The local deploy copies it to the app's folder on this computer."
        : `# ${released ? "A release" : "The deploy workflow"} copies it to ${appDir(plan)} on the server.`,
    ...(plan.app.releaseCommand === undefined ? [] : [releaseNote(plan)]),
    ...(o.seed === undefined
      ? []
      : [
          `# \`seed\` runs environment.previews.seed from ${planFilePath(plan)} once, after a preview's first start.`,
        ]),
    ...(boundsHash === undefined
      ? []
      : [
          `# Game-server standing approval bounds SHA-256: ${boundsHash} (ADR 0043 D1; any change requires a new hash-approved plan).`,
        ]),
  ].join("\n");
  const image = APP_IMAGE_REF;
  const canaryImage =
    "${CANARY_IMAGE:-${APP_IMAGE:?APP_IMAGE is not set; deploy with the OpsCrew workflow}}";
  const healthcheck = appHealthcheck(plan);
  const backing = renderServices(plan, { kind: "server" }, APP_SERVER, {
    dataRoot: o.dataRoot,
  });
  // `files`: the env files a container reads after app.env (the release's own with logins, the
  // workers' own beside a pooler).
  const web = native ? undefined : webProcessOf(plan);
  const envMap = composeEnvironmentMap(plan);
  const environment = (files: readonly string[] = []) => ({
    env_file: ["app.env", ...files],
    ...(Object.keys(envMap).length > 0 ? { environment: { ...envMap } } : {}),
  });
  const publicNetwork = publicPortNetwork(plan);
  const publicPorts = publicPortsOf(plan);
  const ports = [
    ...publicPorts.map(
      (entry) => `${entry.port}:${entry.containerPort ?? entry.port}/${entry.protocol}`,
    ),
    ...pagePorts(plan, "app"),
  ];
  // B1: keep `app` strictly off `opscrew-edge`; Docker public admin pages route through the app's
  // own `app-proxy` (kamal-proxy), preserving feature 049 container isolation.
  const anyDockerPublicPage = publicAdminPortsOf(plan).some(
    (page) => !isNativeGamePage(plan, page),
  );
  const needsAppProxy = web !== undefined || anyDockerPublicPage;
  const app: Record<string, unknown> = {
    image,
    ...pull,
    restart: "unless-stopped",
    ...(ports.length > 0 ? { ports } : {}),
    ...(gameConsoleOf(plan) === "attach" ? { stdin_open: true } : {}),
    ...environment(),
    ...appVolumes(plan, gameAgentAppVolumes(plan)),
    ...(healthcheck === undefined ? {} : { healthcheck }),
    ...phpTmpfs(plan),
    ...pythonTmpfs(plan),
    ...rubyTmpfs(plan),
    ...elixirReadOnly(plan),
    ...elixirTmpfs(plan),
    ...compiledRuntimeSecurity(plan),
    ...jsRuntimeSecurity(plan),
    // Docker waits this long after SIGTERM: the drain, plus time to finish shutting down.
    stop_grace_period: `${appStopGraceSeconds(plan)}s`,
    ...memoryLimit(plan.app.memoryMb),
    ...hardened({ noCapabilities: true, internal: true }),
    ...gameAgentAppNetworks(plan),
    ...(publicPorts.length > 0 && publicNetwork !== undefined
      ? { networks: [...(gameAgentAppNetworks(plan).networks ?? ["internal"]), publicNetwork] }
      : {}),
    ...appCapAdd(plan),
    ...containerTuning(plan, "app"),
    ...(Object.keys(backing.dependsOn).length > 0 ? { depends_on: backing.dependsOn } : {}),
  };
  const lbBind = loadBalancerPrivateBind(plan, APP_SERVER, o.loadBalancerStage);
  const check = lbBind === undefined ? undefined : balancerCheck(plan);
  const fronted = lbBind !== undefined && usesCanaryFront(plan);
  const lbPorts =
    lbBind === undefined
      ? []
      : [
          ...(fronted ? [] : [`${lbBind.bindAddress}:${lbBind.port}:80`]),
          ...(check === "own"
            ? [
                `${lbBind.bindAddress}:${APP_COPY_HEALTH_GATE_PORT}:${APP_COPY_HEALTH_GATE_CONTAINER_PORT}`,
              ]
            : []),
        ];
  const kamalProxy: Record<string, unknown> = {
    ...(check === undefined ? kamalProxyBase() : checkedKamalProxy(plan, check)),
    ...(lbPorts.length === 0 ? {} : { ports: lbPorts }),
    volumes: [
      "kamal-proxy-config:/home/kamal-proxy/.config/kamal-proxy",
      ...(check !== undefined ? [`./${HEALTH_GATE_DIR_REL}:${HEALTH_GATE_CONTAINER_DIR}:ro`] : []),
    ],
    ...memoryLimit(check === undefined ? KAMAL_PROXY_MEMORY_MB : HEALTH_GATE_MEMORY_MB),
    ...hardened({ noCapabilities: true }),
    networks: {
      internal: {},
      [EDGE_PROJECT]: { aliases: [appProxyAlias(plan.app.name)] },
    },
  };
  const withCanary = !local && web !== undefined && canaryEnabled(plan);
  const services: Record<string, unknown> = {
    ...(native ? {} : { app }),
    ...(withCanary ? { canary: canaryServiceOf(app, canaryImage) } : {}),
    ...(needsAppProxy ? { [APP_KAMAL_PROXY_SERVICE]: kamalProxy } : {}),
    ...(fronted ? { [CANARY_FRONT_SERVICE]: canaryFrontService(lbBind, kamalProxy) } : {}),
  };
  // A one-off container of the app's image, environment and network running `command`; only
  // `docker compose run <name>` starts it (the deploy runs `release` before the app is replaced).
  const oneOff = (name: string, command: string, files: readonly string[] = []) => ({
    image,
    ...pull,
    profiles: [name],
    ...environment(files),
    ...appVolumes(plan),
    ...elixirReadOnly(plan),
    ...elixirTmpfs(plan),
    ...jsRuntimeSecurity(plan),
    ...oneOffStart(plan, command),
    ...memoryLimit(plan.app.memoryMb),
    ...hardened({ noCapabilities: true, internal: true }),
  });
  const release = plan.app.releaseCommand;
  // With a PostgreSQL's own logins, the release (migrations) logs in as its owner (047).
  const releaseFiles = hasReleaseDbEnv(plan) ? [RELEASE_DB_ENV.file] : [];
  if (release !== undefined) services.release = oneOff("release", release, releaseFiles);
  if (o.seed !== undefined) services.seed = oneOff("seed", o.seed);
  const companions = renderCompanions(plan, {
    kind: "server",
    backingDependsOn: backing.dependsOn,
    publicNetwork,
  });
  Object.assign(
    services,
    renderProcesses(plan, {
      image,
      pull,
      environment: (process) =>
        environment(process === "worker" && hasWorkerDbEnv(plan) ? [WORKER_DB_ENV.file] : []),
      dependsOn: backing.dependsOn,
      crontab: local ? { configs: [STACK_CRONTAB] } : { volumes: [SERVER_CRONTAB.mount] },
      workerVolumes: gameAgentWorkerVolumes(plan),
    }),
    companions.services,
    backing.services,
  );

  const configs = {
    ...backing.configs,
    ...(local && hasCronJobs(plan)
      ? { [STACK_CRONTAB.source]: { content: composeLiteral(crontab(plan)) } }
      : {}),
  };
  const dataVolumes = new Set([...backing.volumes, ...companions.volumes]);
  const volumeOptions = (volume: string): object => {
    if (plan.dataEncryption === undefined || !dataVolumes.has(volume)) return {};
    const device =
      o.volumesRoot !== undefined
        ? `${o.volumesRoot}/${volume}`
        : cryptVolumeDevice(plan.app.name, volume);
    return {
      ...(o.volumesRoot === undefined ? { name: cryptVolumeName(plan.app.name, volume) } : {}),
      driver: "local",
      driver_opts: {
        type: "none",
        o: "bind",
        device,
      },
    };
  };
  const volumes: Record<string, object> = Object.fromEntries(
    [
      ...(needsAppProxy ? ["kamal-proxy-config"] : []),
      ...backing.volumes,
      ...companions.volumes,
    ].map((volume) => [volume, volumeOptions(volume)]),
  );
  const networks: Record<string, object> = {
    internal: {},
    ...(needsAppProxy ? { [EDGE_PROJECT]: { external: true } } : {}),
    ...(publicNetwork !== undefined ? { [publicNetwork]: { external: true } } : {}),
  };
  if (o.serverAgent === "on") {
    if (o.opscrewVersion === undefined) {
      throw new OpsCrewError(
        "INTERNAL",
        "OpsCrew's agent needs the version of OpsCrew that installs it.",
      );
    }
    const agent = agentServices(plan, o.opscrewVersion);
    Object.assign(services, agent.services);
    Object.assign(networks, agent.networks);
    Object.assign(volumes, agent.volumes);
  }
  if (!native && gameServerAgentOf(plan) !== undefined) {
    const gameAgent = gameAgentServices(plan, o.opscrewVersion, image);
    Object.assign(services, gameAgent.services);
    Object.assign(networks, gameAgent.networks);
    Object.assign(volumes, gameAgent.volumes);
  }
  const document = {
    name: local ? localComposeProject(plan) : plan.app.name,
    services,
    networks,
    ...(Object.keys(volumes).length > 0 ? { volumes } : {}),
    ...(Object.keys(configs).length > 0 ? { configs } : {}),
  };
  return {
    path: `${runtimeDir(plan)}/compose.yaml`,
    content: `${header}\n${stringify(document, { lineWidth: 0 })}`,
    kind: "runtime",
  };
}

/** Where {@link renderServerCompose} writes the Compose file of the extra server `name`. */
export function serverComposePath(plan: DeployPlan, name: string): string {
  return `${runtimeDir(plan)}/servers/${name}/compose.yaml`;
}

/**
 * `<runtimeDir>/servers/<name>/compose.yaml`, the app's Compose project (`<app>`) on its extra
 * server `name`: only the services placed there, and a moving service's old copy until its switch
 * ({@link renderServices}), each published on that
 * server's private address only, on the project's internal network, with the one-shot `sysctl`
 * container when an engine there needs a host kernel setting on a server OpsCrew created. No edge,
 * app, workers or cron: they stay on the app's server. The deploy copies it to `/srv/apps/<app>`
 * on that server, beside its services' env files and settings files (`services/<service>/`, which
 * {@link renderRuntimeFiles} renders). On the storage server (076), Garage's volume is bound to
 * `<root>/<app>/garage` and Garage joins the storage edge's external network `opscrew-storage`.
 * @throws Error when the plan has no extra server `name`.
 * @throws OpsCrewError `INVALID_INPUT` for a service OpsCrew cannot run as planned.
 */
export function renderServerCompose(
  plan: DeployPlan,
  name: string,
  o: Partial<Pick<RenderContext, "loadBalancerStage">> = {},
): RenderedFile {
  // Refuses a name that isn't one of the plan's extra servers, such as `app`.
  extraServer(plan, name);
  const wgIp = publishablePrivateAddress(plan, name);
  const rendered = renderServices(plan, { kind: "server" }, name);
  const isWebCopy = plan.app.servers?.includes(name) ?? false;
  const hasWorkers = plan.processes.workers.some(
    (worker) => worker.enabled && (worker.servers?.includes(name) ?? false),
  );
  const image = APP_IMAGE_REF;
  const canaryImage =
    "${CANARY_IMAGE:-${APP_IMAGE:?APP_IMAGE is not set; deploy with the OpsCrew workflow}}";
  const web = webProcessOf(plan);
  const runtimeEnv = {
    ...pythonRuntimeEnvironment(plan),
    ...rubyRuntimeEnvironment(plan),
    ...compiledRuntimeEnvironment(plan),
    ...jsRuntimeEnvironment(plan),
  };
  const envMap =
    web !== undefined
      ? { PORT: String(web.port), ...imageEnvironment(plan), ...runtimeEnv }
      : { ...imageEnvironment(plan), ...runtimeEnv };
  const environment = (files: readonly string[] = []) => ({
    env_file: ["app.env", ...files],
    ...(Object.keys(envMap).length > 0 ? { environment: { ...envMap } } : {}),
  });
  const services: Record<string, unknown> = {};
  const volumes = [...rendered.volumes];
  if (isWebCopy && web !== undefined) {
    const healthcheck = appHealthcheck(plan);
    const files = encryptedFileVolumes(plan);
    services.app = {
      image,
      restart: "unless-stopped",
      ...environment(),
      ...(files.length > 0 ? { volumes: files } : {}),
      ...(healthcheck === undefined ? {} : { healthcheck }),
      ...phpTmpfs(plan),
      ...pythonTmpfs(plan),
      ...rubyTmpfs(plan),
      ...elixirReadOnly(plan),
      ...elixirTmpfs(plan),
      ...compiledRuntimeSecurity(plan),
      ...jsRuntimeSecurity(plan),
      stop_grace_period: `${appStopGraceSeconds(plan)}s`,
      ...memoryLimit(plan.app.memoryMb),
      ...hardened({ noCapabilities: true, internal: true }),
      ...appCapAdd(plan),
      ...containerTuning(plan, "app"),
      ...(Object.keys(rendered.dependsOn).length > 0
        ? { depends_on: { ...rendered.dependsOn } }
        : {}),
    };
    if (canaryEnabled(plan)) {
      services.canary = canaryServiceOf(services.app as Record<string, unknown>, canaryImage);
    }
    const lbBind = loadBalancerPrivateBind(plan, name, o.loadBalancerStage);
    const check = lbBind === undefined ? undefined : balancerCheck(plan);
    const fronted = lbBind !== undefined && usesCanaryFront(plan);
    const proxyPorts = [
      ...(wgIp !== undefined ? [`${wgIp}:${APP_COPY_PROXY_PORT}:80`] : []),
      ...(lbBind === undefined || fronted ? [] : [`${lbBind.bindAddress}:${lbBind.port}:80`]),
      ...(lbBind !== undefined && check === "own"
        ? [
            `${lbBind.bindAddress}:${APP_COPY_HEALTH_GATE_PORT}:${APP_COPY_HEALTH_GATE_CONTAINER_PORT}`,
          ]
        : []),
    ];
    const kamalProxy = {
      ...(check === undefined ? kamalProxyBase() : checkedKamalProxy(plan, check)),
      ...(proxyPorts.length > 0 ? { ports: proxyPorts } : {}),
      volumes: [
        "kamal-proxy-config:/home/kamal-proxy/.config/kamal-proxy",
        ...(check !== undefined
          ? [`./${HEALTH_GATE_DIR_REL}:${HEALTH_GATE_CONTAINER_DIR}:ro`]
          : []),
      ],
      ...memoryLimit(check === undefined ? KAMAL_PROXY_MEMORY_MB : HEALTH_GATE_MEMORY_MB),
      ...hardened({ noCapabilities: true, internal: true }),
    };
    services[APP_KAMAL_PROXY_SERVICE] = kamalProxy;
    if (fronted) services[CANARY_FRONT_SERVICE] = canaryFrontService(lbBind, kamalProxy);
    volumes.unshift("kamal-proxy-config");
  }
  if (hasWorkers) {
    Object.assign(
      services,
      renderProcesses(
        plan,
        {
          image,
          environment: (process) =>
            environment(process === "worker" && hasWorkerDbEnv(plan) ? [WORKER_DB_ENV.file] : []),
          dependsOn: rendered.dependsOn,
          crontab: { volumes: [SERVER_CRONTAB.mount] },
        },
        name,
      ),
    );
  }
  Object.assign(services, rendered.services);
  // The storage server (076) runs Garage alone: it joins the storage edge's network, where Caddy
  // reaches it, and its volume is bound to `<root>/<app>/garage`, which Docker never creates, so
  // Garage can't start while the volume is missing.
  const garageDir = garageFolder(plan, name);
  for (const service of garageDir === undefined ? [] : servicesRunningOn(plan, name)) {
    const garage = services[service.name] as { networks: string[] };
    services[service.name] = { ...garage, networks: [...garage.networks, STORAGE_EDGE_NETWORK] };
  }
  const volume = () =>
    garageDir === undefined
      ? {}
      : { driver: "local", driver_opts: { type: "none", o: "bind", device: garageDir } };
  const roleDesc =
    isWebCopy || hasWorkers
      ? "the app's copies and services placed there"
      : "the app's services placed there";
  const header = [
    `# Generated by OpsCrew from ${planFilePath(plan)}; \`opscrew provision\` regenerates it.`,
    `# The deploy workflow copies it to ${appDir(plan)} on the server ${name}: ${roleDesc},`,
    `# each published only on the server's private address ${wgIp}.`,
  ].join("\n");
  const document = {
    name: plan.app.name,
    services,
    networks: {
      internal: {},
      ...(garageDir === undefined ? {} : { [STORAGE_EDGE_NETWORK]: { external: true } }),
    },
    ...(volumes.length > 0
      ? { volumes: Object.fromEntries(volumes.map((key) => [key, volume()])) }
      : {}),
  };
  return {
    path: serverComposePath(plan, name),
    content: `${header}\n${stringify(document, { lineWidth: 0 })}`,
    kind: "runtime",
  };
}

/**
 * The server's runtime files besides `compose.yaml` and the app's site file, all in
 * {@link runtimeDir}: each service's settings files in `services/<name>/` (MySQL's `my.cnf`,
 * `rabbitmq.conf`, `nats.conf`, `garage.toml`), also of the services on extra servers, with an
 * enabled cron job `crontab`, and the shared edge's `edge/compose.yaml` ({@link renderEdgeCompose},
 * which trusts `ctx.cloudflareRanges` on Caddy). None holds a secret. On this computer only the
 * edge's: the others are inline in the app's Compose file. With `ctx.serverAgent: "on"`, also
 * OpsCrew's agent's `agent/agent.mjs` and `agent/Caddyfile` ({@link agentFiles}). With a pool
 * (feature 100), also what its created servers run, in `created/` ({@link createdFiles}). Throws for a
 * Portainer target, whose stack holds them inline.
 * @throws OpsCrewError `INVALID_INPUT` for a service OpsCrew cannot run as planned, a cron route
 * the image cannot call, or the agent where it can't run ({@link checkServerAgent}).
 */
export function renderRuntimeFiles(
  plan: DeployPlan,
  ctx: Pick<RuntimeContext, "cloudflareRanges" | "edgeRanges" | "serverAgent"> = {},
): RenderedFile[] {
  checkServerAgent(plan, ctx.serverAgent);
  if (plan.target.provider === "portainer") throw notForPortainer();
  const path = `${runtimeDir(plan)}/${SERVER_CRONTAB.file}`;
  const servers = [APP_SERVER, ...(plan.servers ?? []).map((server) => server.name)];
  const native = linuxGsmOf(plan) !== undefined;
  const web = !native && webProcessOf(plan) !== undefined;
  const needsEdge = web || hasPublicAdminPorts(plan);
  const dnsModule = needsEdge ? caddyDnsModule(plan) : undefined;
  return [
    ...servers.flatMap((server) => renderServices(plan, { kind: "server" }, server).files),
    ...(hasCronJobs(plan) && plan.target.provider !== "localhost"
      ? [{ path, content: crontab(plan), kind: "runtime" as const }]
      : []),
    ...(needsEdge
      ? [
          renderEdgeCompose(plan, ctx.edgeRanges ?? ctx.cloudflareRanges),
          ...(dnsModule !== undefined
            ? [
                {
                  path: `${runtimeDir(plan)}/edge/Dockerfile.caddy`,
                  content: renderCaddyDnsDockerfile(dnsModule),
                  kind: "runtime" as const,
                },
              ]
            : []),
        ]
      : []),
    ...(ctx.serverAgent === "on" ? agentFiles(plan) : []),
    ...(!native && gameServerAgentOf(plan) !== undefined ? renderGameAgentFiles(plan) : []),
    ...createdFiles(plan),
  ];
}

/**
 * The hostnames the edge's proxy redirects to the domain over HTTPS: `www.<domain>` (kamal-proxy
 * gets only the domain).
 */
function redirectedHosts(plan: DeployPlan): string[] {
  return siteHosts(plan).slice(1);
}

/**
 * `ctx.cloudflareRanges` when a compact-CIDR edge proxy serves the app's hostnames and reaches the
 * server directly (not through a tunnel): the ranges whose real-IP header the app's site trusts.
 * Returns `undefined` for `dynamic-ips` edges (Bunny.net, Gcore) so `realIpHeader` is never
 * trusted before the shared origin-verification header check.
 */
function realIpRanges(plan: DeployPlan, ctx: SiteContext): readonly string[] | undefined {
  if (!trustsCompactEdgeRealIp(plan) || tunnelMode(plan)) return undefined;
  const ranges = ctx.edgeRanges ?? ctx.cloudflareRanges;
  if (ranges === undefined) return undefined;
  return ranges.length > 0 ? ranges : undefined;
}

/**
 * True when the server's web ports surely accept only Cloudflare. Not on a server OpsCrew created for
 * another app (`target.shares`): its firewall is that app's, whose plan may let everyone in.
 */
function onlyCloudflareReaches(plan: DeployPlan): boolean {
  const shared = plan.target.provider === "own" && plan.target.shares !== undefined;
  return !shared && webOnlyFromCloudflare(plan);
}

/**
 * The own client-address header of the edge provider in front of the app, from the ranges the app's
 * site trusts. Without ranges where {@link onlyCloudflareReaches} the server: visitors over
 * IPv6 can then still arrive from an address of Docker's. None behind a tunnel, where the site
 * itself knows the connector's (`TUNNEL_ADDRESS_HEADER`).
 */
function edgeAddressHeader(plan: DeployPlan, ctx: SiteContext): EdgeAddressHeader | undefined {
  const edgeId = activeEdgeProvider(plan);
  if (edgeId === undefined || tunnelMode(plan)) return undefined;
  const name = edgeProvider(edgeId).capabilities.realIpHeader;
  if (onlyCloudflareReaches(plan)) return { name };
  const ranges = realIpRanges(plan, ctx);
  return ranges === undefined ? undefined : { name, ranges };
}

/**
 * True when visitors reach the app's site with no edge provider or tunnel in front of it: a
 * provider's header there is whatever the visitor wrote, also in a request that comes from that
 * provider's addresses.
 */
function noEdge(plan: DeployPlan): boolean {
  return !tunnelMode(plan) && !trustsCompactEdgeRealIp(plan) && !usesSharedOriginHeader(plan);
}

/** Origin-verification header enforced by Caddy on AWS `ec2-compose` behind CloudFront (T3415). */
export const AWS_CLOUDFRONT_ORIGIN_HEADER = "X-OpsCrew-Origin-Verify";

/** Shared-header origin protection metadata for `plan` on `proxy`, or `undefined` otherwise. */
function sharedOriginHeaderFor(plan: DeployPlan, proxy: EdgeProxy): SharedOriginHeader | undefined {
  if (hasCloudFront(plan.target)) {
    return {
      headerName: AWS_CLOUDFRONT_ORIGIN_HEADER,
      realIpHeader: "CloudFront-Viewer-Address",
      file: originTokenContainerPath(proxy, plan.app.name),
    };
  }
  if (!usesSharedOriginHeader(plan) || tunnelMode(plan)) return undefined;
  const edgeId = activeEdgeProvider(plan);
  if (edgeId === undefined) return undefined;
  const edge = edgeProvider(edgeId);
  if (edge.capabilities.originAuthHeader === undefined) return undefined;
  return {
    headerName: edge.capabilities.originAuthHeader,
    realIpHeader: edge.capabilities.realIpHeader,
    file: originTokenContainerPath(proxy, plan.app.name),
  };
}

/**
 * The origin certificate of the app's Caddy site: for a preview (`ctx.preview`) every hostname with
 * its environment's, without a client certificate; behind an edge that proves
 * itself with a header, every hostname with the certificate {@link originCertificateFolder} names
 * (#599, #607); else the hostnames of `ctx.originTls` with the app's own.
 */
function siteOrigin(plan: DeployPlan, ctx: SiteContext): CaddySite["origin"] {
  if (ctx.preview !== undefined) {
    return { hostnames: siteHosts(plan), dir: originTlsDir(ctx.preview.app), clientAuth: false };
  }
  const folder = originCertificateFolder(plan);
  if (folder !== undefined) {
    return { hostnames: siteHosts(plan), dir: originTlsDir(folder), clientAuth: false };
  }
  if (ctx.originTls === undefined) return undefined;
  return { hostnames: ctx.originTls.hostnames, dir: originTlsDir(plan.app.name) };
}

/**
 * `<runtimeDir>/edge/sites/<app>.caddy`, the app's site on the shared edge's Caddy (the deploy
 * copies it to `/srv/edge/sites`): the app's hostnames with TLS, compression and security headers,
 * proxied to the edge's kamal-proxy, which routes them to the app's healthy copy and redirects
 * `www` to the domain. The hostnames of `ctx.originTls` are served with the app's Cloudflare
 * origin certificate from `/srv/edge/tls/<app>` and accept only Cloudflare's client certificate
 * for the app; a preview's (`ctx.preview`) with its environment's Origin CA certificate and
 * `X-Robots-Tag: noindex`; the others get their certificates from Caddy's ACME. With
 * `ctx.additions` the site imports the user's additions (`/srv/edge/sites/<app>.additions`). In
 * tunnel mode Cloudflare terminates TLS and the connector reaches Caddy over plain HTTP. On this
 * computer the site is `ctx.localhost`'s hostname with the leaf certificate of OpsCrew's local CA,
 * without ACME, origin TLS or Cloudflare. Throws for a Portainer target, whose stack holds Caddy's
 * configuration inline.
 */
/** Comment describing a public admin page block in the edge site file. */
function adminPageComment(page: PublicAdminPort): string {
  const gate =
    page.public.cloudflareAccess !== undefined
      ? "Cloudflare Access"
      : `allowedCidrs (${(page.public.allowedCidrs ?? []).join(", ")})`;
  return `# Public admin page ${page.name} (TCP port ${page.port}): HTTPS on ${page.public.hostname}, gate: ${gate}.`;
}

/** Caddy blocks for the plan's public admin pages (feature 120 wave 2, FR-12008). */
function caddyAdminPageLines(plan: DeployPlan, ctx: SiteContext): string[] {
  const pages = publicAdminPortsOf(plan);
  if (pages.length === 0 || plan.target.provider === "localhost" || ctx.preview !== undefined) {
    return [];
  }
  const mode = tunnelMode(plan) ? "tunnel" : "direct";
  const realIp = realIpRanges(plan, ctx) !== undefined;
  const folder = originCertificateFolder(plan);
  return pages.flatMap((page) => {
    const host = page.public.hostname;
    const origin =
      folder !== undefined
        ? { hostnames: [host], dir: originTlsDir(folder), clientAuth: false as const }
        : ctx.originTls?.hostnames.includes(host)
          ? { hostnames: [host], dir: originTlsDir(plan.app.name) }
          : undefined;
    return [
      adminPageComment(page),
      ...caddySite({
        mode,
        hosts: [host],
        upstream: adminPageUpstream(plan, page),
        acmeEmail: ctx.acmeEmail,
        origin,
        realIp,
        noEdge: noEdge(plan),
        edgeAddress: edgeAddressHeader(plan, ctx),
        ...(page.public.allowedCidrs !== undefined
          ? { allowedCidrs: page.public.allowedCidrs }
          : {}),
      }),
    ];
  });
}

export function renderCaddyfile(plan: DeployPlan, ctx: SiteContext): RenderedFile {
  if (plan.target.provider === "portainer") throw notForPortainer();
  const app = plan.app.name;
  const hasWebSite = linuxGsmOf(plan) === undefined && webProcessOf(plan) !== undefined;
  const adminLines = caddyAdminPageLines(plan, ctx);
  if (!hasWebSite && adminLines.length > 0) {
    return {
      path: `${runtimeDir(plan)}/edge/sites/${plan.app.name}.caddy`,
      content: [
        `# Generated by OpsCrew from ${planFilePath(plan)}; \`opscrew provision\` regenerates it.`,
        `# ${app}'s public admin pages on the server's shared edge: the deploy copies it to /srv/edge/sites.`,
        ...adminLines,
      ].join("\n"),
      kind: "runtime",
    };
  }
  const additions = ctx.additions
    ? { file: caddyAdditionsFile(app), source: additionsPath(plan, "caddy") }
    : undefined;
  const upstream = appProxyUpstream(app);
  const remoteUpstreams = managedLoadBalancerActive(plan, ctx.loadBalancerStage)
    ? []
    : copyProxyUpstreams(plan);
  const loadBalance =
    remoteUpstreams.length > 0
      ? {
          upstreams: remoteUpstreams,
          policy: loadBalancerPolicy(plan),
          healthPath: requireWebProcess(plan, "the Caddy site").healthPath,
        }
      : undefined;
  const basicAuth = basicAuthSiteFor(plan, "caddy", ctx.preview?.app);
  const site: Parameters<typeof caddySite>[0] =
    plan.target.provider === "localhost"
      ? {
          mode: "direct",
          hosts: [localhostSite(ctx.localhost).hostname],
          upstream,
          local: { dir: originTlsDir(app), httpsPort: plan.target.ports.https },
          additions,
          basicAuth,
        }
      : {
          mode: tunnelMode(plan) ? "tunnel" : "direct",
          hosts: siteHosts(plan),
          upstream,
          acmeEmail: ctx.acmeEmail,
          origin: siteOrigin(plan, ctx),
          additions,
          realIp: realIpRanges(plan, ctx) !== undefined,
          noEdge: noEdge(plan),
          edgeAddress: edgeAddressHeader(plan, ctx),
          redirects: redirectedHosts(plan),
          noindex: ctx.preview !== undefined,
          sharedOriginHeader: sharedOriginHeaderFor(plan, "caddy"),
          loadBalance,
          basicAuth,
          rolloutCookie: ctx.preview === undefined && canaryEnabled(plan),
          ...(plan.dataEncryption !== undefined && ctx.preview === undefined
            ? { lockedApp: app }
            : {}),
          ...(canClose(plan) && ctx.preview === undefined ? { closedApp: app } : {}),
          ...(hasCloudFront(plan.target) && ctx.preview === undefined
            ? {
                dnsChallenge:
                  plan.target.components.edge?.config.keepCloudflareDns === false
                    ? ("route53" as const)
                    : ("cloudflare" as const),
              }
            : {}),
        };
  const lines = [
    `# Generated by OpsCrew from ${planFilePath(plan)}; \`opscrew provision\` regenerates it.`,
    site.local
      ? `# ${app}'s site on this computer's shared edge: the local deploy copies it to the edge's sites.`
      : `# ${app}'s site on the server's shared edge: the deploy copies it to /srv/edge/sites.`,
    ...caddySite(site),
    ...adminLines,
  ];
  return {
    path: `${runtimeDir(plan)}/edge/sites/${plan.app.name}.caddy`,
    content: lines.join("\n"),
    kind: "runtime",
  };
}

/**
 * The hostnames certbot gets the app's certificate for on the nginx and OpenLiteSpeed edges: those
 * not served with the origin certificate, served directly (not behind a tunnel). Empty for Caddy,
 * which gets its own, on this computer, where they come from OpsCrew's local CA, and with a
 * header edge's certificate (`originCertificateFolder`).
 */
export function certbotHosts(plan: DeployPlan, ctx: SiteContext): string[] {
  if (edgeProxy(plan) === "caddy" || tunnelMode(plan) || plan.target.provider === "localhost") {
    return [];
  }
  if (originCertificateFolder(plan) !== undefined) return [];
  const hasWebSite = linuxGsmOf(plan) === undefined && webProcessOf(plan) !== undefined;
  const adminHosts =
    ctx.preview === undefined ? publicAdminPortsOf(plan).map((page) => page.public.hostname) : [];
  const hosts = [...(hasWebSite ? siteHosts(plan) : []), ...adminHosts];
  return hosts.filter((host) => !ctx.originTls?.hostnames.includes(host));
}

function nginxAdminPageLines(
  plan: DeployPlan,
  ctx: SiteContext,
  before: boolean,
  addressMaps = false,
): string[] {
  const pages = publicAdminPortsOf(plan);
  if (pages.length === 0 || plan.target.provider === "localhost" || ctx.preview !== undefined) {
    return [];
  }
  const activeEdge = activeEdgeProvider(plan);
  const mode = tunnelMode(plan) ? "tunnel" : "direct";
  return pages.flatMap((page, index) => [
    adminPageComment(page),
    ...nginxSite({
      app: plan.app.name,
      mode,
      ipv6: ipv6Edge(plan),
      addressMaps: addressMaps && index === 0,
      hosts: [page.public.hostname],
      origin: ctx.originTls?.hostnames,
      ownCertificate: originCertificateFolder(plan),
      maxBodyMb: plan.app.maxBodyMb,
      beforeCertificate: before,
      realIpFrom: realIpRanges(plan, ctx),
      realIpHeader:
        activeEdge === undefined ? undefined : edgeProvider(activeEdge).capabilities.realIpHeader,
      // As on the app's own site, whose maps these pages read where there are any.
      onlyFromEdge: !tunnelMode(plan) && onlyCloudflareReaches(plan),
      upstream: adminPageUpstream(plan, page),
      staticUpstream: isNativeGamePage(plan, page),
      httpsOnly: true,
      skipPreamble: true,
      ...(page.public.allowedCidrs !== undefined ? { allowedCidrs: page.public.allowedCidrs } : {}),
    }),
  ]);
}

/**
 * The site file of the app on the nginx edge, `before` its first certbot certificate or not; on
 * this computer `ctx.localhost`'s hostname with the leaf certificate of OpsCrew's local CA.
 */
function nginxSiteFile(plan: DeployPlan, ctx: SiteContext, before: boolean): RenderedFile {
  const app = plan.app.name;
  const hasWebSite = linuxGsmOf(plan) === undefined && webProcessOf(plan) !== undefined;
  // Without a web site the file has no preamble, so the pages' first block brings the maps.
  const adminLines = nginxAdminPageLines(plan, ctx, before, !hasWebSite);
  if (!hasWebSite && adminLines.length > 0) {
    return {
      path: `${runtimeDir(plan)}/edge/sites/${app}.${before ? "http.conf" : "conf"}`,
      content: [
        `# Generated by OpsCrew from ${planFilePath(plan)}; \`opscrew provision\` regenerates it.`,
        `# ${app}'s public admin pages on the server's shared edge (nginx): the deploy copies it to /srv/edge/sites/${app}.conf.`,
        ...adminLines,
      ].join("\n"),
      kind: "runtime",
    };
  }
  const additions = ctx.additions
    ? { file: nginxAdditionsFile(app), source: additionsPath(plan, "nginx") }
    : undefined;
  const activeEdge = activeEdgeProvider(plan);
  const remoteUpstreams = managedLoadBalancerActive(plan, ctx.loadBalancerStage)
    ? []
    : copyProxyUpstreams(plan);
  const loadBalance =
    remoteUpstreams.length > 0
      ? { upstreams: remoteUpstreams, policy: loadBalancerPolicy(plan) }
      : undefined;
  const basicAuth = basicAuthSiteFor(plan, "nginx");
  const site: NginxSite =
    plan.target.provider === "localhost"
      ? {
          app,
          mode: "direct",
          hosts: [localhostSite(ctx.localhost).hostname],
          local: { httpsPort: plan.target.ports.https },
          maxBodyMb: plan.app.maxBodyMb,
          additions,
          additionsRealIp: ctx.additionsRealIp,
          basicAuth,
        }
      : {
          app,
          mode: tunnelMode(plan) ? "tunnel" : "direct",
          ipv6: ipv6Edge(plan),
          hosts: siteHosts(plan),
          origin: ctx.originTls?.hostnames,
          ownCertificate: originCertificateFolder(plan),
          maxBodyMb: plan.app.maxBodyMb,
          additions,
          additionsRealIp: ctx.additionsRealIp,
          beforeCertificate: before,
          realIpFrom: realIpRanges(plan, ctx),
          realIpHeader:
            activeEdge === undefined
              ? undefined
              : edgeProvider(activeEdge).capabilities.realIpHeader,
          onlyFromEdge: !tunnelMode(plan) && onlyCloudflareReaches(plan),
          redirects: redirectedHosts(plan),
          sharedOriginHeader: sharedOriginHeaderFor(plan, "nginx"),
          loadBalance,
          basicAuth,
          rolloutCookie: ctx.preview === undefined && canaryEnabled(plan),
          ...(plan.dataEncryption !== undefined ? { lockedApp: app } : {}),
          ...(canClose(plan) && ctx.preview === undefined ? { closedApp: app } : {}),
        };
  const lines = [
    `# Generated by OpsCrew from ${planFilePath(plan)}; \`opscrew provision\` regenerates it.`,
    site.local
      ? `# ${app}'s site on this computer's shared edge (nginx): the local deploy copies it to the edge's sites.`
      : `# ${app}'s site on the server's shared edge (nginx): the deploy copies it to /srv/edge/sites/${app}.conf.`,
    ...nginxSite(site),
    ...adminLines,
  ];
  return {
    path: `${runtimeDir(plan)}/edge/sites/${app}.${before ? "http.conf" : "conf"}`,
    content: lines.join("\n"),
    kind: "runtime",
  };
}

/**
 * The site files of the app on the OpenLiteSpeed edge: `<app>.vhconf` (its virtual host's
 * configuration, first), `<app>.vhost` and `<app>.map`; `before` certbot's first certificate,
 * `<app>.http.vhconf` alone, the only one that differs then. On this computer the site serves
 * `ctx.localhost`'s hostname with the leaf certificate of OpsCrew's local CA. OpenLiteSpeed takes
 * the visitor's address from Cloudflare in its main configuration, not here.
 */
function openlitespeedSiteFiles(
  plan: DeployPlan,
  ctx: SiteContext,
  before: boolean,
): RenderedFile[] {
  const app = plan.app.name;
  const hasWebSite = linuxGsmOf(plan) === undefined && webProcessOf(plan) !== undefined;
  const adminPages =
    plan.target.provider === "localhost" || ctx.preview !== undefined
      ? []
      : publicAdminPortsOf(plan);
  const mode = tunnelMode(plan) ? "tunnel" : "direct";
  const generatedHeader = `# Generated by OpsCrew from ${planFilePath(plan)}; \`opscrew provision\` regenerates it.`;
  const siteFile = (
    filename: string,
    headerLines: readonly string[],
    bodyLines: readonly string[],
  ): RenderedFile => ({
    path: `${runtimeDir(plan)}/edge/sites/${filename}`,
    content: [generatedHeader, ...headerLines, ...bodyLines].join("\n"),
    kind: "runtime",
  });
  const adminFiles = adminPages.map((page) => {
    const vhost = adminPageOlsVhost(app, page.name);
    return {
      page,
      vhost,
      files: openlitespeedSite({
        app: vhost,
        certApp: app,
        mode,
        hosts: [page.public.hostname],
        origin: ctx.originTls?.hostnames,
        ownCertificate: originCertificateFolder(plan),
        beforeCertificate: before,
        upstream: { name: vhost, address: adminPageUpstream(plan, page) },
        noEdge: noEdge(plan),
        edgeAddress: edgeAddressHeader(plan, ctx),
        httpsOnly: true,
        ...(page.public.allowedCidrs !== undefined
          ? { allowedCidrs: page.public.allowedCidrs }
          : {}),
      }),
    };
  });
  const adminVhconfs = (): RenderedFile[] =>
    adminFiles.map(({ page, vhost, files: af }) =>
      siteFile(
        `${vhost}.${before ? "http.vhconf" : "vhconf"}`,
        [adminPageComment(page)],
        af[`${vhost}.vhconf`] ?? [],
      ),
    );
  const adminSnippets = (ext: "vhost" | "map"): string[] =>
    adminFiles.flatMap(({ vhost, files: af }) => af[`${vhost}.${ext}`] ?? []);

  if (!hasWebSite && adminFiles.length > 0) {
    return [
      ...adminVhconfs(),
      ...(before
        ? []
        : OPENLITESPEED_SITE_FILES.map((ext) => siteFile(`${app}.${ext}`, [], adminSnippets(ext)))),
    ];
  }

  const additions = ctx.additions
    ? { file: openlitespeedAdditionsFile(app), source: additionsPath(plan, "openlitespeed") }
    : undefined;
  const remoteUpstreams = managedLoadBalancerActive(plan, ctx.loadBalancerStage)
    ? []
    : copyProxyUpstreams(plan);
  const loadBalance = remoteUpstreams.length > 0 ? { upstreams: remoteUpstreams } : undefined;
  const basicAuth = basicAuthSiteFor(plan, "openlitespeed");
  const site: OpenLiteSpeedSite =
    plan.target.provider === "localhost"
      ? {
          app,
          mode: "direct",
          hosts: [localhostSite(ctx.localhost).hostname],
          local: { httpsPort: plan.target.ports.https },
          additions,
          basicAuth,
        }
      : {
          app,
          mode,
          hosts: siteHosts(plan),
          origin: ctx.originTls?.hostnames,
          ownCertificate: originCertificateFolder(plan),
          additions,
          beforeCertificate: before,
          redirects: redirectedHosts(plan),
          sharedOriginHeader: sharedOriginHeaderFor(plan, "openlitespeed"),
          edgeAddress: edgeAddressHeader(plan, ctx),
          noEdge: noEdge(plan),
          healthPath: requireWebProcess(plan, "the OpenLiteSpeed site").healthPath,
          loadBalance,
          basicAuth,
          rolloutCookie: ctx.preview === undefined && canaryEnabled(plan),
          ...(canClose(plan) && ctx.preview === undefined ? { closedApp: app } : {}),
        };
  const files = openlitespeedSite(site);
  const names = [
    `${app}.vhconf`,
    ...(before ? [] : OPENLITESPEED_SITE_FILES.map((file) => `${app}.${file}`)),
  ];
  const baseFiles = names.map((name) => {
    const extra =
      name === `${app}.vhost`
        ? adminSnippets("vhost")
        : name === `${app}.map`
          ? adminSnippets("map")
          : [];
    const targetComment = site.local
      ? `# ${app}'s site on this computer's shared edge (OpenLiteSpeed): the local deploy copies it to the edge's sites.`
      : `# ${app}'s site on the server's shared edge (OpenLiteSpeed): the deploy copies it to /srv/edge/sites/${name}.`;
    return siteFile(
      before ? `${app}.http.vhconf` : name,
      [targetComment],
      [...(files[name] ?? []), ...extra],
    );
  });
  return [...baseFiles, ...adminVhconfs()];
}

/**
 * The app's site files for the plan's proxy (the deploy copies them to `/srv/edge/sites`):
 * {@link renderCaddyfile}; on nginx `sites/<app>.conf`, the same site as Caddy's with the
 * hostnames certbot serves ({@link certbotHosts}) on certbot's certificate, and, when there are
 * such hostnames, `sites/<app>.http.conf`, the site the deploy serves until certbot has the
 * first certificate; on OpenLiteSpeed its three files and `sites/<app>.http.vhconf`
 * ({@link openlitespeedSiteFiles}). The file `EDGE_PROXIES` names the site comes first. Throws for
 * a Portainer target.
 */
export function renderEdgeSite(plan: DeployPlan, ctx: SiteContext): RenderedFile[] {
  if (
    (linuxGsmOf(plan) !== undefined || webProcessOf(plan) === undefined) &&
    !hasPublicAdminPorts(plan)
  ) {
    return [];
  }
  const proxy = edgeProxy(plan);
  if (proxy === "caddy") return [renderCaddyfile(plan, ctx)];
  const certbot = certbotHosts(plan, ctx).length > 0;
  if (proxy === "nginx") {
    return [nginxSiteFile(plan, ctx, false), ...(certbot ? [nginxSiteFile(plan, ctx, true)] : [])];
  }
  return [
    ...openlitespeedSiteFiles(plan, ctx, false),
    ...(certbot ? openlitespeedSiteFiles(plan, ctx, true) : []),
  ];
}

/**
 * `<runtimeDir>/cloudflared/compose.yaml`: the app's tunnel connector as a Compose project of its
 * own (`<app>-tunnel`), next to the connectors of other apps on the same server: each has its own
 * token and serves its metrics on a free loopback port of its own (`CONNECTOR_METRICS`). The token
 * comes from `tunnel.env` in the same directory on the server (`TUNNEL_TOKEN=<terraform output
 * tunnel_token>`, mode 0600), which this file never contains.
 *
 * With `next`, while the app moves to another Cloudflare account: that account's tunnel connector,
 * the same beside the app's own, as `<app>-tunnel-next` in `cloudflared-next/` (its `tunnel.env`
 * holds the new account's tunnel token).
 */
export function renderTunnelConnectorCompose(
  plan: DeployPlan,
  { next = false }: { next?: boolean } = {},
): RenderedFile {
  const suffix = next ? "-next" : "";
  const [about, runs] = next
    ? [
        "While this app moves to another Cloudflare account,",
        "# that account's tunnel connector, beside the app's own: it runs on the host network as that one does,",
      ]
    : [
        "This app's Cloudflare Tunnel connector: it runs on",
        "# the host network so it reaches the shared edge (127.0.0.1:18080), SSH and Portainer on localhost,",
      ];
  const document = {
    name: `${plan.app.name}-tunnel${suffix}`,
    services: {
      cloudflared: cloudflaredService({
        env_file: ["tunnel.env"],
        network_mode: "host",
        command: ["tunnel", "--no-autoupdate", "--metrics", CONNECTOR_METRICS, "run"],
        ...memoryLimit(CONNECTOR_MEMORY_MB),
      }),
    },
  };
  const header = [
    `# Generated by OpsCrew from ${planFilePath(plan)}. ${about}`,
    runs,
    "# and it opens no port. tunnel.env next to this file holds TUNNEL_TOKEN (root-only; never committed).",
  ].join("\n");
  return {
    path: `${runtimeDir(plan)}/cloudflared${suffix}/compose.yaml`,
    content: `${header}\n${stringify(document, { lineWidth: 0 })}`,
    kind: "runtime",
  };
}
