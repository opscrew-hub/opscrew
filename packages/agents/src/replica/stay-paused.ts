/**
 * When the deploys a database's promotion paused may resume (057 plan 19., feature 100): a deploy
 * from the branch must not start any database's old primary again. So each service its plan lists
 * is where this computer's has it (a deploy starts none it doesn't list), and no standby this
 * computer's plan records takes writes, as one does that another computer promoted. The
 * promotion's own end (`left-over.ts`) and `opscrew provision` ask the same.
 */
import { listText } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import type { MoveShell } from "../move/shells";
import type { GitHubSetup } from "../provision/credentials";
import { planFile } from "../runners/words";
import { serverWords } from "../shared/server-address";
import { primaryServer, readStandby, replicatedServices } from "./bootstrap";

/** What of the branch's plan is compared: where each service runs. */
const BranchPlanSchema = z.looseObject({
  services: z.array(z.looseObject({ name: z.string(), server: z.string().optional() })),
});

/** The text of the environment's plan on the deploys' branch; `undefined` when GitHub has none. */
export async function branchPlanText(
  github: Pick<GitHubSetup, "api" | "owner" | "repo">,
  plan: DeployPlan,
): Promise<string | undefined> {
  return github.api.fileText?.(github.owner, github.repo, planFile(plan), plan.cicd.branch);
}

/** Each service the branch's plan (`text`) lists, with its server; `undefined` when unreadable. */
function branchServers(text: string | undefined): Map<string, string> | undefined {
  if (text === undefined) return undefined;
  try {
    const { data } = BranchPlanSchema.safeParse(parseYaml(text));
    return data && new Map(data.services.map((each) => [each.name, primaryServer(each)]));
  } catch {
    return undefined;
  }
}

/**
 * Why the deploys must stay paused, in words that follow "stay paused:"; `undefined` when they may
 * resume. `text` is the branch's plan ({@link branchPlanText}), `plan` this computer's. `except`
 * names a database whose servers the caller has just read.
 */
export async function whyStayPaused(
  plan: DeployPlan,
  text: string | undefined,
  o: { shell: (server: string) => Promise<MoveShell>; except?: string },
): Promise<string | undefined> {
  const { branch } = plan.cicd;
  const file = planFile(plan);
  const there = branchServers(text);
  if (there === undefined) return `OpsCrew could not read ${file} on ${branch}`;
  const elsewhere = plan.services
    .filter(
      (service) =>
        service.enabled &&
        there.has(service.name) &&
        there.get(service.name) !== primaryServer(service),
    )
    .map((service) => service.name);
  if (elsewhere.length > 0) {
    return `${branch} doesn't have ${listText(elsewhere)} on the same server as this computer's ${file}`;
  }
  for (const { name, replica } of replicatedServices(plan)) {
    const record = plan.deployment.replicas?.[name];
    if (name === o.except || record === undefined || record.fencedAt !== undefined) continue;
    const where = serverWords(replica.server);
    try {
      const { inRecovery } = await readStandby(await o.shell(replica.server), {
        app: plan.app.name,
        db: name,
      });
      if (inRecovery) continue;
    } catch {
      return `OpsCrew could not read the standby of ${name} on ${where}, so it can't tell whether another computer promoted it`;
    }
    return `${name} on ${where} takes writes, though this computer's ${file} has it as a standby: another computer may have promoted it`;
  }
  return undefined;
}
