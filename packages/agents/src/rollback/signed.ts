/**
 * `opscrew rollback --sign` (feature 123, FR-12313): the earlier version's commit in a tag that the
 * user's own Git signs, for a server that picks up signed releases by itself. The server starts the image
 * it still has of that commit, or builds it again, and leaves the database as it is.
 */
import { refuseBesideBenchmark } from "../benchmark/refusal";
import { requireReleased } from "../release/environment";
import { namedCommit } from "../release/run";
import { releasedVersions } from "../release/server";
import { type Reached, signRelease } from "../release/signed/release";
import type { RollbackResult } from "./index";
import { choose, stop } from "./released";
import type { RollbackRun } from "./run";

/** @throws OpsCrewError `INVALID_INPUT` for what a signed rollback can't do. */
export function requireSignable(run: RollbackRun, released: boolean): void {
  const { options, command, flags, environment } = run;
  if (!released) {
    throw stop(
      `A pipeline deploys ${environment}, so its server takes no signed release.`,
      `Roll back with \`${command}\`.`,
      "PHASE_PRECONDITION",
    );
  }
  if (options.list === true || options.resume === true) {
    throw stop(
      `--${options.list === true ? "list" : "resume"} signs nothing, so --sign doesn't go with it.`,
      `Run \`${command} --${options.list === true ? "list" : "resume"}\`.`,
      "INVALID_INPUT",
    );
  }
  if ((options.database ?? "keep") !== "keep" || options.keepQueues === true) {
    throw stop(
      "A signed rollback leaves the database as it is: the tag says only which version runs.",
      `Leave ${options.keepQueues === true ? "--keep-queues" : "--database"} out. Or roll back over SSH, which can restore a snapshot: \`opscrew rollback${flags}\`.`,
      "INVALID_INPUT",
    );
  }
}

/** The commit to go back to, as the server knows its versions. */
async function chosenThere(run: RollbackRun, reached: Reached): Promise<string> {
  const { run: release, facts } = reached;
  const { to, planOnly } = run.options;
  const last = facts.run;
  // One that nobody saw the end of is followed or reported first.
  if (planOnly !== true && last?.what === "rollback" && !last.seen && last.commit !== "") {
    if (to === undefined || last.commit.startsWith(to.trim().toLowerCase())) return last.commit;
  }
  await refuseBesideBenchmark(run.deps, run.plan, "roll back", { services: run.services });
  const list = await releasedVersions(release.server, release.plan);
  requireReleased(release, list, "roll back");
  const { commit } = choose(run, list, { anyImage: true });
  if (commit !== undefined) return commit;
  throw stop(
    "That version doesn't say its commit, and a tag can only name a commit.",
    `\`opscrew rollback${run.flags}\` without --sign goes back to it over SSH.`,
    "PHASE_PRECONDITION",
  );
}

/**
 * Signs the rollback, pushes its tag and follows it where this computer reaches the server.
 * @throws OpsCrewError before any change, or when the server refused it or it failed.
 */
export async function rollbackSigned(run: RollbackRun): Promise<RollbackResult> {
  const { deps, options, flags, environment } = run;
  const { to, approveHash } = options;
  const signed = await signRelease(
    deps,
    {
      action: "rollback",
      commit: async (commits, reached) => {
        if (reached !== undefined) {
          return namedCommit(commits, await chosenThere(run, reached));
        }
        if (to !== undefined && !to.trim().startsWith("sha256:")) return namedCommit(commits, to);
        throw stop(
          `This computer doesn't reach ${environment}'s server, so it can't see which versions there are.`,
          `Name the commit to go back to: \`opscrew rollback${flags} --sign --to <commit>\`. \`git log\` lists them.`,
          "PHASE_PRECONDITION",
        );
      },
      command: (commit) => `opscrew rollback${flags} --sign --to ${commit.slice(0, 12)}`,
    },
    {
      ...(options.planOnly === true ? { planOnly: true } : {}),
      ...(options.withoutHistory === true ? { withoutHistory: true } : {}),
      ...(approveHash === undefined ? {} : { approved: [approveHash] }),
      ...(run.services.sleep === undefined ? {} : { sleep: run.services.sleep }),
    },
  );
  return {
    kind: "rolled-back",
    status: signed.waiting ? "waiting" : "deployed",
    target: { commit: signed.commit },
    paused: false,
    how: "image",
    ...(signed.number === undefined ? {} : { signedRelease: signed.number }),
  };
}
