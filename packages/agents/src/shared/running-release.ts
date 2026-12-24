/**
 * Which release an environment's server runs. The deploy workflow labels the image it deployed
 * `opscrew-<env>` in GitHub Container Registry; the server's crash-loop rollback (ADR 0042) goes
 * back to the release before without touching that label. So where the controller may have done
 * that, only the server says what runs (#557).
 */
import type { RemoteExec } from "@opscrew/contracts";
import { replaceNames } from "@opscrew/core";
import { APP_SERVER, type DeployPlan, onOneServer } from "@opscrew/plan-schema";
import { formatUtc } from "@opscrew/secops";
import type { PhaseDeps } from "../context";
import type { ProvisionServices } from "../provision/types";
import {
  CONTROLLERS_MARK,
  type ControllerStateSummary,
  controllersCommand,
  parseControllersOutput,
} from "../status/controllers";
import { asAdmin, sections } from "../status/resources";
import { reasonOf } from "./errors";
import { loginShell } from "./servers";

/** What the app's server says of its release: the image `.env` names and the controller's record. */
export interface ServerRelease {
  /** `ghcr.io/…@sha256:…`, as the last deploy or rollback there wrote it. */
  image?: string;
  /** Absent when the server has no crash-loop controller. */
  crashLoop?: ControllerStateSummary;
}

/**
 * Reads {@link ServerRelease} with one fixed read-only command; `undefined` when it fails there.
 * `wrap` changes the command for the login that runs it.
 */
export async function readServerRelease(
  plan: DeployPlan,
  remote: RemoteExec,
  wrap: (command: string) => string = (command) => command,
): Promise<ServerRelease | undefined> {
  const image = `echo '${CONTROLLERS_MARK}image'; sed -n 's/^APP_IMAGE=//p' .env 2>/dev/null | head -n 1`;
  const { exitCode, stdout } = await remote.run(wrap(`${controllersCommand(plan)}; ${image}`), {
    timeoutMs: 15_000,
  });
  if (exitCode !== 0) return undefined;
  const { controllers } = parseControllersOutput(stdout, { nowMs: 0 });
  const crashLoop = controllers.find((item) => item.controller === "crash-loop");
  const named = sections(stdout, CONTROLLERS_MARK).get("image")?.[0];
  return {
    ...(named !== undefined ? { image: named } : {}),
    ...(crashLoop !== undefined ? { crashLoop } : {}),
  };
}

/** What an environment runs, compared with the digest its `opscrew-<env>` label names. */
export type RunningRelease =
  /** The labelled image: the server says so, or it has no controller that could change it. */
  | { state: "labelled" }
  /** The server runs `digest`, another image; `wentBack` when its controller took the label's back. */
  | { state: "other"; digest: string; wentBack?: { at?: string; why?: string } }
  /** The controller's rollback from the labelled image failed or never finished. */
  | { state: "unsettled"; failed: boolean }
  /** The server couldn't be asked. */
  | { state: "unread"; why: string };

/** The digest in an image reference. */
function digestIn(ref: string | undefined): string | undefined {
  return /sha256:[0-9a-f]{64}$/.exec(ref ?? "")?.[0];
}

/** True when `plan`'s server may run another release than its label names, by its controller. */
export function mayGoBack(plan: DeployPlan): boolean {
  return onOneServer(plan.target.provider) && plan.scaling?.crashLoopRollback !== undefined;
}

/**
 * What `plan`'s environment (`deps`'s) runs, where `label` is the digest `opscrew-<env>` names and
 * `repository` the app's image without a digest. Asks the server only when {@link mayGoBack};
 * read-only and audited without the address. A server that can't be read is `unread`, not an error.
 */
export async function runningRelease(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: Pick<ProvisionServices, "remote">,
  image: { label: string | undefined; repository: string },
): Promise<RunningRelease> {
  if (!mayGoBack(plan)) return { state: "labelled" };
  const { environment } = deps.paths;
  const { label, repository } = image;
  deps.reporter.step(`Asking ${environment}'s server which release it runs (read-only)`);
  let host: string | undefined;
  let read: ServerRelease | undefined;
  try {
    const { remote, login } = await loginShell(deps, plan, APP_SERVER, services);
    host = remote.host;
    read = await readServerRelease(plan, remote, login.own ? asAdmin : undefined);
  } catch (error) {
    const why = replaceNames(reasonOf(error), host === undefined ? [] : [host], "the server");
    return { state: "unread", why: deps.redactor.redact(why) };
  }
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: "read the release that runs (read-only)",
    target: plan.target.provider === "own" ? "own server" : "server",
    decision: "allow",
  });
  if (read === undefined) {
    return { state: "unread", why: "it doesn't answer over SSH, or the app's folder isn't there" };
  }
  const digest = digestIn(read.image);
  if (
    digest === undefined ||
    read.image?.toLowerCase() !== `${repository}@${digest}`.toLowerCase()
  ) {
    return { state: "unread", why: "its .env names no image of this app by digest" };
  }
  const { crashLoop } = read;
  const takenBack =
    label !== undefined &&
    [crashLoop?.pause?.fromDigest, ...(crashLoop?.rolledBackReleases ?? [])].some(
      (ref) => digestIn(ref) === label,
    );
  if (crashLoop !== undefined && takenBack) {
    const { pause, paused, armed } = crashLoop;
    const failed =
      pause?.reason === "crash-loop-rollback-failed" && digestIn(pause.fromDigest) === label;
    // It disarms itself before it switches and pauses the deploys after.
    if (failed || (!armed && !paused)) return { state: "unsettled", failed };
  }
  if (digest === label) return { state: "labelled" };
  if (!takenBack) return { state: "other", digest };
  const action = crashLoop?.recentActions.find(
    (entry) => entry.action === "rollback-once" && digestIn(entry.from) === label,
  );
  const at = action?.time ?? crashLoop?.pause?.pausedAt;
  const why = action === undefined ? undefined : deps.redactor.redact(reasonOf(action.reason));
  return {
    state: "other",
    digest,
    wentBack: { ...(at !== undefined ? { at } : {}), ...(why ? { why } : {}) },
  };
}

/** "<whose> crash-loop rollback went back from <label> at <time> (<reason>)", `whose` as "prod's". */
export function wentBackText(
  whose: string,
  label: string,
  wentBack: { at?: string; why?: string },
): string {
  const at = wentBack.at === undefined ? "" : ` at ${formatUtc(wentBack.at)}`;
  const why = wentBack.why === undefined ? "" : ` (${wentBack.why})`;
  return `${whose} crash-loop rollback went back from ${label}${at}${why}`;
}

/**
 * Why the label doesn't say what `environment` runs, as a clause without its full stop; `words`
 * turns a digest into words.
 */
export function releaseText(
  environment: string,
  label: string | undefined,
  release: Exclude<RunningRelease, { state: "labelled" }>,
  words: (digest: string) => string = (digest) => digest,
): string {
  const named = label === undefined ? "the labelled image" : words(label);
  switch (release.state) {
    case "other":
      return release.wentBack !== undefined
        ? `${wentBackText(`${environment}'s`, named, release.wentBack)}, and ${environment}'s server runs ${words(release.digest)} now`
        : `${environment}'s server runs ${words(release.digest)}, and the label opscrew-${environment} names ${label === undefined ? "no image" : named}`;
    case "unsettled":
      return `${environment}'s crash-loop rollback from ${named} ${release.failed ? "failed" : "has not finished"}, so OpsCrew can't tell which release ${environment} runs`;
    case "unread":
      return `OpsCrew couldn't ask ${environment}'s server which release it runs (${release.why})`;
  }
}
