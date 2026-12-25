import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { OpsCrewError } from "@opscrew/core";
import { afterEach, describe, expect, it } from "vitest";
import { CliExit, exitCodeFor, printError } from "./exit";
import { createTestContext } from "./test-context";
import { enterEventMode } from "./ui/events/context";
import { type EventLine, EventLineSchema } from "./ui/events/protocol";
import { resultLine } from "./ui/events/result";
import { EventSession } from "./ui/events/session";

describe("exitCodeFor", () => {
  it("is 1 for a refusal, 2 for anything that could not run, and a CliExit's own code", () => {
    expect(exitCodeFor(new OpsCrewError("APPROVAL_REFUSED", "Refused."))).toBe(1);
    expect(exitCodeFor(new OpsCrewError("BENCHMARK_REPORT_MISSING", "None."))).toBe(1);
    expect(exitCodeFor(new OpsCrewError("INVALID_INPUT", "Bad."))).toBe(2);
    expect(exitCodeFor(new Error("boom"))).toBe(2);
    expect(exitCodeFor(new CliExit(3))).toBe(3);
  });
});

describe("every printError call", () => {
  // Event mode's `result` carries an error's code, message and hint only when the run ends with
  // it (FR-9610): a `CliExit` thrown after printing must name the error it printed. `program.ts`
  // hands its printed errors to the `result` line itself.
  it("is followed by a CliExit naming the error it printed", async () => {
    const src = fileURLToPath(new URL(".", import.meta.url));
    const files = (await readdir(src, { recursive: true }))
      .map((file) => file.split(path.sep).join("/"))
      .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
      .filter((file) => !["exit.ts", "program.ts"].includes(file));
    const printing: string[] = [];
    const unnamed: string[] = [];
    for (const file of files) {
      const text = await readFile(path.join(src, file), "utf8");
      const calls = text.match(/printError\([^;]*;(?:\s*throw[^;]*;)?/g) ?? [];
      if (calls.length > 0) printing.push(file);
      for (const call of calls) {
        const [, printed] = /printError\(ctx, (\w+)/.exec(call) ?? [];
        const named = new RegExp(`throw new CliExit\\([^;]*, ${printed}\\);$`);
        if (printed === undefined || !named.test(call)) unnamed.push(`${file}: ${call}`);
      }
    }
    expect(printing).toEqual(expect.arrayContaining(["commands/scan.ts", "ui/deploy.ts"]));
    expect(unnamed).toEqual([]);
  });
});

describe("printError in a terminal", () => {
  it("prints a user-facing error's message, then its hint and the advice for this run", () => {
    const ctx = createTestContext();
    printError(ctx, new OpsCrewError("APPROVAL_REFUSED", "Refused.", { hint: "Approve it." }), {
      extraHint: "Add --approve <hash>.",
    });
    expect(ctx.errors).toBe("✗ Refused.\n  Approve it.\n  Add --approve <hash>.\n");
    expect(ctx.output).toBe("");
  });

  it("prints an unexpected error with how to see the details, and the stack only when debugging", () => {
    const ctx = createTestContext();
    printError(ctx, new Error("boom"), { unexpected: "The scan could not finish" });
    expect(ctx.errors).toBe(
      "✗ The scan could not finish: boom\n  Re-run with OPSCREW_DEBUG=1 to see the details.\n",
    );

    const debug = createTestContext({ env: { OPSCREW_DEBUG: "1" } });
    const error = new Error("boom");
    printError(debug, error);
    expect(debug.errors).toBe(`✗ Something went wrong: boom\n${error.stack}\n`);
  });
});

describe("printError in event mode", () => {
  const sessions: EventSession[] = [];
  afterEach(() => {
    for (const session of sessions.splice(0)) session.close();
  });

  function eventContext() {
    const chunks: string[] = [];
    const session = new EventSession({
      output: { write: (text: string) => chunks.push(text) },
      input: new PassThrough(),
      version: "0.2.18",
      client: "opscrew-vscode",
      timeoutMs: 60_000,
      setTimer: () => () => {},
    });
    sessions.push(session);
    const ctx = createTestContext({ env: { OPSCREW_DEBUG: "1" } });
    enterEventMode(ctx, session);
    const lines = (): EventLine[] =>
      chunks.map((chunk) => EventLineSchema.parse(JSON.parse(chunk)));
    return { ctx, session, lines };
  }

  it("prints nothing, and the run's one result line carries the error", () => {
    const { ctx, session, lines } = eventContext();
    const error = new OpsCrewError("APPROVAL_REFUSED", "Refused.", { hint: "Approve it." });
    // As `runPhaseCommand` does: print the error, then end with its exit code.
    printError(ctx, error, { extraHint: "Add --approve <hash>." });
    const exit = new CliExit(exitCodeFor(error), error);
    session.send(resultLine(ctx, exitCodeFor(exit), { ended: exit.error }));

    expect(lines().map((line) => line.type)).toEqual(["hello", "result"]);
    expect(lines().at(-1)).toEqual({
      type: "result",
      ok: false,
      exitCode: 1,
      code: "APPROVAL_REFUSED",
      message: "Refused.",
      hint: "Approve it. Add --approve <hash>.",
    });
  });

  it("sends no stack for an unexpected error, even when debugging", () => {
    const { ctx, session, lines } = eventContext();
    const error = new Error("boom");
    printError(ctx, error);
    session.send(resultLine(ctx, exitCodeFor(error), { ended: error }));

    const written = JSON.stringify(lines());
    expect(written).not.toContain("exit.test.ts");
    expect(lines().at(-1)).toMatchObject({ ok: false, exitCode: 2, code: "INTERNAL" });
  });
});
