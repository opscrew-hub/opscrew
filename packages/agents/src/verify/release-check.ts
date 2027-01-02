/**
 * `opscrew verify` where the user releases the app (feature 123): the last release on the app's
 * server succeeded. The server says it; no Git host is asked.
 */
import type { CheckResult, RemoteExec } from "@opscrew/contracts";
import { errorText } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import { releaseFacts } from "../release/server";
import { shortCommit } from "../release/show";
import { checkResult } from "../shared/check-results";

/** How the last release ended, as the deploy user's shell `shell` reads it. */
export async function checkLastRelease(
  shell: () => Promise<RemoteExec | undefined>,
  plan: DeployPlan,
  flag: string,
): Promise<CheckResult> {
  const check = (status: CheckResult["status"], message: string, remediation?: string) =>
    checkResult(
      "deploy-run",
      "The last release on the server succeeded",
      "high",
      status,
      message,
      remediation === undefined ? {} : { remediation },
    );
  const release = `\`opscrew release${flag}\``;
  let facts: Awaited<ReturnType<typeof releaseFacts>>;
  try {
    const remote = await shell();
    if (remote === undefined) throw new Error("OpsCrew does not know the server's address here");
    facts = await releaseFacts({ shell: remote }, plan);
  } catch (error) {
    return check(
      "warn",
      `Could not read the last release on the server: ${errorText(error).replace(/\.$/, "")}.`,
      "Check that the server answers over SSH (`opscrew status`).",
    );
  }
  const { run } = facts;
  if (run === undefined) {
    return facts.image === ""
      ? check("fail", "Nothing was released to this environment yet.", `Run ${release}.`)
      : check(
          "pass",
          "The app runs what its pipeline last deployed: nothing was released from your computer yet.",
        );
  }
  const what = `The last ${run.what === "rollback" ? "rollback" : "release"}${run.commit === "" ? "" : ` (${shortCommit(run.commit)})`}`;
  switch (run.state) {
    case "done":
      return check("pass", `${what} succeeded.`);
    case "running":
      return check("warn", `${what} still runs on the server.`, "Check again once it has ended.");
    case "failed":
      return check("fail", `${what} failed.`, `Run ${release} to see why, then release a fix.`);
    case "cut":
      return check("fail", `${what} was cut off.`, `Run ${release} to release again.`);
  }
}
