import { checkKeyLine, type HostFacts, planAddon } from "@opscrew/connector-ssh-host";
import type { PhaseName, RemoteExec } from "@opscrew/contracts";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { replicatedServices } from "../replica/bootstrap";
import {
  approveAndApplyHostPlan,
  type HostAdapterApi,
  type HostPlanOutcome,
} from "../shared/host-plan";
import type { CheckKey } from "./key";

/**
 * What else the check key's command reads for `plan`, in words: the state of its PostgreSQL standby
 * (057) and when its scaling controllers last ran (feature 100). Empty for any other plan, whose key
 * keeps the command it had.
 */
function alsoRead(plan: CheckedPlan): string[] {
  const { crashLoopRollback, autoscale, workerAutoscale } = plan.scaling ?? {};
  return [
    ...(replicatedServices(plan).length > 0 ? ["the state of the PostgreSQL standby"] : []),
    ...((crashLoopRollback ?? autoscale ?? workerAutoscale)
      ? ["when each scaling controller last ran"]
      : []),
  ];
}

type CheckedPlan = Pick<DeployPlan, "services" | "scaling">;

/**
 * True when the check key on `plan`'s servers needs the longer command, which reads both a
 * PostgreSQL standby and the controllers' runs (`checkKeyLine`'s `standby`).
 */
export function keyReadsMore(plan: CheckedPlan): boolean {
  return alsoRead(plan).length > 0;
}

/**
 * True when `deployUser`'s keys on a server the user owns, as inspection lists them, hold the
 * check key of `repository` with the command `plan` needs ({@link keyReadsMore}).
 */
export function listsCheckKey(
  deployUser: HostFacts["deployUser"],
  repository: string,
  plan: CheckedPlan,
): boolean {
  const known = keyReadsMore(plan) ? deployUser?.standbyCheckKeys : deployUser?.checkKeys;
  return (known ?? []).some((name) => name.toLowerCase() === repository.toLowerCase());
}

/**
 * True when the deploy user's authorized_keys on a server OpsCrew created already holds `key` as
 * the check key of `repository` (`owner/repo`), in exactly `checkKeyLine`'s line: an older
 * OpsCrew's line, with another command, is planned again, and so is one that doesn't read all
 * `plan` needs ({@link keyReadsMore}); one that reads more serves too. Read over `remote` as
 * deploy (read-only, audited without the address).
 */
export async function hasCheckKey(
  deps: Pick<PhaseDeps, "audit">,
  remote: RemoteExec,
  key: CheckKey,
  repository: string,
  plan: CheckedPlan,
): Promise<boolean> {
  const result = await remote.run("cat ~/.ssh/authorized_keys", { timeoutMs: 30_000 });
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: "read the deploy user's authorized keys (read-only)",
    target: "server",
    decision: "allow",
  });
  if (result.exitCode !== 0) return false;
  const lines = [
    checkKeyLine(key.publicKeyOpenSsh, repository, undefined, true),
    ...(keyReadsMore(plan) ? [] : [checkKeyLine(key.publicKeyOpenSsh, repository)]),
  ];
  return result.stdout.split(/\r?\n/).some((each) => lines.includes(each.trim()));
}

/**
 * The `check-key` host step (`planAddon`): the scheduled check's public key of `repository` in
 * the deploy user's authorized_keys, where it can run only OpsCrew's fixed read-only command.
 * Shown, approved by its hash (`host-apply`) and applied over `remote`: as deploy (`login`) on a
 * server OpsCrew created, as root on the user's own.
 */
export async function addCheckKey(
  deps: Pick<PhaseDeps, "paths" | "reporter" | "approvals" | "audit" | "version" | "clock">,
  input: {
    plan: DeployPlan;
    key: CheckKey;
    repository: string;
    remote: RemoteExec;
    runAs: "login" | "root";
    apply: HostAdapterApi["apply"];
    command: string;
    phase: PhaseName;
    /** Show and save the plan only. */
    planOnly?: boolean;
  },
): Promise<HostPlanOutcome> {
  const { runAs, repository } = input;
  const plan = planAddon("check-key", {
    app: input.plan.app.name,
    runAs,
    repository,
    enable: {
      publicKey: input.key.publicKeyOpenSsh,
      ...(keyReadsMore(input.plan) ? { standby: true as const } : {}),
    },
  });
  const server = runAs === "root" ? "your server" : "the server";
  const more = alsoRead(input.plan)
    .map((what) => `, ${what}`)
    .join("");
  return approveAndApplyHostPlan(deps, {
    plan,
    remote: input.remote,
    apply: input.apply,
    // The step changes no SSH or firewall setting.
    verifyLogin: async () => true,
    title: `Let the scheduled check of ${repository} read the disk${more} and every app's scheduled snapshot results on ${server} with its own key`,
    server,
    planOf: server,
    upToDate: `The scheduled check's key is on ${server}; nothing on it changes.`,
    command: input.command,
    phase: input.phase,
    secrets: async () => ({}),
    applying: `Adding the scheduled check's key to ${server}`,
    ...(input.planOnly === true ? { planOnly: true } : {}),
  });
}
