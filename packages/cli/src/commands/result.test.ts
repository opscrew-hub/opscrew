import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import type { RunReport, RunReportPlan } from "@opscrew/contracts";
import { ageDecryptStream, generateAgeIdentity, Redactor, registerEnvSecrets } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { afterEach, describe, expect, it } from "vitest";
import { main } from "../program";
import { MAX_RESULT_BYTES, MAX_RESULT_OUTPUT_BYTES, type RunResult } from "../run-result";
import { createTestContext } from "../test-context";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const newKey = () => generateAgeIdentity(undefined, { postQuantum: false });
const KEY = newKey();
const UUID = "{00000000-0000-4000-8000-000000000001}";
const STEP_UUID = "{00000000-0000-4000-8000-000000000002}";
const COMMIT = "a".repeat(40);

const ENV = {
  OPSCREW_RESULT_KEY: KEY.recipient,
  OPSCREW_RESULT_ID: "request_0123456789-abc",
  BITBUCKET_REPO_FULL_NAME: "acme/shop",
  BITBUCKET_PIPELINE_UUID: UUID,
  BITBUCKET_BUILD_NUMBER: "12",
  BITBUCKET_STEP_UUID: STEP_UUID,
  BITBUCKET_STEP_RUN_NUMBER: "1",
  BITBUCKET_COMMIT: COMMIT,
  BITBUCKET_EXIT_CODE: "0",
};

const PLAN: RunReportPlan = {
  kind: "iac-apply",
  title: "Create the server",
  details: "one server",
  planHash: "b".repeat(64),
  allowDestroy: false,
  needsConfirm: false,
  approved: false,
};

function reportOf(over: Partial<RunReport> = {}): RunReport {
  return {
    schemaVersion: 1,
    op: "provision",
    environment: "prod",
    opscrewVersion: "9.9.9",
    startedAt: "2026-12-26T10:00:00.000Z",
    finishedAt: "2026-12-26T10:01:00.000Z",
    status: "ok",
    plans: [],
    changes: [],
    secrets: [],
    deletedSecrets: [],
    costs: { totalUsd: 0, byModel: [], entries: [] },
    nextSteps: [],
    ...over,
  };
}

/** Runs `opscrew result print` in a folder with `report` (an object, raw text or none) and `output`. */
async function print(options: {
  report?: RunReport | string;
  output?: string;
  env?: Record<string, string | undefined>;
  args?: string[];
}) {
  const cwd = await mkdtemp(path.join(tmpdir(), "opscrew-cli-result-"));
  dirs.push(cwd);
  const file = path.join(cwd, "report.json");
  const { report } = options;
  const written = typeof report === "string" ? report : JSON.stringify(report);
  if (report !== undefined) await writeFile(file, written);
  if (options.output !== undefined) await writeFile(path.join(cwd, "output.txt"), options.output);
  const env = { ...ENV, ...options.env };
  const redactor = new Redactor();
  registerEnvSecrets(redactor, env);
  const ctx = createTestContext({ cwd, env, redactor });
  const args = options.args ?? ["--report", "report.json", "--output", "output.txt"];
  const code = await main(["node", "opscrew", "result", "print", ...args], ctx);
  return { code, ctx, file, written, log: ctx.output + ctx.errors };
}

/** What the dashboard does with a step's log: finds the block, checks it and decrypts it. */
async function read(log: string, identity = KEY.identity): Promise<RunResult> {
  const match =
    /^-----BEGIN OPSCREW RESULT v1-----\n([\s\S]*?)\n-----END OPSCREW RESULT v1 sha256=([0-9a-f]{64}) lines=(\d+)-----$/m.exec(
      log,
    );
  if (match === null) throw new Error("no result in the log");
  const lines = (match[1] as string).split("\n");
  expect(lines).toHaveLength(Number(match[3]));
  expect(Math.max(...lines.map((line) => line.length))).toBeLessThanOrEqual(76);
  const file = Buffer.from(lines.join(""), "base64");
  expect(createHash("sha256").update(file).digest("hex")).toBe(match[2]);
  const decrypt = ageDecryptStream(identity);
  const opened = text(decrypt);
  Readable.from([file]).pipe(decrypt);
  return JSON.parse(await opened);
}

describe("opscrew result print", () => {
  it("prints one plain line and the whole result, encrypted to the run's key", async () => {
    const report = reportOf({ status: "needs-approval", plans: [PLAN] });
    const { code, ctx, log } = await print({ report, output: "Planning…\nDone\n" });
    expect(ctx.errors).toBe("");
    expect(code).toBe(0);
    expect(log.split("\n")[0]).toBe("OpsCrew: needs approval");
    expect(log).not.toContain("Create the server");
    expect(await read(log)).toEqual({
      schemaVersion: 1,
      kind: "opscrew-run-result",
      requestId: ENV.OPSCREW_RESULT_ID,
      repository: "acme/shop",
      pipelineUuid: UUID,
      buildNumber: 12,
      stepUuid: STEP_UUID,
      stepRunNumber: 1,
      commit: COMMIT,
      exitCode: 0,
      output: "Planning…\nDone\n",
      report,
    });
    await expect(read(log, newKey().identity)).rejects.toMatchObject({
      code: "SECRETS_KEY_REJECTED",
    });
  });

  it("says how the run ended in the plain line, and nothing else", async () => {
    const failure = { code: "ENGINE_FAILED", step: "provision", firstLine: "server shop-1 failed" };
    const failed = await print({
      report: reportOf({ status: "failed", failure }),
      env: { BITBUCKET_EXIT_CODE: "2" },
    });
    expect(failed.log.split("\n")[0]).toBe(
      "OpsCrew: failed (ENGINE_FAILED). Open the run in the dashboard for details.",
    );
    expect(failed.log).not.toContain("shop-1");
    const ok = await print({ report: reportOf() });
    expect(ok.log.split("\n")[0]).toBe("OpsCrew: ok");
    const after = await print({ report: reportOf(), env: { BITBUCKET_EXIT_CODE: "3" } });
    expect(after.log).toContain("OpsCrew: failed (EXIT_3).");
    const odd = { ...failure, code: "odd text\nwith a line" };
    const strange = await print({ report: reportOf({ status: "failed", failure: odd }) });
    expect(strange.log.split("\n")[0]).toContain("OpsCrew: failed (FAILED).");
  });

  it("masks secrets in the output and the report before it encrypts them", async () => {
    const token = fakeSecret("github-token");
    const password = "correct-horse-battery";
    const { log } = await print({
      report: reportOf({ summary: `used ${token}`, changes: [`login ${password}`] }),
      output: `token ${token}\npassword ${password}\n`,
      env: { DB_PASSWORD: password },
    });
    const inside = JSON.stringify(await read(log));
    for (const secret of [token, password]) {
      expect(log).not.toContain(secret);
      expect(inside).not.toContain(secret);
    }
    expect(inside).toContain("[REDACTED:");
  });

  it("keeps the end of a long output, masked before it is cut", async () => {
    const token = fakeSecret("github-token");
    // The cut falls inside the token: half of it would no longer look like one.
    const end = "é".repeat((MAX_RESULT_OUTPUT_BYTES - 20) / 2);
    const { log } = await print({ report: reportOf(), output: `start ${token} ${end}` });
    const { output } = await read(log);
    expect(Buffer.byteLength(output)).toBeLessThanOrEqual(MAX_RESULT_OUTPUT_BYTES);
    expect(output.endsWith(end)).toBe(true);
    expect(output).not.toContain(token.slice(-10));
    expect(output).not.toContain("start");
  });

  it("reports a run that left no report, or a damaged one, as failed", async () => {
    for (const report of [undefined, "{ not json", JSON.stringify({ schemaVersion: 1 })]) {
      const { code, log } = await print({
        ...(report === undefined ? {} : { report }),
        output: "Killed\n",
        env: { BITBUCKET_EXIT_CODE: "137" },
      });
      expect(code).toBe(0);
      expect(log).toContain("OpsCrew: failed (REPORT_MISSING).");
      const result = await read(log);
      expect(result).toMatchObject({ exitCode: 137, output: "Killed\n" });
      expect(result.report).toMatchObject({
        status: "failed",
        failure: { code: "REPORT_MISSING", firstLine: expect.stringContaining("exit code 137") },
      });
    }
  });

  it("never shortens a plan: one too large to show fails", async () => {
    const large = { ...PLAN, details: "x".repeat(MAX_RESULT_BYTES) };
    const { log } = await print({ report: reportOf({ status: "needs-approval", plans: [large] }) });
    expect(log).toContain("OpsCrew: failed (RESULT_TOO_LARGE).");
    const { report } = await read(log);
    expect(report).toMatchObject({
      status: "failed",
      plans: [],
      failure: {
        code: "RESULT_TOO_LARGE",
        firstLine: "The plan is too large to show here.",
        hint: "Run `npx opscrew provision` on your computer.",
      },
    });
  });

  it("keeps the true status of a run that changed things, without its plans' details", async () => {
    const large = { ...PLAN, details: "x".repeat(MAX_RESULT_BYTES), approved: true };
    const done = await print({
      report: reportOf({ plans: [large], changes: ["Created the server"] }),
    });
    expect(done.log).toContain("OpsCrew: ok");
    const { report } = await read(done.log);
    expect(report).toMatchObject({ status: "ok", changes: ["Created the server"] });
    expect(report.plans[0]).toMatchObject({ planHash: PLAN.planHash, approved: true });
    expect(report.plans[0]?.details).toContain("too large to show here");

    // A second plan still waits: without its details it can't be approved from the result either.
    const waiting = await print({
      report: reportOf({ status: "needs-approval", plans: [large, PLAN], changes: ["Created it"] }),
    });
    const partly = (await read(waiting.log)).report;
    expect(partly.status).toBe("needs-approval");
    expect(partly.plans[1]).toBeDefined();
    expect(partly.plans[1]?.planHash).toBeUndefined();
  });

  it("drops only the output when that is enough, and fits whatever a report holds", async () => {
    const plan = { ...PLAN, details: "x".repeat(MAX_RESULT_BYTES - 20_000) };
    const report = reportOf({ status: "needs-approval", plans: [plan] });
    const { log } = await print({ report, output: "y".repeat(60_000) });
    const result = await read(log);
    expect(result.report).toEqual(report);
    expect(result.output).toContain("Left out");

    const many = Array.from({ length: 60_000 }, (_, i) => `change number ${i} of this run`);
    const full = await print({ report: reportOf({ changes: many }) });
    const fitted = await read(full.log);
    expect(Buffer.byteLength(JSON.stringify(fitted))).toBeLessThan(MAX_RESULT_BYTES);
    expect(fitted.report.status).toBe("ok");
    expect(fitted.report.changes).toEqual(["The list of changes was too large to show here."]);
  });

  it("refuses a report with sealed secrets", async () => {
    const sealed = {
      name: "DB_PASSWORD",
      keyId: "1",
      encryptedValue: "c2VhbGVk",
      place: { kind: "repo" as const },
    };
    const { code, log } = await print({ report: reportOf({ secrets: [sealed] }) });
    expect(code).toBe(1);
    expect(log).toContain("holds sealed secrets");
    expect(log).not.toContain("BEGIN OPSCREW RESULT");
    expect(log).not.toContain("c2VhbGVk");
  });

  it("refuses bad inputs without repeating them, and prints no block", async () => {
    const cases: [string, string | undefined][] = [
      ["OPSCREW_RESULT_KEY", undefined],
      ["OPSCREW_RESULT_KEY", "age1not-a-key-with-a-value"],
      ["OPSCREW_RESULT_KEY", newKey().identity],
      ["OPSCREW_RESULT_ID", undefined],
      ["OPSCREW_RESULT_ID", "too-short"],
      ["OPSCREW_RESULT_ID", "spaces are not fine here"],
      ["BITBUCKET_PIPELINE_UUID", undefined],
      ["BITBUCKET_REPO_FULL_NAME", "acme/shop\nand another line"],
      ["BITBUCKET_COMMIT", "not-a-commit-at-all"],
      ["BITBUCKET_EXIT_CODE", undefined],
    ];
    for (const [name, value] of cases) {
      const { code, log } = await print({ report: reportOf(), env: { [name]: value } });
      expect(code, name).toBe(2);
      expect(log).toContain(name);
      expect(log).not.toContain("BEGIN OPSCREW RESULT");
      if (value !== undefined) expect(log).not.toContain(value);
    }
  });

  it("doesn't print what it read when it fails, not even with OPSCREW_DEBUG", async () => {
    const value = "a-value-from-the-report";
    const { log } = await print({
      report: JSON.stringify({ ...reportOf(), status: value }),
      output: value,
      env: { OPSCREW_DEBUG: "1", BITBUCKET_COMMIT: value },
    });
    expect(log).toContain("BITBUCKET_COMMIT is missing or not valid");
    expect(log).not.toContain(value);
  });

  it("reads the report named by OPSCREW_REPORT_PATH and never writes one itself", async () => {
    const env = { OPSCREW_REPORT_PATH: "report.json" };
    const ok = await print({ report: reportOf(), args: [], env });
    expect((await read(ok.log)).report).toEqual(reportOf());
    expect(await readFile(ok.file, "utf8")).toBe(ok.written);
    // Nor when it fails, before or after its flags are read.
    for (const args of [[], ["--no-such-option"]]) {
      const failed = await print({
        report: reportOf(),
        args,
        env: { ...env, OPSCREW_RESULT_ID: undefined },
      });
      expect(failed.code).toBe(2);
      expect(await readFile(failed.file, "utf8")).toBe(failed.written);
    }
    const none = await print({ report: reportOf(), args: [] });
    expect(none.log).toContain("--report <file>");
  });
});
