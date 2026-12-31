import { type DeployPlan, DeployPlanSchema, isCloudTarget } from "@opscrew/plan-schema";

/** `plan` behind Cloudflare Access (`security.cloudflareAccess`), on the given health path. */
export function withAccess(plan: DeployPlan, o: { healthPath?: string } = {}): DeployPlan {
  const { target } = plan;
  // A server that Cloudflare's proxy reaches directly takes the web's traffic from nobody else.
  const direct =
    isCloudTarget(target) || (target.provider === "own" && target.access === "public");
  return DeployPlanSchema.parse({
    ...plan,
    app: { ...plan.app, healthPath: o.healthPath ?? plan.app.healthPath },
    security: {
      ...plan.security,
      ...(direct ? { httpAllowedFrom: "edge" } : {}),
      cloudflareAccess: { allowedEmails: ["ops@example.com"] },
    },
  });
}
