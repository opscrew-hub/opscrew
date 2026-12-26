// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are Compose and shell syntax, not JavaScript templates.

import { listText, OpsCrewError, sha256Hex } from "@opscrew/core";
import {
  companionsOf,
  type DeployPlan,
  type PlanService,
  type PortainerWeb,
  RESERVED_PREFIXES,
  requireWebProcess,
  type SelfHostedServiceKind,
  snapshotOffsiteOf,
} from "@opscrew/plan-schema";
import { stringify } from "yaml";
import {
  appVariables,
  enabledServices,
  releaseVariables,
  renderContext,
  serviceImageRef,
  serviceSecrets,
  serviceSpec,
  workerVariables,
} from "../catalog";
import type { ServiceSpec } from "../catalog/types";
import {
  compiledRuntimeEnvironment,
  compiledRuntimeLanguageOf,
  compiledRuntimeSecurity,
} from "../compiled/server";
import { isBuildValue } from "../docker";
import {
  BASIC_AUTH_FILE,
  basicAuthShellCheck,
  basicAuthShellRender,
  basicAuthSiteFor,
  caddyMemoryMb,
} from "../edge";
import { elixirReadOnly, elixirTmpfs, isElixirPlan } from "../elixir/server";
import { jsRuntimeEnvironment, jsRuntimeOf, jsRuntimeSecurity } from "../js/server";
import { offsiteVariables } from "../offsite";
import { phpRuntimeOf, phpTmpfs } from "../php/server";
import { IMAGES } from "../pins";
import { previousValueVariables } from "../previous-values";
import { portainerTarget } from "../providers";
import {
  appStopGraceSeconds,
  pythonRuntimeEnvironment,
  pythonRuntimeOf,
  pythonTmpfs,
} from "../python/server";
import { imageEnvironment } from "../railpack-laravel";
import { PORTAINER_RELEASE_MINUTES, releaseUnfinished } from "../release-task/limit";
import { rubyRuntimeEnvironment, rubyRuntimeOf, rubyTmpfs } from "../ruby/server";
import { type RuntimeContext, siteHosts } from "../runtime";
import { COMPANION_FOLDERS_SERVICE, companionFoldersService } from "../runtime/companion-folders";
import { renderCompanions } from "../runtime/companions";
import {
  appCapAdd,
  appVolumes,
  crontab,
  memoryLimit,
  oneOffStart,
  type RenderedServices,
  renderProcesses,
  renderServices,
  STACK_CRONTAB,
} from "../runtime/components";
import {
  caddyfile,
  cloudflaredService,
  composeLiteral,
  hardened,
  originTlsDir,
  PORTAINER_VERSION_PATH,
  releaseNote,
  shellQuote,
} from "../runtime/services";
import { runtimeDir } from "../runtime-dir";
import { onSwarm } from "../swarm/own";
import { CONNECTOR_MEMORY_MB } from "../tunnel";
import type { RenderedFile } from "../types";
import { DIGEST_REF_PATTERN, hasCronJobs, planFilePath } from "../workflow/shared";
import type { ServiceInitStep } from "../workflow/switch";
import {
  RUNNING_IMAGE_FILE,
  SNAPSHOTS_MOUNT,
  SNAPSHOTS_VOLUME,
  snapshotVolumes,
  stackSnapshots,
} from "./snapshots";

/** The repository's first app's prod's {@link portainerDeployBranch}. */
export const PORTAINER_DEPLOY_BRANCH = "opscrew-deploy";

/**
 * The branch of the app's repository that holds only the stack file Portainer deploys:
 * `opscrew-deploy`, then a further app's key and the environment's name outside prod, each after
 * `-` (`opscrew-deploy-<env>`, `opscrew-deploy-<key>`, `opscrew-deploy-<key>-<env>`), as the
 * workflow files are named.
 */
export function portainerDeployBranch(plan: DeployPlan): string {
  return [PORTAINER_DEPLOY_BRANCH, plan.app.key, plan.environment?.name]
    .filter((part) => part !== undefined)
    .join("-");
}

/** The stack file on {@link portainerDeployBranch} (Portainer's `ComposeFile`). */
export const PORTAINER_COMPOSE_FILE = "compose.yaml";

/**
 * Where the app stack's template is committed, `<runtimeDir>/compose.yaml`; the deploy workflow
 * fills it in.
 */
export function portainerStackTemplatePath(plan: DeployPlan): string {
  return `${runtimeDir(plan)}/compose.yaml`;
}

/** Stands for the image in the template; the deploy workflow writes the digest it built. */
export const PORTAINER_IMAGE_PLACEHOLDER = "__OPSCREW_APP_IMAGE__";

/** Stands for {@link portainerImageVersion} of that image in the template. */
export const PORTAINER_VERSION_PLACEHOLDER = "__OPSCREW_APP_VERSION__";

/**
 * Stands for what tells one deploy's one-time setups and release command from the last one's
 * (`OPSCREW_RUN`), in a Swarm stack's template: the deploy workflow writes its run and attempt.
 */
export const PORTAINER_RUN_PLACEHOLDER = "__OPSCREW_DEPLOY_RUN__";

/**
 * `command` with its limit ({@link PORTAINER_RELEASE_MINUTES}). Portainer deploys nothing else, the
 * previous version neither, while it runs, and nothing outside the container can stop it. It runs in
 * the shell its container starts; an image without `timeout` runs it without a limit. On a Swarm the
 * deploy workflow stops it too, unless that was cut off.
 */
export function limitedRelease(command: string): string {
  const seconds = PORTAINER_RELEASE_MINUTES * 60;
  const late = releaseUnfinished(
    "The release command (app.releaseCommand)",
    PORTAINER_RELEASE_MINUTES,
  );
  return [
    'began="$(date +%s)"; limit=""',
    `if command -v timeout > /dev/null 2>&1; then limit="timeout -s KILL ${seconds}"; fi`,
    `ended=0; $limit "\${BASH:-sh}" -c ${shellQuote(command)} || ended=$?`,
    `if [ "$ended" -ne 0 ] && [ -n "$limit" ] && [ "$(($(date +%s) - began))" -ge ${seconds} ]; then echo ${shellQuote(late)} >&2; fi`,
    'exit "$ended"',
  ].join("; ");
}

/**
 * Stands for the `release` service's switch (`OPSCREW_RELEASE`) in the template: the deploy
 * workflow writes `run`, and `skip` for a rollback, whose release command never runs.
 */
export const PORTAINER_RELEASE_PLACEHOLDER = "__OPSCREW_RELEASE__";

/** A GHCR image pinned by digest, `ghcr.io/<owner>/<repo>@sha256:<hex>`. */
const GHCR_DIGEST_REF = new RegExp(DIGEST_REF_PATTERN);

/**
 * OpsCrew's own variables in the app stack's environment in Portainer (`Env`), by what each holds.
 * A stack has one environment for all its services, so OpsCrew's values carry the `OPSCREW_`
 * prefix, which the app's variables may not use: the Postgres user, database name and password
 * (`POSTGRES_USER`, `POSTGRES_DB`, `POSTGRES_PASSWORD` in the `db` service, the values of
 * `OPSCREW_SERVICE_DB_ENV` on other targets), the app tunnel's token (`tunnel_token` of the root
 * module, `TUNNEL_TOKEN` in the `cloudflared` service) and, with origin TLS, the stack Caddy's
 * certificates.
 */
export const PORTAINER_STACK_VARIABLES = {
  dbUser: "OPSCREW_DB_USER",
  dbName: "OPSCREW_DB_NAME",
  dbPassword: "OPSCREW_DB_PASSWORD",
  tunnelToken: "OPSCREW_TUNNEL_TOKEN",
  /**
   * With origin TLS in web mode `caddy`: the app's Cloudflare origin certificate, its private key,
   * then the client certificate Cloudflare presents (`pull.pem`), as one PEM text in base64:
   * Portainer writes the stack's variables to an env file one line each, which a PEM's lines would
   * break.
   */
  originTls: "OPSCREW_ORIGIN_TLS",
  /**
   * With opt-in HTTP Basic Auth (`security.basicAuth`, feature 055): `<username>:<bcrypt-hash>`,
   * kept in the stack's environment in Portainer (never committed to git) and written to Caddy's
   * tmpfs as `basic-auth.caddy` before Caddy starts.
   */
  basicAuth: "OPSCREW_BASIC_AUTH",
} as const;

/**
 * The Postgres service's variables and the stack variable each one reads: Postgres keeps the
 * variables it had before the other services, which provision and drift fill in.
 */
const DB_ENV = [
  ["POSTGRES_USER", PORTAINER_STACK_VARIABLES.dbUser],
  ["POSTGRES_DB", PORTAINER_STACK_VARIABLES.dbName],
  ["POSTGRES_PASSWORD", PORTAINER_STACK_VARIABLES.dbPassword],
] as const;

/**
 * The stack variable that holds a service's secret, for every one but Postgres's `password`:
 * `OPSCREW_SVC_<SERVICE>_<SECRET>`, upper case with `_` for `-` (`OPSCREW_SVC_MYSQL_ROOT_PASSWORD`).
 * The `SVC_` keeps a service's names apart from OpsCrew's other variables, whatever the service is
 * called (a service named `tunnel` and {@link PORTAINER_STACK_VARIABLES}' tunnel token).
 */
export function portainerServiceVariable(service: string, secret: string): string {
  return `OPSCREW_SVC_${service}_${secret}`.toUpperCase().replaceAll("-", "_");
}

/**
 * The stack variables that hold the running services' secrets, in the plan's order: each with its
 * service and the catalog's name of the secret (Postgres's password is
 * {@link PORTAINER_STACK_VARIABLES}' `dbPassword`; its user and database are not secrets).
 */
export function portainerSecretVariables(
  plan: DeployPlan,
): { service: string; secret: string; variable: string }[] {
  return enabledServices(plan).flatMap((service) =>
    serviceSecrets(service).map((secret) => ({
      service: service.name,
      secret: secret.name,
      variable: stackVariable(service, secret.name),
    })),
  );
}

/**
 * The stack variable that holds `service`'s secret `secret`: Postgres's password is
 * {@link PORTAINER_STACK_VARIABLES}' `dbPassword`, every other one {@link portainerServiceVariable}
 * (Postgres's logins' passwords with `logins: separate` too).
 */
function stackVariable(service: PlanService, secret: string): string {
  return service.kind === "postgres" && secret === "password"
    ? PORTAINER_STACK_VARIABLES.dbPassword
    : portainerServiceVariable(service.name, secret);
}

/** A reference to the stack variable of `service`'s secret `secret`. */
function stackRef(service: PlanService, secret: string): string {
  return `\${${stackVariable(service, secret)}}`;
}

/**
 * A service's environment in the stack, with its secrets as stack variables; Postgres's user and
 * database as {@link DB_ENV}'s.
 */
function stackEnvironment(plan: DeployPlan) {
  return (service: PlanService, spec: ServiceSpec): Record<string, string> => {
    const ref = (secret: string) => stackRef(service, secret);
    const environment = spec.environment(renderContext(plan, service, ref));
    if (service.kind !== "postgres") return environment;
    const db = Object.fromEntries(DB_ENV.map(([name, variable]) => [name, `\${${variable}}`]));
    return { ...environment, ...db };
  };
}

/**
 * `service`'s environment as the app's stack gives it, its secrets as `${…}` references to the
 * stack's variables (Postgres's to {@link PORTAINER_STACK_VARIABLES}, the others' to
 * {@link portainerServiceVariable}): what a snapshot part's `copy` reads.
 */
export function portainerServiceEnvironment(
  plan: DeployPlan,
  service: PlanService,
): Record<string, string> {
  return stackEnvironment(plan)(service, serviceSpec(service.kind));
}

/** The plan's services as the stack runs them. */
function stackServices(plan: DeployPlan): RenderedServices {
  return renderServices(plan, { kind: "portainer", environment: stackEnvironment(plan) });
}

/** Hosted options for the engines a Portainer target cannot run, named in the refusal. */
const HOSTED: Readonly<Partial<Record<SelfHostedServiceKind, string>>> = {
  opensearch: "Amazon OpenSearch Service or Aiven for OpenSearch",
  elasticsearch: "Elastic Cloud",
};

/**
 * Why a Portainer target cannot run `kind`, as one sentence (design says it, provision refuses
 * with it): it needs a kernel setting of the Docker host (the catalog leaves `portainer` out of
 * its `targets`), which OpsCrew never changes there; names a hosted option, or a server instead.
 * Undefined for a kind a stack runs.
 */
export function portainerHostSettingProblem(kind: SelfHostedServiceKind): string | undefined {
  const spec = serviceSpec(kind);
  if (spec.targets.includes("portainer")) return undefined;
  const settings = Object.entries(spec.hostSettings?.sysctl ?? {});
  const lines = listText(settings.map(([key, value]) => `${key} = ${value}`));
  const hosted = HOSTED[kind];
  return `${spec.title} needs the Docker host's kernel setting ${lines}, which OpsCrew cannot set on a Portainer target, so it does not run ${spec.title} in your Portainer: ${hosted === undefined ? "" : `use a hosted ${spec.title} such as ${hosted}, or `}deploy the app to a server OpsCrew sets up, where it makes the setting itself.`;
}

/**
 * Refuses a service a Portainer stack cannot run ({@link portainerHostSettingProblem}), saying
 * how to make its setting by hand: design keeps such engines external, so only a hand-edited plan
 * gets here.
 * @throws OpsCrewError `INVALID_INPUT` for the first such service.
 */
function checkStackServices(plan: DeployPlan): void {
  for (const service of enabledServices(plan)) {
    const problem = portainerHostSettingProblem(service.kind);
    if (problem === undefined) continue;
    const spec = serviceSpec(service.kind);
    const settings = Object.entries(spec.hostSettings?.sysctl ?? {});
    const commands = settings.map(([key, value]) => `sysctl -w ${key}=${value}`).join("; ");
    throw new OpsCrewError("INVALID_INPUT", problem, {
      hint: `To keep it next to your Portainer, make the setting by hand on its Docker host as root (\`${commands}\`, and the same ${settings.length === 1 ? "line" : "lines"} in a file in /etc/sysctl.d/ so a restart keeps ${settings.length === 1 ? "it" : "them"}), run ${spec.title} there yourself, give the app its address in app.env, and turn the service ${service.name} off in ${planFilePath(plan)} (services → ${service.name} → enabled: false); then run the command again.`,
    });
  }
}

/**
 * The one-shot service `<service>-init` that runs a service's one-time setup steps (the catalog's
 * `init`, which a server's deploy runs with `docker compose exec`): the service's image, in its
 * network namespace (the steps reach it on localhost, as in the service's own container), with its
 * environment (secrets as the stack's variables) and its data volumes read-only (so Docker adds no
 * anonymous ones for the image's), each step only when its check fails. It runs whenever the
 * stack is deployed, after the service is healthy, and exits; the app waits for it.
 */
function initService(
  service: PlanService,
  steps: readonly ServiceInitStep[],
  rendered: { environment?: Record<string, string>; volumes?: string[] },
): object {
  const words = (list: readonly string[]) => list.map(shellQuote).join(" ");
  const script = [
    "set -e",
    ...steps.map(
      ({ check, run }) => `if ! ${words(check)} > /dev/null 2>&1; then ${words(run)}; fi`,
    ),
  ].join("\n");
  return {
    image: serviceImageRef(service),
    restart: "no",
    network_mode: `service:${service.name}`,
    ...(rendered.environment === undefined ? {} : { environment: { ...rendered.environment } }),
    entrypoint: ["sh", "-c", composeLiteral(script)],
    volumes: (rendered.volumes ?? []).map((volume) => `${volume}:ro`),
    depends_on: { [service.name]: { condition: "service_healthy" } },
    ...memoryLimit(service.memoryMb),
    ...hardened(),
  };
}

/**
 * The services' one-time setup in the stack, since Portainer runs no deploy steps: every service
 * with setup steps (MongoDB's replica set) gets its {@link initService}. Adds them to `backing`,
 * and returns what the app's containers wait for besides the services.
 */
function stackSetup(
  plan: DeployPlan,
  backing: RenderedServices,
): Record<string, { condition: string }> {
  const ready: Record<string, { condition: string }> = {};
  for (const service of enabledServices(plan)) {
    const spec = serviceSpec(service.kind);
    const steps = spec.init?.(renderContext(plan, service)) ?? [];
    if (steps.length === 0) continue;
    const rendered = backing.services[service.name] as {
      environment?: Record<string, string>;
      volumes?: string[];
    };
    const name = `${service.name}-init`;
    backing.services[name] = initService(service, steps, rendered);
    ready[name] = { condition: "service_completed_successfully" };
  }
  return ready;
}

/** Variable the tunnel connectors read their token from. */
const TUNNEL_TOKEN = "TUNNEL_TOKEN";

/** The updater's memory limit: its shell loop and one curl call at a time. */
const UPDATER_MEMORY_MB = 16;

/** The stamp's memory limit: one `printf`. */
const STAMP_MEMORY_MB = 16;

/** The named volume the stamp writes the version to, and where Caddy reads it. */
const VERSION_VOLUME = "version";
const CADDY_VERSION_DIR = "/srv/opscrew-version";

/**
 * The one-shot service `stamp`: the pinned curl image, with the image's version in its own
 * environment, writes it to {@link VERSION_VOLUME} and exits, once the new app container started.
 * Only the stamp and the app's containers change from one image to the next, so Portainer's
 * redeploy (Compose `up`, no forced recreate) leaves Caddy running and Caddy holds requests while
 * the app restarts. It runs as root, which owns the new volume, with no capabilities and no
 * network. With `snapshots`, it also writes the image into the snapshots volume
 * ({@link RUNNING_IMAGE_FILE}), the version the snapshots record.
 */
function stampService(snapshots: boolean): object {
  const version = `printf '%s\\n' "$OPSCREW_APP_VERSION" > /version/version`;
  const running = `printf '%s\\n' "$OPSCREW_APP_IMAGE" > ${RUNNING_IMAGE_FILE}.tmp && mv ${RUNNING_IMAGE_FILE}.tmp ${RUNNING_IMAGE_FILE}`;
  return {
    image: IMAGES.curl.ref,
    restart: "no",
    user: "0:0",
    network_mode: "none",
    environment: {
      OPSCREW_APP_VERSION: PORTAINER_VERSION_PLACEHOLDER,
      ...(snapshots ? { OPSCREW_APP_IMAGE: PORTAINER_IMAGE_PLACEHOLDER } : {}),
    },
    entrypoint: ["/bin/sh", "-c", composeLiteral(snapshots ? `${version} && ${running}` : version)],
    volumes: [`${VERSION_VOLUME}:/version`, ...(snapshots ? [SNAPSHOTS_MOUNT] : [])],
    depends_on: { app: { condition: "service_started" } },
    read_only: true,
    ...memoryLimit(STAMP_MEMORY_MB),
    ...hardened({ noCapabilities: true }),
  };
}

/** A stack OpsCrew creates in Portainer from a string (never a file in the repository). */
export interface PortainerStackFile {
  /** Portainer stack name, also the Compose project name. */
  name: string;
  /** The compose file. */
  content: string;
}

/** The app's stack in Portainer: `opscrew-<app>`. */
export function portainerStackName(plan: DeployPlan): string {
  return `opscrew-${plan.app.name}`;
}

/** The updater stack: `opscrew-<app>-updater`. */
export function portainerUpdaterStackName(plan: DeployPlan): string {
  return `${portainerStackName(plan)}-updater`;
}

/** The stack of the connector that serves Portainer's webhook: `opscrew-<app>-portainer-tunnel`. */
export function portainerConnectorStackName(plan: DeployPlan): string {
  return `${portainerStackName(plan)}-portainer-tunnel`;
}

/** The first 12 hex digits of the image's digest, which Caddy serves at {@link PORTAINER_VERSION_PATH}. */
export function portainerImageVersion(image: string): string {
  return checkImage(image)
    .slice(image.indexOf("@sha256:") + "@sha256:".length)
    .slice(0, 12);
}

function checkImage(image: string): string {
  if (!GHCR_DIGEST_REF.test(image)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "The app's image must be a GitHub Container Registry image pinned by digest (ghcr.io/<owner>/<repo>@sha256:<64 hex digits>).",
      { hint: "Use the digest the deploy workflow pushed (its build job reports it)." },
    );
  }
  return image;
}

/**
 * The template with the image filled in, exactly as the deploy workflow's deploy writes it to the
 * deploy branch: every {@link PORTAINER_IMAGE_PLACEHOLDER} becomes `image`, every
 * {@link PORTAINER_VERSION_PLACEHOLDER} its {@link portainerImageVersion}, and
 * {@link PORTAINER_RELEASE_PLACEHOLDER} `run` (a rollback writes `skip`). On a Swarm, every
 * {@link PORTAINER_RUN_PLACEHOLDER} becomes `run`, the deploy's own.
 */
export function fillPortainerStack(
  template: string,
  image: string,
  run = portainerImageVersion(image),
): string {
  const version = portainerImageVersion(image);
  return template
    .replaceAll(PORTAINER_RUN_PLACEHOLDER, run)
    .replaceAll(PORTAINER_IMAGE_PLACEHOLDER, image)
    .replaceAll(PORTAINER_VERSION_PLACEHOLDER, version)
    .replaceAll(PORTAINER_RELEASE_PLACEHOLDER, "run");
}

/**
 * The app's variables in its stack: the conventional ones of each service OpsCrew runs (the
 * catalog's, such as `DATABASE_URL` and `REDIS_URL`) and every variable of `app.env`, except
 * `PORT` (fixed) and the build values (`isBuildValue`: the frontend's and those marked `buildArg`
 * or `buildSecret`; they go to the image build, as on other targets). Sorted by code point.
 */
function appEnvKeys(plan: DeployPlan): string[] {
  const names = new Set<string>();
  for (const service of enabledServices(plan)) {
    const variables = appVariables(renderContext(plan, service, () => ""));
    for (const name of Object.keys(variables)) names.add(name);
  }
  for (const variable of plan.app.env) {
    if (variable.name === "PORT" || isBuildValue(variable)) continue;
    names.add(variable.name);
  }
  for (const companion of companionsOf(plan)) {
    for (const name of companion.envFrom ?? []) {
      if (name !== "PORT") names.add(name);
    }
  }
  return [...names].sort();
}

/**
 * Refuses app variables whose names the stack's one environment keeps for OpsCrew or Compose. A
 * Swarm stack gives them another name there (`swarm/variables.ts`), so it takes them.
 * @throws OpsCrewError `INVALID_INPUT` naming every such variable.
 */
function checkAppEnvNames(plan: DeployPlan): void {
  if (onSwarm(plan)) return;
  for (const { prefix, reason } of RESERVED_PREFIXES) {
    const taken = plan.app.env
      .map((variable) => variable.name)
      .filter((name) => name.toUpperCase().startsWith(prefix));
    if (taken.length === 0) continue;
    const names = taken.join(", ");
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The app's ${taken.length === 1 ? "variable" : "variables"} ${names} ${taken.length === 1 ? "starts" : "start"} with ${prefix}, which ${reason}, and a Portainer stack has one environment for all its services.`,
      {
        hint: `Rename ${names} in the app and in ${planFilePath(plan)} (app.env), then run the command again.`,
      },
    );
  }
}

/** The variables of an app stack's environment in Portainer, by whose values they hold. */
export interface PortainerStackEnvKeys {
  /**
   * The app's variables: the conventional ones of the services OpsCrew runs (`DATABASE_URL`,
   * `REDIS_URL`, …), and every variable of `app.env` except `PORT` and the build values. Their
   * values are the app's production environment (`OPSCREW_APP_ENV` on other targets); an optional
   * variable left unset is sent as an empty string.
   */
  app: string[];
  /**
   * OpsCrew's own variables: from {@link PORTAINER_STACK_VARIABLES}, and each service's secrets
   * ({@link portainerServiceVariable}).
   */
  opscrew: string[];
}

/**
 * The stack Caddy's origin TLS: only in web mode `caddy`, where OpsCrew's Caddy is the origin
 * Cloudflare reaches (behind a tunnel there is no public origin, behind the user's proxy the
 * user's proxy is the origin).
 */
function stackOriginTls(plan: DeployPlan, ctx: Pick<RuntimeContext, "originTls">) {
  return portainerTarget(plan.target).web.mode === "caddy" ? ctx.originTls : undefined;
}

/**
 * Every variable the app stack interpolates, each list sorted: what its environment in Portainer
 * (`Env`, set through the API, values never in files) must hold. Portainer fills only the
 * `${VARS}` a stack references. A Kafka's or Redpanda's password is there with its login off too,
 * unused, so turning the login on changes no variable. The app's and OpsCrew's names never
 * overlap. With `ctx.originTls` in web mode `caddy`, OpsCrew's include
 * {@link PORTAINER_STACK_VARIABLES}' `originTls`. The app's include each of
 * `ctx.previousValues` the stack names bare (`previousValueVariables`): those that hold a value.
 * @throws OpsCrewError `INVALID_INPUT` for an app variable named `OPSCREW_*` or `COMPOSE_*` (not on a
 * Swarm, whose stack holds it under another name), or a service that needs a setting of the Docker
 * host (so provision stops before any change).
 */
export function portainerStackEnvKeys(
  plan: DeployPlan,
  ctx: Pick<RuntimeContext, "originTls"> & { previousValues?: readonly string[] } = {},
): PortainerStackEnvKeys {
  const { web } = portainerTarget(plan.target);
  checkAppEnvNames(plan);
  checkStackServices(plan);
  const opscrew = new Set(portainerSecretVariables(plan).map((entry) => entry.variable));
  if (enabledServices(plan).some((service) => service.kind === "postgres")) {
    opscrew.add(PORTAINER_STACK_VARIABLES.dbUser);
    opscrew.add(PORTAINER_STACK_VARIABLES.dbName);
  }
  if (web.mode === "tunnel") opscrew.add(PORTAINER_STACK_VARIABLES.tunnelToken);
  if (stackOriginTls(plan, ctx) !== undefined) opscrew.add(PORTAINER_STACK_VARIABLES.originTls);
  if (plan.security.basicAuth !== undefined) opscrew.add(PORTAINER_STACK_VARIABLES.basicAuth);
  const offsite = snapshotOffsiteOf(plan);
  if (offsite !== undefined) {
    for (const variable of offsiteVariables(offsite)) opscrew.add(variable);
  }
  const held = previousValueVariables(plan).filter((name) => ctx.previousValues?.includes(name));
  return { app: [...appEnvKeys(plan), ...held].sort(), opscrew: [...opscrew].sort() };
}

/** Named volumes of the app stack, in the order the stack declares them: the stamp's is last. */
function volumeNames(
  plan: DeployPlan,
  services: RenderedServices,
  web: PortainerWeb,
  extraVolumes: readonly string[] = [],
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const volume of [
    ...services.volumes,
    ...extraVolumes,
    ...(web.mode === "caddy" ? ["caddy_data", "caddy_config"] : []),
    ...snapshotVolumes(plan),
    VERSION_VOLUME,
  ]) {
    if (seen.has(volume)) continue;
    seen.add(volume);
    out.push(volume);
  }
  return out;
}

/**
 * The Docker volumes the app stack creates (`<stack>_<volume>`): each service's data
 * (`<service>_data`, for example `db_data`), a SQLite database's (`sqlite`), the kept folder's
 * (`files`), Caddy's certificates
 * in `caddy` mode, the snapshots' `snapshots` and `snapshot_tools` when the stack uses them, and
 * last the stamp's {@link portainerVersionVolume}. Stack deletion keeps them; they go only with data
 * deletion.
 */
export function portainerStackVolumes(plan: DeployPlan): string[] {
  const { web } = portainerTarget(plan.target);
  return volumeNames(plan, stackServices(plan), web).map(
    (volume) => `${portainerStackName(plan)}_${volume}`,
  );
}

/**
 * The volume of the app's snapshots on Portainer, `<stack>_snapshots` (plan.md 1., D12): one folder
 * per snapshot, its `about.json` written last.
 */
export function portainerSnapshotsVolume(plan: DeployPlan): string {
  return `${portainerStackName(plan)}_${SNAPSHOTS_VOLUME}`;
}

/** The stamp's volume (`<stack>_version`): only the version the site serves, no data. */
export function portainerVersionVolume(plan: DeployPlan): string {
  return `${portainerStackName(plan)}_${VERSION_VOLUME}`;
}

/**
 * The stack Caddy's entrypoint when `originTls` and/or `basicAuth` are enabled (sh, after Compose
 * turned `$$` into `$`): writes the certificates and/or the `basic-auth.caddy` snippet into `dir`
 * (its `0700` tmpfs) with `umask 077`, drops the secret variables from Caddy's environment, then
 * runs Caddy as its image does. Values go only through pipes/stdin, never command lines.
 */
function caddySecretEntrypoint(
  dir: string,
  o: {
    originTls: boolean;
    basicAuth?: { realm: string; healthPath: string };
  },
): string {
  const originCommand = (variable: string) => {
    const files = [
      'BEGIN { f = "origin.pem" }',
      '/-BEGIN [A-Z ]*PRIVATE KEY-/ { f = "origin.key" }',
      '/-BEGIN CERTIFICATE-/ && f == "origin.key" { f = "pull.pem" }',
      `{ print > ("${dir}/" f) }`,
    ].join(" ");
    return `printf '%s' "$${variable}" | base64 -d | awk '${files}' && unset ${variable}`;
  };
  const execCaddy = "exec caddy run --config /etc/caddy/Caddyfile --adapter caddyfile";
  if (o.basicAuth === undefined) {
    return [`umask 077 && ${originCommand(PORTAINER_STACK_VARIABLES.originTls)}`, execCaddy].join(
      "\n",
    );
  }
  const lines: string[] = ["set -e", "umask 077"];
  if (o.originTls) {
    lines.push(originCommand(PORTAINER_STACK_VARIABLES.originTls));
  }
  const variable = PORTAINER_STACK_VARIABLES.basicAuth;
  lines.push(
    `IFS=: read -r _ba_user _ba_hash <<EOF\n$${variable}\nEOF`,
    basicAuthShellCheck('echo "OPSCREW_BASIC_AUTH is missing or invalid" >&2; exit 1'),
    `${basicAuthShellRender("caddy", o.basicAuth, [PORTAINER_VERSION_PATH])} > "${dir}/${BASIC_AUTH_FILE.caddy}"`,
    `unset _ba_user _ba_hash ${variable}`,
    execCaddy,
  );
  return lines.join("\n");
}

/** Caddy's published ports: none behind the tunnel, the chosen port for a proxy, else 80/443. */
function caddyPorts(web: PortainerWeb): string[] | undefined {
  if (web.mode === "tunnel") return undefined;
  if (web.mode === "proxy") return [`${web.port}:80`];
  return ["80:80", "443:443", "443:443/udp"];
}

function yamlDocument(header: string, document: unknown): string {
  return `${header}\n${stringify(document, { lineWidth: 0, aliasDuplicateObjects: false })}`;
}

function stackHeader(plan: DeployPlan): string {
  return [
    `# Generated by OpsCrew from ${planFilePath(plan)}; \`opscrew provision\` regenerates it.`,
    "# The app's stack in your Portainer. The deploy workflow fills in the image it built and writes",
    `# this file to the ${portainerDeployBranch(plan)} branch, which Portainer deploys. The variables' values live only`,
    "# in the stack's environment in Portainer.",
  ].join("\n");
}

/**
 * The app's stack (`opscrew-<app>`) for a Portainer target: the template committed at
 * {@link portainerStackTemplatePath}, which the deploy workflow fills in
 * ({@link fillPortainerStack}) and writes to {@link portainerDeployBranch}.
 *
 * Every app variable is an explicit `${VAR}` in `environment:` (values only in the stack's `Env`,
 * see {@link portainerStackEnvKeys}; OpsCrew's own values are `OPSCREW_*` variables, see
 * {@link PORTAINER_STACK_VARIABLES} and {@link portainerServiceVariable}); the release command runs
 * as the one-off service `release` the app, its workers and cron wait for; the services keep their
 * data in named volumes, and the app's image its SQLite database in `sqlite` and its kept folder
 * in `files`; Caddy's configuration, the services' settings files and the crontab are
 * inline (`configs.<name>.content`, Compose 2.23 or newer), so no file sits next to the stack; the
 * web mode adds a cloudflared service (`tunnel`), publishes the chosen port (`proxy`) or ports
 * 80/443 (`caddy`); every service rotates its logs and runs with `no-new-privileges`. Portainer
 * runs no deploy steps, so the services' one-time setup is in the stack: Garage makes the app's
 * key and bucket itself, and MongoDB's replica set is initiated by a one-shot service the app
 * waits for (see {@link stackSetup}). With `ctx.originTls` in web mode `caddy`, Caddy serves the
 * same site as a server's edge, with the origin certificate and client certificate it writes from
 * {@link PORTAINER_STACK_VARIABLES}' `originTls` to a tmpfs before it starts. A redeploy
 * recreates only the containers of the app's image and the one-shot {@link stampService}, which
 * writes the version Caddy serves at {@link PORTAINER_VERSION_PATH}; Caddy stays and holds
 * requests while the app restarts.
 * @throws OpsCrewError `INVALID_INPUT` for an app variable named `OPSCREW_*` or `COMPOSE_*`, a
 * service OpsCrew cannot run as planned (in a stack: one that needs a setting of the Docker host),
 * or a cron route the image cannot call.
 */
export function renderPortainerStack(plan: DeployPlan, ctx: RuntimeContext): RenderedFile {
  const { web } = portainerTarget(plan.target);
  const appWeb = requireWebProcess(plan, "the Portainer stack");
  checkAppEnvNames(plan);
  checkStackServices(plan);
  const environment = () => ({
    PORT: String(appWeb.port),
    ...Object.fromEntries(appEnvKeys(plan).map((name) => [name, `\${${name}}`])),
    // Bare: Compose takes the value from the stack's Env, and leaves the variable unset when the
    // Env has none (no rotation kept an old value yet).
    ...Object.fromEntries(previousValueVariables(plan).map((name) => [name, null])),
    ...imageEnvironment(plan),
    ...pythonRuntimeEnvironment(plan),
    ...rubyRuntimeEnvironment(plan),
    ...compiledRuntimeEnvironment(plan),
    ...jsRuntimeEnvironment(plan),
  });
  const backing = stackServices(plan);
  const snapshots = stackSnapshots(plan, backing, {
    image: PORTAINER_IMAGE_PLACEHOLDER,
    release: PORTAINER_RELEASE_PLACEHOLDER,
  });
  // What the release command, the app, its workers and cron wait for: the healthy services, their
  // finished one-time setup and the snapshot before the release.
  const ready = { ...backing.dependsOn, ...stackSetup(plan, backing), ...snapshots.ready };

  const app: Record<string, unknown> = {
    image: PORTAINER_IMAGE_PLACEHOLDER,
    restart: "unless-stopped",
    environment: environment(),
    ...appVolumes(plan),
    ...phpTmpfs(plan),
    ...pythonTmpfs(plan),
    ...rubyTmpfs(plan),
    ...elixirReadOnly(plan),
    ...elixirTmpfs(plan),
    ...compiledRuntimeSecurity(plan),
    ...jsRuntimeSecurity(plan),
    // A PHP, Python, Ruby, Elixir, compiled or JavaScript runtime drains its requests on SIGTERM,
    // and an app with `app.single` (#623) must finish stopping before the new copy starts;
    // Docker's own 10 s would cut them.
    ...(plan.app.single === undefined &&
    phpRuntimeOf(plan) === undefined &&
    pythonRuntimeOf(plan) === undefined &&
    rubyRuntimeOf(plan) === undefined &&
    !isElixirPlan(plan) &&
    jsRuntimeOf(plan) === undefined &&
    compiledRuntimeLanguageOf(plan) === undefined
      ? {}
      : { stop_grace_period: `${appStopGraceSeconds(plan)}s` }),
    ...memoryLimit(plan.app.memoryMb),
    ...hardened({ noCapabilities: true, internal: true }),
    ...appCapAdd(plan),
  };
  const services: Record<string, unknown> = { app };
  const release = plan.app.releaseCommand;
  const appDependsOn: Record<string, { condition: string }> = { ...ready };
  if (release !== undefined) {
    // And the companions of `app.dependsOn`, whose own `depends_on` brings those they need.
    const releaseReady = { ...ready };
    for (const { name, healthCheck } of companionsOf(plan)) {
      if (plan.app.dependsOn?.includes(name) !== true) continue;
      const condition = healthCheck === undefined ? "service_started" : "service_healthy";
      releaseReady[name] = { condition };
    }
    // A one-off container of the new image: Compose starts the app only after it succeeded. A
    // rollback's stack says `skip`, and it exits at once: Compose recreates it when only that
    // value changes (research R6, S5).
    services.release = {
      image: PORTAINER_IMAGE_PLACEHOLDER,
      // With a PostgreSQL's own logins, the database's variables name its owner (047).
      environment: {
        ...environment(),
        ...releaseVariables(plan, stackRef),
        OPSCREW_RELEASE: PORTAINER_RELEASE_PLACEHOLDER,
      },
      ...appVolumes(plan),
      ...elixirReadOnly(plan),
      ...elixirTmpfs(plan),
      ...jsRuntimeSecurity(plan),
      // `$$` keeps Compose from substituting variables: the shell in the container sees `$`.
      ...oneOffStart(
        plan,
        `if [ "$OPSCREW_RELEASE" = skip ]; then exit 0; fi; ${limitedRelease(release)}`,
      ),
      ...memoryLimit(plan.app.memoryMb),
      ...(Object.keys(releaseReady).length > 0 ? { depends_on: releaseReady } : {}),
      ...hardened({ noCapabilities: true, internal: true }),
    };
    appDependsOn.release = { condition: "service_completed_successfully" };
  }
  if (Object.keys(appDependsOn).length > 0) app.depends_on = appDependsOn;
  const folders = companionFoldersService(plan);
  const companions = renderCompanions(plan, {
    kind: "portainer",
    backingDependsOn: backing.dependsOn,
    ready,
    ...(folders === undefined ? {} : { folders: COMPANION_FOLDERS_SERVICE }),
  });
  Object.assign(
    services,
    renderProcesses(plan, {
      image: PORTAINER_IMAGE_PLACEHOLDER,
      // Beside a PostgreSQL's pooler, the workers reach PostgreSQL itself (050).
      environment: (process) => ({
        environment: {
          ...environment(),
          ...(process === "worker" ? workerVariables(plan, stackRef) : {}),
        },
      }),
      dependsOn: appDependsOn,
      crontab: { configs: [STACK_CRONTAB] },
    }),
    folders === undefined ? {} : { [COMPANION_FOLDERS_SERVICE]: folders },
    companions.services,
    backing.services,
    snapshots.services,
  );

  const origin = stackOriginTls(plan, ctx);
  const basicAuth = basicAuthSiteFor(plan, "caddy");
  const tlsDir = originTlsDir(plan.app.name);
  const config = caddyfile({
    mode: web.mode === "caddy" ? "direct" : web.mode,
    hosts: siteHosts(plan),
    // Portainer restarts the app in place (no start-first), so Caddy reaches it directly (no
    // kamal-proxy) and holds requests while it restarts.
    upstream: `app:${appWeb.port}`,
    acmeEmail: ctx.acmeEmail,
    origin: origin === undefined ? undefined : { hostnames: origin.hostnames, dir: tlsDir },
    versionDir: CADDY_VERSION_DIR,
    basicAuth,
  }).join("\n");
  const ports = caddyPorts(web);
  const tlsVariable = PORTAINER_STACK_VARIABLES.originTls;
  const basicAuthVariable = PORTAINER_STACK_VARIABLES.basicAuth;
  const caddyEnv: Record<string, string> = {
    ...(origin === undefined ? {} : { [tlsVariable]: `\${${tlsVariable}}` }),
    ...(basicAuth === undefined ? {} : { [basicAuthVariable]: `\${${basicAuthVariable}}` }),
  };
  const needsCaddyTmpfs = origin !== undefined || basicAuth !== undefined;
  services.stamp = stampService(snapshots.stamp);
  // Nothing here changes with the image, so a redeploy leaves Caddy running.
  services.caddy = {
    image: IMAGES.caddy.ref,
    restart: "unless-stopped",
    ...(ports === undefined ? {} : { ports }),
    ...(Object.keys(caddyEnv).length === 0 ? {} : { environment: caddyEnv }),
    // Certificates and Basic Auth hashes live only in memory, written from stack env vars before Caddy starts.
    ...(!needsCaddyTmpfs
      ? {}
      : {
          entrypoint: [
            "/bin/sh",
            "-c",
            composeLiteral(
              caddySecretEntrypoint(tlsDir, {
                originTls: origin !== undefined,
                ...(basicAuth === undefined
                  ? {}
                  : { basicAuth: { realm: basicAuth.realm, healthPath: basicAuth.healthPath } }),
              }),
            ),
          ],
          tmpfs: [`${tlsDir}:mode=0700`],
        }),
    // A changed Caddyfile changes this label, so Compose recreates Caddy with the new configuration.
    labels: { "dev.opscrew.caddyfile-sha256": sha256Hex(config) },
    configs: [{ source: "caddyfile", target: "/etc/caddy/Caddyfile" }],
    volumes: [
      ...(web.mode === "caddy" ? ["caddy_data:/data", "caddy_config:/config"] : []),
      `${VERSION_VOLUME}:${CADDY_VERSION_DIR}:ro`,
    ],
    depends_on: ["app"],
    // As the server edge's Caddy (FR-1325, SC-1304): `target.caddyMemoryMb`, else 128 MB.
    ...memoryLimit(caddyMemoryMb(plan)),
    ...hardened({ internal: true }),
  };
  if (web.mode === "tunnel") {
    // The connector reaches Caddy on the stack's network (http://caddy:80).
    services.cloudflared = cloudflaredService(
      {
        environment: { [TUNNEL_TOKEN]: `\${${PORTAINER_STACK_VARIABLES.tunnelToken}}` },
        depends_on: ["caddy"],
        ...memoryLimit(CONNECTOR_MEMORY_MB),
      },
      true,
    );
  }

  const volumes = volumeNames(plan, backing, web, companions.volumes);
  const document = {
    name: portainerStackName(plan),
    services,
    networks: { internal: {} },
    volumes: Object.fromEntries(volumes.map((v) => [v, {}])),
    configs: {
      caddyfile: { content: composeLiteral(config) },
      ...backing.configs,
      ...(hasCronJobs(plan)
        ? { [STACK_CRONTAB.source]: { content: composeLiteral(crontab(plan)) } }
        : {}),
    },
  };
  const start = stackHeader(plan);
  const header = release === undefined ? start : `${start}\n${releaseNote(plan)}`;
  return {
    path: portainerStackTemplatePath(plan),
    content: yamlDocument(header, document),
    kind: "runtime",
  };
}

/**
 * The first `compose.yaml` of {@link portainerDeployBranch} (research R11): Portainer deploys a
 * Git stack as soon as it is created, before the deploy workflow built the app's image, so the
 * branch starts with one service from the pinned curl image that only sleeps (no ports, no
 * variables). It is named `app`, so the first real deploy replaces it. With `target.swarm`, a
 * Compose 3.8 Swarm stack: the service without the keys Swarm ignores (`restart`, `security_opt`),
 * one replica that always restarts, on the network `internal` declared as the app's Swarm stack
 * declares it (an overlay with no way out), since the first deploy keeps a network it finds.
 */
export function renderPlaceholderStack(plan: DeployPlan): RenderedFile {
  const app = {
    image: IMAGES.curl.ref,
    restart: "unless-stopped",
    entrypoint: ["/bin/sh", "-c", "while true; do sleep 3600; done"],
    init: true,
    read_only: true,
    ...hardened({ noCapabilities: true, internal: true }),
  };
  let document: object = {
    name: portainerStackName(plan),
    services: { app },
    networks: { internal: {} },
  };
  if (plan.target.provider === "portainer" && plan.target.swarm === true) {
    const {
      restart: _restart,
      security_opt: _securityOpt,
      ...kept
    } = app as Record<string, unknown>;
    const deploy = {
      mode: "replicated",
      replicas: 1,
      restart_policy: { condition: "any", delay: "5s" },
    };
    document = {
      version: "3.8",
      services: { app: { ...kept, deploy } },
      networks: { internal: { driver: "overlay", internal: true } },
    };
  }
  const header = [
    "# Generated by OpsCrew: a placeholder until the deploy workflow writes the app's first version",
    "# to this branch. It only sleeps.",
  ].join("\n");
  return { path: PORTAINER_COMPOSE_FILE, content: yamlDocument(header, document), kind: "runtime" };
}

/**
 * The document of the updater or the webhook connector's stack, one service each. Standalone, the
 * stack's `name` and the service as given. With `target.swarm`, a Compose 3.8 Swarm stack
 * (FR-7503–FR-7505): the service without the keys Swarm ignores (`restart`, `mem_limit`,
 * `memswap_limit`, `security_opt`), one replica that always restarts, its `memoryMb` limit under
 * `deploy`, on the manager, on the stack's own overlay network `edge` (not attachable), its way out.
 * Portainer names a Swarm stack itself.
 */
function ownStack(
  plan: DeployPlan,
  name: string,
  memoryMb: number,
  services: Record<string, object>,
) {
  if (plan.target.provider !== "portainer" || plan.target.swarm !== true) return { name, services };
  const swarmServices = Object.fromEntries(
    Object.entries(services).map(([key, service]) => {
      const {
        restart: _restart,
        mem_limit: _memLimit,
        memswap_limit: _memswapLimit,
        security_opt: _securityOpt,
        ...kept
      } = service as Record<string, unknown>;
      const deploy = {
        mode: "replicated",
        replicas: 1,
        restart_policy: { condition: "any", delay: "5s" },
        resources: { limits: { memory: `${memoryMb}M` } },
        // On the manager, not by id like the services with data: the service reaches Portainer
        // through host.docker.internal, and with the one manager 0.2.15 allows, that is Portainer's host.
        placement: { constraints: ["node.role == manager"] },
      };
      return [key, { ...kept, deploy, networks: ["edge"] }];
    }),
  );
  return { version: "3.8", services: swarmServices, networks: { edge: { driver: "overlay" } } };
}

/**
 * The updater's loop (sh, after Compose turned `$$` into `$`): ask Portainer once a minute to
 * redeploy the app stack from the deploy branch (Portainer fetches it and redeploys only when it
 * changed). With a pinned key, curl checks Portainer's public key instead of a certificate
 * authority (Portainer's own certificate is self-signed); libcurl checks the pin even with
 * `--insecure`. A failed call is logged without the URL (the webhook is a secret) and the loop goes
 * on. The URL and the key are only ever expanded inside double quotes.
 */
const UPDATER_LOOP = [
  'if [ -n "$PORTAINER_PINNED_KEY" ]; then',
  '  set -- --insecure --pinnedpubkey "$PORTAINER_PINNED_KEY"',
  "fi",
  "while true; do",
  '  curl -fsS --connect-timeout 10 --max-time 900 -X POST -o /dev/null "$@" "$PORTAINER_WEBHOOK_URL" ||',
  '    echo "OpsCrew updater: asking Portainer to redeploy the app failed; trying again in 60 seconds." >&2',
  "  sleep 60",
  "done",
].join("\n");

/**
 * The updater stack (`opscrew-<app>-updater`, research R5): the pinned curl image calls
 * `POST ${PORTAINER_WEBHOOK_URL}` every 60 seconds with `--pinnedpubkey ${PORTAINER_PINNED_KEY}`.
 * Both come from the stack's environment in Portainer, never from a file: the webhook URL
 * (`<portainer>/api/stacks/webhooks/<uuid>`, a secret) and Portainer's pinned public key
 * (`sha256//<base64 of the SHA-256 of its SubjectPublicKeyInfo>`; empty for a certificate a public
 * authority signed, or plain HTTP). `host.docker.internal` reaches the host when Portainer's
 * address is not reachable from containers. Its own stack, so a failed app update cannot stop it.
 * With `target.swarm`, a Swarm stack (see {@link ownStack}).
 */
export function renderUpdaterStack(plan: DeployPlan): PortainerStackFile {
  const name = portainerUpdaterStackName(plan);
  const document = ownStack(plan, name, UPDATER_MEMORY_MB, {
    updater: {
      image: IMAGES.curl.ref,
      restart: "unless-stopped",
      entrypoint: ["/bin/sh", "-c", composeLiteral(UPDATER_LOOP)],
      environment: {
        PORTAINER_WEBHOOK_URL: "${PORTAINER_WEBHOOK_URL}",
        PORTAINER_PINNED_KEY: "${PORTAINER_PINNED_KEY}",
      },
      extra_hosts: ["host.docker.internal:host-gateway"],
      init: true,
      read_only: true,
      ...memoryLimit(UPDATER_MEMORY_MB),
      ...hardened({ noCapabilities: true }),
    },
  });
  const header = [
    "# Generated by OpsCrew. Asks Portainer once a minute to redeploy the app's stack from the",
    `# ${portainerDeployBranch(plan)} branch; Portainer redeploys only when the branch changed. The webhook URL and`,
    "# Portainer's pinned public key are in this stack's environment in Portainer, never in a file.",
  ].join("\n");
  return { name, content: yamlDocument(header, document) };
}

/**
 * The connector of the tunnel that serves Portainer's webhook behind Cloudflare Access (redeploy
 * mode `cloudflare`), as its own stack `opscrew-<app>-portainer-tunnel`, so a failed app update
 * cannot stop it. Its token (`portainer_tunnel_token` of the root module) is `TUNNEL_TOKEN` in the
 * stack's environment; `host.docker.internal` reaches the host when Portainer's address is not
 * reachable from containers.
 *
 * With `next`, while the app moves to another Cloudflare account: the connector of that account's
 * tunnel to the webhook, the same beside the current one, as `opscrew-<app>-portainer-tunnel-next`.
 * With `target.swarm`, a Swarm stack (see {@link ownStack}).
 */
export function renderPortainerConnectorStack(
  plan: DeployPlan,
  { next = false }: { next?: boolean } = {},
): PortainerStackFile {
  const name = `${portainerConnectorStackName(plan)}${next ? "-next" : ""}`;
  const document = ownStack(plan, name, CONNECTOR_MEMORY_MB, {
    cloudflared: cloudflaredService({
      environment: { [TUNNEL_TOKEN]: `\${${TUNNEL_TOKEN}}` },
      extra_hosts: ["host.docker.internal:host-gateway"],
      ...memoryLimit(CONNECTOR_MEMORY_MB),
    }),
  });
  const header = (
    next
      ? [
          "# Generated by OpsCrew. While the app moves to another Cloudflare account, the connector of that",
          "# account's tunnel to Portainer's webhook, beside the current one. Its token is in this stack's",
          "# environment in Portainer, never in a file. It opens no port.",
        ]
      : [
          "# Generated by OpsCrew. The Cloudflare Tunnel connector that lets the deploy workflow reach",
          "# Portainer's webhook through Cloudflare Access; it opens no port. Its token is in this stack's",
          "# environment in Portainer, never in a file.",
        ]
  ).join("\n");
  return { name, content: yamlDocument(header, document) };
}
