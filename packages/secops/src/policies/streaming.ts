import type { ManagedCloudProviderId, PolicyResult } from "@opscrew/contracts";
import { listText, resolveProjectPaths, toPosixRelative } from "@opscrew/core";
import { edgeProvider } from "@opscrew/edge-providers";
import {
  AWS_CLOUDFRONT_EDGE_SERVICE,
  activeEdgeProvider,
  type DeployPlan,
  isManagedCloudTarget,
} from "@opscrew/plan-schema";

/**
 * Each managed cloud's own edge in front of the whole app: the `target.components.edge.service`
 * that puts it there, its name, and the `opscrew design --set` that takes it away and keeps the
 * app's domain where that needs another compute (Cloud Run alone serves only its run.app address).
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
    off: "edge.service=built-in-tls",
  },
  gcp: {
    service: "global-alb-cloud-cdn",
    name: "Google Cloud CDN",
    off: "compute=compute-engine",
  },
};

/** What {@link evaluateStreamingPolicies} reads of a plan. */
type StreamingPlan = Pick<DeployPlan, "app" | "target" | "dns" | "security" | "environment">;

/** What is in front of the app, as a clause, and how to take it away. */
interface InFront {
  what: string;
  fix: string;
}

/** The plan's file, and the flags of the commands for its app and environment. */
function whereOf({ app, environment }: StreamingPlan): { file: string; flags: string } {
  // Only the layout is needed, so any root does: the path is shown relative to it.
  const paths = resolveProjectPaths(".", {
    env: {},
    app: app.key,
    environment: environment?.name,
  });
  const key = app.key === undefined ? "" : ` --app ${app.key}`;
  const env = environment?.name === undefined ? "" : ` --env ${environment.name}`;
  return { file: toPosixRelative(paths.root, paths.files.plan), flags: `${key}${env}` };
}

function inFrontOf(plan: StreamingPlan): InFront[] {
  const { target, dns } = plan;
  const { file, flags } = whereOf(plan);
  const found: InFront[] = [];
  if (isManagedCloudTarget(target)) {
    const { service, name, off } = CLOUD_EDGES[target.provider];
    if (target.components.edge?.service === service) {
      found.push({
        what: `${name} is in front of it`,
        fix: `run \`opscrew design${flags} --set ${off}\``,
      });
    }
  }
  const tunnel =
    (target.provider === "own" && target.access === "tunnel") ||
    (target.provider === "portainer" && target.web?.mode === "tunnel") ||
    (target.provider === "kubernetes" && target.tunnel !== undefined);
  const active = activeEdgeProvider(plan);
  if (!tunnel && !dns.proxied && active === undefined) return found;
  const what = tunnel
    ? "a tunnel is in front of it"
    : active === undefined
      ? `dns.proxied is true in ${file}, for a proxy in front of it`
      : `${edgeProvider(active).displayName}'s proxy is in front of it`;
  /** The change in the plan, which the next design keeps. */
  const set = (...settings: string[]) =>
    `in ${file} set ${listText([
      ...settings,
      "dns.proxied to false",
      // Left at "edge", the server's web ports would still let in only the edge.
      ...(plan.security.httpAllowedFrom === "edge" ? ['security.httpAllowedFrom to "any"'] : []),
    ])}${dns.edge === undefined ? "" : ", and remove dns.edge"}`;
  /** Design takes how these targets serve the app from the interview, over the plan's own. */
  const answer = (question: string, value: string) =>
    `answer ${question} with ${value} in \`opscrew interview${flags}\`, then run \`opscrew design${flags}\``;
  if (plan.environment?.previews !== undefined && active !== undefined) {
    found.push({ what, fix: set('dns.provider to "dnssrv" (OpsCrew Managed DNS)') });
  } else if (target.provider === "own" && target.shares === undefined) {
    found.push({
      what,
      fix: `${answer("server.serve", "dns-only")} (the internet must be able to reach the server)`,
    });
  } else if (target.provider === "own") {
    found.push({
      what,
      fix: `${set()} (if another app's website on that server is behind a proxy, design follows it: serve that one with DNS only first, or give this app a server of its own)`,
    });
  } else if (target.provider === "portainer") {
    found.push({ what, fix: answer("portainer.web", "caddy") });
  } else if (target.provider === "kubernetes" && tunnel) {
    found.push({ what, fix: answer("kubernetes.web", "ingress") });
  } else {
    found.push({ what, fix: set() });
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
        : `The app's answers never end (app.streaming), but ${inFront.map((edge) => edge.what).join(", and ")}. An edge can cut or hold back such an answer, and every listener's traffic counts there. To fix it, ${inFront.map((edge) => edge.fix).join(", and ")}. If the app's answers do end, remove app.streaming instead.`,
      resource: "app.streaming",
    },
  ];
}
