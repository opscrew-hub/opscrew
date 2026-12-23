/**
 * What `opscrew advise` proposes for an app on AWS, Azure or Google Cloud (issue #531): each
 * cloud's own cost and safety advice on the plan, and T10010's rule on autoscaling at its most
 * copies, read from what the cloud's own scaling did. Read-only.
 */
import type { ManagedCloudConnector, ManagedCloudProviderId } from "@opscrew/contracts";
import { errorText, isUserFacingError } from "@opscrew/core";
import { APP_SERVER, type DeployPlan, isManagedCloudTarget } from "@opscrew/plan-schema";
import { loadAwsPlugin, resolveAwsConnector } from "../aws/loader";
import { runAwsAdvise } from "../aws/operations";
import { loadAzurePlugin, resolveAzureConnector } from "../azure/loader";
import { runAzureAdvise } from "../azure/operations";
import type { PhaseDeps } from "../context";
import { loadGcpPlugin, resolveGcpConnector } from "../gcp/loader";
import { runGcpAdvise } from "../gcp/operations";
import { managedCloudName } from "../shared/managed-cloud";
import { atMostProposal } from "./rules/autoscaling";
import { PLAN, withoutStop } from "./rules/shared";
import type { AdviceReport, Proposal, ProposalCategory } from "./types";

type ManagedCloudTarget = Extract<DeployPlan["target"], { provider: ManagedCloudProviderId }>;

/** A cloud's advice on the plan, as each `run<Cloud>Advise` gives it. */
interface CloudAdvice {
  id: string;
  severity: "info" | "warn";
  title: string;
  detail: string;
  estimatedMonthlySavingsUsd?: number;
}

/** Where each cloud's own advice goes, and the design settings that follow it. */
const ADVICE: Readonly<Record<string, { category: ProposalCategory; settings?: string }>> = {
  "aws-avoid-nat-gateway": { category: "cost", settings: "--set pins.noNat=true" },
  "aws-over-budget": { category: "cost" },
  "aws-container-insights-lean": {
    category: "cost",
    settings: "--set observability.containerInsights=false",
  },
  "aws-guardrail-exceptions": { category: "security" },
  "azure-avoid-nat-gateway": {
    category: "cost",
    settings: "--set pins.noNat=true --set network.natGateway=false",
  },
  "azure-avoid-front-door": { category: "cost", settings: "--set pins.noFrontDoor=true" },
  "azure-over-budget": { category: "cost" },
  "azure-guardrail-exceptions": { category: "security" },
  "gcp-avoid-cloud-nat": {
    category: "cost",
    settings: "--set pins.noNat=true --set network.cloudNat=false",
  },
  "gcp-cloudsql-sla": { category: "reliability", settings: "--set database.tier=db-custom-1-3840" },
};

/** What the clouds say when they have nothing to propose. */
const NOTHING = /-posture-clean$/;

const DESIGN_PRICES = "`opscrew design` shows it before anything changes";

function proposalOf(plan: DeployPlan, flags: string, item: CloudAdvice): Proposal {
  const known = ADVICE[item.id];
  const category = known?.category ?? "cost";
  const { monthly, source, asOf } = plan.cost;
  const saves = item.estimatedMonthlySavingsUsd;
  return {
    id: `${category}.env.${item.id.replace(/^(aws|azure|gcp)-/, "")}`,
    category,
    urgency: "when-convenient",
    title: item.title,
    reasons: [{ text: withoutStop(item.detail), basis: PLAN }],
    ...(saves !== undefined && saves > 0 && monthly.currency === "USD"
      ? {
          price: {
            before: monthly.amount,
            after: Math.max(0, monthly.amount - saves),
            currency: monthly.currency,
            source,
            asOf,
          },
        }
      : category === "security"
        ? {}
        : { priceNote: DESIGN_PRICES }),
    apply: {
      kind: "manual",
      text: `Run \`opscrew design${flags} ${known?.settings ?? "--set <setting>=<value>"}\`${known?.settings === undefined ? " with the setting to change" : ""}, then \`opscrew provision${flags}\``,
    },
  };
}

/** The computes each cloud scales itself, and the settings of their fewest and most copies. */
const SCALED: Readonly<
  Record<ManagedCloudProviderId, { computes: readonly string[]; min: string; max: string }>
> = {
  aws: { computes: ["ecs-fargate", "ecs-ec2"], min: "minCopies", max: "maxCopies" },
  azure: { computes: ["container-apps"], min: "minReplicas", max: "maxReplicas" },
  gcp: { computes: ["cloud-run"], min: "minInstances", max: "maxInstances" },
};

/** The autoscaling the plan sets on `target`; `undefined` without any. */
function scalingOf(target: ManagedCloudTarget) {
  const { computes, min, max } = SCALED[target.provider];
  const config: Record<string, unknown> = target.components.compute?.config ?? {};
  const [least, most] = [config[min], config[max]];
  if (!computes.includes(target.compute) || typeof most !== "number") return undefined;
  if (most <= (typeof least === "number" ? least : 0)) return undefined;
  const { cpuTargetPercent: cpu, requestsPerTarget: requests } = config;
  const triggers = [
    ...(typeof cpu === "number" ? [`CPU above ${cpu}%`] : []),
    ...(typeof requests === "number" ? [`more than ${requests} requests per copy`] : []),
  ].join(" or ");
  return {
    most,
    max,
    // Azure and Google Cloud always stop the copies they no longer need.
    stops: target.provider !== "aws" || config.allowScaleInRemoval === true,
    ...(triggers === "" ? {} : { triggers }),
  };
}

async function connectorOf(
  deps: PhaseDeps,
  provider: ManagedCloudProviderId,
): Promise<ManagedCloudConnector> {
  if (provider === "aws") return resolveAwsConnector(await loadAwsPlugin(deps), deps);
  if (provider === "azure") return resolveAzureConnector(await loadAzurePlugin(deps), deps);
  return resolveGcpConnector(await loadGcpPlugin(deps), deps);
}

/** T10010's proposal for the cloud's autoscaling at its most copies, when it is there. */
async function atMostCopies(
  deps: PhaseDeps,
  plan: DeployPlan,
  target: ManagedCloudTarget,
  flags: string,
): Promise<Proposal[]> {
  const scaling = scalingOf(target);
  if (scaling === undefined) return [];
  const { most, max, ...rest } = scaling;
  const connector = await connectorOf(deps, target.provider);
  const read = await connector.readScaling?.({
    appName: plan.app.name,
    environment: deps.paths.environment,
    region: target.region,
    computeKind: target.compute,
    most,
  });
  if (read?.atMostSince === undefined) return [];
  const design = `opscrew design${flags} --set compute`;
  const found = atMostProposal({
    ...rest,
    id: `size.${APP_SERVER}.autoscale-at-most`,
    words: "the app",
    most,
    since: read.atMostSince,
    at: deps.clock.now().toISOString(),
    recipe: "`compute.allowScaleInRemoval` is false",
    raise: `Run \`${design}.${max}=<more than ${most}>\` (with \`--set pins.budgetCapUsd=<usd>\` too when the price passes the cap), then \`opscrew provision${flags}\``,
    release: `Run \`${design}.allowScaleInRemoval=true\`, then \`opscrew provision${flags}\`; if the app needs more copies than these, raise \`compute.${max}\` too`,
  });
  return found === undefined
    ? []
    : [{ ...found, ...(rest.stops ? { priceNote: DESIGN_PRICES } : {}) }];
}

/** Advise's report on an app a cloud runs, the proposals in no order; the caller sorts them. */
export async function cloudAdvice(
  deps: PhaseDeps,
  plan: DeployPlan,
  flags: string,
): Promise<AdviceReport | undefined> {
  const { target } = plan;
  if (!isManagedCloudTarget(target)) return undefined;
  const name = managedCloudName(target.provider);
  deps.reporter.step(`Reading the app's settings and scaling on ${name} (read-only)`);
  const items: readonly CloudAdvice[] =
    target.provider === "aws"
      ? await runAwsAdvise(deps, { plan })
      : target.provider === "azure"
        ? await runAzureAdvise(deps, { plan })
        : await runGcpAdvise(deps, { plan });
  const proposals = items
    .filter((item) => !NOTHING.test(item.id))
    .map((item) => proposalOf(plan, flags, item));
  const checked = [`the plan's cost and safety settings on ${name}`];
  const notRead: string[] = [];
  const scaling = "how long autoscaling has run every copy it may";
  try {
    proposals.push(...(await atMostCopies(deps, plan, target, flags)));
    if (scalingOf(target) !== undefined) checked.push(scaling);
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    notRead.push(deps.redactor.redact(`${scaling}: ${errorText(error)}`));
  }
  if (target.compute === "ec2-compose") {
    notRead.push(
      `the EC2 server itself (memory, disk, load): \`opscrew status${flags}\` shows it, and advise doesn't read it yet`,
    );
  }
  return { proposals, basis: {}, checked, notRead, suggestMonitoring: false };
}
