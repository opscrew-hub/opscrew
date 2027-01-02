/**
 * What `status` shows of the deploys of an app its user releases (feature 123, FR-12308): the commit
 * that runs, when and how it was started, the version a rollback starts, and the last release when it
 * didn't succeed. The app's server says all of it; no Git host is asked, and none shows it.
 */
import { errorText, isUserFacingError, OpsCrewError } from "@opscrew/core";
import { localImageBase } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import { formatUtc } from "@opscrew/secops";
import type { PhaseDeps } from "../context";
import type { ProvisionServices } from "../provision/types";
import { versionWords } from "../release/again";
import {
  type LastRun,
  type ReleasedVersion,
  type ReleaseFacts,
  releasedVersions,
  releaseFacts,
} from "../release/server";
import { shortCommit } from "../release/show";
import { previousOf } from "../rollback/released";
import type { VersionView } from "../rollback/types";
import { deployShell } from "./certificates";
import { type SignedState, signedStatus } from "./signed";

/** The last run of a release on the server, as `opscrew_status`'s data has it. */
export type LastRelease = Pick<LastRun, "what" | "state"> & { commit?: string; at?: string };

/** What the server said, as lines under the deploys' heading, and as data. */
export interface ReleasedReport {
  lines: string[];
  running?: VersionView;
  previous?: VersionView;
  lastRelease?: LastRelease;
  /** The releases that the server picks up by itself. */
  signed?: SignedState;
}

const HOW = {
  release: "released",
  rollback: "put back by a rollback",
  again: "started again",
} as const;

const viewOf = (version: ReleasedVersion): VersionView => ({
  digest: version.id,
  ...(version.commit === undefined ? {} : { commit: version.commit }),
  ...(version.subject === undefined ? {} : { message: version.subject }),
  ...(version.builtAt === undefined ? {} : { builtAt: version.builtAt }),
});

/** The last run when it didn't succeed: a later one that did replaces it. */
function lastRunLines(run: LastRun | undefined, flag: string): string[] {
  if (run === undefined || run.state === "done") return [];
  const name =
    run.what === "rollback" ? "rollback" : run.what === "again" ? "new start" : "release";
  const what = `The last ${name}${run.commit === "" ? "" : ` (${shortCommit(run.commit)})`}`;
  const at = run.at === undefined ? "" : ` ${formatUtc(run.at)}`;
  const command = `\`opscrew ${{ release: "release", rollback: "rollback", again: "release --again" }[run.what]}${flag}\``;
  if (run.state === "running") {
    return [`  ${what} runs on the server since${at || " a moment ago"}: ${command} follows it.`];
  }
  return [
    `  ${what} ${run.state === "failed" ? "failed" : "was cut off"}${at}.${run.seen ? "" : ` ${command} shows why.`}`,
  ];
}

function runningLine(plan: DeployPlan, facts: ReleaseFacts, version: ReleasedVersion): string {
  const { started } = facts;
  if (started?.id === version.id) {
    return `  Running: ${versionWords(version)}, ${HOW[started.what]} ${formatUtc(started.at)}`;
  }
  if (started === undefined) {
    return `  Running: ${versionWords(version)}, deployed by its pipeline before your first release`;
  }
  // Back to a pipeline and off it again: the last start noted there is an older one.
  const pipelines = !facts.image.startsWith(localImageBase(plan));
  return `  Running: ${versionWords(version)}${pipelines ? ", deployed by its pipeline" : ""}`;
}

/** Reads it as the deploy user, read-only. A server that can't be read is a line that says why. */
export async function releasedDeploys(
  deps: PhaseDeps,
  plan: DeployPlan,
  flag: string,
  services: Pick<ProvisionServices, "remote"> = {},
): Promise<ReleasedReport> {
  const signs = plan.environment?.signedReleases !== undefined;
  const deploys = `  Deploys: yours, with \`opscrew release${flag}\`${signs ? `, or signed with \`opscrew release --sign${flag}\`` : ""}`;
  try {
    const shell = await deployShell(deps, plan, services);
    if (shell === undefined) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        "This computer has no address of the server, or no deploy key for it.",
      );
    }
    deps.reporter.step("Reading the releases on the server (read-only)");
    const facts = await releaseFacts({ shell }, plan);
    const list = await releasedVersions({ shell }, plan);
    const { lines: signedLines, signed } = await signedStatus(shell, plan, flag);
    await deps.audit.append({
      kind: "remote-exec",
      actor: "opscrew",
      action: "read the releases (read-only)",
      target: "server",
      decision: "allow",
    });
    const last = lastRunLines(facts.run, flag);
    const { run } = facts;
    const lastRelease: LastRelease | undefined =
      run === undefined
        ? undefined
        : {
            what: run.what,
            state: run.state,
            ...(run.commit === "" ? {} : { commit: run.commit }),
            ...(run.at === undefined ? {} : { at: run.at }),
          };
    const data = {
      ...(lastRelease === undefined ? {} : { lastRelease }),
      ...(signed === undefined ? {} : { signed }),
    };
    if (facts.image === "") {
      return {
        lines: ["  Running: nothing was released yet.", ...last, ...signedLines, deploys],
        ...data,
      };
    }
    const id = list.running ?? "";
    const running: ReleasedVersion = list.versions.find((version) => version.id === id) ?? {
      id,
      ...(facts.running === "" ? {} : { commit: facts.running }),
      startedAt: "",
      before: false,
    };
    const previous = previousOf(list);
    return {
      lines: [
        runningLine(plan, facts, running),
        previous === undefined
          ? "  Before it: none kept"
          : `  Before it: ${versionWords(previous)}${previous.builtAt === undefined ? ", whose image is gone, so a rollback can't start it" : ""}`,
        ...last,
        ...signedLines,
        deploys,
      ],
      running: viewOf(running),
      ...(previous === undefined ? {} : { previous: viewOf(previous) }),
      ...data,
    };
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    return { lines: [`  OpsCrew could not read the versions. ${errorText(error)}`, deploys] };
  }
}
