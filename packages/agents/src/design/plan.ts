import { OpsCrewError } from "@opscrew/core";
import {
  appRoot,
  containerPort,
  detectStack,
  hasLogin,
  releaseCommandInImage,
  serviceUrlKind,
} from "@opscrew/iac-templates";
import {
  CICD_HOSTS,
  type DataEncryption,
  DEFAULT_CICD_PROVIDER,
  type DeclaredApp,
  type DeployPlan,
  DeployPlanSchema,
  type DesignOption,
  type HealthCheck,
  type ImageBuilder,
  isManagedCloudProvider,
  isServerlessProvider,
  type MailServer,
  mappedServiceVariables,
  onOneServer,
  type PlanService,
  type ProjectFacts,
  type Requirements,
} from "@opscrew/plan-schema";
import { defaultBranchOf } from "../environments/branches";
import { type LocalhostDesignChoice, localhostTarget } from "../localhost/design";
import { providerProfile } from "../providers";
import {
  addressVariable,
  choosingSettingValue,
  deepDomainProblem,
  FRAMEWORK_ENV,
  STORAGE_VARIABLES,
  serviceAppVariables,
  storageVariableKind,
  urlService,
} from "../shared";
import { appBuildOf, type BuilderChoice } from "./builder";
import {
  appDirOf,
  appDockerfile,
  buildContextFor,
  type CodeChange,
  type CodeChangeSignals,
  healthRouteFor,
} from "./code-changes";
import { appNameFor, type Components, designComponents } from "./components";
import { withoutFolderCopies } from "./folder-copies";
import { type HostingDesignChoice, hostingDatabaseVariables } from "./hosting";
import type { KubernetesDesignChoice } from "./kubernetes";
import { MAIL_SERVER_RECREATE_NOTE } from "./mail-server";
import type { OwnServerAccess, OwnServerServing } from "./own";
import type { PortainerDesignChoice } from "./portainer";
import { migrationsInImage } from "./release";
import { type ServerlessDesignChoice, serverlessTargetFor } from "./serverless";
import { sqliteMove } from "./storage";
import { deployStrategyFor } from "./strategy";

/** FR-6813: why an app without a web process stops its old copy before starting the new one. */
export const NO_WEB_RECREATE_NOTE =
  "the app has no web process, so a new version starts once the old one stopped: two copies would both run its work";

/** FR-6803 / FR-6813: why the other targets don't fit an app without a web process. */
export const NO_WEB_TARGET_REASON =
  "the app has no web process, which runs only on a server OpsCrew creates, your own server or your Kubernetes cluster";

/**
 * The health check for an app without a web process (`app.healthCheck`), or `undefined` for a web
 * app (design 8): the declared fragment's `app.healthCheck`, else `undefined` when the fragment
 * explicitly declares a web process (`app.port` or `app.healthPath`), else the previous plan's
 * `app.healthCheck` (kept edit), else `{ kind: "process" }` when `facts.appKind === "worker"`.
 */
export function noWebCheckOf(input: {
  declared?: DeclaredApp | undefined;
  previous?: Pick<DeployPlan, "app"> | undefined;
  facts: Pick<ProjectFacts, "appKind">;
}): HealthCheck | undefined {
  // mailcow has a web server of its own, and OpsCrew's proxy serves nothing for it (103).
  if (input.declared?.mailServer !== undefined) return { kind: "process" };
  if (input.declared?.app?.healthCheck !== undefined) return input.declared.app.healthCheck;
  if (input.declared?.app?.port !== undefined || input.declared?.app?.healthPath !== undefined) {
    return undefined;
  }
  if (input.previous?.app.healthCheck !== undefined) return input.previous.app.healthCheck;
  if (input.facts.appKind === "worker") return { kind: "process" };
  return undefined;
}

/**
 * Plain refusal (`PHASE_PRECONDITION`, nothing written) when an app without a web process reaches
 * a target FR-6803 does not support. `targetLabel` names the target in a sentence (e.g. `"AWS"`,
 * `"Your Portainer"`), and `declaredFile` names `opscrew/declared.yaml` when the fragment set
 * `app.healthCheck`.
 */
export function refuseNoWebTarget(targetLabel: string, declaredFile?: string): OpsCrewError {
  const hint =
    declaredFile === undefined
      ? "Choose a server OpsCrew creates, your own server or your Kubernetes cluster in `opscrew interview` (or set app.port in opscrew/declared.yaml if the app serves HTTP), then run `opscrew design` again."
      : `Choose a server OpsCrew creates, your own server or your Kubernetes cluster in \`opscrew interview\`, or remove app.healthCheck from ${declaredFile} and set app.port, then run \`opscrew design\` again.`;
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `${targetLabel} is not offered for this app: ${NO_WEB_TARGET_REASON}. Nothing was written.`,
    { hint },
  );
}

/**
 * Stops design (`PHASE_PRECONDITION`, nothing written) when a no-web plan has a cron job that
 * calls an HTTP route (`route` instead of `command`, e.g. from `vercel.json`).
 */
export function requireNoWebCron(cron: readonly { name: string; route?: string }[]): void {
  const routeCron = cron.find((job) => job.route !== undefined);
  if (routeCron !== undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Cron job "${routeCron.name}" calls an HTTP route (${routeCron.route}), which cannot run when the app has no web process. Nothing was written.`,
      {
        hint: "Give the cron job a `command` instead of a `route` (or set `app.port` in opscrew/declared.yaml if the app serves HTTP), then run `opscrew design` again.",
      },
    );
  }
}

export interface OptionToPlanInput {
  facts: ProjectFacts;
  requirements: Requirements;
  now: Date;
  /** A further app's key (`app.key`), which also names it (`app.name`); none for the first app. */
  key?: string | undefined;
  codeChanges: CodeChange[];
  /** Repository signals used to pick the health path (see `collectCodeChangeSignals`). */
  signals?: CodeChangeSignals;
  /** `createdAt` of the plan being replaced, kept so the history stays readable. */
  createdAt?: string;
  /**
   * A server the user owns only (required there): how the internet reaches it, `public` or
   * `tunnel` (a Cloudflare Tunnel).
   */
  access?: OwnServerAccess;
  /**
   * A server the user owns: how the site is served. `proxy` keeps the Cloudflare domain proxied
   * (OpsCrew's web filter lets only Cloudflare in); `dns-only`, and a public server without it,
   * turns the proxy off (DNS only).
   */
  serving?: OwnServerServing;
  /**
   * A server the user owns: true when the server is an active Docker Swarm manager (`target.swarm: true`,
   * ADR 0045). Absent means standalone Compose.
   */
  ownSwarm?: boolean;
  /**
   * An existing Portainer only (required there): the environment, its architecture and the
   * redeploy and web modes from the interview's answers.
   */
  portainer?: PortainerDesignChoice;
  /** This computer only (required there): its CPU, the edge's ports and the image's source. */
  localhost?: LocalhostDesignChoice;
  /** A server-less target only (required there): the site as detection describes it. */
  serverless?: ServerlessDesignChoice;
  /** A hosting account only (required there): its target as design filled it. */
  hosting?: HostingDesignChoice;
  /** The user's Kubernetes cluster only (required there): the interview's answers about it. */
  kubernetes?: KubernetesDesignChoice;
  /** Who builds the image (`chooseBuilder`); required on every target with an image. */
  build?: BuilderChoice;
  /** What runs next to the app (`designComponents`); by default designed from the facts. */
  components?: Components;
  /**
   * The services plan.yaml places on other servers (`services[].server`, by name): Dragonfly's
   * threads there follow that server's vCPUs, not the app server's.
   */
  placed?: Readonly<Record<string, string>>;
  /**
   * Health check for an app without a web process (`app.healthCheck`, FR-6813): omits `app.port`
   * and `app.healthPath`, sets `dns.provider: "none"`, `deploy.strategy: "recreate"` with
   * {@link NO_WEB_RECREATE_NOTE}, and `app.build.probe: "none"`.
   */
  noWeb?: HealthCheck | undefined;
  /** The mail server the app is (feature 103), with `noWeb`: no image, and its own DNS name. */
  mailServer?: MailServer | undefined;
  /** Encryption at rest for the app's data on a server target (feature 081). */
  dataEncryption?: DataEncryption | undefined;
}

/**
 * The plan's target for the chosen option: a cloud server with the provider's default image and
 * the option's backups, the user's own server with its architecture and access mode (never its
 * address or login, which stay in local state), the user's Portainer with the environment and
 * the chosen modes (never its address), the user's Kubernetes cluster with its namespace (never its
 * address or context), this computer with its CPU, ports and image source, or a
 * server-less target with its site block (on Cloudflare a Worker named `appName`), or a hosting
 * account's target as design filled it.
 */
function targetFor(
  option: DesignOption,
  input: Pick<
    OptionToPlanInput,
    | "access"
    | "ownSwarm"
    | "portainer"
    | "localhost"
    | "build"
    | "serverless"
    | "hosting"
    | "kubernetes"
    | "requirements"
  >,
  components: Components,
  appName: string,
) {
  const { access, portainer } = input;
  const { target } = option;
  if (target.provider === "own") {
    if (access === undefined) {
      throw new Error("A design for a server the user owns needs its access mode.");
    }
    return {
      provider: "own",
      mode: "vps-compose",
      arch: target.architecture === "arm" ? "arm64" : "amd64",
      access,
      ...(input.ownSwarm === true ? { swarm: true } : {}),
    } as const;
  }
  if (target.provider === "localhost") {
    if (input.localhost === undefined) {
      throw new Error("A design for this computer needs its CPU and the edge's ports.");
    }
    return localhostTarget(input.localhost, {
      builder: input.build?.builder,
      cron: components.processes.cron.some((job) => job.enabled),
      sqlite: components.storage?.sqlite !== undefined,
      files: components.storage?.files !== undefined,
    });
  }
  if (target.provider === "portainer") {
    if (portainer === undefined) {
      throw new Error("A design for an existing Portainer needs the interview's answers.");
    }
    return {
      provider: "portainer",
      mode: "portainer-stack",
      environmentId: portainer.environmentId,
      arch: portainer.arch,
      redeploy: portainer.redeploy,
      web: portainer.web,
      ...(portainer.swarm === true ? { swarm: true } : {}),
    } as const;
  }
  if (isServerlessProvider(target.provider)) {
    if (input.serverless === undefined) {
      throw new Error("A design for a server-less target needs the site's detection.");
    }
    return serverlessTargetFor(
      input.serverless,
      appName,
      target.provider === "cloudflare-workers" && input.requirements.domain === undefined,
    );
  }
  if (target.provider === "hosting") {
    if (input.hosting === undefined) {
      throw new Error("A design for a hosting account needs the account's design.");
    }
    return input.hosting.target;
  }
  const { provider } = target;
  if (isManagedCloudProvider(provider)) {
    throw new Error(
      `${provider.toUpperCase()} managed-services designs are built by @opscrew/provider-${provider}, not VPS planTarget.`,
    );
  }
  if (provider === "kubernetes") {
    if (input.kubernetes === undefined) {
      throw new Error("A design for a Kubernetes cluster needs the interview's answers.");
    }
    return input.kubernetes.target;
  }
  return {
    provider,
    mode: "vps-compose",
    location: target.location,
    serverType: target.serverType,
    image: providerProfile(provider).defaultImage,
    backups: option.backups,
  } as const;
}

/**
 * Variables whose production value OpsCrew generates as a random secret: only keys the app signs
 * with itself, including those Flask loads by prefix (`FLASK_SECRET_KEY`, `FLASK_JWT_SECRET_KEY`,
 * `FLASK_WTF_CSRF_SECRET_KEY`). Another provider's key (`FLASK_STRIPE_SECRET_KEY`) is the user's.
 */
const GENERATED_SECRETS =
  /^(?:DJANGO_)?SECRET_KEY$|^(?:NEXTAUTH|AUTH|BETTER_AUTH|SESSION|JWT|COOKIE)_SECRET$|^FLASK_(?:SECRET_KEY|JWT_SECRET_KEY|WTF_CSRF_SECRET_KEY)$/;

/**
 * The settings a plain PHP app reads as Laravel does, planned `derived` when it reads them: their
 * production values are Laravel's (`fixedProductionValue`: `production`, `false`).
 */
const PLAIN_PHP_FIXED = ["APP_ENV", "APP_DEBUG"] as const;

/** The names WordPress's database login goes by (`wp-config.php`), and whether each is a secret. */
const WORDPRESS_DATABASE: readonly (readonly [string, boolean])[] = [
  ["DB_HOST", false],
  ["DB_NAME", false],
  ["DB_USER", false],
  ["DB_PASSWORD", true],
];

/**
 * The variables whose value in the app's example is the evidence that picked a service
 * (`env:DB_CONNECTION=pgsql`, `env:QUEUE_CONNECTION=redis`), when `owner`'s services give them
 * that value ({@link choosingSettingValue}).
 */
function choosingSettings(facts: ProjectFacts, owner: Pick<Components, "services">): Set<string> {
  const names = new Set<string>();
  for (const evidence of facts.services.flatMap((service) => service.evidence)) {
    const match = /^env:(\w+)=(.+)$/.exec(evidence);
    if (match?.[1] !== undefined && choosingSettingValue(match[1], owner) === match[2]) {
      names.add(match[1]);
    }
  }
  return names;
}

/** The port OpsCrew's PHP images serve on (and Railpack's, for a PHP app). */
const PHP_IMAGE_PORT = 8080;

/**
 * Port the app container listens on (static sites are served by Caddy on 8080, or on the port
 * their own Dockerfile exposes). Without one that
 * detection found: 8080 for a WordPress site unless `builder` is the user's own Dockerfile, which
 * is like any other app's there ({@link unknownPortWarning} says so), else the language's default.
 */
export function appPortFor(facts: ProjectFacts, builder?: ImageBuilder): number {
  const phpImage =
    builder !== "own-dockerfile" && facts.frameworks.some((f) => f.name === "wordpress");
  const fallback = phpImage ? PHP_IMAGE_PORT : facts.languages.includes("python") ? 8000 : 3000;
  const port = facts.port ?? fallback;
  const stack = detectStack(facts);
  if (builder === "own-dockerfile" && facts.port !== undefined) return port;
  return stack === undefined ? port : containerPort(stack, port);
}

/**
 * What design says when the image is built with the user's own Dockerfile and neither it, the code
 * nor the declared file (`declared`) says which port the app listens on: the one it planned. Undefined
 * once the port is known, plan.yaml has another one, or the app has no web process.
 */
export function unknownPortWarning(
  facts: ProjectFacts,
  app: { port?: number | undefined; build?: { builder: ImageBuilder } | undefined },
  declared: number | undefined,
): string | undefined {
  const dockerfile = facts.docker.dockerfile;
  if (facts.port !== undefined || declared !== undefined || dockerfile === undefined) {
    return undefined;
  }
  if (app.build?.builder !== "own-dockerfile") return undefined;
  if (app.port !== appPortFor(facts, "own-dockerfile")) return undefined;
  return `OpsCrew couldn't tell which port the app listens on (its analysis found none in ${dockerfile}'s EXPOSE line or in the code), so it planned port ${app.port}. If the app listens on another one, set app.port in opscrew/declared.yaml, then run opscrew design again.`;
}

/**
 * The services with the most threads (`options.threads`) of each Dragonfly that runs on a server
 * (`on`) set to that server's `vcpus`, unless plan.yaml already sets them (an edit is kept).
 */
export function withServerThreads(
  services: readonly PlanService[],
  vcpus: number,
  on: (service: PlanService) => boolean,
): PlanService[] {
  return services.map((service) =>
    service.kind === "dragonfly" && service.options.threads === undefined && on(service)
      ? { ...service, options: { ...service.options, threads: vcpus } }
      : service,
  );
}

/**
 * The app's variables as detection and `owner`'s services give them, by name: the user's own, the
 * keys OpsCrew generates, and what the deployment fills, a name a service's `variables` maps
 * included. `hosting`: the app runs on a hosting account, whose WordPress keeps its own settings;
 * `phpFpm`: OpsCrew's PHP-FPM image builds it.
 */
export function detectedAppEnv(
  facts: ProjectFacts,
  components: Pick<Components, "services">,
  options: { hosting?: boolean; phpFpm?: boolean } = {},
): Map<string, DeployPlan["app"]["env"][number]> {
  const env = new Map<string, DeployPlan["app"]["env"][number]>();
  const mapped = mappedServiceVariables(components.services);
  for (const variable of facts.envVars) {
    if (variable.name === "PORT") continue;
    // A name a service's `variables` maps is the service's, whatever detection makes of it (#803).
    const by = mapped.get(variable.name);
    if (by !== undefined) {
      env.set(variable.name, derived(variable.name, variable.secretLikely || by.secret));
      continue;
    }
    // The app's own names for the database and Redis URLs are filled from the services OpsCrew
    // runs (FR-814), whatever default the code has for development, unless a committed example
    // gives the variable another kind of URL (`CELERY_BROKER_URL=amqp://…`). It is a secret when
    // the address carries the service's login (Postgres, Redis 8, Dragonfly).
    const service = serviceUrlKind(variable.name);
    const running = service === undefined ? undefined : urlService(components, service);
    if (
      running !== undefined &&
      (variable.urlScheme === undefined || variable.urlScheme === service)
    ) {
      env.set(variable.name, derived(variable.name, hasLogin(running)));
      continue;
    }
    env.set(variable.name, {
      name: variable.name,
      secret: variable.secretLikely,
      // Host lists and APP_URL come from the deployment (its domain or server), never from the
      // user.
      source: GENERATED_SECRETS.test(variable.name)
        ? "generated"
        : addressVariable(variable.name) &&
            variable.name !== "DEFAULT_URI" &&
            variable.name !== "WP_HOME" &&
            variable.name !== "PHX_HOST"
          ? "derived"
          : "user",
      // A code default for a secret is a development placeholder: production needs a value.
      ...(variable.hasDefault === true && !variable.secretLikely ? { optional: true } : {}),
    });
  }
  // Frameworks that start in development get their production settings, and every framework in
  // FRAMEWORK_ENV the keys it signs with.
  for (const framework of facts.frameworks) {
    const defaults = FRAMEWORK_ENV[framework.name];
    for (const name of Object.keys(defaults?.fixed ?? {})) env.set(name, derived(name, false));
    for (const name of Object.keys(defaults?.generated ?? {})) {
      env.set(name, { name, secret: true, source: "generated" });
    }
  }
  // OpsCrew's wp-config.php reads WordPress's database login from these (083): the SQL database
  // OpsCrew runs fills them (serviceAppVariables, below), else the user gives them. On a hosting
  // account WordPress keeps its own wp-config.php, whose names the account's database fills.
  if (!options.hosting && facts.frameworks.some((f) => f.name === "wordpress")) {
    for (const [name, secret] of WORDPRESS_DATABASE) {
      env.set(name, { name, secret, source: "user" });
    }
    // The site's address, from the deployment like APP_URL: OpsCrew's wp-config.php and
    // Bedrock's settings read it, and the image sets WP_SITEURL from it.
    env.set("WP_HOME", derived("WP_HOME", false));
    // OpsCrew's PHP-FPM image sets WP_SITEURL from WP_HOME (Bedrock's `/wp`); Railpack's doesn't.
    if (options.phpFpm) env.delete("WP_SITEURL");
  }
  // A plain PHP app that reads Laravel's names for them gets the same production values.
  if (facts.webRoot !== undefined) {
    for (const name of PLAIN_PHP_FIXED) if (env.has(name)) env.set(name, derived(name, false));
  }
  // Symfony (083) runs with APP_ENV=prod on every builder (`assembleAppEnv` gives a plan with a
  // derived DEFAULT_URI Symfony's `prod`, not Laravel's `production`): Railpack's image has no
  // .env.local.php, so Dotenv would read the committed .env's `dev`; PHP-FPM's image compiled
  // `prod` and takes it. Its router reads DEFAULT_URI at boot: the app's address.
  if (facts.frameworks.some((f) => f.name === "symfony")) {
    env.set("APP_ENV", derived("APP_ENV", false));
    env.set("DEFAULT_URI", derived("DEFAULT_URI", false));
  }
  // Phoenix (087) reads PHX_HOST in config/runtime.exs for Endpoint url: [host: host] and
  // check_origin matching; without it mix phx.gen.release falls back to "example.com" and
  // LiveView/Channel WebSockets fail with 403.
  if (facts.frameworks.some((f) => f.name === "phoenix")) {
    env.set("PHX_HOST", derived("PHX_HOST", false));
  }
  // A value of the app's example that chose a service (`DB_CONNECTION=pgsql`) stays that value,
  // even where the code has a default: without it, the app would not use the service.
  for (const name of choosingSettings(facts, components)) env.set(name, derived(name, false));
  return env;
}

/**
 * Turns the chosen option into `opscrew/plan.yaml` content: app (name, port, health path, release
 * command, memory limit, environment variable names, and as `sharedPaths` the workspace packages
 * its build uses), target (the option's provider and its default image; for the user's own
 * server its architecture and `input.access`), the components
 * (`input.components`: workers, cron jobs, services and storage), cost, code changes, DNS from the
 * requirements and GitHub Actions + GHCR for CI/CD, with deploy tags and signing as the interview
 * answered. The image's builder comes from `input.build` (Buildpacks and Railpack build an app in a
 * subfolder from that folder), and the deploy strategy from the option's server and SQLite
 * (`deployStrategyFor`). The variables the services and the object storage fill come from the
 * catalog ({@link serviceAppVariables}), a WordPress app off a hosting account always gets its
 * database login's names ({@link WORDPRESS_DATABASE}), and `CRON_SECRET` is generated for route
 * jobs. Host lists and `APP_URL`, a plain PHP app's `APP_ENV` and `APP_DEBUG` (a Symfony app's
 * `APP_ENV`, `prod`, and `DEFAULT_URI`), and the values of
 * the app's example that chose a service ({@link choosingSettings}) are derived; a plain PHP app
 * built by Railpack gets its web root (`app.build.webRoot`). Every documented default is filled by
 * `DeployPlanSchema`.
 * @throws ZodError when the result is not a valid plan (a bug, never user input).
 */
export function optionToPlan(option: DesignOption, input: OptionToPlanInput): DeployPlan {
  const { facts, requirements } = input;
  const now = input.now.toISOString();
  const components = input.components ?? designComponents({ facts, requirements }).components;

  const env = detectedAppEnv(facts, components, {
    hosting: input.hosting !== undefined,
    phpFpm: input.build?.php?.phpRuntime === "php-fpm",
  });
  const { build, serverless, hosting, noWeb, mailServer } = input;
  if (noWeb !== undefined) requireNoWebCron(components.processes.cron);
  // Vercel's cron jobs send the generated secret the app checks (FR-1309).
  if (
    noWeb === undefined &&
    components.processes.cron.some((job) => job.enabled && job.route !== undefined)
  ) {
    env.set("CRON_SECRET", { name: "CRON_SECRET", secret: true, source: "generated" });
  }
  // A server-less site is published on its domain by Cloudflare (always behind its proxy) or by
  // GitHub (DNS only), and builds no image; so is an app on a hosting account, whose hostname is
  // DNS only (the account serves it with its own certificate).
  const pages = serverless?.provider === "github-pages";
  // A server the user owns serves directly behind Cloudflare's proxy only with OpsCrew's web
  // filter (the explicit `proxy` choice); otherwise a public server is DNS only.
  const ownDirect = option.target.provider === "own" && input.access === "public";
  const webFilter = noWeb === undefined && ownDirect && input.serving === "proxy";
  // In a Portainer or a Kubernetes cluster only the tunnel goes through Cloudflare: OpsCrew cannot
  // keep visitors from going around Cloudflare's proxy on a host it does not manage, so the other
  // modes are DNS only.
  const dnsOnly =
    pages ||
    hosting !== undefined ||
    (ownDirect && !webFilter) ||
    (input.kubernetes !== undefined && input.kubernetes.target.tunnel === undefined) ||
    (option.target.provider === "portainer" && input.portainer?.web.mode !== "tunnel");
  const onCloudflare =
    noWeb === undefined && requirements.dnsProvider === "cloudflare"
      ? requirements.domain
      : undefined;
  // A Worker's custom domain gets a certificate of its own, so any depth below the zone works.
  if (onCloudflare !== undefined && !dnsOnly && serverless === undefined) {
    refuseDeepDomain(onCloudflare, option.target.provider, input.access);
  }
  const dns: Record<string, unknown> =
    mailServer !== undefined
      ? {
          provider: requirements.dnsProvider === "cloudflare" ? "cloudflare" : "none",
          domain: mailServer.hostname,
          proxied: false,
        }
      : noWeb !== undefined
        ? { provider: "none", proxied: false }
        : onCloudflare !== undefined
          ? { provider: "cloudflare", domain: onCloudflare, ...(dnsOnly ? { proxied: false } : {}) }
          : {
              // Without Cloudflare nothing proxies the traffic, so HTTP must stay open to everyone.
              provider: "none",
              proxied: false,
              ...(requirements.domain !== undefined ? { domain: requirements.domain } : {}),
            };

  let buildContext: string;
  if (serverless !== undefined) buildContext = serverless.site.dir;
  else if (hosting !== undefined) buildContext = hosting.buildContext;
  else if (mailServer !== undefined) buildContext = facts.appDir;
  else if (build !== undefined) buildContext = buildContextFor(facts, build.builder);
  else throw new Error("A design for a target with an image needs its image builder.");
  const releaseCommand =
    serverless === undefined && mailServer === undefined
      ? releaseCommandInImage(facts, build)
      : undefined;
  const migrations = migrationsInImage(facts, releaseCommand, build);
  const tags = requirements.deployTags;
  // The user's own Dockerfile is built where detection found it; OpsCrew's goes into the app's
  // folder. A server-less site is built in its own folder, with no Dockerfile.
  const dockerfile =
    build === undefined
      ? undefined
      : build.builder === "own-dockerfile" && facts.docker.dockerfile !== undefined
        ? facts.docker.dockerfile
        : appDirOf(facts) !== "."
          ? appDockerfile(facts).path
          : undefined;
  // A further app is named after its key, which is unique in the repository; the first app after
  // what detection found.
  const { key } = input;
  const name = key ?? appNameFor(facts);

  // Absolute folders come from the user's own Dockerfile and apply only on a target with volumes
  // built from that Dockerfile.
  const canUseAbsoluteStorage =
    serverless === undefined && hosting === undefined && build?.builder === "own-dockerfile";
  const plannedStorage = (() => {
    // How a snapshot copies the folders comes last, from `opscrew/declared.yaml` or a plan.
    const raw = withoutFolderCopies(components.storage);
    if (raw === undefined) return undefined;
    const next: NonNullable<DeployPlan["storage"]> = {
      ...(raw.objectStorage === undefined ? {} : { objectStorage: raw.objectStorage }),
    };
    for (const kind of ["sqlite", "files"] as const) {
      const entry = raw[kind];
      if (entry !== undefined && (canUseAbsoluteStorage || !entry.dir.startsWith("/"))) {
        next[kind] = entry;
      }
    }
    return Object.keys(next).length > 0 ? next : undefined;
  })();

  const plan = DeployPlanSchema.parse({
    schemaVersion: 1,
    createdAt: input.createdAt ?? now,
    updatedAt: now,
    app: {
      name,
      ...(key === undefined ? {} : { key }),
      ...(noWeb === undefined
        ? {
            port: appPortFor(facts, build?.builder),
            healthPath: healthRouteFor(facts, input.signals).path,
          }
        : { healthCheck: noWeb }),
      buildContext,
      ...(dockerfile !== undefined ? { dockerfile } : {}),
      // The local workspace packages the build uses: a change to them deploys the app too.
      ...(facts.workspacePackages !== undefined ? { sharedPaths: facts.workspacePackages } : {}),
      // Database migrations, run before each new version takes traffic (FR-813).
      ...(releaseCommand !== undefined ? { releaseCommand } : {}),
      // How a rollback undoes them, when their tool can.
      ...(migrations !== undefined ? { migrations } : {}),
      memoryMb: components.app.memoryMb,
      env: [...env.values()],
      ...(build === undefined
        ? {}
        : {
            build:
              noWeb === undefined
                ? appBuildOf(build, facts)
                : { ...appBuildOf(build, facts), probe: "none" as const },
          }),
    },
    target: targetFor(option, input, components, name),
    deploy:
      noWeb === undefined
        ? deployStrategyFor(
            option,
            plannedStorage?.sqlite !== undefined,
            false,
            input.portainer?.swarm === true,
          )
        : {
            strategy: "recreate" as const,
            reason: mailServer === undefined ? NO_WEB_RECREATE_NOTE : MAIL_SERVER_RECREATE_NOTE,
          },
    ...(mailServer === undefined ? {} : { mailServer }),
    processes: components.processes,
    // Only a server's vCPUs are known: not a Portainer host's or this computer's. A service placed
    // on another server takes that server's (`designPlacement`).
    services: onOneServer(option.target.provider)
      ? withServerThreads(
          components.services,
          option.target.vcpus,
          (service) => input.placed?.[service.name] === undefined,
        )
      : components.services,
    externalServices: [...components.externalServices],
    ...(plannedStorage === undefined ? {} : { storage: plannedStorage }),
    ...(input.dataEncryption === undefined ? {} : { dataEncryption: input.dataEncryption }),
    cost: option.cost,
    codeChanges: input.codeChanges,
    dns,
    ...(webFilter ? { security: { httpAllowedFrom: "edge" } } : {}),
    // GitHub Pages' hostnames are DNS-only, and a workers.dev-only site has no Cloudflare zone,
    // so Cloudflare's WAF custom rules do not apply to either.
    ...(pages || (serverless?.provider === "cloudflare-workers" && onCloudflare === undefined)
      ? { security: { wafCustomRules: false } }
      : {}),
    cicd: {
      provider: DEFAULT_CICD_PROVIDER,
      registry: CICD_HOSTS[DEFAULT_CICD_PROVIDER].registry,
      branch: defaultBranchOf(facts),
      deployTags: {
        enabled: mailServer === undefined && tags !== undefined && tags !== "off",
        release: mailServer === undefined && tags === "tag-and-release",
      },
    },
    // cosign signs an image, and neither a server-less site nor a hosting account has one.
    supplyChain: {
      sign:
        serverless === undefined &&
        hosting === undefined &&
        mailServer === undefined &&
        (requirements.signImages ?? false),
    },
  });
  for (const variable of storageEnv(facts, plan)) env.set(variable.name, variable);
  // SQLite and kept folders' volumes need the folder the app runs in (the user's own Dockerfile
  // needs a literal WORKDIR): the seal returns to it after creating the volume folders, and
  // OpsCrew checks that a volume never hides the app's code. A hosting account keeps relative
  // folders beside its releases, with no image.
  const sqlite = plannedStorage?.sqlite;
  const files = plannedStorage?.files;
  const move = sqlite === undefined ? undefined : sqliteMove(facts);
  const formatDir = (dir: string) => (dir.startsWith("/") ? dir : `${dir}/`);
  if (
    hosting === undefined &&
    (sqlite !== undefined || files !== undefined) &&
    appRoot(plan) === undefined
  ) {
    const unknown = `OpsCrew does not know the folder the app runs in, because the last stage of your Dockerfile (${plan.app.dockerfile}) has no WORKDIR with an absolute path. plan.yaml was not changed.`;
    throw new OpsCrewError(
      "INVALID_INPUT",
      sqlite === undefined
        ? `The app keeps the folder ${formatDir((files as NonNullable<typeof files>).dir)} on a persistent volume, but ${unknown}`
        : move === undefined
          ? `The app keeps its SQLite database in ${formatDir(sqlite.dir)} on a persistent volume, but ${unknown}`
          : `The app keeps its SQLite database in ${move.from}/, which also holds the app's own files, so OpsCrew would move it to ${formatDir(sqlite.dir)} and point ${move.variable} there. It cannot: ${unknown}`,
      {
        hint: `Add a WORKDIR with an absolute path to the last stage of ${plan.app.dockerfile} (for example WORKDIR /app), then run \`opscrew analyze\` and \`opscrew design\` again.`,
      },
    );
  }
  if (move !== undefined) env.set(move.variable, derived(move.variable, false));
  // What the services give the app, from the catalog (FR-1314); a secret shows as SECRET.
  const SECRET = "\u0000secret\u0000";
  for (const [name, value] of serviceAppVariables(plan, () => SECRET)) {
    env.set(name, derived(name, value.includes(SECRET)));
  }
  // A hosting account's database fills its settings, which provision writes there.
  if (hosting !== undefined) {
    for (const [name, secret] of hostingDatabaseVariables(facts, hosting.target)) {
      env.set(name, derived(name, secret));
    }
  }
  return DeployPlanSchema.parse({
    ...plan,
    app: {
      ...plan.app,
      env: [...env.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
    },
  });
}

/**
 * The object storage variables of the app (plan.md "6."): the keys, `AWS_REGION`,
 * `AWS_ENDPOINT_URL_S3` and the bucket and endpoint names the app reads, plus Laravel's region
 * and path-style switch when it reads them. All are derived: from the bucket, from the key
 * provision asks the user for once (and R2's endpoint from the Cloudflare account), or for Garage
 * from its catalog entry.
 */
function storageEnv(facts: ProjectFacts, plan: DeployPlan): DeployPlan["app"]["env"] {
  const storage = plan.storage?.objectStorage;
  if (storage === undefined) return [];
  const names = new Set([
    ...STORAGE_VARIABLES,
    ...(facts.objectStorage?.variables ?? []),
    ...facts.envVars
      .map((variable) => variable.name)
      .filter((name) => name === "AWS_DEFAULT_REGION" || name === "AWS_USE_PATH_STYLE_ENDPOINT"),
  ]);
  return [...names].flatMap((name) => {
    const kind = storageVariableKind(name);
    if (kind === undefined) return [];
    return [derived(name, kind === "key")];
  });
}

/**
 * Stops design, before plan.yaml is written, when Cloudflare would serve the domain (proxied or
 * through the tunnel) more than one level below its likely zone, where Cloudflare's free
 * certificate does not reach. Provision checks the real zone again through the plan schema.
 */
function refuseDeepDomain(
  domain: string,
  provider: DesignOption["target"]["provider"],
  access: OwnServerAccess | undefined,
): void {
  const otherwise =
    provider === "portainer"
      ? "serve it with Caddy or your own reverse proxy and DNS only (portainer.web caddy or proxy)"
      : provider === "kubernetes"
        ? "serve it through your Ingress controller with DNS only (kubernetes.web ingress)"
        : provider !== "own"
          ? "answer other for dnsProvider to manage its DNS yourself, without Cloudflare's proxy"
          : access === "tunnel"
            ? "if the internet can reach your server, serve it with DNS only (server.reachable yes, server.serve dns-only)"
            : "serve it with DNS only (server.serve dns-only)";
  const problem = deepDomainProblem(domain, otherwise);
  if (problem === undefined) return;
  throw new OpsCrewError("INVALID_INPUT", `${problem.reason}. plan.yaml was not changed.`, {
    hint: `In \`opscrew interview\`, ${problem.next}.`,
  });
}

/** A variable the deployment fills. */
export function derived(name: string, secret: boolean): DeployPlan["app"]["env"][number] {
  return { name, secret, source: "derived" };
}
