import type { ComputeCatalog, ComputeOffer } from "@opscrew/contracts";
import { listText, OpsCrewError, plural } from "@opscrew/core";
import { KAMAL_PROXY_MEMORY_MB, providerBucket } from "@opscrew/iac-templates";
import type { DeployPlan, Previews, ProjectFacts } from "@opscrew/plan-schema";
import { storageVariableKind } from "../shared/app-env";
import {
  type AppMemoryInput,
  appMemoryLimits,
  memoryHeadroom,
  SYSTEM_RESERVE_MB,
} from "../shared/memory";
import type { PlacementEdits, PreviewAddon } from "./placement-edits";
import { type Sizing, usableOffer } from "./sizing";

/** The most previews a preview server runs at once (`environment.previews.cap`'s bound). */
const MAX_PREVIEW_CAP = 20;

/** What design is told about a new preview environment (`opscrew env add --previews`). */
export interface PreviewDesignInput {
  /** The preview zone (`previews.domain` or its parent zone), checked by `env add`: the wildcard record `*.<previews.domain>` goes in it. */
  zone: string;
  /** DNS provider for the preview zone (`"cloudflare"` default; `"dnssrv"` for OpsCrew Managed DNS, #203). */
  dnsProvider?: "cloudflare" | "dnssrv";
  /** The server type the user chose (`--size`): the cap is what its memory holds. */
  serverType?: string;
}

const gb = (mb: number) => `${(mb / 1024).toFixed(1)} GB`;

/**
 * Another environment's server a preview environment runs on (`previews.server`, spec.md US9):
 * its name, what its own containers take there (their memory limits), and whether its web ports
 * accept only Cloudflare (its plan's `webOnlyFromCloudflare`).
 */
export interface PreviewHost {
  environment: string;
  memoryMb: number;
  cloudflareOnly: boolean;
}

/**
 * Extra memory for per-preview `kamal-proxy` containers beyond the single proxy already counted in
 * `edgeMb`: on a dedicated preview server `cap - 1` additional proxies, and on a shared host all
 * `cap` previews (the host app already uses `edgeMb`'s proxy).
 */
function previewProxiesMb(cap: number, sharedHost: boolean): number {
  return KAMAL_PROXY_MEMORY_MB * (sharedHost ? cap : Math.max(0, cap - 1));
}

/**
 * The memory line of a preview server: the cap, each preview's memory limits (the app and its
 * services, as the runtime renders them), extra per-preview proxies, on another environment's
 * server what that environment takes (`host`), the edge's and the system's share and what stays
 * free.
 */
export function previewMemoryText(
  components: AppMemoryInput,
  cap: number,
  serverMb: number,
  edgeMb: number,
  host?: Pick<PreviewHost, "environment" | "memoryMb">,
): string {
  const limits = appMemoryLimits(components);
  const each = limits.reduce((sum, limit) => sum + limit.memoryMb, 0);
  const hostMb = host?.memoryMb ?? 0;
  const extraProxies = previewProxiesMb(cap, host !== undefined);
  const free = Math.max(
    0,
    serverMb - cap * each - extraProxies - hostMb - edgeMb - SYSTEM_RESERVE_MB,
  );
  const proxies =
    extraProxies === 0
      ? ""
      : `; ${extraProxies} MB for ${host === undefined ? "additional preview proxies" : "their proxies"}`;
  const beside = host === undefined ? "" : `; ${host.environment}'s own containers ${hostMb} MB`;
  return `Memory limits: up to ${plural(cap, "preview")} at once, each ${each} MB (${limits.map((l) => `${l.name} ${l.memoryMb} MB`).join(", ")})${proxies}${beside}; OpsCrew's edge and the system ${edgeMb + SYSTEM_RESERVE_MB} MB; ${gb(free)} of ${gb(serverMb)} free.`;
}

/** How many previews of `eachMb` (plus each preview's proxy) a server of `serverMb` holds next to the edge and the system. */
function capFor(serverMb: number, eachMb: number, edgeMb: number): number {
  const frontEdge = Math.max(0, edgeMb - KAMAL_PROXY_MEMORY_MB);
  return Math.min(
    MAX_PREVIEW_CAP,
    Math.floor((serverMb - SYSTEM_RESERVE_MB - frontEdge) / (eachMb + KAMAL_PROXY_MEMORY_MB)),
  );
}

/**
 * The catalogue and cap a preview server is designed with: the cap as given, or with a server
 * type chosen (`serverType`), the catalogue of that type only and the cap its memory holds. The
 * type must be one design can choose for one preview (`sizing`, `sizeFor`'s): x86, available,
 * not deprecated, shared vCPUs (previews ask for no dedicated ones), the vCPUs, disk and memory
 * floor of the sizing, and room for a preview.
 * @throws OpsCrewError `INVALID_INPUT`, listing those it can choose, for any other type.
 */
export async function previewCapacity(
  catalog: ComputeCatalog,
  input: { cap: number; serverType?: string | undefined },
  sizing: Sizing,
  locations: readonly string[],
): Promise<{ catalog: ComputeCatalog; cap: number }> {
  const { serverType } = input;
  if (serverType === undefined) return { catalog, cap: input.cap };
  const capOf = (offer: ComputeOffer) =>
    capFor(offer.memoryGb * 1024, sizing.limitsMb, sizing.edgeMb);
  const choosable = (await Promise.all(locations.map((l) => catalog.listOffers(l))))
    .flat()
    .filter(
      (o) =>
        usableOffer(o) &&
        o.cpuType === "shared" &&
        o.vcpus >= sizing.vcpus &&
        o.diskGb >= sizing.diskGb &&
        o.memoryGb >= sizing.memoryGb &&
        capOf(o) >= 1,
    );
  const offer = choosable.find((o) => o.id === serverType);
  if (offer === undefined) {
    const types = [...new Set(choosable.map((o) => o.id))].sort();
    throw new OpsCrewError(
      "INVALID_INPUT",
      `There is no ${serverType} server type previews can use here; choose one of ${listText(types)}. Nothing was written.`,
      { hint: "Give one of them with --size, or give --cap instead." },
    );
  }
  const only: ComputeCatalog = {
    provider: catalog.provider,
    listOffers: async (location) =>
      (await catalog.listOffers(location)).filter((o) => o.id === serverType),
    extras: (location) => catalog.extras(location),
  };
  return { catalog: only, cap: capOf(offer) };
}

/**
 * Refuses (`PHASE_PRECONDITION`) a server the user owns whose memory, after the system's and the
 * edge's share, does not hold `cap` previews of `eachMb`; on another environment's server
 * (`host`, spec.md US9), after that environment's own needs too. It says the cap that fits.
 */
export function requirePreviewsFit(
  serverMb: number,
  cap: number,
  eachMb: number,
  edgeMb: number,
  host?: Pick<PreviewHost, "environment" | "memoryMb">,
): void {
  const hostMb = host?.memoryMb ?? 0;
  const extraProxies = previewProxiesMb(cap, host !== undefined);
  if (memoryHeadroom(serverMb, cap * eachMb + extraProxies + hostMb, edgeMb).fits) return;
  const available =
    host === undefined
      ? serverMb - SYSTEM_RESERVE_MB - Math.max(0, edgeMb - KAMAL_PROXY_MEMORY_MB)
      : serverMb - SYSTEM_RESERVE_MB - edgeMb - hostMb;
  const fits = Math.max(0, Math.floor(available / (eachMb + KAMAL_PROXY_MEMORY_MB)));
  const server = host === undefined ? "Your server" : `${host.environment}'s server`;
  const after =
    host === undefined
      ? `${SYSTEM_RESERVE_MB} MB for the system and ${edgeMb} MB for OpsCrew's edge`
      : `${SYSTEM_RESERVE_MB} MB for the system, ${edgeMb} MB for OpsCrew's edge and ${hostMb} MB for ${host.environment}'s own containers (their memory limits)`;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${server} has ${Math.round(serverMb)} MB of memory. After ${after}, ${plural(cap, "preview")} of ${eachMb} MB each (the app and its services' memory limits) do not fit${fits > 0 ? `: at most ${plural(fits, "preview")} ${fits === 1 ? "fits" : "fit"}` : ""}. Nothing was written.`,
    {
      hint: `Lower the cap${fits > 0 ? ` to ${fits}` : ""} (environment.previews.cap in the environment's plan.yaml, or --cap with \`opscrew env add\`), lower the memory limits there, or add memory to the server; then design the environment again.`,
    },
  );
}

/**
 * The app's object storage in a preview environment: no bucket at a provider (a bucket's key would
 * be every preview's, and provision would ask for it), so the variables that point the app at its
 * bucket are the user's own, from the environment's values file. Garage, a service of the preview
 * server, stays: each preview runs its own.
 */
function previewStorage(plan: DeployPlan): Pick<DeployPlan, "storage" | "app"> {
  if (providerBucket(plan) === undefined) return { storage: plan.storage, app: plan.app };
  const { objectStorage: _bucket, ...storage } = plan.storage ?? {};
  const env = plan.app.env.map((variable) =>
    variable.source === "derived" && storageVariableKind(variable.name) !== undefined
      ? { ...variable, source: "user" as const }
      : variable,
  );
  return { storage, app: { ...plan.app, env } };
}

/**
 * The line design says for a preview environment of an app with a bucket at a provider (see
 * {@link previewPlan}); `undefined` without one.
 */
export function previewStorageLine(designed: DeployPlan, name: string): string | undefined {
  const bucket = providerBucket(designed);
  if (bucket === undefined) return undefined;
  return `Previews get no bucket: each preview uses the object storage .env.${name} names (for example a test bucket of yours), not ${bucket.bucket}.`;
}

/**
 * Where a preview environment runs. Each preview's site is a Caddy site, on a server serving the
 * wildcard certificate in `/srv/edge/tls/<app>`. In the user's Portainer, visitors and GitHub come
 * through a Cloudflare Tunnel, and nothing asks Portainer to redeploy: the preview gate starts each
 * preview (feature 113, D7).
 */
function previewTarget(target: DeployPlan["target"]): DeployPlan["target"] {
  if (target.provider === "portainer") {
    return { ...target, edge: "caddy", web: { mode: "tunnel" }, redeploy: "updater" };
  }
  return "edge" in target ? { ...target, edge: "caddy" } : target;
}

/**
 * The memory previews take in the user's Portainer, whose nodes OpsCrew doesn't size: the cap and
 * each preview's memory limits.
 */
export function previewNeedsText(components: AppMemoryInput, cap: number): string {
  const limits = appMemoryLimits(components);
  const each = limits.reduce((sum, limit) => sum + limit.memoryMb, 0);
  return `Memory limits: up to ${plural(cap, "preview")} at once, each ${each} MB (${limits.map((l) => `${l.name} ${l.memoryMb} MB`).join(", ")}), so the Swarm's node they run on needs ${gb(cap * each)} free for them.`;
}

/**
 * The plan of a preview environment, from the one design made for it: the preview zone, a
 * Cloudflare zone of its own (`previews.domain`, data-model.md), without a hostname of its own,
 * behind Cloudflare's proxy and open to Cloudflare only, no signing and no deploy tags, no bucket
 * at a provider (its storage variables come from the values file, {@link previewStorageLine}), and
 * the detected seed command when its `previews` set none (`null` when detection found none).
 */
export function previewPlan(
  plan: DeployPlan,
  zone: string,
  facts: ProjectFacts,
  dnsProvider: "cloudflare" | "dnssrv" = "cloudflare",
): DeployPlan {
  const { environment } = plan;
  // A later design's block is the previous plan's, which it keeps once this plan is made.
  const previews = environment?.previews;
  const seed = previews?.seed === undefined ? (facts.build.seedCommand ?? null) : previews.seed;
  const dnssrv = dnsProvider === "dnssrv";
  return {
    ...plan,
    ...previewStorage(plan),
    ...(environment === undefined || previews === undefined
      ? {}
      : { environment: { ...environment, previews: { ...previews, seed } } }),
    target: previewTarget(plan.target),
    dns: dnssrv
      ? { provider: "dnssrv", zone, proxied: false, www: false }
      : { provider: "cloudflare", zone, proxied: true, www: false },
    security: { ...plan.security, httpAllowedFrom: dnssrv ? "any" : "edge" },
    supplyChain: { ...plan.supplyChain, sign: false },
    cicd: { ...plan.cicd, deployTags: { enabled: false, release: false } },
  };
}

/** Why each add-on is off in a preview environment. */
const ADDON_OFF: Record<PreviewAddon, string> = {
  beszel: "Beszel is off: it watches prod's servers, not previews.",
  grafanaCloud: "Grafana Cloud is off: it watches prod's servers, not previews.",
  check: "The scheduled check is off: it watches a deployed app, and previews come and go.",
};

/**
 * What a preview environment leaves out of the placement `edits` plan.yaml holds, a line each:
 * every preview runs on its one server, so its extra servers, the self-hosted monitoring and the
 * add-ons go (design places nothing).
 */
export function previewEdits(edits: PlacementEdits): string[] {
  const lines = edits.servers.map((server) => {
    const services = Object.keys(edits.placed).filter((name) => edits.placed[name] === server.name);
    const there =
      services.length === 0
        ? ""
        : `, so ${listText(services)} ${services.length === 1 ? "runs" : "run"} there too`;
    return `Server ${server.name} is left out: every preview runs on the preview environment's one server${there}.`;
  });
  if (edits.monitoring?.enabled === true) {
    lines.push("The self-hosted monitoring is off: it watches prod's servers, not previews.");
  }
  for (const addon of edits.addonsOff ?? []) lines.push(ADDON_OFF[addon]);
  return lines;
}

/** What the previews are, in a line: the cap, their addresses, their lifetime and their seed. */
export function previewsLine(
  previews: Previews,
  dnsProvider: "cloudflare" | "dnssrv" = "cloudflare",
): string {
  const seed =
    previews.seed === null || previews.seed === undefined
      ? "with no seed command"
      : `seeded once with \`${previews.seed}\``;
  const mode =
    dnsProvider === "dnssrv"
      ? "DNS-only via OpsCrew Managed DNS with a wildcard Let's Encrypt certificate (ACME DNS-01)"
      : "behind Cloudflare's proxy";
  return `Previews: up to ${plural(previews.cap, "preview")} at once at pr-<number>-<random>.${previews.domain}, ${mode}, each removed after ${plural(previews.lifetimeDays, "day")} without a push, ${seed}.`;
}
