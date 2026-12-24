/**
 * A lost server that OpsCrew created (feature 105, T10502): its provider's list says whether it
 * still exists, also when it is switched off (`lost-state.ts` looks for it by its id too), and the
 * infrastructure state says what it left behind. Reads only, except for what {@link forgetServers}
 * and {@link forgetGivenUp} take out of OpsCrew's own state.
 */
import type { AppServer, ResourceChange } from "@opscrew/contracts";
import { exists, isUserFacingError, listText, OpsCrewError, tfstateFile } from "@opscrew/core";
import { type CloudProvider, type DeployPlan, isCloudProvider } from "@opscrew/plan-schema";
import { CLOUD_PROVIDERS, cloudProvider } from "@opscrew/providers";
import type { PhaseDeps } from "../context";
import { cancelTerm, destroyTexts, snapshotsOutlive } from "../destroy/texts";
import { vpsConnector } from "../providers";
import { checkProvider } from "../provision";
import { SHARED_EXTRA } from "../provision/servers";
import { readServerAddresses, serverWords } from "../shared";
import { reasonOf } from "../shared/errors";
import { type MoveSession, moveOf, useLayout } from "./session";
import { givenUpServers, sharedInRoot, sharedUnused } from "./shared-key";
import { providerWords } from "./texts";
import type { RetargetServices } from "./types";

/** The lost server's id at its provider, as the move recorded it when it started. */
export const lostServerId = async (deps: Pick<PhaseDeps, "paths">): Promise<string | undefined> =>
  (await readServerAddresses(deps.paths)).retarget?.fromId;

export { givenUpServers, sharedUnused } from "./shared-key";

/** What the provider says about the app's own server. */
export type ProviderAnswer =
  /** It lists the server, in whatever state. */
  | { kind: "listed"; how: string; hint: string }
  /** It lists no such server, only a cancelled one, or it can't list servers at all. No proof. */
  | {
      kind: "gone";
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
    /** Another server of the app than its own: its name at the provider. */
    server?: string | undefined;
    /** Which side of the move it is, in words. */
    side?: "old" | "new";
  },
): Promise<ProviderAnswer> {
  const { name, noun } = providerWords(provider);
  const app = lost.server ?? plan.app.name;
  const api = services.servers?.[provider] ?? vpsConnector(provider, deps).servers;
  if (api === undefined) {
    return {
      kind: "gone",
      line: `${name}: OpsCrew can't list its servers there.`,
    };
  }
  let found: AppServer[];
  try {
    const check = services.providers?.[provider];
    await checkProvider(deps, provider, check === undefined ? {} : { provider: check });
    found = await api.findAppServers(plan.app.name, [app]);
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      deps.redactor.redact(
        `OpsCrew could not ask ${name} whether your ${lost.side ?? "old"} ${noun} still exists, so it goes no further. ${reasonOf(error)} Nothing was changed.`,
      ),
      {
        hint: deps.redactor.redact(
          `${error.hint ?? "Try again in a few minutes."} If ${name} closed or blocked your account, OpsCrew can't manage what is left there: ask its support to open it again, or set the app up in a new environment at another provider (\`opscrew env add <name>\`) and put its data back from your own copies.`,
        ),
      },
    );
  }
  // Where a server's id is its name, the lost one's is the new one's too.
  const id = lost.byName === false && lost.id === app ? undefined : lost.id;
  const ours = found.filter(
    (server) => server.id === id || (lost.byName !== false && server.name === app),
  );
  const alive = ours.find((server) => server.cancelledUntil === undefined);
  if (alive !== undefined) {
    return {
      kind: "listed",
      how: `${name} still lists your ${noun} ${alive.name} (id ${alive.id}, ${alive.status}), and a ${noun} that is listed can be started again, also when it is switched off.`,
      hint: `${endItHint(provider)} If that ${noun} isn't this app's, give it another name there.`,
    };
  }
  const [cancelled] = ours;
  if (cancelled?.cancelledUntil !== undefined) {
    return {
      kind: "gone",
      id: cancelled.id,
      line: `${name}: your ${noun} ${cancelled.name} (id ${cancelled.id}) is cancelled and ends on ${cancelled.cancelledUntil.slice(0, 10)}.`,
    };
  }
  return {
    kind: "gone",
    line: `${name}: lists no ${noun} ${app} in the account or project of your token.`,
  };
}

/** What to do about a server that is still there, and how to give it up for good. */
export function endItHint(provider: CloudProvider): string {
  const { name, noun } = providerWords(provider);
  const keep = snapshotsOutlive(provider)
    ? `First take a snapshot of it there, or a backup, and check that deleting the ${noun} doesn't delete that too.`
    : `First copy off it what you still need: ${name} deletes a ${noun}'s snapshots and backups with it.`;
  const end = cancelTerm(provider) === undefined ? "delete" : "cancel";
  return `If it can still be started, start it in ${destroyTexts(provider).console}: then this move isn't needed. To give it up: ${keep} Then ${end} the ${noun} there and run the same command again.`;
}

/** A resource of a server module, as a plan or the state names it. */
export interface ModuleResource {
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

/** Takes the servers among `resources` out of OpsCrew's state: nothing changes at their provider. */
export async function forgetServers(
  session: MoveSession,
  resources: readonly ModuleResource[],
): Promise<void> {
  const servers = resources.filter(isServerResource).map(({ address }) => address);
  if (servers.length === 0) return;
  await session.engine.stateRemove(session.dir, servers, { env: session.env });
}

type GivenUpSession = Pick<MoveSession, "deps" | "plan" | "engine" | "env" | "dir">;

/** The server among `names` whose rest `change` deletes, none of which holds data. */
export const leftBy = (
  names: readonly string[],
  change: Pick<ResourceChange, "action" | "address" | "type">,
): string | undefined =>
  change.action === "delete" && isLeftoverResource(change)
    ? names.find((name) => change.address.startsWith(`module.server_${name}.`))
    : undefined;

/** The provider whose server module has every one of `resources`, when it is the only one. */
function providerOf(resources: readonly ModuleResource[]): CloudProvider | undefined {
  const types = resources.map(({ type }) => type).filter((type) => type !== "terraform_data");
  if (types.length === 0) return undefined;
  const all = CLOUD_PROVIDERS.map(({ id }) => id).filter(isCloudProvider);
  const found = all.filter((id) => {
    const known = moduleTypes(id);
    return types.every((type) => known.has(type));
  });
  return found.length === 1 ? found[0] : undefined;
}

/** True when the engine has `provider`'s credentials, without which it can delete nothing there. */
function hasToken({ env }: Pick<GivenUpSession, "env">, provider: CloudProvider): boolean {
  const { envVars, mode } = cloudProvider(provider).credentials;
  const set = envVars.filter((name) => (env[name] ?? "").trim() !== "");
  return mode === "all" ? set.length === envVars.length : set.length > 0;
}

/**
 * Before a move's plan: what OpsCrew's state still has of each server in {@link givenUpServers}. The
 * `opscrew provision` that deletes it can't run during a move, nor while the app's own server is
 * lost, so the move's plans meet it. With `keepLeftovers` its key, firewall and address stay, for
 * such a plan to delete by its own approval. Anything else, the server itself first of all, only
 * leaves the state: nobody may have proven that it is gone, and it may hold data. Without
 * `keepLeftovers`, or without its provider's token, all of it does, and so does the key such
 * servers shared in the root ({@link sharedUnused}). The user reads what to delete.
 */
export async function forgetGivenUp(
  session: GivenUpSession,
  keepLeftovers: boolean,
): Promise<void> {
  const { deps } = session;
  const names = await givenUpServers(session);
  for (const name of names) {
    const held = await moduleResources(session, `module.server_${name}.`);
    const provider = providerOf(held);
    const token = provider === undefined || hasToken(session, provider);
    const rest = held.filter((each) => !(keepLeftovers && token && isLeftoverResource(each)));
    if (rest.length === 0) continue;
    await session.engine.stateRemove(
      session.dir,
      rest.map(({ address }) => address),
      { env: session.env },
    );
    // Some providers' servers are a built-in resource, whose type says nothing.
    const types = rest.flatMap((each) =>
      each.type !== "terraform_data" ? [each.type] : isServerResource(each) ? ["server"] : [],
    );
    if (types.length === 0) continue;
    const what = listText([...new Set(types)]);
    await deps.audit.append({
      kind: "phase",
      actor: "opscrew",
      phase: "retarget",
      action: "forget a server given up",
      target: `${session.plan.app.name} ${serverWords(name)}`,
      detail: `left OpsCrew's infrastructure state, deleted nowhere: ${what}`,
    });
    const where =
      provider === undefined ? "its provider's console" : destroyTexts(provider).console;
    deps.reporter.warn(
      `You gave server ${name} up, so its ${what} left OpsCrew's records, and OpsCrew deleted nothing of it. Look in ${where}: if any of it is still there and you don't need it, delete it there, as it can cost money.`,
    );
  }
  if (names.length > 0) await forgetShared(session, keepLeftovers, names);
}

/** The same for the key the servers `names` shared in the root ({@link sharedUnused}). */
async function forgetShared(
  session: GivenUpSession,
  keepLeftovers: boolean,
  names: readonly string[],
): Promise<void> {
  const { deps } = session;
  const unused = sharedUnused(session.plan);
  const held = (await sharedInRoot(session)).filter((address) => unused.has(address));
  for (const provider of new Set(held.map((address) => SHARED_EXTRA.get(address)))) {
    if (provider === undefined || (keepLeftovers && hasToken(session, provider))) continue;
    const rest = held.filter((address) => SHARED_EXTRA.get(address) === provider);
    await session.engine.stateRemove(session.dir, rest, { env: session.env });
    const what = listText(rest.map((address) => address.split(".")[0] as string));
    await deps.audit.append({
      kind: "phase",
      actor: "opscrew",
      phase: "retarget",
      action: "forget the key of servers given up",
      target: `${session.plan.app.name} ${listText(names.map(serverWords))}`,
      detail: `left OpsCrew's infrastructure state, deleted nowhere: ${what}`,
    });
    deps.reporter.warn(
      `Only servers you gave up (${listText(names)}) used the app's ${what} at ${providerWords(provider).name}, so ${rest.length === 1 ? "it" : "they"} left OpsCrew's records, and OpsCrew deleted nothing there. Look in ${destroyTexts(provider).console}, and if you don't need ${rest.length === 1 ? "it, delete it there" : "them, delete them there"}. A server OpsCrew makes there later can't have the same key while it stays.`,
    );
  }
}

/**
 * `--finish --server-lost app` of an ordinary move whose old server was cancelled at its provider,
 * or isn't proven deleted there: the server itself leaves OpsCrew's state, so that the removal
 * neither cancels it a second time nor deletes it.
 */
export async function forgetOldServer(session: MoveSession): Promise<void> {
  await useLayout(session, "switched");
  await forgetServers(session, await moduleResources(session, OLD_MODULE));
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
    await forgetServers(session, rest);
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
