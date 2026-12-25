/**
 * `status`'s lines on a canary's promotion that never finished (#605): `opscrew canary promote`
 * stopped before every server was done, or before its deploy finished. Read-only, and read only when
 * the plan has canaries.
 */
import { type CanaryStatus, readCanaryStatus } from "@opscrew/connector-ssh-host";
import { canaryEnabled, type DeployPlan, webServers } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import type { ProvisionServices } from "../provision/types";
import {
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
): Promise<{ lines: string[]; unfinishedPromotion?: UnfinishedPromotion }> {
  if (!canaryEnabled(plan)) return { lines: [] };
  const flag = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
  const statuses = new Map<string, CanaryStatus>();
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
      return { lines: [deps.redactor.redact(note)] };
    }
  }
  const unfinished = unfinishedPromotion(statuses, flag);
  if (unfinished === undefined) return { lines: [] };
  return {
    lines: unfinishedPromotionLines(unfinished).map((line) => deps.redactor.redact(line)),
    unfinishedPromotion: unfinished,
  };
}
