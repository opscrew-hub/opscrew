/**
 * An ordinary move whose new server is gone as well, after the maintenance window copied the data
 * there (feature 105, finding 21): `opscrew retarget --abort --server-lost app` then ends it. The
 * new side has the last copy, so it is asked in full first, as the old one is, and only the user's
 * approval says that the copy is lost. Of a server OpsCrew created the abort deletes only what it
 * left; everything else of that side only leaves OpsCrew's records.
 */
import { listText, OpsCrewError } from "@opscrew/core";
import { isCloudProvider } from "@opscrew/plan-schema";
import { destroyTexts } from "../destroy/texts";
import { readServerAddresses, serverOfProvider } from "../shared";
import { readPortainerConnection } from "../shared/server-record";
import { lookById, offFlag } from "./lost";
import { askOldSide, type LostAnswer } from "./lost-check";
import {
  appResources,
  askProvider,
  isLeftoverResource,
  isServerResource,
  type ModuleResource,
} from "./lost-provider";
import { LOST_FLAG, NOTHING } from "./lost-refusals";
import { type MoveSession, moveOf, stateOutputs, useLayout } from "./session";
import { sideWords } from "./sides";
import { ABORT_COMMAND, providerWords, RUN_COMMAND } from "./texts";

/** The look for a lost server speaks of the old one; here it is the new one that is looked for. */
export const asNew = (text: string): string => text.replace(/\bold server\b/g, "new server");

/** Asks the new side whether it still exists, in full, as the old one is asked. Reads only. */
export async function askNewSide(session: MoveSession, confirmedOff: boolean): Promise<LostAnswer> {
  const { deps, plan, services } = session;
  const { target } = plan;
  const { provider } = target;
  const lines: string[] = [];
  let proof: "deleted" | "silent" = "silent";
  deps.reporter.step(
    `Asking whether ${sideWords(target, "new")} still exists (up to about a minute; it changes nothing)`,
  );
  if (isCloudProvider(provider)) {
    const outputs = await stateOutputs(session).catch(() => undefined);
    const id = outputs === undefined ? undefined : serverOfProvider(outputs, provider)?.id;
    const answer = await askProvider(deps, plan, provider, services, { id, side: "new" });
    if (answer.kind === "listed") {
      const { noun } = providerWords(provider);
      const hint = `If it can't be started any more, delete the ${noun} in ${destroyTexts(provider).console}`;
      return { kind: "answers", how: answer.how, hint };
    }
    lines.push(answer.line);
    // One its provider cancelled is still there until its term ends.
    if (answer.id === undefined) {
      const state = async () => ({ ...session, prepare: () => useLayout(session, "both") });
      const seen = await lookById(deps, provider, state, { confirmedOff, id });
      if (seen.kind === "answers") {
        return {
          ...seen,
          hint: `If it can't be started any more, delete it in ${destroyTexts(provider).console}`,
        };
      }
      if (seen.kind === "unclear") return seen;
      proof = seen.proof;
      lines.push(...seen.lines);
    }
  }
  const local = await readServerAddresses(deps.paths);
  const answer = await askOldSide({
    deps,
    services,
    plan,
    target,
    address: session.servers.next,
    own: local.own,
    portainer: await readPortainerConnection(deps.paths),
    // The app's records lead to the old side until the switch.
    domain: false,
    tries: 3,
    confirmedOff,
  });
  switch (answer.kind) {
    case "answers":
      return {
        kind: "answers",
        how: asNew(answer.how),
        hint: "If you want to give it up all the same, switch it off",
      };
    case "unclear":
      return {
        ...answer,
        why: asNew(answer.why),
        hint:
          answer.machine === true
            ? `If it is your new server and you want to give it up, switch it off. If you know that it is someone else's machine, add \`${offFlag()}\``
            : asNew(answer.hint),
      };
    default:
      return {
        kind: "lost",
        proof: isCloudProvider(provider) ? proof : answer.proof,
        lines: [...lines, ...answer.lines.map(asNew)],
      };
  }
}

/**
 * The refusal while the new side isn't proven gone: it has the last copy, so the move goes on from
 * it. With the abort already `begun`, the next run is an ordinary abort again.
 */
export function newSideNotLost(
  session: Pick<MoveSession, "plan">,
  answer: Exclude<LostAnswer, { kind: "lost" }>,
  flags: string,
): OpsCrewError {
  const fresh = sideWords(session.plan.target, "new");
  const said = answer.kind === "answers" ? answer.how : answer.why;
  const hint = answer.hint.replace(/[.\s]+$/, "");
  const again = "run the same command again";
  if (moveOf(session).abort !== undefined) {
    return new OpsCrewError(
      "PHASE_PRECONDITION",
      `The move is being undone because both of its servers were gone, but OpsCrew can't say that of ${fresh} any more. ${said} ${NOTHING}`,
      {
        hint: `It may hold the last copy of the app's data: copy that off it first. Then run \`${ABORT_COMMAND} ${LOST_FLAG}${flags}\` again: it asks you once more, and removes the app there too.`,
      },
    );
  }
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `The new side has all of the app's data already, so the move goes on without the old one. ${answer.kind === "answers" ? "" : `OpsCrew can't tell whether ${fresh} is gone too. `}${said} ${NOTHING}`,
    {
      hint: `Run \`${RUN_COMMAND} ${LOST_FLAG}${flags}\` to go on with that copy. ${hint}${hint.includes(again) ? "." : `, then ${again}.`}`,
    },
  );
}

/** True while OpsCrew's records still have the new side: its server in the state, or its login. */
export const newSideOnRecord = async (session: MoveSession): Promise<boolean> =>
  !isCloudProvider(session.plan.target.provider) ||
  (await appResources(session)).some(isServerResource);

/**
 * The new side leaves OpsCrew's records: the server itself, and anything that may hold data, is
 * never deleted. True when what is left there (a firewall, an SSH key) is for the abort's removal.
 */
export async function forgetNewSide(session: MoveSession): Promise<boolean> {
  const { deps, plan } = session;
  const { provider } = plan.target;
  if (!isCloudProvider(provider)) return false;
  // The state change below needs the root initialised for both providers.
  await useLayout(session, "abort-remove");
  const resources = await appResources(session);
  const forgotten = resources.filter((each) => !isLeftoverResource(each));
  if (forgotten.length > 0) {
    await session.engine.stateRemove(
      session.dir,
      forgotten.map(({ address }) => address),
      { env: session.env },
    );
    await deps.audit.append({
      kind: "phase",
      actor: "opscrew",
      phase: "retarget",
      action: "forget the new server",
      target: plan.app.name,
      detail: `left OpsCrew's infrastructure state, deleted nowhere: ${typesOf(forgotten)}`,
    });
    const others = forgotten.filter((each) => !isServerResource(each));
    if (others.length > 0) {
      deps.reporter.warn(
        `OpsCrew deleted nothing that may hold data: look for ${typesOf(others)} of ${plan.app.name} in ${destroyTexts(provider).console}, and delete there what you don't need, as it can cost money.`,
      );
    }
  }
  return resources.length > forgotten.length;
}

const typesOf = (resources: readonly ModuleResource[]): string =>
  listText([...new Set(resources.map(({ type }) => type))]);
