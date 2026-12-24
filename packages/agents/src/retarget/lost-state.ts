/**
 * OpsCrew's own infrastructure state of a lost server that it created (feature 105, T10502):
 * - **the look** ({@link lookInState}): a refresh-only plan asks the provider for each resource of
 *   the state by its id. An empty list is no proof that a server is gone: it may have another name,
 *   or the token may be one of another account. That its id is not found is, while the same token
 *   still finds something else of the app there;
 * - **the removal** ({@link forgetLost}), right before the plan that creates the new server: the
 *   state forgets the lost one. The state from before stays on this computer until the move ends,
 *   and an abort that finds nothing created puts it back ({@link putStateBack}).
 */
import { copyFile, mkdir, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import type { IacEngine } from "@opscrew/contracts";
import { exists, isUserFacingError, sha256Hex, tfstateFile } from "@opscrew/core";
import type { CloudProvider } from "@opscrew/plan-schema";
import { cloudProvider } from "@opscrew/providers";
import type { PhaseDeps } from "../context";
import { readServerAddresses, updateServerAddresses } from "../shared";
import { reasonOf } from "../shared/errors";
import {
  appResources,
  forgetServers,
  isServerOf,
  isServerResource,
  type ModuleResource,
} from "./lost-provider";
import { type MoveSession, moveOf } from "./session";

/** What the provider answers about the lost server by the id in OpsCrew's state. */
export type StateLook =
  /** It is there, whatever its name or its state. */
  | { kind: "there" }
  /** Not found, while `others` of the app still are, with the same token. */
  | { kind: "deleted"; others: string[] }
  /** Not found, and nothing else of the app either: it may be another account's token. */
  | { kind: "blind" }
  /** The state has no such server, or its provider has no lookup by id. */
  | { kind: "unknown" }
  | { kind: "failed"; why: string };

/** The engine on the app's root module, and what makes that ready for its state (its `init`). */
export interface StateEngine {
  engine: IacEngine;
  env: Record<string, string | undefined>;
  dir: string;
  prepare?: () => Promise<unknown>;
}

/** An address without its module of the app's server, whose name an ordinary move changes. */
const inModule = (address: string): string =>
  address.replace(/^module\.server_previous\./, "module.server.");

/**
 * Asks `provider` for the app's server by the id in the state. Changes nothing: the plan is only
 * read, and its file deleted.
 */
export async function lookInState(
  deps: Pick<PhaseDeps, "paths" | "clock" | "redactor">,
  open: () => Promise<StateEngine>,
  provider: CloudProvider,
  /** Another server of the app than its own: the module that holds it, `server_<name>`. */
  extra?: string,
): Promise<StateLook> {
  const state = tfstateFile(deps.paths);
  if (!(await exists(state))) return { kind: "unknown" };
  const { engine, env, dir, prepare } = await open();
  const stamp = deps.clock.now().toISOString().replace(/[:.]/g, "-");
  const file = join(deps.paths.files.plansDir, `lost-${stamp}-look.tfplan`);
  try {
    const held = (await engine.stateResources(state, { env })).map(resourceAt);
    const server = held.find(
      (each) =>
        each.type !== "terraform_data" &&
        (extra === undefined
          ? /^module\.server(?:_previous)?\./.test(each.address)
          : each.address.startsWith(`module.${extra}.`)) &&
        isServerOf(provider, each),
    );
    if (server === undefined) return { kind: "unknown" };
    await mkdir(deps.paths.files.plansDir, { recursive: true });
    await prepare?.();
    const { drift = [] } = await engine.plan(dir, file, { env, refreshOnly: true });
    const gone = new Set(
      drift.filter(({ action }) => action === "delete").map(({ address }) => inModule(address)),
    );
    if (!gone.has(inModule(server.address))) return { kind: "there" };
    // Terraform names a provider's resources after it: the same token reads them.
    const prefix = `${server.type.split("_")[0]}_`;
    const others = held.filter(
      ({ address, type }) =>
        type.startsWith(prefix) && address !== server.address && !gone.has(inModule(address)),
    );
    return others.length === 0
      ? { kind: "blind" }
      : { kind: "deleted", others: [...new Set(others.map(({ type }) => type))] };
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    return { kind: "failed", why: deps.redactor.redact(reasonOf(error)) };
  } finally {
    await rm(file, { force: true });
  }
}

/** A managed resource of the state, by its address: `module.<name>.<type>.<name>`, or without a module. */
function resourceAt(address: string): ModuleResource {
  const plain = address.replace(/\[[^\]]*\]/g, "").split(".");
  return { address, type: plain.at(-2) ?? "" };
}

/** True when `provider` looks its servers up by id, so that {@link lookInState} can find one. */
export const foundById = (provider: CloudProvider): boolean =>
  !cloudProvider(provider).terraform.serverResourceType.startsWith("terraform_data");

/** The state from before the lost server left it. */
const keptState = (deps: Pick<PhaseDeps, "paths">): string =>
  join(deps.paths.stateDir, "retarget-lost.tfstate");

/** What the state is now, or `none` without one. */
async function stateHash(deps: Pick<PhaseDeps, "paths">): Promise<string> {
  const state = tfstateFile(deps.paths);
  return (await exists(state)) ? sha256Hex(await readFile(state)) : "none";
}

/** Copies a state file as the engine left it, and never half of it. */
async function copyState(from: string, to: string): Promise<void> {
  await copyFile(from, `${to}.new`);
  await rename(`${to}.new`, to);
}

/**
 * Right before the plan that creates the new server: the lost one leaves OpsCrew's state, so that
 * the plan neither changes nor cancels it. The plan's own look at the provider doesn't do that for a
 * server that was only cancelled, nor for one its connector made, not a Terraform provider. From
 * here on a server in the state is the new one (`retarget.forgotten` on this computer's record).
 */
export async function forgetLost(session: MoveSession): Promise<void> {
  const { deps } = session;
  const resources = await appResources(session);
  if (resources.some(isServerResource)) {
    if (!(await exists(keptState(deps)))) await copyState(tfstateFile(deps.paths), keptState(deps));
    await forgetServers(session, resources);
  }
  const forgotten = await stateHash(deps);
  await updateServerAddresses(deps.paths, (current) => ({
    ...current,
    retarget: { ...current.retarget, forgotten },
  }));
}

/**
 * Whether the move's new server exists at its provider: in the state, also when the apply that made
 * it stopped part way. Its key or firewall alone is no server. On the lost server's own provider it
 * is the new one only once the state forgot the lost one, whatever has the app's name there.
 */
export async function newServerMade(
  session: MoveSession,
  provider: CloudProvider,
): Promise<boolean> {
  const inState = (await appResources(session)).some((each) => isServerOf(provider, each));
  if (!inState || moveOf(session).from.target.provider !== provider) return inState;
  return (await readServerAddresses(session.deps.paths)).retarget?.forgotten !== undefined;
}

/**
 * `--abort` before the new server exists: the state is as it was before the move when no apply
 * changed it since the lost server left it. Otherwise it stays, since what an apply made is in it.
 */
export async function putStateBack(session: MoveSession): Promise<void> {
  const { deps } = session;
  if (await exists(keptState(deps))) {
    const { retarget } = await readServerAddresses(deps.paths);
    const untouched =
      retarget?.forgotten === undefined
        ? // The run stopped before it recorded that: no plan was made.
          !(await appResources(session)).some(isServerResource)
        : (await stateHash(deps)) === retarget.forgotten;
    if (untouched) await copyState(keptState(deps), tfstateFile(deps.paths));
  }
  await dropKeptState(deps);
}

/** The move ends: nothing goes back to the lost server's state any more. */
export async function dropKeptState(deps: Pick<PhaseDeps, "paths">): Promise<void> {
  await rm(keptState(deps), { force: true });
}
