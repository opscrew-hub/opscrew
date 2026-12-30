/** What `opscrew_status` says of a database nobody reads yet (#736). */
import { listText } from "@opscrew/core";
import { serviceSpec } from "@opscrew/iac-templates";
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
 * How a device gets a read-only login to the app's databases and caches, while none has one: a
 * device already on the network only needs the grant. Nothing for a target without servers, a
 * Docker Swarm, a mail server or services no device reaches; what only the command itself finds
 * out (previews or another app on the server) it says when it refuses. `flag` is the command's
 * ` --app <key> --env <name>`.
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
  const services = plan.services
    .filter((s) => s.enabled && GRANTABLE.has(s.kind))
    .filter((s) => hasPublicAddress(plan, serverOfService(plan, s.name)));
  const [first] = services;
  if (first === undefined) return undefined;
  const devices = (plan.network?.devices ?? []).map((d) => d.name);
  const grant = `\`npx opscrew vpn grant ${devices[0] ?? "laptop"} ${first.name}${flag} --login-file\``;
  const how =
    devices.length === 0
      ? `give this computer a read-only one with \`npx opscrew vpn add laptop --this-computer${flag}\`, then ${grant}`
      : `give a device on the private network (${listText(devices)}) a read-only one with ${grant}, naming the one that is this computer`;
  return `Reading the data in ${listText(services.map((s) => `${s.name} (${serviceSpec(s.kind).title})`))}: no device has a login yet. In their terminal the user can ${how}. Guide: https://docs.opscrew.dev/database-access/`;
}
