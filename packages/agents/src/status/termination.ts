import type { ServerSnapshotApi } from "@opscrew/contracts";
import { errorText, isUserFacingError } from "@opscrew/core";
import { type CloudProvider, type DeployPlan, isCloudProvider } from "@opscrew/plan-schema";
import { cloudProvider } from "@opscrew/providers";
import type { PhaseDeps } from "../context";
import { vpsConnector } from "../providers";

/** Status reported by a `confirm-by-email` connector when termination awaits email confirmation. */
export const AWAITING_EMAIL_CONFIRMATION_STATUS = "awaiting-email-confirmation";

/** One server awaiting email confirmation of its termination. */
export interface PendingEmailTermination {
  id: string;
  name: string;
  provider: CloudProvider;
}

/** Result of {@link emailTerminationStatusReport}. */
export interface EmailTerminationStatus {
  lines: string[];
  awaiting: PendingEmailTermination[];
}

/**
 * The cloud provider of `plan`'s server when that provider's removal is `confirm-by-email`
 * (OVHcloud VPS); `undefined` for every other plan.
 */
function emailConfirmProvider(plan: Pick<DeployPlan, "target">): CloudProvider | undefined {
  const id = plan.target.provider === "own" ? plan.target.created?.provider : plan.target.provider;
  if (id === undefined || !isCloudProvider(id)) return undefined;
  return cloudProvider(id).offering.removal.kind === "confirm-by-email" ? id : undefined;
}

/**
 * Checks whether a server at a `confirm-by-email` provider (OVHcloud VPS) is still present after
 * `opscrew destroy` recorded `plan.deployment.destroyedAt` (meaning destroy stopped after
 * requesting termination and the VPS is awaiting the email's confirmation), read-only. Returns no
 * lines for any other provider, before destroy, when credentials are not set, or once the server
 * is gone. Never guesses from provider status substrings (such as `pendingDebt` or `expired`).
 */
export async function emailTerminationStatusReport(
  deps: Pick<PhaseDeps, "env" | "fetch" | "redactor" | "version" | "audit">,
  plan: DeployPlan,
  serversOverride?: Pick<ServerSnapshotApi, "findAppServers">,
): Promise<EmailTerminationStatus> {
  const providerId = emailConfirmProvider(plan);
  if (providerId === undefined) return { lines: [], awaiting: [] };
  if (plan.deployment.destroyedAt === undefined) return { lines: [], awaiting: [] };
  const servers = serversOverride ?? vpsConnector(providerId, deps).servers;
  if (servers === undefined) return { lines: [], awaiting: [] };
  const definition = cloudProvider(providerId);
  try {
    const found = await servers.findAppServers(plan.app.name, [plan.app.name]);
    await deps.audit.append({
      kind: "provider-call",
      actor: "opscrew",
      action: "check server termination status (read-only)",
      target: providerId,
      decision: "allow",
    });
    const awaiting = found.map((server) => ({
      id: server.id,
      name: server.name,
      provider: providerId,
    }));
    if (awaiting.length === 0) return { lines: [], awaiting: [] };
    const lines = awaiting.map((server) =>
      deps.redactor.redact(
        `${definition.displayName} ${definition.serverNoun} ${server.id}: termination awaiting the email confirmation. Confirm the email sent to your account's admin contact (${definition.texts.destroy.console}); billing stops only once confirmed.`,
      ),
    );
    return { lines, awaiting };
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    return {
      lines: [
        deps.redactor.redact(
          `OpsCrew could not check whether the ${definition.displayName} ${definition.serverNoun} is still awaiting termination confirmation. ${errorText(error)}`,
        ),
      ],
      awaiting: [],
    };
  }
}
