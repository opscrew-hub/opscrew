import type { ComputeCatalog, ComputeOffer } from "@opscrew/contracts";
import { lowerFirst } from "@opscrew/core";
import type { EdgeProxy } from "@opscrew/iac-templates";
import {
  type CloudProvider,
  type DeployPlan,
  DeployPlanSchema,
  type OwnDeployTarget,
  type ProjectFacts,
  type Requirements,
} from "@opscrew/plan-schema";
import { cloudProvider } from "@opscrew/providers";
import type { PhaseDeps } from "../context";
import { vpsConnector } from "../providers";
import type { Components, DesignedComponents } from "./components";
import {
  CREATED_SERVER_PRICE_NOTE,
  OWN_SERVER_BACKUPS_NOTE,
  type OwnServerDesign,
  type OwnServerOptionInput,
  type OwnServerServing,
  ownServerOption,
  servingAccess,
} from "./own";
import type { DesignPreview } from "./run";
import { type Sizing, sizeFor, usableOffer } from "./sizing";

/** The plan's `target.created`: the server OpsCrew creates for an own target (ADR 0029, D15). */
export type CreatedServer = NonNullable<OwnDeployTarget["created"]>;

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
  created: CreatedServer;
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
 * (as `target.backups` is), its image always.
 */
function keptCreated(
  previous: DeployPlan | undefined,
  provider: CloudProvider,
  requirements: Requirements,
): { serverType?: string; image?: string } {
  if (previous?.target.provider !== "own") return {};
  const created = previous.target.created;
  if (created?.provider !== provider) return {};
  const answeredLater = Date.parse(requirements.answeredAt) > Date.parse(previous.updatedAt);
  return {
    ...(answeredLater ? {} : { serverType: created.serverType }),
    ...(created.image === undefined ? {} : { image: created.image }),
  };
}

/**
 * The single design option on a server OpsCrew creates at a provider whose servers are set up as
 * servers the user owns (ADR 0029, D15): the smallest size in its catalogue that fits the app's
 * sizing (`sizeFor`), unpriced ("no price: uses your own hardware"), served as `access` and
 * `serving` say. The previous plan's `target.created` size is kept until a newer interview, also a
 * custom one the catalogue doesn't list. When no size fits, the largest, with a warning naming it
 * and the provider's pattern for a custom size.
 * @throws Error when the catalogue lists no size.
 */
export async function buildCreatedServerOption(
  input: CreatedServerOptionInput,
): Promise<CreatedServerDesign> {
  const { provider, facts, requirements } = input;
  const definition = cloudProvider(provider);
  const offers = (await input.catalog.listOffers()).filter(usableOffer).sort(smallestFirst);
  const largest = offers.at(-1);
  if (largest === undefined) throw new Error(`${definition.displayName} lists no server sizes.`);
  const sizing = sizeFor(facts, requirements, input.components, input.edge);
  const kept = keptCreated(input.previous, provider, requirements);

  const warnings: string[] = [];
  let server =
    kept.serverType === undefined ? offers.find((offer) => meets(offer, sizing)) : undefined;
  if (kept.serverType !== undefined) {
    // A custom size's numbers are the provider's to read; the option shows the app's need.
    server = offers.find((offer) => offer.id === kept.serverType) ?? {
      ...largest,
      id: kept.serverType,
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
  const serverType = server.id;
  const own = ownServerOption(input, server, {
    title: `A new ${definition.serverNoun}${definition.texts.design.titleSuffix}`,
    noun: definition.texts.design.summaryNoun,
    serverType,
    custom: !offers.some((offer) => offer.id === serverType),
  });
  const option = { ...own.option, tradeoffs: [...warnings, ...own.option.tradeoffs] };
  const image = kept.image === undefined ? {} : { image: kept.image };
  return {
    option,
    warnings: [...warnings, ...own.warnings],
    created: { provider, serverType, ...image },
  };
}

/**
 * `plan` (an own target, as `optionToPlan` makes it) with the server OpsCrew creates for it:
 * `target.created`, and `amd64`, the only architecture OpsCrew creates.
 */
export function createdPlan(plan: DeployPlan, created: CreatedServer): DeployPlan {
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
    ...(input.previous === undefined ? {} : { previous: input.previous }),
  });
  for (const warning of design.warnings) warn(warning);
  const { option } = design;
  deps.reporter.info(
    deps.redactor.redact(
      `${option.title} (${option.id}): ${lowerFirst(CREATED_SERVER_PRICE_NOTE)} — recommended`,
    ),
  );
  deps.reporter.info(OWN_SERVER_BACKUPS_NOTE);
  input.appWarnings();
  return {
    options: [option],
    priceSource: "live",
    warnings: input.warnings,
    facts,
    requirements,
    access,
    serving,
    created: design.created,
    ...input.designed,
  };
}
