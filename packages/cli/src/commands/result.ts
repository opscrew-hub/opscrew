import { open, readFile } from "node:fs/promises";
import path from "node:path";
import type { RunReport } from "@opscrew/contracts";
import { isX25519Recipient, OpsCrewError, RunReportSchema, systemClock } from "@opscrew/core";
import type { Command } from "commander";
import type { CliContext } from "../context";
import { servicesOf } from "../deps";
import { resolveReportPath } from "../report";
import { failedReport, type RunResultStep, runResultBlock } from "../run-result";

/** The most of the output file that is read: its end, far more than a result holds. */
const MAX_OUTPUT_READ = 8 * 1024 * 1024;
/** The largest report that is read; a larger one is treated as damaged. */
const MAX_REPORT_READ = 64 * 1024 * 1024;

interface ResultPrintFlags {
  report?: string;
  output?: string;
}

/** The step's facts from Bitbucket's own variables and the reader's request id, each checked. */
function stepOf(env: Record<string, string | undefined>): RunResultStep {
  const requestId = env.OPSCREW_RESULT_ID ?? "";
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(requestId)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "OPSCREW_RESULT_ID is missing or not valid, so this run's result can't be printed.",
      { hint: "Start the run with 16 to 64 letters, digits, hyphens or underscores in it." },
    );
  }
  /** The value of Bitbucket's variable `name`; its own value is never repeated in the message. */
  const value = (name: string, form: RegExp): string => {
    const text = env[name] ?? "";
    if (form.test(text)) return text;
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${name} is missing or not valid, so this run's result can't be printed.`,
      {
        hint: "Run `opscrew result print` in the after-script of a Bitbucket Pipelines step, where Bitbucket sets it.",
      },
    );
  };
  const uuid = /^\{[0-9a-fA-F-]{36}\}$/;
  return {
    requestId,
    repository: value("BITBUCKET_REPO_FULL_NAME", /^[\w.-]{1,100}\/[\w.-]{1,100}$/),
    pipelineUuid: value("BITBUCKET_PIPELINE_UUID", uuid),
    buildNumber: Number(value("BITBUCKET_BUILD_NUMBER", /^\d{1,12}$/)),
    stepUuid: value("BITBUCKET_STEP_UUID", uuid),
    // Bitbucket sets it for a step; a first run without it is still the first.
    stepRunNumber:
      env.BITBUCKET_STEP_RUN_NUMBER === undefined
        ? 1
        : Number(value("BITBUCKET_STEP_RUN_NUMBER", /^\d{1,6}$/)),
    commit: value("BITBUCKET_COMMIT", /^[0-9a-f]{40}$/),
    exitCode: Number(value("BITBUCKET_EXIT_CODE", /^\d{1,3}$/)),
  };
}

/** The end of the file at `file`, or an empty text when it can't be read. */
async function readEnd(file: string): Promise<string> {
  try {
    const handle = await open(file, "r");
    try {
      const { size } = await handle.stat();
      const length = Math.min(size, MAX_OUTPUT_READ);
      const { buffer, bytesRead } = await handle.read(
        Buffer.alloc(length),
        0,
        length,
        size - length,
      );
      return buffer.subarray(0, bytesRead).toString("utf8");
    } finally {
      await handle.close();
    }
  } catch {
    return "";
  }
}

/** The report at `file`, or `undefined` when there is none or it is damaged (never why: a parse
 * error can repeat what the file holds). */
async function readReport(file: string): Promise<RunReport | undefined> {
  try {
    const text = await readFile(file);
    if (text.length > MAX_REPORT_READ) return undefined;
    return RunReportSchema.safeParse(JSON.parse(text.toString("utf8"))).data;
  } catch {
    return undefined;
  }
}

/** The one line everyone who can read the repository's logs may see. */
function visibleLine(report: RunReport, exitCode: number): string {
  if (report.status === "needs-approval") return "OpsCrew: needs approval";
  if (report.status === "ok" && exitCode === 0) return "OpsCrew: ok";
  const code = report.failure?.code ?? `EXIT_${exitCode}`;
  const shown = /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : "FAILED";
  return `OpsCrew: failed (${shown}). Open the run in the dashboard for details.`;
}

/**
 * `opscrew result print --report <file> [--output <file>]`: prints the finished run's report and
 * the end of its output, encrypted to the key the dashboard started the run with (#638). Its own
 * errors name what is wrong and never a value.
 */
async function printResult(ctx: CliContext, flags: ResultPrintFlags): Promise<void> {
  const reportFile = resolveReportPath(ctx.cwd, flags, ctx.env);
  if (reportFile === undefined) {
    throw new OpsCrewError("INVALID_INPUT", "Name the run's report with --report <file>.", {
      hint: "It is the file the run's own command wrote with `opscrew --report <file> …`.",
    });
  }
  const recipient = ctx.env.OPSCREW_RESULT_KEY ?? "";
  if (!isX25519Recipient(recipient)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "OPSCREW_RESULT_KEY is missing or not an age X25519 public key, so this run's result can't be printed.",
      { hint: "Start the run with a public key that starts with age1 (not age1pq1) in it." },
    );
  }
  const step = stepOf(ctx.env);
  const report =
    (await readReport(reportFile)) ??
    failedReport(
      {
        code: "REPORT_MISSING",
        step: "run",
        firstLine: `The run ended with exit code ${step.exitCode} and left no report that can be read.`,
        hint: "What it changed is not known. Look at the end of its output, then run a check.",
      },
      (servicesOf(ctx).clock ?? systemClock).now().toISOString(),
      ctx.version,
    );
  if (report.secrets.length > 0) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "The run's report holds sealed secrets, which a Bitbucket log must not carry, so its result was not printed.",
      { hint: "Run the command without --secrets-key and --env-secrets-key." },
    );
  }
  const output =
    flags.output === undefined ? "" : await readEnd(path.resolve(ctx.cwd, flags.output));
  let printed: { report: RunReport; block: string };
  try {
    printed = runResultBlock({ step, report, output, recipient, redactor: ctx.redactor });
  } catch {
    // Never the reason: it could repeat a part of the report.
    throw new OpsCrewError("INTERNAL", "The run's result could not be prepared.", {
      hint: "Run the same command on your computer to see what it did.",
    });
  }
  ctx.stdout(`${visibleLine(printed.report, step.exitCode)}\n`);
  // Already encrypted: a masked part would make it unreadable.
  ctx.showOnce(printed.block);
}

/** Registers `opscrew result print` (for a pipeline's after-script; no MCP tool). */
export function register(program: Command, ctx: CliContext): void {
  const result = program
    .command("result")
    .description("Hand a finished pipeline run's result to the dashboard");
  result
    .command("print")
    .description(
      "Print a Bitbucket run's report and the end of its output to the log, encrypted to the key the run was started with",
    )
    .option("--report <file>", "The report the run's command wrote (or OPSCREW_REPORT_PATH)")
    .option("--output <file>", "The file the run's output was sent to")
    .action((flags: ResultPrintFlags) => printResult(ctx, flags));
}
