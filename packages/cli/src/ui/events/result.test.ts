import { OpsCrewError } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { CliExit, exitCodeFor } from "../../exit";
import { createTestContext } from "../../test-context";
import { EventLineSchema } from "./protocol";
import { recordFailure, recordMorePlans, recordPlans, resultLine } from "./result";

const HASH = "ab".repeat(32);

describe("resultLine", () => {
  it("is ok with exit code 0 after a run that succeeded", () => {
    const line = resultLine(createTestContext(), 0);
    expect(line).toEqual({ type: "result", ok: true, exitCode: 0 });
    expect(EventLineSchema.parse(line)).toEqual(line);
  });

  it("carries every plan of a --plan-only run that succeeded, once each, and the command", () => {
    const ctx = createTestContext();
    const other = "cd".repeat(32);
    recordPlans(ctx, [{ label: "infrastructure", hash: HASH }]);
    recordPlans(
      ctx,
      [
        { label: "infrastructure again", hash: HASH.toUpperCase() },
        { label: "host plan for your server", hash: other },
      ],
      "opscrew provision --approve a --approve b",
    );
    const line = resultLine(ctx, 0);
    expect(line).toEqual({
      type: "result",
      ok: true,
      exitCode: 0,
      plans: [
        { label: "infrastructure", hash: HASH },
        { label: "host plan for your server", hash: other },
      ],
      approve: "opscrew provision --approve a --approve b",
    });
    expect(EventLineSchema.parse(line)).toEqual(line);
  });

  it("carries the plans that follow, with their secrets masked", () => {
    const ctx = createTestContext();
    const name = fakeSecret("generic-password", "events-more-plans");
    ctx.redactor.addLiteral(name, "SERVER_NAME");
    recordPlans(ctx, [{ label: "infrastructure", hash: HASH }]);
    recordMorePlans(ctx, [
      { plan: `the host plan for ${name}`, certain: true },
      { plan: "the records' plan", certain: false, when: "if the address changes" },
    ]);
    const line = resultLine(ctx, 0);
    expect(line).toMatchObject({
      morePlans: [
        { plan: "the host plan for [REDACTED:SERVER_NAME]", certain: true },
        { plan: "the records' plan", certain: false, when: "if the address changes" },
      ],
    });
    expect(EventLineSchema.parse(line)).toEqual(line);
  });

  it("masks secrets in the plans' labels and the command, never in a hash", () => {
    const ctx = createTestContext();
    const name = fakeSecret("generic-password", "events-plan-label");
    ctx.redactor.addLiteral(name, "SERVER_NAME");
    recordPlans(
      ctx,
      [{ label: `host plan for ${name}`, hash: HASH }],
      `opscrew provision --approve ${HASH} --confirm ${name}`,
    );
    const line = resultLine(ctx, 0);
    expect(JSON.stringify(line)).not.toContain(name);
    expect(line).toEqual({
      type: "result",
      ok: true,
      exitCode: 0,
      plans: [{ label: "host plan for [REDACTED:SERVER_NAME]", hash: HASH }],
      approve: `opscrew provision --approve ${HASH} --confirm [REDACTED:SERVER_NAME]`,
    });
  });

  it("says a question timed out when the run stopped after one, keeping the error's code", () => {
    const ctx = createTestContext();
    const error = new OpsCrewError("APPROVAL_REFUSED", "You cancelled the choice.");
    recordFailure(ctx, error);
    const line = resultLine(ctx, 1, { ended: error, cancelReason: "timeout" });
    expect(line).toEqual({
      type: "result",
      ok: false,
      exitCode: 1,
      code: "APPROVAL_REFUSED",
      message: "No answer came within the time limit, so OpsCrew stopped at that question.",
      hint: "Run the command again and answer each question within --ui-timeout minutes (15 by default).",
    });
    expect(EventLineSchema.parse(line)).toEqual(line);
    expect(resultLine(ctx, 1, { ended: error, cancelReason: "cancelled" })).toMatchObject({
      message: "You cancelled the choice.",
    });
    // A command that printed its own output after the time-out: no code to keep.
    expect(resultLine(ctx, 1, { cancelReason: "timeout" })).toEqual({
      type: "result",
      ok: false,
      exitCode: 1,
      message: "No answer came within the time limit, so OpsCrew stopped at that question.",
      hint: "Run the command again and answer each question within --ui-timeout minutes (15 by default).",
    });
  });

  it("keeps a later failure's own code, message and hint after a question timed out", () => {
    const ctx = createTestContext();
    const error = new OpsCrewError("PLAN_HASH_MISMATCH", "The plan changed since you saw it.", {
      hint: "Plan again and approve the new hash.",
    });
    recordFailure(ctx, error);
    expect(resultLine(ctx, 1, { ended: error, cancelReason: "timeout" })).toEqual({
      type: "result",
      ok: false,
      exitCode: 1,
      code: "PLAN_HASH_MISMATCH",
      message: "The plan changed since you saw it.",
      hint: "Plan again and approve the new hash.",
    });
  });

  it("carries no plans when the run failed after planning", () => {
    const ctx = createTestContext();
    recordPlans(ctx, [{ label: "infrastructure", hash: HASH }]);
    expect(resultLine(ctx, 2)).toEqual({ type: "result", ok: false, exitCode: 2 });
  });

  it("gives an OpsCrew error's code, message and hint, with the terminal's exit code", () => {
    const ctx = createTestContext();
    const error = new OpsCrewError("APPROVAL_REFUSED", "You did not approve the plan.", {
      hint: "Run `opscrew provision` again to see the plan.",
    });
    recordFailure(ctx, error);
    const line = resultLine(ctx, exitCodeFor(error), { ended: error });
    expect(line).toEqual({
      type: "result",
      ok: false,
      exitCode: 1,
      code: "APPROVAL_REFUSED",
      message: "You did not approve the plan.",
      hint: "Run `opscrew provision` again to see the plan.",
    });
    expect(EventLineSchema.parse(line)).toEqual(line);
  });

  it("leaves the hint out when the message already says it, as the terminal does", () => {
    const ctx = createTestContext();
    const error = new OpsCrewError("INVALID_INPUT", "Bad name. Use lower-case letters.", {
      hint: "Use lower-case letters.",
    });
    recordFailure(ctx, error);
    expect(resultLine(ctx, 2, { ended: error })).toEqual({
      type: "result",
      ok: false,
      exitCode: 2,
      code: "INVALID_INPUT",
      message: "Bad name. Use lower-case letters.",
    });
  });

  it("adds the advice for this run after the error's hint", () => {
    const ctx = createTestContext();
    const error = new OpsCrewError("APPROVAL_REFUSED", "Refused.", {
      hint: "Approve it next time.",
    });
    recordFailure(ctx, error, { extraHint: "Add --approve <hash>." });
    expect(resultLine(ctx, 1, { ended: error })).toMatchObject({
      hint: "Approve it next time. Add --approve <hash>.",
    });

    const bare = createTestContext();
    const refused = new OpsCrewError("APPROVAL_REFUSED", "Refused.");
    recordFailure(bare, refused, { extraHint: "Add --approve <hash>." });
    expect(resultLine(bare, 1, { ended: refused })).toMatchObject({
      hint: "Add --approve <hash>.",
    });
  });

  it("masks secrets in the message and the hint", () => {
    const ctx = createTestContext();
    const password = fakeSecret("generic-password");
    const token = fakeSecret("github-token");
    ctx.redactor.addLiteral(password, "PANEL_PASSWORD");
    const error = new OpsCrewError("CREDENTIALS_INVALID", `The panel refused ${password}.`, {
      hint: `Check the token ${token}.`,
    });
    recordFailure(ctx, error);
    const written = JSON.stringify(resultLine(ctx, 2, { ended: error }));
    expect(written).not.toContain(password);
    expect(written).not.toContain(token);
    expect(written).toContain("[REDACTED:PANEL_PASSWORD]");
  });

  it("makes an unexpected error INTERNAL, with its message and no stack", () => {
    const ctx = createTestContext({ env: { OPSCREW_DEBUG: "1" } });
    const error = new TypeError("cannot read properties of undefined");
    recordFailure(ctx, error);
    const line = resultLine(ctx, exitCodeFor(error), { ended: error });
    expect(line).toEqual({
      type: "result",
      ok: false,
      exitCode: 2,
      code: "INTERNAL",
      message: "Something went wrong: cannot read properties of undefined",
      hint: "Run the same command in a terminal with OPSCREW_DEBUG=1 to see the details.",
    });
    expect(JSON.stringify(line)).not.toContain("result.test.ts");

    const scan = createTestContext();
    recordFailure(scan, "lost", { unexpected: "The scan could not finish" });
    expect(resultLine(scan, 2, { ended: "lost" })).toMatchObject({
      code: "INTERNAL",
      message: "The scan could not finish: lost",
    });
  });

  it("uses the last error recorded, the one the run ended with", () => {
    const ctx = createTestContext();
    recordFailure(ctx, new OpsCrewError("APPROVAL_REFUSED", "Refused."));
    const report = new Error("disk full");
    recordFailure(ctx, report, { unexpected: "Could not write run report" });
    expect(resultLine(ctx, 2, { ended: report })).toMatchObject({
      code: "INTERNAL",
      message: "Could not write run report: disk full",
    });
  });

  it("gives only the exit code when a command ended with its own output", () => {
    const ctx = createTestContext();
    const exit = new CliExit(1);
    expect(resultLine(ctx, exitCodeFor(exit), { ended: exit.error })).toEqual({
      type: "result",
      ok: false,
      exitCode: 1,
    });
  });

  it("leaves out an error a step printed when the run went on and ended with its own output", () => {
    const ctx = createTestContext();
    const step = new OpsCrewError("INVALID_INPUT", "The first step failed.");
    recordFailure(ctx, step);
    const exit = new CliExit(1);
    expect(resultLine(ctx, exitCodeFor(exit), { ended: exit.error })).toEqual({
      type: "result",
      ok: false,
      exitCode: 1,
    });
    // The same error, when it is the one the run ended with.
    const printed = new CliExit(exitCodeFor(step), step);
    expect(resultLine(ctx, printed.exitCode, { ended: printed.error })).toMatchObject({
      code: "INVALID_INPUT",
      message: "The first step failed.",
    });
  });

  it("keeps each run's failure and plan hash to its own context", () => {
    const failed = createTestContext();
    const error = new OpsCrewError("APPROVAL_REFUSED", "Refused.");
    recordFailure(failed, error);
    recordPlans(failed, [{ label: "infrastructure", hash: HASH }]);
    const other = createTestContext();
    expect(resultLine(other, 0)).toEqual({ type: "result", ok: true, exitCode: 0 });
    expect(resultLine(other, 1, { ended: error })).toEqual({
      type: "result",
      ok: false,
      exitCode: 1,
    });
  });
});
