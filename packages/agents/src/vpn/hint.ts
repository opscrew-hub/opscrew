/** What `opscrew_status` says of a database nobody reads yet (#736). */
import { listText } from "@opscrew/core";
import {
  type DeployPlan,
  GRANTABLE_KINDS,
  onOneServer,
  serverOfService,
} from "@opscrew/plan-schema";
import { hasPublicAddress } from "../network";
import { isOwnSwarmPlan } from "../own/swarm";
import { hasDeployment } from "../shared";

const GRANTABLE: ReadonlySet<string> = new Set(GRANTABLE_KINDS);

/**
 * How a device gets a read-only login to the app's databases and caches, while none has one;
 * nothing for an app `opscrew vpn` refuses. `flag` is the command's ` --app <key> --env <name>`.
 */
export function databaseAccessHint(plan: DeployPlan, flag: string): string | undefined {
  if (
    plan.mailServer !== undefined ||
    isOwnSwarmPlan(plan) ||
    !onOneServer(plan.target.provider) ||
    !hasDeployment(plan) ||
    plan.network?.grants.some((grant) => grant.access !== "admin") === true
  ) {
    return undefined;
  }
  const names = plan.services
    .filter((s) => s.enabled && GRANTABLE.has(s.kind))
    .map((s) => s.name)
    .filter((name) => hasPublicAddress(plan, serverOfService(plan, name)));
  const [first] = names;
  if (first === undefined) return undefined;
  const add = `\`npx opscrew vpn add laptop --this-computer${flag}\``;
  const grant = `\`npx opscrew vpn grant laptop ${first}${flag} --login-file\``;
  return `Reading the data in ${listText(names)}: no device has a login yet. In their terminal the user can give this computer a read-only one with ${add}, then ${grant}. Guide: https://docs.opscrew.dev/database-access/`;
}
