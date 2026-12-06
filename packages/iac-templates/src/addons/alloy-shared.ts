import { escapeRegExp } from "@opscrew/core";
import {
  APP_SERVER,
  type DeployPlan,
  type GrafanaCloudSettings,
  MONITORING_PUSH_PORT,
  monitoringOf,
  monitoringServerName,
  type PlanService,
} from "@opscrew/plan-schema";
import { appDir, CADDY_METRICS_PORT, EDGE_PROJECT, edgeProxy } from "../edge";
import { MONITORING_PROJECT, MONITORING_PUSH_NETWORK } from "../monitoring";
import { IMAGES } from "../pins";
import { siteHosts } from "../runtime";
import { memoryLimit } from "../runtime/components";
import { servicesRunningOn } from "../runtime/move";
import { hardened } from "../runtime/services";
import { environmentName, planFilePath } from "../workflow/shared";
import { type AlloyDestinations, postgresOn } from "./alloy";
import { BESZEL_PROJECT } from "./beszel";
import { addonImage, composeFile, DEPLOY_USER, goMemLimit } from "./compose";
import { PROXY_SOCKET, PROXY_SOCKET_DIR, PROXY_VOLUME, proxyService } from "./proxy";
import { re2TokenPatterns } from "./re2";

/** Version stamp of the shared Alloy server files (`00-server.alloy`, `Caddyfile`). */
export const ALLOY_SHARED_VERSION = 1;

/** Shared host exporters & Docker discovery config file inside `/etc/alloy/conf.d/`. */
export const ALLOY_SERVER_CONFIG_FILE = "00-server.alloy";

/** Alloy's Compose project (same single project per server). */
const PROJECT = "opscrew-alloy";

/** OpsCrew's own Compose projects whose container figures monitoring collects alongside each app. */
const OPSCREW_PROJECTS = [EDGE_PROJECT, BESZEL_PROJECT, PROJECT, MONITORING_PROJECT];

/** Alloy's storage (WAL and positions) inside the container. */
const STORAGE = `/var/lib/${PROJECT}`;

/** Alloy's loopback HTTP server for cAdvisor scrapes inside the container. */
const HTTP_ADDRESS = "127.0.0.1:12345";

/** Scrape interval for self-hosted monitoring. */
const SCRAPE_INTERVAL = "15s";

/** Shared container root/sysfs mount paths (used by both Grafana Cloud and self-hosted monitoring). */
const SHARED_HOST_PATHS = { root: "/rootfs", sys: "/sys" } as const;

const METRICS_KEPT =
  "node_cpu_seconds_total|node_load(1|5|15)|node_memory_(MemTotal|MemAvailable)_bytes|node_filesystem_(size|avail)_bytes";
const CPU_MODES_DROPPED = "nice|irq|softirq|guest|guest_nice";
const CONTAINER_METRICS_KEPT =
  "container_(cpu_usage_seconds_total|memory_working_set_bytes|spec_memory_limit_bytes|start_time_seconds|oom_events_total)";
const INTERFACES_DROPPED = "lo|veth.*|br-.*|docker.*|wg.*";
const CADDY_SERVICE = "caddy";
const CADDY_METRICS_KEPT =
  "caddy_http_request_duration_seconds_(bucket|sum|count)|caddy_http_requests_in_flight|caddy_http_request_errors_total|process_(resident_memory_bytes|cpu_seconds_total)|up";
const POSTGRES_METRICS_KEPT =
  "pg_up|pg_settings_max_connections|pg_stat_activity_count|pg_stat_activity_max_tx_duration|pg_stat_database_(numbackends|xact_commit|xact_rollback|blks_hit|blks_read|deadlocks)|pg_database_size_bytes";

const TOKEN_FILE = "grafana_cloud_credential";
const POSTGRES_FILE = "postgres_monitor_credential";

const str = (value: string) => JSON.stringify(value);
const list = (items: readonly string[]) => `[${items.join(", ")}]`;

/**
 * Valid Alloy component-label prefix for `app`. Because `AppNameSchema` permits only lowercase
 * ASCII letters, digits, and hyphens (never underscores), replacing `-` with `_` is a bijection:
 * two distinct apps can never share a component-label prefix.
 */
export function alloyAppKey(app: string): string {
  return app.replaceAll("-", "_");
}

/** Per-app Alloy config filename inside `/etc/alloy/conf.d/`. */
export function alloyAppConfigFile(app: string): string {
  return `app-${app}.alloy`;
}

/** Path to a per-app credential file inside the shared Alloy container. */
function appCredentialInContainer(app: string, file: string): string {
  return `/etc/alloy/apps/${app}/${file}`;
}

/** What one app needs from the shared `opscrew-alloy` Compose stack on `server`. */
export interface AlloyAppNeeds {
  app: string;
  version: string;
  image: string;
  proxyImage: string;
  alloyMb: number;
  proxyMb: number;
  networks: string[];
}

function caddyOn(plan: DeployPlan, server: string): boolean {
  return server === APP_SERVER && edgeProxy(plan) === "caddy";
}

function appLogsOn(plan: DeployPlan, server: string): boolean {
  return server === APP_SERVER || servicesRunningOn(plan, server).length > 0;
}

function endpoints(grafana: GrafanaCloudSettings) {
  const { metrics, logs } = grafana;
  if (metrics === undefined || logs === undefined) {
    throw new Error("Grafana Cloud's settings have no metrics or logs endpoint to send to.");
  }
  return { metrics, logs };
}

function appLabels(plan: DeployPlan, server?: string): string {
  const onServer = server === undefined ? "" : `, server = ${str(server)}`;
  return `{ app = ${str(plan.app.name)}, env = ${str(environmentName(plan))}${onServer} }`;
}

function samplingStages(grafana: GrafanaCloudSettings): string[] {
  if (grafana.logSampling === 100) return [];
  return [
    `  // ${grafana.logSampling}% of the log lines (grafanaCloud.logSampling in the plan).`,
    "  stage.sampling {",
    `    rate = ${grafana.logSampling / 100}`,
    "  }",
  ];
}

/**
 * Shared server-level Alloy config (`conf.d/00-server.alloy`) for a multi-app own server:
 * declares only the shared host unix exporter, cAdvisor cgroups exporter, and Docker container
 * discovery. Contains no writers, no app labels, and no secrets.
 */
export function renderSharedAlloyServerConfig(): string {
  return [
    `// Generated by OpsCrew (shared Alloy v${ALLOY_SHARED_VERSION}); shared across all monitored apps on this server.`,
    "// Declares only host-level exporters and Docker discovery. Per-app pipelines live in app-<app>.alloy.",
    "",
    'prometheus.exporter.unix "host" {',
    `  rootfs_path    = ${str(SHARED_HOST_PATHS.root)}`,
    `  sysfs_path     = ${str(SHARED_HOST_PATHS.sys)}`,
    '  set_collectors = ["cpu", "loadavg", "meminfo", "filesystem"]',
    "  filesystem {",
    '    mount_points_exclude = "^/.+"',
    "  }",
    "}",
    "",
    'prometheus.exporter.cadvisor "containers" {',
    '  docker_host                 = "unix:///nonexistent/docker.sock"',
    "  docker_only                 = true",
    '  raw_cgroup_prefix_allowlist = ["/docker/", "/system.slice/docker-"]',
    '  enabled_metrics             = ["cpu", "memory", "oom_event", "network"]',
    "  store_container_labels      = false",
    "}",
    "",
    'discovery.docker "containers" {',
    `  host = ${str(PROXY_SOCKET)}`,
    "}",
    "",
  ].join("\n");
}

/**
 * Self-contained per-app Alloy config (`conf.d/app-<app>.alloy`) for a shared own server.
 * Every declared component label is prefixed with `<key>_` (`alloyAppKey(plan.app.name)`) so
 * multiple apps coexist in `/etc/alloy/conf.d` without collisions. Reads shared host/container
 * exporters from `00-server.alloy` and per-app credentials from `/etc/alloy/apps/<app>/`.
 */
export function renderAppAlloyConfig(
  plan: DeployPlan,
  server: string,
  destinations: AlloyDestinations,
): string {
  const { grafanaCloud, monitoring } = destinations;
  if (grafanaCloud === undefined && monitoring === undefined) {
    throw new Error(
      "Alloy has nowhere to send: give it Grafana Cloud's settings, the monitoring stack's address, or both.",
    );
  }
  const cloud = grafanaCloud === undefined ? undefined : endpoints(grafanaCloud);
  const k = alloyAppKey(plan.app.name);
  const id = (suffix: string) => `${k}_${suffix}`;
  const app = plan.app.name;
  const logs = appLogsOn(plan, server);
  const postgres = monitoring === undefined ? undefined : postgresOn(plan, server);
  const caddy = monitoring !== undefined && caddyOn(plan, server);
  const labels = monitoring === undefined ? appLabels(plan) : appLabels(plan, server);
  const cloudLogsRef = `loki.write.${id("grafana_cloud")}.receiver`;
  const stackLogsRef = `loki.write.${id("monitoring")}.receiver`;
  const cloudMetricsRef = `prometheus.remote_write.${id("grafana_cloud")}.receiver`;
  const stackMetricsRef = `prometheus.remote_write.${id("monitoring")}.receiver`;
  const tokenStages = re2TokenPatterns().flatMap(({ id: patId, expression }) => [
    "  stage.replace {",
    `    expression = ${str(expression)}`,
    `    replace    = ${str(`<opscrew:${patId}>`)}`,
    "  }",
  ]);

  const lines: string[] = [
    `// Generated by OpsCrew from ${planFilePath(plan)} for app "${app}" (shared Alloy v${ALLOY_SHARED_VERSION}).`,
    "",
  ];

  // ---- App logs & masking ----
  if (logs) {
    const inlineSampling =
      monitoring === undefined && grafanaCloud !== undefined ? samplingStages(grafanaCloud) : [];
    lines.push(
      `discovery.docker ${str(id("app"))} {`,
      `  host = ${str(PROXY_SOCKET)}`,
      "  filter {",
      '    name   = "label"',
      `    values = [${str(`com.docker.compose.project=${app}`)}]`,
      "  }",
      "}",
      "",
      `discovery.relabel ${str(id("app"))} {`,
      `  targets = discovery.docker.${id("app")}.targets`,
      "  rule {",
      '    source_labels = ["__meta_docker_container_label_com_docker_compose_service"]',
      '    target_label  = "service"',
      "  }",
      "}",
      "",
      `loki.source.docker ${str(id("app"))} {`,
      `  host       = ${str(PROXY_SOCKET)}`,
      `  targets    = discovery.relabel.${id("app")}.output`,
      `  labels     = ${labels}`,
      `  forward_to = [loki.process.${id("mask")}.receiver]`,
      "}",
      "",
      `local.file ${str(id("mask"))} {`,
      `  filename       = ${str(`${SHARED_HOST_PATHS.root}${appDir(plan)}/mask.re`)}`,
      "  is_secret      = true",
      '  poll_frequency = "10s"',
      "}",
      "",
      `loki.process ${str(id("mask"))} {`,
      "  stage.replace {",
      `    expression = convert.nonsensitive(local.file.${id("mask")}.content)`,
      '    replace    = "<opscrew:known-value>"',
      "  }",
      ...tokenStages,
      ...inlineSampling,
      `  forward_to = [loki.secretfilter.${id("default")}.receiver]`,
      "}",
      "",
    );

    // Fan-out after secretfilter
    if (monitoring === undefined) {
      lines.push(
        `loki.secretfilter ${str(id("default"))} {`,
        '  redact_with = "<secretfilter:$SECRET_NAME>"',
        `  forward_to  = [${cloudLogsRef}]`,
        "}",
        "",
      );
    } else if (grafanaCloud === undefined) {
      lines.push(
        `loki.secretfilter ${str(id("default"))} {`,
        '  redact_with = "<secretfilter:$SECRET_NAME>"',
        `  forward_to  = [${stackLogsRef}]`,
        "}",
        "",
      );
    } else {
      const branchSampling = samplingStages(grafanaCloud);
      if (branchSampling.length === 0) {
        lines.push(
          `loki.secretfilter ${str(id("default"))} {`,
          '  redact_with = "<secretfilter:$SECRET_NAME>"',
          `  forward_to  = ${list([stackLogsRef, cloudLogsRef])}`,
          "}",
          "",
        );
      } else {
        lines.push(
          `loki.secretfilter ${str(id("default"))} {`,
          '  redact_with = "<secretfilter:$SECRET_NAME>"',
          `  forward_to  = ${list([stackLogsRef, `loki.process.${id("grafana_cloud")}.receiver`])}`,
          "}",
          "",
          `loki.process ${str(id("grafana_cloud"))} {`,
          ...branchSampling,
          `  forward_to = [${cloudLogsRef}]`,
          "}",
          "",
        );
      }
    }
  } else {
    lines.push(
      "// No app service runs on this server, so there are no app logs here: only its figures.",
      "",
    );
  }

  // ---- Server metrics (referencing shared prometheus.exporter.unix.host) ----
  const hostForward = [
    ...(monitoring === undefined ? [] : [stackMetricsRef]),
    ...(cloud === undefined ? [] : [cloudMetricsRef]),
  ];
  lines.push(
    `prometheus.scrape ${str(id("host"))} {`,
    "  targets         = prometheus.exporter.unix.host.targets",
    ...(monitoring === undefined ? [] : [`  scrape_interval = ${str(SCRAPE_INTERVAL)}`]),
    `  forward_to      = [prometheus.relabel.${id("allow")}.receiver]`,
    "}",
    "",
    `prometheus.relabel ${str(id("allow"))} {`,
    "  rule {",
    '    source_labels = ["__name__"]',
    `    regex         = ${str(METRICS_KEPT)}`,
    '    action        = "keep"',
    "  }",
    "  rule {",
    '    source_labels = ["__name__", "mode"]',
    `    regex         = ${str(`node_cpu_seconds_total;(${CPU_MODES_DROPPED})`)}`,
    '    action        = "drop"',
    "  }",
    `  forward_to = ${list(hostForward)}`,
    "}",
    "",
  );

  // ---- Self-hosted monitoring: containers, host network, Caddy, Postgres ----
  if (monitoring !== undefined) {
    const projects = [app, ...OPSCREW_PROJECTS].join("|");
    lines.push(
      `discovery.relabel ${str(id("containers"))} {`,
      "  targets = discovery.docker.containers.targets",
      "  rule {",
      '    source_labels = ["__meta_docker_container_label_com_docker_compose_project"]',
      `    regex         = ${str(projects)}`,
      '    action        = "keep"',
      "  }",
      "  rule {",
      '    source_labels = ["__meta_docker_container_id"]',
      '    target_label  = "container_id"',
      "  }",
      "  rule {",
      '    source_labels = ["__meta_docker_container_label_com_docker_compose_service"]',
      '    target_label  = "service"',
      "  }",
      "  rule {",
      '    source_labels = ["__meta_docker_container_name"]',
      '    regex         = "/(.*)"',
      '    target_label  = "container"',
      "  }",
      "  rule {",
      '    target_label = "__address__"',
      `    replacement  = ${str(HTTP_ADDRESS)}`,
      "  }",
      "  rule {",
      '    target_label = "__metrics_path__"',
      '    replacement  = "/api/v0/component/prometheus.exporter.cadvisor.containers/metrics"',
      "  }",
      "  rule {",
      '    target_label = "instance"',
      `    replacement  = ${str(`${PROJECT}-${app}`)}`,
      "  }",
      "  rule {",
      '    target_label = "job"',
      '    replacement  = "integrations/cadvisor"',
      "  }",
      "}",
      "",
      `prometheus.scrape ${str(id("containers"))} {`,
      `  targets         = discovery.relabel.${id("containers")}.output`,
      `  scrape_interval = ${str(SCRAPE_INTERVAL)}`,
      `  forward_to      = [prometheus.relabel.${id("containers")}.receiver]`,
      "}",
      "",
      `prometheus.relabel ${str(id("containers"))} {`,
      "  rule {",
      '    source_labels = ["id"]',
      '    regex         = ".*(?:/|docker-)([0-9a-f]{64})(?:[.]scope)?"',
      '    target_label  = "cgroup_container_id"',
      "  }",
      "  rule {",
      '    source_labels = ["cgroup_container_id"]',
      '    target_label  = "container_id"',
      '    action        = "keepequal"',
      "  }",
      "  rule {",
      '    source_labels = ["__name__"]',
      `    regex         = ${str(CONTAINER_METRICS_KEPT)}`,
      '    action        = "keep"',
      "  }",
      "  rule {",
      '    regex  = "cgroup_container_id|id"',
      '    action = "labeldrop"',
      "  }",
      `  forward_to = [${stackMetricsRef}]`,
      "}",
      "",
      `prometheus.scrape ${str(id("host_network"))} {`,
      "  targets         = prometheus.exporter.cadvisor.containers.targets",
      '  job_name        = "integrations/cadvisor_host"',
      `  scrape_interval = ${str(SCRAPE_INTERVAL)}`,
      `  forward_to      = [prometheus.relabel.${id("host_network")}.receiver]`,
      "}",
      "",
      `prometheus.relabel ${str(id("host_network"))} {`,
      "  rule {",
      '    source_labels = ["__name__", "id"]',
      '    regex         = "container_network_(receive|transmit)_bytes_total;/"',
      '    action        = "keep"',
      "  }",
      "  rule {",
      '    source_labels = ["interface"]',
      `    regex         = ${str(INTERFACES_DROPPED)}`,
      '    action        = "drop"',
      "  }",
      "  rule {",
      '    regex  = "id"',
      '    action = "labeldrop"',
      "  }",
      `  forward_to = [${stackMetricsRef}]`,
      "}",
      "",
    );

    if (caddy) {
      const hosts = `(${["", ...siteHosts(plan).map(escapeRegExp)].join("|")})(:[0-9]+)?`;
      lines.push(
        `prometheus.scrape ${str(id("caddy"))} {`,
        `  targets         = [{ __address__ = ${str(`${CADDY_SERVICE}:${CADDY_METRICS_PORT}`)} }]`,
        '  job_name        = "caddy"',
        `  scrape_interval = ${str(SCRAPE_INTERVAL)}`,
        `  forward_to      = [prometheus.relabel.${id("caddy")}.receiver]`,
        "}",
        "",
        `prometheus.relabel ${str(id("caddy"))} {`,
        "  rule {",
        '    source_labels = ["__name__"]',
        `    regex         = ${str(CADDY_METRICS_KEPT)}`,
        '    action        = "keep"',
        "  }",
        "  rule {",
        '    source_labels = ["host"]',
        `    regex         = ${str(hosts)}`,
        '    action        = "keep"',
        "  }",
        "  rule {",
        '    source_labels = ["handler"]',
        '    regex         = "metrics"',
        '    action        = "drop"',
        "  }",
        "  rule {",
        '    source_labels = ["server"]',
        '    target_label  = "caddy_server"',
        "  }",
        "  rule {",
        '    regex  = "server"',
        '    action = "labeldrop"',
        "  }",
        "  rule {",
        '    target_label = "service"',
        `    replacement  = ${str(CADDY_SERVICE)}`,
        "  }",
        `  forward_to = [${stackMetricsRef}]`,
        "}",
        "",
      );
    }

    if (postgres !== undefined) {
      lines.push(...sharedPostgresFigures(app, id, postgres, stackMetricsRef));
    }

    if (logs) {
      lines.push(
        `loki.write ${str(id("monitoring"))} {`,
        "  endpoint {",
        `    url                 = ${str(`http://${monitoring.address}:${MONITORING_PUSH_PORT}/loki/api/v1/push`)}`,
        '    max_backoff_period  = "30s"',
        "    max_backoff_retries = 40",
        "  }",
        "}",
        "",
      );
    }

    lines.push(
      `prometheus.remote_write ${str(id("monitoring"))} {`,
      `  external_labels = ${labels}`,
      "  endpoint {",
      `    url = ${str(`http://${monitoring.address}:${MONITORING_PUSH_PORT}/api/v1/write`)}`,
      "    queue_config {",
      "      max_shards = 1",
      "    }",
      "  }",
      "}",
      "",
    );
  }

  // ---- Grafana Cloud writers ----
  if (cloud !== undefined) {
    const tokenRef = `local.file.${id("token")}.content`;
    lines.push(
      `local.file ${str(id("token"))} {`,
      `  filename  = ${str(appCredentialInContainer(app, TOKEN_FILE))}`,
      "  is_secret = true",
      "}",
      "",
      `loki.write ${str(id("grafana_cloud"))} {`,
      "  endpoint {",
      `    url = ${str(cloud.logs.url)}`,
      "    basic_auth {",
      `      username = ${str(cloud.logs.user)}`,
      `      password = ${tokenRef}`,
      "    }",
      "  }",
      "}",
      "",
      `prometheus.remote_write ${str(id("grafana_cloud"))} {`,
      `  external_labels = ${appLabels(plan)}`,
      "  endpoint {",
      `    url = ${str(cloud.metrics.url)}`,
      "    basic_auth {",
      `      username = ${str(cloud.metrics.user)}`,
      `      password = ${tokenRef}`,
      "    }",
      "  }",
      "}",
      "",
    );
  }

  return lines.join("\n");
}

function sharedPostgresFigures(
  app: string,
  id: (suffix: string) => string,
  postgres: PlanService,
  stackMetricsRef: string,
): string[] {
  return [
    `local.file ${str(id("postgres"))} {`,
    `  filename  = ${str(appCredentialInContainer(app, POSTGRES_FILE))}`,
    "  is_secret = true",
    "}",
    "",
    `prometheus.exporter.postgres ${str(id("postgres"))} {`,
    `  data_source_names  = [local.file.${id("postgres")}.content]`,
    '  enabled_collectors = ["database", "stat_database"]',
    "}",
    "",
    `prometheus.scrape ${str(id("postgres"))} {`,
    `  targets         = prometheus.exporter.postgres.${id("postgres")}.targets`,
    `  scrape_interval = ${str(SCRAPE_INTERVAL)}`,
    `  forward_to      = [prometheus.relabel.${id("postgres")}.receiver]`,
    "}",
    "",
    `prometheus.relabel ${str(id("postgres"))} {`,
    "  rule {",
    '    source_labels = ["__name__"]',
    `    regex         = ${str(POSTGRES_METRICS_KEPT)}`,
    '    action        = "keep"',
    "  }",
    "  rule {",
    '    source_labels = ["datname"]',
    '    regex         = "template[01]"',
    '    action        = "drop"',
    "  }",
    "  rule {",
    '    source_labels = ["server"]',
    '    target_label  = "pg_server"',
    "  }",
    "  rule {",
    '    regex  = "server"',
    '    action = "labeldrop"',
    "  }",
    "  rule {",
    '    target_label = "service"',
    `    replacement  = ${str(postgres.name)}`,
    "  }",
    `  forward_to = [${stackMetricsRef}]`,
    "}",
    "",
  ];
}

/** Computes what `plan` needs from the shared `opscrew-alloy` Compose stack on `server`. */
export function alloyAppNeeds(
  plan: DeployPlan,
  server: string,
  destinations: AlloyDestinations,
): AlloyAppNeeds {
  const { grafanaCloud, monitoring } = destinations;
  if (monitoring === undefined) {
    if (grafanaCloud === undefined) {
      throw new Error(
        "Alloy has nowhere to send: give it Grafana Cloud's settings, the monitoring stack's address, or both.",
      );
    }
    const { image } = addonImage(IMAGES.alloy.ref, `v${grafanaCloud.version}`);
    return {
      app: plan.app.name,
      version: grafanaCloud.version,
      image,
      proxyImage: IMAGES.caddy.ref,
      alloyMb: grafanaCloud.memoryMb.alloy,
      proxyMb: grafanaCloud.memoryMb.proxy,
      networks: [],
    };
  }
  const mon = monitoringOf(plan);
  if (mon === undefined) {
    throw new Error("The plan doesn't turn monitoring on (observability.monitoring.enabled).");
  }
  const { image } = addonImage(IMAGES.alloy.ref, `v${mon.versions.alloy}`);
  const networks = [
    ...(caddyOn(plan, server) ? [EDGE_PROJECT] : []),
    ...(postgresOn(plan, server) !== undefined ? [`${plan.app.name}_internal`] : []),
    ...(monitoringServerName(plan) === server ? [MONITORING_PUSH_NETWORK] : []),
  ].sort();
  return {
    app: plan.app.name,
    version: mon.versions.alloy,
    image,
    proxyImage: IMAGES.caddy.ref,
    alloyMb: mon.memoryMb.alloy,
    proxyMb: mon.memoryMb.proxy,
    networks,
  };
}

/** Compares two `major.minor.patch` strings; positive if `a > b`. */
function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/**
 * Renders the shared `opscrew-alloy` `compose.yaml` assembled from every participating app's
 * {@link AlloyAppNeeds}: takes the highest Alloy image version, max memory limits, sorted union
 * of external networks, mounts `./conf.d` and `./apps` read-only, and runs `alloy run /etc/alloy/conf.d`.
 */
export function renderSharedAlloyCompose(needsList: readonly AlloyAppNeeds[]): string {
  if (needsList.length === 0) {
    throw new Error("Shared Alloy compose requires at least one app.");
  }
  const newest = needsList.reduce((best, cur) =>
    compareVersions(cur.version, best.version) > 0 ? cur : best,
  );
  const alloyMb = Math.max(...needsList.map((n) => n.alloyMb));
  const proxyMb = Math.max(...needsList.map((n) => n.proxyMb));
  const networks = [...new Set(needsList.flatMap((n) => n.networks))].sort();
  return composeFile(
    [
      `Generated by OpsCrew (shared Alloy v${ALLOY_SHARED_VERSION}); assembled from each monitored app on this server.`,
      "Grafana Alloy loads /etc/alloy/conf.d (00-server.alloy + one app-<app>.alloy per app).",
      "Per-app credentials live under ./apps/<app>/ and are readable only by the deploy user.",
    ],
    {
      name: PROJECT,
      services: {
        proxy: proxyService(proxyMb),
        alloy: {
          image: newest.image,
          restart: "unless-stopped",
          hostname: PROJECT,
          user: DEPLOY_USER,
          command: [
            "run",
            `--storage.path=${STORAGE}`,
            "--disable-reporting",
            `--server.http.listen-addr=${HTTP_ADDRESS}`,
            "/etc/alloy/conf.d",
          ],
          environment: { GOMEMLIMIT: goMemLimit(alloyMb) },
          volumes: [
            "./conf.d:/etc/alloy/conf.d:ro",
            "./apps:/etc/alloy/apps:ro",
            `./data:${STORAGE}`,
            `${PROXY_VOLUME}:${PROXY_SOCKET_DIR}`,
            `/:${SHARED_HOST_PATHS.root}:ro`,
            `/sys:${SHARED_HOST_PATHS.sys}:ro`,
          ],
          depends_on: ["proxy"],
          read_only: true,
          tmpfs: ["/tmp"],
          ...memoryLimit(alloyMb),
          ...hardened({ noCapabilities: true }),
          ...(networks.length > 0 ? { networks: ["default", ...networks] } : {}),
        },
      },
      ...(networks.length > 0
        ? {
            networks: {
              default: {},
              ...Object.fromEntries(networks.map((network) => [network, { external: true }])),
            },
          }
        : {}),
      volumes: { [PROXY_VOLUME]: {} },
    },
  );
}
