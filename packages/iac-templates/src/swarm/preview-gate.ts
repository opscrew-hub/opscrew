// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Swarm stack and Caddyfile syntax, not JS templates.
/**
 * The preview gate of a Docker Swarm in the user's Portainer (`environment.previews`, feature 113,
 * plan.md D7, ADR 0026's amendment of 2026-12-30): the one static stack that starts and removes
 * the previews of pull requests for GitHub, which has a token that works only there. It takes the
 * place of the forced SSH command of an own Swarm and runs the same helper with the same recipe
 * (`previews.ts`), so its rules have one source.
 *
 * In the stack, all on the Swarm's one manager, read-only and without a capability (but Caddy's one
 * to open port 80):
 * - `cloudflared` and `caddy` serve the previews and the gate's address through a Cloudflare Tunnel;
 * - `gate`, the front, checks the token and the request, and has no Docker access;
 * - `runner` has the manager's Docker socket, and a network of its own that nothing else is on and
 *   that leads nowhere: Docker Swarm starts no service without one.
 *
 * Every program and the recipe are Swarm configs named by their content, so the stack file's
 * SHA-256, which the user approves, binds each byte. The stack file holds the token's SHA-256 only.
 */
import { OpsCrewError, sha256Hex } from "@opscrew/core";
import type { DeployPlan, PortainerDeployTarget } from "@opscrew/plan-schema";
import { stringify } from "yaml";
import { STACK_TUNNEL_ADDRESS_HEADER } from "../edge/client-address";
import { IMAGES } from "../pins";
import { PORTAINER_STACK_VARIABLES } from "../portainer-target/variables";
import { previewRecipeDir } from "../previews";
import { wrongTarget } from "../providers";
import { appStopGraceSeconds } from "../python/server";
import { releaseLimitMinutes } from "../release-task/limit";
import { cloudflaredService, serviceLogging } from "../runtime/services";
import { CONNECTOR_MEMORY_MB } from "../tunnel";
import type { RenderedFile } from "../types";
import { planFilePath } from "../workflow/shared";
import { swarmOverlayEncrypted } from "./own";
import {
  PREVIEW_GATE_FRONT_PATH,
  PREVIEW_GATE_LIMITS,
  PREVIEW_GATE_PATHS,
  PREVIEW_GATE_PORT,
  PREVIEW_GATE_REQUEST_PATH,
  PREVIEW_GATE_RUNNER_PATH,
  PREVIEW_GATE_UID,
  previewGateBundle,
  renderPreviewGateFront,
  renderPreviewGateRunner,
} from "./preview-gate-scripts";
import {
  renderSwarmPreviewHelperScript,
  SWARM_PREVIEW_HELPER_PATH,
  SWARM_PREVIEW_MANIFEST_DIR,
  type SwarmPreviewRecipe,
  type SwarmPreviewRecipeOptions,
  swarmPreviewEdgeNetwork,
  swarmPreviewRecipe,
  swarmPreviewStackPrefix,
} from "./previews";
import type { SwarmConfig } from "./stack";

/** The header line of a gate's stack file, which says OpsCrew made the stack. */
export const PREVIEW_GATE_MANAGED_MARKER = "# OpsCrew-Managed: swarm-preview-gate";

/** The label of the gate's services and volumes, with the app's name. */
export const PREVIEW_GATE_LABEL = "dev.opscrew.preview-gate";

/** The service that runs Docker for the gate, in which OpsCrew runs the helper for the user. */
export const PREVIEW_GATE_RUNNER_SERVICE = "runner";

/** The runner's network, in the stack file: nothing else is on it, and it has no way out. */
export const PREVIEW_GATE_RUNNER_NETWORK = "alone";

/** The gate's name under the previews' domain. */
export const PREVIEW_GATE_SUBDOMAIN = "gate";

/** The variables of the gate's stack in Portainer: values that no file and no config may hold. */
export const PREVIEW_GATE_VARIABLES = {
  /** The Cloudflare Tunnel's token. */
  tunnelToken: PORTAINER_STACK_VARIABLES.tunnelToken,
  /** The preview environment's own values ({@link previewGateValues}). */
  values: "OPSCREW_PREVIEW_VALUES",
  /** With `previews.privateImage`: a GitHub token that only reads packages. */
  packageToken: "OPSCREW_GHCR_READ_TOKEN",
} as const;

/** A Portainer Swarm's plan with previews, which the gate serves. */
export type PreviewGatePlan = DeployPlan & {
  target: PortainerDeployTarget & { swarm: true };
};

/** Whether `plan`'s previews are started by a gate in the user's Portainer. */
export function hasPreviewGate(plan: DeployPlan): plan is PreviewGatePlan {
  return (
    plan.environment?.previews !== undefined &&
    plan.target.provider === "portainer" &&
    plan.target.swarm === true
  );
}

/** The gate's stack in Portainer. */
export function previewGateStackName(app: string): string {
  // Checks the app's name too.
  return `${swarmPreviewStackPrefix(app).slice(0, -"-pr-".length)}-preview-gate`;
}

/** The gate's address: beside the previews' own, which all start with `pr-`. */
export function previewGateHostname(plan: DeployPlan): string {
  const domain = plan.environment?.previews?.domain;
  if (domain === undefined) throw wrongTarget(`${planFilePath(plan)} has no previews.`);
  return `${PREVIEW_GATE_SUBDOMAIN}.${domain}`;
}

/** Where GitHub sends its requests. */
export function previewGateUrl(plan: DeployPlan): string {
  return `https://${previewGateHostname(plan)}${PREVIEW_GATE_REQUEST_PATH}`;
}

/**
 * The value of {@link PREVIEW_GATE_VARIABLES}' `values` for the env file `text`, on one line as
 * Portainer keeps it. Never empty: Docker would fill an empty one from its own environment.
 */
export function previewGateValues(text: string): string {
  return Buffer.from(`# The previews' own values.\n${text}`, "utf8").toString("base64");
}

/** What {@link renderPreviewGate} needs besides the plan. */
export interface PreviewGateOptions extends Omit<SwarmPreviewRecipeOptions, "sshUser"> {
  /** The SHA-256 of the token GitHub gets, as 64 hex digits. */
  tokenSha256: string;
}

/** The gate as it is approved and sent to Portainer. */
export interface RenderedPreviewGate {
  stackName: string;
  /** The stack file. */
  stackYaml: string;
  stackSha256: string;
  /** The Swarm configs it names, each with its content. */
  configs: SwarmConfig[];
  /** The names of the stack's variables ({@link PREVIEW_GATE_VARIABLES}) it needs. */
  variables: string[];
  /** The previews' recipe, which the runner checks before each request. */
  recipe: SwarmPreviewRecipe;
  /** What to commit: the recipe and the stack file. */
  repoFiles: RenderedFile[];
}

/** How long one request may take, in minutes: the waits of an `up` in the helper, one after the other. */
export function previewGateMinutes(plan: DeployPlan): number {
  // The lock, the data services, the release command, the version, the seed.
  const waits = 10 + 15 + releaseLimitMinutes(plan) + 15 + releaseLimitMinutes(plan) + 5;
  // It may remove the preview first, and again at its end: the stop grace and half a minute.
  return waits + 2 * Math.ceil((appStopGraceSeconds(plan) + 30) / 60);
}

/**
 * Caddy's file: the gate's address goes to the front, unbuffered so that its empty lines arrive,
 * and each preview has a file of its own in the folder the runner writes. The visitor's address is
 * the one the tunnel's connector says.
 */
function gateCaddyfile(plan: PreviewGatePlan, stackName: string): string {
  const { name, ranges } = STACK_TUNNEL_ADDRESS_HEADER;
  return [
    `# Generated by OpsCrew: the edge of ${plan.app.name}'s previews and their gate.`,
    "# Served through a Cloudflare Tunnel: Cloudflare terminates TLS, Caddy serves plain HTTP.",
    "{",
    "\tadmin localhost:2019",
    "\tauto_https off",
    "\tservers {",
    `\t\ttrusted_proxies static ${ranges.join(" ")}`,
    `\t\tclient_ip_headers ${name}`,
    "\t}",
    "}",
    "",
    `http://${previewGateHostname(plan)} {`,
    "\trequest_body {",
    "\t\tmax_size 1KB",
    "\t}",
    // The full name: no other network of Caddy's has a service of that name.
    `\treverse_proxy ${stackName}_gate:${PREVIEW_GATE_PORT} {`,
    "\t\tflush_interval -1",
    "\t}",
    "}",
    "",
    "import /etc/caddy/sites/*.caddy",
    "",
  ].join("\n");
}

/**
 * Renders the gate of `plan`'s previews: its stack file, the configs that file names and the
 * recipe. Static: Portainer gets it as text, never from Git, and it has no webhook.
 */
export function renderPreviewGate(
  plan: DeployPlan,
  options: PreviewGateOptions,
): RenderedPreviewGate {
  if (!hasPreviewGate(plan)) {
    throw wrongTarget(`${planFilePath(plan)} has no previews on a Docker Swarm in Portainer.`);
  }
  if (plan.target.web.mode !== "tunnel") {
    throw wrongTarget(
      `${planFilePath(plan)} has previews on a Docker Swarm in Portainer without a Cloudflare Tunnel (target.web.mode: tunnel).`,
    );
  }
  if (!/^[0-9a-f]{64}$/.test(options.tokenSha256)) {
    throw new OpsCrewError("INTERNAL", "The preview gate needs the SHA-256 of its token.");
  }
  const app = plan.app.name;
  const stackName = previewGateStackName(app);
  const { tokenSha256, ...recipeOptions } = options;
  const recipe = swarmPreviewRecipe(plan, recipeOptions, stackName);
  const privateImage = plan.environment?.previews?.privateImage === true;

  const configs: SwarmConfig[] = [];
  /**
   * A config of the stack's, named by its content, where a service has it. With the longest app
   * name and a `name` of six letters its own is as long as Docker allows (64).
   */
  const config = (name: string, content: string, target: string, mode = 0o444) => {
    const sha256 = sha256Hex(content);
    const source = `opscrew-${app}-gate-${name}-${sha256.slice(0, 12)}`;
    configs.push({ name: source, path: `${stackName}/${name}`, content, sha256 });
    return { source, target, mode };
  };

  const labels = { [PREVIEW_GATE_LABEL]: app };
  const service = (
    memoryMb: number,
    fields: Record<string, unknown>,
    networks: readonly string[],
  ): Record<string, unknown> => ({
    ...fields,
    read_only: true,
    cap_drop: ["ALL"],
    networks,
    logging: serviceLogging(),
    deploy: {
      labels,
      mode: "replicated",
      replicas: 1,
      placement: {
        constraints: [`node.id == ${options.dataNodeId}`, "node.role == manager"],
      },
      update_config: { parallelism: 1, order: "stop-first", failure_action: "rollback" },
      restart_policy: { condition: "any", delay: "5s" },
      resources: { limits: { memory: `${memoryMb}M` } },
    },
  });
  const tmpfs = (target: string, size: number) => ({ type: "tmpfs", target, tmpfs: { size } });
  const volume = (source: string, target: string, readOnly = false) => ({
    type: "volume",
    source,
    target,
    ...(readOnly ? { read_only: true } : {}),
  });
  const MB = 1024 * 1024;
  const minutes = String(previewGateMinutes(plan));

  const {
    restart: _restart,
    security_opt: _security,
    cap_drop: _caps,
    ...connector
  } = cloudflaredService({
    environment: { TUNNEL_TOKEN: `\${${PREVIEW_GATE_VARIABLES.tunnelToken}}` },
  }) as Record<string, unknown>;
  const previewsDir = `/srv/apps/${app}/previews`;

  const services = {
    cloudflared: service(CONNECTOR_MEMORY_MB, connector, ["tunnel"]),
    caddy: service(
      128,
      {
        image: IMAGES.caddy.ref,
        configs: [config("caddy", gateCaddyfile(plan, stackName), "/etc/caddy/Caddyfile")],
        volumes: [
          volume("sites", "/etc/caddy/sites", true),
          tmpfs("/data", 8 * MB),
          tmpfs("/config", 8 * MB),
        ],
        // The one capability here: Caddy's program carries it and doesn't start without it.
        cap_add: ["NET_BIND_SERVICE"],
      },
      ["tunnel", "gate", "preview_edge"],
    ),
    gate: service(
      96,
      {
        image: IMAGES.nodeAlpine.ref,
        command: ["node", PREVIEW_GATE_FRONT_PATH],
        user: `${PREVIEW_GATE_UID}:${PREVIEW_GATE_UID}`,
        environment: {
          OPSCREW_GATE_TOKEN_SHA256: tokenSha256,
          OPSCREW_GATE_MINUTES: minutes,
        },
        configs: [config("front", renderPreviewGateFront(), PREVIEW_GATE_FRONT_PATH)],
        volumes: [
          volume("requests", PREVIEW_GATE_PATHS.requests),
          volume("answers", PREVIEW_GATE_PATHS.answers, true),
        ],
        healthcheck: {
          test: [
            "CMD",
            "node",
            "-e",
            `require("node:net").connect(${PREVIEW_GATE_PORT},"127.0.0.1").on("connect",()=>process.exit(0)).on("error",()=>process.exit(1))`,
          ],
          interval: "30s",
          timeout: "10s",
          retries: 3,
          start_period: "20s",
        },
      },
      ["gate"],
    ),
    [PREVIEW_GATE_RUNNER_SERVICE]: service(
      384,
      {
        image: IMAGES.dockerCli.ref,
        entrypoint: [PREVIEW_GATE_RUNNER_PATH],
        // Root for the Docker socket and its own files, without a capability; the front's group for
        // the two folders they share.
        user: `0:${PREVIEW_GATE_UID}`,
        init: true,
        environment: {
          OPSCREW_APP: app,
          OPSCREW_GATE_MINUTES: minutes,
          [PREVIEW_GATE_VARIABLES.values]: `\${${PREVIEW_GATE_VARIABLES.values}}`,
          ...(privateImage
            ? {
                [PREVIEW_GATE_VARIABLES.packageToken]: `\${${PREVIEW_GATE_VARIABLES.packageToken}}`,
              }
            : {}),
        },
        configs: [
          config("runner", renderPreviewGateRunner(), PREVIEW_GATE_RUNNER_PATH, 0o555),
          config("helper", renderSwarmPreviewHelperScript(), SWARM_PREVIEW_HELPER_PATH, 0o555),
          config("recipe", previewGateBundle(recipe.recipeFiles), PREVIEW_GATE_PATHS.recipe),
          config("sums", recipe.manifest, `${SWARM_PREVIEW_MANIFEST_DIR}/${app}.sha256`),
        ],
        volumes: [
          { type: "bind", source: "/var/run/docker.sock", target: "/var/run/docker.sock" },
          volume("requests", PREVIEW_GATE_PATHS.requests),
          volume("answers", PREVIEW_GATE_PATHS.answers),
          tmpfs(PREVIEW_GATE_PATHS.work, 16 * MB),
          tmpfs("/srv/apps", 16 * MB),
          tmpfs("/tmp", 16 * MB),
          volume("state", `${previewsDir}/state`),
          volume("sites", `${previewsDir}/sites`),
        ],
        healthcheck: {
          test: [
            "CMD-SHELL",
            `[ -n "$$(find ${PREVIEW_GATE_PATHS.work}/alive -mmin -2 2>/dev/null)" ]`,
          ],
          interval: "30s",
          timeout: "10s",
          retries: 3,
          start_period: "20s",
        },
      },
      [PREVIEW_GATE_RUNNER_NETWORK],
    ),
  };

  const overlay = {
    driver: "overlay",
    ...(swarmOverlayEncrypted(plan) ? { driver_opts: { encrypted: "true" } } : {}),
  };
  /** A folder both halves share, in memory only: small, and with few files. */
  const shared = (files: number, owner: string) => ({
    driver: "local",
    driver_opts: { type: "tmpfs", device: "tmpfs", o: `size=1m,nr_inodes=${files},${owner}` },
    labels,
  });
  const doc = {
    version: "3.8",
    services,
    networks: {
      tunnel: overlay,
      gate: { ...overlay, internal: true },
      preview_edge: { ...overlay, name: swarmPreviewEdgeNetwork(app) },
      [PREVIEW_GATE_RUNNER_NETWORK]: { ...overlay, internal: true },
    },
    volumes: {
      requests: shared(64, `uid=${PREVIEW_GATE_UID},gid=${PREVIEW_GATE_UID},mode=0770`),
      answers: shared(512, `uid=0,gid=${PREVIEW_GATE_UID},mode=0750`),
      state: { labels },
      sites: { labels },
    },
    configs: Object.fromEntries(configs.map(({ name }) => [name, { external: true }])),
  };
  const stackYaml = [
    PREVIEW_GATE_MANAGED_MARKER,
    `# Generated by OpsCrew from ${planFilePath(plan)}: the gate that starts ${app}'s pull-request previews.`,
    `# Whoever breaks into its ${PREVIEW_GATE_RUNNER_SERVICE} controls the whole Swarm, every other stack included.`,
    stringify(doc, { lineWidth: 0, aliasDuplicateObjects: false }),
  ].join("\n");

  return {
    stackName,
    stackYaml,
    stackSha256: sha256Hex(stackYaml),
    configs,
    variables: [
      PREVIEW_GATE_VARIABLES.tunnelToken,
      PREVIEW_GATE_VARIABLES.values,
      ...(privateImage ? [PREVIEW_GATE_VARIABLES.packageToken] : []),
    ],
    recipe,
    repoFiles: [
      ...recipe.repoFiles,
      {
        path: `${previewRecipeDir(plan)}/gate/swarm-stack.yaml`,
        content: stackYaml,
        kind: "runtime",
      },
    ],
  };
}

/**
 * What the approval of a gate says it may do and what it risks (ADR 0026's terms), one line each.
 */
export function previewGateDisclosure(plan: PreviewGatePlan): string[] {
  const { bodyBytes, perMinute, waiting } = PREVIEW_GATE_LIMITS;
  const stack = previewGateStackName(plan.app.name);
  return [
    `The gate (stack ${stack}) has full access to Docker on your Swarm's manager, because Docker Swarm has no rights for single stacks: whoever breaks into it controls the whole Swarm, every other stack included, with their data and secrets.`,
    `GitHub gets a token that works only at https://${previewGateHostname(plan)}, never a Portainer key or access to Docker. The gate stores only the token's SHA-256.`,
    `It accepts only "up <number> <image digest>", "down <number>" and "list": at most ${bodyBytes} bytes, ${perMinute} requests a minute and ${waiting} waiting. It builds each stack itself from the recipe approved here, and changes only stacks named ${swarmPreviewStackPrefix(plan.app.name)}<number> that carry its own label.`,
    ...(plan.environment?.previews?.privateImage === true
      ? [
          "The gate keeps your GitHub package token (environment.previews.privateImage): whoever breaks into it can read every package that token's account can read. GitHub has no way to list or narrow those, so OpsCrew can't check which they are. Docker Swarm also keeps the token with each preview that runs, until that preview is updated or removed, even after you replace the token or turn this off: revoke the old one on GitHub then.",
        ]
      : []),
  ];
}
