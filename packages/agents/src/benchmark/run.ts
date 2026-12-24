/**
 * `opscrew benchmark` (feature 106): looks at the server, shows the plan, and after an approval
 * bound to the plan's hash runs it there, follows it and makes the report. The run belongs to the
 * server: a connection that drops, or a computer that goes away, changes nothing, and any computer
 * with the login can fetch the report by the run's id.
 */
import { randomBytes } from "node:crypto";
import {
  type BenchmarkEvent,
  type BenchmarkPlan,
  type BenchmarkRemoval,
  BenchmarkRunIdSchema,
  benchmarkPlanHash,
  probePrivilege,
  REPORT_WAIT_SECONDS,
  readBenchmark,
  runningBenchmark,
  startBenchmark,
  stopBenchmark,
} from "@opscrew/connector-ssh-host";
import { describeHold, OpsCrewError, parseHold } from "@opscrew/core";
import { APP_SERVER, type DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { refusedBeforeChange } from "../previews/host";
import { moveInProgress } from "../provision/guard";
import {
  type BenchmarkServer,
  type BenchmarkServices,
  benchmarkServer,
  readBenchmarkFacts,
} from "./look";
import { besideBenchmark, ServerBusyError } from "./refusal";
import {
  type BenchmarkPlanFile,
  type BenchmarkReport,
  noteIn,
  noteOf,
  planFileOf,
  reportOf,
} from "./report";
import { readBenchmarkStore, withReport, writeBenchmarkStore } from "./store";
import { type BenchmarkJob, chooseTests, type TestChoice, testTitle } from "./tests";
import { planText } from "./text";

/** M-Lab asks for no more tests a day from one client (FR-10619, decision 14). */
export const INTERNET_TESTS_A_DAY = 4;
const DAY_MS = 86_400_000;

/** How often a server that doesn't answer is asked again, and after how long. */
const RETRIES = 8;
const RETRY_WAIT_MS = 15_000;

/** Stand-ins in tests; each defaults to the real one. */
export interface RunBenchmarkServices extends BenchmarkServices {
  sleep?: (ms: number) => Promise<void>;
  /** A new run's id. */
  runId?: () => string;
}

export interface BenchmarkOptions {
  /** `--server-name`: one of the app's extra servers instead of the app's own. */
  server?: string;
  /** `--for`: what the server is for, beside what runs there. */
  jobs?: readonly BenchmarkJob[];
  /** `--internet`: the user agreed to M-Lab's terms (`INTERNET_TERMS`). */
  internet?: boolean;
  /** `--run-id`: the id a `--plan-only` run proposed. */
  runId?: string;
  /** `--previous`: a report to compare with, beside those kept on this computer. */
  previous?: BenchmarkReport;
  /** Aborted by Ctrl+C: the run is stopped, and what was measured is still reported. */
  signal?: AbortSignal;
  services?: RunBenchmarkServices;
}

/** A plan nobody approved yet. */
export interface BenchmarkOffer {
  server: BenchmarkServer;
  choice: TestChoice;
  file: BenchmarkPlanFile;
  /** What the user approves, as text. */
  text: string;
}

/** What {@link runBenchmark} and {@link fetchBenchmark} give back. */
export interface BenchmarkResult {
  report: BenchmarkReport;
  /** Why loads failed, in their tools' own words: for the terminal only. */
  details: string[];
}

/** The id of a run, as `--run-id`, `--fetch` and `--stop` take it. @throws OpsCrewError. */
export function parseRunId(text: string): string {
  const parsed = BenchmarkRunIdSchema.safeParse(text.trim().toLowerCase());
  if (parsed.success) return parsed.data;
  throw new OpsCrewError("INVALID_INPUT", `"${text}" is no id of a benchmark.`, {
    hint: "It has 12 characters, 0 to 9 and a to f; the plan and the report name it as runId.",
  });
}

const flagsOf = async (deps: PhaseDeps, server: string | undefined): Promise<string> =>
  `${server === undefined ? "" : ` --server-name ${server}`}${await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app)}`;

/** The refusal while the app moves between servers: what is measured would soon be another place. */
function requireNoMove(plan: DeployPlan | undefined): void {
  const move = plan === undefined ? undefined : moveInProgress(plan);
  if (plan === undefined || (move === undefined && plan.move === undefined)) return;
  throw new ServerBusyError(
    `${move?.message ?? `${plan.move?.service} moves between the app's servers.`} OpsCrew runs no benchmark meanwhile. Nothing was changed.`,
    { what: "move", app: plan.app.name },
    move?.hint ?? "`opscrew status` names the move's next command. Finish it, then try again.",
  );
}

/**
 * Looks at the server and makes the plan of its benchmark; it changes nothing.
 * @throws ServerBusyError while a benchmark or a move is at work, and OpsCrewError for a target
 * without a server, a server too small, or a fifth internet test in a day.
 */
export async function offerBenchmark(
  deps: PhaseDeps,
  options: BenchmarkOptions = {},
): Promise<BenchmarkOffer> {
  const now = deps.clock.now();
  if (options.internet === true) {
    const store = await readBenchmarkStore(deps.paths);
    const today = store.internet.filter((at) => now.getTime() - Date.parse(at) < DAY_MS);
    if (today.length >= INTERNET_TESTS_A_DAY) {
      throw refusedBeforeChange(
        "PHASE_PRECONDITION",
        `The internet speed was measured ${INTERNET_TESTS_A_DAY} times in the last 24 hours, and M-Lab asks for no more than that.`,
        "Leave --internet out, or try again tomorrow.",
      );
    }
  }
  const server = await benchmarkServer(deps, options.server, options.services);
  requireNoMove(server.plan);
  await requireRoot(server);
  const facts = await readBenchmarkFacts(deps, server);
  if (facts.running !== undefined) {
    const { id, ends } = facts.running;
    throw besideBenchmark(
      { run: id, ...(ends === undefined ? {} : { ends }) },
      "start another one",
      now,
      await flagsOf(deps, options.server),
    );
  }
  if (options.previous !== undefined) {
    if (options.previous.serverId === null || options.previous.serverId !== facts.serverId) {
      throw refusedBeforeChange(
        "INVALID_INPUT",
        "The report given with --previous is of another server, so its figures can't be compared.",
        "Give a report of this server, or leave --previous out.",
      );
    }
  }
  const choice = chooseTests({
    facts,
    server: server.name,
    environment: deps.paths.environment,
    ...(server.plan === undefined ? {} : { plan: server.plan }),
    ...(options.jobs === undefined ? {} : { jobs: options.jobs }),
    ...(options.internet === true ? { internet: true } : {}),
  });
  const file = planFileOf(choice, {
    runId: options.runId ?? options.services?.runId?.() ?? randomBytes(6).toString("hex"),
    cliVersion: deps.version,
    createdAt: now,
    leftovers: facts.leftovers.length > 0,
    reportWaitsSeconds: REPORT_WAIT_SECONDS,
  });
  return { server, choice, file, text: planText(file, choice.plan) };
}

/** Refuses a login that can't become root, before the user approves a run that couldn't start. */
async function requireRoot(server: BenchmarkServer): Promise<void> {
  const privilege = await probePrivilege(server.remote);
  if (privilege === "root" || privilege === "sudo") return;
  if (privilege === "docker" && server.rootImage !== undefined) return;
  throw refusedBeforeChange(
    "PHASE_PRECONDITION",
    "OpsCrew's login on the server is not root and can't run sudo without a password, which a benchmark needs: its runner limits what the tests may use, and removes them.",
    "Give the login passwordless sudo, or name root (or a user that has it) in `opscrew interview`.",
  );
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** What is known of a run once it ended. */
interface Followed {
  events: BenchmarkEvent[];
  /** The server had no log any more before the run's end was read. */
  lost: boolean;
}

/**
 * Reads the run's log until it ends, telling the user which test runs. When the user aborts, the
 * run is stopped and the rest of its log read. A server that doesn't answer is asked again for
 * about two minutes.
 */
async function follow(
  deps: PhaseDeps,
  server: BenchmarkServer,
  runId: string,
  plan: BenchmarkPlan | undefined,
  options: BenchmarkOptions,
): Promise<Followed> {
  const sleep = options.services?.sleep ?? wait;
  const { signal } = options;
  const events: BenchmarkEvent[] = [];
  let tests = plan?.tests;
  let from = 1;
  let failures = 0;
  let stopped = false;
  let shown = -1;
  const aborted =
    signal === undefined
      ? new Promise<never>(() => {})
      : new Promise<"aborted">((resolve) => {
          if (signal.aborted) resolve("aborted");
          signal.addEventListener("abort", () => resolve("aborted"), { once: true });
        });
  for (;;) {
    const reading = readBenchmark(server.remote, runId, from);
    // One that is left behind by an abort may still fail.
    reading.catch(() => {});
    const result = await (stopped ? reading : Promise.race([reading, aborted])).catch(
      (error: unknown) => ({ error }),
    );
    if (!stopped && (result === "aborted" || signal?.aborted === true)) {
      stopped = true;
      deps.reporter.step("Stopping the benchmark and removing what it brought");
      await stopBenchmark(server.remote, { ...rootOf(server), run: runId });
      continue;
    }
    if (result === "aborted") continue;
    if ("error" in result) {
      failures += 1;
      if (failures > RETRIES) {
        throw new OpsCrewError(
          "COMMAND_FAILED",
          "The server stopped answering while the benchmark runs. The run goes on there and removes everything at its end.",
          {
            hint: `Run \`opscrew benchmark --fetch ${runId}${await flagsOf(deps, options.server)}\` within a day, once the server answers.`,
            cause: result.error,
          },
        );
      }
      if (failures === 1) {
        deps.reporter.warn(
          "The server doesn't answer just now. The benchmark goes on without the connection; OpsCrew asks again.",
        );
      }
      await sleep(RETRY_WAIT_MS);
      continue;
    }
    failures = 0;
    from = result.next;
    events.push(...result.events);
    tests ??= noteIn(events)?.plan.tests;
    // The test at work now: the tools are there, and as many as ended are through.
    const through = events.filter((event) => event.event === "end").length;
    const next = tests?.[through];
    if (
      result.state === "working" &&
      !stopped &&
      through !== shown &&
      next !== undefined &&
      events.some((event) => event.event === "tools")
    ) {
      shown = through;
      deps.reporter.step(
        `Test ${through + 1} of ${tests?.length}: ${testTitle(next)} (about ${next.seconds} s)`,
      );
    }
    if (result.state !== "working") {
      return { events, lost: result.state === "gone" };
    }
  }
}

const rootOf = (server: BenchmarkServer) =>
  server.rootImage === undefined ? {} : { rootImage: server.rootImage };

/** Checks that nothing is left, makes the report, keeps it here, and lets go of the server's copy. */
async function finish(
  deps: PhaseDeps,
  server: BenchmarkServer,
  runId: string,
  followed: Followed,
  known: TestChoice | undefined,
  options: BenchmarkOptions,
): Promise<BenchmarkResult> {
  const { events, lost } = followed;
  const note = noteIn(events) ?? (known === undefined ? undefined : noteIn([noteEvent(known)]));
  if (note === undefined) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `OpsCrew can't read the report of the benchmark ${runId} on the server.`,
      { hint: "Run `opscrew benchmark` again for a new one." },
    );
  }
  let removal: Pick<BenchmarkRemoval, "clean" | "left">;
  try {
    removal = await stopBenchmark(server.remote, { ...rootOf(server), run: runId });
  } catch {
    // The run's own last words, when the server doesn't answer any more.
    const clean = events.some((event) => event.event === "cleaned");
    removal = { clean, left: clean ? [] : ["files"] };
  }
  const store = await readBenchmarkStore(deps.paths);
  const { report, details } = reportOf(events, {
    runId,
    cliVersion: deps.version,
    plan: note.plan,
    skipped: note.skipped,
    removal,
    now: deps.clock.now(),
    ...(lost ? { lost } : {}),
    previous: [...store.reports, ...(options.previous === undefined ? [] : [options.previous])],
  });
  await writeBenchmarkStore(deps.paths, withReport(store, report));
  await stopBenchmark(server.remote, { ...rootOf(server), run: runId, forget: runId }).catch(
    // It goes by itself after a day.
    () => undefined,
  );
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: "benchmark ended",
    target: `server ${server.name}`,
    decision: "allow",
    detail: `${runId}: ${report.outcome}${report.reason === null ? "" : ` (${report.reason.code})`}, ${report.cleanup.complete ? "everything removed" : "something is left"}`,
  });
  return { report, details: details.map((text) => deps.redactor.redact(text)) };
}

const noteEvent = (choice: TestChoice): BenchmarkEvent => ({
  at: 0,
  event: "note",
  text: noteOf(choice),
});

/**
 * Runs `offer` once the user approved it: `deps.approvals` asks, bound to the plan's hash.
 * @throws ServerBusyError when something else is at work on the server by then, and OpsCrewError
 * when it isn't approved or the server fails; nothing of the run is left there then.
 */
export async function runBenchmark(
  deps: PhaseDeps,
  offer: BenchmarkOffer,
  options: BenchmarkOptions = {},
): Promise<BenchmarkResult> {
  const { server, choice, file, text } = offer;
  const { plan } = choice;
  const hash = benchmarkPlanHash(plan);
  const approval = await deps.approvals.request({
    kind: "host-apply",
    title: `Benchmark ${file.server === "app" ? "the app's server" : `the server ${file.server}`}`,
    details: text,
    planHash: hash,
  });
  if (!approval.approved) {
    throw new OpsCrewError(
      "APPROVAL_REFUSED",
      `The benchmark was not run${approval.reason === undefined ? "" : `: ${approval.reason}`}. Nothing was changed.`,
      {
        hint: `Run \`opscrew benchmark${await flagsOf(deps, options.server)}\` again and approve it, or pass --approve ${hash} in a script.`,
      },
    );
  }
  await deps.approvals.assertApprovedHostPlan(hash);
  const store = await readBenchmarkStore(deps.paths);
  const internet = plan.tests.some((test) => test.kind === "internet");
  const { runId } = file;
  // Kept before the start: a computer that goes away right after it finds the run again.
  await writeBenchmarkStore(deps.paths, {
    ...store,
    pending: { runId, server: server.name },
    internet: [
      ...store.internet.filter((at) => deps.clock.now().getTime() - Date.parse(at) < DAY_MS),
      ...(internet ? [deps.clock.now().toISOString()] : []),
    ],
  });
  const forgetPending = () => writeBenchmarkStore(deps.paths, store);
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: "run a benchmark",
    target: `server ${server.name}`,
    decision: "approved",
    detail: `${runId}, plan ${hash}`,
  });
  deps.reporter.step("Starting the benchmark: its tools come first (about a minute)");
  let started: Awaited<ReturnType<typeof startBenchmark>>;
  try {
    started = await startBenchmark(server.remote, {
      plan,
      run: runId,
      approvedHash: hash,
      note: noteOf(choice),
      ...rootOf(server),
    });
  } catch (error) {
    // A start that was cut off may have got further than its answer.
    const removal = await stopBenchmark(server.remote, {
      ...rootOf(server),
      run: runId,
      forget: runId,
    }).catch(() => undefined);
    if (removal?.clean === true) await forgetPending();
    throw error;
  }
  if (!started.started) {
    await forgetPending();
    throw await refusalOf(deps, started.refusal, options);
  }
  return finish(
    deps,
    server,
    runId,
    await follow(deps, server, runId, plan, options),
    choice,
    options,
  );
}

async function refusalOf(
  deps: PhaseDeps,
  refusal: Extract<Awaited<ReturnType<typeof startBenchmark>>, { started: false }>["refusal"],
  options: BenchmarkOptions,
): Promise<OpsCrewError> {
  const flags = await flagsOf(deps, options.server);
  switch (refusal.why) {
    case "running":
      return refusal.run === undefined
        ? new ServerBusyError(
            "A benchmark is at work on the server. Nothing was changed.",
            { what: "benchmark" },
            "Wait a minute, then try again.",
          )
        : besideBenchmark(
            { ...refusal, run: refusal.run },
            "start another one",
            deps.clock.now(),
            flags,
          );
    case "held": {
      const { who, end } = describeHold(parseHold(refusal.line), flags);
      return new ServerBusyError(
        `${who} holds the app ${refusal.app} on the server, so no benchmark was started. Nothing was changed.`,
        { what: "hold", app: refusal.app },
        end,
      );
    }
    case "busy":
      return new ServerBusyError(
        `A deploy, a snapshot or another command is at work on the app ${refusal.app} there, so no benchmark was started. Nothing was changed.`,
        { what: "app-command", app: refusal.app },
        "Wait until it ends, then try again.",
      );
    case "used":
      return new OpsCrewError(
        "INVALID_INPUT",
        "There was a benchmark with this run id already, and its report waits on the server. Nothing was changed.",
        {
          hint: "Fetch it with `opscrew benchmark --fetch <run id>`, or run the benchmark without --run-id.",
        },
      );
  }
}

/**
 * The run this computer started and never read to its end, if there is one: followed to its end,
 * or its report fetched. `undefined` when there is none, when `options` name another server or run
 * id, or when the server has nothing of it any more.
 */
export async function resumeBenchmark(
  deps: PhaseDeps,
  options: BenchmarkOptions = {},
): Promise<BenchmarkResult | undefined> {
  const store = await readBenchmarkStore(deps.paths);
  const { pending } = store;
  if (
    pending === undefined ||
    pending.server !== (options.server ?? APP_SERVER) ||
    (options.runId !== undefined && options.runId !== pending.runId)
  ) {
    return undefined;
  }
  const server = await benchmarkServer(deps, pending.server, options.services);
  const first = await readBenchmark(server.remote, pending.runId, 1);
  if (first.state === "gone") {
    const { pending: _pending, ...rest } = store;
    await writeBenchmarkStore(deps.paths, rest);
    deps.reporter.warn(
      "The report of your last benchmark is no longer on the server: it waits there for a day, and not over a restart.",
    );
    return undefined;
  }
  deps.reporter.step(
    first.state === "working"
      ? "Your last benchmark still runs: OpsCrew follows it to its end"
      : "Your last benchmark ended without this computer: here is its report",
  );
  const plan = noteIn(first.events)?.plan;
  const followed = await follow(deps, server, pending.runId, plan, options);
  return finish(deps, server, pending.runId, followed, undefined, options);
}

/**
 * The report of the finished run `runId`, from this computer or from the server (FR-10621).
 * @throws ServerBusyError while the run is still at work, and OpsCrewError `PHASE_PRECONDITION` when
 * the server has nothing of it any more.
 */
export async function fetchBenchmark(
  deps: PhaseDeps,
  runId: string,
  options: BenchmarkOptions = {},
): Promise<BenchmarkResult> {
  const kept = (await readBenchmarkStore(deps.paths)).reports.find((one) => one.runId === runId);
  if (kept !== undefined) return { report: kept, details: [] };
  const server = await benchmarkServer(deps, options.server, options.services);
  const first = await readBenchmark(server.remote, runId, 1);
  if (first.state === "gone") {
    throw refusedBeforeChange(
      "PHASE_PRECONDITION",
      `The server has no report of a benchmark ${runId}.`,
      "A report waits there for a day, until it is fetched or the server restarts. Run `opscrew benchmark` for a new one.",
    );
  }
  if (first.state === "working") {
    const running = (await runningBenchmark(server.remote)) ?? { run: runId };
    throw new ServerBusyError(
      `The benchmark ${runId} still runs, so there is no report yet.`,
      besideBenchmark(running, "", deps.clock.now()).running,
      `Fetch it when it's through, or stop it with \`opscrew benchmark --stop ${runId}\`: what was measured until then is reported.`,
    );
  }
  return finish(deps, server, runId, { events: first.events, lost: false }, undefined, options);
}

/** What {@link endBenchmark} did. */
export interface BenchmarkEnd {
  /** The run that was asked for, or found. */
  runId?: string;
  removal: BenchmarkRemoval;
}

/**
 * `--stop`: ends the benchmark at work (with `runId`, only that one) and removes whatever any
 * benchmark left on the server. A stopped run's report waits there to be fetched.
 * @throws ServerBusyError when another run than `runId` is at work.
 */
export async function endBenchmark(
  deps: PhaseDeps,
  runId: string | undefined,
  options: BenchmarkOptions = {},
): Promise<BenchmarkEnd> {
  const server = await benchmarkServer(deps, options.server, options.services);
  const running = await runningBenchmark(server.remote);
  deps.reporter.step("Stopping the benchmark on the server and removing what it brought");
  const removal = await stopBenchmark(server.remote, {
    ...rootOf(server),
    ...(runId === undefined ? {} : { run: runId }),
  });
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: "stop a benchmark and remove what is left of any",
    target: `server ${server.name}`,
    decision: "allow",
    detail:
      removal.other !== undefined
        ? "another run is at work"
        : removal.clean
          ? "nothing is left"
          : "something is left",
  });
  if (removal.other !== undefined) {
    throw besideBenchmark(
      removal.other,
      `stop ${runId}`,
      deps.clock.now(),
      await flagsOf(deps, options.server),
    );
  }
  const found = runId ?? running?.run;
  return { ...(found === undefined ? {} : { runId: found }), removal };
}
