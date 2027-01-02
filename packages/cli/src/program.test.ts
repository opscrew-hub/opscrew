import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { CommandRunner } from "@opscrew/contracts";
import { OpsCrewError, ProjectStateStore, resolveProjectPaths } from "@opscrew/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { version } from "../package.json";
import { ALL_COMMANDS } from "./commands/index";
import { createPhaseDeps, promptsOf, servicesOf, withServices } from "./deps";
import { CliExit } from "./exit";
import { createProgram, main, runProgram } from "./program";
import { createTestContext, type TestContext } from "./test-context";
import { runPhaseCommand } from "./ui/deploy";
import { eventClient } from "./ui/events/__fixtures__/client";
import { eventSessionOf } from "./ui/events/context";
import { clackPrompts } from "./ui/prompts";

// Without OPSCREW_HOME a command writes below the user's home: here a folder of this test run.
process.env.HOME = path.join(tmpdir(), "opscrew-test-home");
process.env.USERPROFILE = process.env.HOME;

const argv = (...args: string[]) => ["node", "opscrew", ...args];

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "opscrew cli "));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("opscrew program", () => {
  it("prints the version and exits 0", async () => {
    const ctx = createTestContext({ version });
    expect(await main(argv("--version"), ctx)).toBe(0);
    expect(ctx.output.trim()).toBe(version);
  });

  it("prints help with the brand line and every command", async () => {
    const ctx = createTestContext();
    expect(await main(argv("--help"), ctx)).toBe(0);
    expect(ctx.output).toContain("Usage: opscrew");
    expect(ctx.output).toContain("OpsCrew");
    expect(ctx.output).toContain("--cwd <dir>");
    for (const name of [
      "init",
      "publish",
      "scan",
      "app",
      "analyze",
      "interview",
      "design",
      "env",
      "values",
      "adapt",
      "provision",
      "promote",
      "release",
      "rollback",
      "snapshot",
      "restore",
      "db",
      "dns",
      "mail",
      "domain",
      "secure",
      "reboot",
      "unlock",
      "start",
      "stop",
      "restart",
      "maintenance",
      "verify",
      "drift",
      "portainer",
      "addon",
      "vpn",
      "retarget",
      "shares",
      "destroy",
      "mcp",
      "status",
      "advise",
      "logs",
      "preview",
      "localhost",
      "runner",
      "rotate",
      "secrets",
      "credentials",
      "cloudflare",
      "providers",
      "bug-report",
      "canary",
      "workflows",
      "wordpress",
      "game",
      "benchmark",
      "k8s",
    ]) {
      expect(ctx.output).toMatch(new RegExp(`^\\s+${name}\\b`, "m"));
    }
    expect(ALL_COMMANDS).toHaveLength(53);
  });

  it("exits 2 for an unknown command", async () => {
    const ctx = createTestContext();
    expect(await main(argv("nope"), ctx)).toBe(2);
    expect(ctx.errors).toContain("unknown command");
  });
});

describe("opscrew status", () => {
  it("says no phases have run in a fresh directory", async () => {
    const ctx = createTestContext({ cwd: dir });
    expect(await main(argv("status"), ctx)).toBe(0);
    expect(ctx.output).toBe("No phases have run yet. Start with `opscrew scan`.\n");
  });

  it("lists recorded phases with status and time", async () => {
    const paths = resolveProjectPaths(dir, { env: {} });
    const clock = { now: () => new Date("2026-10-11T08:30:00.000Z") };
    const store = new ProjectStateStore(paths.files.state, clock);
    await store.markPhase("scan", "ok", "2 findings");
    await store.markPhase("analyze", "failed");

    const ctx = createTestContext({ cwd: dir });
    expect(await main(argv("status"), ctx)).toBe(0);
    expect(ctx.output).toMatch(/scan\s+ok\s+2026-10-11T08:30:00.000Z\s+2 findings/);
    expect(ctx.output).toMatch(/analyze\s+failed\s+2026-10-11T08:30:00.000Z/);
    expect(ctx.output).toMatch(/design\s+not run/);
    // A move and the Portainer add-on are rows only once they ran.
    expect(ctx.output).not.toMatch(/retarget\s+not run/);
    expect(ctx.output).not.toMatch(/portainer\s+not run/);

    await store.markPhase("portainer", "ok", "on");
    const later = createTestContext({ cwd: dir });
    expect(await main(argv("status"), later)).toBe(0);
    expect(later.output).toMatch(/portainer\s+ok\s+2026-10-11T08:30:00.000Z\s+on/);
    expect(later.output).not.toMatch(/retarget\s+not run/);
  });

  it("honours the global --cwd option", async () => {
    const paths = resolveProjectPaths(dir, { env: {} });
    await new ProjectStateStore(paths.files.state).markPhase("scan", "ok");
    const ctx = createTestContext({ cwd: tmpdir() });
    expect(await main(argv("--cwd", dir, "status"), ctx)).toBe(0);
    expect(ctx.output).toMatch(/scan\s+ok/);
  });
});

describe("error mapping", () => {
  const withFailingCommands = (ctx: TestContext) => {
    const program = createProgram(ctx);
    program.command("boom").action(() => {
      throw new OpsCrewError("INVALID_INPUT", "That input is wrong.", {
        hint: "Pass a valid value.",
      });
    });
    program.command("crash").action(() => {
      throw new Error("kaboom");
    });
    return program;
  };

  it("prints a user-facing error and its hint without a stack trace, exit 2", async () => {
    const ctx = createTestContext();
    expect(await runProgram(withFailingCommands(ctx), argv("boom"), ctx)).toBe(2);
    expect(ctx.errors).toBe("✗ That input is wrong.\n  Pass a valid value.\n");
  });

  it("reports unexpected errors without a stack trace unless OPSCREW_DEBUG=1", async () => {
    const quiet = createTestContext();
    expect(await runProgram(withFailingCommands(quiet), argv("crash"), quiet)).toBe(2);
    expect(quiet.errors).toContain("✗ Something went wrong: kaboom");
    expect(quiet.errors).toContain("OPSCREW_DEBUG=1");
    expect(quiet.errors).not.toMatch(/\n\s+at /);

    const debug = createTestContext({ env: { OPSCREW_DEBUG: "1" } });
    expect(await runProgram(withFailingCommands(debug), argv("boom"), debug)).toBe(2);
    expect(await runProgram(withFailingCommands(debug), argv("crash"), debug)).toBe(2);
    expect(debug.errors).toMatch(/\n\s+at /);
  });

  it("maps an invalid state file to a plain-English error", async () => {
    const paths = resolveProjectPaths(dir, { env: {} });
    await new ProjectStateStore(paths.files.state).markPhase("scan", "ok");
    await writeFile(paths.files.state, "{not json");
    const ctx = createTestContext({ cwd: dir });
    expect(await main(argv("status"), ctx)).toBe(2);
    expect(ctx.errors).toContain("is not a valid OpsCrew state file.");
    expect(ctx.errors).toContain("Delete the file to reset");
  });

  it("redacts secrets in error output", async () => {
    const ctx = createTestContext();
    const secret = `value-${"x".repeat(24)}`;
    ctx.redactor.addLiteral(secret, "HCLOUD_TOKEN");
    const program = createProgram(ctx);
    program.command("leak").action(() => {
      throw new OpsCrewError("PROVIDER_ERROR", `Token ${secret} was rejected.`);
    });
    expect(await runProgram(program, argv("leak"), ctx)).toBe(2);
    expect(ctx.errors).not.toContain(secret);
    expect(ctx.errors).toContain("HCLOUD_TOKEN");
  });
});

const events = (...args: string[]) =>
  argv("--ui", "events", "--ui-client", "opscrew-vscode", ...args);

describe("event mode (--ui events)", () => {
  it("without --ui events keeps today's context, prompts, approval handler and reporter", async () => {
    const ctx = createTestContext({ cwd: dir });
    const { stdout, stderr, showOnce, reporter } = ctx;
    expect(await main(argv("status"), ctx)).toBe(0);
    expect(ctx.output).toBe("No phases have run yet. Start with `opscrew scan`.\n");
    expect(ctx.ui).toBeUndefined();
    expect(ctx.isInteractive).toBe(false);
    expect(ctx.stdout).toBe(stdout);
    expect(ctx.stderr).toBe(stderr);
    expect(ctx.showOnce).toBe(showOnce);
    expect(ctx.reporter).toBe(reporter);
    expect(eventSessionOf(ctx)).toBeUndefined();
    // Nothing attached: commands get clack's prompts and `createApprovalHandler`'s handler.
    expect(servicesOf(ctx)).toEqual({});
    expect(promptsOf(ctx)).toBe(clackPrompts);
  });

  it("runs opscrew status through the protocol: hello, its output as progress lines, then one result", async () => {
    const paths = resolveProjectPaths(dir, { env: {} });
    const clock = { now: () => new Date("2026-10-11T08:30:00.000Z") };
    await new ProjectStateStore(paths.files.state, clock).markPhase("scan", "ok", "2 findings");
    const terminal = createTestContext({ cwd: dir });
    expect(await main(argv("status"), terminal)).toBe(0);

    const ctx = createTestContext({ cwd: dir });
    const client = eventClient();
    withServices(ctx, client.services);
    expect(await main(events("status"), ctx)).toBe(0);

    // Each chunk is one whole line, and each line is one of the protocol's.
    for (const chunk of client.chunks) expect(chunk.indexOf("\n")).toBe(chunk.length - 1);
    const lines = client.lines();
    const [hello, ...middle] = lines;
    const result = middle.pop();
    expect(hello).toEqual({
      type: "hello",
      protocol: 1,
      version: ctx.version,
      client: "opscrew-vscode",
    });
    expect(result).toEqual({ type: "result", ok: true, exitCode: 0 });
    const rest = middle;
    expect(rest.filter((line) => line.type !== "progress")).toEqual([]);
    expect(rest.length).toBeGreaterThan(1);
    const text = rest.map((line) => (line.type === "progress" ? `${line.text}\n` : "")).join("");
    expect(text).toBe(terminal.output);
    expect(ctx.output).toBe("");
    expect(ctx.errors).toBe("");

    // The run is over, so the client's input is no longer read.
    client.input.write(`${JSON.stringify({ id: 1, value: true })}\n`);
    await new Promise((resolve) => setImmediate(resolve));
    expect(client.chunks).toHaveLength(lines.length);
  });

  it("ends a failed run with one result line carrying the error, and nothing on standard error", async () => {
    const ctx = createTestContext({ cwd: dir });
    const client = eventClient();
    withServices(ctx, client.services);
    const code = await main(events("rollback", "--to", "not-a-release"), ctx);
    expect(code).not.toBe(0);
    const lines = client.lines();
    expect(lines.filter((line) => line.type === "result")).toHaveLength(1);
    expect(lines.at(-1)).toMatchObject({ type: "result", ok: false, exitCode: code });
    expect((lines.at(-1) as { code?: string }).code).toEqual(expect.any(String));
    expect(ctx.errors).toBe("");
  });

  it("ends with the error a step printed only when that step ended the run", async () => {
    const run = async (goesOn: boolean) => {
      const ctx = createTestContext({ cwd: dir });
      const client = eventClient();
      withServices(ctx, client.services);
      const program = createProgram(ctx);
      program.command("steps").action(async () => {
        const first = runPhaseCommand(ctx, async () => {
          throw new OpsCrewError("INVALID_INPUT", "The first step failed.");
        });
        if (!goesOn) return first;
        await first.catch(() => undefined);
        ctx.stdout("The second step found 2 problems.\n");
        throw new CliExit(1);
      });
      const code = await runProgram(program, events("steps"), ctx);
      return { code, result: client.lines().at(-1) };
    };
    expect(await run(false)).toEqual({
      code: 2,
      result: {
        type: "result",
        ok: false,
        exitCode: 2,
        code: "INVALID_INPUT",
        message: "The first step failed.",
      },
    });
    expect(await run(true)).toEqual({
      code: 1,
      result: { type: "result", ok: false, exitCode: 1 },
    });
  });

  it("asks questions and approvals over the protocol, each waiting 15 minutes or --ui-timeout", async () => {
    const runner: CommandRunner = {
      run: vi.fn(async () => ({ exitCode: 0, stdout: "Ada Lovelace\n", stderr: "" })),
    };
    const clock = { now: () => new Date("2026-12-19T09:00:00.000Z") };
    const run = async (...globals: string[]) => {
      const ctx = createTestContext({ cwd: dir, env: { OPSCREW_HOME: path.join(dir, "home") } });
      const client = eventClient([
        { id: 1, value: true },
        { id: 2, value: true },
      ]);
      withServices(ctx, { runner, clock, ...client.services });
      const program = createProgram(ctx);
      const seen: unknown[] = [];
      program.command("ask").action(async () => {
        seen.push(ctx.isInteractive);
        seen.push(await promptsOf(ctx).confirm({ message: "Use this server?" }));
        const record = await createPhaseDeps(ctx, { ai: false }).approvals.request({
          kind: "iac-apply",
          title: "Create 4 resources on Hetzner Cloud",
          details: "+ hcloud_server.app",
          planHash: "ab".repeat(32),
        });
        seen.push(record.approved, record.approver, record.planHash);
      });
      expect(await runProgram(program, events(...globals, "ask"), ctx)).toBe(0);
      return { seen, client };
    };

    const byDefault = await run();
    expect(byDefault.seen).toEqual([
      true,
      true,
      true,
      "Ada Lovelace via opscrew-vscode",
      "ab".repeat(32),
    ]);
    expect(byDefault.client.lines().map((line) => line.type)).toEqual([
      "hello",
      "ask",
      "ask",
      "result",
    ]);
    expect(byDefault.client.lines()[2]).toMatchObject({
      kind: "approval",
      planHash: "ab".repeat(32),
    });
    expect(byDefault.client.timeouts).toEqual([15 * 60_000, 15 * 60_000]);
    expect((await run("--ui-timeout", "2")).client.timeouts).toEqual([2 * 60_000, 2 * 60_000]);
  });

  it("refuses a missing or malformed --ui-client, a --ui-timeout outside 1 to 120 and an unknown --ui, before anything runs", async () => {
    const cases: [string[], string][] = [
      [["--ui", "events"], "--ui-client <name>"],
      ...["VSCode", "-vscode", "a".repeat(41), "my client", ""].map((name): [string[], string] => [
        ["--ui", "events", "--ui-client", name],
        "lower-case letters, digits and hyphens",
      ]),
      ...["0", "121", "1.5", "ten"].map((minutes): [string[], string] => [
        ["--ui", "events", "--ui-client", "opscrew-vscode", "--ui-timeout", minutes],
        "from 1 to 120",
      ]),
      [["--ui", "gui"], "terminal, events"],
    ];
    for (const [globals, message] of cases) {
      const ctx = createTestContext({ cwd: dir });
      const client = eventClient();
      withServices(ctx, client.services);
      expect(await main(argv(...globals, "status"), ctx), globals.join(" ")).toBe(2);
      expect(ctx.errors, globals.join(" ")).toContain(message);
      expect(ctx.output, globals.join(" ")).toBe("");
      expect(client.chunks, globals.join(" ")).toEqual([]);
    }
  });

  it("takes a 40-character client name and a time limit of 1 or 120 minutes", async () => {
    for (const [name, minutes] of [
      ["a".repeat(40), "1"],
      ["0-vscode", "120"],
    ] as const) {
      const ctx = createTestContext({ cwd: dir });
      const client = eventClient();
      withServices(ctx, client.services);
      const args = argv("--ui", "events", "--ui-client", name, "--ui-timeout", minutes, "status");
      expect(await main(args, ctx)).toBe(0);
      expect(client.lines()[0]).toMatchObject({ type: "hello", client: name });
    }
  });

  it("refuses --yes and opscrew mcp before anything runs, and takes --approve and --plan-only", async () => {
    const run = async (...args: string[]) => {
      const ctx = createTestContext({ cwd: dir });
      const client = eventClient();
      withServices(ctx, {
        ...client.services,
        mcp: { stdin: new PassThrough(), stdout: new PassThrough() },
      });
      const program = createProgram(ctx);
      const action = vi.fn();
      program
        .command("change")
        .option("--yes")
        .option("--approve <hash...>")
        .option("--plan-only")
        .action(action);
      const code = await runProgram(program, events(...args), ctx);
      return { code, action, ctx, client };
    };

    const yes = await run("change", "--yes");
    expect(yes.code).toBe(2);
    expect(yes.action).not.toHaveBeenCalled();
    expect(yes.ctx.errors).toContain("does not go with --yes");
    expect(yes.client.chunks).toEqual([]);

    // A --yes a parent command takes counts too: `opscrew group --yes change`.
    const ctx = createTestContext({ cwd: dir });
    const client = eventClient();
    withServices(ctx, client.services);
    const program = createProgram(ctx);
    const action = vi.fn();
    program.command("group").option("--yes").command("change").action(action);
    expect(await runProgram(program, events("group", "--yes", "change"), ctx)).toBe(2);
    expect(action).not.toHaveBeenCalled();
    expect(ctx.errors).toContain("does not go with --yes");
    expect(client.chunks).toEqual([]);

    const mcp = await run("mcp");
    expect(mcp.code).toBe(2);
    expect(mcp.ctx.errors).toContain("`opscrew mcp` uses standard input and output");
    expect(mcp.client.chunks).toEqual([]);

    const flags = await run("change", "--approve", "ab".repeat(32), "--plan-only");
    expect(flags.code).toBe(0);
    expect(flags.action).toHaveBeenCalledOnce();
    expect(flags.client.lines()).toEqual([
      { type: "hello", protocol: 1, version: flags.ctx.version, client: "opscrew-vscode" },
      { type: "result", ok: true, exitCode: 0 },
    ]);
  });
});
