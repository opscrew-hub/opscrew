/**
 * Which release an environment's server runs. The deploy workflow labels the image it deployed
 * `opscrew-<env>` in GitHub Container Registry; the server's crash-loop rollback (ADR 0042) goes
 * back to the release before without touching that label. So where the controller may have done
 * that, only the server says what runs (#557).
 */
import type { RemoteExec } from "@opscrew/contracts";
import { type ProjectPaths, replaceNames } from "@opscrew/core";
import { APP_SERVER, type DeployPlan, onOneServer } from "@opscrew/plan-schema";
import { formatUtc } from "@opscrew/secops";
import { z } from "zod";
import type { PhaseDeps } from "../context";
import type { ProvisionServices } from "../provision/types";
import {
  CONTROLLERS_MARK,
  type ControllerActionEntry,
  type ControllerStateSummary,
  controllersCommand,
  parseControllersOutput,
  readApprovedControllerHashes,
} from "../status/controllers";
import { reasonOf } from "./errors";
import { asAdmin, sections } from "./server-output";
import { loginShell } from "./servers";

/**
 * `.release`, which the start script writes once a deploy, a rollback or the controller's own
 * rollback passed its checks on the server (ADR 0042 D7). `.env` alone says less: with the
 * `recreate` strategy it names the new image before any check. A canary changes neither.
 */
const ReleaseRecordSchema = z.object({
  digest: z.string().max(512),
  outcome: z.string().max(64),
  finishedAt: z.string().max(64).optional(),
});

/** What the app's server says of its release: `.env`, `.release` and the controller's record. */
export interface ServerRelease {
  /** `ghcr.io/…@sha256:…`, as the last deploy or rollback there wrote it, maybe unchecked. */
  image?: string;
  /**
   * The release that last passed its checks there. Absent when no deploy wrote the file (an older
   * OpsCrew's didn't); `unreadable` when this login can't read it.
   */
  finished?: { digest?: string; at?: string } | "unreadable";
  /** Absent when the server has no crash-loop controller. */
  crashLoop?: ControllerStateSummary;
  /** The controller's lines in `actions.log`, oldest first. */
  actions: ControllerActionEntry[];
}

/** `.release`'s text; one of another form says that no release finished. */
function finishedRelease(text: string): NonNullable<ServerRelease["finished"]> {
  if (text === "unreadable") return "unreadable";
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return {};
  }
  const { data } = ReleaseRecordSchema.safeParse(value);
  const digest = data?.outcome === "finished" ? digestIn(data.digest) : undefined;
  if (digest === undefined) return {};
  return { digest, ...(data?.finishedAt === undefined ? {} : { at: data.finishedAt }) };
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
  const record = `echo '${CONTROLLERS_MARK}release'; if [ -r .release ]; then head -c 4096 .release; echo; elif [ -e .release ]; then echo unreadable; fi`;
  const { exitCode, stdout } = await remote.run(
    wrap(`${controllersCommand(plan)}; ${image}; ${record}`),
    { timeoutMs: 15_000 },
  );
  if (exitCode !== 0) return undefined;
  const { controllers, entries } = parseControllersOutput(stdout, { nowMs: 0 });
  const crashLoop = controllers.find((item) => item.controller === "crash-loop");
  const parts = sections(stdout, CONTROLLERS_MARK);
  const named = parts.get("image")?.[0];
  const text = (parts.get("release") ?? []).join("\n").trim();
  return {
    ...(named !== undefined ? { image: named } : {}),
    ...(text !== "" ? { finished: finishedRelease(text) } : {}),
    ...(crashLoop !== undefined ? { crashLoop } : {}),
    actions: entries.filter((entry) => entry.controller === "crash-loop"),
  };
}

/** A crash loop the controller recorded of a release, when and why. */
export interface Crash {
  /** It went back from the release; false when it could not, so the release kept restarting. */
  tookBack: boolean;
  at?: string;
  why?: string;
}

/** What an environment runs, compared with the digest its `opscrew-<env>` label names. */
export type RunningRelease = (
  | /**
   * The labelled image: the server says so, or it has no controller that could change it.
   * `crashed` when that release crash-looped there before or since.
   */
  { state: "labelled"; crashed?: Crash }
  /**
   * The server runs `digest`, which its controller went back to from the labelled one; `crashed`
   * when `digest` crash-looped too.
   */
  | { state: "other"; digest: string; wentBack: Crash; crashed?: Crash }
  /** The controller's rollback from the labelled image failed or never finished. */
  | { state: "unsettled"; failed: boolean }
  /**
   * The server was given `digest`, not the labelled image, and nothing says that its deploy
   * succeeded: it runs still, or failed. `checked` when it passed the checks on the server, so
   * only the check from outside or the label is missing. `wentBack` when the controller went back
   * from the labelled image, but to another one than `digest`, and this login can't read
   * whether the deploy of `digest` (maybe the labelled one again) finished.
   */
  | { state: "unfinished"; digest: string; checked: boolean; wentBack?: Crash }
  /**
   * The server names `digest`, not the labelled image, and has no record of any finished deploy,
   * as after an older OpsCrew's deploys; its controller never went back from the labelled one.
   */
  | { state: "unrecorded"; digest: string }
  /** The server couldn't be asked. `names`: its `.env`'s digest, when that isn't the label's. */
  | { state: "unread"; why: string; names?: string }
) & {
  /** Every digest the controller ever went back from, when there is one. */
  tookBack?: readonly string[];
  /**
   * Every digest that kept restarting there without the controller going back from it, when there
   * is one: no deploy of it that finished later is on record.
   */
  keptRestarting?: readonly string[];
};

/** What isn't simply the labelled image: the states {@link releaseText} words. */
export type UncertainRelease = Exclude<RunningRelease, { state: "labelled" }>;

/** The digest in an image reference. */
function digestIn(ref: string | undefined): string | undefined {
  return /sha256:[0-9a-f]{64}$/.exec(ref ?? "")?.[0];
}

/**
 * True when `plan`'s server may run another release than its label names, by its controller: the
 * plan has the crash-loop rollback, or this computer (`paths`, the environment's) still has the
 * recipe it approved for one, which goes when `provision` removes the controller.
 */
export async function mayGoBack(
  paths: Pick<ProjectPaths, "stateDir">,
  plan: DeployPlan,
): Promise<boolean> {
  if (!onOneServer(plan.target.provider)) return false;
  if (plan.scaling?.crashLoopRollback !== undefined) return true;
  return (await readApprovedControllerHashes(paths))["crash-loop"] !== undefined;
}

/** The controller's actions on a release that crash-loops and that it can't go back from. */
const COULD_NOT_GO_BACK: ReadonlySet<string> = new Set([
  "stop-schema-unknown",
  "stop-invalid-target",
  "disarmed",
  "already-rolled-back",
]);

/** The controller's last action on `digest` among `names`. */
function actionOn(read: ServerRelease, digest: string, names: ReadonlySet<string>) {
  return read.actions.findLast(
    (entry) => names.has(entry.action) && digestIn(entry.from) === digest,
  );
}

const WENT_BACK: ReadonlySet<string> = new Set(["rollback-once"]);

/** When and why the controller went back from `digest`, which it did; the reason redacted. */
function wentBackFrom(
  deps: Pick<PhaseDeps, "redactor">,
  read: ServerRelease,
  digest: string,
): Crash {
  const pause = read.crashLoop?.pause;
  const action = actionOn(read, digest, WENT_BACK);
  const at = action?.time ?? (digestIn(pause?.fromDigest) === digest ? pause?.pausedAt : undefined);
  return {
    tookBack: true,
    ...(at === undefined ? {} : { at }),
    ...(action === undefined ? {} : { why: deps.redactor.redact(reasonOf(action.reason)) }),
  };
}

/**
 * The controller's last action on `digest` while that crash-looped and it couldn't go back, unless
 * the last finished deploy is a later one of `digest`: that passed its checks after the crash loop.
 */
function stuckOn(read: ServerRelease, digest: string): ControllerActionEntry | undefined {
  const { finished } = read;
  const since = finished === "unreadable" || finished?.digest !== digest ? undefined : finished.at;
  const stuck = actionOn(read, digest, COULD_NOT_GO_BACK);
  return stuck !== undefined && (since === undefined || since <= stuck.time) ? stuck : undefined;
}

/** The crash loop the controller recorded of `digest`, the one the server names, if any. */
function crashOf(
  deps: Pick<PhaseDeps, "redactor">,
  read: ServerRelease,
  digest: string,
  tookBack: readonly string[],
): Crash | undefined {
  const stuck = stuckOn(read, digest);
  if (stuck !== undefined) {
    return {
      tookBack: false,
      at: stuck.time,
      why: deps.redactor.redact(reasonOf(stuck.reason)),
    };
  }
  return tookBack.includes(digest) ? wentBackFrom(deps, read, digest) : undefined;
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
  if (!(await mayGoBack(deps.paths, plan))) return { state: "labelled" };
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
  const from = [crashLoop?.pause?.fromDigest, ...(crashLoop?.rolledBackReleases ?? [])];
  const digests = (refs: (string | undefined)[]) => [
    ...new Set(refs.map(digestIn).filter((d) => d !== undefined)),
  ];
  const tookBack = digests(from);
  const { actions } = read;
  const keptRestarting = digests(actions.map((entry) => entry.from)).filter(
    (each) => stuckOn(read, each) !== undefined,
  );
  return {
    ...judge(deps, read, { digest, label, tookBack }),
    ...(tookBack.length === 0 ? {} : { tookBack }),
    ...(keptRestarting.length === 0 ? {} : { keptRestarting }),
  };
}

/** {@link runningRelease}'s answer from what the server said, whose `.env` names `digest`. */
function judge(
  deps: Pick<PhaseDeps, "redactor">,
  read: ServerRelease,
  known: { digest: string; label: string | undefined; tookBack: readonly string[] },
): RunningRelease {
  const { digest, label, tookBack } = known;
  const { crashLoop, finished } = read;
  const labelTookBack = label !== undefined && tookBack.includes(label);
  if (crashLoop !== undefined && labelTookBack) {
    const { pause, paused, armed } = crashLoop;
    const failed =
      pause?.reason === "crash-loop-rollback-failed" && digestIn(pause.fromDigest) === label;
    // It disarms itself before it switches and pauses the deploys after.
    if (failed || (!armed && !paused)) return { state: "unsettled", failed };
  }
  const crash = crashOf(deps, read, digest, tookBack);
  const crashed = crash === undefined ? {} : { crashed: crash };
  // The label names it after a healthy deploy, so only a new deploy of one that was taken back
  // needs the server's record.
  if (digest === label && !labelTookBack) return { state: "labelled", ...crashed };
  // Where the controller went from the label's release.
  const to =
    label !== undefined && labelTookBack
      ? digestIn(actionOn(read, label, WENT_BACK)?.to ?? crashLoop?.pause?.toDigest)
      : undefined;
  if (finished === "unreadable") {
    if (label === undefined || !labelTookBack) {
      const why = "this login can't read .release in the app's folder";
      // Without the label's digest there, the label's image isn't the one to name.
      return digest === label
        ? { state: "unread", why }
        : { state: "unread", why: `${why}, whose .env names ${digest}`, names: digest };
    }
    // The controller's own record is enough: its rollback passed its checks before it paused.
    const wentBack = wentBackFrom(deps, read, label);
    return digest !== label && digest === to
      ? { state: "other", digest, wentBack, ...crashed }
      : { state: "unfinished", digest, checked: false, wentBack };
  }
  const checked = finished?.digest === digest;
  if (digest === label) {
    return checked
      ? { state: "labelled", ...crashed }
      : { state: "unfinished", digest, checked: false };
  }
  if (finished === undefined && !labelTookBack) return { state: "unrecorded", digest };
  // Only the controller's own rollback leaves a finished release without its label. Any other is
  // a deploy whose check from outside or label is still to come, or failed.
  if (!labelTookBack || !checked || (to !== undefined && to !== digest)) {
    return { state: "unfinished", digest, checked };
  }
  return { state: "other", digest, wentBack: wentBackFrom(deps, read, label), ...crashed };
}

/**
 * What the controller recorded of `release`, as a clause: "<whose> crash-loop rollback went back
 * from <release> at <time> (<reason>)", or that it kept restarting. `whose` as "prod's".
 */
export function crashText(whose: string, release: string, crash: Crash): string {
  const at = crash.at === undefined ? "" : ` at ${formatUtc(crash.at)}`;
  const why = crash.why === undefined ? "" : ` (${crash.why})`;
  return crash.tookBack
    ? `${whose} crash-loop rollback went back from ${release}${at}${why}`
    : `${release} kept restarting${at === "" ? "" : `, found${at}`}, and ${whose} crash-loop rollback could not go back from it${why}`;
}

/**
 * Why the label doesn't say what `environment` runs, as a clause without its full stop; `words`
 * turns a digest into words.
 */
export function releaseText(
  environment: string,
  label: string | undefined,
  release: UncertainRelease,
  words: (digest: string) => string = (digest) => digest,
): string {
  const named = label === undefined ? "the labelled image" : words(label);
  const names = `the label opscrew-${environment} names ${label === undefined ? "no image" : named}`;
  switch (release.state) {
    case "other":
      return `${crashText(`${environment}'s`, named, release.wentBack)}, and ${environment}'s server runs ${words(release.digest)} now`;
    case "unsettled":
      return `${environment}'s crash-loop rollback from ${named} ${release.failed ? "failed" : "has not finished"}, so OpsCrew can't tell which release ${environment} runs`;
    case "unfinished":
      if (release.wentBack !== undefined) {
        return `${crashText(`${environment}'s`, named, release.wentBack)}, ${environment}'s server names ${words(release.digest)} now, and this login can't read whether that one's deploy finished (.release in the app's folder)`;
      }
      return release.checked
        ? `${environment}'s server runs ${words(release.digest)}, but its deploy has not labelled it: its last steps still run, or one of them failed, and ${names}`
        : `${environment}'s server was given ${words(release.digest)} and has no record that its deploy finished: it still runs, or it failed, and ${names}`;
    case "unrecorded":
      return `${environment}'s server names ${words(release.digest)} and has no record of any finished deploy (an older OpsCrew's deploys left none), while ${names}`;
    case "unread":
      return `OpsCrew couldn't ask ${environment}'s server which release it runs (${release.why})`;
  }
}
