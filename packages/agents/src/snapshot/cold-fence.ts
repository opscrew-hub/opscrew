import { applyHostPlan, postgresColdFencePlan } from "@opscrew/connector-ssh-host";
import { OpsCrewError } from "@opscrew/core";
import { APP_SERVER } from "@opscrew/plan-schema";
import { approveAndApplyHostPlan } from "../shared/host-plan";
import { serverShell } from "../status/servers";
import { type ColdPostgres, coldPostgresPlan } from "./cold-postgres";
import type { ScriptHost } from "./hosts";
import type { SnapshotRun } from "./run";

/** A protected parent may be fenced only by a separate host-plan approval for this actual backup. */
export async function ensureColdFence(
  run: SnapshotRun,
  app: ScriptHost,
  id: string,
  cold: ColdPostgres,
): Promise<ColdPostgres> {
  if (!cold.fence || cold.fence.authority !== "admin" || cold.fence.ready || !cold.archive)
    return cold;
  if (app.local)
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "A private PostgreSQL generation requires its registered server target.",
    );
  const { deps, plan, services } = run;
  const { dataRoot, parent, uid } = cold.fence;
  const scope = {
    app: plan.app.name,
    service: cold.service,
    snapshot: id,
    rehearsal: cold.generation.slice("private-".length),
    machine: cold.machine,
    compose: cold.compose,
    archive: cold.archive,
    dataRoot,
    parent,
    uid,
  };
  const { remote } = await serverShell(deps, plan, APP_SERVER, services);
  await approveAndApplyHostPlan(deps, {
    plan: postgresColdFencePlan(scope),
    remote,
    apply: services.serverHost?.apply ?? applyHostPlan,
    verifyLogin: async () => (await remote.run("true", { timeoutMs: 15000 })).exitCode === 0,
    title: `Prepare the replacement server for restoring ${cold.service}`,
    server: app.name,
    upToDate:
      "The replacement server already has its verified database marker and private directory.",
    command: `opscrew restore ${id} --only ${cold.service}${run.flags}`,
    phase: "provision",
    allowDestroy: true,
    confirmPhrase: plan.app.name,
    secrets: async () => ({}),
    intro: [
      `Replacement machine SHA-256 ${cold.machine}. Compose SHA-256 ${cold.compose}. Backup SHA-256 ${cold.archive}.`,
    ],
  });
  const fresh = await coldPostgresPlan(app, plan, cold.service, id);
  if (
    !fresh?.fence?.ready ||
    fresh.fence.authority !== "admin" ||
    fresh.generation !== cold.generation ||
    fresh.machine !== cold.machine ||
    fresh.compose !== cold.compose ||
    fresh.archive !== cold.archive ||
    fresh.fence.parent !== parent ||
    fresh.fence.dataRoot !== dataRoot ||
    fresh.fence.uid !== uid
  ) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "The replacement server did not confirm the approved backup, parent and database marker. Review the restore again.",
    );
  }
  return fresh;
}
