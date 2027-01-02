/**
 * The names of what OpsCrew makes in a namespace. They depend on nothing else here, so the service
 * catalog, which the other renderers read, can name a database's host.
 */
import { sha256Hex } from "@opscrew/core";
import type { DeployPlan, PlanService } from "@opscrew/plan-schema";

/** Sanitizes an arbitrary identifier into a valid DNS-1123 label fragment (<= 63 chars). */
export function sanitizeK8sName(raw: string, maxLength = 63): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+/, "")
    .replace(/-+$/, "");
  const base = cleaned.length > 0 ? cleaned : "app";
  return base.slice(0, maxLength).replace(/-+$/, "") || "app";
}

/** Builds a deterministic DNS-1123 Kubernetes resource name `<app>-<suffix>` (<= 63 chars). */
export function k8sWorkloadName(appName: string, suffix: string): string {
  const cleanSuffix = sanitizeK8sName(suffix, 32);
  const maxAppLen = Math.max(1, 63 - cleanSuffix.length - 1);
  const cleanApp = sanitizeK8sName(appName, maxAppLen);
  return `${cleanApp}-${cleanSuffix}`;
}

/** A StatefulSet's name is at most this long: its Pods' labels add a dash and ten characters. */
const DATABASE_NAME_MAX = 52;

/**
 * The name of a database's StatefulSet, volume, Service, settings, policy and Secret, which is also
 * the host the app reaches it at. Two long app names that start alike get different ones.
 */
export function k8sDatabaseName(
  plan: Pick<DeployPlan, "app">,
  service: Pick<PlanService, "name">,
): string {
  const suffix = `-db-${sanitizeK8sName(service.name, 20)}`;
  const app = sanitizeK8sName(plan.app.name);
  const room = DATABASE_NAME_MAX - suffix.length;
  if (app.length <= room) return `${app}${suffix}`;
  const hash = sha256Hex(app).slice(0, 8);
  return `${sanitizeK8sName(app, room - hash.length - 1)}-${hash}${suffix}`;
}
