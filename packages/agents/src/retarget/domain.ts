import { normalizeHostName, OpsCrewError } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { servedDomain } from "../dnssrv/edge";
import { commandFlags } from "../environments/choice";
import { dnssrvMove } from "./dnssrv";
import { NOTHING } from "./lost-refusals";
import { RUN_COMMAND, rootSwitches } from "./texts";
import type { RetargetOptions } from "./types";

/** A site host's own address, which a site without a domain has. */
const SITE_HOSTS = /\.(workers\.dev|github\.io)$/;

/**
 * Stops before a move that writes DNS records or an edge's origin when `dns.domain` isn't the one
 * the app was last deployed at (#607): only `opscrew provision` takes an app from one domain to
 * another. Goes on without a recorded domain, and where the user has the records.
 */
export async function requireProvisionedDomain(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
  options: Pick<RetargetOptions, "serverLost">,
): Promise<void> {
  const { domain } = plan.dns;
  const served = servedDomain(plan);
  if (domain === undefined || served === undefined || SITE_HOSTS.test(served)) return;
  if (normalizeHostName(domain) === served) return;
  if (!rootSwitches(plan) && !dnssrvMove(plan)) return;
  throw await otherDomain(deps, plan, served, options.serverLost !== undefined);
}

/** The stop of a move of an app that was last deployed at `served`, and not at its plan's domain. */
export async function otherDomain(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
  served: string,
  lost = false,
): Promise<OpsCrewError> {
  const { domain } = plan.dns;
  const { root, environment, app } = deps.paths;
  const flags = await commandFlags(root, environment, app);
  const provision = `\`opscrew provision${flags}\``;
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `${plan.app.name} was last deployed at ${served}, and opscrew/plan.yaml has ${domain ?? "no domain"} now. A move doesn't change the app's domain. ${NOTHING}`,
    {
      hint: lost
        ? `Set dns.domain in opscrew/plan.yaml back to ${served} and run the same command again. Change the domain after the move, with ${provision}.`
        : `Run ${provision} first, which changes the domain and its records, or set dns.domain in opscrew/plan.yaml back to ${served}. Then run \`${RUN_COMMAND}${flags}\` again.`,
    },
  );
}
