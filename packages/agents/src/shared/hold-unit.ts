/** What core's `describeHold` needs to know of a native LinuxGSM game's plan (feature 093). */
import { linuxGsmService } from "@opscrew/iac-templates";
import { type DeployPlan, linuxGsmOf } from "@opscrew/plan-schema";

/** The systemd unit of `plan`'s native game; empty for any other app. */
export function holdUnit(plan: DeployPlan): { unit?: string } {
  return linuxGsmOf(plan) === undefined ? {} : { unit: linuxGsmService(plan) };
}
