/**
 * The ntfy token of an environment the Cloudflare uptime Worker checks (#775): the Worker keeps it
 * in the environment's own secret, beside the webhook's address and the servers' report key.
 * Cloudflare never gives a secret back, so a new token writes the whole secret again, by the uptime
 * plan provision uses, and the address is needed with it.
 */
import { OpsCrewError } from "@opscrew/core";
import { CHECK_SECRETS } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import { requireUptimeSettings } from "../check/settings";
import { planProvisionUptime, provisionUptime } from "../check/uptime";
import type { PhaseDeps } from "../context";
import type { ProvisionServices } from "../provision/types";
import { repositoryOf } from "../shared";

/**
 * The Worker's change, planned read-only; its `apply` is approved by its own hash.
 * @throws OpsCrewError `CREDENTIALS_MISSING` without the webhook's address, before any change.
 */
export async function planUptimeToken(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: ProvisionServices,
  again: string,
): Promise<{ apply(): Promise<void> }> {
  const { webhook } = CHECK_SECRETS;
  await requireUptimeSettings(deps.paths, plan);
  const address =
    deps.env[webhook]?.trim() ||
    (deps.interactive
      ? (
          await services.askCheckWebhook?.({
            kind: "ntfy",
            prompt:
              "Address of the ntfy webhook for the uptime check (Cloudflare keeps it in one secret with the token, and gives neither back)",
          })
        )?.trim()
      : undefined);
  if (!address) {
    throw new OpsCrewError(
      "CREDENTIALS_MISSING",
      `The Cloudflare uptime Worker keeps ntfy's token and the webhook's address in one secret, which Cloudflare never gives back, and ${webhook} is not set. Nothing was changed.`,
      { hint: `Set ${webhook} to the webhook's address too, then run \`${again}\` again.` },
    );
  }
  const withAddress = { ...deps, env: { ...deps.env, [webhook]: address } };
  const step = await planProvisionUptime(withAddress, {
    plan,
    github: () => repositoryOf(deps, plan),
    services,
    command: again,
    ask: false,
  });
  return {
    apply: async () => {
      await provisionUptime(withAddress, step, { command: again, phase: "provision" });
    },
  };
}
