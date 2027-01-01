/**
 * The deploy secrets on the app's own server in a move to another one (`environment.secrets:
 * server`, #774): each server has a store of its own (D12). The new one's is written from this
 * computer's values (D13) before a deploy can run there; the old one's stays as it was.
 */
import { OpsCrewError } from "@opscrew/core";
import {
  type DeployPlan,
  isCloudProvider,
  isServerlessProvider,
  type Retarget,
  secretsOnServer,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { GAME_AGENT, readAgentValues, SERVER_AGENT } from "../provision/agent-values";
import { requireNewestStore } from "../provision/known-values";
import {
  approveServerSecrets,
  requireStoreToMove,
  type ServerSecretsServices,
  startStoreMove,
} from "../provision/server-secrets";
import { provisionServerSecrets, serverSecretValues } from "../provision/server-secrets-provision";
import { endStoreMove, keptStoreVersions } from "../shared/secret-dates";
import { refused } from "./lost-refusals";
import { type MoveSession, renderContext } from "./session";
import type { MoveSide } from "./sides/types";
import { pendingStop } from "./steps";
import { ABORT_COMMAND } from "./texts";
import type { RetargetOptions, RetargetResult } from "./types";
import { stepBefore } from "./window";

/**
 * Refuses a move to a target without a server of the app's, for a plan whose deploys run there
 * (`runner: server`), with or without its secrets there: the user's Portainer or a managed cloud.
 * Before any change. A site host has a refusal of its own.
 * @throws OpsCrewError `PHASE_PRECONDITION`, with the way through the Git host.
 */
export function refuseNoServerThere(
  plan: DeployPlan,
  to: NonNullable<RetargetOptions["to"]>,
  flags: string,
  lost: boolean,
): void {
  if (plan.environment?.runner !== "server") return;
  if (to === "own" || isCloudProvider(to) || isServerlessProvider(to)) return;
  const where = to === "portainer" ? "your Portainer" : "a cloud's managed services";
  const server = lost ? "the lost server" : "the app's own server";
  const { name } = plan.app;
  const again = "then run the same command again.";
  const runner = "set `runner: github` under environment";
  if (!secretsOnServer(plan)) {
    throw refused(
      `${name}'s deploys run on ${server} (environment.runner: server), and with ${where} there is no server that could run them.`,
      lost
        ? `In opscrew/plan.yaml, ${runner}, run \`opscrew design${flags}\`, ${again}`
        : `In opscrew/plan.yaml, ${runner}, run \`opscrew provision${flags}\`, merge its pull request and let the deploy pass, ${again}`,
    );
  }
  throw refused(
    `${name}'s deploy secrets are on ${server} (environment.secrets: server), and with ${where} there is no server that could keep them: they have to be at the Git host there.`,
    lost
      ? `This computer has the values, or the recovery copy brings them here (\`opscrew secrets restore${flags}\`). In opscrew/plan.yaml, take \`secrets: server\` out and ${runner}, run \`opscrew design${flags}\`, ${again}`
      : `Move them to the Git host first: in opscrew/plan.yaml, take \`secrets: server\` out under environment, run \`opscrew provision${flags}\`, merge its pull request and let the deploy pass, and run it once more so that it removes them from the server. Then ${runner}, run it again and merge its pull request, ${again}`,
  );
}

/**
 * Refuses to go on with a move during which `environment.secrets: server` was turned on or off in
 * the plan, by the version ids this computer keeps: the move started with the other one.
 * @throws OpsCrewError `PHASE_PRECONDITION`; nothing was changed.
 */
export async function requireSameStoreSetting(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
  move: Pick<Retarget, "step" | "lost">,
): Promise<void> {
  const kept = (await keptStoreVersions(deps.paths)).length;
  const on = secretsOnServer(plan);
  // Without the lost server nothing was read before the new one's store is written, and a version of
  // that server's may be left from a move back to the Git host that never ended.
  const written = move.lost === undefined || !stepBefore(move.step, "deployed");
  const changed = on ? kept === 0 && written : kept > (move.lost === undefined ? 0 : 1);
  if (!changed) return;
  const { root, environment, app } = deps.paths;
  const flags = await commandFlags(root, environment, app);
  throw refused(
    on
      ? "Either `secrets: server` was added under environment in opscrew/plan.yaml after this move started, or this isn't the computer that started it. A move goes on only as it started, and this computer has no record of the deploy secrets on the app's server."
      : "`secrets: server` was taken out under environment in opscrew/plan.yaml after this move started, and a move goes on only as it started.",
    `${on ? "If another computer started the move, go on with it on the computer that started the move, or bring its state here with `opscrew secrets restore${flags}`. If you added the setting, take it out again" : "Put it back"}, then run the same command again. Change it after the move is finished, or undone with \`${ABORT_COMMAND}${flags}\`.`,
  );
}

/**
 * What the move needs of the old server's store before anything changes (D13), for a plan that keeps
 * its deploy secrets there. Returns what records its version as the one the move leaves, for right
 * before the move is on record.
 */
export async function requireOldStore(
  session: MoveSession,
  plan: DeployPlan,
  old: MoveSide,
  input: { again: string; sets: readonly string[] },
): Promise<() => Promise<void>> {
  const { deps } = session;
  if (!secretsOnServer(plan)) return async () => undefined;
  // The old side's shell: its connection is set aside by now.
  const services: ServerSecretsServices = {
    ...session.services,
    newServer: await old.shell?.(session),
  };
  const known = await readAgentValues(deps);
  const look = await requireStoreToMove(deps, plan, {
    unknown: [SERVER_AGENT, GAME_AGENT]
      .flatMap(({ url, token }) => [url, token])
      .filter((name) => known[name] === undefined),
    defaultBranch: session.github.defaultBranch,
    services,
  });
  await requireNewestStore(deps, plan, { ...input, services });
  return async () => {
    if (look !== undefined) await startStoreMove(deps, look);
  };
}

/**
 * For a lost server, whose store nobody can read: what this computer lacks of it, by name (D15).
 * Returns what leaves the version ids this computer keeps as of one server, for {@link requireOldStore}'s place.
 */
export async function requireLostStore(session: MoveSession): Promise<() => Promise<void>> {
  const { deps, plan } = session;
  const oneServer = () => endStoreMove(deps.paths, "new");
  if (!secretsOnServer(plan)) return oneServer;
  const ctx = await renderContext(session, plan);
  const unknown = serverSecretValues(plan, ctx, {}, await readAgentValues(deps)).keep;
  if (unknown.length === 0) return oneServer;
  const { root, environment, app } = deps.paths;
  const flags = await commandFlags(root, environment, app);
  throw refused(
    `This computer doesn't have ${unknown.join(" and ")}, which connect OpsCrew's agent on the server to the dashboard, and the lost server can't be asked any more.`,
    `Bring them here with \`opscrew secrets restore${flags}\`, or set each with \`opscrew values set${flags} <name>\` (the dashboard shows them), then run the same command again.`,
  );
}

/**
 * Writes the new server's store, whole, by a host plan approved by its hash: after the move's marker,
 * before its runner can take a deploy. A script stops at the hash. Nothing when it is there already.
 */
export async function writeNewStore(
  session: MoveSession,
  side: MoveSide,
  values: {
    plan: DeployPlan;
    secrets: Readonly<Record<string, string>>;
    variableNames: readonly string[];
  },
): Promise<RetargetResult | undefined> {
  const { deps, command } = session;
  const { plan, secrets, variableNames } = values;
  const newServer = await side.shell?.(session);
  if (newServer === undefined) {
    throw new OpsCrewError("INTERNAL", "The new side has no server that could keep the secrets.");
  }
  const services: ServerSecretsServices = { ...session.services, newServer };
  const ctx = await renderContext(session, plan);
  const write = { command, phase: "retarget" as const, services };
  if (!deps.interactive && session.approve === undefined) {
    const { first } = await approveServerSecrets(deps, plan, {
      ...write,
      ...serverSecretValues(plan, ctx, secrets, await readAgentValues(deps)),
      remove: "others",
      planOnly: true,
    });
    if (first.changes) return pendingStop(session, first.hash);
  }
  const { hash } = await provisionServerSecrets(deps, plan, {
    ...write,
    ctx,
    secrets,
    variableNames,
    atHost: async () => undefined,
  });
  if (session.approve === hash) session.approve = undefined;
  return undefined;
}
