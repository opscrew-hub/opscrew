import { PIPELINES } from "@opscrew/iac-templates";
import { CICD_HOSTS, type DeployPlan, onGitHub, onOneServer } from "@opscrew/plan-schema";

/** Whether a deploy followed on `plan`'s Git host proves a rotated deploy key or registry login. */
export function rotatesOnPlatform(plan: Pick<DeployPlan, "cicd">): boolean {
  return PIPELINES[plan.cicd.provider].provesRotations === true;
}

/** Whether the pipeline has the user's own login of a registry, which {@link rotatesOnPlatform} proves. */
export function storesRegistryLogin(plan: Pick<DeployPlan, "cicd">): boolean {
  return (
    rotatesOnPlatform(plan) &&
    CICD_HOSTS[plan.cicd.provider].registryLogin(plan.cicd.registry) === "user-and-token"
  );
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

/** The user's tokens OpsCrew uses, or keeps a copy of, only for a repository on GitHub. */
const GITHUB_TOKENS: ReadonlySet<string> = new Set(["github", "cloudflare-deploy", "ghcr", "ntfy"]);

/** One rotation, by what `opscrew rotate` makes of its name; `name` is a key's or a token's. */
export interface RotationOf {
  kind: string;
  name?: string;
}

/**
 * Whether OpsCrew rotates `what` for `plan`'s repository. On GitHub, always. On another host (#775):
 * services, the app's secrets and a device's login at a service on servers, where the app's hold
 * keeps the deploys away; the deploy key and the registry login where a deploy followed there proves
 * them; and everything that needs nothing of the Git host.
 */
export function rotatesAtHost(
  plan: Pick<DeployPlan, "cicd" | "target">,
  { kind, name = "" }: RotationOf,
): boolean {
  if (onGitHub(plan.cicd)) return true;
  if (kind === "services" || kind === "grant") return onOneServer(plan.target.provider);
  if (kind === "key") return name === "deploy-key" && rotatesOnPlatform(plan);
  if (kind === "token") {
    return name === "registry-token" ? storesRegistryLogin(plan) : !GITHUB_TOKENS.has(name);
  }
  return WITHOUT_HOST.has(kind);
}
