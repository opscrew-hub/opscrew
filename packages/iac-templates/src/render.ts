import { type DeployPlan, isServerlessTarget, webProcessOf } from "@opscrew/plan-schema";
import { renderInfra } from "./infra";
import { renderPortainerDeployment } from "./portainer-target";
import { type RuntimeContext, renderCompose, renderEdgeSite, renderRuntimeFiles } from "./runtime";
import { renderHeadersEntry, renderWranglerConfig } from "./serverless";
import { isOwnSwarmPlan } from "./swarm";
import type { RenderedFile } from "./types";
import { renderRootPipeline, renderWorkflow, renderWorkflowFiles } from "./workflow";

/**
 * Everything `opscrew provision` writes into the repository for a plan: infrastructure (root module,
 * tfvars, vendored modules), runtime files (Compose, the services' settings files and the crontab,
 * the edge and the app's site files for the plan's proxy) and the deploy workflow; for a Portainer
 * target, {@link renderPortainerDeployment} (its Cloudflare root, if any, the stack template and
 * the workflow); for a server-less target, its infrastructure, on Cloudflare the Wrangler config
 * (and with `render: ssr` the headers wrapper), and its workflow; on the user's own Docker Swarm,
 * only the workflow; in the user's Kubernetes cluster, its Cloudflare root, if any, and the
 * workflow. Deterministic: the same plan and
 * context always produce the same files. Lead-owned.
 */
export function renderDeployment(plan: DeployPlan, ctx: RuntimeContext): RenderedFile[] {
  if (isServerlessTarget(plan.target)) {
    const target = plan.target;
    return [
      ...renderInfra(plan, ctx),
      ...(target.provider === "cloudflare-workers"
        ? [
            renderWranglerConfig(plan),
            ...(target.render === "ssr" ? [renderHeadersEntry(plan)] : []),
          ]
        : []),
      renderWorkflow(plan, ctx),
    ];
  }
  if (plan.target.provider === "portainer") return renderPortainerDeployment(plan, ctx);
  // The manifests need the app's image, which `renderKubernetesManifests` takes.
  if (plan.target.provider === "kubernetes") {
    return [...renderInfra(plan, ctx), ...renderWorkflowFiles(plan, ctx)];
  }
  // `opscrew provision` sends the Swarm stack to the manager itself; the DNS is the user's.
  if (isOwnSwarmPlan(plan)) return renderWorkflowFiles(plan, ctx);
  return [
    ...renderInfra(plan, ctx),
    renderCompose(plan, {
      serverAgent: ctx.serverAgent,
      opscrewVersion: ctx.opscrewVersion,
      loadBalancerStage: ctx.loadBalancerStage,
    }),
    ...renderRuntimeFiles(plan, ctx),
    ...(webProcessOf(plan) !== undefined ? renderEdgeSite(plan, ctx) : []),
    // The workflow and the files of its deploy steps too long for a `run:` (issue #96).
    ...renderWorkflowFiles(plan, ctx),
    ...renderRootPipeline(plan),
  ];
}
