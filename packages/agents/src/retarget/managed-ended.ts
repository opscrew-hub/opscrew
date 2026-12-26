/**
 * The last steps of a move's `--finish` or `--abort`, once `opscrew/plan.yaml` no longer names the
 * move (feature 104): the scheduled check watches the app again and the files are published. What is
 * left of them is noted before that plan is written, so that the same command goes on after a cut.
 */
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { writeFileAtomic } from "@opscrew/core";
import { type DeployPlan, readArtifact } from "@opscrew/plan-schema";
import { z } from "zod";
import { resumeCheck } from "../check/provision";
import type { PhaseDeps } from "../context";
import { setupGitHub } from "../provision/credentials";
import { readValidJson } from "../shared/files";
import { requireGitRepo } from "../shared/github";
import { runPhase } from "../shared/phase-status";
import { publishFiles } from "./managed-end";
import { forgetMovingFiles, movingDeps } from "./managed-side";
import { auditStep, githubApiOf, type MoveSession } from "./session";
import type { RetargetResult, RetargetServices } from "./types";

const EndedSchema = z.strictObject({
  step: z.enum(["finished", "aborted"]),
  /** What the phase and the audit log say of it. */
  phase: z.string(),
  detail: z.string(),
  /** Folders in the repository that go. */
  dirs: z.array(z.string()),
  /** What the pull request publishes. */
  paths: z.array(z.string()),
  /** Said after the pull request, and at the end. */
  after: z.string().optional(),
  /** The last snapshot of a server that was deleted. */
  snapshotId: z.string().optional(),
  next: z.array(z.string()),
});

/** What is left to do of a move that ended. */
export type EndedMove = z.infer<typeof EndedSchema>;

const endedFile = (deps: PhaseDeps) => join(movingDeps(deps).paths.stateDir, "ended.json");

/** Notes what is left, right before `opscrew/plan.yaml` is written without the move. */
export const noteEnded = (deps: PhaseDeps, ended: EndedMove): Promise<void> =>
  writeFileAtomic(endedFile(deps), `${JSON.stringify(ended)}\n`);

/** Does what is left. Each step of it can be repeated; the note goes last. */
export async function completeEnd(
  session: Pick<MoveSession, "deps" | "git" | "github">,
  plan: DeployPlan,
  ended: EndedMove,
): Promise<RetargetResult> {
  const { deps, github } = session;
  const { after, detail, dirs, next, paths, phase, snapshotId, step } = ended;
  for (const dir of dirs) await rm(join(deps.paths.root, dir), { recursive: true, force: true });
  await deps.state.markPhase("retarget", step === "finished" ? "ok" : "skipped", phase);
  await auditStep({ deps, plan }, step, detail);
  await resumeCheck(deps, github, plan, { command: "opscrew provision", phase: "retarget" });
  const said =
    paths.length === 0
      ? []
      : [
          [
            await publishFiles(session as MoveSession, plan, paths, `The move is ${step}`),
            ...(after === undefined ? [] : [after]),
          ].join(" "),
        ];
  await forgetMovingFiles(deps);
  return {
    step,
    done: true,
    ...(snapshotId === undefined ? {} : { snapshotId }),
    next: [...said, ...next],
  };
}

/** Goes on where the same command was cut after the move had ended; `undefined` when none was. */
export async function resumeEnd(
  deps: PhaseDeps,
  step: EndedMove["step"],
  services: RetargetServices = {},
): Promise<RetargetResult | undefined> {
  const ended = await readValidJson(endedFile(deps), EndedSchema);
  if (ended?.step !== step) return undefined;
  return runPhase(deps, "retarget", async () => {
    deps.reporter.info(`The move is ${step}; an earlier run stopped before its last steps.`);
    const git = await requireGitRepo(deps);
    const api = await githubApiOf(deps, services);
    const github = await setupGitHub(deps, git, { github: api });
    const plan = await readArtifact("plan", deps.paths.files.plan);
    return completeEnd({ deps, git, github }, plan, ended);
  });
}
