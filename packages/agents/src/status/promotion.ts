/**
 * `status`'s lines on a canary that keeps restarting (#611) or a promotion that never finished (#605): `opscrew canary promote`
 * stopped before every server was done, or before its deploy finished. Read-only, and read only when
 * the plan has canaries.
 */
import { type CanaryStatus, readCanaryStatus } from "@opscrew/connector-ssh-host";
import { canaryEnabled, type DeployPlan, webServers } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import type { ProvisionServices } from "../provision/types";
import {
  type CanaryState,
  canaryStateLines,
  canaryStates,
  type UnfinishedPromotion,
  unfinishedPromotion,
  unfinishedPromotionLines,
} from "../scaling/canary";
import { reasonOf } from "../shared/errors";
import { serverShell } from "./servers";

/**
 * Reads every web server of the app. Without all of them nothing is said of a promotion but that it
 * couldn't be read: a copy server alone can't tell.
 */
export async function promotionStatusReport(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: Pick<ProvisionServices, "remote"> = {},
): Promise<{
  lines: string[];
  unfinishedPromotion?: UnfinishedPromotion;
  canary?: CanaryState[];
}> {
  if (!canaryEnabled(plan)) return { lines: [] };
  const flag = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
  const statuses = new Map<string, CanaryStatus>();
  const report = (more: string[]) => {
    const canary = canaryStates(statuses);
    return {
      lines: [...canaryStateLines(canary, flag), ...more].map((line) => deps.redactor.redact(line)),
      ...(canary.length === 0 ? {} : { canary }),
    };
  };
  for (const server of webServers(plan)) {
    try {
      const { remote, login } = await serverShell(deps, plan, server, services);
      const status = await readCanaryStatus(remote, plan.app.name, {
        server,
        ...(login.own ? {} : { runAs: "login" as const }),
      });
      statuses.set(server, status);
    } catch (error) {
      const note = `OpsCrew could not read the canary on server ${server}, so it can't say whether a promotion is unfinished (${reasonOf(error)}). \`opscrew canary status${flag}\` reads it again.`;
      return report([note]);
    }
  }
  const unfinished = unfinishedPromotion(statuses, flag);
  if (unfinished === undefined) return report([]);
  return { ...report(unfinishedPromotionLines(unfinished)), unfinishedPromotion: unfinished };
}
