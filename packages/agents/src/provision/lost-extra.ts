/**
 * `opscrew provision --server-lost <name>` (feature 105, plan 4.3): another server of the app than
 * its own is gone for good. Provision would go on waiting for it, or log in to take the app off it.
 * The user first takes it out of the plan; then this command asks whether it is really gone, lets
 * the user type its name, and OpsCrew forgets it. The next `opscrew provision` does the rest by its
 * own approvals: the other servers and the workflow drop it, and what it left at its provider goes.
 *
 * Nothing at a provider changes here, and no data is given up: a server a service with data runs on
 * by the plan is refused, with the way that keeps the data. It also works while `opscrew retarget`
 * or `opscrew cloudflare move` is under way, which wait for such a server too.
 */
import { join } from "node:path";
import {
  canonicalJson,
  exists,
  listText,
  OpsCrewError,
  sha256Hex,
  tfstateFile,
  toPosixRelative,
  upperFirst,
} from "@opscrew/core";
import {
  APP_SERVER,
  type CloudProvider,
  type DeployPlan,
  isCloudProvider,
  type PlanService,
  readArtifact,
} from "@opscrew/plan-schema";
import { CLOUD_PROVIDERS } from "@opscrew/providers";
import type { PhaseDeps } from "../context";
import { readStorageServers, type StorageServerEntry } from "../design/storage-server";
import { destroyTexts } from "../destroy/texts";
import { commandFlags } from "../environments/choice";
import { clearByHand, lookById, notLost, requireConfirmOff, rotationText } from "../retarget/lost";
import { askOldSide, type LostAnswer } from "../retarget/lost-check";
import { askProvider, isServerOf } from "../retarget/lost-provider";
import {
  EXTRA_LOST_TITLE,
  LOST_FLAG,
  NOTHING,
  putCopyBack,
  refused,
} from "../retarget/lost-refusals";
import type { StateEngine } from "../retarget/lost-state";
import { reinit } from "../retarget/session";
import { RUN_COMMAND } from "../retarget/texts";
import type { RetargetServices } from "../retarget/types";
import { projectEngine, readServerAddresses, serverWords, updateServerAddresses } from "../shared";
import { rootVariables } from "../shared/root-variables";
import type { ServerAddresses } from "../shared/server-record";
import { cloudServerName } from "../shared/servers";
import { typedApprovalRefused } from "../snapshot/restore-checks";
import type { ProvisionOptions } from "./types";

type StorageServerKind = StorageServerEntry["kind"];

/** Three tries over about a minute before silence counts. */
const TRIES = 3;

export interface GiveUpServerOptions extends Pick<ProvisionOptions, "engine"> {
  /** `--server-lost <name>`. */
  name: string;
  /** `--confirm-off <name>`: a machine OpsCrew can't place isn't that server. */
  confirmOff?: string | undefined;
  services?: Pick<RetargetServices, "engine" | "providers" | "servers" | "lostProbe" | "sleep">;
}

/** The server given up, as the records on this computer know it. */
interface LostServer {
  name: string;
  /** The provider OpsCrew created it at, by its state; none for one the user owns. */
  provider: CloudProvider | undefined;
}

/**
 * Asks whether the server is gone, and forgets it after an approval bound to the hash of all it
 * says, with its name typed.
 * @throws OpsCrewError `INVALID_INPUT` for a server OpsCrew doesn't know; `PHASE_PRECONDITION`, with
 * nothing changed, while the plan still names it, it answers, or OpsCrew can't tell;
 * `APPROVAL_REFUSED`.
 */
export async function giveUpExtraServer(
  deps: PhaseDeps,
  options: GiveUpServerOptions,
): Promise<void> {
  const plan = await readArtifact("plan", deps.paths.files.plan);
  const { root, environment, app } = deps.paths;
  const flags = await commandFlags(root, environment, app);
  const { name, confirmOff } = options;
  const command = `opscrew provision --server-lost ${name}${flags}`;
  if (name === APP_SERVER) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `--server-lost ${APP_SERVER}: that is the app's own server, and provision can't replace it. ${NOTHING}`,
      { hint: `Run \`${RUN_COMMAND} --to <target> ${LOST_FLAG}${flags}\`.` },
    );
  }
  requireConfirmOff(confirmOff, true, name);
  const record = await readServerAddresses(deps.paths);
  const lost = await knownServer(deps, plan, record, options);
  if (lost === "given up") {
    deps.reporter.info(
      `Server ${name} is given up already. Run \`opscrew provision${flags}\`: it removes what is left of it.`,
    );
    sayAppToo(deps, plan, flags);
    return;
  }
  requireNoData(plan, lost, flags);
  const storage = await storageKind(deps, plan, name);
  if (storage !== undefined) throw storageServerLost(lost, storage, flags);
  requireOutOfPlan(plan, name, { file: toPosixRelative(root, deps.paths.files.plan), flags });

  const words = serverWords(name);
  deps.reporter.step(
    `Asking whether ${words} still exists (up to about a minute; it changes nothing)`,
  );
  const answer = await ask(deps, plan, lost, record, options);
  if (answer.kind !== "lost") {
    const alive = `If it still runs, or can be started again, \`opscrew provision${flags}\` takes the app off it without this flag. To give it up with what is on it, ${lost.provider === undefined ? "switch it off for good" : `delete it in ${destroyTexts(lost.provider).console}`} first, then run the same command again.`;
    throw notLost(words, answer, NOTHING, answer.kind === "answers" ? alive : answer.hint, name);
  }
  await approve(deps, plan, lost, answer, command);
  await updateServerAddresses(deps.paths, ({ servers, ownServers, lostServers, ...rest }) => {
    const { [name]: _address, ...otherServers } = servers ?? {};
    const { [name]: _login, ...otherLogins } = ownServers ?? {};
    const given = [
      ...(lostServers ?? []).filter((each) => each !== name),
      ...(lost.provider === undefined ? [] : [name]),
    ];
    return {
      ...rest,
      ...(Object.keys(otherServers).length > 0 ? { servers: otherServers } : {}),
      ...(Object.keys(otherLogins).length > 0 ? { ownServers: otherLogins } : {}),
      ...(given.length > 0 ? { lostServers: given } : {}),
    };
  });
  await deps.audit.append({
    kind: "remote-exec",
    action: "server lost",
    actor: "opscrew",
    phase: "provision",
    target: `${plan.app.name} ${words}`,
    decision: "approved",
    detail: answer.lines.join(" "),
  });
  deps.reporter.success(`OpsCrew gave ${words} up and no longer asks it anything.`);
  for (const line of rotationText(plan, flags)) deps.reporter.info(line);
  sayAppToo(deps, plan, flags);
}

/**
 * What is next when the app's own server is lost too: provision, which would take what this server
 * left out of the state, needs that one. A move already under way goes on with its own command.
 */
function sayAppToo(deps: PhaseDeps, plan: DeployPlan, flags: string): void {
  if (plan.retarget !== undefined) return;
  deps.reporter.info(
    `If the app's own server is lost too, run \`${RUN_COMMAND} --to <target> ${LOST_FLAG}${flags}\` next, not \`opscrew provision${flags}\`, which needs that server. It also removes what this one left.`,
  );
}

/** The server by the login or the infrastructure state this computer has of it. */
async function knownServer(
  deps: PhaseDeps,
  plan: DeployPlan,
  record: ServerAddresses,
  options: GiveUpServerOptions,
): Promise<LostServer | "given up"> {
  const { name } = options;
  if (record.lostServers?.includes(name)) return "given up";
  if (record.ownServers?.[name] !== undefined) return { name, provider: undefined };
  const state = tfstateFile(deps.paths);
  if (await exists(state)) {
    const { engine, env } = await stateEngine(deps, plan, options);
    const module = `module.server_${name}.`;
    const held = (await engine.stateResources(state, { env })).flatMap((address) =>
      address.startsWith(module)
        ? [{ address, type: address.slice(module.length).split(".")[0] as string }]
        : [],
    );
    const at = CLOUD_PROVIDERS.map(({ id }) => id)
      .filter(isCloudProvider)
      .find((id) => held.some((each) => isServerOf(id, each)));
    if (at !== undefined) return { name, provider: at };
  }
  // Its address alone, without its place in the state: only asking there is left.
  if (record.servers?.[name] !== undefined) return { name, provider: undefined };
  const known = Object.keys({ ...record.servers, ...record.ownServers });
  throw new OpsCrewError(
    "INVALID_INPUT",
    `--server-lost ${name}: OpsCrew's records on this computer have no such server of ${plan.app.name}. ${NOTHING}`,
    {
      hint: `${known.length === 0 ? "They have none beside the app's own." : `They have ${listText(known)}.`} Run the command on the computer that ran the last \`opscrew provision\`.`,
    },
  );
}

/** The engine on the state as the last provision left it, for reads only. */
async function stateEngine(
  deps: PhaseDeps,
  plan: DeployPlan,
  { engine: preference, services }: GiveUpServerOptions,
): Promise<StateEngine> {
  const setup = await projectEngine(deps, plan, {
    ...(preference === undefined ? {} : { preference }),
    services: { engine: services?.engine },
    passphrase: { requiredBy: "opscrew provision" },
  });
  await rootVariables(deps, plan, setup, "opscrew provision");
  const { engine, env } = setup;
  const dir = join(deps.paths.root, plan.infra.dir);
  return { engine, env, dir, prepare: () => reinit({ deps, engine, env, dir }) };
}

/** Where `service` runs by the last deploy, else by the plan. */
const runsOn = (plan: DeployPlan, service: PlanService): string =>
  plan.deployment.placement?.[service.name] ?? service.server ?? APP_SERVER;

/** How another machine takes the lost server's place in the plan. */
const anew = ({ name, provider }: LostServer, flags: string): string =>
  provider === undefined
    ? `Set up another machine, remove ownServers.${name} from .opscrew/server.json, and run \`opscrew design${flags}\`, which asks for its address and login`
    : `Delete the server in ${destroyTexts(provider).console} if it is still listed there`;

/** What the server stores when it is a storage server, by the plan or, once out of it, the record. */
async function storageKind(
  deps: PhaseDeps,
  plan: DeployPlan,
  name: string,
): Promise<StorageServerKind | undefined> {
  const planned = (plan.servers ?? []).find((server) => server.name === name)?.storage?.kind;
  return planned ?? (await readStorageServers(deps.paths))?.servers[name]?.kind;
}

/** The refusal for a storage server: forgetting it would lose the app's private files unsaid. */
function storageServerLost(lost: LostServer, kind: StorageServerKind, flags: string): OpsCrewError {
  const { name } = lost;
  const only = kind === "sftp-links" ? ` --only ${name}` : "";
  return refused(
    `${upperFirst(serverWords(name))} is the app's storage server: the app's private files were on it, so OpsCrew doesn't take it out. Without it they are lost, unless a copy of them was kept off that server.`,
    `Put a new server in its place, under the same name. ${anew(lost, flags)}. Leave ${name} in the plan as it was (put it back if you took it out), run \`opscrew provision${flags}\`, and deploy. Then \`opscrew restore <id> --from offsite --key-file <file>${only}${flags}\` brings the files back from a copy kept off the server; \`opscrew snapshot list${flags}\` names the copies.`,
  );
}

/** Stops while a service with data runs on the server: forgetting it would start that one empty. */
function requireNoData(plan: DeployPlan, { name, provider }: LostServer, flags: string): void {
  const there = plan.services.filter(
    (service) => service.enabled && (service.server === name || runsOn(plan, service) === name),
  );
  if (there.length === 0) return;
  const parts = listText(there.map((service) => service.name));
  const promoted = there.find(({ replica }) => replica !== undefined && replica.server !== name);
  if (promoted?.replica !== undefined) {
    throw refused(
      `${upperFirst(serverWords(name))} ran ${parts}, and ${promoted.name} has a standby on ${serverWords(promoted.replica.server)} with its data.`,
      `Run \`opscrew db promote ${promoted.name}${flags}\` first: the app goes on with that copy. Then take \`replica\` out of ${promoted.name} and ${name} out of the plan, and run the same command again.`,
    );
  }
  throw refused(
    `${upperFirst(serverWords(name))} ran ${parts}, with ${there.length === 1 ? "its" : "their"} data, so OpsCrew doesn't take it out: ${there.length === 1 ? "it" : "they"} would start empty elsewhere.`,
    `Put a new server in its place, under the same name. ${anew({ name, provider }, flags)}. Leave ${name} in the plan as it was, run \`opscrew provision${flags}\`, and deploy. Then ${putCopyBack(plan, flags)}; \`opscrew snapshot list${flags}\` names the copies.`,
  );
}

/** The fields that name a server by itself, and those that list names of servers. */
const NAMES = new Set(["server", "from", "to"]);
const LISTS = new Set(["servers", "statelessCopies"]);

/** Every place in the plan that names the server, as a user finds it in the file. */
export function placesOf(plan: DeployPlan, name: string): string[] {
  const { deployment: _record, approvals: _approvals, ...wanted } = plan;
  const places: string[] = [];
  const walk = (value: unknown, path: string, key: string): void => {
    if (Array.isArray(value)) {
      for (const [index, each] of value.entries()) {
        const label =
          typeof each === "object" && each !== null && "name" in each ? String(each.name) : index;
        if (typeof each !== "string") walk(each, `${path}[${label}]`, key);
        else if (each === name && LISTS.has(key)) places.push(path);
      }
      return;
    }
    if (typeof value !== "object" || value === null) return;
    // The server's own entry, and its place in the private network: nothing in them says more.
    if (["servers", "members", "nodes"].includes(key) && "name" in value && value.name === name) {
      places.push(path);
      return;
    }
    for (const [field, each] of Object.entries(value)) {
      // Another environment's server, which may have the same name there.
      if (field === "owner") continue;
      const at = path === "" ? field : `${path}.${field}`;
      if (each === name && NAMES.has(field)) places.push(at);
      else walk(each, at, field);
    }
  };
  walk(wanted, "", "");
  return places;
}

function requireOutOfPlan(
  plan: DeployPlan,
  name: string,
  { file, flags }: { file: string; flags: string },
): void {
  const places = placesOf(plan, name);
  if (places.length === 0) return;
  const standbys = plan.services.filter(({ replica }) => replica?.server === name);
  const standby =
    standbys.length === 0
      ? ""
      : ` For ${listText(standbys.map((service) => service.name))}, take the whole \`replica\` out: ${standbys.length === 1 ? "its standby was" : "their standbys were"} there. You can put it back with another server afterwards.`;
  throw refused(
    `${file} still names ${serverWords(name)}: ${listText(places)}.`,
    `Take it out there.${standby} Run \`opscrew design${flags}\`, then the same command again.`,
  );
}

/** Asks the server's provider, by name and by id, and then where it answered. Changes nothing. */
async function ask(
  deps: PhaseDeps,
  plan: DeployPlan,
  { name, provider }: LostServer,
  record: ServerAddresses,
  options: GiveUpServerOptions,
): Promise<LostAnswer> {
  const { services = {} } = options;
  const confirmedOff = options.confirmOff !== undefined;
  const lines: string[] = [];
  if (provider !== undefined) {
    const listed = await askProvider(deps, plan, provider, services, {
      id: undefined,
      server: cloudServerName(plan, name),
    });
    if (listed.kind === "listed") return { ...listed, kind: "answers" };
    const seen = await lookById(deps, provider, () => stateEngine(deps, plan, options), {
      confirmedOff,
      extra: name,
    });
    if (seen.kind !== "lost") return seen;
    lines.push(listed.line, ...seen.lines);
    // Its address may be someone else's by now.
    if (seen.proof === "deleted") return { ...seen, lines };
  }
  const address = record.servers?.[name];
  const own = record.ownServers?.[name];
  if (address === undefined && own === undefined) {
    if (!confirmedOff) {
      return {
        kind: "unclear",
        why: "This computer doesn't know its address, so OpsCrew can't ask it.",
        hint: `Look in your provider's console. When that server is gone there, run the same command again with \`--confirm-off ${name}\`.`,
      };
    }
    lines.push(
      `This computer doesn't know its address. You say that it is gone (--confirm-off ${name}).`,
    );
    return { kind: "lost", proof: "silent", lines };
  }
  const answer = await askOldSide({
    deps,
    services,
    plan,
    target: plan.target,
    address,
    own,
    domain: false,
    tries: TRIES,
    confirmedOff,
    extra: name,
  });
  if (answer.kind !== "lost") return answer;
  lines.push(...answer.lines);
  if (plan.network?.publicSsh === false) {
    // It answers SSH on the private network alone, which this plan no longer leads to.
    if (!confirmedOff) {
      return {
        kind: "unclear",
        why: "Public SSH is closed on your servers, so a server that still runs wouldn't answer either.",
        hint: `Look in your provider's console, or at the machine. When it is gone for good, run the same command again with \`--confirm-off ${name}\`.`,
      };
    }
    lines.push(
      `Public SSH is closed on your servers, so its silence says little. You say that it is gone (--confirm-off ${name}).`,
    );
  }
  return { ...answer, lines };
}

/** What the server can still do if it ever starts again, with the commands that clear it. */
function comesBack(plan: DeployPlan, name: string): string[] {
  return [
    `If ${serverWords(name)} is ever switched on again, what ran there starts again too: it can send mail and run jobs, and it still has the app's passwords. Keep it off, or wipe it. To clear it by hand, run these commands on it before it gets network access:`,
    ...clearByHand(plan, plan.target).map((line) => `  ${line}`),
  ];
}

/** The one approval, bound to the hash of all it says, with the server's name typed. */
async function approve(
  deps: PhaseDeps,
  plan: DeployPlan,
  { name, provider }: LostServer,
  answer: Extract<LostAnswer, { kind: "lost" }>,
  command: string,
): Promise<void> {
  const words = serverWords(name);
  const details = [
    `${upperFirst(words)} is given up. What OpsCrew asked, and what answered:`,
    ...answer.lines.map((line) => `  - ${line}`),
    "",
    "OpsCrew forgets how to reach it and takes nothing off it any more. This deletes nothing.",
    provider === undefined
      ? "The next `opscrew provision` takes it out of the private network and the deploy workflow."
      : `The next \`opscrew provision\` takes it out of the private network and the deploy workflow, and shows a plan that deletes what it left at ${destroyTexts(provider).console}: its key or firewall, and the server itself if it is still there.`,
    ...(answer.proof === "deleted" ? [] : comesBack(plan, name)),
  ].join("\n");
  const hash = sha256Hex(canonicalJson({ app: plan.app.name, server: name, details }));
  const approval = await deps.approvals.request({
    kind: "remote-exec",
    title: `${EXTRA_LOST_TITLE} go on without ${words}`,
    details,
    planHash: hash,
    allowDestroy: true,
    confirmPhrase: name,
  });
  if (!approval.approved) {
    throw typedApprovalRefused(
      `${upperFirst(words)} was not given up`,
      approval.reason,
      command,
      name,
      hash,
    );
  }
}
