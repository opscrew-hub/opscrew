/**
 * The deploy pause (features 018, 019): the repository variable `OPSCREW_DEPLOY_PAUSED` holds
 * `{ "<app>/<env>": entry }`, and an environment's deploy workflow skips its deploy job while its
 * key is there. A move's maintenance window pauses the app's deploys (`move`); a credential
 * rotation pauses them until it or its undo is run to its end (`rotation`, feature 025; a whole-server
 * restore's re-rotation too, marked `restore`); a rollback
 * pins the environment to the version it went back to (`rollback`); a database's promotion
 * (feature 057) pauses them until the next `opscrew provision` publishes the rewritten files
 * (`promote`). One entry per environment.
 */
import { posix } from "node:path";
import type { GitHubClient } from "@opscrew/connector-github";
import {
  canonicalJson,
  durationText,
  FINISH_NAMED_ROTATION,
  NAMED_ROTATIONS,
  type NamedRotation,
  OpsCrewError,
  realSleep,
  sha256Hex,
  toPosixRelative,
} from "@opscrew/core";
import {
  checkEnvironmentKey,
  DEPLOY_PAUSED_VARIABLE,
  postgresPauseVariable,
} from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import { z } from "zod";
import type { PhaseDeps } from "../context";
import { followsBranch } from "../environments/branches";
import { commandFlags } from "../environments/choice";
import type { ProvisionServices } from "../provision/types";
import { readPendingRotation, rotateCommand } from "../rotate/values-pending";
import { deployWaitMs } from "./deploy-run";
import { codeOf } from "./errors";
import { pollUntil } from "./wait";

/** An environment's entry in `OPSCREW_DEPLOY_PAUSED`. It holds no secret. */
export type DeployPause =
  | { reason: "move"; since: string }
  | {
      reason: "promote";
      since: string;
      /** The database promoted; absent in an entry of OpsCrew 0.2.17 or earlier. */
      db?: string;
    }
  | { reason: "postgres-rebuild"; since: string; hash: string }
  | {
      reason: "rotation";
      since: string;
      /** The hash of the rotation's plan, which this computer's unfinished rotation names too. */
      hash: string;
      /** The run that paused, where only the computer that knows it may go on (`namedHoldId`). */
      run?: string;
      /** Set when a whole-server restore paused (`opscrew restore --server <server>` ends it). */
      restore?: { server: string };
    }
  | {
      reason: "rollback";
      since: string;
      /** The digest the rollback deployed, `sha256:…`. */
      image: string;
      /** Its commit. */
      commit: string;
      /** The commit rolled back from. */
      from?: string;
    };

/** An environment's entry in `OPSCREW_DEPLOY_PAUSED`, as OpsCrew reads it. */
export const DeployPauseSchema: z.ZodType<DeployPause> = z.discriminatedUnion("reason", [
  z.object({ reason: z.literal("move"), since: z.string() }),
  z.object({ reason: z.literal("promote"), since: z.string(), db: z.string().optional() }),
  z.object({
    reason: z.literal("postgres-rebuild"),
    since: z.string(),
    hash: z.string().regex(/^[0-9a-f]{64}$/),
  }),
  z.object({
    reason: z.literal("rotation"),
    since: z.string(),
    hash: z.string().regex(/^[0-9a-f]{64}$/),
    run: z.string().optional(),
    restore: z.object({ server: z.string() }).optional(),
  }),
  z.object({
    reason: z.literal("rollback"),
    since: z.string(),
    image: z.string(),
    commit: z.string(),
    from: z.string().optional(),
  }),
]);

/** The variable as a whole: other environments' entries are only checked loosely, and kept. */
const PausesSchema = z.record(z.string(), z.looseObject({ reason: z.string(), since: z.string() }));

/** How often the window looks whether a deploy of the app still runs. */
const POLL_MS = 10_000;

/** The repository, with the GitHub calls `K`. */
type Repo<K extends keyof GitHubClient> = {
  api: Pick<GitHubClient, K>;
  owner: string;
  repo: string;
};
type Writable = Repo<"getRepoVariable" | "setRepoVariable" | "deleteRepoVariable"> & {
  api: Partial<Pick<GitHubClient, "createRepoVariableIfAbsent">>;
};

const busy = () =>
  new OpsCrewError(
    "PHASE_PRECONDITION",
    "Another operation owns the deployment pause. Finish that operation before continuing.",
  );
async function postgresOwner(github: Repo<"getRepoVariable">, plan: DeployPlan) {
  const key = postgresPauseVariable(plan);
  if (!key) return undefined;
  const value = await github.api.getRepoVariable(github.owner, github.repo, key);
  if (value === undefined) return undefined;
  try {
    const current = DeployPauseSchema.parse(JSON.parse(value));
    if (current.reason === "postgres-rebuild") return current;
  } catch {
    /* Refuse malformed state. */
  }
  throw busy();
}
type Deps = Pick<PhaseDeps, "audit">;

function notOpsCrews({ owner, repo }: Repo<never>): OpsCrewError {
  return new OpsCrewError(
    "INVALID_INPUT",
    `The repository variable ${DEPLOY_PAUSED_VARIABLE} of ${owner}/${repo} is not the JSON OpsCrew writes, so OpsCrew changed nothing.`,
    {
      hint: `Delete the variable in the repository's Settings → Secrets and variables → Actions → Variables (it only pauses OpsCrew's deploys), then run \`opscrew provision\` again.`,
    },
  );
}

/**
 * The variable's entries as GitHub holds them (other environments' are written back unchanged),
 * and the plan's environment's own entry.
 * @throws OpsCrewError `INVALID_INPUT` when the variable is not OpsCrew's JSON.
 */
async function readPauses(
  github: Repo<"getRepoVariable">,
  plan: DeployPlan,
): Promise<{ all: Record<string, unknown>; own: DeployPause | undefined }> {
  const text = await github.api.getRepoVariable(github.owner, github.repo, DEPLOY_PAUSED_VARIABLE);
  if (text === undefined) return { all: {}, own: undefined };
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  const all = PausesSchema.safeParse(json);
  if (!all.success) throw notOpsCrews(github);
  const entry = all.data[checkEnvironmentKey(plan)];
  if (entry === undefined) return { all: json as Record<string, unknown>, own: undefined };
  const own = DeployPauseSchema.safeParse(entry);
  if (!own.success) throw notOpsCrews(github);
  return { all: json as Record<string, unknown>, own: own.data };
}

/** The entry as OpsCrew writes it, its keys always in this order. */
function stored(entry: DeployPause): DeployPause {
  if (entry.reason === "move") return { reason: entry.reason, since: entry.since };
  if (entry.reason === "promote") {
    const { since, db } = entry;
    return { reason: "promote", since, ...(db !== undefined ? { db } : {}) };
  }
  if (entry.reason === "postgres-rebuild")
    return { reason: entry.reason, since: entry.since, hash: entry.hash };
  if (entry.reason === "rotation") {
    const { since, hash, run, restore } = entry;
    return {
      reason: "rotation",
      since,
      hash,
      ...(run !== undefined ? { run } : {}),
      ...(restore !== undefined ? { restore: { server: restore.server } } : {}),
    };
  }
  const { since, image, commit, from } = entry;
  return { reason: "rollback", since, image, commit, ...(from !== undefined ? { from } : {}) };
}

/**
 * Writes the plan's environment's entry (`undefined` removes it; the variable is deleted once it
 * is empty), keeping every other entry as it was; audited.
 */
async function writePause(
  deps: Deps,
  github: Writable,
  plan: DeployPlan,
  all: Record<string, unknown>,
  entry: DeployPause | undefined,
  /** The reason of the entry written or removed. */
  reason: DeployPause["reason"],
): Promise<void> {
  const { api, owner, repo } = github;
  const key = checkEnvironmentKey(plan);
  const { [key]: _old, ...others } = all;
  const next = entry === undefined ? others : { ...others, [key]: stored(entry) };
  if (Object.keys(next).length === 0) {
    await api.deleteRepoVariable(owner, repo, DEPLOY_PAUSED_VARIABLE);
  } else {
    await api.setRepoVariable(owner, repo, DEPLOY_PAUSED_VARIABLE, JSON.stringify(next));
  }
  await deps.audit.append({
    kind: "provider-call",
    actor: "opscrew",
    action: `${entry === undefined ? "resume" : "pause"} the deploys of ${key}`,
    ...(reason === "move" ? { phase: "provision" as const } : {}),
    target: `${owner}/${repo}`,
    decision: "approved",
    ...(entry?.reason === "rollback"
      ? { detail: `pinned to ${entry.commit} (${entry.image})` }
      : entry?.reason === "rotation"
        ? { detail: `rotation ${entry.hash}` }
        : {}),
  });
}

/**
 * A credential rotation's pause in words, as status and every refusal say it ("a credential
 * rotation's window: `opscrew rotate db cache` or `opscrew rotate db cache --undo` ends it"), by the
 * services of the environment's unfinished rotation on this computer (`deps.paths`; `flags` its
 * commands' flags) when it is the one that paused (`hash`, the pause's) and has begun; otherwise
 * as a rotation begun on another computer. A whole-server restore's pause (`restore`, the entry's)
 * is the restore's window, which `opscrew restore --server <server>` ends; a rotation with a name
 * (`NAMED_ROTATIONS`, of `plan`'s app) ends with its own command and has no `--undo`.
 * @throws OpsCrewError `ARTIFACT_INVALID` when that rotation's file is damaged.
 */
export async function rotationWindowText(
  deps: Pick<PhaseDeps, "paths" | "redactor">,
  plan: Pick<DeployPlan, "app">,
  flags: string,
  hash: string,
  restore?: { server: string },
): Promise<string> {
  if (restore !== undefined) {
    return `a whole-server restore's window: \`opscrew restore --server ${restore.server}${flags}\` ends it`;
  }
  const named = namedPauseOf(hash, deps.paths.environment, plan.app.name);
  if (named !== undefined) {
    return `${NAMED_WORDS[named]}: \`opscrew rotate ${named}${flags}\` ends it${FINISH_NAMED_ROTATION[named]}`;
  }
  const pending = await readPendingRotation(deps);
  if (pending === undefined || pending.hash !== hash || pending.step === "planned") {
    return "a credential rotation's window, begun on another computer: `opscrew rotate` with its services, or with `--undo`, ends it there";
  }
  const rotate = rotateCommand(pending.names, flags);
  return `a credential rotation's window: \`${rotate}\` or \`${rotate} --undo\` ends it`;
}

/**
 * The refusal (`PHASE_PRECONDITION`) while a rotation's pause holds `environment`'s deploys:
 * "The deploys of <environment> are paused since <since> for <{@link rotationWindowText}>, <why>",
 * `why` ending with what did not change. The hint says to finish it (or undo a rotation), then run
 * `command` again; without `command`, that its end resumes the deploys.
 */
export async function rotationPauseRefusal(
  deps: Pick<PhaseDeps, "paths" | "redactor">,
  input: {
    /** The plan of `deps`'s environment. */
    plan: Pick<DeployPlan, "app">;
    environment: string;
    pause: Extract<DeployPause, { reason: "rotation" }>;
    flags: string;
    why: string;
    command?: string;
  },
): Promise<OpsCrewError> {
  const { environment, pause, flags, why, command } = input;
  const window = await rotationWindowText(deps, input.plan, flags, pause.hash, pause.restore);
  const finish =
    pause.restore !== undefined
      ? "Let the restore finish"
      : namedPauseOf(pause.hash, deps.paths.environment, input.plan.app.name) !== undefined
        ? "Finish the rotation"
        : "Finish or undo the rotation";
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `The deploys of ${environment} are paused since ${pause.since} for ${window}, ${why}`,
    {
      hint:
        command === undefined
          ? `${finish}; its end resumes the deploys.`
          : `${finish} first, then run \`${command}\` again.`,
    },
  );
}

/**
 * A database promotion's pause in words, as status and refusals say it ("a database's promotion:
 * `opscrew provision` ends it once it publishes the rewritten files"), `flags` the command's.
 */
export function promoteWindowText(flags: string): string {
  return `a database's promotion: \`opscrew provision${flags}\` ends it once it publishes the rewritten files`;
}

/**
 * "`opscrew rollback` pinned it to <short commit> (sha256:<12>)", as refusals and notes say it; a
 * site's version (a Worker version id, a GitHub Pages run id) is shown whole.
 */
export function pinnedText(pause: Extract<DeployPause, { reason: "rollback" }>): string {
  const image = pause.image.startsWith("sha256:") ? pause.image.slice(0, 19) : pause.image;
  return `\`opscrew rollback\` pinned it to ${pause.commit.slice(0, 7)} (${image})`;
}

/**
 * The plan's environment's entry, or `undefined` when its deploys are not paused (read-only).
 * @throws OpsCrewError `INVALID_INPUT` when the variable is not OpsCrew's JSON.
 */
export async function deployPauseOf(
  github: Repo<"getRepoVariable">,
  plan: DeployPlan,
): Promise<DeployPause | undefined> {
  return (await postgresOwner(github, plan)) ?? (await readPauses(github, plan)).own;
}

/**
 * {@link deployPauseOf} for a check that needs no new token permission: a token GitHub refuses the
 * variable's read (`CREDENTIALS_*`, as one without Variables: read) counts as not paused.
 */
export async function readableDeployPause(
  github: Repo<"getRepoVariable">,
  plan: DeployPlan,
): Promise<DeployPause | undefined> {
  try {
    return await deployPauseOf(github, plan);
  } catch (error) {
    if (codeOf(error).startsWith("CREDENTIALS_")) return undefined;
    throw error;
  }
}

/** Whether an environment's deploys are paused, and why: `unknown` when the host didn't say. */
export type PauseAnswer = DeployPause | "none" | "unknown";

/** Answers for any environment of the repository ({@link pauseAnswers}). */
export type PauseLookup = (plan: DeployPlan) => Promise<PauseAnswer>;

/**
 * What words need to know of the pauses, where a failed read must stop nothing: the variable is
 * read once, at the first question, for every environment. A token GitHub refuses the read is an
 * answer nobody can change; any other failure is given to `failed` once. Without `github` (another
 * Git host) nothing pauses a deploy there.
 */
export function pauseAnswers(
  github: Repo<"getRepoVariable"> | undefined,
  failed: (error: unknown) => void,
): PauseLookup {
  if (github === undefined) return async () => "none";
  let said = false;
  const unknown = (error: unknown): "unknown" => {
    if (!said && !codeOf(error).startsWith("CREDENTIALS_")) failed(error);
    said = true;
    return "unknown";
  };
  let variable: Promise<string | undefined> | undefined;
  const once: Repo<"getRepoVariable"> = {
    ...github,
    api: {
      getRepoVariable: (owner, repo, name) => {
        if (name !== DEPLOY_PAUSED_VARIABLE) return github.api.getRepoVariable(owner, repo, name);
        variable ??= github.api.getRepoVariable(owner, repo, name);
        return variable;
      },
    },
  };
  return async (plan) => {
    try {
      return (await deployPauseOf(once, plan)) ?? "none";
    } catch (error) {
      return unknown(error);
    }
  };
}

/**
 * Pauses the plan's environment's deploys with `entry`, replacing its entry; audited. Returns the
 * entry it replaced, for {@link restoreDeployPause}.
 * @throws OpsCrewError `INVALID_INPUT` when the variable is not OpsCrew's JSON (nothing changes).
 */
export async function setDeployPause(
  deps: Deps,
  github: Writable,
  plan: DeployPlan,
  entry: DeployPause,
  onlyIfAbsent = false,
): Promise<DeployPause | undefined> {
  let { all, own } = await readPauses(github, plan);
  if (entry.reason === "postgres-rebuild") {
    const key = postgresPauseVariable(plan),
      create = github.api.createRepoVariableIfAbsent?.bind(github.api);
    if (!key || !create)
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        "This GitHub adapter cannot claim an exclusive PostgreSQL maintenance pause.",
      );
    if (own && (own.reason !== "postgres-rebuild" || own.hash !== entry.hash)) throw busy();
    const claimed = await create(github.owner, github.repo, key, JSON.stringify(stored(entry)));
    if (!claimed && (await postgresOwner(github, plan))?.hash !== entry.hash) throw busy();
    // A concurrent rotation either wrote its ordinary pause first (we yield), or observes our
    // exclusive variable in its post-write check and yields before its own maintenance begins.
    ({ all, own } = await readPauses(github, plan));
    if (own && (own.reason !== "postgres-rebuild" || own.hash !== entry.hash)) {
      if (claimed && (await postgresOwner(github, plan))?.hash === entry.hash)
        await github.api.deleteRepoVariable(github.owner, github.repo, key);
      throw busy();
    }
    if (own) return own;
  } else if (
    (onlyIfAbsent && own) ||
    own?.reason === "postgres-rebuild" ||
    (await postgresOwner(github, plan))
  )
    throw busy();
  await writePause(deps, github, plan, all, entry, entry.reason);
  if (entry.reason !== "postgres-rebuild" && (await postgresOwner(github, plan))) {
    const fresh = await readPauses(github, plan);
    if (fresh.own && JSON.stringify(stored(fresh.own)) === JSON.stringify(stored(entry)))
      await writePause(deps, github, plan, fresh.all, own, entry.reason);
    throw busy();
  }
  return own;
}

/**
 * Pauses the plan's environment's deploys for a move's window (`move`), unless a database's
 * promotion or a rollback pauses them already: that entry stays through the window and after it,
 * since only the promoted plan on the deploys' branch, or the user, may end it.
 */
export async function pauseForWindow(
  deps: Deps,
  github: Writable,
  plan: DeployPlan,
  since: string,
): Promise<void> {
  const reason = (await deployPauseOf(github, plan))?.reason;
  if (reason === "promote" || reason === "rollback") return;
  await setDeployPause(deps, github, plan, { reason: "move", since });
}

/**
 * Puts back the entry {@link setDeployPause} replaced, or removes the environment's entry when it
 * replaced none; audited. Nothing changes when there is no entry to remove.
 */
export async function restoreDeployPause(
  deps: Deps,
  github: Writable,
  plan: DeployPlan,
  entry: DeployPause | undefined,
): Promise<void> {
  const { all, own } = await readPauses(github, plan);
  const reason = entry?.reason ?? own?.reason;
  if (reason === undefined) return;
  await writePause(deps, github, plan, all, entry, reason);
}

/**
 * Removes the environment's entry when it is of `reason`, never another reason's, and with
 * `expected` only the one with that hash (one without a hash: begun then); audited. Returns whether
 * it removed one.
 * @throws OpsCrewError `INVALID_INPUT` when the variable is not OpsCrew's JSON (nothing changes).
 */
export async function clearDeployPause(
  deps: Deps,
  github: Writable,
  plan: DeployPlan,
  reason: DeployPause["reason"],
  expected?: string,
): Promise<boolean> {
  const { all, own } = await readPauses(github, plan);
  if (reason === "postgres-rebuild" && expected) {
    const key = postgresPauseVariable(plan),
      owner = await postgresOwner(github, plan);
    if (!key || owner?.hash !== expected) return false;
    if (own?.reason === reason && own.hash === expected)
      await writePause(deps, github, plan, all, undefined, reason);
    if ((await postgresOwner(github, plan))?.hash !== expected) return false;
    await github.api.deleteRepoVariable(github.owner, github.repo, key);
    return true;
  }
  if (
    own?.reason !== reason ||
    (expected !== undefined && ("hash" in own ? own.hash : own.since) !== expected)
  )
    return false;
  await writePause(deps, github, plan, all, undefined, reason);
  return true;
}

/**
 * How `run` ends a pause once the app's zone switched to another Cloudflare account: rotations and
 * `opscrew provision` refuse during that move, which only goes forward then, and its finish waits
 * for the pause.
 */
function endDuringMove(deps: Pick<PhaseDeps, "paths">, run: string): string {
  const { root, files } = deps.paths;
  const file = toPosixRelative(root, files.plan);
  return `Nothing ends it during a move to another Cloudflare account, which only goes forward after the switch, so end it by hand: take the cloudflareMove block out of ${file} and keep a copy of it, run ${run}, then put the block back exactly as it was. Until the block is back, run nothing else, above all no other \`opscrew provision\`, which would change the old account, and don't commit ${file}`;
}

/** The rotations of {@link NAMED_ROTATIONS} in a pause's words. */
const NAMED_WORDS: Record<NamedRotation, string> = {
  "access-token": "the Cloudflare Access token's rotation",
  "edge-origin-token": "the edge origin token's rotation",
};

/**
 * The hash `opscrew rotate <name>` pauses the deploys of `environment` under (`app` its plan's app
 * name): the same for every run of it, so a run after a failure goes on under its own pause, and
 * anyone who reads the pause can tell it ({@link namedPauseOf}).
 */
export function namedPauseHash(name: NamedRotation, environment: string, app: string): string {
  return sha256Hex(canonicalJson({ rotation: name, environment, app }));
}

/** The rotation whose pause has this `hash`, when it is one of {@link NAMED_ROTATIONS}. */
export function namedPauseOf(
  hash: string,
  environment: string,
  app: string,
): NamedRotation | undefined {
  return NAMED_ROTATIONS.find((name) => namedPauseHash(name, environment, app) === hash);
}

/**
 * What a pause of `plan`'s environment (`deps`'s) is for, and what ends it; `branch` is the one its
 * deploy workflow runs on (`workflowBranch`).
 */
async function pausedFor(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
  pause: DeployPause,
  branch: string,
): Promise<readonly [what: string, end: string]> {
  const { root, environment, app } = deps.paths;
  const flags = await commandFlags(root, environment, app);
  // Before it is prepared, that move can still be aborted.
  const moving = plan.cloudflareMove !== undefined && plan.cloudflareMove.step !== "started";
  const byHand = `remove ${checkEnvironmentKey(plan)} from the repository variable ${DEPLOY_PAUSED_VARIABLE}`;
  switch (pause.reason) {
    case "move":
      return ["a move's maintenance window", `Let that move finish; if none runs, ${byHand}`];
    case "promote":
      return [
        "a database's promotion",
        `\`opscrew provision${flags}\` ends that pause once the promotion's files are published, also while the app's zone moves to another Cloudflare account. It waits for a move to another server, which ends the pause itself only before its first deploy: undo that move first. When the app's old server is gone for good, so that there is nothing to go back to: once ${branch} holds this computer's opscrew/plan.yaml and deployment files (commit and push them if no pull request of the move did), ${byHand}`,
      ];
    case "rotation": {
      if (pause.restore !== undefined) {
        // It goes on during a move too.
        return [
          "a whole-server restore",
          `Finish it with \`opscrew restore --server ${pause.restore.server}${flags}\``,
        ];
      }
      const named = namedPauseOf(pause.hash, environment, plan.app.name);
      if (named === "access-token") {
        // The prepare gave the deploy the new account's token beside the old one (`_NEW`), and the
        // old account's goes with it. Before the switch the move refuses this pause itself.
        return [
          NAMED_WORDS[named],
          moving
            ? `The deploy has the new account's Access token already, so nothing is left to rotate: ${byHand} (in GitHub: Settings → Secrets and variables → Actions → Variables; delete the variable when it holds nothing else)`
            : `Finish it with \`opscrew rotate ${named}${flags}\``,
        ];
      }
      // Nothing of it is Cloudflare's: it can be finished during that move too.
      if (named !== undefined) {
        return [NAMED_WORDS[named], `Finish it with \`opscrew rotate ${named}${flags}\``];
      }
      return [
        "a credential rotation",
        moving
          ? endDuringMove(
              deps,
              `the same \`opscrew rotate\` command as before to its end, or with \`--undo\``,
            )
          : `Finish or undo it with \`opscrew rotate${flags}\``,
      ];
    }
    case "rollback":
      return ["a rollback", `End it with \`opscrew rollback --resume${flags}\``];
    case "postgres-rebuild":
      return [
        "PostgreSQL maintenance",
        moving
          ? endDuringMove(
              deps,
              `\`opscrew provision --cancel-postgres-rebuild${flags}\` until it says the deployments have resumed (once its cutover has begun, \`opscrew provision${flags}\` instead, and not once more after that: it would change the old account)`,
            )
          : `Finish it with \`opscrew provision${flags}\``,
      ];
  }
}

/**
 * Refuses a run of the plan's deploy workflow whose deploy job the pause skips: GitHub counts such
 * a run as a success, so the caller would record a deploy that never happened. Asked before the
 * run is dispatched, and after it succeeded (`ran`), for a pause that came meanwhile. With
 * `digest`, a run that names its image, which only PostgreSQL maintenance stops, except in a
 * promoted environment: its every run names one, so each pause skips it too.
 * @throws OpsCrewError `PHASE_PRECONDITION`, its message ending with `unchanged`, its hint with
 * `next`. `branch` is the one the run is dispatched on.
 */
export async function requireDeploysRun(
  deps: Pick<PhaseDeps, "paths">,
  github: Repo<"getRepoVariable">,
  plan: DeployPlan,
  o: { branch: string; digest?: boolean; ran?: boolean; unchanged?: string; next: string },
): Promise<void> {
  const exempt = o.digest === true && followsBranch(plan);
  if (exempt && postgresPauseVariable(plan) === undefined) return;
  const pause = await deployPauseOf(github, plan);
  if (pause === undefined || (exempt && pause.reason !== "postgres-rebuild")) return;
  const [what, end] = await pausedFor(deps, plan, pause, o.branch);
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `The deploys of ${checkEnvironmentKey(plan)} are paused since ${pause.since} for ${what}, so the deploy workflow ${o.ran === true ? "may have skipped its deploy, and OpsCrew doesn't count it as done" : "would skip its deploy, and OpsCrew didn't start it"}.${o.unchanged === undefined ? "" : ` ${o.unchanged}`}`,
    { hint: `${end}. ${o.next}` },
  );
}

/**
 * Refuses what needs the environment's deploys later on, before it changes anything, while they
 * are paused for something else than a database's promotion (whose own check says more). A token
 * that may not read the pause counts as none, since the deploy's own check stops it then. With
 * `workflow: false` it never starts the deploy workflow, so a rollback's pin of it may stay.
 * @throws OpsCrewError `PHASE_PRECONDITION`; `what` needs the deploys, `next` ends the hint.
 */
export async function requireNoOtherPause(
  deps: Pick<PhaseDeps, "paths">,
  github: Repo<"getRepoVariable">,
  plan: DeployPlan,
  o: { branch: string; what: string; next: string; workflow?: boolean },
): Promise<void> {
  const pause = await readableDeployPause(github, plan);
  if (pause === undefined || pause.reason === "promote") return;
  if (pause.reason === "rollback" && o.workflow === false) return;
  const [why, end] = await pausedFor(deps, plan, pause, o.branch);
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `The deploys of ${checkEnvironmentKey(plan)} are paused since ${pause.since} for ${why}, and ${o.what} needs them. Nothing was changed.`,
    { hint: `${end}. ${o.next}` },
  );
}

/** A run of the environment's deploy workflow that is queued or in progress, by its link. */
export async function runningDeploy(
  github: Repo<"listWorkflowRuns">,
  plan: DeployPlan,
): Promise<{ url: string } | undefined> {
  const runs = await github.api.listWorkflowRuns(github.owner, github.repo, {
    workflowFile: posix.basename(plan.cicd.workflowPath),
    perPage: 20,
  });
  const run = runs.find((known) => known.status !== "completed");
  return run === undefined ? undefined : { url: run.htmlUrl };
}

/**
 * What a caller of {@link waitForDeploys} says when a deploy still runs after its time
 * ({@link deployWaitMs}): what did not happen, following "…still runs after 30 minutes, so", and
 * the next step.
 */
export interface DeploysStillRun {
  outcome: string;
  hint: string;
}

/**
 * Waits until no run of the app's deploy workflow is queued or in progress, looking first one
 * poll interval after the pause was set.
 * @throws OpsCrewError `COMMAND_FAILED` with `stillRun`'s words when one still runs after its time
 * ({@link deployWaitMs}).
 */
export async function waitForDeploys(
  deps: Pick<PhaseDeps, "reporter">,
  github: Repo<"listWorkflowRuns">,
  plan: DeployPlan,
  services: Pick<ProvisionServices, "sleep" | "now">,
  stillRun: DeploysStillRun,
): Promise<void> {
  // A run that started just before the pause may not be listed yet.
  await (services.sleep ?? realSleep)(POLL_MS);
  let said = false;
  const idle = await pollUntil(
    async () => {
      if ((await runningDeploy(github, plan)) === undefined) return true;
      if (!said) deps.reporter.step(`Waiting for the running deploy of ${plan.app.name} to end`);
      said = true;
      return undefined;
    },
    {
      timeoutMs: deployWaitMs(plan),
      intervalMs: POLL_MS,
      ...(services.sleep !== undefined ? { sleep: services.sleep } : {}),
      ...(services.now !== undefined ? { now: services.now } : {}),
    },
  );
  if (idle) return;
  throw new OpsCrewError(
    "COMMAND_FAILED",
    `A deploy of ${plan.app.name} (${posix.basename(plan.cicd.workflowPath)}) still runs after ${durationText(deployWaitMs(plan))}, so ${stillRun.outcome}`,
    { hint: stillRun.hint },
  );
}
