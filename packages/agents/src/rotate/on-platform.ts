import { PIPELINES } from "@opscrew/iac-templates";
import {
  CICD_HOSTS,
  type DeployPlan,
  onGitHub,
  onOneServer,
  type RegistryLogin,
} from "@opscrew/plan-schema";
import { usesUptimeWorker } from "../check/settings";

/** Whether a deploy followed on `plan`'s Git host proves a rotated deploy key or registry login. */
export function rotatesOnPlatform(plan: Pick<DeployPlan, "cicd">): boolean {
  return PIPELINES[plan.cicd.provider].provesRotations === true;
}

/**
 * The login of a registry the pipeline keeps in its secrets, which {@link rotatesOnPlatform} proves:
 * a user and a token, or a token the user may leave out, for the run's own; undefined for none.
 */
export function registryLoginOf(plan: Pick<DeployPlan, "cicd">): RegistryLogin | undefined {
  return rotatesOnPlatform(plan)
    ? CICD_HOSTS[plan.cicd.provider].registryLogin(plan.cicd.registry)
    : undefined;
}

/** Single rotations that change only servers, a provider or this computer, never the Git host. */
const WITHOUT_HOST: ReadonlySet<string> = new Set([
  "network",
  "device",
  "tunnel-token",
  "state-passphrase",
  "portainer",
  "monitoring",
  "beszel",
  "recovery-key",
  "controller-token",
]);

/** Single rotations whose new value the deploys read, which the app's hold keeps away meanwhile. */
const HELD: ReadonlySet<string> = new Set(["access-token", "edge-origin-token"]);

/** Single rotations a deploy of the app proves before the old value stops working. */
const PROVEN: ReadonlySet<string> = new Set(["storage-links", "storage-sftp"]);

/** The user's tokens OpsCrew uses, or keeps a copy of, only for a repository on GitHub. */
const GITHUB_TOKENS: ReadonlySet<string> = new Set(["github", "cloudflare-deploy", "ghcr"]);

/** One rotation, by what `opscrew rotate` makes of its name; `name` is a key's or a token's. */
export interface RotationOf {
  kind: string;
  name?: string;
}

/**
 * Whether OpsCrew rotates `what` for `plan`'s repository. On GitHub, always. On another host (#775):
 * services, the app's secrets and a device's login at a service on servers, where the app's hold
 * keeps the deploys away, as it does for the token of the tunnel's login and the edge's; the deploy
 * key, the registry login and a storage server's keys where a deploy followed there proves them; the
 * preview key where the host's pipeline runs previews, whose server proves it (`requireKey` refuses
 * an environment without); the token of ntfy where the Cloudflare uptime Worker holds it; and everything that needs nothing of the
 * Git host. The rest exists only for a repository on GitHub (`requireRotationOnGitHub`).
 */
export function rotatesAtHost(
  plan: Pick<DeployPlan, "cicd" | "target" | "observability">,
  { kind, name = "" }: RotationOf,
): boolean {
  if (onGitHub(plan.cicd)) return true;
  if (kind === "services" || kind === "grant") return onOneServer(plan.target.provider);
  if (kind === "key") {
    if (name === "preview-key") return PIPELINES[plan.cicd.provider].previewJobs !== undefined;
    return name === "deploy-key" && rotatesOnPlatform(plan);
  }
  if (kind === "token") {
    if (name === "ntfy") return usesUptimeWorker(plan);
    return name === "registry-token"
      ? registryLoginOf(plan) !== undefined
      : !GITHUB_TOKENS.has(name);
  }
  if (PROVEN.has(kind)) return rotatesOnPlatform(plan);
  return HELD.has(kind) || WITHOUT_HOST.has(kind);
}
