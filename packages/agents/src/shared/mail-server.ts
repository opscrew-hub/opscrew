import { OpsCrewError } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import { servedDomain } from "../dnssrv/edge";

/** Stops a restore drill of a mail server: `command`, by hand or on a schedule. */
export function refuseMailDrill(
  plan: Pick<DeployPlan, "app" | "mailServer">,
  command: string,
  flags: string,
): void {
  refuseMailServer(
    plan,
    command,
    "OpsCrew can't run a second mailcow to try a snapshot in, because mailcow's containers and ports have fixed names",
    `\`opscrew restore <id>${flags}\` checks that every copy of the snapshot is whole before it changes anything.`,
  );
}

/**
 * Stops `command` for a mail server (feature 103), whose containers mailcow's own files define:
 * the commands that build, release or move an app of the repository have nothing to work on there.
 * @throws OpsCrewError `PHASE_PRECONDITION` with `instead` as what to do.
 */
export function refuseMailServer(
  plan: Pick<DeployPlan, "app" | "mailServer">,
  command: string,
  why: string,
  instead: string,
): void {
  if (plan.mailServer === undefined) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${plan.app.name} is a mail server, and \`${command}\` does not work with one: ${why}. Nothing was changed.`,
    { hint: instead },
  );
}

/**
 * Stops `command` when the plan names another mail server than the deployed one (#607), which only
 * an edit by hand can do: design refuses it. The infrastructure would take the server's address
 * record to the new name first, and the mail domain's records, which mail may still use, would be
 * looked for at a domain they aren't in.
 * @throws OpsCrewError `PHASE_PRECONDITION`.
 */
export function requireDeployedMailName(
  plan: Pick<DeployPlan, "mailServer" | "deployment">,
  command: string,
): void {
  const { mailServer: mail, deployment } = plan;
  if (mail === undefined || deployment.lastApplyAt === undefined) return;
  if (deployment.destroyedAt !== undefined) return;
  const deployed = servedDomain(plan);
  if (deployed === undefined || deployed === mail.hostname) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `The mail server is deployed as ${deployed}, and the plan names ${mail.hostname} for ${mail.domain}. OpsCrew can't rename it yet, and its DNS records stay as they are, because mail may still use them. Nothing was changed.`,
    {
      hint: `Set mailServer.hostname back to ${deployed} and mailServer.domain back to its mail domain in opscrew/declared.yaml and opscrew/plan.yaml. In plan.yaml also set dns.domain back to ${deployed} and dns.zone back to the zone it is in. Then run \`${command}\` again. Add further mail domains on mailcow's own web page.`,
    },
  );
}
