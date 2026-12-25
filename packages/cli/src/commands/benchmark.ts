import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  BENCHMARK_FILE_VERSION,
  BENCHMARK_JOBS,
  type BenchmarkOptions,
  type BenchmarkReport,
  type BenchmarkResult,
  type BenchmarkStarted,
  benchmarkServer,
  describeFacts,
  endBenchmark,
  fetchBenchmark,
  INTERNET_TERMS,
  INTERNET_TESTS_A_DAY,
  launchBenchmark,
  offerBenchmark,
  type PhaseDeps,
  parseJobs,
  parseReport,
  parseRunId,
  readBenchmarkFacts,
  reportText,
  resumeBenchmark,
  runBenchmark,
  ServerBusyError,
} from "@opscrew/agents";
import type { ApprovalHandler, Clock } from "@opscrew/contracts";
import { isUserFacingError, listText, OpsCrewError } from "@opscrew/core";
import type { Command } from "commander";
import { NonInteractiveApprovalHandler } from "../approval";
import type { CliContext } from "../context";
import { createPhaseDeps, servicesOf } from "../deps";
import { CliExit, REFUSED_EXIT_CODE } from "../exit";
import { quietReporter } from "../reporter";
import { collect, printPlanHashes, runPhaseCommand } from "../ui/deploy";
import { type AppEnvFlags, addEnvOption, chooseEnvironment } from "../ui/environment";
import { stopSignal } from "../ui/stop";
import { checkApproveFlags } from "./provision";

interface BenchmarkFlags extends AppEnvFlags {
  serverName?: string;
  for?: string;
  check?: boolean;
  planOnly?: boolean;
  approve?: string[];
  /** `--no-wait`: end once the run is at work on the server. */
  wait?: boolean;
  runId?: string;
  fetch?: string;
  stop?: string | true;
  internet?: boolean;
  internetTerms?: boolean;
  previous?: string;
  json?: boolean;
}

const SUMMARY =
  "Measure what a server can do for the app on it: CPU, memory, disk and its services";

const invalid = (message: string, hint: string) =>
  new OpsCrewError("INVALID_INPUT", message, { hint });

/** What every JSON document of this command says of itself. */
const document = (ctx: CliContext, kind: string) => ({
  kind: `opscrew-benchmark-${kind}`,
  schemaVersion: BENCHMARK_FILE_VERSION,
  cliVersion: ctx.version,
});

const printJson = (ctx: CliContext, value: object): void =>
  ctx.stdout(`${JSON.stringify(value, null, 2)}\n`);

/** Refuses flags that ask for two things at once, before anything runs. */
function checkFlags(flags: BenchmarkFlags, hashes: readonly string[]): void {
  const modes = [
    ...(flags.check === true ? ["--check"] : []),
    ...(flags.planOnly === true ? ["--plan-only"] : []),
    ...(flags.fetch === undefined ? [] : ["--fetch"]),
    ...(flags.stop === undefined ? [] : ["--stop"]),
    ...(flags.internetTerms === true ? ["--internet-terms"] : []),
  ];
  if (modes.length > 1) {
    throw invalid(`${listText(modes)} don't go together.`, `Use only ${modes[0]}, or another one.`);
  }
  const [mode] = modes;
  const plans = mode === undefined || mode === "--plan-only";
  const only = (given: boolean, flag: string) => {
    if (given && !plans) {
      throw invalid(`${flag} doesn't go with ${mode}.`, `Leave ${flag} out, or leave ${mode} out.`);
    }
  };
  only(hashes.length > 0, "--approve");
  only(flags.for !== undefined, "--for");
  only(flags.internet === true, "--internet");
  only(flags.runId !== undefined, "--run-id");
  only(flags.previous !== undefined, "--previous");
  if (flags.wait === false) {
    if (mode !== undefined) {
      throw invalid(
        `--no-wait doesn't go with ${mode}.`,
        `Leave --no-wait out, or leave ${mode} out.`,
      );
    }
    if (hashes.length === 0) {
      throw invalid(
        "--no-wait needs the hash of the plan you approve.",
        "Run it with --plan-only first, then with --approve <hash> --no-wait.",
      );
    }
    if (flags.previous !== undefined) {
      throw invalid(
        "--previous doesn't go with --no-wait: only a run you wait for is compared with that file.",
        "Leave --previous or --no-wait out.",
      );
    }
  }
  if (flags.json !== true) return;
  if (mode === "--check") {
    throw invalid(
      "--check has no JSON.",
      "Use --plan-only --json: the plan names the server and what it can't be tested for.",
    );
  }
  if (mode === undefined && hashes.length === 0) {
    throw invalid(
      "With --json OpsCrew asks nothing, so a run needs the hash of the plan you approve.",
      "Run it with --plan-only --json first, then with --json --approve <hash>.",
    );
  }
}

/** The report in `file`, given with `flag` (`--previous`, advise's `--benchmark`). */
export async function readReportFile(
  ctx: CliContext,
  file: string,
  flag: string,
): Promise<BenchmarkReport> {
  const text = await readFile(path.resolve(ctx.cwd, file), "utf8").catch((cause: unknown) => {
    throw new OpsCrewError("INVALID_INPUT", `OpsCrew can't read ${file}.`, {
      hint: `Give ${flag} the file of a report, as \`opscrew benchmark --json\` printed it.`,
      cause,
    });
  });
  return parseReport(text);
}

/** The error as a script or the hosted dashboard reads it. */
function errorDocument(ctx: CliContext, error: unknown): object {
  const redact = (text: string) => ctx.redactor.redact(text);
  const known = isUserFacingError(error);
  return {
    ...document(ctx, "error"),
    error: {
      code: known ? error.code : "INTERNAL",
      message: redact(error instanceof Error ? error.message : String(error)),
      ...(known && error.hint !== undefined ? { hint: redact(error.hint) } : {}),
      ...(error instanceof ServerBusyError ? { running: error.running } : {}),
    },
  };
}

/** Prints a report. A run that did not complete ends with exit code 1, a fetched report doesn't. */
function printReport(
  ctx: CliContext,
  json: boolean,
  { report, details }: BenchmarkResult,
  flags: string,
): void {
  if (json) {
    printJson(ctx, report);
    return;
  }
  ctx.stdout(`\n${reportText(report, flags)}\n`);
  // The tools' own words, only here: they may name what a report must not.
  for (const detail of details) ctx.reporter.warn(detail);
}

/** What `--no-wait` prints; `again` is the command for this server. */
function printStarted(
  ctx: CliContext,
  json: boolean,
  started: BenchmarkStarted,
  again: string,
): void {
  if (json) {
    printJson(ctx, { ...document(ctx, "started"), ...started });
    return;
  }
  const { runId } = started;
  const time = (at: string) => `${at.slice(11, 16)} UTC`;
  ctx.stdout(
    `${[
      `The benchmark ${runId} is at work on the server. It goes on without this computer and removes everything it brought at its end.`,
      `It should end at about ${time(started.endsAt)}, and at ${time(started.latestEnd)} at the latest.`,
      `Its report, once it ended and within a day: \`${again} --fetch ${runId}\``,
      `To stop it: \`${again} --stop ${runId}\``,
    ].join("\n")}\n`,
  );
}

/** Follows a run of this computer that was cut off, else plans one, asks and runs it. */
const measure = (
  ctx: CliContext,
  deps: PhaseDeps,
  options: BenchmarkOptions,
): Promise<BenchmarkResult> =>
  withStop(
    ctx,
    options,
    async (running) =>
      (await resumeBenchmark(deps, running)) ??
      (await runBenchmark(deps, await offerBenchmark(deps, running), running)),
  );

/** Does `work` with `options` that Ctrl+C reaches. */
async function withStop<T>(
  ctx: CliContext,
  options: BenchmarkOptions,
  work: (options: BenchmarkOptions) => Promise<T>,
): Promise<T> {
  const stop = stopSignal(ctx);
  try {
    return await work({ ...options, signal: stop.signal });
  } finally {
    stop.release();
  }
}

/**
 * The interview's offer (FR-10617): measures the user's own server once they answered yes. The
 * interview is through by then, so nothing here fails it: a refusal or an error is a warning.
 */
export async function measureAfterInterview(
  ctx: CliContext,
  deps: PhaseDeps,
  options: { internet: boolean; flag: string },
): Promise<void> {
  const services = servicesOf(ctx).benchmark;
  try {
    const result = await measure(ctx, deps, {
      ...(options.internet ? { internet: true } : {}),
      ...(services === undefined ? {} : { services }),
    });
    printReport(ctx, false, result, options.flag);
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    const hint = error.hint === undefined ? "" : ` ${error.hint}`;
    ctx.reporter.warn(
      `The server was not measured: ${error.message}${hint} Your answers are saved; \`opscrew benchmark${options.flag}\` measures it at any time.`,
    );
  }
}

async function run(ctx: CliContext, flags: BenchmarkFlags): Promise<void> {
  const json = flags.json === true;
  const hashes = checkApproveFlags("benchmark", flags, "opscrew benchmark --plan-only");
  checkFlags(flags, hashes);
  if (flags.internetTerms === true) {
    const { trafficMb, ...terms } = INTERNET_TERMS;
    if (json) {
      printJson(ctx, {
        ...document(ctx, "internet-terms"),
        ...terms,
        trafficBytes: trafficMb * 1_000_000,
        testsADay: INTERNET_TESTS_A_DAY,
      });
    } else {
      ctx.stdout(
        `${terms.consent}\n\n\`opscrew benchmark --internet\` measures it, at most ${INTERNET_TESTS_A_DAY} times a day.\n`,
      );
    }
    return;
  }
  const server = flags.serverName?.trim() || undefined;
  const common: BenchmarkOptions = {
    ...(server === undefined ? {} : { server }),
    ...(flags.for === undefined ? {} : { jobs: parseJobs(flags.for) }),
    ...(flags.internet === true ? { internet: true } : {}),
    ...(flags.runId === undefined ? {} : { runId: parseRunId(flags.runId) }),
    ...(flags.previous === undefined
      ? {}
      : { previous: await readReportFile(ctx, flags.previous, "--previous") }),
  };
  const fetched = flags.fetch === undefined ? undefined : parseRunId(flags.fetch);
  const stopped = typeof flags.stop === "string" ? parseRunId(flags.stop) : undefined;
  const { app, name, flag } = await chooseEnvironment(ctx, flags, "benchmark");
  const services = servicesOf(ctx).benchmark;
  const options: BenchmarkOptions = { ...common, ...(services === undefined ? {} : { services }) };
  const deps = createPhaseDeps(ctx, {
    ai: false,
    app,
    environment: name,
    approveHashes: hashes,
    ...(json ? { reporter: quietReporter(ctx.reporter) } : {}),
    // A hash given is the approval, in a terminal too.
    ...(hashes.length === 0
      ? {}
      : {
          wrapApprovals: (_base: ApprovalHandler, clock: Clock) =>
            new NonInteractiveApprovalHandler({
              approvePlanHashes: hashes,
              approver: "--approve flag",
              clock,
            }),
        }),
  });
  const again = `opscrew benchmark${server === undefined ? "" : ` --server-name ${server}`}${flag}`;

  if (flags.check === true) {
    const chosen = await benchmarkServer(deps, server, services);
    const facts = await readBenchmarkFacts(deps, chosen);
    ctx.stdout(`${describeFacts(facts).join("\n")}\n\nNothing was changed.\n`);
    return;
  }
  if (fetched !== undefined) {
    printReport(ctx, json, await fetchBenchmark(deps, fetched, options), flag);
    return;
  }
  if (flags.stop !== undefined) {
    const { runId, removal } = await endBenchmark(deps, stopped, options);
    if (json) {
      printJson(ctx, {
        ...document(ctx, "stop"),
        runId: runId ?? null,
        found: removal.found,
        cleanup: { complete: removal.clean, left: removal.left },
      });
    } else {
      const lines = removal.found
        ? [
            runId === undefined
              ? "No benchmark ran on the server, but an earlier one had left something there."
              : "The benchmark is stopped.",
            removal.clean
              ? "Everything it brought to the server is removed."
              : `Still on the server: ${listText(removal.left)}. Run \`${again} --stop\` again in a minute.`,
            ...(runId === undefined
              ? []
              : [`What it measured until then: \`${again} --fetch ${runId}\`, within a day.`]),
          ]
        : ["No benchmark runs on the server, and none left anything there."];
      ctx.stdout(`${lines.join("\n")}\n`);
    }
    if (!removal.clean) throw new CliExit(REFUSED_EXIT_CODE);
    return;
  }

  if (flags.planOnly === true) {
    ctx.report?.markPlanOnly();
    const { file, text } = await offerBenchmark(deps, options);
    const planned = [{ label: "host plan of the benchmark", hash: file.hash }];
    const approve = [
      again,
      ...(flags.for === undefined ? [] : [`--for ${flags.for}`]),
      ...(flags.internet === true ? ["--internet"] : []),
      ...(flags.previous === undefined ? [] : [`--previous ${flags.previous}`]),
      `--approve ${file.hash}`,
    ].join(" ");
    if (json) {
      ctx.report?.recordPlannedHashes(planned, approve);
      printJson(ctx, file);
    } else {
      ctx.stdout(`\n${text}\n`);
      printPlanHashes(ctx, planned, approve);
    }
    return;
  }

  if (flags.wait === false) {
    // An earlier run of this computer isn't followed first: that would wait for it.
    const launched = await withStop(ctx, options, async (running) =>
      launchBenchmark(deps, await offerBenchmark(deps, running), running),
    );
    if ("started" in launched) {
      printStarted(ctx, json, launched.started, again);
      return;
    }
    return conclude(ctx, json, launched, flag);
  }
  conclude(ctx, json, await measure(ctx, deps, options), flag);
}

/** Prints the report of a run that is over; one that did not complete ends with exit code 1. */
function conclude(ctx: CliContext, json: boolean, result: BenchmarkResult, flag: string): void {
  printReport(ctx, json, result, flag);
  if (result.report.outcome !== "completed") throw new CliExit(REFUSED_EXIT_CODE);
}

/**
 * `opscrew benchmark` (feature 106): looks at the server, shows what it would test, and after an
 * approval bound to the plan's SHA-256 hash runs it, follows it and prints the report. Exit codes:
 * 0 done, 1 refused, not approved, or a run that did not complete (its report is still printed),
 * 2 error. With `--json`, stdout holds one JSON document, also for an error.
 */
export function register(program: Command, ctx: CliContext): void {
  const command = program
    .command("benchmark")
    .summary(SUMMARY)
    .description(
      [
        SUMMARY,
        "",
        "OpsCrew looks at the server, picks the tests that matter for what runs there, and shows",
        "how long they take, what they use and which apps get slower meanwhile. After you approve,",
        "they run one at a time. Nothing is installed, everything the run brought is removed at its",
        "end, and no test touches an app's database, files or volumes. The run belongs to the",
        "server: when the connection drops it goes on, and its report waits there for a day.",
      ].join("\n"),
    )
    .option("--server-name <name>", "Measure one of the app's extra servers")
    .option(
      "--for <jobs>",
      `What the server is for, beside what runs there, separated by commas: ${BENCHMARK_JOBS.join(", ")}`,
    )
    .option("--check", "Only look at the server and say what is there; run nothing")
    .option("--plan-only", "Show the plan and its SHA-256 hash without running anything")
    .option("--approve <hash>", "Run the plan with this SHA-256 hash without asking", collect)
    .option(
      "--no-wait",
      "With --approve: end once the benchmark is at work on the server; --fetch gets its report",
    )
    .option("--run-id <id>", "The run's id, as the plan proposed it (12 characters 0-9, a-f)")
    .option("--fetch <id>", "Print the report of the finished run with this id")
    .option("--stop [id]", "Stop the benchmark at work, or only this one, and remove what is left")
    .option(
      "--internet",
      "Also measure the internet speed with M-Lab, which publishes the result with the server's IP address",
    )
    .option("--internet-terms", "Print what --internet does and publishes; run nothing")
    .option("--previous <file>", "Compare with this earlier report (JSON) of the same server")
    .option("--json", "Print the plan, the start, the report or the error as JSON");
  addEnvOption(command).action(async (flags: BenchmarkFlags) => {
    await runPhaseCommand(ctx, async () => {
      try {
        await run(ctx, flags);
      } catch (error) {
        if (flags.json === true && !(error instanceof CliExit)) {
          printJson(ctx, errorDocument(ctx, error));
        }
        throw error;
      }
    });
  });
}
