// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Swarm stack YAML, GitHub Actions, and POSIX shell syntax, not JS templates.
/**
 * Pull-request previews (`environment.previews`) on the user's own Docker Swarm (Feature 113,
 * T11312, FR-11314, ADR 0026 & ADR 0045 amendment).
 *
 * Security & isolation invariants:
 * - Each PR preview deploys as its own isolated Swarm stack `opscrew-<app>-pr-<N>` (`replicas: 1`,
 *   `dataNodeId`-pinned stateful services, own `edge`/`internal` overlay networks, memory limits).
 * - On Own Swarm, CI uses a dedicated forced-command SSH key
 *   (`restrict,command="/usr/local/libexec/opscrew-swarm-preview <app>"`) enforcing the SHA-256
 *   verified ADR 0026 preview recipe (max concurrent previews, strict `opscrew-<app>-pr-` prefix,
 *   memory/TTL caps, cluster guard, never touching production or other stacks).
 * - The forced command renders the stack itself from the approved recipe and accepts ONLY a pull
 *   request number and a `sha256:<64 hex>` image digest (for `up`), a PR number (for `down`), or
 *   `list`. Stack files, options/flags, paths, and image tags are all refused before Docker runs.
 * - On Portainer Swarm, previews stay refused with a plain explanation of why and what to use
 *   instead (T11327, after 0.2.18).
 */
import { OpsCrewError, sha256Hex } from "@opscrew/core";
import {
  type DeployPlan,
  type Previews,
  previewWorkflowPathFor,
  webProcessOf,
} from "@opscrew/plan-schema";
import { parse, stringify } from "yaml";
import { ACTIONS, IMAGES } from "../pins";
import { type PreviewEnvTemplates, previewRecipeDir, previewTemplatePlan } from "../previews";
import {
  PREVIEW_SECRET_NAME,
  PREVIEW_SECRET_PLACEHOLDER,
  previewGenerate,
  previewSecretFill,
} from "../previews/script";
import { wrongTarget } from "../providers";
import { releaseLimitMinutes } from "../release-task/limit";
import { cloudflaredService, serviceLogging } from "../runtime/services";
import { CONNECTOR_MEMORY_MB } from "../tunnel";
import type { RenderContext, RenderedFile } from "../types";
import { buildJob, buildReads } from "../workflow/build";
import { onForge } from "../workflow/forgejo-gitea";
import { checkSshPort, sshKeySetup, sshOptsLine } from "../workflow/index";
import { pushPaths } from "../workflow/paths";
import { PREVIEW_ARTIFACT_FILE, previewArtifactName } from "../workflow/preview";
import { previewImagesScript } from "../workflow/preview-images";
import {
  block,
  CHECK_IMAGE,
  DEPLOY_SECRETS,
  githubEnvironment,
  job,
  opscrew,
  planFilePath,
  provisionCommand,
  run,
  secret,
} from "../workflow/shared";
import { templateOf } from "../workflow/template";
import type { SwarmRefusal } from "./ignored";
import { SWARM_RELEASE_SERVICE, SWARM_RUN_VARIABLE, SWARM_SEED_SERVICE } from "./one-shot";
import { isOwnSwarmPlan } from "./own";
import { renderSwarmStack, swarmStackEnvKeys } from "./stack";
import { swarmAppVariable } from "./variables";

/** Path of the root-owned forced-command helper on the Own Swarm manager (ADR 0045). */
export const SWARM_PREVIEW_HELPER_PATH = "/usr/local/libexec/opscrew-swarm-preview";

/** Root-owned directory holding each preview environment's approved SHA-256 recipe manifest. */
export const SWARM_PREVIEW_MANIFEST_DIR = "/etc/opscrew/swarm-previews";

/** Strict Swarm node ID pattern (`docker info` -> `Swarm.NodeID`). */
const NODE_ID_RE = /^[a-z0-9]{25}$/;

/** Strict Swarm preview app name pattern (at most 31 chars so `opscrew-<app>-pr-<6 digits>` fits). */
const SWARM_PREVIEW_APP_RE = /^[a-z0-9][a-z0-9-]{0,30}$/;

/** Valid GHCR image repository without tag/digest. */
const IMAGE_NAME_RE = /^ghcr\.io(?:\/[a-z0-9][a-z0-9._-]*){2,3}$/;

/** `<owner>/<repo>` as GitHub names them. */
const REPOSITORY_RE = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;

/** Sentinel tokens matching `packages/iac-templates/src/previews/index.ts`. */
const NUMBER_TOKEN = "xnumbx";
const RANDOM_TOKEN = "xrandpartx";
const IMAGE_DIGEST_SENTINEL = `sha256:${"0".repeat(64)}`;
/** Stands for what tells one start of a preview from the next (`OPSCREW_RUN`), `@RUN@` in a file. */
const RUN_SENTINEL = "xrunx";
const SECRET_PLACEHOLDERS = new RegExp(PREVIEW_SECRET_PLACEHOLDER, "g");

/** Strict stack prefix for every pull-request preview stack of `app`: `opscrew-<app>-pr-`. */
export function swarmPreviewStackPrefix(app: string): string {
  if (!SWARM_PREVIEW_APP_RE.test(app)) {
    throw wrongTarget(`Invalid Swarm preview app name ${JSON.stringify(app)}.`);
  }
  return `opscrew-${app}-pr-`;
}

/** Isolated Swarm stack name for PR `prNumber` of `app`: `opscrew-<app>-pr-<N>`. */
export function swarmPreviewStackName(app: string, prNumber: number): string {
  if (!Number.isInteger(prNumber) || prNumber < 1 || prNumber > 999_999) {
    throw wrongTarget(`Invalid pull request number ${JSON.stringify(prNumber)}.`);
  }
  return `${swarmPreviewStackPrefix(app)}${prNumber}`;
}

/** External overlay network shared between the preview edge proxy and PR preview `app` services. */
export function swarmPreviewEdgeNetwork(app: string): string {
  if (!SWARM_PREVIEW_APP_RE.test(app)) {
    throw wrongTarget(`Invalid Swarm preview app name ${JSON.stringify(app)}.`);
  }
  return `opscrew-${app}-preview-edge`;
}

/** Dedicated Swarm stack running Caddy (and optional cloudflared) that routes PR preview domains. */
export function swarmPreviewEdgeStackName(app: string): string {
  if (!SWARM_PREVIEW_APP_RE.test(app)) {
    throw wrongTarget(`Invalid Swarm preview app name ${JSON.stringify(app)}.`);
  }
  return `opscrew-${app}-preview-edge`;
}

/** Whether visitors reach the previews through a Cloudflare Tunnel, which ends TLS. */
function previewsThroughTunnel({ target }: Pick<DeployPlan, "target">): boolean {
  if (target.provider === "portainer") return target.web.mode === "tunnel";
  return target.provider === "own" && target.access === "tunnel";
}

/** Valid POSIX SSH username (`deploy`, `ubuntu`, `root`, etc.). */
const SSH_USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/;

function checkSshUser(sshUser = "deploy"): string {
  if (!SSH_USER_RE.test(sshUser)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Invalid SSH login user ${JSON.stringify(sshUser)} for Swarm previews.`,
    );
  }
  return sshUser;
}

/** Rendered per-app Swarm preview edge stack (Caddy pinned to `dataNodeId` + optional tunnel). */
export interface RenderedSwarmPreviewEdgeStack {
  stackName: string;
  stackYaml: string;
  stackSha256: string;
  caddyfile: string;
  caddyfileSha256: string;
  caddyfileConfigName: string;
  tunnelMode: boolean;
}

/**
 * Renders the per-app Swarm preview edge stack (`opscrew-<app>-preview-edge`, B1):
 * - Runs Caddy pinned to `dataNodeId` (`replicas: 1`, `order: stop-first`), joined to the external
 *   `opscrew-<app>-preview-edge` overlay network, mounting the preview `sites/` folder read-only
 *   and importing `/etc/caddy/sites/*.caddy`.
 * - In `origin-ca` TLS mode, mounts the origin-ca certificate directory read-only at
 *   `/etc/caddy/tls/<app>`.
 * - In Cloudflare Tunnel mode (`target.access === "tunnel"`), disables Caddy auto-HTTPS and adds a
 *   `cloudflared` service on `preview_edge` reading `${CLOUDFLARE_TUNNEL_TOKEN}`.
 */
export function renderSwarmPreviewEdgeStack(
  plan: DeployPlan,
  options: {
    dataNodeId: string;
    tlsMode?: "origin-ca" | "acme";
    sitesDir?: string;
    originTlsDir?: string;
  },
): RenderedSwarmPreviewEdgeStack {
  if (!SWARM_PREVIEW_APP_RE.test(plan.app.name)) {
    throw wrongTarget(`Invalid Swarm preview app name ${JSON.stringify(plan.app.name)}.`);
  }
  if (!NODE_ID_RE.test(options.dataNodeId)) {
    throw wrongTarget(`"${options.dataNodeId}" is not a Docker Swarm node ID.`);
  }
  const stackName = swarmPreviewEdgeStackName(plan.app.name);
  const edgeNetwork = swarmPreviewEdgeNetwork(plan.app.name);
  const tunnelMode = previewsThroughTunnel(plan);
  const sitesDir = options.sitesDir ?? `/srv/apps/${plan.app.name}/previews/sites`;
  const originTlsDir = options.originTlsDir ?? `/srv/apps/${plan.app.name}/previews/edge/tls`;

  const caddyfile = [
    `# Generated by OpsCrew: Swarm preview edge Caddyfile for ${plan.app.name} (B1).`,
    "{",
    "\tadmin localhost:2019",
    ...(tunnelMode ? ["\tauto_https off"] : []),
    "}",
    "",
    "import /etc/caddy/sites/*.caddy",
    "",
  ].join("\n");
  const caddyfileSha256 = sha256Hex(caddyfile);
  const caddyfileConfigName = `${`opscrew-${plan.app.name}-preview-caddy`.slice(0, 51)}-${caddyfileSha256.slice(0, 12)}`;

  const caddyVolumes: unknown[] = [
    `${sitesDir}:/etc/caddy/sites:ro`,
    "caddy_data:/data",
    "caddy_config:/config",
    ...(options.tlsMode === "origin-ca"
      ? [`${originTlsDir}:/etc/caddy/tls/${plan.app.name}:ro`]
      : []),
  ];

  const services: Record<string, Record<string, unknown>> = {
    caddy: {
      image: IMAGES.caddy.ref,
      ...(tunnelMode ? {} : { ports: ["80:80", "443:443", "443:443/udp"] }),
      configs: [{ source: "caddyfile", target: "/etc/caddy/Caddyfile" }],
      volumes: caddyVolumes,
      cap_drop: ["ALL"],
      cap_add: ["NET_BIND_SERVICE"],
      logging: serviceLogging(),
      networks: ["preview_edge"],
      deploy: {
        mode: "replicated",
        replicas: 1,
        update_config: {
          parallelism: 1,
          delay: "5s",
          failure_action: "pause",
          order: "stop-first",
        },
        restart_policy: { condition: "any", delay: "5s" },
        resources: { limits: { memory: "128M" } },
        placement: {
          constraints: [`node.id == ${options.dataNodeId}`],
        },
      },
    },
  };

  if (tunnelMode) {
    const cfRaw = cloudflaredService(
      { environment: { TUNNEL_TOKEN: "${CLOUDFLARE_TUNNEL_TOKEN}" } },
      false,
    ) as Record<string, unknown>;
    const { mem_limit: _m, restart: _r, security_opt: _s, ...cfSwarm } = cfRaw;
    services.cloudflared = {
      ...cfSwarm,
      networks: ["preview_edge"],
      logging: serviceLogging(),
      deploy: {
        mode: "replicated",
        replicas: 1,
        update_config: {
          parallelism: 1,
          delay: "5s",
          failure_action: "rollback",
          order: "start-first",
        },
        restart_policy: { condition: "any", delay: "5s" },
        resources: { limits: { memory: `${CONNECTOR_MEMORY_MB}M` } },
      },
    };
  }

  const doc = {
    version: "3.8",
    services,
    networks: {
      preview_edge: {
        external: true,
        name: edgeNetwork,
      },
    },
    volumes: {
      caddy_data: {},
      caddy_config: {},
    },
    configs: {
      caddyfile: {
        name: caddyfileConfigName,
        file: "./Caddyfile",
      },
    },
  };
  const stackYaml = [
    `# Generated by OpsCrew: per-app Swarm preview edge stack (${stackName}, B1).`,
    stringify(doc, { lineWidth: 0 }),
  ].join("\n");

  return {
    stackName,
    stackYaml,
    stackSha256: sha256Hex(stackYaml),
    caddyfile,
    caddyfileSha256,
    caddyfileConfigName,
    tunnelMode,
  };
}

/** Authorized-keys forced command line for Own Swarm PR previews (ADR 0026 & ADR 0045). */
export function swarmPreviewKeyLine(publicKey: string, repository: string, app: string): string {
  if (!SWARM_PREVIEW_APP_RE.test(app)) {
    throw wrongTarget(`Invalid Swarm preview app name ${JSON.stringify(app)}.`);
  }
  if (!REPOSITORY_RE.test(repository)) {
    throw wrongTarget(`${JSON.stringify(repository)} is not a GitHub repository name.`);
  }
  const trimmedKey = publicKey.trim().split(/\s+/).slice(0, 2).join(" ");
  return `restrict,command="${SWARM_PREVIEW_HELPER_PATH} ${app}" ${trimmedKey} opscrew-swarm-preview:${repository}:${app}`;
}

/** Stops for a plan whose previews don't run on the user's own Swarm. */
function requireOwnSwarm(plan: DeployPlan): void {
  if (!isOwnSwarmPlan(plan)) {
    throw wrongTarget(`${planFilePath(plan)} has no previews on a Docker Swarm of the user's own.`);
  }
}

/** Canonical plain-English refusal for pull-request previews on Portainer Swarm (FR-11314). */
export const PORTAINER_SWARM_PREVIEWS_REFUSAL: SwarmRefusal = {
  problem:
    "previews of pull requests (environment.previews) on a Portainer Swarm: Portainer's stack webhook can only redeploy one pre-existing stack, and creating per-PR stacks from CI would need a PORTAINER_API_KEY in GitHub Actions (which cannot be scoped to preview bounds) or a Docker-socket preview gate outside ADR 0026",
  fix: "run pull-request previews on your own Docker Swarm over SSH (target.provider: own, target.swarm: true) or on a standalone Docker Compose server instead",
};

/**
 * Plain-English refusal for `environment.previews` on Portainer Swarm (FR-11314, ADR 0012
 * addendum, gated by T11327 after 0.2.18). Returns `undefined` when `plan` is not a Portainer
 * Swarm plan with previews enabled.
 */
export function portainerSwarmPreviewsRefusal(plan: DeployPlan): SwarmRefusal | undefined {
  if (plan.environment?.previews === undefined) return undefined;
  if (isOwnSwarmPlan(plan)) return undefined;
  return PORTAINER_SWARM_PREVIEWS_REFUSAL;
}

/** What a Swarm's preview recipe needs besides the plan. */
export interface SwarmPreviewRecipeOptions {
  /** GitHub repository `<owner>/<repo>`. */
  repository: string;
  /** GHCR image name without tag/digest: `ghcr.io/<owner>/<repo>[/<key>]`. */
  imageName: string;
  /** Swarm cluster ID (`docker info` -> `Swarm.Cluster.ID`). */
  clusterId: string;
  /** Pinned Swarm data-node ID (`docker info` -> `Swarm.NodeID`, 25 lowercase alphanumerics). */
  dataNodeId: string;
  /**
   * Per-preview env templates (`@SECRET:<name>:<format>@` placeholders, zero plaintext values). A
   * Swarm stack has no env files, so of these only `app` and `stack` reach the server.
   */
  env: PreviewEnvTemplates;
  /**
   * The most memory (MB) one preview's services may have together, which the server checks before
   * each start; what the rendered services add up to ({@link previewMemoryMb}) when absent.
   */
  memoryCapMb?: number;
  /** Optional TLS mode for the preview edge Caddy site (`origin-ca` or `acme`). */
  tlsMode?: "origin-ca" | "acme";
  /**
   * An own Swarm's login GitHub's key asks as, default `deploy`: the hourly cleanup runs as the
   * same one, so that neither leaves files the other can't change.
   */
  sshUser?: string;
}

/** A preview recipe as the server or the gate gets it: {@link renderSwarmPreviewHelperScript} runs it. */
export interface SwarmPreviewRecipe {
  /** Repo-relative recipe files (`opscrew/environments/<env>/previews/...`). */
  repoFiles: RenderedFile[];
  /** Relative path -> content map under `/srv/apps/<app>/previews/` (covered by `manifest`). */
  recipeFiles: Record<string, string>;
  /** Canonical sorted SHA-256 manifest written to `/etc/opscrew/swarm-previews/<app>.sha256`. */
  manifest: string;
  /** SHA-256 hex digest of `manifest`. */
  manifestSha256: string;
  /** The most memory (MB) one preview's services may have together (`MEMORY_CAP_MB`). */
  memoryCapMb: number;
}

/** Rendered Own Swarm preview recipe artifacts ready for repository commit and host-plan install. */
export interface RenderedSwarmPreviewRecipe extends SwarmPreviewRecipe {
  /** Root-owned forced-command helper installed at `/usr/local/libexec/opscrew-swarm-preview`. */
  helperScript: string;
  /** Systemd oneshot service unit for hourly idle-preview cleanup (`gc`). */
  gcServiceName: string;
  gcServiceUnit: string;
  /** Systemd timer unit triggering `gcServiceName` hourly. */
  gcTimerName: string;
  gcTimerUnit: string;
  /** Per-app Swarm preview edge stack (Caddy pinned to `dataNodeId` + optional tunnel, B1). */
  edgeStack: RenderedSwarmPreviewEdgeStack;
}

function checkEnvTemplates(files: Readonly<Record<string, string>>): void {
  const formats = new Map<string, string>();
  for (const [file, text] of Object.entries(files)) {
    const placeholders = [...text.matchAll(SECRET_PLACEHOLDERS)];
    if (placeholders.length !== text.split("@SECRET:").length - 1) {
      throw wrongTarget(
        `The Swarm preview env template ${file} holds an @SECRET: placeholder the server can't fill.`,
      );
    }
    for (const [placeholder, format = ""] of placeholders) {
      const [, name = ""] = placeholder.split(":");
      if (!PREVIEW_SECRET_NAME.test(name)) {
        throw wrongTarget(
          `The Swarm preview env template ${file} names a generated value ${name}, which is invalid.`,
        );
      }
      if ((formats.get(name) ?? format) !== format) {
        throw wrongTarget(
          `The Swarm preview env template ${file} gives the generated value ${name} two formats.`,
        );
      }
      formats.set(name, format);
    }
  }
}

function substituteTokens(file: string, text: string): string {
  const filled = text
    .replaceAll(`pr-${NUMBER_TOKEN}-${RANDOM_TOKEN}.`, "pr-@N@-@R@.")
    .replaceAll(`pr-${NUMBER_TOKEN}`, "pr-@N@");
  const lower = filled.toLowerCase();
  if ([NUMBER_TOKEN, RANDOM_TOKEN, RUN_SENTINEL].some((token) => lower.includes(token))) {
    throw wrongTarget(
      `The Swarm preview recipe's ${file} holds the preview's number, address or run in a form the server can't fill.`,
    );
  }
  return filled;
}

/** Deterministic minute (1..59) from `app` for the hourly preview GC timer. */
function gcMinuteFor(app: string): number {
  const hex = sha256Hex(app).slice(0, 4);
  return (Number.parseInt(hex, 16) % 59) + 1;
}

/**
 * Computes the canonical sorted SHA-256 manifest (`<sha256>  <relative-path>\n`) over all recipe
 * files verified on every invocation of `/usr/local/libexec/opscrew-swarm-preview`.
 */
export function formatSwarmPreviewManifest(recipeFiles: Readonly<Record<string, string>>): string {
  return `${Object.keys(recipeFiles)
    .sort()
    .map((path) => `${sha256Hex(recipeFiles[path] ?? "")}  ${path}`)
    .join("\n")}\n`;
}

/**
 * The label every service and volume of a preview's stack has, with the app's name: the server
 * changes and removes nothing under a preview's name that lacks it.
 */
export const SWARM_PREVIEW_LABEL = "dev.opscrew.preview";

/**
 * An env file of the app's variables with each name as a Swarm stack holds it
 * ({@link swarmAppVariable}), one variable a line.
 */
export function swarmPreviewAppEnv(text: string): string {
  return text.replace(/^[A-Za-z_][A-Za-z0-9_]*(?==)/gm, swarmAppVariable);
}

/** The names an env file sets. */
function envNames(text: string): string[] {
  return [...text.matchAll(/^([A-Za-z_][A-Za-z0-9_]*)=/gm)].map(([, name = ""]) => name);
}

interface StackDoc {
  services: Record<string, Record<string, unknown>>;
  networks: Record<string, Record<string, unknown>>;
  volumes?: Record<string, Record<string, unknown>>;
}

/** What the services of a stack file may use together, in MB. */
function limitsMb(doc: StackDoc): number {
  return Object.entries(doc.services).reduce((sum, [name, service]) => {
    const { resources } = (service.deploy ?? {}) as {
      resources?: { limits?: { memory?: string } };
    };
    const mb = /^(\d+)M$/.exec(resources?.limits?.memory ?? "")?.[1];
    if (mb === undefined) {
      throw new OpsCrewError(
        "INTERNAL",
        `The preview's service ${name} has no memory limit, so a preview could take the server's whole memory.`,
      );
    }
    return sum + Number(mb);
  }, 0);
}

/**
 * Renders the per-PR isolated Swarm stack (`template/swarm-stack.yaml`), the stages the server sends
 * before and after it (`before.yaml`, `release.yaml` and `seed.yaml`, as {@link SwarmPreviewStages}
 * says) and its config files: one copy of each service, `dataNodeId`-pinned stateful services, own
 * `edge`/`internal` overlay networks, the external preview edge network attached ONLY to `app`, the
 * label {@link SWARM_PREVIEW_LABEL} everywhere, and `@IMAGE@` and `@RUN@` placeholders. `memoryMb`
 * is what all of them may use together.
 */
function renderSwarmPreviewStackTemplate(
  plan: DeployPlan,
  previews: Previews,
  options: SwarmPreviewRecipeOptions,
): {
  stacks: Record<string, string>;
  configs: { path: string; content: string }[];
  siteCaddy: string;
  memoryMb: number;
} {
  const baseTemplate = previewTemplatePlan(plan);
  // Every PR preview runs 1 web replica, no snapshots, and pins stateful services to dataNodeId.
  const template: DeployPlan = {
    ...baseTemplate,
    app: { ...baseTemplate.app, replicas: 1 },
    deploy: { ...baseTemplate.deploy, snapshots: false },
  };
  const sentinelImage = `${options.imageName}@${IMAGE_DIGEST_SENTINEL}`;
  const rendered = renderSwarmStack(
    template,
    {},
    {
      configs: "file",
      dataNodeId: options.dataNodeId,
      web: { mode: "none" },
      image: sentinelImage,
      run: RUN_SENTINEL,
      preview: typeof previews.seed === "string" ? { seed: previews.seed } : {},
    },
  );
  const appWeb = webProcessOf(plan);
  const labels = { [SWARM_PREVIEW_LABEL]: plan.app.name };
  const given = new Set([
    ...plan.app.env.map(({ name }) => swarmAppVariable(name)),
    ...envNames(swarmPreviewAppEnv(options.env.app)),
    ...envNames(options.env.stack ?? ""),
  ]);
  const stacks: Record<string, string> = {};
  let memoryMb = 0;
  const { before, release, seed } = rendered.previewStages ?? {};
  for (const [file, content] of Object.entries({
    "swarm-stack.yaml": rendered.stack.content,
    "before.yaml": before,
    "release.yaml": release,
    "seed.yaml": seed,
  })) {
    if (content === undefined) continue;
    const missing = swarmStackEnvKeys(content).filter((name) => !given.has(name));
    if (missing.length > 0) {
      throw new OpsCrewError(
        "INTERNAL",
        `OpsCrew has no value for ${missing.join(", ")}, which a preview's stack names, so it renders no recipe that would leave it empty.`,
      );
    }
    const doc = parse(content) as StackDoc;
    // The first stage's services are the stack's own, so they count once.
    if (file !== "before.yaml") memoryMb += limitsMb(doc);
    for (const service of Object.values(doc.services)) {
      const deploy = service.deploy as { labels?: Record<string, string> };
      deploy.labels = { ...deploy.labels, ...labels };
      // Here rather than in the text, so that YAML quotes what starts with "@".
      if (service.image === sentinelImage) service.image = "@IMAGE@";
      const environment = service.environment as Record<string, unknown> | undefined;
      if (environment?.[SWARM_RUN_VARIABLE] === RUN_SENTINEL) {
        environment[SWARM_RUN_VARIABLE] = "@RUN@";
      }
    }
    for (const [name, volume] of Object.entries(doc.volumes ?? {})) {
      doc.volumes = { ...doc.volumes, [name]: { ...volume, labels } };
    }
    const app = doc.services.app;
    if (appWeb !== undefined && app !== undefined) {
      app.networks = [...new Set([...(app.networks as string[]), "preview_edge"])];
      doc.networks.preview_edge = {
        external: true,
        name: swarmPreviewEdgeNetwork(plan.app.name),
      };
    }
    const path = `template/${file}`;
    stacks[path] = substituteTokens(path, stringify(doc, { lineWidth: 0 }));
  }
  const configs = rendered.configs.map((cfg) => ({
    path: `template/${substituteTokens(cfg.path, cfg.path)}`,
    content: substituteTokens(cfg.path, cfg.content),
  }));

  const port = appWeb?.port ?? 3000;
  const tunnelMode = previewsThroughTunnel(plan);
  const siteAddress = tunnelMode
    ? `http://pr-@N@-@R@.${previews.domain}`
    : `pr-@N@-@R@.${previews.domain}`;
  const tlsLine =
    !tunnelMode && options.tlsMode === "origin-ca"
      ? `\ttls /etc/caddy/tls/${plan.app.name}/origin.pem /etc/caddy/tls/${plan.app.name}/origin.key\n`
      : "";
  const siteCaddy = [
    `${siteAddress} {`,
    ...(tlsLine === "" ? [] : [tlsLine.trimEnd()]),
    '\theader X-Robots-Tag "noindex, nofollow"',
    `\treverse_proxy ${swarmPreviewStackPrefix(plan.app.name)}@N@_app:${port}`,
    "}",
    "",
  ].join("\n");

  return { stacks, configs, siteCaddy, memoryMb };
}

/**
 * Renders the POSIX shell forced-command helper installed at
 * `/usr/local/libexec/opscrew-swarm-preview`.
 *
 * Contract:
 * - Invoked as `/usr/local/libexec/opscrew-swarm-preview <app>` via SSH forced command
 *   (`SSH_ORIGINAL_COMMAND` holds CI's request: `up <number> <sha256:digest>`, `down <number>`, or
 *   `list`), or locally as `/usr/local/libexec/opscrew-swarm-preview <app> <subcommand> [args...]`
 *   (also permitting `gc` and `logs <number>`).
 * - Refuses options (`-*`), paths containing `/` or `..`, stack files, image tags, extra args, shell
 *   metacharacters, unknown commands, out-of-prefix stack names, tampered recipes, wrong Swarm
 *   cluster/manager, and exceeding `CAP` before touching Docker or disk.
 * - Always prints `opscrew-swarm-preview: <state> <detail>` as its last line (except `gc` on
 *   success, which stays silent for systemd/cron).
 */
export function renderSwarmPreviewHelperScript(): string {
  return `#!/bin/sh
# opscrew-swarm-preview: forced-command preview helper for the user's own Docker Swarm (ADR 0026 &
# ADR 0045). Installed root-owned at /usr/local/libexec/opscrew-swarm-preview.
# CI requests (SSH_ORIGINAL_COMMAND):
#   up <pr-number> sha256:<64-lowercase-hex>
#   down <pr-number>
#   list
# Local / timer requests (no SSH_ORIGINAL_COMMAND): also gc and logs <pr-number>.
# Never accepts a stack file, option, path, or image tag. Always verifies the SHA-256 recipe
# manifest before reading settings or calling Docker.
set -eu
umask 022
LC_ALL=C
export LC_ALL
trap "" PIPE

# Derive root prefix strictly from $0 so paths cannot be redirected via environment variables.
case "$0" in
  */usr/local/libexec/opscrew-swarm-preview)
    ROOT_PREFIX="\${0%/usr/local/libexec/opscrew-swarm-preview}"
    ;;
  *)
    echo "opscrew-swarm-preview: failed start"
    exit 4
    ;;
esac

APPS_DIR="$ROOT_PREFIX/srv/apps"
ETC_DIR="$ROOT_PREFIX${SWARM_PREVIEW_MANIFEST_DIR}"

caller=local
log_as=""
finished=""
step=start
docker_config=""
n=""
random=""
ticket=""
STATE_DIR=""

# One line for each request: when, what, which pull request, who asked and how it ended. Never a
# value, and nothing of a request that is refused but the reason.
record() {
  if [ -n "$STATE_DIR" ] && [ -d "$STATE_DIR" ]; then
    printf '%s %s %s %s %s\\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "\${log_as:--}" "\${n:--}" "$caller" "$1" >> "$STATE_DIR/previews.log" || true
  fi
}

finish() {
  finished=1
  if [ -n "$docker_config" ]; then rm -rf "\${docker_config:?}"; fi
  if [ -n "$ticket" ] && ! superseded; then rm -f "\${STATE_DIR:?}/.latest-\${n:?}"; fi
  case "$1" in
    # A preview's address stays out: only who has it can open the preview.
    running | seed-failed | removed) record "$1" ;;
    *) record "$1 $2" ;;
  esac
  echo "opscrew-swarm-preview: $1 $2"
  exit "$3"
}

on_exit() {
  if [ -z "$finished" ]; then finish failed "$step" 4; fi
}
trap on_exit EXIT

refuse() {
  finish refused "$1" 2
}

# App name: 1..31 lowercase alphanumeric/hyphen chars, starting with alnum.
app_ok() {
  case "$1" in "" | -* | *[!a-z0-9-]*) return 1 ;; esac
  [ "\${#1}" -le 31 ]
}

# Pull request number: 1..6 digits, no leading zero.
number_ok() {
  case "$1" in "" | 0* | *[!0-9]*) return 1 ;; esac
  [ "\${#1}" -le 6 ]
}

# Pure image digest: sha256:<64 lowercase hex digits> (never a tag, path, or stack file).
digest_ok() {
  case "$1" in
    sha256:*) _hex="\${1#sha256:}" ;;
    *) return 1 ;;
  esac
  case "$_hex" in *[!0-9a-f]*) return 1 ;; esac
  [ "\${#_hex}" -eq 64 ]
}

# Strict app argument check ($1).
if [ "$#" -lt 1 ]; then refuse request; fi
APP_ARG="$1"
if ! app_ok "$APP_ARG"; then refuse request; fi
shift
RECIPE="$APPS_DIR/$APP_ARG/previews"
MANIFEST="$ETC_DIR/$APP_ARG.sha256"
# The login that asks writes only to these two; the rest of the recipe is root's.
STATE_DIR="$RECIPE/state"
SITES_DIR="$RECIPE/sites"

if [ -n "\${SSH_ORIGINAL_COMMAND+set}" ]; then
  caller=key
  # Forced command passes only <app>; extra CLI args are refused.
  if [ "$#" -gt 0 ]; then refuse request; fi
  request="$SSH_ORIGINAL_COMMAND"
else
  if [ "$#" -lt 1 ]; then refuse request; fi
  request="$*"
fi

# Reject empty, leading/trailing/double spaces, newlines, tabs, or shell metacharacters.
case "$request" in
  "" | " "* | *" " | *"  "*) refuse request ;;
esac
# Check for newlines or tabs via printf/tr comparison.
_clean="$(printf '%s' "$request" | tr -d '\\n\\r\\t')"
if [ "$_clean" != "$request" ]; then refuse request; fi

# Inspect each whitespace-separated word explicitly for options or paths BEFORE arg-count check.
set -f
# shellcheck disable=SC2086
set -- $request
set +f
if [ "$#" -lt 1 ]; then refuse request; fi
for _tok in "$@"; do
  case "$_tok" in
    -*) refuse option ;;
    */* | *..*) refuse path ;;
  esac
done
if [ "$#" -gt 3 ]; then refuse request; fi

# Only [a-z0-9: ] allowed anywhere in the request (rules out flags, paths, filenames with dots,
# quotes, subshells, globs, uppercase, etc.).
case "$request" in
  *[!a-z0-9:' '-]*) refuse request ;;
esac
# Reject hyphens anywhere in arguments (catches flags/options/stack-names/tags).
case "$request" in
  *-*) refuse request ;;
esac

CMD="$1"
case "$CMD" in
  up | down | list) ;;
  gc | logs) if [ "$caller" = key ]; then refuse command; fi ;;
  *) refuse command ;;
esac
log_as="$CMD"

case "$CMD $#" in
  "up 3" | "down 2" | "list 1" | "gc 1" | "logs 2") ;;
  *) refuse request ;;
esac

case "$CMD" in
  up | down | logs)
    if ! number_ok "$2"; then refuse number; fi
    n="$2"
    ;;
esac

DIGEST=""
if [ "$CMD" = up ]; then
  if ! digest_ok "$3"; then refuse digest; fi
  DIGEST="$3"
  # Optional registry token on stdin: empty is OK (uses manager's docker login); non-empty must be
  # a single token line with NO colons/newlines/spaces (immediately refuses piped YAML stack files).
  if [ ! -t 0 ]; then
    token="$(head -c 4097)"
    # Strip at most one trailing LF.
    _nl="$(printf '\\n_')"
    _nl="\${_nl%_}"
    case "$token" in
      *"$_nl") token="\${token%"$_nl"}" ;;
    esac
    if [ -n "$token" ]; then
      case "$token" in
        *[!A-Za-z0-9._~+/=-]*) refuse token ;;
      esac
      if [ "\${#token}" -gt 4096 ]; then refuse token; fi
    fi
  else
    token=""
  fi
fi

# Pure POSIX recursive file lister (no external find dependency).
list_rel_files() {
  _base="$1"
  _sub="$2"
  for _entry in "$_base/$_sub"/* "$_base/$_sub"/.*; do
    _name="\${_entry##*/}"
    case "$_name" in "*" | "." | "..") continue ;; esac
    if [ -L "$_entry" ]; then
      refuse tampered
    elif [ -d "$_entry" ]; then
      (list_rel_files "$_base" "$_sub/$_name")
    elif [ -f "$_entry" ]; then
      printf '%s/%s\\n' "$_sub" "$_name"
    fi
  done
}

# Verify recipe integrity against the root-owned SHA-256 manifest BEFORE sourcing settings.env.
verify_recipe() {
  if [ ! -f "$MANIFEST" ] || [ ! -s "$MANIFEST" ] || [ ! -d "$RECIPE" ]; then
    refuse tampered
  fi
  mkdir -p "$STATE_DIR" "$SITES_DIR"
  _listed="$STATE_DIR/.manifest.listed.$$"
  _actual="$STATE_DIR/.manifest.actual.$$"
  : > "$_listed"
  _count=0
  while IFS= read -r _line || [ -n "$_line" ]; do
    [ -n "$_line" ] || continue
    _hash="\${_line%%  *}"
    _rel="\${_line#*  }"
    if [ "$_hash" = "$_line" ] || [ -z "$_rel" ]; then
      rm -f "$_listed" "$_actual"
      refuse tampered
    fi
    case "$_hash" in *[!0-9a-f]*) rm -f "$_listed" "$_actual"; refuse tampered ;; esac
    if [ "\${#_hash}" -ne 64 ]; then rm -f "$_listed" "$_actual"; refuse tampered; fi
    case "$_rel" in /* | *..* | *[!A-Za-z0-9._/-]*) rm -f "$_listed" "$_actual"; refuse tampered ;; esac
    if [ ! -f "$RECIPE/$_rel" ]; then rm -f "$_listed" "$_actual"; refuse tampered; fi
    _got="$(sha256sum "$RECIPE/$_rel" | awk '{print $1}')"
    if [ "$_got" != "$_hash" ]; then rm -f "$_listed" "$_actual"; refuse tampered; fi
    printf '%s\\n' "$_rel" >> "$_listed"
    _count=$((_count + 1))
  done < "$MANIFEST"
  if [ "$_count" -eq 0 ]; then rm -f "$_listed" "$_actual"; refuse tampered; fi
  # Ensure no extra tampered files were planted in template/ or settings.env.
  {
    if [ -f "$RECIPE/settings.env" ]; then echo "settings.env"; fi
    if [ -d "$RECIPE/template" ]; then
      list_rel_files "$RECIPE" "template"
    fi
  } | LC_ALL=C sort > "$_actual"
  LC_ALL=C sort "$_listed" > "$_listed.sorted"
  if ! cmp -s "$_listed.sorted" "$_actual"; then
    rm -f "$_listed" "$_listed.sorted" "$_actual"
    refuse tampered
  fi
  rm -f "$_listed" "$_listed.sorted" "$_actual"
}

verify_recipe

# Safely parse NAME=value files without shell sourcing ('.') so $, backticks, and $(...) are
# never expanded or executed, while losslessly unescaping dotenvLine's double-quote escapes
# (\\\\, \\", \\n, $$) in a single pass (L3, L5).
load_env_file() {
  _ef="$1"
  [ -f "$_ef" ] || return 0
  while IFS= read -r _line || [ -n "$_line" ]; do
    case "$_line" in
      "" | "#"*) continue ;;
    esac
    case "$_line" in
      *=*)
        _k="\${_line%%=*}"
        _v="\${_line#*=}"
        ;;
      *) refuse tampered ;;
    esac
    case "$_k" in
      "" | [0-9]* | *[!A-Za-z0-9_]*) refuse tampered ;;
    esac
    _sq="'"
    _dq='"'
    case "$_v" in
      "$_sq"*"$_sq")
        _v="\${_v#$_sq}"
        _v="\${_v%$_sq}"
        ;;
      "$_dq"*"$_dq")
        _raw="\${_v#$_dq}"
        _raw="\${_raw%$_dq}"
        _v="$(_raw="$_raw" awk 'BEGIN {
          s = ENVIRON["_raw"]
          out = ""
          n = length(s)
          i = 1
          while (i <= n) {
            c = substr(s, i, 1)
            if (c == "\\\\" && i < n) {
              nx = substr(s, i + 1, 1)
              if (nx == "n") { out = out "\\n"; i += 2; continue }
              if (nx == "\\"" || nx == "\\\\") { out = out nx; i += 2; continue }
            }
            if (c == "$" && i < n && substr(s, i + 1, 1) == "$") {
              out = out "$"
              i += 2
              continue
            }
            out = out c
            i++
          }
          printf "%sx", out
        }')"
        _v="\${_v%x}"
        ;;
    esac
    export "$_k=$_v"
  done < "$_ef"
}

load_env_file "$RECIPE/settings.env"

if [ "\${APP:-}" != "$APP_ARG" ]; then refuse tampered; fi
EXPECTED_PREFIX="opscrew-\${APP_ARG}-pr-"
if [ "\${STACK_PREFIX:-}" != "$EXPECTED_PREFIX" ]; then refuse prefix; fi
case "\${CAP:-}" in "" | 0* | *[!0-9]*) refuse tampered ;; esac
if [ "$CAP" -lt 1 ] || [ "$CAP" -gt 20 ]; then refuse tampered; fi
case "\${LIFETIME_DAYS:-}" in "" | 0* | *[!0-9]*) refuse tampered ;; esac
if [ "$LIFETIME_DAYS" -lt 1 ] || [ "$LIFETIME_DAYS" -gt 30 ]; then refuse tampered; fi
case "\${MEMORY_CAP_MB:-}" in "" | 0* | *[!0-9]*) refuse tampered ;; esac
case "\${RELEASE_MINUTES:-}" in "" | 0* | *[!0-9]*) refuse tampered ;; esac
case "\${CLUSTER_ID:-}" in "" | *[!A-Za-z0-9._-]*) refuse tampered ;; esac
case "\${DATA_NODE_ID:-}" in "" | *[!a-z0-9]*) refuse tampered ;; esac
if [ "\${#DATA_NODE_ID}" -ne 25 ]; then refuse tampered; fi
EDGE_STACK="\${EDGE_STACK:-opscrew-\${APP_ARG}-preview-edge}"

# Cluster guard: refuse unless this host is still an active manager of the approved Swarm.
_swarm="$(docker info --format '{{.Swarm.LocalNodeState}} {{.Swarm.ControlAvailable}} {{if .Swarm.Cluster}}{{.Swarm.Cluster.ID}}{{end}}' 2>/dev/null || true)"
if [ "$_swarm" != "active true $CLUSTER_ID" ]; then
  refuse swarm
fi

# Enforce MEMORY_CAP_MB against the sum of the memory limits of the stack's services, with those of
# the release command and the seed, which run beside them (L4).
check_memory_cap() {
  set -- "$RECIPE/template/swarm-stack.yaml"
  [ -f "$1" ] || refuse tampered
  for _once in release seed; do
    if [ -f "$RECIPE/template/$_once.yaml" ]; then set -- "$@" "$RECIPE/template/$_once.yaml"; fi
  done
  _total_mb="$(awk '
    /^[[:space:]]*memory:[[:space:]]*/ {
      val = $0
      sub(/^[[:space:]]*memory:[[:space:]]*/, "", val)
      gsub(/["\\047[:space:]]/, "", val)
      if (val ~ /^[0-9]+([.][0-9]+)?[Mm][Bb]?$/) {
        sub(/[Mm][Bb]?$/, "", val)
        sum += val + 0
      } else if (val ~ /^[0-9]+([.][0-9]+)?[Gg][Bb]?$/) {
        sub(/[Gg][Bb]?$/, "", val)
        sum += (val + 0) * 1024
      } else if (val ~ /^[0-9]+([.][0-9]+)?[Kk][Bb]?$/) {
        sub(/[Kk][Bb]?$/, "", val)
        sum += (val + 0) / 1024
      } else {
        bad = 1
      }
      found++
    }
    END {
      if (bad || found == 0) {
        print "INVALID"
      } else {
        printf "%d\\n", (sum == int(sum) ? sum : int(sum) + 1)
      }
    }
  ' "$@")"
  case "$_total_mb" in
    "" | *[!0-9]*) refuse memory ;;
  esac
  if [ "$_total_mb" -gt "$MEMORY_CAP_MB" ]; then
    refuse memory
  fi
}

# Strictly validate the computed stack name against the preview prefix.
check_stack_name() {
  case "$1" in
    "$EXPECTED_PREFIX"*) _suffix="\${1#"$EXPECTED_PREFIX"}" ;;
    *) refuse prefix ;;
  esac
  if ! number_ok "$_suffix"; then refuse prefix; fi
}

# Takes the lock of the open file $1, waiting at most 10 minutes. BusyBox's flock has no -w.
lock() {
  if command -v flock >/dev/null 2>&1; then
    _tries=0
    until flock -n "$1"; do
      _tries=$((_tries + 1))
      if [ "$_tries" -ge 600 ]; then finish busy 600 6; fi
      sleep 1
    done
  fi
}
# Two requests for the pull request $1 run one after the other...
lock_preview() {
  exec 9> "$STATE_DIR/.lock-$(($1 % 64))"
  lock 9
}
# ...and those for all of them only while they count the previews or change what the edge serves.
lock_all() {
  exec 8> "$STATE_DIR/.lock"
  lock 8
}
unlock_all() {
  exec 8>&-
}

# A later request for the same pull request ends the wait of an earlier one.
take_ticket() {
  ticket="$(date +%s)-$$"
  printf '%s\\n' "$ticket" > "$STATE_DIR/.latest-$n"
}
superseded() {
  [ "$(cat "$STATE_DIR/.latest-$n" 2>/dev/null || true)" != "$ticket" ]
}

# Whether every service and volume there is under the stack name $1 is this app's preview, by the
# label the recipe gives each of them: nothing else is ever changed or removed.
owned() {
  _ns="label=com.docker.stack.namespace=$1"
  _mark="label=${SWARM_PREVIEW_LABEL}=$APP_ARG"
  for _kind in service volume; do
    _every="$(docker "$_kind" ls --quiet --filter "$_ns" 2>/dev/null)" || return 1
    _ours="$(docker "$_kind" ls --quiet --filter "$_ns" --filter "$_mark" 2>/dev/null)" || return 1
    if [ "$(echo "$_every" | sort)" != "$(echo "$_ours" | sort)" ]; then return 1; fi
  done
}

# The services of the stack file $1.
services_in() {
  awk '/^services:/ { on = 1; next } /^[^ ]/ { on = 0 } on && /^  [a-z0-9][a-z0-9_-]*:/ { sub(/^  /, ""); sub(/:.*/, ""); print }' "$1"
}

# How the service $1 of the preview stands, by the tasks that have its present settings: "ok" (it
# runs and passes its health check, or it runs once and ended well), "failed", "crash" (it ended
# three times) or "wait". Docker's answers hold the services' variables: they are only compared.
service_state() {
  _about="$(docker service inspect --format '{{with .UpdateStatus}}{{.State}}{{end}}|{{with .Spec.TaskTemplate.RestartPolicy}}{{.Condition}}{{end}}|{{with .Spec.Mode.Replicated}}{{.Replicas}}{{end}}|{{json .Spec.TaskTemplate.ContainerSpec}}' "\${STACK_NAME}_$1" 2>/dev/null)" || {
    echo wait
    return 0
  }
  _update="\${_about%%|*}"
  _about="\${_about#*|}"
  _restart="\${_about%%|*}"
  _about="\${_about#*|}"
  _copies="\${_about%%|*}"
  _spec="\${_about#*|}"
  case "$_update" in
    updating | rollback_started)
      echo wait
      return 0
      ;;
    paused | rollback_*)
      echo failed
      return 0
      ;;
  esac
  _tasks="$(docker service ps --quiet --no-trunc "\${STACK_NAME}_$1" 2>/dev/null || true)"
  if [ -z "$_tasks" ]; then
    echo wait
    return 0
  fi
  # shellcheck disable=SC2086
  _seen="$(docker inspect --type task --format '{{.DesiredState}}|{{.Status.State}}|{{json .Spec.ContainerSpec}}' $_tasks 2>/dev/null | while IFS='|' read -r _wanted _state _its; do
    if [ "$_its" != "$_spec" ]; then continue; fi
    if [ "$_restart" = none ]; then
      case "$_state" in
        complete) echo up ;;
        failed | rejected | orphaned | shutdown | remove) echo down ;;
      esac
    else
      case "$_wanted $_state" in
        "running running") echo up ;;
        *" failed" | *" rejected") echo down ;;
      esac
    fi
  done)"
  _up="$(echo "$_seen" | grep -c up || true)"
  _down="$(echo "$_seen" | grep -c down || true)"
  if [ "$_up" -ge "\${_copies:-1}" ]; then
    echo ok
  elif [ "$_restart" = none ] && [ "$_down" -gt 0 ]; then
    echo failed
  elif [ "$_down" -ge 3 ]; then
    echo crash
  else
    echo wait
  fi
}

# Whether the last task of the service $1 that failed did so because the Swarm can't get its image.
no_image() {
  docker service ps --no-trunc --format '{{.Error}}' "\${STACK_NAME}_$1" 2>/dev/null | grep -v '^$' | head -n 1 | grep -q 'No such image'
}

# Waits at most $1 seconds until every service named after it stands; fails otherwise, and says in
# "step" when the image is what is missing. With "yields" a later request for the same pull request
# ends the wait, as nobody wants this version any more.
await() {
  _from="$(date +%s)"
  _most="$1"
  shift
  _steady=0
  while :; do
    if [ -n "$yields" ] && superseded; then finish busy 0 6; fi
    _waited=$(($(date +%s) - _from))
    _all=ok
    for _one in "$@"; do
      _is="$(service_state "$_one")"
      case "$_is" in
        ok) ;;
        failed | crash)
          if no_image "$_one"; then
            step=pull
            return 1
          fi
          # A service may end a few times until what it needs is there.
          if [ "$_is" = failed ] || [ "$_waited" -ge 60 ]; then return 1; fi
          _all=wait
          ;;
        *) _all=wait ;;
      esac
    done
    # Three looks in a row: Swarm changes one service after the other.
    if [ "$_all" = ok ]; then _steady=$((_steady + 1)); else _steady=0; fi
    if [ "$_steady" -ge 3 ]; then return 0; fi
    if [ "$_waited" -ge "$_most" ]; then return 1; fi
    sleep 2
  done
}

# Sends the filled stack file $1, with --prune as $2 so that what it lacks goes. The preview's values
# and generated secrets are in the environment of this one command only (L5: no shell sourcing).
send() (
  load_env_file "$RECIPE/values.env"
  load_env_file "$P/app.env"
  load_env_file "$P/stack.env"
  # shellcheck disable=SC2086
  docker stack deploy -c "$P/$1" --with-registry-auth \${2:-} --resolve-image always "$STACK_NAME" >/dev/null
)

# Stops the service $1, which runs once and didn't end well. What it said stays in its log.
stop_service() {
  docker service update --detach --replicas 0 "\${STACK_NAME}_$1" >/dev/null 2>&1 || true
}

# Active preview numbers from state folders and live Swarm stacks matching STACK_PREFIX.
active_numbers() {
  {
    if [ -d "$STATE_DIR" ]; then
      for _d in "$STATE_DIR"/pr-*; do
        [ -d "$_d" ] || continue
        _k="\${_d#"$STATE_DIR/pr-"}"
        if number_ok "$_k"; then echo "$_k"; fi
      done
    fi
    docker stack ls --format '{{.Name}}' 2>/dev/null | while IFS= read -r _s; do
      case "$_s" in
        "$EXPECTED_PREFIX"*)
          _k="\${_s#"$EXPECTED_PREFIX"}"
          if number_ok "$_k"; then echo "$_k"; fi
          ;;
      esac
    done
  } | sort -nu
}

field() {
  _val="$(sed -n "s/^$2=//p" "$1/.preview" 2>/dev/null | head -n 1)"
  echo "\${_val:-$3}"
}

random_ok() {
  case "$1" in *[!a-z0-9]*) return 1 ;; esac
  [ "\${#1}" -eq 10 ]
}

draw_random() {
  _val=""
  while [ "\${#_val}" -lt 10 ]; do
    _val="$_val$(head -c 64 /dev/urandom | tr -dc 'a-z0-9')"
  done
  _rest="\${_val#??????????}"
  echo "\${_val%"$_rest"}"
}

${previewGenerate()}

idle() {
  _upd="$(field "$1" updated "")"
  case "$_upd" in
    "" | *[!0-9]*) _upd="$(date -r "$1" +%s)" ;;
  esac
  [ "$(($(date +%s) - _upd))" -gt "$((LIFETIME_DAYS * 86400))" ]
}

# Reload the per-app preview edge Caddy container via its loopback admin API (http://127.0.0.1:2019/load),
# matching CADDY_RELOAD. Only falls back to \`docker service update --force\` when no container is
# running or the admin API is unreachable; if Caddy answered and rejected the config (HTTP 4xx/5xx ->
# exit 42), returns 42 without force-restarting the edge stack so sibling previews stay up (B1, L2).
reload_edge() {
  _cid="$(docker ps -q --filter "label=com.docker.swarm.service.name=\${EDGE_STACK}_caddy" --filter status=running 2>/dev/null | head -n 1 || true)"
  if [ -n "$_cid" ]; then
    _rc=0
    docker exec "$_cid" sh -c 'if command -v curl >/dev/null 2>&1; then curl -sS --fail-with-body -H Content-Type:text/caddyfile --data-binary @/etc/caddy/Caddyfile http://127.0.0.1:2019/load; _c=$?; if [ "$_c" -eq 22 ]; then exit 42; fi; exit "$_c"; elif command -v wget >/dev/null 2>&1; then wget -qO- --header="Content-Type: text/caddyfile" --post-file=/etc/caddy/Caddyfile http://127.0.0.1:2019/load; _c=$?; if [ "$_c" -eq 8 ]; then exit 42; fi; exit "$_c"; else caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile; fi' >/dev/null 2>&1 || _rc=$?
    if [ "$_rc" -eq 0 ]; then
      return 0
    fi
    if [ "$_rc" -eq 42 ]; then
      return 42
    fi
  fi
  docker service update --force "\${EDGE_STACK}_caddy" >/dev/null 2>&1
}

# Remove one preview stack by PR number, wait for tasks to stop, and prune its named volumes (B6).
# Never touches stacks outside STACK_PREFIX; its callers check first that it is ours ("owned").
remove_one() {
  _num="$1"
  _stack="\${EXPECTED_PREFIX}\${_num}"
  check_stack_name "$_stack"
  rm -f "\${SITES_DIR:?}/\${_stack:?}.caddy"
  reload_edge || true
  if docker stack ls --format '{{.Name}}' 2>/dev/null | grep -Fxq "$_stack"; then
    docker stack rm "$_stack" >/dev/null || return 1
    # Wait for containers of the stack to exit so Docker releases named volumes.
    _wait=0
    while [ "$_wait" -lt 30 ]; do
      _left="$(docker ps -aq --filter "label=com.docker.stack.namespace=$_stack" 2>/dev/null || true)"
      if [ -z "$_left" ]; then break; fi
      sleep 1
      _wait=$((_wait + 1))
    done
  fi
  _vols="$(docker volume ls -q --filter "label=com.docker.stack.namespace=$_stack" 2>/dev/null || true)"
  if [ -n "$_vols" ]; then
    # shellcheck disable=SC2086
    docker volume rm $_vols >/dev/null 2>&1 || true
  fi
  rm -rf "\${STATE_DIR:?}/pr-\${_num:?}"
}

if [ "$CMD" = list ]; then
  _count=0
  for _k in $(active_numbers); do
    _p="$STATE_DIR/pr-$_k"
    _st="$(field "$_p" state failed)"
    _cr="$(field "$_p" created -)"
    _up="$(field "$_p" updated -)"
    _dg="$(field "$_p" digest -)"
    _rn="$(field "$_p" random "")"
    _addr="-"
    if random_ok "$_rn"; then _addr="pr-\${_k}-\${_rn}.\${BASE}"; fi
    printf '%s %s - %s %s %s %s\\n' "$_k" "$_st" "$_cr" "$_up" "$_dg" "$_addr"
    _count=$((_count + 1))
  done
  finish listed "$_count/$CAP" 0
fi

if [ "$CMD" = logs ]; then
  STACK_NAME="\${EXPECTED_PREFIX}\${n}"
  check_stack_name "$STACK_NAME"
  _svcs="$(docker service ls --quiet --filter "label=com.docker.stack.namespace=$STACK_NAME" 2>/dev/null || true)"
  if [ -z "$_svcs" ] && [ ! -d "$STATE_DIR/pr-$n" ]; then
    finish removed "$n" 0
  fi
  for _svc in $_svcs; do
    _sname="$(docker service inspect --format '{{.Spec.Name}}' "$_svc" 2>/dev/null || echo "$_svc")"
    printf '== %s ==\\n' "$_sname"
    docker service logs --tail 200 "$_svc" 2>&1 || true
  done
  finish listed "$n" 0
fi

if [ "$CMD" = gc ]; then
  _err=0
  for _k in $(active_numbers); do
    _p="$STATE_DIR/pr-$_k"
    # A preview whose folder is gone gets one, so that it ages from now on.
    if [ ! -d "$_p" ]; then mkdir -p "$_p"; fi
    if ! idle "$_p"; then continue; fi
    n="$_k"
    lock_preview "$_k"
    # It may have been updated while this waited.
    if [ ! -d "$_p" ] || ! idle "$_p"; then continue; fi
    lock_all
    if ! owned "\${EXPECTED_PREFIX}$_k"; then
      record "refused label"
      _err=4
    elif remove_one "$_k"; then
      record removed
    else
      record "failed start"
      _err=4
    fi
    unlock_all
  done
  lock_all
  if [ -f "$STATE_DIR/previews.log" ]; then
    tail -n 2000 "$STATE_DIR/previews.log" > "$STATE_DIR/.previews.log.new"
    mv -f "$STATE_DIR/.previews.log.new" "$STATE_DIR/previews.log"
  fi
  finished=1
  if [ "$_err" -ne 0 ]; then
    echo "opscrew-swarm-preview: failed start" >&2
    exit "$_err"
  fi
  exit 0
fi

if [ "$CMD" = down ]; then
  STACK_NAME="\${EXPECTED_PREFIX}\${n}"
  check_stack_name "$STACK_NAME"
  take_ticket
  lock_preview "$n"
  if superseded; then finish busy 0 6; fi
  lock_all
  if ! owned "$STACK_NAME"; then refuse label; fi
  remove_one "$n"
  finish removed "$n" 0
fi

# CMD = up <n> <digest>
check_memory_cap
STACK_NAME="\${EXPECTED_PREFIX}\${n}"
check_stack_name "$STACK_NAME"
IMAGE="\${IMAGE_NAME}@\${DIGEST}"
yields=1
take_ticket
lock_preview "$n"
if superseded; then finish busy 0 6; fi
if ! owned "$STACK_NAME"; then refuse label; fi

P="$STATE_DIR/pr-$n"
if [ ! -d "$P" ]; then
  lock_all
  _count="$(active_numbers | wc -l | tr -d ' ')"
  if [ "$_count" -ge "$CAP" ]; then
    finish cap "$_count/$CAP" 3
  fi
  mkdir -p "$P"
  unlock_all
fi
created="$(field "$P" created "$(date +%s)")"
random="$(field "$P" random "")"
if ! random_ok "$random"; then
  random="$(draw_random)"
fi
HOST="pr-\${n}-\${random}.\${BASE}"

# What "list" says of the preview: its state, and the digest that state is about.
write_preview() {
  printf 'state=%s\\ndigest=%s\\ncreated=%s\\nupdated=%s\\nrandom=%s\\n' "$1" "$2" "$created" "$(date +%s)" "$random" > "$P/.preview.new"
  mv -f "$P/.preview.new" "$P/.preview"
}
# Until this version runs, the one before it does; a new preview has none.
write_preview "$(field "$P" state failed)" "$(field "$P" digest "$DIGEST")"

# Render template files into $P with @N@, @R@, @IMAGE@, @RUN@, and per-preview @SECRET:...@ values.
_sed="$P/.fill.sed"
(
  umask 077
  touch "$P/secrets.env"
  printf 's|@N@|%s|g\\ns|@R@|%s|g\\ns|@IMAGE@|%s|g\\ns|@RUN@|%s|g\\n' "$n" "$random" "$IMAGE" "$(date +%s)$$" > "$_sed"
${previewSecretFill('"$RECIPE/template"', '"$P/secrets.env"', '"$_sed"', "  ")}
)
# A file of an earlier recipe that this one lacks goes.
rm -f "\${P:?}/before.yaml" "\${P:?}/release.yaml" "\${P:?}/seed.yaml" "\${P:?}/stack.env"
list_rel_files "$RECIPE" "template" | while IFS= read -r _rel; do
  _file="\${_rel#template/}"
  case "$_file" in
    env/*)
      (umask 077 && sed -f "$_sed" "$RECIPE/template/$_file" > "$P/\${_file#env/}")
      ;;
    *)
      _target="$P/$_file"
      _dir="\${_target%/*}"
      if [ ! -d "$_dir" ]; then mkdir -p "$_dir"; fi
      sed -f "$_sed" "$RECIPE/template/$_file" > "$_target"
      ;;
  esac
done
rm -f "$_sed"

# Optional ephemeral registry login when a token arrived on stdin.
if [ -n "\${token:-}" ]; then
  step=pull
  docker_config="$(mktemp -d "\${TMPDIR:-$P}/.docker.XXXXXX")"
  chmod 700 "$docker_config"
  DOCKER_CONFIG="$docker_config"
  export DOCKER_CONFIG
  _owner="\${IMAGE_NAME#ghcr.io/}"
  _owner="\${_owner%%/*}"
  printf '%s' "$token" | docker login ghcr.io -u "$_owner" --password-stdin >/dev/null 2>&1 || finish failed pull 4
  token=""
fi

# The data services and their one-time setups first: the app's first start needs them.
step=start
if [ -f "$P/before.yaml" ]; then
  send before.yaml || finish failed start 4
  # shellcheck disable=SC2046
  await 900 $(services_in "$P/before.yaml") || finish failed "$step" 4
fi

# Then the release command, beside the version that runs: when it fails, that one stays.
if [ -f "$P/release.yaml" ]; then
  step=release
  yields=""
  send release.yaml || finish failed release 4
  if ! await "$((RELEASE_MINUTES * 60))" ${SWARM_RELEASE_SERVICE}; then
    stop_service ${SWARM_RELEASE_SERVICE}
    finish failed "$step" 4
  fi
  yields=1
fi

# Then the version itself. Swarm puts the one before it back when it doesn't start.
step=start
send swarm-stack.yaml --prune || finish failed start 4
# shellcheck disable=SC2046
await 900 $(services_in "$P/swarm-stack.yaml") || finish failed "$step" 4

# Its address leads to it only now that it answers.
step=edge
_site="\${SITES_DIR:?}/\${STACK_NAME:?}.caddy"
lock_all
cp "$P/site.caddy" "$_site.new"
mv -f "$_site.new" "$_site"
_edge_rc=0
reload_edge || _edge_rc=$?
if [ "$_edge_rc" -ne 0 ]; then
  if [ "$_edge_rc" -eq 42 ]; then
    rm -f "\${SITES_DIR:?}/\${STACK_NAME:?}.caddy"
    reload_edge >/dev/null 2>&1 || true
  fi
  finish failed edge 4
fi
unlock_all

# The seed fills a new preview's data once; one that failed is tried again with the next version.
if [ -f "$P/seed.yaml" ] && [ ! -f "$P/.seeded" ]; then
  yields=""
  if ! send seed.yaml || ! await "$((RELEASE_MINUTES * 60))" ${SWARM_SEED_SERVICE}; then
    stop_service ${SWARM_SEED_SERVICE}
    write_preview seed-failed "$DIGEST"
    finish seed-failed "$HOST" 5
  fi
  : > "$P/.seeded"
  docker service rm "\${STACK_NAME}_${SWARM_SEED_SERVICE}" >/dev/null 2>&1 || true
fi

write_preview running "$DIGEST"
finish running "$HOST" 0
`;
}

/**
 * The preview recipe of `plan` (FR-11314, ADR 0026) for the server whose edge is the stack
 * `edgeStack`:
 * - `settings.env` (app, strict `opscrew-<app>-pr-` stack prefix, cap, lifetime, memory cap,
 *   image name, domain, cluster ID, dataNodeId)
 * - `template/swarm-stack.yaml` (isolated Swarm stack, `replicas: 1`, `dataNodeId`-pinned stateful
 *   services, isolated `edge`/`internal` networks + external preview edge network on `app`) and the
 *   stages around it
 * - `template/configs/*`, `template/site.caddy`, `template/env/*` (no plaintext secrets)
 * - SHA-256 manifest covering every recipe file for `/etc/opscrew/swarm-previews/<app>.sha256`
 */
export function swarmPreviewRecipe(
  plan: DeployPlan,
  options: SwarmPreviewRecipeOptions,
  edgeStack: string,
): SwarmPreviewRecipe {
  const previews = plan.environment?.previews;
  if (previews === undefined) {
    throw wrongTarget(
      `The environment of ${planFilePath(plan)} has no previews (environment.previews), so it has no Swarm preview recipe.`,
    );
  }
  if (!SWARM_PREVIEW_APP_RE.test(plan.app.name)) {
    throw wrongTarget(
      `The Swarm preview app name ${JSON.stringify(plan.app.name)} must be at most 31 lowercase alphanumeric/hyphen characters.`,
    );
  }
  if (!IMAGE_NAME_RE.test(options.imageName)) {
    throw wrongTarget(`The image name ${JSON.stringify(options.imageName)} is not a GHCR image.`);
  }
  if (!REPOSITORY_RE.test(options.repository)) {
    throw wrongTarget(`${JSON.stringify(options.repository)} is not a GitHub repository name.`);
  }
  if (!NODE_ID_RE.test(options.dataNodeId)) {
    throw wrongTarget(`"${options.dataNodeId}" is not a Docker Swarm node ID.`);
  }
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(options.clusterId)) {
    throw wrongTarget(`"${options.clusterId}" is not a valid Docker Swarm cluster ID.`);
  }
  const envFiles: Record<string, string> = {
    "app.env": swarmPreviewAppEnv(options.env.app),
    ...(options.env.stack === undefined ? {} : { "stack.env": options.env.stack }),
  };
  checkEnvTemplates(envFiles);
  const template = renderSwarmPreviewStackTemplate(plan, previews, options);
  const memoryCapMb = options.memoryCapMb ?? template.memoryMb;
  if (!Number.isInteger(memoryCapMb) || memoryCapMb < 64) {
    throw wrongTarget(`Invalid preview memory cap ${JSON.stringify(memoryCapMb)}.`);
  }

  const stackPrefix = swarmPreviewStackPrefix(plan.app.name);
  const settings = [
    `# Approved Swarm PR preview bounds for ${options.repository}, from ${planFilePath(plan)}.`,
    "# Verified by SHA-256 manifest on every invocation of /usr/local/libexec/opscrew-swarm-preview.",
    `APP=${plan.app.name}`,
    `STACK_PREFIX=${stackPrefix}`,
    `CAP=${previews.cap}`,
    `LIFETIME_DAYS=${previews.lifetimeDays}`,
    `MEMORY_CAP_MB=${memoryCapMb}`,
    `RELEASE_MINUTES=${releaseLimitMinutes(plan)}`,
    `IMAGE_NAME=${options.imageName}`,
    `BASE=${previews.domain}`,
    `CLUSTER_ID=${options.clusterId}`,
    `DATA_NODE_ID=${options.dataNodeId}`,
    `EDGE_STACK=${edgeStack}`,
    `EDGE_NETWORK=${swarmPreviewEdgeNetwork(plan.app.name)}`,
    "",
  ].join("\n");

  const recipeFiles: Record<string, string> = {
    "settings.env": settings,
    ...template.stacks,
    "template/site.caddy": template.siteCaddy,
    ...Object.fromEntries(
      Object.entries(envFiles).map(([name, content]) => {
        const path = `template/env/${name}`;
        return [path, substituteTokens(path, content)];
      }),
    ),
    ...Object.fromEntries(template.configs.map(({ path, content }) => [path, content])),
  };

  const manifest = formatSwarmPreviewManifest(recipeFiles);
  const manifestSha256 = sha256Hex(manifest);

  const dir = previewRecipeDir(plan);
  const repoFiles: RenderedFile[] = [
    ...Object.keys(recipeFiles)
      .sort()
      .map((rel) => ({
        path: `${dir}/${rel}`,
        content: recipeFiles[rel] as string,
        kind: "runtime" as const,
      })),
    {
      path: `${dir}/recipe.sha256`,
      content: manifest,
      kind: "runtime" as const,
    },
  ];

  return { repoFiles, recipeFiles, manifest, manifestSha256, memoryCapMb };
}

/**
 * Renders the complete Own Swarm pull-request preview recipe ({@link swarmPreviewRecipe}, ADR 0045)
 * with what the server needs around it: the root-owned
 * `/usr/local/libexec/opscrew-swarm-preview` forced-command helper, the hourly systemd GC service &
 * timer units and the preview edge stack.
 */
export function renderSwarmPreviewRecipe(
  plan: DeployPlan,
  options: SwarmPreviewRecipeOptions,
): RenderedSwarmPreviewRecipe {
  requireOwnSwarm(plan);
  const sshUser = checkSshUser(options.sshUser);
  const recipe = swarmPreviewRecipe(plan, options, swarmPreviewEdgeStackName(plan.app.name));
  const edgeStack = renderSwarmPreviewEdgeStack(plan, {
    dataNodeId: options.dataNodeId,
    ...(options.tlsMode === undefined ? {} : { tlsMode: options.tlsMode }),
  });

  const gcServiceName = `opscrew-swarm-preview-gc-${plan.app.name}.service`;
  const gcTimerName = `opscrew-swarm-preview-gc-${plan.app.name}.timer`;
  const minute = String(gcMinuteFor(plan.app.name)).padStart(2, "0");
  const gcServiceUnit = [
    "[Unit]",
    `Description=OpsCrew Own Swarm idle PR preview cleanup for ${plan.app.name}`,
    "After=docker.service",
    "Requires=docker.service",
    "",
    "[Service]",
    "Type=oneshot",
    `User=${sshUser}`,
    `ExecStart=${SWARM_PREVIEW_HELPER_PATH} ${plan.app.name} gc`,
    "NoNewPrivileges=yes",
    "",
  ].join("\n");
  const gcTimerUnit = [
    "[Unit]",
    `Description=Hourly OpsCrew Own Swarm PR preview cleanup timer for ${plan.app.name}`,
    "",
    "[Timer]",
    `OnCalendar=*-*-* *:${minute}:00`,
    "Persistent=true",
    "",
    "[Install]",
    "WantedBy=timers.target",
    "",
  ].join("\n");

  return {
    ...recipe,
    helperScript: renderSwarmPreviewHelperScript(),
    gcServiceName,
    gcServiceUnit,
    gcTimerName,
    gcTimerUnit,
    edgeStack,
  };
}

const OWN_PULL =
  "github.event.pull_request.head.repo.full_name == github.repository && github.actor != 'dependabot[bot]'";
const READY = `${OWN_PULL} && github.event.action != 'closed' && !github.event.pull_request.draft`;
const NUMBER = "${{ github.event.pull_request.number }}";
const HEAD_COMMIT = "${{ github.event.pull_request.head.sha }}";

/**
 * Renders `.github/workflows/opscrew-preview[-<key>].yml` for an Own Swarm preview environment.
 * Extracts only the `sha256:<64 hex>` digest from the built image and invokes the forced-command
 * SSH key with strictly `up <number> <digest>` or `down <number>`.
 */
export function renderSwarmPreviewWorkflow(
  plan: DeployPlan,
  ctx: RenderContext,
  options: { sshUser?: string } = {},
): RenderedFile {
  const sshUser = checkSshUser(options.sshUser);
  const previews = plan.environment?.previews;
  if (previews === undefined) {
    throw new OpsCrewError(
      "INTERNAL",
      `OpsCrew rendered a Swarm preview workflow for ${planFilePath(plan)}, which has no previews.`,
    );
  }
  const portainerRefusal = portainerSwarmPreviewsRefusal(plan);
  if (portainerRefusal !== undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Cannot render Swarm preview workflow: ${portainerRefusal.problem}.`,
      {
        hint: portainerRefusal.fix,
      },
    );
  }
  if (onForge(plan)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "OpsCrew's Own Swarm previews work only for a repository on GitHub.",
      { hint: "Remove environment.previews from the environment's plan." },
    );
  }
  checkSshPort(ctx.sshPort);
  const path = previewWorkflowPathFor(plan.app.key);
  const key = plan.app.key;
  const paths = pushPaths(
    { ...plan, cicd: { ...plan.cicd, workflowPath: path } },
    buildReads(plan),
    ctx,
  );
  const environment = githubEnvironment(plan);
  const zoneEsc = previews.domain.replaceAll(".", "\\.");
  const readSwarmAnswer = (request: "up" | "down"): string[] => {
    const refused =
      "2 refused (request|option|path|command|number|digest|token|tampered|prefix|swarm|memory|label)|6 busy [0-9]{1,6}";
    const exact =
      request === "up"
        ? `[[ "$answer" =~ ^(0\\ running|5\\ seed-failed)\\ pr-${NUMBER}-[a-z0-9]{10}\\.${zoneEsc}$ ]]`
        : `[[ "$answer" == "0 removed $NUMBER" ]]`;
    return [
      "state=error",
      "detail=",
      "last=\"${out##*$'\\n'}\"",
      request === "up"
        ? `known='^(${refused}|3 cap [0-9]{1,2}/[0-9]{1,2}|4 failed (pull|release|start|edge))$'`
        : `known='^(${refused})$'`,
      'if [[ "$code" -eq 255 ]]; then',
      "  state=unreachable",
      "elif [[ \"$last\" == 'opscrew-swarm-preview: '* ]]; then",
      '  answer="$code ${last#opscrew-swarm-preview: }"',
      `  if ${exact} || [[ "$answer" =~ $known ]]; then`,
      '    answer="${answer#* }"',
      '    state="${answer%% *}"',
      '    detail="${answer#* }"',
      "  fi",
      "fi",
      '{ echo "state=$state"; echo "detail=$detail"; } >> "$GITHUB_OUTPUT"',
      'echo "The Swarm preview manager answered: $state $detail"',
    ];
  };

  const deployJobLines = job({
    id: "deploy",
    name: "Start or update the Swarm preview",
    needs: "build",
    if: `\${{ ${READY} }}`,
    ...(environment === undefined
      ? {}
      : { environment: { name: environment, url: "${{ steps.up.outputs.url }}" } }),
    permissions: ["contents: read", "packages: read"],
    outputs: [
      "state: ${{ steps.up.outputs.state }}",
      "detail: ${{ steps.up.outputs.detail }}",
      "url: ${{ steps.up.outputs.url }}",
    ],
    steps: [
      ...sshKeySetup(plan, false),
      "- id: up",
      "  name: Ask the Swarm manager to deploy the PR preview stack",
      "  env:",
      `    HOST: ${secret(plan, DEPLOY_SECRETS.host)}`,
      "    IMAGE: ${{ needs.build.outputs.image }}",
      `    NUMBER: ${NUMBER}`,
      `    SEE: ${opscrew(plan, "preview logs")} <number>`,
      "    REGISTRY_TOKEN: ${{ secrets.GITHUB_TOKEN }}",
      ...run([
        "set -uo pipefail",
        ...CHECK_IMAGE,
        'DIGEST="${IMAGE#*@}"',
        'if [[ ! "$DIGEST" =~ ^sha256:[0-9a-f]{64}$ ]]; then echo "::error::Expected a sha256 image digest"; exit 1; fi',
        sshOptsLine(ctx.sshPort, false, false),
        "code=0",
        // Sends ONLY the PR number and sha256 digest; the forced command renders the stack itself.
        `out="$(printf '%s\\n' "$REGISTRY_TOKEN" | ssh "\${ssh_opts[@]}" "${sshUser}@\${HOST}" "up $NUMBER $DIGEST")" || code=$?`,
        "unset REGISTRY_TOKEN",
        ...readSwarmAnswer("up"),
        "url=",
        // A preview whose seed failed runs too, only without its test data.
        'if [[ "$state" == running || "$state" == seed-failed ]]; then',
        '  url="https://$detail"',
        "fi",
        'echo "url=$url" >> "$GITHUB_OUTPUT"',
        'if [[ "$state" == seed-failed ]]; then echo "::warning::The preview runs, but its seed command failed. See its log with: ${SEE}"; fi',
      ]),
      "- name: Stop unless the preview runs",
      "  if: steps.up.outputs.url == ''",
      "  env:",
      "    STATE: ${{ steps.up.outputs.state }}",
      "    DETAIL: ${{ steps.up.outputs.detail }}",
      ...run(['echo "::error::The Swarm preview did not start ($STATE $DETAIL)."', "exit 1"]),
      "- name: Write preview metadata artifact",
      "  if: steps.up.outputs.url != ''",
      "  env:",
      "    PREVIEW_URL: ${{ steps.up.outputs.url }}",
      "    PREVIEW_STATE: ${{ steps.up.outputs.state }}",
      `    PREVIEW_PR: ${NUMBER}`,
      `    PREVIEW_COMMIT: ${HEAD_COMMIT}`,
      `    PREVIEW_APP: ${plan.app.name}`,
      ...run([
        "set -euo pipefail",
        `node -e 'const fs=require("node:fs");fs.writeFileSync(process.env.RUNNER_TEMP+"/${PREVIEW_ARTIFACT_FILE}",JSON.stringify({url:process.env.PREVIEW_URL,state:process.env.PREVIEW_STATE,pr:Number(process.env.PREVIEW_PR),commit:process.env.PREVIEW_COMMIT,app:process.env.PREVIEW_APP},null,2)+"\\n");'`,
      ]),
      "- name: Publish preview URL artifact",
      "  if: steps.up.outputs.url != ''",
      `  uses: ${ACTIONS.uploadArtifact}`,
      "  with:",
      `    name: ${previewArtifactName(plan.app.key)}`,
      `    path: \${{ runner.temp }}/${PREVIEW_ARTIFACT_FILE}`,
      `    retention-days: ${previews.lifetimeDays}`,
      "    if-no-files-found: error",
    ],
  });

  const removeJobLines = job({
    id: "remove",
    name: "Remove the Swarm preview",
    if: `\${{ ${OWN_PULL} && github.event.action == 'closed' }}`,
    ...(environment === undefined ? {} : { environment: { name: environment, deployment: false } }),
    permissions: ["deployments: write", "packages: write"],
    steps: [
      ...sshKeySetup(plan, false),
      "- id: down",
      "  name: Ask the Swarm manager to remove the PR preview stack",
      "  env:",
      `    HOST: ${secret(plan, DEPLOY_SECRETS.host)}`,
      `    NUMBER: ${NUMBER}`,
      ...run([
        "set -uo pipefail",
        sshOptsLine(ctx.sshPort, false, false),
        "code=0",
        `out="$(ssh "\${ssh_opts[@]}" "${sshUser}@\${HOST}" "down $NUMBER" < /dev/null)" || code=$?`,
        ...readSwarmAnswer("down"),
      ]),
      "- name: Delete the images of pull requests no longer open",
      "  if: ${{ !cancelled() }}",
      "  shell: node {0}",
      "  env:",
      "    TOKEN: ${{ secrets.GITHUB_TOKEN }}",
      `    NUMBER: ${NUMBER}`,
      "  run: |",
      ...block([...previewImagesScript(plan).split("\n"), "main();"], 4),
      "- name: Stop unless the preview was removed",
      "  if: steps.down.outputs.state != 'removed'",
      "  env:",
      "    STATE: ${{ steps.down.outputs.state }}",
      ...run([
        'echo "::error::The Swarm manager did not confirm the preview removal ($STATE)."',
        "exit 1",
      ]),
    ],
  });

  const skippedJobLines = job({
    id: "skipped",
    name: "Say why there is no preview",
    if: `\${{ !(${OWN_PULL}) && github.event.action != 'closed' }}`,
    permissions: [],
    steps: [
      "- name: Say why there is no preview",
      ...run([
        "set -euo pipefail",
        'echo "No preview for this pull request: OpsCrew makes previews only of pull requests from branches of this repository, never from forks or Dependabot, whose runs get no secrets." >> "$GITHUB_STEP_SUMMARY"',
      ]),
    ],
  });

  const lines = [
    `# Generated by OpsCrew from ${planFilePath(plan)}; \`${provisionCommand(plan)}\` regenerates it.`,
    `# Builds each pull request from a branch of this repository and asks your Docker Swarm manager`,
    `# to deploy an isolated stack (${swarmPreviewStackPrefix(plan.app.name)}<number>) via the forced command`,
    `# ${SWARM_PREVIEW_HELPER_PATH} ${plan.app.name}. The manager verifies the SHA-256 recipe and accepts`,
    `# only a PR number and a sha256 image digest. \`${opscrew(plan, "preview list")}\` lists active previews.`,
    `name: OpsCrew Swarm preview${key === undefined ? "" : ` ${key}`}`,
    "",
    "on:",
    "  pull_request:",
    "    types: [opened, synchronize, reopened, ready_for_review, closed]",
    "    paths:",
    ...paths.map((p) => `      - ${JSON.stringify(p)}`),
    "",
    "permissions:",
    "  contents: read",
    "",
    "concurrency:",
    `  group: opscrew-preview${key === undefined ? "" : `-${key}`}-${NUMBER}`,
    "  cancel-in-progress: true",
    "",
    "jobs:",
    ...skippedJobLines,
    "",
    ...buildJob(plan, `\${{ ${READY} }}`),
    "",
    ...deployJobLines,
    "",
    ...removeJobLines,
    "",
  ];
  return { path, content: lines.join("\n"), kind: "workflow", template: templateOf("gha-preview") };
}
