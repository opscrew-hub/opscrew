/**
 * `opscrew release --sign` and `opscrew rollback --sign` (feature 123, FR-12312, D9): the same list and
 * approval as `opscrew release`, then a tag that the user's own Git signs and pushes. The app's server
 * finds it there within a minute, checks it and releases the commit by itself, so this computer needs no
 * way to the server. When it has one, it follows the release to its end, by its number and its commit: the
 * tag's own id says nothing, since text after the signature changes it.
 */
import { keyFingerprint } from "@opscrew/connector-ssh-host";
import { listText, OpsCrewError } from "@opscrew/core";
import {
  BUILD_MEMORY_MB,
  BUILD_RESERVE_MB,
  isBuildValue,
  releaseTagName,
  signedReleaseState,
  signedReleaseUnit,
  signedRunPath,
} from "@opscrew/iac-templates";
import { type DeployPlan, signingKeyBody } from "@opscrew/plan-schema";
import { formatUtc } from "@opscrew/secops";
import { hashListed } from "../../app-control/plan";
import type { PhaseDeps } from "../../context";
import { NOTHING_CHANGED } from "../../promote/shared";
import { type ReleaseFactsShown, type Running, releaseHash, releaseRequest } from "../approval";
import type { BuildPlace } from "../build/place";
import { type BuildInputs, buildInputs } from "../build/values";
import { requireApproval } from "../change";
import { type Commits, withCommits } from "../commit";
import { type ReleasedEnvironment, releasedEnvironment } from "../environment";
import {
  auditOf,
  doneText,
  follow,
  LAST_LINES,
  noteSeen,
  type Run,
  type RunPlace,
  refuse,
  requireStarted,
  settleLastRun,
  stillRuns,
} from "../follow";
import { checkRenderedFiles } from "../rendered";
import {
  committedPlan,
  comparedWith,
  namedCommit,
  type ReleaseResult,
  requireCommitted,
  runningNow,
  warningsOf,
} from "../run";
import { type ReleaseFacts, releaseFacts, releaseServer, requireReleaseServer } from "../server";
import { shortCommit } from "../show";
import { lastTried, readSignedRecord, type SignedRecord, type SignedTry } from "./record";
import { requireSshSigning } from "./signing-key";
import {
  nextNumber,
  pushesElsewhere,
  pushTag,
  readSignedTag,
  releaseTags,
  requireNumber,
  type SignedTag,
  signTag,
  type Tags,
  VALID_HOURS,
} from "./tag";
import { keepBuildValues } from "./values";

/** The server as it is before the release. */
export interface Reached {
  run: Run;
  facts: ReleaseFacts;
  record: SignedRecord;
}

/** What `opscrew release --sign` and `opscrew rollback --sign` do differently. */
export interface SignedWanted {
  action: "deploy" | "rollback";
  /** The commit, from this computer's repository. `reached` is absent without a way to the server. */
  commit(commits: Commits, reached: Reached | undefined): Promise<string>;
  /** The command to run again; `flags` are the environment's. */
  command(commit: string, flags: string): string;
}

export interface SignedReleaseOptions {
  /** Release although the running commit isn't known or isn't on this computer. */
  withoutHistory?: boolean;
  /** `--plan-only`: show the plan, and neither follow nor note another run. */
  planOnly?: boolean;
  /** `--approve <hash>` of a script. */
  approved?: readonly string[];
  /** Between two looks at the server (tests). */
  sleep?: (ms: number) => Promise<void>;
}

export interface SignedReleaseResult extends ReleaseResult {
  /** The release's number; absent when the run found on the server had released the commit. */
  number?: number;
  /** The tag is pushed, and how the release went isn't known here. */
  waiting: boolean;
}

/** How far the clocks of this computer and the server may be apart: the server allows five minutes. */
const MOST_CLOCK_SECONDS = 120;

/** A tag that is pushed this close to its end may come too late. */
const LEAST_VALID_MS = 10 * 60_000;

/** The newest tags on this computer that are looked at: each is checked with Git. */
const TAGS_LOOKED_AT = 20;

// ---- The server -----------------------------------------------------------------------------------

/**
 * Connects when this computer can, and looks at what runs there; the reason when it can't.
 * @throws OpsCrewError for a server that isn't set up for this, or whose clock is wrong.
 */
async function reach({
  envSet,
  ...place
}: ReleasedEnvironment): Promise<{ reached: Reached } | { why: string }> {
  const { deps, plan, flags } = place;
  let reached: { run: Run; facts: ReleaseFacts; record: SignedRecord | undefined };
  try {
    const run: Run = { ...place, server: await releaseServer(deps, plan) };
    const facts = await releaseFacts(run.server, plan);
    reached = { run, facts, record: await readSignedRecord(run.server.shell, plan) };
  } catch (error) {
    // No way to the server from here is what signed releases are for.
    if (!(error instanceof OpsCrewError)) throw error;
    return { why: deps.redactor.redact(error.message) };
  }
  const { run, facts, record } = reached;
  requireReleaseServer(facts, plan, flags, envSet);
  if (record === undefined) throw notSetUp(flags);
  const apart = (Date.parse(record.now) - deps.clock.now().getTime()) / 1000;
  if (Math.abs(apart) > MOST_CLOCK_SECONDS) {
    throw refuse(
      `The server's clock says ${formatUtc(record.now)}, which is ${Math.round(Math.abs(apart) / 60)} minutes ${apart > 0 ? "ahead of" : "behind"} this computer's. The server tells by the clocks whether a signed release is new.`,
      "Set the wrong one right, then run the command again. On the server, `sudo timedatectl set-ntp true` sets its clock from the internet.",
    );
  }
  return { reached: { run, facts, record } };
}

const notSetUp = (flags: string) =>
  refuse(
    "The app's server doesn't release what you sign yet.",
    `Run \`opscrew release keys${flags} --add <name>\` with the key you sign with, then \`opscrew provision${flags}\`: it sets the server up. Until then, \`opscrew release${flags}\` releases over SSH.`,
  );

// ---- The tags there are ---------------------------------------------------------------------------

/** The newest signed releases on this computer that the server would take as such, newest first. */
async function signedHere(deps: PhaseDeps, plan: DeployPlan, here: Tags): Promise<SignedTag[]> {
  const numbers = [...here.keys()].sort((a, b) => b - a).slice(0, TAGS_LOOKED_AT);
  const found: SignedTag[] = [];
  for (const number of numbers) {
    const tag = await readSignedTag(deps, plan, number);
    if (tag !== undefined) found.push(tag);
  }
  return found;
}

/**
 * The release of `commit` that is signed already and that the server hasn't tried to its end: one whose
 * push didn't go through, or that somebody else signed. It needs no second signature.
 */
function waitingTag(
  signed: readonly SignedTag[],
  wanted: { commit: string; action: SignedTag["action"]; now: Date },
  there: Tags,
  reached: Reached | undefined,
): SignedTag | undefined {
  const { commit, action, now } = wanted;
  const tried = reached === undefined ? 0 : lastTried(reached.record);
  return signed.find((tag) => {
    const { id, number, made, expires } = tag;
    if (tag.commit !== commit || tag.action !== action) return false;
    const atHost = there.get(number);
    if (atHost !== undefined && atHost !== id) return false;
    if (reached === undefined) {
      // One that is at the Git host may have been released long ago.
      return atHost === undefined && expires.getTime() - now.getTime() > LEAST_VALID_MS;
    }
    const { record, facts } = reached;
    const last = tryOf(record, number);
    if (number === tried) return last?.outcome === "started" && last.commit === commit;
    if (number < tried || expires.getTime() - now.getTime() <= LEAST_VALID_MS) return false;
    if (
      record.refusals.some((one) => one.number === number && Date.parse(one.at) >= made.getTime())
    )
      return false;
    return facts.started === undefined || Date.parse(facts.started.at) <= made.getTime();
  });
}

/** What became of release `number` last. */
const tryOf = ({ tries }: SignedRecord, number: number): SignedTry | undefined =>
  tries.filter((one) => one.number === number).at(-1);

// ---- What the user approves -----------------------------------------------------------------------

/** What runs now and what changes, from the server or from the last signed release on this computer. */
async function runningFor(
  commits: Commits,
  commit: string,
  signed: readonly SignedTag[],
  reached: Reached | undefined,
  withoutHistory: boolean,
  flags: string,
): Promise<Running> {
  if (reached !== undefined) return runningNow(reached.facts, commits, commit, withoutHistory);
  const [last] = signed;
  if (last !== undefined) {
    return {
      kind: "known",
      assumed: last.number,
      ...(await comparedWith(commits, last.commit, commit)),
    };
  }
  if (withoutHistory) return { kind: "unread" };
  throw refuse(
    "This computer doesn't reach the server and has no signed release of this environment, so OpsCrew can't show what the release would change.",
    `Get the tags with \`git fetch --tags\`, or run this where \`opscrew status${flags}\` reaches the server. \`--without-history\` signs without that list.`,
  );
}

function buildOf(
  plan: DeployPlan,
  action: SignedTag["action"],
  facts: ReleaseFacts | undefined,
): { build: BuildPlace; warnings: string[] } {
  const memoryMb = plan.environment?.signedReleases?.buildMemoryMb ?? BUILD_MEMORY_MB;
  const need = memoryMb + BUILD_RESERVE_MB;
  const short = facts !== undefined && facts.memory < need;
  return {
    build: {
      place: "server",
      memoryMb,
      why:
        action === "rollback"
          ? "only when it no longer has the image of this commit"
          : "the server builds by itself what you sign",
    },
    warnings: short
      ? [
          `The server has ${facts.memory} MB of memory free, and the build may take ${memoryMb} MB beside the app. Free some first, or give it less: \`environment.signedReleases.buildMemoryMb\` in opscrew/plan.yaml, then \`opscrew provision\`.`,
        ]
      : [],
  };
}

/** The keys that the server takes a release from, as the plan names them. */
const keyNames = (plan: DeployPlan): string[] =>
  (plan.environment?.signedReleases?.keys ?? []).map(
    ({ name, publicKey }) => `${name} (${keyFingerprint(signingKeyBody(publicKey))})`,
  );

// ---- Following it ---------------------------------------------------------------------------------

const LOOK_EVERY_MS = 5_000;
/** The timer looks each minute, and the look itself may take a while. */
const LOOKS_TO_START = (5 * 60_000) / LOOK_EVERY_MS;
/** The build's hour, an hour for the release, and the commit's own way to the server. */
const LOOKS_TO_END = (3.5 * 3_600_000) / LOOK_EVERY_MS;
/** So long may the server not answer. */
const MOST_UNREAD = 12;

/** How to see on the server what became of release `number`. */
const howToLook = (plan: DeployPlan, flags: string) =>
  `\`opscrew status${flags}\` shows it where a computer reaches the server. On the server itself, ${signedReleaseState(plan.app.name)}/looked has its last look at the Git host, and the files releases and refusals beside it have how each release went.`;

const ended = (message: string, hint: string) =>
  new OpsCrewError("COMMAND_FAILED", message, { hint });

/**
 * Follows `tag` from its push to its end, by its number and its commit.
 * @returns the server's facts once it released it, or `undefined` while the server hasn't taken it.
 * @throws OpsCrewError when the server refused it, or its release failed.
 */
async function followTag(
  reached: Reached,
  tag: SignedTag,
  words: { command: string; before: SignedRecord; sleep: (ms: number) => Promise<void> },
): Promise<ReleaseFacts | undefined> {
  const { run } = reached;
  const { deps, plan, flags, server } = run;
  const { number, commit } = tag;
  const { command, before } = words;
  const again = `Fix that, then sign it again with \`${command}\`: it takes the next number.`;
  const audit = auditOf(run, commit);
  const earlier = tryOf(before, number) === undefined ? reached.facts.run?.id : undefined;
  let said: string | undefined;
  let lines: string[] | undefined;
  let unread = 0;
  deps.reporter.step(
    `Waiting for the server to take release ${number}: it looks at the Git host each minute`,
  );
  for (let looks = 1; ; looks++) {
    let record: SignedRecord | undefined;
    let facts: ReleaseFacts;
    try {
      record = await readSignedRecord(server.shell, plan);
      facts = await releaseFacts(server, plan);
      unread = 0;
    } catch (error) {
      unread++;
      if (!(error instanceof OpsCrewError) || unread > MOST_UNREAD) throw error;
      await words.sleep(LOOK_EVERY_MS);
      continue;
    }
    if (record === undefined) throw notSetUp(flags);
    const { looked } = record;
    if (looked !== undefined && looked.at >= before.now && looked.text !== said) {
      said = looked.text;
      if (!said.startsWith("Nothing new")) deps.reporter.info(`The server: ${said}`);
    }

    const tried = tryOf(record, number);
    if (tried?.commit !== undefined && tried.commit !== commit) {
      await audit("signed release replaced", "deny", `release ${number}`);
      throw ended(
        `The server took another release ${number} than yours: one of ${shortCommit(tried.commit)}, signed with ${tried.key ?? "a key of the plan"}. Yours can't be released any more.`,
        `If nobody you know signed it, take that key out: \`opscrew release keys${flags} --remove <name>\`. Then run \`${command}\` again.`,
      );
    }
    if (tried === undefined) {
      const refused = record.refusals.find((one) => one.number === number && one.at >= before.now);
      if (refused !== undefined) {
        await audit("signed release refused", "deny", `release ${number}; ${refused.reason}`);
        const ours = refused.key === tag.key || /^It could not be read alone/.test(refused.reason);
        throw ended(
          `The server refused release ${number}. ${refused.reason}${ours ? "" : ` That isn't the tag you signed: the Git host shows the server another one of the same name.`}`,
          ours
            ? again
            : `See who can push tags at the Git host, and whether the tag ${tag.name} there is yours. Then run \`${command}\` again: it takes the next number.`,
        );
      }
      if (lastTried(record) > number) {
        await audit("signed release passed over", "deny", `release ${number}`);
        throw ended(
          `The server took release ${lastTried(record)} first, so it takes release ${number} no more.`,
          `See what runs with \`opscrew status${flags}\`, then sign yours again with \`${command}\` if it should still run.`,
        );
      }
      if (looks >= LOOKS_TO_START) return undefined;
    } else if (lines === undefined || tried.outcome !== "started") {
      const ours = facts.run?.commit === commit && facts.run.id !== earlier ? facts.run : undefined;
      if (ours !== undefined && lines === undefined) {
        lines = await follow(run, ours, true);
        // Its end is in the record a moment later.
        if (tried.outcome === "started") {
          await words.sleep(LOOK_EVERY_MS / 5);
          continue;
        }
      }
      if (tried.outcome !== "started") {
        if (ours !== undefined) await noteSeen(run, ours);
        await audit(`signed release ${tried.outcome}`, "approved", `release ${number}`);
        if (tried.outcome === "released") return facts;
        const last =
          lines === undefined || lines.length === 0
            ? ""
            : `\nIts last lines:\n${lines.slice(-LAST_LINES).join("\n")}`;
        throw ended(
          `Release ${number} ${tried.outcome === "failed" ? "failed" : "was interrupted"}. ${tried.text ?? ""} ${stillRuns(facts)}${last}`.replace(
            / {2,}/g,
            " ",
          ),
          again,
        );
      }
    }
    if (looks >= LOOKS_TO_END) {
      throw ended(
        `Release ${number} goes on for longer than a release may.`,
        howToLook(plan, flags),
      );
    }
    await words.sleep(LOOK_EVERY_MS);
  }
}

// ---- The command ----------------------------------------------------------------------------------

const sleepFor = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

/** Pushes `tag` and follows it as far as this computer can. */
async function pushAndFollow(
  place: RunPlace,
  tag: SignedTag,
  reached: Reached | undefined,
  { command, sleep = sleepFor }: { command: string; sleep?: SignedReleaseOptions["sleep"] },
): Promise<SignedReleaseResult> {
  const { deps, plan, flags, environment } = place;
  const { commit, number } = tag;
  deps.reporter.step(`Pushing release ${number} to the Git host`);
  await pushTag(deps, tag, command);
  deps.reporter.success(`Release ${number} of ${shortCommit(commit)} is signed and pushed.`);
  const done = (released: boolean, summary: string): SignedReleaseResult => ({
    changed: true,
    commit,
    number,
    waiting: !released,
    summary,
  });
  const until = formatUtc(tag.expires.toISOString());
  if (reached === undefined) {
    const summary = `Release ${number} of ${shortCommit(commit)} waits at the Git host for ${environment}'s server, which takes it within a minute or two, and until ${until} at the latest.`;
    deps.reporter.warn(
      `${summary} This computer doesn't reach the server, so it can't say how it goes. ${howToLook(plan, flags)}`,
    );
    return done(false, summary);
  }
  const facts = await followTag(reached, tag, { command, before: reached.record, sleep });
  if (facts === undefined) {
    const summary = `The server hasn't taken release ${number} of ${shortCommit(commit)} yet. It still can until ${until}.`;
    deps.reporter.warn(
      `${summary} ${howToLook(plan, flags)} Whether it looks at all: \`systemctl status ${signedReleaseUnit(plan.app.name, "timer")}\` there.`,
    );
    return done(false, summary);
  }
  requireStarted(reached.run, facts, { commit });
  const what = tag.action === "rollback" ? "rollback" : "release";
  const summary = `${doneText(place, { what, commit }).replace(/\.$/, "")}, from your signed release ${number}.`;
  deps.reporter.success(summary);
  return done(true, summary);
}

/** Signs and pushes what `wanted` says, after an approval, and follows it where this computer can. */
export async function signRelease(
  deps: PhaseDeps,
  wanted: SignedWanted,
  options: SignedReleaseOptions = {},
): Promise<SignedReleaseResult> {
  const { action } = wanted;
  const what = action === "rollback" ? "rollback" : "release";
  const environment = await releasedEnvironment(deps, what === "release" ? "release" : "roll back");
  const { envSet: _, ...place } = environment;
  const { plan, flags } = place;
  const record = plan.deployment.signedReleases;
  if (plan.environment?.signedReleases === undefined || record === undefined) throw notSetUp(flags);
  await requireSshSigning(deps);

  return withCommits(deps, async (commits) => {
    deps.reporter.step("Looking at what the app's server runs");
    const found = await reach(environment);
    let reached = "reached" in found ? found.reached : undefined;
    const warnings =
      "why" in found
        ? [
            `This computer doesn't reach the server (${found.why.replace(/\.$/, "")}). The server takes the signed release all the same, and nobody here sees how it goes.`,
          ]
        : [];
    const commit = await wanted.commit(commits, reached);
    const command = wanted.command(commit, flags);
    if (reached !== undefined && options.planOnly !== true) {
      const settled = await settleLastRun(
        reached.run,
        reached.facts,
        (last) => last.what === what && last.commit === commit,
      );
      if (settled !== undefined) {
        return {
          changed: settled.changed,
          commit,
          waiting: false,
          summary: doneText(place, settled.last),
        };
      }
      reached = await again(reached);
    }

    const { here, there } = await releaseTags(deps, plan, flags);
    const signed = await signedHere(deps, plan, here);
    if (options.planOnly !== true) {
      const waiting = waitingTag(signed, { commit, action, now: deps.clock.now() }, there, reached);
      if (waiting !== undefined) {
        deps.reporter.info(
          `Release ${waiting.number} of ${shortCommit(commit)} is signed already, with the key ${waiting.key}, so nothing new is signed.`,
        );
        await auditOf(place, commit)(
          "push signed release",
          "approved",
          `tag ${waiting.name}; id ${waiting.id}; signed earlier`,
        );
        return pushAndFollow(place, waiting, reached, { command, ...sleepOf(options) });
      }
    }

    const committed = await committedPlan(place, commits, commit);
    if (committed.environment?.signedReleases === undefined) {
      throw refuse(
        `${shortCommit(commit)} is from before the signed releases: it has no ${signedRunPath(plan)}, which the server runs.`,
        action === "rollback"
          ? `\`opscrew rollback${flags}\` without --sign goes back to it over SSH.`
          : `Commit the deployment files \`opscrew provision${flags}\` wrote, then release that commit.`,
      );
    }
    if (commit === (await commits.resolve("HEAD"))) await requireCommitted(place, commits, commit);
    const running = await runningFor(
      commits,
      commit,
      signed,
      reached,
      options.withoutHistory === true,
      flags,
    );
    const rendered = await checkRenderedFiles(deps, committed, commits, commit, flags, true);
    const inputs: BuildInputs =
      reached === undefined
        ? { public: {}, secret: {} }
        : await buildInputs(deps, committed, "server");
    const publicValues = committed.app.env.filter((value) => isBuildValue(value) && !value.secret);
    if (reached === undefined && publicValues.length > 0) {
      warnings.push(
        `The build gets ${listText(publicValues.map(({ name }) => name))} as the server had ${publicValues.length === 1 ? "it" : "them"} last: this computer can't send a changed value there.`,
      );
    }
    const elsewhere = await pushesElsewhere(deps, plan);
    if (elsewhere !== undefined) {
      warnings.push(
        `Git pushes to ${elsewhere} here, and the server reads ${record.repository}. If those aren't the same repository, the server never sees this release.`,
      );
    }
    const pushed = signed.find(
      (tag) => there.has(tag.number) && tag.commit === commit && tag.expires > deps.clock.now(),
    );
    if (reached === undefined && pushed !== undefined) {
      warnings.push(
        `Release ${pushed.number} of this commit is at the Git host already, and the server may have taken it. This one would start it once more.`,
      );
    }
    const built = buildOf(plan, action, reached?.facts);
    const tried = Math.max(
      reached === undefined ? 0 : lastTried(reached.record),
      signed[0]?.number ?? 0,
    );
    const number = requireNumber(nextNumber(tried, [...here.keys(), ...there.keys()]), flags);
    const shown: ReleaseFactsShown = {
      plan: committed,
      environment: place.environment,
      line: await commits.line(commit),
      running,
      ...(reached?.facts.run === undefined ? {} : { lastRun: reached.facts.run.id }),
      build: built.build,
      values: inputs.public,
      hostKeys: reached?.run.server.hostKeys ?? [],
      rendered,
      warnings: [
        ...warnings,
        ...built.warnings,
        ...(await warningsOf(place, committed, commits, commit)),
      ],
      signed: {
        number,
        tag: releaseTagName(plan, number),
        action,
        deployment: record.id,
        hours: VALID_HOURS,
        keys: keyNames(plan),
        repository: record.repository,
      },
    };
    const planHash = releaseHash(shown);
    const approved = options.approved ?? [];
    if (approved.length > 0 && !hashListed(approved, planHash)) {
      throw new OpsCrewError(
        "PLAN_HASH_MISMATCH",
        `What this release would do changed since that plan was made: the commit, the running version, the release's number, the deployment files, its public build values or the server's host key. ${NOTHING_CHANGED}`,
        { hint: `Run \`${command} --plan-only\` to make a new plan.` },
      );
    }

    const audit = auditOf(place, commit);
    const bound = `release ${number}; script ${rendered.scriptSha256}; plan ${planHash}`;
    await audit(`plan signed ${what}`, "ask", bound);
    await requireApproval(
      deps,
      { ...releaseRequest(shown, planHash), planHash },
      { plan: `signed ${what} of ${shortCommit(commit)}`, unchanged: NOTHING_CHANGED, command },
    ).catch(async (error: unknown) => {
      await audit(`signed ${what} refused`, "deny", bound);
      throw error;
    });

    if (reached !== undefined) {
      const now = await again(reached);
      const { facts, record: before } = reached;
      if (
        now.facts.image !== facts.image ||
        now.facts.running !== facts.running ||
        lastTried(now.record) !== lastTried(before)
      ) {
        throw refuse(
          "The server runs another version than when you approved this release, or took another signed one.",
          `Run \`${command}\` again to see what changes now.`,
        );
      }
      reached = now;
      await keepBuildValues(reached.run, plan, inputs);
    }
    const tag = await signTag(deps, plan, { number, action, commit }, flags);
    await audit(
      `sign ${what}`,
      "approved",
      `tag ${tag.name}; id ${tag.id}; key ${tag.key}; expires ${tag.expires.toISOString()}; ${bound}`,
    );
    return pushAndFollow(place, tag, reached, { command, ...sleepOf(options) });
  });
}

const sleepOf = ({ sleep }: SignedReleaseOptions) => (sleep === undefined ? {} : { sleep });

/** The server as it is now, over the same connection. */
async function again({ run, record }: Reached): Promise<Reached> {
  const facts = await releaseFacts(run.server, run.plan);
  return { run, facts, record: (await readSignedRecord(run.server.shell, run.plan)) ?? record };
}

/** `opscrew release --sign`: signs a release of `commit`, or of the one checked out. */
export function releaseSigned(
  deps: PhaseDeps,
  options: SignedReleaseOptions & { commit?: string } = {},
): Promise<SignedReleaseResult> {
  const { commit: named, ...rest } = options;
  return signRelease(
    deps,
    {
      action: "deploy",
      commit: (commits) => namedCommit(commits, named),
      command: (commit, flags) =>
        `opscrew release${named === undefined ? "" : ` ${shortCommit(commit)}`}${flags} --sign`,
    },
    rest,
  );
}
