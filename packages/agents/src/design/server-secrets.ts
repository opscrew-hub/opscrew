/**
 * Design summary lines for an environment whose deploy secrets stay on the app's own server
 * (`environment.secrets: server`, feature 122).
 */
import { type DeployPlan, secretsOnServer } from "@opscrew/plan-schema";
import { serverSecretsLimits } from "../provision/server-secrets";

/** What the setting does and doesn't protect from; none for any other plan. */
export function serverSecretsSummary(plan: Pick<DeployPlan, "environment">): string[] {
  if (!secretsOnServer(plan)) return [];
  return [
    "Deploy secrets: on the app's own server only. The Git host gets just what the build reads: client-side values, which everyone who opens the app sees.",
    ...serverSecretsLimits(plan),
  ];
}
