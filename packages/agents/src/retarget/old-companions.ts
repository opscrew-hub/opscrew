import type { DockerClient } from "@opscrew/connector-docker";
import { COMPOSE_PROJECT_LABEL, COMPOSE_SERVICE_LABEL } from "@opscrew/connector-portainer";
import { OpsCrewError } from "@opscrew/core";
import {
  companionsWrite,
  type OldCompanionContainer,
  oldCompanions,
  oldCompanionText,
  stopOldCompanionText,
} from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import { commandFlags } from "../environments/choice";
import { type MoveBase, moveOf } from "./session";
import { composeProject, sideWords } from "./sides";
import type { MoveSide } from "./sides/types";
import { abortWords } from "./texts";

/** The states in which a container writes, or soon does. */
const WRITING = new Set(["running", "restarting", "paused"]);

/**
 * The old side's companions did not start again, since one under an earlier name still writes to a
 * folder of theirs. In the middle of a move no deploy goes to that side, so its hint is to stop that
 * container; `docker compose up` would start a second one on the folder.
 */
export class OldCompanionError extends OpsCrewError {
  constructor(plan: DeployPlan, found: OldCompanionContainer, where: string) {
    super(
      "PHASE_PRECONDITION",
      `On ${where}, ${oldCompanionText(plan, found).problem}, so OpsCrew did not start ${found.companion}, nor the app.`,
      { hint: `As deploy on ${where}: ${stopOldCompanionText(found.container)}` },
    );
  }
}

/** The companions under an earlier name that still write to a folder of the plan's, on one side. */
export async function oldCompanionsOn(
  session: MoveBase,
  project: string,
  client: Pick<DockerClient, "listContainers">,
): Promise<OldCompanionContainer[]> {
  const containers = await client.listContainers([`${COMPOSE_PROJECT_LABEL}=${project}`]);
  return oldCompanions(
    session.plan,
    project,
    containers.map(({ id, name, image, state, labels, mounts }) => ({
      container: name === "" ? id : name,
      service: labels[COMPOSE_SERVICE_LABEL] ?? "",
      image,
      running: WRITING.has(state),
      writes: mounts.flatMap(({ name, readOnly }) =>
        name === undefined || readOnly === true ? [] : [name],
      ),
    })),
  );
}

/**
 * Refuses a move while a companion under an earlier name still writes to a folder of the plan's on
 * the `old` side (#621), as after a deploy that failed when it changed the name: the move stops the
 * companions by the plan's names, so it would copy that folder while it is written, and an abort
 * would start a second database server on it. `at` is the move's start, with nothing recorded yet,
 * or its copy: a deploy then goes to the new side, so the way on there undoes the move first.
 */
export async function requireNoOldCompanion(
  session: MoveBase,
  old: MoveSide,
  at: "start" | "copy",
): Promise<void> {
  const { deps, plan } = session;
  if (!companionsWrite(plan)) return;
  const docker = await old.docker(session);
  let found: OldCompanionContainer | undefined;
  try {
    [found] = await oldCompanionsOn(session, composeProject(old, plan), docker.client);
  } finally {
    await docker.close();
  }
  if (found === undefined) return;
  const { problem, wayOut: deployed } = oldCompanionText(plan, found);
  // Portainer keeps the old one beside the new one, whatever is deployed.
  const wayOut =
    old.kind === "portainer"
      ? `In Portainer, stop the app's stack, remove the container of ${found.service} under Containers, then start the stack again`
      : deployed;
  const { root, environment, app } = deps.paths;
  const { command, restart } = abortWords(plan, await commandFlags(root, environment, app));
  const words = sideWords(moveOf(session).from.target, "old");
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `On ${words}, ${problem}, so OpsCrew does not copy that folder. ${at === "start" ? "Nothing was changed." : `The move stays where it is, and nothing on ${words} was stopped.`}`,
    {
      hint:
        at === "start"
          ? `${wayOut}. Then start the move again.`
          : `Undo the move with \`${command}\` first. ${wayOut}. Then start the move again with \`${restart}\`.`,
    },
  );
}
