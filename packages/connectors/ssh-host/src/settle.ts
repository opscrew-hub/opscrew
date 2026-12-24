import type { RemoteExec } from "@opscrew/contracts";
import { callOptions, probePrivilege, rootCall } from "./privilege";
import { asDeployUser, asLogin } from "./shell";
import { runAsOf, stepScripts } from "./steps";
import type { HostPlan, HostStep } from "./types";

/** How long one step's check may take, as `applyHostPlan` allows it. */
const CHECK_TIMEOUT_MS = 120_000;

/**
 * `plan` with each step that is in place on the server already marked so. A planner that has no
 * facts of its step (`planDataCrypt`, `planCopyControl`, `planDnssrvAcmeTls`, the `unlock-key`
 * add-on) plans it as a change every time, although `applyHostPlan` then skips it: settled first,
 * nobody is asked to approve again what changes nothing. Read-only: it runs only each step's own
 * `check` script, without its secrets. A step whose check fails or can't run stays a change.
 * `rootImage` is the `docker` privilege's image, as `applyHostPlan` takes it.
 */
export async function settleHostPlan(
  remote: RemoteExec,
  plan: HostPlan,
  options: { rootImage?: string } = {},
): Promise<HostPlan> {
  const changes = plan.steps.filter((step) => step.state === "change");
  if (plan.findings.length > 0 || changes.length === 0) return plan;
  const inPlace = new Set<HostStep>();
  try {
    const probed = changes.some((step) => runAsOf(step) === "root")
      ? await probePrivilege(remote)
      : "none";
    const privilege = probed === "none" || probed === "sudo-password" ? undefined : probed;
    for (const step of changes) {
      const { check, asDeploy } = stepScripts(plan, step);
      const login = runAsOf(step) === "login";
      if (!login && privilege === undefined) continue;
      const call =
        login || privilege === undefined
          ? { command: asLogin(check) }
          : rootCall(
              privilege,
              asDeploy === true ? asDeployUser(check) : check,
              undefined,
              options.rootImage,
            );
      const result = await remote.run(call.command, callOptions(call, CHECK_TIMEOUT_MS));
      if (result.exitCode === 0 && /^state=in-place$/m.test(result.stdout)) inPlace.add(step);
    }
  } catch {
    // The apply connects and checks again, and says plainly what is wrong.
  }
  if (inPlace.size === 0) return plan;
  return {
    ...plan,
    steps: plan.steps.map((step) =>
      inPlace.has(step) ? { ...step, state: "in-place" as const } : step,
    ),
  };
}
