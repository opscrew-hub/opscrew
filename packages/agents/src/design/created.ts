import type { ComputeCatalog, ComputeOffer, ProviderExtras } from "@opscrew/contracts";
import { formatMoney, lowerFirst, OpsCrewError, taxLabel, toPosixRelative } from "@opscrew/core";
import type { EdgeProxy } from "@opscrew/iac-templates";
import {
  type CloudProvider,
  type CostEstimate,
  type DeployPlan,
  DeployPlanSchema,
  likelyCloudflareZone,
  type OwnDeployTarget,
  type ProjectFacts,
  type Requirements,
} from "@opscrew/plan-schema";
import { cloudProvider, ordersInLocation } from "@opscrew/providers";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { DNS_ELSEWHERE, ISP_TERMS, LARGE_MEDIA, updaterTokenReach } from "../home/texts";
import { UPDATER_TOKEN_VAR, updaterTokenRecipe } from "../home/token";
import { requireNoSharedPreviews } from "../previews/host";
import { vpsConnector } from "../providers";
import { adoptsServers, readCreatedServer } from "../shared/server-record";
import type { Components, DesignedComponents } from "./components";
import { costFor, setupFeeTerm } from "./cost";
import type { HomeDesign } from "./home";
import { noMailServerSize } from "./mail-server";
import {
  CREATED_SERVER_PRICE_NOTE,
  noServerCost,
  type OwnServerDesign,
  type OwnServerOptionInput,
  type OwnServerServing,
  ownBackupsNote,
  ownServerOption,
  servingAccess,
} from "./own";
import type { DesignPreview } from "./run";
import { applied } from "./server-changes";
import { type Sizing, sizeFor, usableOffer } from "./sizing";

/** The plan's `target.created`: the server OpsCrew creates for an own target (ADR 0029, D15). */
export type CreatedTarget = NonNullable<OwnDeployTarget["created"]>;

export interface CreatedServerOptionInput
  extends Omit<OwnServerOptionInput, "catalog" | "shares" | "previewCap" | "previewHost"> {
  /** Where OpsCrew creates the server: a provider whose servers are set up by host plans. */
  provider: CloudProvider;
  /** That provider's catalogue: the sizes it offers, every one unpriced. */
  catalog: ComputeCatalog;
  /** The plan being replaced, whose `target.created` size and image are kept. */
  previous?: DeployPlan;
}

export interface CreatedServerDesign extends OwnServerDesign {
  /** The plan's `target.created`. */
  created: CreatedTarget;
  /** What design says of its price. */
  priceNote: string;
}

function meets(offer: ComputeOffer, sizing: Sizing): boolean {
  return (
    offer.vcpus >= sizing.vcpus &&
    offer.memoryGb >= sizing.memoryGb &&
    offer.diskGb >= sizing.diskGb
  );
}

function smallestFirst(a: ComputeOffer, b: ComputeOffer): number {
  return a.memoryGb - b.memoryGb || a.vcpus - b.vcpus || a.diskGb - b.diskGb;
}

/**
 * The previous plan's `target.created` at `provider`: its size is kept until a newer interview
 * (as `target.backups` is), its image always. After a newer interview, the size is `recorded`.
 */
function keptCreated(
  previous: DeployPlan | undefined,
  provider: CloudProvider,
  requirements: Requirements,
): { serverType?: string; recorded?: string; image?: string } {
  if (previous?.target.provider !== "own") return {};
  const created = previous.target.created;
  if (created?.provider !== provider) return {};
  const answeredLater = Date.parse(requirements.answeredAt) > Date.parse(previous.updatedAt);
  return {
    ...(answeredLater ? { recorded: created.serverType } : { serverType: created.serverType }),
    ...(created.image === undefined ? {} : { image: created.image }),
  };
}

/**
 * Why a newer interview's size `picked` would shrink the disk of the recorded size `recorded`
 * (`offers` lists it), or may (a custom size whose disk OpsCrew can't compare); `undefined` when
 * it doesn't.
 */
function shrinkingDisk(
  definition: ReturnType<typeof cloudProvider>,
  offers: readonly ComputeOffer[],
  picked: ComputeOffer,
  recorded: string,
): string | undefined {
  const before = offers.find((offer) => offer.id === recorded);
  if (before !== undefined && before.diskGb <= picked.diskGb) return undefined;
  const { displayName, serverNoun } = definition;
  const fits = `The newer interview's answers fit ${picked.id} (${picked.diskGb} GB disk), but opscrew/plan.yaml plans the ${serverNoun} as ${recorded}`;
  return before === undefined
    ? `${fits}, a custom size, and OpsCrew can't tell whether ${picked.id} would make its disk smaller, which ${displayName} can't do, so OpsCrew keeps ${recorded}.`
    : `${fits} with a ${before.diskGb} GB disk, and ${displayName} can't make a ${serverNoun}'s disk smaller, so OpsCrew keeps ${recorded}.`;
}

/**
 * The provider's location for the requirements' region (its first there), where the user orders a
 * server OpsCrew adopts (ADR 0029, D14).
 * @throws OpsCrewError `PHASE_PRECONDITION` when the requirements record no region the provider has
 * a location for.
 */
function orderedLocation(
  definition: ReturnType<typeof cloudProvider>,
  requirements: Requirements,
): string {
  const { region } = requirements;
  const location = region === undefined ? undefined : definition.regions.locations[region]?.[0];
  if (location !== undefined) return location;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `opscrew/requirements.yaml doesn't say where most of the app's users are, so OpsCrew can't tell where to order the ${definition.serverNoun} at ${definition.displayName}.`,
    {
      hint: "Run `opscrew interview` again: it asks where most of your users are. Then run `opscrew design` again.",
    },
  );
}

/**
 * What a server the user orders at `definition` costs there (`server` at `location`, its monthly
 * price billed by the provider, with its public IPv4 address where `extras` prices that apart, as
 * netcup does), and how design says so, with its one-time setup fee beside the monthly price. A
 * custom size the catalogue doesn't list has no price OpsCrew knows.
 */
function orderedPrice(
  definition: ReturnType<typeof cloudProvider>,
  server: ComputeOffer,
  extras: ProviderExtras,
  custom: boolean,
  location: string,
  adopted: boolean,
): { cost: CostEstimate; priceNote: string } {
  const { displayName, serverNoun, regions } = definition;
  const where = regions.locationNames?.[location] ?? location;
  if (custom) {
    return {
      cost: noServerCost(
        adopted
          ? `The ${serverNoun} you order at ${displayName} (no price: a size OpsCrew has no price for)`
          : `The ${serverNoun} on ${displayName} (no price: a size OpsCrew has no price for)`,
        server.monthly.currency,
        server.asOf,
      ),
      priceNote: adopted
        ? `No price: OpsCrew has no price for this size; ${displayName} bills the ${serverNoun} you order there.`
        : `No price: OpsCrew has no price for this size; ${displayName} bills the ${serverNoun} there.`,
    };
  }
  const cost = costFor(server, extras, { backups: false });
  const [serverLine, ...others] = cost.breakdown;
  if (serverLine === undefined) throw new Error("A server's cost has a line for the server.");
  const address =
    extras.ipv4Monthly === undefined
      ? ""
      : ` with its public IPv4 address (${formatMoney(server.monthly)} + ${formatMoney(extras.ipv4Monthly)})`;
  const price = `${formatMoney(cost.monthly)} a month${address}, ${taxLabel(cost.monthly.currency, server.pricesIncludeVat)}`;
  const fee = setupFeeTerm(server);
  return {
    cost: {
      ...cost,
      breakdown: [
        {
          ...serverLine,
          item: adopted
            ? `The ${serverNoun} ${server.id} you order at ${displayName} in ${where}`
            : `The ${serverNoun} ${server.id} on ${displayName} in ${where}`,
        },
        ...others,
      ],
    },
    priceNote: adopted
      ? `You order the ${serverNoun} in ${displayName}'s portal, in ${where}, and ${displayName} bills it: ${price}.${fee === undefined ? "" : ` ${fee}`}`
      : `OpsCrew orders the ${serverNoun} at ${displayName} in ${where}, and ${displayName} bills it: ${price}.${fee === undefined ? "" : ` ${fee}`}`,
  };
}

/**
 * The single design option on a server OpsCrew creates at a provider whose servers are set up as
 * servers the user owns (ADR 0029, D15): the smallest size in its catalogue that fits the app's
 * sizing (`sizeFor`), unpriced ("no price: uses your own hardware"), served as `access` and
 * `serving` say. At a provider whose servers the user orders in its portal and OpsCrew adopts
 * (D14), the sizes at its location for the requirements' region, priced as it bills them, and that
 * location recorded. The previous plan's `target.created` size is kept until a newer interview, also a
 * custom one the catalogue doesn't list, and after it, once the plan was applied, whenever the new
 * size's disk would be smaller (or may be, for a custom size), with a warning saying so. When no
 * size fits, the largest, with a warning naming it and the provider's pattern for a custom size.
 * @throws Error when the catalogue lists no size; OpsCrewError `PHASE_PRECONDITION` from
 * {@link orderedLocation}.
 */
export async function buildCreatedServerOption(
  input: CreatedServerOptionInput,
): Promise<CreatedServerDesign> {
  const { provider, facts, requirements } = input;
  const definition = cloudProvider(provider);
  const adopted = adoptsServers(provider);
  const location = ordersInLocation(provider)
    ? orderedLocation(definition, requirements)
    : undefined;
  const offers = (await input.catalog.listOffers(location)).filter(usableOffer).sort(smallestFirst);
  const largest = offers.at(-1);
  if (largest === undefined) throw new Error(`${definition.displayName} lists no server sizes.`);
  const sizing = sizeFor(
    facts,
    requirements,
    input.components,
    input.edge,
    undefined,
    undefined,
    input.caddyMb,
    input.agent,
    input.extraDiskGb,
  );
  const kept = keptCreated(input.previous, provider, requirements);

  const warnings: string[] = [];
  let keep = kept.serverType;
  let server = keep === undefined ? offers.find((offer) => meets(offer, sizing)) : undefined;
  // A newer interview picks the size again, but never one with a smaller disk than the recorded's
  // once the server exists.
  const shrinks =
    kept.recorded === undefined || !applied(input.previous)
      ? undefined
      : shrinkingDisk(definition, offers, server ?? largest, kept.recorded);
  if (shrinks !== undefined) {
    keep = kept.recorded;
    warnings.push(shrinks);
  }
  if (keep !== undefined) {
    // A custom size's numbers are the provider's to read; the option shows the app's need.
    server = offers.find((offer) => offer.id === keep) ?? {
      ...largest,
      id: keep,
      vcpus: sizing.vcpus,
      memoryGb: sizing.memoryGb,
      diskGb: sizing.diskGb,
    };
  } else if (server === undefined) {
    server = largest;
    const memory = Math.round(sizing.memoryGb * 10) / 10;
    const noun = `${definition.displayName} ${definition.serverNoun}`;
    warnings.push(
      `No ${noun} size has the ${sizing.vcpus} vCPU, ${memory} GB memory and ${sizing.diskGb} GB disk this app needs, so OpsCrew plans the largest, ${largest.id} (${largest.vcpus} vCPU, ${largest.memoryGb} GB memory, ${largest.diskGb} GB disk). For a bigger one, set target.created.serverType in opscrew/plan.yaml to a custom size (${definition.terraform.descriptions.serverType}) and run \`opscrew design\` again.`,
    );
  }
  if (
    sizing.components.mailServer &&
    offers.some(({ id }) => id === server?.id) &&
    !meets(server, sizing)
  ) {
    const noun = `${definition.displayName} ${definition.serverNoun} size`;
    throw keep === undefined
      ? noMailServerSize(`No ${noun} has`)
      : noMailServerSize(
          `The ${noun} ${keep} in opscrew/plan.yaml doesn't have`,
          "Set target.created.serverType there to a bigger size",
        );
  }
  const serverType = server.id;
  const custom = !offers.some((offer) => offer.id === serverType);
  const { serverNoun, texts } = definition;
  const ordered =
    location === undefined
      ? undefined
      : orderedPrice(
          definition,
          server,
          await input.catalog.extras(location),
          custom,
          location,
          adopted,
        );
  const own = ownServerOption(input, server, {
    title:
      ordered === undefined || !adopted
        ? `A new ${serverNoun}${texts.design.titleSuffix}`
        : `A ${serverNoun} you order${texts.design.titleSuffix}`,
    noun: texts.design.summaryNoun,
    serverType,
    custom,
    ...(ordered === undefined ? {} : { ordered }),
  });
  const option = { ...own.option, tradeoffs: [...warnings, ...own.option.tradeoffs] };
  const image = kept.image === undefined ? {} : { image: kept.image };
  return {
    option,
    warnings: [...warnings, ...own.warnings],
    created: { provider, serverType, ...image, ...(location === undefined ? {} : { location }) },
    priceNote: ordered?.priceNote ?? CREATED_SERVER_PRICE_NOTE,
  };
}

/**
 * `plan` (an own target, as `optionToPlan` makes it) with the server OpsCrew creates for it:
 * `target.created`, and `amd64`, the only architecture OpsCrew creates.
 */
export function createdPlan(plan: DeployPlan, created: CreatedTarget): DeployPlan {
  if (plan.target.provider !== "own") {
    throw new Error("A server OpsCrew creates and sets up as the user's own is an own target.");
  }
  return DeployPlanSchema.parse({ ...plan, target: { ...plan.target, arch: "amd64", created } });
}

/** What `priceCreated` needs beyond the phase's dependencies. */
export interface CreatedPricing {
  facts: ProjectFacts;
  requirements: Requirements;
  /** A provider whose servers are set up by host plans: the requirements' `provider`. */
  provider: CloudProvider;
  /** How the site is served, from the interview's answers in the server record. */
  serving: OwnServerServing;
  /** What runs next to the app, with the previous plan's edits kept. */
  designed: Omit<DesignedComponents, "warnings">;
  /** What runs on the app's server. */
  components: Components;
  edge: EdgeProxy;
  /** Caddy's memory limit (`target.caddyMemoryMb`), which the sizing counts; 128 MB by default. */
  caddyMb?: number;
  /** OpsCrew's agent runs on the server (`serverAgentOf`), so the sizing counts its memory. */
  agent?: boolean;
  /** Disk the sizing adds for a native game (`linuxgsm.diskGb`, spec FR-9434). */
  extraDiskGb?: number;
  previous: DeployPlan | undefined;
  /** Says a warning (redacted) and keeps it. */
  warn: (text: string) => void;
  /** Design's warnings so far, which the preview returns. */
  warnings: string[];
  /** Says the warnings about the app itself (background jobs, detection's notes). */
  appWarnings: () => void;
  /** The catalogue to size against (default: the provider's). */
  catalog?: ComputeCatalog;
}

/**
 * Design's preview for requirements naming a provider whose servers are set up by host plans: the
 * single option on the server OpsCrew creates there ({@link buildCreatedServerOption}), said as
 * the own server's is.
 */
export async function priceCreated(deps: PhaseDeps, input: CreatedPricing): Promise<DesignPreview> {
  const { facts, requirements, provider, serving, warn } = input;
  const access = servingAccess(serving);
  const design = await buildCreatedServerOption({
    provider,
    facts,
    requirements,
    catalog: input.catalog ?? vpsConnector(provider, deps).catalog(),
    access,
    serving,
    components: input.components,
    edge: input.edge,
    ...(input.caddyMb === undefined ? {} : { caddyMb: input.caddyMb }),
    ...(input.agent === undefined ? {} : { agent: input.agent }),
    ...(input.extraDiskGb === undefined ? {} : { extraDiskGb: input.extraDiskGb }),
    ...(input.previous === undefined ? {} : { previous: input.previous }),
  });
  for (const warning of design.warnings) warn(warning);
  const { option } = design;
  deps.reporter.info(
    deps.redactor.redact(
      `${option.title} (${option.id}): ${lowerFirst(design.priceNote)} — recommended`,
    ),
  );
  deps.reporter.info(ownBackupsNote(input.components));
  input.appWarnings();
  return {
    options: [option],
    priceSource: option.cost.source,
    warnings: input.warnings,
    facts,
    requirements,
    access,
    serving,
    created: design.created,
    ...input.designed,
  };
}

/**
 * The refusal when the interview has recorded nothing about the server OpsCrew creates at
 * `provider`: what to answer, and the command to run again.
 */
export function createdServerUnknown(provider: CloudProvider): OpsCrewError {
  const { displayName, serverNoun } = cloudProvider(provider);
  if (adoptsServers(provider)) {
    return new OpsCrewError(
      "PHASE_PRECONDITION",
      `opscrew/requirements.yaml says OpsCrew adopts the ${serverNoun} you ordered at ${displayName}, but this computer has no answers about it yet.`,
      {
        hint: `Run \`opscrew interview\` and give the ${serverNoun}'s id and the SSH key of its root login. Then run \`opscrew design\` again.`,
      },
    );
  }
  if (ordersInLocation(provider)) {
    return new OpsCrewError(
      "PHASE_PRECONDITION",
      `opscrew/requirements.yaml says OpsCrew orders a new ${serverNoun} for the app on ${displayName}, but this computer has no answers about it yet.`,
      {
        hint: `Run \`opscrew interview\` and give the SSH key OpsCrew logs in with and how the site is served. Then run \`opscrew design\` again.`,
      },
    );
  }
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `opscrew/requirements.yaml says OpsCrew creates a new ${serverNoun} for the app on ${displayName}, but this computer has no answers about it yet.`,
    {
      hint: `Run \`opscrew interview\` and describe the new ${serverNoun}: how the internet reaches it, its address and the SSH key OpsCrew logs in with. Then run \`opscrew design\` again.`,
    },
  );
}

/** What {@link createdHomeDesign} needs besides the project. */
export interface CreatedHomeInput {
  provider: CloudProvider;
  serving: OwnServerServing;
  /** The plan on disk: its `target.home.ipv4: false` is the user's and is kept. */
  previous: DeployPlan | undefined;
  requirements: Pick<Requirements, "dnsProvider" | "domain">;
}

/**
 * Design for a server OpsCrew creates at the user's home (`created.home` recorded, not served through
 * the tunnel) before it exists, so before its network can be read: `target.home.ipv4` is the
 * plan's, else IPv4, and `opscrew provision` reads the network on the new server once it answers,
 * before it sets it up (the checks `designHome` makes, the networks that may reach SSH, the
 * router's forwards). The record stays as the interview left it. `undefined` for a server not at
 * home, or at home through the tunnel.
 * @throws OpsCrewError `PHASE_PRECONDITION` while a preview environment names this server.
 */
export async function createdHomeDesign(
  deps: Pick<PhaseDeps, "paths">,
  input: CreatedHomeInput,
): Promise<HomeDesign | undefined> {
  const created = await readCreatedServer(deps.paths);
  if (created?.home === undefined || input.serving === "tunnel") return undefined;
  const { paths } = deps;
  const flags = await commandFlags(paths.root, paths.environment, paths.app);
  await requireNoSharedPreviews(paths, "serving it at home", `opscrew design${flags}`, true);
  const planFile = toPosixRelative(paths.root, paths.files.plan);
  const planned =
    input.previous?.target.provider === "own" ? input.previous.target.home : undefined;
  const ipv4 = planned?.ipv4 ?? true;
  const { serverNoun } = cloudProvider(input.provider);
  const served = ipv4 ? "over IPv4" : `over IPv6, as target.home.ipv4: false in ${planFile} says`;
  const proxied = input.serving === "proxy";
  const lines = [
    `The new ${serverNoun} serves the site at your home's address, ${served}. It doesn't exist yet, so \`opscrew provision${flags}\` reads your home's network on it once it answers, before it sets it up: it checks that the site can be served that way, finds the networks that may reach SSH, and says what to forward on your router.`,
    ISP_TERMS,
    ...(proxied ? [LARGE_MEDIA] : []),
  ];
  const { dnsProvider, domain } = input.requirements;
  const zone =
    dnsProvider === "cloudflare" && domain !== undefined
      ? (input.previous?.dns.zone ?? likelyCloudflareZone(domain))
      : undefined;
  if (zone === undefined) lines.push(DNS_ELSEWHERE);
  else {
    lines.push(
      "The address updater on your server keeps the site's DNS records at your home's address, with a Cloudflare token of its own.",
      ...updaterTokenRecipe(zone, UPDATER_TOKEN_VAR, `opscrew provision${flags}`, true).split("\n"),
      updaterTokenReach(zone),
    );
  }
  return { ipv4, record: created.home, lines, planFile, flags };
}
