/**
 * The app's copies on other servers and a move (feature 100, decision 11). A move's window stops
 * the app on its own server only, so a web copy or a worker on another server would keep writing
 * while the data is copied, and those writes would be lost. So a server's move (`retarget`), a
 * service's move and the bucket's window of a move to another Cloudflare account refuse while the
 * plan has such copies ({@link requireNoCopiesElsewhere}), and again at the window while one still
 * runs ({@link requireCopiesStopped}), but for those the autoscaler runs where the window stops them
 * itself (a Cloudflare move's, under its hold): a plan already scaled back may not be deployed yet. A server
 * taken out of the plan that provision has not removed yet stops a move too
 * ({@link requireNoRemovedServers}), since OpsCrew can't look at it without its place in the plan.
 */
import { listText, OpsCrewError, toPosixRelative } from "@opscrew/core";
import { appDir } from "@opscrew/iac-templates";
import {
  appCopies,
  appCopyServers,
  createdCopies,
  type DeployPlan,
  ghcrImageFor,
  hasRemoteAppCopies,
  isServerlessTarget,
  poolerName,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { removedOwnServers } from "../provision/servers";
import type { ProvisionServices } from "../provision/types";
import {
  githubCoordinates,
  ON_DEMAND_FIELDS,
  readServerAddresses,
  requireGitRepo,
  requireNoCreatedCopies,
  requireNoLeftPool,
  serverWords,
} from "../shared";
import { poolRecordFile } from "../shared/pool-record";
import { extraServers } from "../shared/servers";
import { confirmedContainers, moveShell, type RunningContainer } from "./shells";

/** How a refusal names the move. */
export interface MoveWords {
  /** The move as the subject of a sentence: `a move to another server`. */
  what: string;
  /** The command to run again once the app runs on one server only. */
  again: string;
  /** What is true after the refusal, as a sentence (default: `Nothing was changed.`). */
  ending?: string;
  /**
   * For a move in progress that provision waits for: the command that undoes it, and the one that
   * starts it again after that.
   */
  abort?: { command: string; restart: string };
}

/** How the look at a move's window names the move ({@link runningCopies}). */
export interface WindowWords extends Pick<MoveWords, "again" | "abort"> {
  /** Provision waits for this move, and it can't be undone any more. */
  noWayBack?: boolean;
  /** The window stops the copies the autoscaler runs ({@link scaledCopies}) itself, later. */
  stopsScaled?: boolean;
  /** The app's own server is given up: no window stops anything, and no deploy follows. */
  serverLost?: boolean;
}

/** What is true when a window is refused before it stops anything. */
const NO_WINDOW = "OpsCrew did not start the maintenance window, and the app keeps running.";
const endingOf = (words: WindowWords): string =>
  words.serverLost === true ? "OpsCrew copied nothing." : NO_WINDOW;

/** The commands that make OpsCrew forget `servers`, each once it is gone for good. */
const giveUp = (servers: readonly string[], flags: string): string =>
  listText(servers.map((name) => `\`opscrew provision --server-lost ${name}${flags}\``));

/** The flags, the plan's file and the file of the servers made on demand, as hints name them. */
async function placeOf(
  deps: Pick<PhaseDeps, "paths">,
): Promise<{ flags: string; file: string; poolFile: string }> {
  const { root, environment, app, files } = deps.paths;
  return {
    flags: await commandFlags(root, environment, app),
    file: toPosixRelative(root, files.plan),
    poolFile: toPosixRelative(root, poolRecordFile(deps.paths)),
  };
}

/**
 * How to go on with a pool that left the plan while a move is in progress: provision deletes its
 * servers, but it waits for the move. Undefined when nothing keeps provision from it.
 */
function leftPoolHint({ again, abort, noWayBack }: WindowWords) {
  if (noWayBack === true) {
    return (provision: string, file: string, place: string) =>
      `\`${provision}\` waits for this move, so it can't delete them now. No move starts with such servers, so OpsCrew's record of them came later. Look in the provider's console: once the pool's ${place} has no server, address or disk, delete ${file}. Then run \`${again}\` again.`;
  }
  if (abort === undefined) return undefined;
  return (provision: string) =>
    `Run \`${abort.command}\` first (\`${provision}\` waits for the move in progress), then \`${provision}\`: it deletes them at the provider. Then run \`${abort.restart}\` again.`;
}

/** Every server with a copy of the app ({@link appCopies}), as messages name it. */
export function copyWords(plan: DeployPlan): string[] {
  return appCopies(plan).map((copy) => serverWords(copy.server));
}

/**
 * Stops while `plan` runs the app's web process or a worker on other servers, naming them and how
 * to scale back. Reads only local files.
 * @throws OpsCrewError `PHASE_PRECONDITION`.
 */
export async function requireNoCopiesElsewhere(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
  words: MoveWords,
): Promise<void> {
  if (!hasRemoteAppCopies(plan)) {
    return requireNoLeftPool(deps, plan, {
      why: `${words.what} can't tell whether a copy there would keep writing while the data is copied`,
      again: words.again,
      leftHint: leftPoolHint(words),
    });
  }
  const { flags, file, poolFile } = await placeOf(deps);
  const { abort } = words;
  const created = createdCopies(plan);
  const pool = created.length === 0 ? "" : ", scaling.pool";
  const scaleBack = `cale back to one server: in ${file}, remove app.servers, each worker's servers${pool}, scaling.autoscale and scaling.workerAutoscale, and take each server that then runs nothing out of servers. Run \`opscrew design${flags}\`, then \`opscrew provision${flags}\`, merge its pull request and wait for the deploy to succeed. Then run \`${abort?.restart ?? words.again}\` again; add the copies back after the move.`;
  // Only the app's own server reaches its created servers. Without it `provision` can delete them too,
  // but it would first make a new server in place of a deleted one.
  const lost =
    created.length === 0 || appCopyServers(plan).length > 0
      ? ""
      : ` If the app's own server is gone for good, leave out \`opscrew provision\` and the deploy, which need it: commit the changed plan and merge it yourself, and delete ${listText(created.map((copy) => copy.server))} in your provider's console where they still exist. They hold no data. Then delete ${poolFile}, this computer's record of them, if it is there.`;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${plan.app.name} also runs on ${listText(copyWords(plan))}, and ${words.what} stops the app on its own server only: the copies there would keep writing while the data is copied, and those writes would be lost. ${words.ending ?? "Nothing was changed."}`,
    {
      hint:
        abort === undefined
          ? `S${scaleBack}${lost}`
          : `Run \`${abort.command}\` first (\`opscrew provision${flags}\` waits for the move in progress), then s${scaleBack}`,
    },
  );
}

/**
 * The extra servers this computer still records that `plan` no longer lists, of a cloud provider or
 * the user's own: provision forgets each once it has removed it (or taken the app off it). None for
 * a site on a site host, whose record may be left from an earlier deployment to a server.
 */
export async function removedServers(
  deps: Pick<PhaseDeps, "paths">,
  plan: Pick<DeployPlan, "servers" | "target">,
): Promise<string[]> {
  if (isServerlessTarget(plan.target)) return [];
  const record = await readServerAddresses(deps.paths);
  const listed = new Set(extraServers(plan));
  const created = Object.keys(record.servers ?? {}).filter((name) => !listed.has(name));
  return [...new Set([...created, ...removedOwnServers(plan, record)])];
}

/**
 * What to do (`then`) about `servers` that no longer exist. Afterwards OpsCrew no longer looks at
 * them, so the user makes sure first.
 */
function whenGone(servers: readonly string[], then: string): string {
  const one = servers.length === 1;
  return `If ${listText(servers.map(serverWords))} no longer ${one ? "exists" : "exist"}, first check in the provider's console that ${one ? "it is" : "they are"} deleted or lost for good, not just turned off or unreachable: OpsCrew won't look there any more, and what a copy there still writes would be lost. Only then ${then}`;
}

/**
 * Stops while a server taken out of `plan` has not been removed by provision yet: a copy may still
 * run there, and nothing in the plan says so. Provision can't log in to a server of the user's own
 * that no longer exists, so the hint says how to go on without it. Reads only local files.
 * @throws OpsCrewError `PHASE_PRECONDITION`.
 */
export async function requireNoRemovedServers(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
  words: WindowWords & Pick<MoveWords, "ending">,
): Promise<void> {
  const removed = await removedServers(deps, plan);
  if (removed.length === 0) return;
  const { flags, file } = await placeOf(deps);
  const servers = listText(removed.map(serverWords));
  const { abort } = words;
  const own = removedOwnServers(plan, await readServerAddresses(deps.paths));
  const gone =
    own.length === 0
      ? ""
      : ` ${whenGone(own, `run ${giveUp(own, flags)} instead, and then \`${words.again}\` again.`)}`;
  const provision = `\`opscrew provision${flags}\`: it takes the app off ${servers}. Then run \`${abort?.restart ?? words.again}\` again.`;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${file} no longer lists ${servers}, but OpsCrew has not taken ${plan.app.name} off there yet: what still runs there would keep writing while the data is copied, and those writes would be lost. ${words.ending ?? "Nothing was changed."}`,
    {
      hint:
        words.noWayBack === true
          ? `\`opscrew provision${flags}\` waits for this move, so put ${servers} back in ${file} as before, with what ran there and its network member. Then run \`${words.again}\` again: OpsCrew looks at what runs there. Take it out again after the move. ${whenGone(removed, `run ${giveUp(removed, flags)} instead, and then \`${words.again}\` again.`)}`
          : abort !== undefined
            ? `Run \`${abort.command}\` first, then ${provision}${gone}`
            : `Run ${provision}${gone}`,
    },
  );
}

/** The app's containers that run on one of its other servers, by service. */
export interface RunningCopy {
  server: string;
  services: string[];
}

/**
 * The app's web process and workers that run on its other servers now, whatever the plan says
 * (read-only, over SSH as deploy): by their names in the plan, or by the app's image, which finds a
 * worker the plan no longer has. A service the plan doesn't have counts too when Docker names its
 * image only by an id, which could be the app's. A worker's copy that the
 * worker autoscaler told to stop counts until it has ended its job; a stopped one does not. None,
 * without a connection, for an app on one server.
 * @throws OpsCrewError when a server can't be reached or its Docker answers with an error, or is
 * no longer in the plan and not removed yet: what runs there is not known then.
 */
export async function runningCopies(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: Pick<ProvisionServices, "remote">,
  words: WindowWords,
): Promise<RunningCopy[]> {
  // A move refuses such a plan before it starts, so this is one changed since.
  if (createdCopies(plan).length > 0) {
    await requireNoCreatedCopies(deps, plan, {
      why: "OpsCrew can't tell whether a copy there would keep writing while the data is copied",
      again: words.again,
      hint: (file) =>
        `No move starts with such copies, so they are in the plan since. Take ${ON_DEMAND_FIELDS} out of ${file} again. If \`opscrew provision\` already ran with them, check in the provider's console that none of their servers is left. Then run \`${words.again}\` again.`,
    });
  }
  await requireNoLeftPool(deps, plan, {
    why: "it can't tell whether a copy there would keep writing while the data is copied",
    again: words.again,
    leftHint: leftPoolHint(words),
  });
  await requireNoRemovedServers(deps, plan, { ...words, ending: endingOf(words) });
  const names = new Set(["app", ...plan.processes.workers.map((worker) => worker.name)]);
  const others = new Set(plan.services.flatMap((service) => [service.name, poolerName(service)]));
  const { file, flags } = await placeOf(deps);
  const copies: RunningCopy[] = [];
  let image: string | undefined;
  for (const server of extraServers(plan)) {
    const shell = await moveShell(deps, plan, services, server);
    const running = await confirmedContainers(
      shell,
      plan,
      words.again,
      whenGone(
        [server],
        `take it out of ${file} (servers, each servers list that names it, scaling.autoscale.statelessCopies and network.members) and run ${giveUp([server], flags)}. Then run \`${words.again}\` again.`,
      ),
    );
    if (image === undefined && running.some((one) => !names.has(one.service))) {
      const { owner, repo } = await githubCoordinates(await requireGitRepo(deps));
      image = ghcrImageFor(`${owner}/${repo}`, plan.app.key);
    }
    const found = running.filter(
      (one) =>
        names.has(one.service) ||
        runsImage(one, image) ||
        (!others.has(one.service) && /^(?:sha256:)?[0-9a-f]{12,64}$/.test(one.image ?? "")),
    );
    if (found.length > 0) {
      copies.push({ server, services: [...new Set(found.map((one) => one.service))] });
    }
  }
  return copies;
}

/** True when `container` runs a version of `image` (by digest or tag). */
function runsImage(container: RunningContainer, image: string | undefined): boolean {
  if (image === undefined || container.image === undefined) return false;
  const running = container.image.toLowerCase();
  return running === image || running.startsWith(`${image}@`) || running.startsWith(`${image}:`);
}

/** `docker compose <verb>` for `copies` as deploy, each on its server. */
function byHand(plan: DeployPlan, copies: readonly RunningCopy[], verb: "stop" | "start"): string {
  return copies
    .map(
      (copy) =>
        `on ${serverWords(copy.server)}, run \`cd ${appDir(plan)} && docker compose ${verb} ${copy.services.join(" ")}\``,
    )
    .join("; ");
}

/**
 * The copies the autoscaler starts and stops by itself, by server: `scaling.autoscale`'s web copies
 * and each scaled worker's.
 */
export function scaledCopies(plan: DeployPlan): RunningCopy[] {
  const web = plan.scaling?.autoscale?.statelessCopies ?? [];
  const workers = plan.scaling?.workerAutoscale?.workers ?? [];
  return extraServers(plan)
    .map((server) => ({
      server,
      services: [
        ...(web.includes(server) ? ["app"] : []),
        ...workers.filter(({ copies }) => copies.includes(server)).map(({ worker }) => worker),
      ],
    }))
    .filter((copy) => copy.services.length > 0);
}

/** `copies` without those the autoscaler starts and stops by itself. */
function byHandOnly(plan: DeployPlan, copies: readonly RunningCopy[]): RunningCopy[] {
  const scaled = scaledCopies(plan);
  return copies
    .map(({ server, services }) => ({
      server,
      services: services.filter(
        (name) => !scaled.some((copy) => copy.server === server && copy.services.includes(name)),
      ),
    }))
    .filter((copy) => copy.services.length > 0);
}

/** Copies by server, as a message lists them. */
function whereText(copies: readonly RunningCopy[]): string {
  return listText(
    copies.map((copy) => `${listText(copy.services)} on ${serverWords(copy.server)}`),
  );
}

/** How to stop `copies` that still run at a move's window. */
function stopHint(plan: DeployPlan, copies: readonly RunningCopy[], words: WindowWords): string {
  const { again } = words;
  if (words.serverLost === true) {
    return `As deploy, stop them: ${byHand(plan, copies, "stop")}. Then run \`${again}\` again. The first deploy to the app's new server starts them again.`;
  }
  if (!hasRemoteAppCopies(plan)) {
    return `If the deploy that removes them has not run yet, merge its pull request and wait for it to succeed. Otherwise stop them by hand, as deploy: ${byHand(plan, copies, "stop")}. Then run \`${again}\` again.`;
  }
  const others = byHandOnly(plan, copies);
  // The window stops the autoscaler's own copies, and holds it so it starts none.
  if (others.length === 0) {
    return `Something other than OpsCrew started them. Run \`${again}\` again: it stops the copies that scale by themselves.`;
  }
  // A plan that still has the copies starts them again with its next deploy.
  return `As deploy, stop them for the move: ${byHand(plan, others, "stop")}. Then run \`${again}\` again. The deploy it runs starts them again.`;
}

/** The stop for `copies` that still run at a move's window, with how to stop them. */
function copiesStillRun(
  plan: DeployPlan,
  copies: readonly RunningCopy[],
  words: WindowWords,
): OpsCrewError {
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `${plan.app.name} still runs on other servers (${whereText(copies)}). The copies there would keep writing while the data is copied, and those writes would be lost. ${endingOf(words)}`,
    { hint: stopHint(plan, copies, words) },
  );
}

/**
 * Stops while the app's web process or a worker runs on another server ({@link runningCopies}).
 * With `copied`, the look comes after the window's copy: one started again since.
 */
export async function requireCopiesStopped(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: Pick<ProvisionServices, "remote">,
  words: WindowWords,
  copied = false,
): Promise<void> {
  const running = await runningCopies(deps, plan, services, words);
  const copies = words.stopsScaled === true ? byHandOnly(plan, running) : running;
  if (copies.length === 0) return;
  if (!copied) throw copiesStillRun(plan, copies, words);
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${plan.app.name} started again on other servers during the window (${whereText(copies)}), so what it wrote there may be missing from the copy`,
    { hint: stopHint(plan, copies, words) },
  );
}

/**
 * After a window that did not finish: that copies the user stopped by hand stay stopped until the
 * next deploy, with the commands that start them now. `undefined` for a plan without copies, or
 * with none but the autoscaler's, which the window stops and starts itself.
 */
export function stoppedCopiesNote(plan: DeployPlan): string | undefined {
  // Nobody stops a created copy by hand.
  const copies = byHandOnly(
    plan,
    appCopies(plan).filter((copy) => !copy.created),
  );
  if (copies.length === 0) return undefined;
  return `Copies you stopped by hand on other servers stay stopped until the finish deploys the app. To start them sooner, as deploy: ${byHand(plan, copies, "start")}.`;
}

/**
 * For a move whose data an older OpsCrew may have copied while `plan`'s copies ran: that their
 * writes may be missing on `fresh`. `undefined` for a plan without copies.
 */
export function lostWritesNote(plan: DeployPlan, fresh: string): string | undefined {
  if (!hasRemoteAppCopies(plan)) return undefined;
  return `If ${plan.app.name} also ran on ${listText(copyWords(plan))} while the app's data was copied, what those copies wrote during the maintenance window may be missing on ${fresh}.`;
}
