/** What core's `describeHold` needs to know of the app's plan and of this computer's rotation. */
import { type AppHold, describeHold } from "@opscrew/core";
import { linuxGsmService } from "@opscrew/iac-templates";
import { type DeployPlan, linuxGsmOf } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { readPendingRotation, rotateCommand } from "../rotate/values-pending";

/** The systemd unit of `plan`'s native game; empty for any other app (feature 093). */
export function holdUnit(plan: DeployPlan): { unit?: string } {
  return linuxGsmOf(plan) === undefined ? {} : { unit: linuxGsmService(plan) };
}

/**
 * `describeHold` of `hold` with the exact command that ends a credential rotation begun on this
 * computer. Its hold names only its plan's hash: for one begun elsewhere the words stay general.
 */
export async function holdWords(
  deps: Pick<PhaseDeps, "paths" | "redactor">,
  hold: AppHold,
  flags: string,
  plan?: DeployPlan,
): Promise<{ who: string; end: string }> {
  const pending =
    hold.by === "rotation" ? await readPendingRotation(deps).catch(() => undefined) : undefined;
  return describeHold(hold, flags, {
    ...(plan === undefined ? {} : holdUnit(plan)),
    ...(pending !== undefined && hold.by === "rotation" && pending.hash === hold.id
      ? { rotation: rotateCommand(pending.names, flags) }
      : {}),
  });
}
