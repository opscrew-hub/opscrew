/**
 * The deploy secrets of an app that keeps them on its own server (`environment.secrets: server`) in a
 * move to another Cloudflare account (#774): the finish's step 1 writes the new account's values into
 * the server's set by a host plan approved by its hash, and GitHub gets none. The write is whole or not
 * made, so it decides which account a run that was stopped goes on with.
 */
import { OpsCrewError, type ProjectPaths, writeFileAtomic } from "@opscrew/core";
import { secretsOnServer } from "@opscrew/plan-schema";
import { z } from "zod";
import { commandFlags } from "../environments/choice";
import { requireNewestStore } from "../provision/known-values";
import {
  type ApprovedStoreWrite,
  approveServerSecrets,
  changedOnServer,
  lookAtServerSecrets,
  requireStoreToMove,
  type ServerSecretsWrite,
} from "../provision/server-secrets";
import { planWhere } from "../runners/words";
import { readValidJson } from "../shared";
import { keptStoreVersions } from "../shared/secret-dates";
import { moveFolder } from "./paths";
import { ABORT_COMMAND, accountWords, bug, environmentDeps, MOVE_PHASE, refusal } from "./texts";
import type { MoveEnvironment, MoveSession } from "./types";

/** The version id of the last write of the new account's values, kept before it is made. */
const WrittenSchema = z.strictObject({ version: z.string() });
const writtenFile = ({ paths }: Pick<MoveEnvironment, "paths">) =>
  moveFolder(paths, "server-store.json");

/**
 * True when the set on the environment's server is the one with the new account's values, whatever a
 * run that was stopped still recorded of its write. Only for an app that keeps them there.
 * @throws OpsCrewError when the server can't be asked.
 */
export async function storeOnB(
  session: MoveSession,
  environment: MoveEnvironment,
): Promise<boolean> {
  if (!secretsOnServer(environment.plan)) return false;
  const written = await readValidJson(writtenFile(environment), WrittenSchema);
  if (written === undefined) return false;
  const deps = environmentDeps(session, environment);
  const { look } = await lookAtServerSecrets(deps, environment.plan, session.services);
  return look.state === "whole" && look.version === written.version;
}

/** The write of the new account's values into the server's set. */
export interface StoreOnB {
  /** The hash of its host plan; absent when the server has the values already. */
  asks?: { hash: string };
  /** Asks the approval of the host plan; nothing is written. */
  approve(): Promise<void>;
  /** Writes what was approved. */
  write(): Promise<void>;
}

/** Plans the write of `values` (by their unprefixed names), which keeps every other secret there. */
export async function storeWriteForB(
  session: MoveSession,
  environment: MoveEnvironment,
  values: Readonly<Record<string, string>>,
): Promise<StoreOnB> {
  const deps = environmentDeps(session, environment);
  const { plan } = environment;
  const input: ServerSecretsWrite = {
    values,
    remove: [],
    intro: [
      `These name the account the app runs on. They take their values for ${accountWords(session.accounts.b)}, and the deploy that follows starts the app on them.`,
    ],
    command: session.command,
    phase: MOVE_PHASE,
    services: session.services,
  };
  const changed = await changedOnServer(deps, plan, values, session.services);
  const planned = async () =>
    (await approveServerSecrets(deps, plan, { ...input, planOnly: true })).first;
  if (changed.length === 0) {
    // Keeps the version of a write that was cut off before it was recorded.
    await planned();
    return { approve: async () => {}, write: async () => {} };
  }
  let approved: ApprovedStoreWrite | undefined;
  return {
    // A terminal shows the plan once, when it asks; only a script needs its hash before.
    asks: { hash: deps.interactive ? "" : (await planned()).hash },
    approve: async () => {
      approved = (await approveServerSecrets(deps, plan, input)).first;
    },
    write: async () => {
      if (approved === undefined) {
        throw bug(
          "OpsCrew was about to write the new account's values without their approval, so it wrote none.",
        );
      }
      await writeFileAtomic(
        writtenFile(environment),
        `${JSON.stringify({ version: approved.version })}\n`,
      );
      try {
        await approved.write();
      } catch (error) {
        // The connection may have gone after the set was there: then the app only goes forward.
        if (!(await storeOnB(session, environment).catch(() => false))) throw error;
        deps.reporter.warn(
          "Writing the deploy secrets on the app's server ended with an error, but the server has them, so the move goes on.",
        );
      }
    },
  };
}

/**
 * Before the app starts on the current account again: its server's set must still be that account's.
 * Nothing is written, since no write of the new account's was made then.
 */
export async function requireStoreOnA(
  session: MoveSession,
  environment: MoveEnvironment,
): Promise<void> {
  if (!(await storeOnB(session, environment))) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    "the app's server has the new account's deploy secrets already, so the move goes forward from here",
    { hint: "Nothing needs to be put back." },
  );
}

/**
 * What the move needs of each environment's set on its server (D22), at its start and before the
 * finish changes anything: whole, this computer's newest, read by a deploy and by the deploy branch's
 * pipeline. Not of one that has the new account's values already, or whose server is given up.
 * @throws OpsCrewError `PHASE_PRECONDITION`; nothing was changed.
 */
export async function requireStoresToMove(
  session: MoveSession,
  environments: readonly MoveEnvironment[],
): Promise<void> {
  const { services, command: again } = session;
  for (const environment of environments) {
    if (environment.lost === true || !secretsOnServer(environment.plan)) continue;
    if (await storeOnB(session, environment)) continue;
    const deps = environmentDeps(session, environment);
    await requireStoreToMove(deps, environment.plan, {
      // The server keeps every secret that doesn't name the account, so none is lost.
      unknown: [],
      defaultBranch: session.github.defaultBranch,
      services,
    });
    await requireNewestStore(deps, environment.plan, { again, services });
  }
}

/**
 * Stops for an environment whose `secrets: server` was turned on or off in the plan after the move
 * started, by the version ids this computer keeps. Every command of the move asks.
 */
export async function requireSameStoreSetting(
  paths: ProjectPaths,
  environments: readonly MoveEnvironment[],
  command: string,
): Promise<void> {
  for (const { plan, paths: own } of environments) {
    if (plan.cloudflareMove === undefined) continue;
    const on = secretsOnServer(plan);
    if (on === (await keptStoreVersions(own)).length > 0) continue;
    const { file } = await planWhere(paths.root, plan);
    const flags = await commandFlags(own.root, own.environment, own.app);
    // Without a kept version the two can't be told apart: another computer has the ids.
    throw refusal(
      on
        ? `Either \`secrets: server\` was added under environment in ${file} after this move started, or this isn't the computer that started it. A move goes on only as it started, and this computer has no record of the deploy secrets on the app's server.`
        : `\`secrets: server\` was taken out under environment in ${file} after this move started, and a move goes on only as it started.`,
      `${on ? `If another computer started the move, run \`${command}\` on the computer that started the move, or bring its state here with \`opscrew secrets restore${flags}\`. If you added the setting, take it out again` : "Put it back"}, then run \`${command}\` again. Change it once the move is finished, or undone with \`${ABORT_COMMAND}\`.`,
    );
  }
}
