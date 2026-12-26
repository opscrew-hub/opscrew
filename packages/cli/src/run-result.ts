/**
 * The encrypted result of a run in a Bitbucket pipeline (#638), which the dashboard reads from the
 * step's log: Bitbucket has no private place for a run's report, and everyone who can read the
 * repository can read its logs. So the log holds one age file that only the reader's key opens.
 */
import { createHash } from "node:crypto";
import {
  RUN_REPORT_SCHEMA_VERSION,
  type RunReport,
  type RunReportFailure,
  type RunReportPlan,
} from "@opscrew/contracts";
import {
  ageEncryptTo,
  type Redactor,
  RunReportSchema,
  redactRunReport,
  summarizeRunCosts,
} from "@opscrew/core";

/** Version of the JSON object inside the block, and of the block's lines. */
export const RUN_RESULT_SCHEMA_VERSION = 1 as const;
/** The most JSON one result holds. A larger one leaves the output out first, then the plans. */
export const MAX_RESULT_BYTES = 1024 * 1024;
/** The most of the run's output one result holds: its end. */
export const MAX_RESULT_OUTPUT_BYTES = 64 * 1024;

const LINE_LENGTH = 76;
const OUTPUT_LEFT_OUT = "(Left out: the result was too large with it.)";
const PLAN_LEFT_OUT =
  "The run's plans were too large to show here. What it changed is above; run the command on your computer to see them.";

/** The step a result comes from: the reader accepts it only for the one it started. */
export interface RunResultStep {
  /** The reader's id of this run, used once. */
  requestId: string;
  /** `workspace/repository`. */
  repository: string;
  pipelineUuid: string;
  buildNumber: number;
  stepUuid: string;
  /** 1, or more for a step that was run again. */
  stepRunNumber: number;
  commit: string;
  /** The exit code of the step's script. */
  exitCode: number;
}

/** What the block holds once decrypted. */
export interface RunResult extends RunResultStep {
  schemaVersion: typeof RUN_RESULT_SCHEMA_VERSION;
  kind: "opscrew-run-result";
  /** The end of the run's output, redacted. */
  output: string;
  report: RunReport;
}

/** A report for a run that failed as `failure` says, with nothing else known about it. */
export function failedReport(
  failure: RunReportFailure,
  at: string,
  opscrewVersion: string,
): RunReport {
  return {
    schemaVersion: RUN_REPORT_SCHEMA_VERSION,
    op: failure.step,
    environment: "unknown",
    opscrewVersion,
    startedAt: at,
    finishedAt: at,
    status: "failed",
    plans: [],
    changes: [],
    secrets: [],
    deletedSecrets: [],
    costs: summarizeRunCosts([]),
    failure,
    nextSteps: failure.hint === undefined ? [] : [failure.hint],
  };
}

/**
 * The end of `text`, redacted, at most {@link MAX_RESULT_OUTPUT_BYTES} of UTF-8. It is redacted
 * whole first, so no secret cut in half gets through.
 */
export function outputEnd(text: string, redactor: Pick<Redactor, "redact">): string {
  const bytes = Buffer.from(redactor.redact(text), "utf8");
  if (bytes.length <= MAX_RESULT_OUTPUT_BYTES) return bytes.toString("utf8");
  let start = bytes.length - MAX_RESULT_OUTPUT_BYTES;
  // Not in the middle of a character: a UTF-8 continuation byte is 10xxxxxx.
  while (start < bytes.length && ((bytes[start] as number) & 0xc0) === 0x80) start++;
  return bytes.subarray(start).toString("utf8");
}

/** Whether the run changed something, or was approved to, before it ended. */
function changedSomething(report: RunReport): boolean {
  return report.changes.length > 0 || report.plans.some((plan) => plan.approved);
}

/**
 * `report` without its plans' details, for a result too large with them. A run that changed nothing
 * and waits for an approval becomes a failure: nobody may approve a plan they couldn't see whole. Any
 * other keeps its true status, and a plan still waiting for approval loses its hash, so it can't be
 * approved either.
 */
function withoutPlans(report: RunReport): RunReport {
  if (report.status === "needs-approval" && !changedSomething(report)) {
    const hint = `Run \`npx opscrew ${report.op}\` on your computer.`;
    return {
      ...report,
      status: "failed",
      plans: [],
      failure: {
        code: "RESULT_TOO_LARGE",
        step: report.op,
        firstLine: "The plan is too large to show here.",
        hint,
      },
      nextSteps: [hint],
    };
  }
  return {
    ...report,
    plans: report.plans.map(
      ({ policy: _policy, planHash, ...plan }): RunReportPlan => ({
        ...plan,
        details: PLAN_LEFT_OUT,
        ...(plan.approved && planHash !== undefined ? { planHash } : {}),
      }),
    ),
  };
}

/**
 * The result's JSON, made to fit {@link MAX_RESULT_BYTES} (see {@link withoutPlans}), and the report
 * it holds.
 */
function resultJson(
  step: RunResultStep,
  report: RunReport,
  output: string,
): { bytes: Buffer; report: RunReport } {
  const json = (content: { report: RunReport; output: string }) => {
    const result: RunResult = {
      schemaVersion: RUN_RESULT_SCHEMA_VERSION,
      kind: "opscrew-run-result",
      ...step,
      ...content,
    };
    return { bytes: Buffer.from(JSON.stringify(result), "utf8"), report: content.report };
  };
  const small = withoutPlans(report);
  const attempts = [
    { report, output },
    { report, output: OUTPUT_LEFT_OUT },
    { report: small, output: OUTPUT_LEFT_OUT },
  ];
  for (const attempt of attempts) {
    const made = json(attempt);
    if (made.bytes.length <= MAX_RESULT_BYTES) return made;
  }
  // Only a list with far too many entries comes here: the status, the failure and the next step.
  const { summary: _summary, verify: _verify, joinRequest: _joinRequest, ...rest } = small;
  const short = (text: string) => text.slice(0, 2000);
  return json({
    report: {
      ...rest,
      plans: [],
      changes:
        small.changes.length === 0 ? [] : ["The list of changes was too large to show here."],
      deletedSecrets: [],
      costs: { ...small.costs, entries: [], byModel: [] },
      nextSteps: small.nextSteps.slice(0, 5).map(short),
      ...(small.failure === undefined
        ? {}
        : { failure: { ...small.failure, firstLine: short(small.failure.firstLine) } }),
    },
    output: OUTPUT_LEFT_OUT,
  });
}

/**
 * The lines for the log: the result of `step`, encrypted to `recipient` (an X25519 `age1…` key), as
 * base64 between two marks, the last with the age file's SHA-256 and the number of lines. `report`
 * and `output` are redacted before they are encrypted. The report returned is the one inside.
 */
export function runResultBlock(input: {
  step: RunResultStep;
  report: RunReport;
  output: string;
  recipient: string;
  redactor: Pick<Redactor, "redact">;
}): { block: string; report: RunReport } {
  const report = RunReportSchema.parse(redactRunReport(input.report, input.redactor));
  const made = resultJson(input.step, report, outputEnd(input.output, input.redactor));
  const file = ageEncryptTo(made.bytes, input.recipient);
  const text = file.toString("base64");
  const lines: string[] = [];
  for (let at = 0; at < text.length; at += LINE_LENGTH)
    lines.push(text.slice(at, at + LINE_LENGTH));
  const sha256 = createHash("sha256").update(file).digest("hex");
  const block = [
    "-----BEGIN OPSCREW RESULT v1-----",
    ...lines,
    `-----END OPSCREW RESULT v1 sha256=${sha256} lines=${lines.length}-----`,
    "",
  ].join("\n");
  return { block, report: made.report };
}
