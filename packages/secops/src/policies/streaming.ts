import type { ManagedCloudProviderId, PolicyResult } from "@opscrew/contracts";
import { listText } from "@opscrew/core";
import { edgeProvider } from "@opscrew/edge-providers";
import {
  AWS_CLOUDFRONT_EDGE_SERVICE,
  activeEdgeProvider,
  type DeployPlan,
  isManagedCloudTarget,
} from "@opscrew/plan-schema";

/**
 * Each managed cloud's own edge in front of the whole app: the `target.components.edge.service`
 * that puts it there, its name, and the `opscrew design --set` that turns it off.
 */
const CLOUD_EDGES: Readonly<
  Record<ManagedCloudProviderId, { service: string; name: string; off: string }>
> = {
  aws: {
    service: AWS_CLOUDFRONT_EDGE_SERVICE,
    name: "Amazon CloudFront",
    off: "pins.cloudFront=false",
  },
  azure: {
    service: "azure-front-door",
    name: "Azure Front Door",
    off: "pins.noFrontDoor=true",
  },
  gcp: {
    service: "global-alb-cloud-cdn",
    name: "Google Cloud CDN",
    off: "pins.noGlobalAlb=true",
  },
};

/** What {@link evaluateStreamingPolicies} reads of a plan. */
type StreamingPlan = Pick<DeployPlan, "app" | "target" | "dns" | "security" | "environment">;

/** What is in front of the app, and how to take it away. */
interface InFront {
  name: string;
  fix: string;
}

function inFrontOf(plan: StreamingPlan): InFront[] {
  const { target, dns } = plan;
  const found: InFront[] = [];
  if (isManagedCloudTarget(target)) {
    const { service, name, off } = CLOUD_EDGES[target.provider];
    if (target.components.edge?.service === service) {
      found.push({ name, fix: `run \`opscrew design --set ${off}\`` });
    }
  }
  const active = activeEdgeProvider(plan);
  const name =
    active === undefined ? "an edge proxy" : `${edgeProvider(active).displayName}'s proxy`;
  /** The change in the plan, ending with what serves the domain without a proxy. */
  const set = (...settings: string[]) =>
    `in opscrew/plan.yaml set ${listText([
      ...settings,
      "dns.proxied to false",
      // Left at "edge", the server's web ports would still let in only the edge.
      ...(plan.security.httpAllowedFrom === "edge" ? ['security.httpAllowedFrom to "any"'] : []),
    ])}${dns.edge === undefined ? "" : ", and remove dns.edge"}`;
  if (target.provider === "own" && target.access === "tunnel") {
    found.push({ name: "a tunnel", fix: set('target.access to "public"') });
  } else if (target.provider === "portainer" && target.web?.mode === "tunnel") {
    found.push({ name: "a tunnel", fix: set('target.web.mode to "caddy"') });
  } else if (plan.environment?.previews !== undefined && active !== undefined) {
    found.push({ name, fix: set('dns.provider to "dnssrv" (OpsCrew Managed DNS)') });
  } else if (dns.proxied || active !== undefined) {
    found.push({ name, fix: set() });
  }
  return found;
}

/**
 * Policy check for an app whose answers never end (`app.streaming`), such as a radio stream; empty
 * for every other plan. It fails while an edge is in front of the app: a DNS host's proxy or
 * `dns.edge`, a tunnel, or the managed cloud's own edge.
 */
export function evaluateStreamingPolicies(plan: StreamingPlan): PolicyResult[] {
  if (plan.app.streaming === undefined) return [];
  const inFront = inFrontOf(plan);
  const passed = inFront.length === 0;
  return [
    {
      policyId: "streaming-no-edge",
      title: "Nothing is in front of an app that streams",
      severity: "high",
      passed,
      message: passed
        ? "Listeners reach the app without a proxy, CDN or tunnel in between, so nothing there cuts or holds back an answer that never ends."
        : `The app's answers never end (app.streaming), but ${inFront.map((edge) => edge.name).join(" and ")} is in front of it. An edge can cut or hold back such an answer, and every listener's traffic counts there. To fix it, ${inFront.map((edge) => edge.fix).join(", and ")}. If the app's answers do end, remove app.streaming instead.`,
      resource: "app.streaming",
    },
  ];
}
