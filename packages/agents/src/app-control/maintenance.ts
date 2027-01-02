/**
 * Feature 107: `opscrew maintenance on` closes an environment's app for planned maintenance and
 * `opscrew maintenance off` opens it again, each through a single-use plan approved by its hash.
 *
 * On: visitors get the maintenance page first, then the web copies finish their requests and stop, then
 * the workers and cron stop, on every server. Off: the web copies start and each is checked directly,
 * then the workers and cron, and visitors get in last. Databases, caches and queues run all the time.
 * Whatever stops either of them on its way, the app stays closed, and the same command run again
 * finishes it.
 */
import {
  type AppControlFacts,
  type ClosedMarker,
  ClosedMarkerSchema,
  closedMarkerLines,
  containersFingerprint,
  MAX_CLOSED_REASON,
  type MaintenanceFacts,
  type MaintenanceStep,
  readAppControl,
  readMaintenance,
  runMaintenanceStep,
} from "@opscrew/connector-ssh-host";
import type { ApprovalRequest, RemoteExec, RemoteRunOptions } from "@opscrew/contracts";
import {
  canonicalJson,
  errorText,
  HOLD_STOPS,
  isPlanHash,
  listText,
  OpsCrewError,
  parseHold,
  sha256Hex,
  upperFirst,
} from "@opscrew/core";
import {
  canClose,
  closedPageContainer,
  closeFrontLines,
  type MaintenanceServer,
  maintenanceServers,
  maintenanceSite,
  openLines,
  PLAIN_PAGE,
  startWebLines,
  startWorkerLines,
  stopLines,
  wakeStoppedLines,
} from "@opscrew/iac-templates";
import {
  APP_SERVER,
  type DeployPlan,
  isCloudTarget,
  isHostingProvider,
  isManagedCloudProvider,
  isServerlessProvider,
  readArtifact,
  webProcessOf,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { requireUnlocked } from "../crypt";
import { requireNoUnmigratedRuntimeSwitch } from "../game-migrate";
import { moveShell } from "../move/shells";
import { refusedBeforeChange } from "../previews/host";
import { NOTHING_CHANGED } from "../promote/shared";
import { oldSideShell, openableOldPlan } from "../retarget/closed";
import { requireNoLeftPool } from "../shared";
import { createdCopiesOf, stopCreatedCopies } from "../shared/created-copies";
import { holdWords } from "../shared/hold-unit";
import { refuseMailServer } from "../shared/mail-server";
import { pollUntil } from "../shared/wait";
import { otherAppsOnServer } from "../shares/guard";
import { requireNoDeployOrMove, snapshotRun } from "../snapshot/run";
import { type MaintenancePage, readMaintenancePage } from "./maintenance-page";
import {
  compareContainer,
  hashListed,
  idleServices,
  type PlannedContainer,
  selection,
} from "./plan";
import {
  type AppControlServices,
  appControlDockerShell,
  makeAppControlRunId,
  utcSecondNow,
} from "./servers";

export type MaintenanceVerb = "on" | "off";

export interface MaintenanceOptions {
  verb: MaintenanceVerb;
  /** Why the app closes, one line that only OpsCrew's own output shows. */
  reason?: string;
  /** `--approve <hash>` hashes of the CLI, to say that the app changed before anything is asked. */
  approved?: readonly string[];
  services?: AppControlServices;
}

/** What one server did: the services that stopped (`on`) or started (`off`) there. */
export interface MaintenanceServerResult {
  name: string;
  services: string[];
}

/** The outcome of `opscrew maintenance on` or `off`, and what their `--json` prints. */
export interface MaintenanceResult {
  verb: MaintenanceVerb;
  environment: string;
  /** Whether the app is closed now. */
  closed: boolean;
  /** Since when (UTC) and why, while it is closed. */
  since?: string;
  reason?: string;
  /** The page visitors get while it is closed: the user's own (`file`) or OpsCrew's. */
  page?: { source: "own" | "opscrew"; file?: string; sha256: string };
  changed: boolean;
  summary: string;
  planHash?: string;
  servers: MaintenanceServerResult[];
  warnings: string[];
}

interface ServerFacts {
  app: AppControlFacts;
  proxy: MaintenanceFacts;
}

const TITLE_RE =
  /^(?:Close the app [a-z0-9][a-z0-9-]* in [^\n]+ for maintenance|Open the app [a-z0-9][a-z0-9-]* in [^\n]+ after maintenance)$/;
const TAIL_RE =
  /\n- Containers: \d+ on \d+ servers?\. This approval works once: [^\n]*\nPlan hash: ([0-9a-f]{64})$/;

/**
 * True for a valid request of `opscrew maintenance`: `--approve <hash>` grants it, with
 * `--confirm <app>` to close the app.
 */
export function isAppMaintenanceRequest(request: ApprovalRequest): boolean {
  if (request.kind !== "remote-exec" || !TITLE_RE.test(request.title)) return false;
  if (!isPlanHash(request.planHash) || request.allowDestroy === true) return false;
  if (TAIL_RE.exec(request.details)?.[1] !== request.planHash) return false;
  return request.title.startsWith("Close ")
    ? typeof request.confirmPhrase === "string" && request.confirmPhrase.length > 0
    : request.confirmPhrase === undefined;
}

/** Why `opscrew maintenance` can't close an app on this target, with what to do instead. */
export function maintenanceRefusal(plan: DeployPlan, flags: string): OpsCrewError | undefined {
  if (canClose(plan)) return undefined;
  const refuse = (where: string, hint: string) =>
    refusedBeforeChange(
      "PHASE_PRECONDITION",
      `\`opscrew maintenance\` can't close ${where}. ${NOTHING_CHANGED}`,
      hint,
    );
  const { target } = plan;
  const stop = `Stop it instead with \`opscrew stop${flags}\`, and start it afterwards with \`opscrew start${flags}\`.`;
  if (isHostingProvider(target.provider)) {
    return refuse("an app on a hosting account", "Use the maintenance mode of your hosting panel.");
  }
  if (isServerlessProvider(target.provider)) {
    return refuse(
      target.provider === "github-pages" ? "a site on GitHub Pages" : "an app on Cloudflare",
      "Deploy a version of it that shows your maintenance page.",
    );
  }
  if (isManagedCloudProvider(target.provider)) {
    return refuse(
      "an app on AWS, Azure or Google Cloud",
      "Have its load balancer answer with a fixed page in the provider's console.",
    );
  }
  if (target.provider === "kubernetes") {
    return refuse(
      "an app in your Kubernetes cluster",
      "Have your Ingress controller answer with a fixed page, or deploy a version of the app that shows your maintenance page.",
    );
  }
  if (target.provider === "portainer") {
    return refuse(
      "an app in your Portainer",
      "swarm" in target && target.swarm === true
        ? "Scale its services down in Portainer, and up again afterwards."
        : stop,
    );
  }
  if (target.provider === "localhost") return refuse("an app on this computer", stop);
  if (webProcessOf(plan) !== undefined && plan.gameServer === undefined && !isCloudTarget(target)) {
    return refuse(
      "an app on a Docker Swarm",
      "Scale its services down on the Swarm, and up again afterwards.",
    );
  }
  return refuse("an app without a website: it has no page to show", stop);
}

/** The reason as the marker takes it: one line of at most {@link MAX_CLOSED_REASON} characters. */
function reasonOf(given: string | undefined): string | undefined {
  const reason = given?.trim();
  if (reason === undefined || reason === "") return undefined;
  if ([...reason].length > MAX_CLOSED_REASON) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The reason has ${[...reason].length} characters, and it can have ${MAX_CLOSED_REASON} at most. ${NOTHING_CHANGED}`,
    );
  }
  if (!ClosedMarkerSchema.shape.reason.safeParse(reason).success) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The reason must be one line of text. ${NOTHING_CHANGED}`,
    );
  }
  return reason;
}

const running = (facts: AppControlFacts, services: readonly string[]) =>
  facts.containers.filter(
    (c) => c.state !== "exited" && c.state !== "created" && services.includes(c.service),
  );

/** The web copy, workers and cron of a server that run now. */
function runningServices(server: MaintenanceServer, facts: AppControlFacts): string[] {
  const own = [...(server.web ? ["app"] : []), ...server.workers];
  const now = new Set(running(facts, own).map((c) => c.service));
  return own.filter((name) => now.has(name));
}

/**
 * `opscrew maintenance on` or `off` on the environment `deps` belong to.
 * @throws OpsCrewError with nothing changed when the app can't be closed or opened now, or when the
 * plan isn't approved; after a step failed, with what failed where, and the app still closed.
 */
export async function maintainApp(
  deps: PhaseDeps,
  options: MaintenanceOptions,
): Promise<MaintenanceResult> {
  const { verb } = options;
  const services = options.services ?? {};
  const reason = verb === "on" ? reasonOf(options.reason) : undefined;
  const planned = await readArtifact("plan", deps.paths.files.plan);
  refuseMailServer(
    planned,
    `opscrew maintenance ${verb}`,
    "a mail server has no maintenance page",
    "Its senders try again for days while it is off: `docker compose stop` in mailcow's folder stops it.",
  );
  // `snapshotRun` refuses a cluster too, in the words of a snapshot.
  const inCluster =
    planned.target.provider === "kubernetes" ? maintenanceRefusal(planned, "") : undefined;
  if (inCluster !== undefined) throw inCluster;
  const recorded = await snapshotRun(
    deps,
    services.github === undefined ? {} : { github: services.github },
  );
  // Until a move's window begins, its old side serves the app and this is the only way it opens there.
  const before = verb === "off" ? openableOldPlan(recorded.plan) : undefined;
  const run = before === undefined ? recorded : { ...recorded, plan: before };
  const { plan, environment, flags } = run;
  const app = plan.app.name;
  const command = `opscrew maintenance ${verb}${flags}`;
  await requireNoUnmigratedRuntimeSwitch(deps, plan, command, { flags });
  const refused = maintenanceRefusal(plan, flags);
  if (refused !== undefined) throw refused;
  const page = verb === "on" ? await readMaintenancePage(deps.paths, plan) : undefined;
  const doing = verb === "on" ? "close the app" : "open the app";
  const warnings: string[] = [];
  const openedDuringDeploy =
    "while it changes the app's servers, this command may stop with the app still closed, or a server may stay closed or close again. Run it again once the deploy has ended.";
  await requireNoDeployOrMove(
    run,
    doing,
    verb === "on"
      ? {}
      : {
          opens: (why) =>
            warnings.push(
              `OpsCrew couldn't ask GitHub whether a deploy runs (${why}). Let one that runs end first: ${openedDuringDeploy}`,
            ),
        },
  );
  if (run.unseenDeploy !== undefined) {
    warnings.push(
      verb === "on" ? run.unseenDeploy : `${run.unseenDeploy} ${upperFirst(openedDuringDeploy)}`,
    );
  }

  const created = createdCopiesOf(plan).map((copy) => copy.server);
  if (verb === "on") {
    await requireNoLeftPool(deps, plan, {
      why: "it does not close the app: copies there would go on running",
      again: command,
    });
  }

  let servers = maintenanceServers(plan);
  const shells = new Map<string, RemoteExec>();
  const facts = new Map<string, ServerFacts>();
  const closedNow = () =>
    [...facts.values()].some(
      ({ app: f, proxy }) => f.closed !== undefined || proxy.page !== undefined,
    );

  const look = async (name: string) => {
    const docker = await reach(deps, name, NOTHING_CHANGED, () =>
      before !== undefined && name === APP_SERVER
        ? oldSideShell(deps, recorded.plan, command, services)
        : appControlDockerShell(deps, plan, name, services),
    );
    shells.set(name, docker);
    if (name === APP_SERVER && verb === "off") {
      await requireUnlocked(plan, docker, { what: doing, environment, flags, midMove: true });
    }
    facts.set(name, await readServer(deps, plan, docker, name));
    await requireFree(deps, facts.get(name)?.app, name, flags);
  };
  for (const { name } of servers) await look(name);
  if (verb === "off") {
    // `opscrew stop` cut on its way leaves its marker on some servers, those of databases included.
    if ([...facts.values()].some(({ app: f }) => f.marker !== undefined)) {
      const data = Object.keys(selection(plan, "start").byServer).filter((n) => !facts.has(n));
      for (const name of data) await look(name);
      servers = [
        ...servers,
        ...data
          .filter((name) => facts.get(name)?.app.marker !== undefined)
          .map((name) => ({ name, web: false, workers: [] })),
      ];
    }
    // One the plan got since the last deploy has nothing to open yet.
    servers = servers.filter(({ name }) => {
      const at = facts.get(name)?.app;
      return name === APP_SERVER || (at?.containers.length ?? 0) > 0 || at?.closed !== undefined;
    });
  }
  const shellOf = (name: string): RemoteExec => {
    const shell = shells.get(name);
    if (shell === undefined) throw new OpsCrewError("INTERNAL", `No shell for server ${name}.`);
    return shell;
  };
  const factsOf = (name: string): ServerFacts => {
    const found = facts.get(name);
    if (found === undefined) throw new OpsCrewError("INTERNAL", `No facts of server ${name}.`);
    return found;
  };

  const onApp = factsOf(APP_SERVER);
  const marker = [...facts.values()]
    .map(({ app: f }) => f.closed)
    .find((closed) => closed !== undefined && closed !== "unreadable") as ClosedMarker | undefined;

  if (verb === "on") {
    requireCanCloseNow(plan, facts, flags, command);
  } else if (!closedNow()) {
    const summary = `The app ${app} in ${environment} is not closed.`;
    deps.reporter.info(summary);
    return {
      verb,
      environment,
      closed: false,
      changed: false,
      summary,
      servers: [],
      warnings: [],
    };
  }

  // Without `--reason`, closing again keeps the one it has; an empty one leaves it out.
  const why = reason ?? (options.reason === undefined ? marker?.reason : undefined);
  /** The servers where `opscrew stop` stopped the app too, whose databases start first. */
  const stopped = servers.filter(({ name }) => factsOf(name).app.marker !== undefined);
  // The autoscaler's stopped copies stay so: it starts them once the app is open.
  const wakes = servers.map((server) => ({
    ...server,
    web: server.web && idleServices(onApp.app, server.name, ["app"]).length === 0,
    workers: server.workers.filter(
      (name) => idleServices(onApp.app, server.name, [name]).length === 0,
    ),
  }));

  const plannedServers = servers.map((server) => ({
    name: server.name,
    containers: factsOf(server.name).app.containers as readonly PlannedContainer[],
  }));
  const planHash = maintenanceHash({
    verb,
    app,
    environment,
    provider: plan.target.provider,
    ...(verb === "off" || why === undefined ? {} : { reason: why }),
    ...(page === undefined ? {} : { page: page.sha256 }),
    closed: servers.map(({ name }) => {
      const { app: f, proxy } = factsOf(name);
      return [name, f.closed ?? null, proxy.page ?? null, f.marker ?? null];
    }),
    servers: plannedServers,
    created,
  });
  if (
    options.approved !== undefined &&
    options.approved.length > 0 &&
    !hashListed(options.approved, planHash)
  ) {
    throw new OpsCrewError(
      "PLAN_HASH_MISMATCH",
      `The app${page === undefined ? "" : ", its maintenance page or the reason"} changed since that plan was made. ${NOTHING_CHANGED}`,
      { hint: `Run \`${command} --plan-only\` to make a new plan.` },
    );
  }

  const others = await otherAppsOnServer(
    deps,
    plan,
    services.otherApps === undefined ? {} : { services: services.otherApps },
  );
  const otherApps = others.reached
    ? [...new Set([...others.apps.map((a) => a.app), ...others.unreadable])].sort()
    : [];
  if (page !== undefined && page.ownFiles.length > 0) {
    warnings.push(
      `${page.file} loads ${listText(page.ownFiles.slice(0, 5))} from the app's own address, which is closed too, so visitors won't get ${page.ownFiles.length === 1 ? "it" : "them"}. Put it in the page itself, or load it from another address.`,
    );
  }

  const runId = makeAppControlRunId(deps.env, services.randomHex);
  const audit = (action: string, target: string, decision: "ask" | "deny" | "approved") =>
    deps.audit.append({
      kind: "remote-exec",
      actor: "opscrew",
      action,
      target,
      decision,
      detail: `env ${environment}; plan ${planHash}; run ${runId}`,
    });
  const everywhere = servers.map(({ name }) => name).join(", ");
  await audit(`plan maintenance ${verb}`, everywhere, "ask");
  const approval = await deps.approvals.request(
    maintenanceRequest({
      verb,
      plan,
      environment,
      planHash,
      servers: verb === "on" ? servers : wakes,
      facts,
      created,
      otherApps,
      warnings,
      stopped: stopped.map(({ name }) => name),
      ...(why === undefined ? {} : { reason: why, kept: reason === undefined }),
      ...(page === undefined ? {} : { page }),
      ...(marker === undefined ? {} : { marker }),
    }),
  );
  if (!approval.approved) {
    await audit(`maintenance ${verb} refused`, everywhere, "deny");
    throw new OpsCrewError(
      "APPROVAL_REFUSED",
      `The app was not ${verb === "on" ? "closed" : "opened"}${approval.reason === undefined ? "" : `: ${approval.reason}`}. ${NOTHING_CHANGED}`,
      {
        hint: `Run \`${command}\` again and approve it, or pass --approve ${planHash}${verb === "on" ? ` --confirm ${app}` : ""} in a script (it works once).`,
      },
    );
  }
  await deps.approvals.assertApprovedRemoteExec(planHash);

  const touched = new Set<string>();
  /** The run each server's marker names, or `null` without one; undefined when it can't be read. */
  const runIds = new Map<string, string | null | undefined>(
    servers.map(({ name }) => {
      const { closed } = factsOf(name).app;
      return [name, closed === "unreadable" ? undefined : (closed?.runId ?? null)];
    }),
  );
  const done = new Map<string, string[]>(servers.map(({ name }) => [name, []]));
  /** Runs one step on one server; the first there checks that its containers are the approved ones. */
  const step = async (
    server: MaintenanceServer,
    what: string,
    lines: readonly string[],
    more: Partial<Pick<MaintenanceStep, "closed" | "input" | "wakes">> = {},
  ): Promise<string[]> => {
    if (lines.length === 0) return [];
    const first = !touched.has(server.name);
    const said = await runMaintenanceStep(shellOf(server.name), {
      app,
      serverName: server.name,
      what,
      lines,
      ...(first ? { expected: containersFingerprint(factsOf(server.name).app.containers) } : {}),
      marker: runIds.get(server.name),
      ...more,
    });
    touched.add(server.name);
    await audit(`maintenance ${verb}: ${what}`, server.name, "approved");
    return said;
  };
  const web = servers.filter((server) => server.web);
  const withWorkers = servers.filter((server) => server.workers.length > 0);

  if (verb === "on" && page !== undefined) {
    const already = closedNow();
    const closed: ClosedMarker = {
      closedAt: marker?.closedAt ?? utcSecondNow(deps.clock),
      runId,
      ...(why === undefined ? {} : { reason: why }),
    };
    try {
      for (const server of servers) {
        deps.reporter.step(`Closing the app on server ${server.name}`);
        const said = await step(
          server,
          "close the app",
          closeFrontLines(plan, server, {
            page: page.sha256,
            marker: closedMarkerLines({
              ...closed,
              services: [...(server.web ? ["app"] : []), ...server.workers],
            }),
          }),
          server.front === undefined ? {} : { input: page.html },
        );
        runIds.set(server.name, runId);
        if (said.includes(PLAIN_PAGE)) {
          warnings.push(
            `Visitors who reach server ${server.name} through the load balancer get a short "service unavailable" answer instead of the maintenance page: the page's container did not start there.`,
          );
        }
      }
      for (const server of web) {
        deps.reporter.step(`Stopping the web copy on server ${server.name}`);
        await step(server, "stop the web copy", stopLines(["app"]), { closed: true });
        done.get(server.name)?.push("app");
      }
      if (created.length > 0) {
        const { remote } = await moveShell(
          deps,
          plan,
          services.remote === undefined ? {} : { remote: services.remote },
          APP_SERVER,
        );
        const all = await stopCreatedCopies(
          deps,
          plan,
          (line: string, o: RemoteRunOptions) => remote.run(line, o),
          { wait: services.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))) },
        );
        await audit(
          "maintenance on: stop the copies on created servers",
          created.join(", "),
          "approved",
        );
        if (!all) {
          throw new OpsCrewError(
            "COMMAND_FAILED",
            `Not every copy on the servers created on demand (${listText(created)}) has stopped yet.`,
          );
        }
      }
      for (const server of withWorkers) {
        deps.reporter.step(`Stopping ${listText(server.workers)} on server ${server.name}`);
        await step(server, `stop ${listText(server.workers)}`, stopLines(server.workers), {
          closed: true,
        });
        done.get(server.name)?.push(...server.workers);
      }
    } catch (error) {
      throw await unfinished(deps, error, {
        command,
        opening: false,
        // Before the first server showed the page nothing is closed.
        closed: already || touched.size > 0,
        left: await stillRunning(plan, servers, shells),
      });
    }
    const own = page.file !== undefined;
    const summary = `${already ? `The app ${app} in ${environment} was closed already, and is closed with this page and reason now` : `Closed the app ${app} in ${environment}`}: visitors get ${own ? page.file : "OpsCrew's maintenance page"}.`;
    deps.reporter.success(summary);
    const result: MaintenanceServerResult[] = [
      ...servers.map(({ name }) => ({ name, services: done.get(name) ?? [] })),
      ...createdCopiesOf(plan).map((copy) => ({ name: copy.server, services: [...copy.services] })),
    ];
    for (const { name, services: stopped } of result) {
      if (stopped.length > 0) deps.reporter.info(`Stopped on ${name}: ${listText(stopped)}.`);
    }
    for (const warning of warnings) deps.reporter.warn(warning);
    return {
      verb,
      environment,
      closed: true,
      since: closed.closedAt,
      ...(why === undefined ? {} : { reason: why }),
      page: {
        source: own ? "own" : "opscrew",
        ...(page.file === undefined ? {} : { file: page.file }),
        sha256: page.sha256,
      },
      changed: true,
      summary,
      planHash,
      servers: result,
      warnings,
    };
  }

  let opening = false;
  try {
    for (const server of stopped) {
      deps.reporter.step(`Starting the app's databases on server ${server.name}`);
      const lines = wakeStoppedLines(plan, server.name, { required: true });
      await step(server, "start what `opscrew stop` stopped", lines, { wakes: true });
    }
    for (const server of wakes.filter(({ web: runs }) => runs)) {
      deps.reporter.step(`Starting the web copy on server ${server.name} and checking its health`);
      // Before the step: one that fails or never answers may have started it all the same.
      done.get(server.name)?.push("app");
      await step(server, "start a healthy web copy", startWebLines(plan));
    }
    for (const server of wakes.filter(({ workers }) => workers.length > 0)) {
      deps.reporter.step(`Starting ${listText(server.workers)} on server ${server.name}`);
      done.get(server.name)?.push(...server.workers);
      await step(
        server,
        `start ${listText(server.workers)}`,
        startWorkerLines(plan, server.name, onApp.app.activeWorkers),
      );
    }
    // The app's own server last: what its proxy still answers with the page never reaches a copy.
    opening = true;
    for (const server of [...servers.slice(1), ...servers.slice(0, 1)]) {
      // One with databases only was never closed.
      const own = server.web || server.workers.length > 0;
      if (!own && factsOf(server.name).app.closed === undefined) continue;
      deps.reporter.step(`Opening the app on server ${server.name}`);
      const idle = !wakes.some(({ name, web: runs }) => runs && name === server.name);
      await step(server, "open the app", openLines(plan, server, { idle }));
    }
  } catch (error) {
    // What started goes back to how a closed app is, but not on a server that is open already: once
    // visitors were let in, `closed` has the server say so itself.
    for (const server of servers) {
      const { app: was } = factsOf(server.name);
      // An earlier run opened this server already: what ran there serves visitors.
      const open = was.closed === undefined ? runningServices(server, was) : [];
      const again = (done.get(server.name) ?? []).filter((name) => !open.includes(name));
      // Its first step may have failed after it started some: they aren't the approved ones any more.
      touched.add(server.name);
      await step(
        server,
        "stop what started",
        stopLines(again),
        opening ? { closed: true } : {},
      ).catch(() => []);
    }
    const fronts = opening ? await frontsNow(plan, servers, shells) : undefined;
    // Visitors reach a server without a proxy of its own through the app's server.
    const shut = ({ name, front }: MaintenanceServer) =>
      fronts?.open.includes(front === undefined ? APP_SERVER : name) !== true;
    throw await unfinished(deps, error, {
      command,
      opening: true,
      closed: true,
      fronts,
      left: await stillRunning(plan, servers.filter(shut), shells),
    });
  }
  const summary = `Opened the app ${app} in ${environment}: every web copy passed its health check before visitors got in.`;
  deps.reporter.success(summary);
  for (const warning of warnings) deps.reporter.warn(warning);
  return {
    verb,
    environment,
    closed: false,
    changed: true,
    summary,
    planHash,
    servers: servers.map(({ name }) => ({ name, services: done.get(name) ?? [] })),
    warnings,
  };
}

/** How long {@link closeAgain} waits for a rebuilt server to answer, and between its tries. */
const CLOSE_AGAIN_WAIT_MS = 5 * 60_000;
const CLOSE_AGAIN_INTERVAL_MS = 5_000;

/**
 * Closes the app again on its server `name`, which came back from an image that may be from before
 * `opscrew maintenance on`: `page` and the marker (`was`, as another server or this one had it) first,
 * then its web copy, workers and cron stop. The approval of what rebuilt the server covers it, and
 * names the page's hash. Nothing on a server without a copy of the app.
 * @returns whether what the image brought back can keep the app closed: undefined when the server
 * doesn't say.
 * @throws the last try's error once the server has had its time to answer.
 */
export async function closeAgain(
  deps: PhaseDeps,
  plan: DeployPlan,
  name: string,
  was: ClosedMarker | "unreadable",
  page: Pick<MaintenancePage, "html" | "sha256">,
  services: Pick<AppControlServices, "remote" | "sleep" | "now" | "randomHex">,
): Promise<boolean | undefined> {
  const server = maintenanceServers(plan).find((each) => each.name === name);
  if (server === undefined) return true;
  const own = [...(server.web ? ["app"] : []), ...server.workers];
  const { closedAt, runId, reason } =
    was === "unreadable"
      ? {
          closedAt: utcSecondNow(deps.clock),
          runId: makeAppControlRunId(deps.env, services.randomHex),
          reason: undefined,
        }
      : was;
  const marker = closedMarkerLines({
    closedAt,
    runId,
    ...(reason === undefined ? {} : { reason }),
    services: own,
  });
  let last: unknown;
  const closed = await pollUntil(
    async () => {
      try {
        const docker = await appControlDockerShell(deps, plan, name, services);
        const step = { app: plan.app.name, serverName: name, wakes: true } as const;
        await runMaintenanceStep(docker, {
          ...step,
          what: "close the app",
          lines: closeFrontLines(plan, server, { page: page.sha256, marker }),
          ...(server.front === undefined ? {} : { input: page.html }),
        });
        await runMaintenanceStep(docker, {
          ...step,
          what: "stop the app",
          lines: stopLines(own),
          closed: true,
        });
        return docker;
      } catch (error) {
        last = error;
        return undefined;
      }
    },
    {
      timeoutMs: CLOSE_AGAIN_WAIT_MS,
      intervalMs: CLOSE_AGAIN_INTERVAL_MS,
      ...(services.sleep === undefined ? {} : { sleep: services.sleep }),
      ...(services.now === undefined ? {} : { now: services.now }),
    },
  );
  if (closed === undefined) throw last;
  const site = name === APP_SERVER ? maintenanceSite(plan) : undefined;
  const now = await readMaintenance(closed, site, name).catch(() => undefined);
  return now && canKeepClosed(now);
}

/** False for a proxy site or programs from before `opscrew maintenance`, until a provision. */
const canKeepClosed = ({ site, oldPrograms }: MaintenanceFacts): boolean =>
  site && oldPrograms.length === 0;

/** A shell on one server; `state` says at its error what became of the app. */
async function reach(
  deps: PhaseDeps,
  name: string,
  state: string,
  connect: () => Promise<RemoteExec>,
): Promise<RemoteExec> {
  try {
    return await connect();
  } catch (error) {
    if (error instanceof OpsCrewError) throw error;
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      deps.redactor.redact(`Could not reach server ${name}: ${errorText(error)}. ${state}`),
    );
  }
}

async function readServer(
  deps: PhaseDeps,
  plan: DeployPlan,
  docker: RemoteExec,
  name: string,
): Promise<ServerFacts> {
  try {
    return {
      app: await readAppControl(docker, plan.app.name, { serverName: name }),
      proxy: await readMaintenance(
        docker,
        name === APP_SERVER ? maintenanceSite(plan) : undefined,
        name,
      ),
    };
  } catch (error) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      deps.redactor.redact(
        `Could not read the app on server ${name}: ${errorText(error).replace(/\.$/, "")}. ${NOTHING_CHANGED}`,
      ),
    );
  }
}

/** Stops while a deploy's or a controller's lock, or another command's hold, is on the server. */
async function requireFree(
  deps: PhaseDeps,
  facts: AppControlFacts | undefined,
  name: string,
  flags: string,
): Promise<void> {
  if (facts === undefined) return;
  if (facts.locked) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `A deploy or OpsCrew's controller is changing the app on server ${name} right now. ${NOTHING_CHANGED}`,
      { hint: "Wait for it to finish, then try again." },
    );
  }
  const hold = facts.held === undefined ? undefined : parseHold(facts.held);
  if (hold !== undefined && (HOLD_STOPS[hold.by] as readonly string[]).includes("app-control")) {
    const { who, end } = await holdWords(deps, hold, flags);
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${who} holds the app on server ${name}. ${NOTHING_CHANGED}`,
      { hint: end },
    );
  }
}

/** What stops `on` before it changes anything, from what is on the servers. */
function requireCanCloseNow(
  plan: DeployPlan,
  facts: ReadonlyMap<string, ServerFacts>,
  flags: string,
  command: string,
): void {
  for (const [name, { app, proxy }] of facts) {
    if (app.marker !== undefined) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `The app is stopped, so there is nothing to close. ${NOTHING_CHANGED}`,
        { hint: `Start it with \`opscrew start${flags}\` first, then run \`${command}\`.` },
      );
    }
    if (!canKeepClosed(proxy)) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `${proxy.site ? `OpsCrew's programs on server ${name} are` : `The app's site on server ${name} is`} from a version of OpsCrew that can't keep an app closed. ${NOTHING_CHANGED}`,
        {
          hint: `Run \`opscrew provision${flags}\` once and let its deploy finish, then run \`${command}\` again.`,
        },
      );
    }
    if (running(app, ["canary"]).length > 0) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `A canary of ${plan.app.name} runs on server ${name}. ${NOTHING_CHANGED}`,
        { hint: "Finish the canary or abort it, then close the app." },
      );
    }
  }
}

/** Which web copies, workers and cron still run, read again after a step failed. */
async function stillRunning(
  plan: DeployPlan,
  servers: readonly MaintenanceServer[],
  shells: ReadonlyMap<string, RemoteExec>,
): Promise<string[]> {
  const left: string[] = [];
  for (const server of servers) {
    const docker = shells.get(server.name);
    if (docker === undefined) continue;
    try {
      const now = runningServices(
        server,
        await readAppControl(docker, plan.app.name, { serverName: server.name }),
      );
      if (now.length > 0) left.push(`${listText(now)} on ${server.name}`);
    } catch {
      left.push(`unknown on ${server.name}, which OpsCrew can't read now`);
    }
  }
  return left;
}

/** Whether each server where visitors come in is open or closed, read again after opening failed. */
async function frontsNow(
  plan: DeployPlan,
  servers: readonly MaintenanceServer[],
  shells: ReadonlyMap<string, RemoteExec>,
): Promise<FrontsNow> {
  const now: FrontsNow = { open: [], closed: [], unknown: [] };
  for (const { name, front } of servers) {
    const docker = front === undefined ? undefined : shells.get(name);
    if (docker === undefined) continue;
    try {
      const { closed } = await readAppControl(docker, plan.app.name, { serverName: name });
      const site = front === "edge" ? maintenanceSite(plan) : undefined;
      const { page } = await readMaintenance(docker, site, name);
      now[closed === undefined && page === undefined ? "open" : "closed"].push(name);
    } catch {
      now.unknown.push(name);
    }
  }
  return now;
}

/** The servers where visitors come in, by what they get there. */
type FrontsNow = Record<"open" | "closed" | "unknown", string[]>;

/** The app after opening it failed on its way, in one or more sentences. */
function openedSoFar({ open, closed, unknown }: FrontsNow): string {
  if (open.length === 0 && unknown.length === 0) {
    return "The app is still closed: visitors get its maintenance page.";
  }
  const parts = [
    ...(open.length === 0 ? [] : [`open on ${listText(open)}`]),
    ...(closed.length === 0 ? [] : [`still closed on ${listText(closed)}`]),
  ];
  return [
    ...(parts.length === 0 ? [] : [`The app is ${listText(parts)}.`]),
    ...(unknown.length === 0
      ? []
      : [`OpsCrew can't read now whether it is open on ${listText(unknown)}.`]),
  ].join(" ");
}

/** The error of a run that stopped on its way: what failed, how the app is now, and how to go on. */
async function unfinished(
  deps: PhaseDeps,
  error: unknown,
  state: {
    command: string;
    opening: boolean;
    closed: boolean;
    left: readonly string[];
    /** While visitors were let in, server by server. */
    fronts?: FrontsNow | undefined;
  },
): Promise<OpsCrewError> {
  const base =
    error instanceof OpsCrewError
      ? error
      : new OpsCrewError("COMMAND_FAILED", deps.redactor.redact(errorText(error)));
  if (!state.closed) {
    return new OpsCrewError(base.code, `${base.message} The app may not be closed yet.`, {
      hint: base.hint ?? `Run \`${state.command}\` again: it goes on where this one stopped.`,
    });
  }
  const left = state.left.length === 0 ? "" : ` Still running: ${state.left.join("; ")}.`;
  return new OpsCrewError(
    base.code,
    state.fronts !== undefined
      ? `${base.message} ${openedSoFar(state.fronts)}${left}`
      : `${base.message} The app is still closed: visitors get its maintenance page.${left}`,
    {
      hint: state.opening
        ? `Look at \`opscrew logs\` for the reason, deploy a fix if it needs one, and run \`${state.command}\` again.`
        : `Run \`${state.command}\` again to finish: a new plan covers what is left.`,
    },
  );
}

/** The SHA-256 of all that an approval of `opscrew maintenance` binds. */
export function maintenanceHash(input: {
  verb: MaintenanceVerb;
  app: string;
  environment: string;
  provider: string;
  reason?: string;
  /** The page's SHA-256, for `on`. */
  page?: string;
  /** Each server's marker and page now. */
  closed: readonly unknown[];
  servers: readonly { name: string; containers: readonly PlannedContainer[] }[];
  created: readonly string[];
}): string {
  return sha256Hex(
    canonicalJson({
      action: "maintenance",
      ...input,
      servers: input.servers.map(({ name, containers }) => ({
        name,
        containers: [...containers].sort(compareContainer),
      })),
    }),
  );
}

/** The approval request of `opscrew maintenance`, bound to its plan's hash. */
export function maintenanceRequest(input: {
  verb: MaintenanceVerb;
  plan: DeployPlan;
  environment: string;
  planHash: string;
  servers: readonly MaintenanceServer[];
  facts: ReadonlyMap<string, ServerFacts>;
  created: readonly string[];
  otherApps: readonly string[];
  warnings: readonly string[];
  /** The servers where `opscrew stop` stopped the app too. */
  stopped: readonly string[];
  /** The reason, `kept` from when the app closed. */
  reason?: string;
  kept?: boolean;
  page?: MaintenancePage;
  marker?: ClosedMarker;
}): ApprovalRequest {
  const { verb, plan, environment, planHash, servers, facts, created, page, marker } = input;
  const { name: app } = plan.app;
  const web = servers.filter((server) => server.web).map(({ name }) => name);
  const workers = servers
    .filter((server) => server.workers.length > 0)
    .map((server) => `${listText(server.workers)} on ${server.name}`);
  const lines: string[] = [];
  if (verb === "on" && page !== undefined) {
    if (marker !== undefined) lines.push(`The app is closed since ${marker.closedAt} already.`);
    lines.push(
      `1. Visitors get ${page.file === undefined ? "OpsCrew's maintenance page" : `your page ${page.file} (SHA-256 ${page.sha256})`} on every address of the app, as "503 Service Unavailable".`,
      `2. The web copies finish the requests they have and stop, on ${listText(web)}.`,
      workers.length === 0
        ? "3. The app has no workers and no cron."
        : `3. The workers and cron stop, each once its job is done: ${workers.join("; ")}.`,
      "The app's databases, caches and queues keep running. Only `opscrew maintenance off` opens the app: a deploy or a restart of the server leaves it closed.",
    );
    if (created.length > 0) {
      lines.push(
        `The copies on servers created on demand (${listText([...created])}) stop too, and those servers are deleted.`,
      );
    }
    const balanced = servers.filter(({ front }) => front === "balancer").map(({ name }) => name);
    if (balanced.length > 0) {
      lines.push(
        `Behind the load balancer, a small container (${closedPageContainer(app)}) shows the page on ${listText(balanced)}, and goes when the app opens.`,
      );
    }
    if (input.reason !== undefined) {
      lines.push(
        `Reason, which visitors never see${input.kept === true ? ' (kept from before; `--reason ""` leaves it out)' : ""}: ${input.reason}`,
      );
    }
  } else {
    if (marker !== undefined) {
      lines.push(
        `Closed since ${marker.closedAt}${marker.reason === undefined ? "" : `: ${marker.reason}`}.`,
      );
    }
    if (input.stopped.length > 0) {
      lines.push(
        `\`opscrew stop\` stopped the app on ${listText([...input.stopped])} too: its databases start there first.`,
      );
    }
    lines.push(
      `1. The web copies start on ${listText(web)}, and each must pass its health check while nobody reaches it.`,
      workers.length === 0
        ? "2. The app has no workers and no cron."
        : `2. The workers and cron start: ${workers.join("; ")}.`,
      "3. Visitors get in again. If a copy fails its check, the app stays closed.",
    );
  }
  if (input.otherApps.length > 0) {
    lines.push(`Other apps on ${APP_SERVER} are not touched: ${listText([...input.otherApps])}.`);
  }
  for (const warning of input.warnings) lines.push(`Warning: ${warning}`);
  let total = 0;
  for (const { name } of servers) {
    const containers = [...(facts.get(name)?.app.containers ?? [])].sort(compareContainer);
    total += containers.length;
    lines.push(`Server ${name} now:`);
    if (containers.length === 0) lines.push("  (no containers)");
    for (const c of containers) lines.push(`  - ${c.service} (${c.id.slice(0, 12)}): ${c.state}`);
  }
  lines.push(
    `- Containers: ${total} on ${servers.length} ${servers.length === 1 ? "server" : "servers"}. This approval works once: a deploy, a start or a stop changes the containers and invalidates this hash.`,
    `Plan hash: ${planHash}`,
  );
  return {
    kind: "remote-exec",
    title:
      verb === "on"
        ? `Close the app ${app} in ${environment} for maintenance`
        : `Open the app ${app} in ${environment} after maintenance`,
    details: lines.join("\n"),
    planHash,
    ...(verb === "on" ? { confirmPhrase: app } : {}),
  };
}
