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
  describeHold,
  errorText,
  HOLD_STOPS,
  isPlanHash,
  listText,
  OpsCrewError,
  parseHold,
  sha256Hex,
} from "@opscrew/core";
import {
  canClose,
  closeFrontLines,
  type MaintenanceServer,
  maintenanceServers,
  maintenanceSite,
  openLines,
  PLAIN_PAGE,
  startWebLines,
  startWorkerLines,
  stopLines,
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
import { requireNoGameMigration } from "../game-migrate";
import { moveShell } from "../move/shells";
import { refusedBeforeChange } from "../previews/host";
import { NOTHING_CHANGED } from "../promote/shared";
import { requireNoLeftPool } from "../shared";
import { createdCopiesOf, stopCreatedCopies } from "../shared/created-copies";
import { refuseMailServer } from "../shared/mail-server";
import { otherAppsOnServer } from "../shares/guard";
import { requireNoDeployOrMove, snapshotRun } from "../snapshot/run";
import { type MaintenancePage, readMaintenancePage } from "./maintenance-page";
import { compareContainer, hashListed, idleServices, type PlannedContainer } from "./plan";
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
  refuseMailServer(
    await readArtifact("plan", deps.paths.files.plan),
    `opscrew maintenance ${verb}`,
    "a mail server has no maintenance page",
    "Its senders try again for days while it is off: `docker compose stop` in mailcow's folder stops it.",
  );
  const run = await snapshotRun(
    deps,
    services.github === undefined ? {} : { github: services.github },
  );
  const { plan, environment, flags } = run;
  const app = plan.app.name;
  const command = `opscrew maintenance ${verb}${flags}`;
  requireNoGameMigration(plan, command, { flags });
  const refused = maintenanceRefusal(plan, flags);
  if (refused !== undefined) throw refused;
  const page = verb === "on" ? await readMaintenancePage(deps.paths, plan) : undefined;
  const doing = verb === "on" ? "close the app" : "open the app";
  await requireNoDeployOrMove(run, doing, verb === "off" ? { opens: true } : {});

  const created = createdCopiesOf(plan).map((copy) => copy.server);
  if (verb === "on") {
    await requireNoLeftPool(deps, plan, {
      why: "it does not close the app: copies there would go on running",
      again: command,
    });
  }

  const servers = maintenanceServers(plan);
  const shells = new Map<string, RemoteExec>();
  const facts = new Map<string, ServerFacts>();
  const closedNow = () =>
    [...facts.values()].some(
      ({ app: f, proxy }) => f.closed !== undefined || proxy.page !== undefined,
    );

  for (const { name } of servers) {
    const docker = await reach(deps, plan, name, services, NOTHING_CHANGED);
    shells.set(name, docker);
    if (name === APP_SERVER && verb === "off") {
      await requireUnlocked(plan, docker, { what: doing, environment, flags, midMove: true });
    }
    facts.set(name, await readServer(deps, plan, docker, name));
    requireFree(facts.get(name)?.app, name, flags);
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

  const plannedServers = servers.map((server) => ({
    name: server.name,
    containers: factsOf(server.name).app.containers as readonly PlannedContainer[],
  }));
  const planHash = maintenanceHash({
    verb,
    app,
    environment,
    provider: plan.target.provider,
    ...(reason === undefined ? {} : { reason }),
    ...(page === undefined ? {} : { page: page.sha256 }),
    closed: servers.map(({ name }) => {
      const { app: f, proxy } = factsOf(name);
      return [name, f.closed ?? null, proxy.page ?? null];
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
  const warnings: string[] = [];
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
      servers,
      facts,
      created,
      otherApps,
      warnings,
      ...(reason === undefined ? {} : { reason }),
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
  const done = new Map<string, string[]>(servers.map(({ name }) => [name, []]));
  /** Runs one step on one server; the first there checks that its containers are the approved ones. */
  const step = async (
    server: MaintenanceServer,
    what: string,
    lines: readonly string[],
    more: Partial<Pick<MaintenanceStep, "closed" | "input">> = {},
  ): Promise<string[]> => {
    if (lines.length === 0) return [];
    const first = !touched.has(server.name);
    const said = await runMaintenanceStep(shellOf(server.name), {
      app,
      serverName: server.name,
      what,
      lines,
      ...(first ? { expected: containersFingerprint(factsOf(server.name).app.containers) } : {}),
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
    const why = reason ?? marker?.reason;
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

  // The autoscaler's stopped copies stay so: it starts them once the app is open.
  const awake = (server: MaintenanceServer) =>
    server.web && idleServices(onApp.app, server.name, ["app"]).length === 0;
  const opened: string[] = [];
  let opening = false;
  try {
    for (const server of web.filter(awake)) {
      deps.reporter.step(`Starting the web copy on server ${server.name} and checking its health`);
      await step(server, "start a healthy web copy", startWebLines(plan));
      done.get(server.name)?.push("app");
    }
    for (const server of withWorkers) {
      const wake = server.workers.filter(
        (name) => idleServices(onApp.app, server.name, [name]).length === 0,
      );
      if (wake.length === 0) continue;
      deps.reporter.step(`Starting ${listText(wake)} on server ${server.name}`);
      await step(
        server,
        `start ${listText(wake)}`,
        startWorkerLines(plan, server.name, onApp.app.activeWorkers),
      );
      done.get(server.name)?.push(...wake);
    }
    // The app's own server last: what its proxy still answers with the page never reaches a copy.
    opening = true;
    for (const server of [...servers.slice(1), ...servers.slice(0, 1)]) {
      deps.reporter.step(`Opening the app on server ${server.name}`);
      await step(server, "open the app", openLines(plan, server));
      if (server.front !== undefined) opened.push(server.name);
    }
  } catch (error) {
    // Nobody got in yet: what started goes back to how a closed app is.
    for (const server of opening ? [] : servers) {
      const again = done.get(server.name) ?? [];
      await step(server, "stop what started", stopLines(again), { closed: true }).catch(() => []);
    }
    throw await unfinished(deps, error, {
      command,
      opening: true,
      closed: true,
      opened,
      left: opening ? [] : await stillRunning(plan, servers, shells),
    });
  }
  const summary = `Opened the app ${app} in ${environment}: every web copy passed its health check before visitors got in.`;
  deps.reporter.success(summary);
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

/** A shell on one server; `state` says at its error what became of the app. */
async function reach(
  deps: PhaseDeps,
  plan: DeployPlan,
  name: string,
  services: AppControlServices,
  state: string,
): Promise<RemoteExec> {
  try {
    return await appControlDockerShell(deps, plan, name, services);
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
function requireFree(facts: AppControlFacts | undefined, name: string, flags: string): void {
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
    const { who, end } = describeHold(hold, flags);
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
    if (!proxy.site || proxy.oldPrograms.length > 0) {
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

/** The error of a run that stopped on its way: what failed, how the app is now, and how to go on. */
async function unfinished(
  deps: PhaseDeps,
  error: unknown,
  state: {
    command: string;
    opening: boolean;
    closed: boolean;
    left: readonly string[];
    /** The servers behind a load balancer that let visitors in already. */
    opened?: readonly string[];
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
  const opened = state.opened ?? [];
  return new OpsCrewError(
    base.code,
    opened.length > 0
      ? `${base.message} The app is open on ${listText([...opened])} and still closed on the others.`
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
  reason?: string;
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
    if (input.reason !== undefined) {
      lines.push(`Reason, which visitors never see: ${input.reason}`);
    }
  } else {
    if (marker !== undefined) {
      lines.push(
        `Closed since ${marker.closedAt}${marker.reason === undefined ? "" : `: ${marker.reason}`}.`,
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
