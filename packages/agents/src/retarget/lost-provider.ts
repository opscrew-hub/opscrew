/**
 * A lost server that OpsCrew created (feature 105, T10502): its provider's list says whether it
 * still exists, also when it is switched off, and the infrastructure state says what it left
 * behind. Reads only, except for what {@link forgetInState} takes out of OpsCrew's own state.
 */
import type { AppServer } from "@opscrew/contracts";
import { exists, isUserFacingError, OpsCrewError, tfstateFile } from "@opscrew/core";
import { type CloudProvider, type DeployPlan, isCloudProvider } from "@opscrew/plan-schema";
import { CLOUD_PROVIDERS, cloudProvider } from "@opscrew/providers";
import type { PhaseDeps } from "../context";
import { cancelTerm, destroyTexts, snapshotsOutlive } from "../destroy/texts";
import { vpsConnector } from "../providers";
import { checkProvider } from "../provision";
import { readServerAddresses } from "../shared";
import { reasonOf } from "../shared/errors";
import { type MoveSession, moveOf, useLayout } from "./session";
import { providerWords } from "./texts";
import type { RetargetServices } from "./types";

/** The lost server's id at its provider, as the move recorded it when it started. */
export const lostServerId = async (deps: Pick<PhaseDeps, "paths">): Promise<string | undefined> =>
  (await readServerAddresses(deps.paths)).retarget?.fromId;

/** What the provider says about the app's own server. */
export type ProviderAnswer =
  /** It lists the server, in whatever state. */
  | { kind: "listed"; how: string; hint: string }
  /** It lists no such server, only a cancelled one, or it can't list servers at all. */
  | {
      kind: "gone";
      proof: "deleted" | "silent";
      line: string;
      /** The cancelled server's id. */
      id?: string;
    };

/**
 * Asks `provider` for the app's own server: the one with the app's name, or with the `id` in the
 * infrastructure state when the move started, also when someone renamed it. A provider that lists it says it
 * exists, whatever its state: a server that is off can come back.
 * @throws OpsCrewError `PHASE_PRECONDITION` when the provider can't be asked.
 */
export async function askProvider(
  deps: PhaseDeps,
  plan: DeployPlan,
  provider: CloudProvider,
  services: Pick<RetargetServices, "providers" | "servers">,
  lost: {
    id: string | undefined;
    /** False once the move made a new server of that name there: only the id is the lost one's. */
    byName?: boolean | undefined;
  },
): Promise<ProviderAnswer> {
  const { name, noun } = providerWords(provider);
  const { console } = destroyTexts(provider);
  const app = plan.app.name;
  const api = services.servers?.[provider] ?? vpsConnector(provider, deps).servers;
  if (api === undefined) {
    return {
      kind: "gone",
      proof: "silent",
      line: `${name}: OpsCrew can't list its servers there, so only silence says that yours is gone.`,
    };
  }
  let found: AppServer[];
  try {
    const check = services.providers?.[provider];
    await checkProvider(deps, provider, check === undefined ? {} : { provider: check });
    found = await api.findAppServers(app, [app]);
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      deps.redactor.redact(
        `OpsCrew could not ask ${name} whether your old ${noun} still exists, so it goes no further. ${reasonOf(error)} Nothing was changed.`,
      ),
      {
        hint: deps.redactor.redact(
          `${error.hint ?? "Try again in a few minutes."} If ${name} closed or blocked your account, OpsCrew can't manage what is left there: ask its support to open it again, or set the app up in a new environment at another provider (\`opscrew env add <name>\`) and put its data back from your own copies.`,
        ),
      },
    );
  }
  const ours = found.filter(
    (server) => server.id === lost.id || (lost.byName !== false && server.name === app),
  );
  const alive = ours.find((server) => server.cancelledUntil === undefined);
  if (alive !== undefined) {
    const keep = snapshotsOutlive(provider)
      ? `First take a snapshot of it there, or a backup, and check that deleting the ${noun} doesn't delete that too.`
      : `First copy off it what you still need: ${name} deletes a ${noun}'s snapshots and backups with it.`;
    const end = cancelTerm(provider) === undefined ? "delete" : "cancel";
    return {
      kind: "listed",
      how: `${name} still lists your ${noun} ${alive.name} (id ${alive.id}, ${alive.status}), and a ${noun} that is listed can be started again, also when it is switched off.`,
      hint: `If it can still be started, start it in ${console}: then this move isn't needed. To give it up: ${keep} Then ${end} the ${noun} there and run the same command again. If that ${noun} isn't this app's, give it another name there.`,
    };
  }
  const [cancelled] = ours;
  if (cancelled?.cancelledUntil !== undefined) {
    return {
      kind: "gone",
      proof: "silent",
      id: cancelled.id,
      line: `${name}: your ${noun} ${cancelled.name} (id ${cancelled.id}) is cancelled and ends on ${cancelled.cancelledUntil.slice(0, 10)}.`,
    };
  }
  return {
    kind: "gone",
    proof: "deleted",
    line: `${name}: lists no ${noun} ${app} in the account or project of your token, so it is deleted.`,
  };
}

/** A resource of a server module, as a plan or the state names it. */
interface ModuleResource {
  /** Its address, `module.server.<type>.<name>`. */
  address: string;
  type: string;
}

/** Whether a resource is the server of a provider that names it `spec`: a type, or `<type>.<name>`. */
const isServerBy = (spec: string, { address, type }: ModuleResource): boolean =>
  spec === type || address.replace(/\[[^\]]*\]$/, "").endsWith(`.${spec}`);

/** What a server leaves at its provider besides itself, of which nothing holds data. */
const LEFTOVER =
  /^(?:terraform_data|[a-z\d_]+_(?:ssh_key|firewall|firewall_group|security_group|ip|ipblock|lan|tag|tag_assignment|secret))$/;
const APP_MODULE = "module.server.";
/** The old server's module while an ordinary move runs. */
const OLD_MODULE = "module.server_previous.";

/** True for a resource that is a server at some provider. */
export const isServerResource = (resource: ModuleResource): boolean =>
  CLOUD_PROVIDERS.some(({ terraform }) => isServerBy(terraform.serverResourceType, resource));

/** True for the server of `provider`'s own module. */
export const isServerOf = (provider: CloudProvider, resource: ModuleResource): boolean =>
  isServerBy(cloudProvider(provider).terraform.serverResourceType, resource);

/** True for what a plan without the lost server may delete: no server, volume or snapshot. */
export const isLeftoverResource = (resource: ModuleResource): boolean =>
  !isServerResource(resource) && LEFTOVER.test(resource.type);

/** The resources of the app's own server module in the infrastructure state. */
export const appResources = (
  session: Pick<MoveSession, "deps" | "engine" | "env">,
): Promise<ModuleResource[]> => moduleResources(session, APP_MODULE);

async function moduleResources(
  session: Pick<MoveSession, "deps" | "engine" | "env">,
  module: string,
): Promise<ModuleResource[]> {
  // An app without managed DNS or other servers has no infrastructure state yet.
  const state = tfstateFile(session.deps.paths);
  if (!(await exists(state))) return [];
  const addresses = await session.engine.stateResources(state, { env: session.env });
  return addresses.flatMap((address) =>
    address.startsWith(module)
      ? [{ address, type: address.slice(module.length).split(".")[0] as string }]
      : [],
  );
}

/** The types of the resources in `provider`'s server module. */
function moduleTypes(provider: CloudProvider): Set<string> {
  const files = Object.values(cloudProvider(provider).terraform.module.files);
  return new Set(
    files.flatMap((text) => [...text.matchAll(/^resource "(\w+)"/gm)].map((m) => m[1] as string)),
  );
}

/**
 * Whether the move's new server exists at its provider: in the state, also when the apply that made
 * it stopped part way. Its key or firewall alone is no server. On the lost server's own provider
 * the state can't tell the two apart, so the provider's list does: any other server than the lost
 * one that has the app's name.
 */
export async function newServerMade(
  session: MoveSession,
  provider: CloudProvider,
): Promise<boolean> {
  const { deps, plan, services } = session;
  const inState = (await appResources(session)).some((each) => isServerOf(provider, each));
  if (!inState || moveOf(session).from.target.provider !== provider) return inState;
  const api = services.servers?.[provider] ?? vpsConnector(provider, deps).servers;
  if (api === undefined) return false;
  const lost = await lostServerId(deps);
  return (await api.findAppServers(plan.app.name, [plan.app.name])).some(
    (server) =>
      server.name === plan.app.name && server.id !== lost && server.cancelledUntil === undefined,
  );
}

/** Takes the lost server itself out of OpsCrew's state: nothing changes at its provider. */
async function forgetServer(
  session: MoveSession,
  resources: readonly ModuleResource[],
): Promise<void> {
  const servers = resources.filter(isServerResource).map(({ address }) => address);
  if (servers.length === 0) return;
  await session.engine.stateRemove(session.dir, servers, { env: session.env });
}

/**
 * `--finish --server-lost app` of an ordinary move whose old server was cancelled at its provider:
 * the server itself leaves OpsCrew's state, so that the removal doesn't cancel it a second time.
 */
export async function forgetOldServer(session: MoveSession): Promise<void> {
  await useLayout(session, "switched");
  await forgetServer(session, await moduleResources(session, OLD_MODULE));
}

/**
 * Right before the plan that creates the new server: the lost one leaves OpsCrew's state, so that
 * the plan neither changes nor cancels it. The plan's own look at the provider doesn't do that for a
 * server that was only cancelled, nor for one its connector made, not a Terraform provider.
 */
export async function forgetLost(session: MoveSession): Promise<void> {
  await forgetServer(session, await appResources(session));
}

/**
 * `--abort` before the new server exists, off a lost server OpsCrew created: whether an apply that
 * stopped part way left something of the new one (a key, a firewall) which the abort's removal can
 * delete, with what is left of the lost one. When the state holds more than that, or the provider
 * lists the old server again, only OpsCrew's state forgets those, and the user is told what to
 * delete by hand.
 */
export async function abortLeftovers(session: MoveSession): Promise<boolean> {
  const { deps, plan, services } = session;
  const from = moveOf(session).from.target.provider;
  const to = plan.target.provider;
  if (!isCloudProvider(from) || !isCloudProvider(to) || from === to) return false;
  const old = moduleTypes(from);
  const fresh = moduleTypes(to);
  const resources = await appResources(session);
  const strays = resources.filter(({ type }) => fresh.has(type) && !old.has(type));
  if (strays.length === 0) return false;
  const rest = resources.filter((each) => !strays.includes(each));
  const lost = await askProvider(deps, plan, from, services, { id: await lostServerId(deps) });
  // The state changes below need the root initialised for both providers.
  await useLayout(session, "abort-remove");
  if (lost.kind === "gone" && [...rest, ...strays].every(isLeftover)) {
    await forgetServer(session, rest);
    return true;
  }
  const { name } = providerWords(to);
  await session.engine.stateRemove(
    session.dir,
    strays.map(({ address }) => address),
    { env: session.env },
  );
  deps.reporter.warn(
    `A run that stopped part way had already made something at ${name} for the new server, and OpsCrew leaves it there: ${strays.map(({ type }) => type).join(", ")}, named after ${plan.app.name}. Delete it in ${destroyTexts(to).console}, before you move there again.`,
  );
  return false;
}

/** The lost server itself, or what it left: the abort's removal finds no more than these. */
const isLeftover = (resource: ModuleResource): boolean =>
  isServerResource(resource) || isLeftoverResource(resource);
