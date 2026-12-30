/**
 * An app behind Cloudflare Access (`security.cloudflareAccess`), seen from outside: a visitor
 * without a login gets Access's login page on every path but the one OpsCrew leaves open. So a
 * request there says nothing about the app, and `isAccessLogin` tells that page from the app's own
 * answer in every check that asks the app's public address.
 */
import { type DeployPlan, webProcessOf } from "@opscrew/plan-schema";

export { isAccessLogin, isOpenAnswer } from "../check/check.mjs";

/** What of a plan says where Access stands. */
type AccessPlan = Pick<DeployPlan, "app" | "security" | "environment">;

/**
 * The one path of an app behind Access that OpsCrew leaves open to everybody: its health path.
 * `undefined` without Access, for the previews, and for the health path `/`, which would open the
 * front page (and so the app).
 */
export function accessHealthPath(plan: AccessPlan): string | undefined {
  if (plan.security.cloudflareAccess === undefined) return undefined;
  if (plan.environment?.previews !== undefined) return undefined;
  const path = webProcessOf(plan)?.healthPath;
  return path?.startsWith("/") && path !== "/" ? path : undefined;
}

/** Whether Access's login page answers a visitor without a login at `path` of the app's address. */
export function behindAccess(plan: AccessPlan, path: string): boolean {
  return plan.security.cloudflareAccess !== undefined && path !== accessHealthPath(plan);
}
