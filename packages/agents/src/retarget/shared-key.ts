/**
 * The deploy key (and app tag) that an app's servers at one provider share, once the user gave the
 * extra servers there up (feature 105, finding 17). The infrastructure's root module holds it where
 * the app's own server is somewhere else, and a move meets it before any provision can delete it:
 * - no server left in the plan uses that provider: a move's plan deletes it, by its own approval;
 * - the new server is there: that server takes it from the root, and it moves into that server's
 *   module when the old side leaves the root. A provider refuses the same key twice.
 *
 * The root also holds it for extra servers that live on, at a provider the app moves to.
 */
import { exists, tfstateFile } from "@opscrew/core";
import { sharedResources } from "@opscrew/iac-templates";
import { type CloudProvider, type DeployPlan, isCloudProvider } from "@opscrew/plan-schema";
import { SHARED_EXTRA } from "../provision/servers";
import { readServerAddresses } from "../shared";
import type { MoveSession } from "./session";

type Servers = Pick<DeployPlan, "target" | "servers">;

/** The app's other servers that the user gave up (`provision --server-lost <name>`). */
export async function givenUpServers(
  session: Pick<MoveSession, "deps" | "plan">,
): Promise<string[]> {
  const { lostServers = [] } = await readServerAddresses(session.deps.paths);
  const planned = new Set((session.plan.servers ?? []).map(({ name }) => name));
  return lostServers.filter((name) => !planned.has(name));
}

/** True when an extra server in the plan is at `provider`. */
const extraAt = (plan: Servers, provider: CloudProvider): boolean =>
  (plan.servers ?? []).some(({ target }) => target.provider === provider);

/** The root's shared resources of each provider at which `plan` has no server, by address. */
export function sharedUnused(plan: Servers): ReadonlySet<string> {
  return new Set(
    [...SHARED_EXTRA].flatMap(([address, provider]) =>
      plan.target.provider === provider || extraAt(plan, provider) ? [] : [address],
    ),
  );
}

/** The shared resources that the root module itself has in the infrastructure state. */
export async function sharedInRoot(
  session: Pick<MoveSession, "deps" | "engine" | "env">,
): Promise<string[]> {
  const state = tfstateFile(session.deps.paths);
  if (!(await exists(state))) return [];
  const held = await session.engine.stateResources(state, { env: session.env });
  return held.filter((address) => SHARED_EXTRA.has(address));
}

/** True when the root holds what `provider`'s servers share. */
async function heldInRoot(
  session: Pick<MoveSession, "deps" | "engine" | "env">,
  provider: CloudProvider,
): Promise<boolean> {
  const held = await sharedInRoot(session);
  return sharedResources(provider).some((address) => held.includes(address));
}

/**
 * The new server's provider, while the root still holds the key that only servers given up shared
 * there (`InfraLayout.keptShared`); none for any other move, whose files stay as they are.
 */
export async function keptShared(
  session: Pick<MoveSession, "deps" | "plan" | "engine" | "env">,
): Promise<CloudProvider | undefined> {
  const { plan } = session;
  const { provider } = plan.target;
  if (!isCloudProvider(provider) || extraAt(plan, provider)) return undefined;
  if ((await givenUpServers(session)).length === 0) return undefined;
  return (await heldInRoot(session, provider)) ? provider : undefined;
}

/**
 * Whose key the root still holds at the new server's provider, which then goes to that server: one
 * its servers given up shared, or one extra servers there use. None where the root has none.
 */
export async function keyToGive(
  session: Pick<MoveSession, "deps" | "plan" | "engine" | "env">,
): Promise<"given up" | "in use" | undefined> {
  const { plan } = session;
  const { provider } = plan.target;
  if ((await keptShared(session)) !== undefined) return "given up";
  if (!isCloudProvider(provider) || !extraAt(plan, provider)) return undefined;
  return (await heldInRoot(session, provider)) ? "in use" : undefined;
}

/** True for the state move that gives the new server the key the root holds at its provider. */
export function givesSharedKey(
  { target: { provider } }: Pick<DeployPlan, "target">,
  move: { from: string; to: string },
): boolean {
  return (
    isCloudProvider(provider) &&
    sharedResources(provider).some(
      (address) => move.from === address && move.to === `module.server.${address}[0]`,
    )
  );
}

/** {@link givesSharedKey} where only servers given up shared it. */
export function isSharedMove(plan: Servers, move: { from: string; to: string }): boolean {
  const { provider } = plan.target;
  return isCloudProvider(provider) && !extraAt(plan, provider) && givesSharedKey(plan, move);
}
