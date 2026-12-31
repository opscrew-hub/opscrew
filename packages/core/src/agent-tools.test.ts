import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  ApprovalRequest,
  AuditInput,
  BuiltinTool,
  CommandResult,
  CommandRunner,
  RuntimeEvent,
  ToolCall,
  ToolDecision,
} from "@opscrew/contracts";
import { afterEach, describe, expect, it } from "vitest";
// Imported through core's public root on purpose: T5201 requires these to be exported from
// `@opscrew/core`, not only from `./agent-tools`.
import {
  type BuiltinToolGate,
  builtinToolSchemas,
  executeBuiltinTool,
  gateAndRunBuiltinTool,
  lineRedactor,
  Redactor,
  resolveBashCommand,
  resolveGitBashWindows,
  type ToolExecResult,
  type ToolExecutionContext,
  withGitSafety,
} from "./index";
import { fakeSecret } from "./testing";

const ALL_BUILTINS: readonly BuiltinTool[] = ["Read", "Glob", "Grep", "Edit", "Write", "Bash"];

const tempDirs: string[] = [];

async function makeTempProject(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "opscrew-core-agent-tools-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  }
});

type RunOpts = Parameters<CommandRunner["run"]>[2];

class RecordingRunner implements CommandRunner {
  calls: Array<{ command: string; args: string[]; options?: RunOpts }> = [];
  next: CommandResult = { exitCode: 0, stdout: "ok\n", stderr: "", timedOut: false };

  async run(command: string, args: string[], options?: RunOpts): Promise<CommandResult> {
    this.calls.push({ command, args, ...(options === undefined ? {} : { options }) });
    return this.next;
  }
}

function ctxFor(projectRoot: string, runner: CommandRunner): ToolExecutionContext {
  return { projectRoot, env: {}, runner };
}

describe("builtinToolSchemas", () => {
  it("returns neutral schemas (name, description, JSON schema) in the requested order", () => {
    const schemas = builtinToolSchemas(ALL_BUILTINS);
    expect(schemas.map((s) => s.name)).toEqual(["Read", "Glob", "Grep", "Edit", "Write", "Bash"]);
    for (const schema of schemas) {
      // Neutral: no wire-format fields such as OpenAI's `type: "function"` or `strict`.
      expect(Object.keys(schema).sort()).toEqual(["description", "name", "parameters"]);
      expect(typeof schema.description).toBe("string");
      expect(schema.description.length).toBeGreaterThan(0);
      expect(schema.parameters.type).toBe("object");
      expect(schema.parameters.additionalProperties).toBe(false);
      // Every required field is a declared property.
      const props = Object.keys(schema.parameters.properties as Record<string, unknown>);
      for (const req of schema.parameters.required as string[]) {
        expect(props).toContain(req);
      }
      // Plain JSON so each runtime can map it to its own wire format.
      expect(JSON.parse(JSON.stringify(schema))).toEqual(schema);
    }
  });

  it("uses DefaultToolPolicy parameter names", () => {
    const byName = Object.fromEntries(
      builtinToolSchemas(ALL_BUILTINS).map((s) => [s.name, s.parameters]),
    );
    expect(byName.Read?.required).toEqual(["file_path"]);
    expect(byName.Write?.required).toEqual(["file_path", "content"]);
    expect(byName.Edit?.required).toEqual(["file_path", "old_string", "new_string"]);
    expect(byName.Glob?.required).toEqual(["pattern"]);
    expect(byName.Grep?.required).toEqual(["pattern"]);
    expect(byName.Bash?.required).toEqual(["command"]);
    expect(Object.keys(byName.Read?.properties as object)).toEqual([
      "file_path",
      "offset",
      "limit",
    ]);
    expect(Object.keys(byName.Grep?.properties as object)).toEqual([
      "pattern",
      "path",
      "glob",
      "ignore_case",
    ]);
    expect(Object.keys(byName.Edit?.properties as object)).toContain("replace_all");
    expect(Object.keys(byName.Bash?.properties as object)).toEqual(["command", "timeout_ms"]);
  });

  it("returns only the enabled built-ins (read-only analyze subset)", () => {
    const schemas = builtinToolSchemas(["Read", "Glob", "Grep"]);
    expect(schemas.map((s) => s.name)).toEqual(["Read", "Glob", "Grep"]);
    expect(builtinToolSchemas([])).toEqual([]);
  });
});

describe("resolveBashCommand", () => {
  it("runs bash (never /bin/sh) on POSIX platforms", () => {
    const resolved = resolveBashCommand(
      "echo $'hello'",
      { PATH: "/usr/bin" },
      "linux",
      () => true,
      (name) => (name === "bash" ? "/usr/bin/bash" : undefined),
    );
    expect(resolved).toEqual({ ok: true, command: "/usr/bin/bash", args: ["-c", "echo $'hello'"] });

    const fallbackName = resolveBashCommand(
      "echo ok",
      {},
      "darwin",
      () => false,
      () => undefined,
    );
    expect(fallbackName).toEqual({ ok: true, command: "bash", args: ["-c", "echo ok"] });
  });

  it("uses CLAUDE_CODE_GIT_BASH_PATH or Git for Windows bin\\bash.exe on Windows", () => {
    const fromEnv = resolveBashCommand(
      "ls",
      { CLAUDE_CODE_GIT_BASH_PATH: "C:\\Program Files\\Git\\bin\\bash.exe" },
      "win32",
      (p) => p === "C:\\Program Files\\Git\\bin\\bash.exe",
      () => undefined,
    );
    expect(fromEnv).toEqual({
      ok: true,
      command: "C:\\Program Files\\Git\\bin\\bash.exe",
      args: ["-c", "ls"],
    });

    const besideGit = resolveBashCommand(
      "ls",
      {},
      "win32",
      (p) => p === "C:\\Program Files\\Git\\bin\\bash.exe",
      (name) => (name === "git" ? "C:\\Program Files\\Git\\cmd\\git.exe" : undefined),
    );
    expect(besideGit).toEqual({
      ok: true,
      command: "C:\\Program Files\\Git\\bin\\bash.exe",
      args: ["-c", "ls"],
    });

    // Inside a Git Bash terminal, PATH puts Git\mingw64\bin\git.exe first.
    const existing = new Set([
      "C:\\Program Files\\Git\\mingw64\\bin\\git.exe",
      "C:\\Program Files\\Git\\cmd\\git.exe",
      "C:\\Program Files\\Git\\bin\\bash.exe",
    ]);
    const findOnWinPath = (name: string, env: Record<string, string | undefined>) => {
      for (const dir of (env.PATH ?? "").split(";")) {
        const candidate = path.win32.join(dir, `${name}.exe`);
        if (existing.has(candidate)) return candidate;
      }
      return undefined;
    };
    const fromMingwPath = resolveBashCommand(
      "ls",
      { PATH: "C:\\Program Files\\Git\\mingw64\\bin;C:\\Program Files\\Git\\cmd" },
      "win32",
      (p) => existing.has(p),
      findOnWinPath,
    );
    expect(fromMingwPath).toEqual({
      ok: true,
      command: "C:\\Program Files\\Git\\bin\\bash.exe",
      args: ["-c", "ls"],
    });
  });

  it("rejects System32/WindowsApps bash and never falls back to cmd.exe on Windows", () => {
    const wslOnly = resolveBashCommand(
      "cat 'a & echo X %SECRET% & '",
      {
        CLAUDE_CODE_GIT_BASH_PATH: "C:\\WINDOWS\\System32\\bash.exe",
        ComSpec: "C:\\WINDOWS\\System32\\cmd.exe",
      },
      "win32",
      () => true,
      (name) => (name === "bash" ? "C:\\WINDOWS\\System32\\bash.exe" : undefined),
    );
    expect(wslOnly.ok).toBe(false);
    if (!wslOnly.ok) expect(wslOnly.reason).toContain("Git for Windows");

    const storeApp = resolveBashCommand(
      "ls",
      {
        CLAUDE_CODE_GIT_BASH_PATH:
          "C:\\Users\\dev\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe",
      },
      "win32",
      () => true,
      () => undefined,
    );
    expect(storeApp.ok).toBe(false);
  });
});

describe("resolveGitBashWindows", () => {
  it("finds bash.exe next to Git's mingw64 git.exe and ignores System32 git", () => {
    const existing = new Set([
      "C:\\Program Files\\Git\\mingw64\\bin\\git.exe",
      "C:\\Program Files\\Git\\bin\\bash.exe",
    ]);
    expect(
      resolveGitBashWindows(
        {},
        (p) => existing.has(p),
        (name) => (name === "git" ? "C:\\Program Files\\Git\\mingw64\\bin\\git.exe" : undefined),
      ),
    ).toBe("C:\\Program Files\\Git\\bin\\bash.exe");

    expect(
      resolveGitBashWindows(
        {},
        () => true,
        (name) => (name === "git" ? "C:\\WINDOWS\\System32\\git.exe" : undefined),
      ),
    ).toBeUndefined();
  });
});

describe("executeBuiltinTool", () => {
  it("reads files with 1-based offset and limit, and refuses secrets or root escapes", async () => {
    const root = await makeTempProject();
    await writeFile(path.join(root, "app.ts"), "line1\nline2\nline3\nline4\n");
    await writeFile(path.join(root, ".env"), "SECRET=value\n");
    const runner = new RecordingRunner();

    const read: ToolExecResult = await executeBuiltinTool(
      "Read",
      { file_path: "app.ts", offset: 2, limit: 2 },
      ctxFor(root, runner),
    );
    expect(read.ok).toBe(true);
    expect(read.output).toContain("2\tline2");
    expect(read.output).toContain("3\tline3");
    expect(read.output).not.toContain("line1");
    expect(read.output).not.toContain("line4");

    const secret = await executeBuiltinTool("Read", { file_path: ".env" }, ctxFor(root, runner));
    expect(secret.ok).toBe(false);
    expect(secret.output).toContain("secrets");
    expect(secret.output).not.toContain("SECRET=value");

    const escaped = await executeBuiltinTool(
      "Read",
      { file_path: "../outside.txt" },
      ctxFor(root, runner),
    );
    expect(escaped.ok).toBe(false);
    expect(escaped.output).toContain("outside");

    const missingArg = await executeBuiltinTool("Read", {}, ctxFor(root, runner));
    expect(missingArg.ok).toBe(false);
  });

  it("writes and edits files inside projectRoot and rejects non-unique edits unless replace_all", async () => {
    const root = await makeTempProject();
    const runner = new RecordingRunner();

    const written = await executeBuiltinTool(
      "Write",
      { file_path: "src/server.ts", content: "const a = 1;\nconst b = 1;\n" },
      ctxFor(root, runner),
    );
    expect(written.ok).toBe(true);
    expect(await readFile(path.join(root, "src/server.ts"), "utf8")).toBe(
      "const a = 1;\nconst b = 1;\n",
    );

    const ambiguous = await executeBuiltinTool(
      "Edit",
      { file_path: "src/server.ts", old_string: "= 1", new_string: "= 2" },
      ctxFor(root, runner),
    );
    expect(ambiguous.ok).toBe(false);
    expect(ambiguous.output).toContain("2 times");

    const notFound = await executeBuiltinTool(
      "Edit",
      { file_path: "src/server.ts", old_string: "absent", new_string: "x" },
      ctxFor(root, runner),
    );
    expect(notFound.ok).toBe(false);
    expect(notFound.output).toContain("not found");

    const all = await executeBuiltinTool(
      "Edit",
      { file_path: "src/server.ts", old_string: "= 1", new_string: "= 2", replace_all: true },
      ctxFor(root, runner),
    );
    expect(all.ok).toBe(true);
    expect(await readFile(path.join(root, "src/server.ts"), "utf8")).toBe(
      "const a = 2;\nconst b = 2;\n",
    );

    const secretWrite = await executeBuiltinTool(
      "Write",
      { file_path: ".env", content: "X=1\n" },
      ctxFor(root, runner),
    );
    expect(secretWrite.ok).toBe(false);
    expect(secretWrite.output).toContain("secrets");
  });

  it("blocks symlink escapes during Read and Write as defense in depth", async () => {
    const outer = await makeTempProject();
    const root = path.join(outer, "app");
    await mkdir(root, { recursive: true });
    const outsideFile = path.join(outer, "outside.txt");
    await writeFile(outsideFile, "outside-data");
    const linkPath = path.join(root, "escape.txt");
    try {
      await symlink(outsideFile, linkPath);
    } catch {
      // Skip on Windows environments without symlink privileges.
      return;
    }
    const runner = new RecordingRunner();
    const read = await executeBuiltinTool(
      "Read",
      { file_path: "escape.txt" },
      ctxFor(root, runner),
    );
    expect(read.ok).toBe(false);

    const write = await executeBuiltinTool(
      "Write",
      { file_path: "escape.txt", content: "overwrite" },
      ctxFor(root, runner),
    );
    expect(write.ok).toBe(false);
    expect(await readFile(outsideFile, "utf8")).toBe("outside-data");
  });

  it("globs and greps files while always skipping secret files", async () => {
    const root = await makeTempProject();
    await mkdir(path.join(root, "src"), { recursive: true });
    await writeFile(path.join(root, "src/index.ts"), "export const PORT = 3000;\n");
    await writeFile(path.join(root, "src/health.ts"), "export const route = '/health';\n");
    await writeFile(path.join(root, ".env"), "PORT=3000\nAPI_SECRET=do-not-leak\n");
    await writeFile(path.join(root, "server.key"), "PORT=3000\n");
    const runner = new RecordingRunner();

    const globbed = await executeBuiltinTool("Glob", { pattern: "**/*" }, ctxFor(root, runner));
    expect(globbed.ok).toBe(true);
    expect(globbed.output).toContain("src/index.ts");
    expect(globbed.output).toContain("src/health.ts");
    expect(globbed.output).not.toContain(".env");
    expect(globbed.output).not.toContain("server.key");

    const grepped = await executeBuiltinTool(
      "Grep",
      { pattern: "PORT", glob: "*.ts" },
      ctxFor(root, runner),
    );
    expect(grepped.ok).toBe(true);
    expect(grepped.output).toContain("src/index.ts:1:export const PORT = 3000;");
    expect(grepped.output).not.toContain(".env");
    expect(grepped.output).not.toContain("server.key");
    expect(grepped.output).not.toContain("do-not-leak");

    const unfilteredGrep = await executeBuiltinTool(
      "Grep",
      { pattern: "do-not-leak" },
      ctxFor(root, runner),
    );
    expect(unfilteredGrep.ok).toBe(true);
    expect(unfilteredGrep.output).not.toContain("do-not-leak");

    const badRegex = await executeBuiltinTool("Grep", { pattern: "(" }, ctxFor(root, runner));
    expect(badRegex.ok).toBe(false);
    expect(badRegex.output).toContain("Invalid regular expression");
  });

  it("runs Bash with a sanitized environment and denies when Git Bash is unavailable on Windows", async () => {
    const root = await makeTempProject();
    const runner = new RecordingRunner();
    runner.next = { exitCode: 0, stdout: "node v22\n", stderr: "", timedOut: false };

    const env = {
      PATH: "/usr/bin",
      OPENAI_API_KEY: fakeSecret("openai-key"),
      ANTHROPIC_API_KEY: fakeSecret("anthropic-key"),
      ANTHROPIC_AUTH_TOKEN: fakeSecret("anthropic-key"),
      ANTHROPIC_IDENTITY_TOKEN_FILE: "/tmp/runner/opscrew-anthropic-oidc-1234.jwt",
      CLAUDE_CODE_FEDERATION_CACHE_DIR: "/tmp/runner/opscrew-anthropic-oidc-cache-1234",
      ANTHROPIC_FEDERATION_RULE_ID: "fdrl_1",
      ANTHROPIC_ORGANIZATION_ID: "org_1",
      CLAUDE_CODE_USE_BEDROCK: "1",
      AWS_SECRET_ACCESS_KEY: fakeSecret("aws-secret-access-key"),
      AWS_WEB_IDENTITY_TOKEN_FILE: "/tmp/aws-oidc-token",
      CLAUDE_CODE_USE_VERTEX: "1",
      GOOGLE_GENAI_USE_VERTEXAI: "true",
      GOOGLE_APPLICATION_CREDENTIALS: "/etc/gcp.json",
      GOOGLE_GHA_CREDS_PATH: "/tmp/gha-gcp-wif.json",
      CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE: "/tmp/gcloud-wif.json",
      CLAUDE_CODE_USE_FOUNDRY: "1",
      AZURE_CLIENT_SECRET: fakeSecret("generic-password"),
      AZURE_FEDERATED_TOKEN_FILE: "/tmp/azure-wif-token",
      ANTHROPIC_FOUNDRY_API_KEY: fakeSecret("anthropic-key"),
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://pipelines.actions.githubusercontent.com/tok",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "gha-request-token-value",
      HCLOUD_TOKEN: fakeSecret("hcloud-token"),
      CLOUDFLARE_API_TOKEN: fakeSecret("cloudflare-token"),
      NODE_ENV: "test",
    };

    const res = await executeBuiltinTool(
      "Bash",
      { command: "node -v" },
      {
        projectRoot: root,
        env,
        runner,
        platform: "linux",
        findBin: (name) => (name === "bash" ? "/usr/bin/bash" : undefined),
      },
    );
    expect(res.ok).toBe(true);
    expect(res.output).toContain("node v22");
    expect(runner.calls).toHaveLength(1);
    expect(runner.calls[0]?.command).toBe("/usr/bin/bash");
    expect(runner.calls[0]?.args).toEqual(["-c", "node -v"]);
    expect(runner.calls[0]?.options?.cwd).toBe(root);
    // As runtime-openai's former sanitizeOpenAiBashEnv: no model or provider credentials.
    expect(runner.calls[0]?.options?.env).toEqual(
      withGitSafety({ PATH: "/usr/bin", NODE_ENV: "test" }),
    );

    // Agent file tools must never read, edit, write, glob, or grep ANTHROPIC_IDENTITY_TOKEN_FILE,
    // opscrew-anthropic-oidc-*, or gha-creds-* files even if they live inside the project root.
    const tokenFile = path.join(root, "runtime-id-token.txt");
    const prefixedTokenFile = path.join(root, "opscrew-anthropic-oidc-deadbeef.jwt");
    const ghaCredsFile = path.join(root, "gha-creds-0123456789abcdef.json");
    await writeFile(tokenFile, "secret-oidc-jwt-body\n");
    await writeFile(prefixedTokenFile, "secret-prefixed-jwt-body\n");
    await writeFile(ghaCredsFile, "secret-gha-creds-body\n");
    await writeFile(path.join(root, "safe.txt"), "hello\n");
    const oidcCtx: ToolExecutionContext = {
      projectRoot: root,
      env: {
        ANTHROPIC_IDENTITY_TOKEN_FILE: tokenFile,
        GOOGLE_APPLICATION_CREDENTIALS: ghaCredsFile,
      },
      runner,
    };
    expect(
      (await executeBuiltinTool("Read", { file_path: "runtime-id-token.txt" }, oidcCtx)).ok,
    ).toBe(false);
    expect(
      (
        await executeBuiltinTool(
          "Read",
          { file_path: "opscrew-anthropic-oidc-deadbeef.jwt" },
          oidcCtx,
        )
      ).ok,
    ).toBe(false);
    expect(
      (await executeBuiltinTool("Read", { file_path: "gha-creds-0123456789abcdef.json" }, oidcCtx))
        .ok,
    ).toBe(false);
    expect(
      (
        await executeBuiltinTool(
          "Edit",
          { file_path: "runtime-id-token.txt", old_string: "secret", new_string: "x" },
          oidcCtx,
        )
      ).ok,
    ).toBe(false);
    expect(
      (
        await executeBuiltinTool(
          "Write",
          { file_path: "runtime-id-token.txt", content: "x" },
          oidcCtx,
        )
      ).ok,
    ).toBe(false);
    const globRes = await executeBuiltinTool("Glob", { pattern: "*" }, oidcCtx);
    expect(globRes.ok).toBe(true);
    expect(globRes.output).toContain("safe.txt");
    expect(globRes.output).not.toContain("runtime-id-token.txt");
    expect(globRes.output).not.toContain("opscrew-anthropic-oidc-deadbeef.jwt");
    expect(globRes.output).not.toContain("gha-creds-0123456789abcdef.json");
    const grepRes = await executeBuiltinTool("Grep", { pattern: "secret-" }, oidcCtx);
    expect(grepRes.ok).toBe(true);
    expect(grepRes.output).toBe("(no matches)");

    const noGitBash = await executeBuiltinTool(
      "Bash",
      { command: "node -v" },
      {
        projectRoot: root,
        env,
        runner,
        platform: "win32",
        fileExists: () => false,
        findBin: () => undefined,
      },
    );
    expect(noGitBash.ok).toBe(false);
    expect(noGitBash.output).toContain("Git for Windows");
    expect(runner.calls).toHaveLength(1); // runner was never invoked
  });

  it("reports a non-zero exit and clamps the Bash timeout", async () => {
    const root = await makeTempProject();
    const runner = new RecordingRunner();
    runner.next = { exitCode: 2, stdout: "", stderr: "boom\n", timedOut: false };
    const bashCtx: ToolExecutionContext = {
      projectRoot: root,
      env: { PATH: "/usr/bin" },
      runner,
      platform: "linux",
      findBin: (name) => (name === "bash" ? "/usr/bin/bash" : undefined),
    };

    const failed = await executeBuiltinTool(
      "Bash",
      { command: "false", timeout_ms: 10_000_000 },
      bashCtx,
    );
    expect(failed.ok).toBe(false);
    expect(failed.output).toContain("Exit code 2");
    expect(failed.output).toContain("stderr:\nboom");
    expect(runner.calls[0]?.options?.timeoutMs).toBe(300_000);

    const empty = await executeBuiltinTool("Bash", { command: "  " }, bashCtx);
    expect(empty.ok).toBe(false);
    expect(runner.calls).toHaveLength(1);
  });

  it("gives the shell's Git safe.bareRepository, and runs no shell in a planted folder", async () => {
    const root = await makeTempProject();
    const runner = new RecordingRunner();
    const bashCtx: ToolExecutionContext = {
      projectRoot: root,
      env: {
        PATH: "/usr/bin",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "a.b",
        GIT_CONFIG_VALUE_0: "c",
      },
      runner,
      platform: "linux",
      findBin: (name) => (name === "bash" ? "/usr/bin/bash" : undefined),
    };
    expect((await executeBuiltinTool("Bash", { command: "git status" }, bashCtx)).ok).toBe(true);
    expect(runner.calls[0]?.options?.env).toMatchObject({
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "a.b",
      GIT_CONFIG_KEY_1: "safe.bareRepository",
      GIT_CONFIG_VALUE_1: "explicit",
    });

    await mkdir(path.join(root, "refs"));
    await writeFile(path.join(root, "HEAD"), "ref: refs/heads/main\n");
    const denied = await executeBuiltinTool("Bash", { command: "git status" }, bashCtx);
    expect(denied.ok).toBe(false);
    expect(denied.output).toMatch(/^Bash denied: .* holds files that look like a Git repository/);
    expect(runner.calls).toHaveLength(1);
  });
});

describe("gateAndRunBuiltinTool", () => {
  const SECRET = fakeSecret("github-token");
  const redact = (text: string) => text.split(SECRET).join("[REDACTED]");

  interface Harness {
    gate: BuiltinToolGate;
    runner: RecordingRunner;
    audit: AuditInput[];
    events: RuntimeEvent[];
    policyCalls: ToolCall[];
    approvalRequests: ApprovalRequest[];
  }

  function harness(
    root: string,
    decision: ToolDecision,
    overrides: Partial<BuiltinToolGate> = {},
  ): Harness {
    const runner = new RecordingRunner();
    const audit: AuditInput[] = [];
    const events: RuntimeEvent[] = [];
    const policyCalls: ToolCall[] = [];
    const approvalRequests: ApprovalRequest[] = [];
    const gate: BuiltinToolGate = {
      projectRoot: root,
      env: { PATH: "/usr/bin" },
      runner,
      platform: "linux",
      findBin: (name) => (name === "bash" ? "/usr/bin/bash" : undefined),
      policy: {
        evaluate: (call) => {
          policyCalls.push(call);
          return decision;
        },
      },
      audit: {
        append: async (entry) => {
          audit.push(entry);
        },
      },
      redact,
      emit: (event) => events.push(event),
      phase: "adapt",
      profile: "edit-repo",
      enabledTools: new Set(["Read", "Write", "Bash"]),
      ...overrides,
    };
    return { gate, runner, audit, events, policyCalls, approvalRequests };
  }

  function approving(h: Harness, answer: () => Promise<{ approved: boolean }>) {
    return {
      request: async (request: ApprovalRequest) => {
        h.approvalRequests.push(request);
        return answer();
      },
    };
  }

  it("runs an allowed call, audits it as allowed and redacts the output", async () => {
    const root = await makeTempProject();
    await writeFile(path.join(root, "notes.txt"), `token ${SECRET}\n`);
    const h = harness(root, { decision: "allow" }, { sessionId: "sess-1" });

    const result = await gateAndRunBuiltinTool(
      "Read",
      JSON.stringify({ file_path: "notes.txt" }),
      h.gate,
    );

    expect(result.ok).toBe(true);
    expect(result.output).toContain("token [REDACTED]");
    expect(result.output).not.toContain(SECRET);
    expect(h.policyCalls).toEqual([
      {
        tool: "Read",
        input: { file_path: "notes.txt" },
        phase: "adapt",
        profile: "edit-repo",
        projectRoot: root,
      },
    ]);
    expect(h.audit).toEqual([
      {
        kind: "tool-call",
        actor: "agent",
        action: "Read",
        phase: "adapt",
        sessionId: "sess-1",
        target: "notes.txt",
        decision: "allow",
      },
    ]);
    expect(h.events).toEqual([
      { kind: "tool-call", tool: "Read", message: "Read: notes.txt" },
      { kind: "tool-result", tool: "Read", message: "Read finished" },
    ]);
  });

  it("takes arguments already parsed into an object, and empty arguments as {}", async () => {
    const root = await makeTempProject();
    await writeFile(path.join(root, "a.txt"), "hello\n");
    const h = harness(root, { decision: "allow" });

    const parsed = await gateAndRunBuiltinTool("Read", { file_path: "a.txt" }, h.gate);
    expect(parsed.ok).toBe(true);
    expect(parsed.output).toContain("hello");

    await gateAndRunBuiltinTool("Read", "  ", h.gate);
    expect(h.policyCalls[1]?.input).toEqual({});
  });

  it("shows nothing of a result it could not mask", async () => {
    const root = await makeTempProject();
    await writeFile(path.join(root, "notes.txt"), `token ${SECRET}\n`);
    const failing = (text: string) => {
      if (text.includes(SECRET)) throw new Error(`could not mask ${text}`);
      return text;
    };
    const input = JSON.stringify({ file_path: "notes.txt" });
    for (const redactLines of [undefined, failing, (text: string) => text]) {
      const h = harness(
        root,
        { decision: "allow" },
        { redact: failing, ...(redactLines === undefined ? {} : { redactLines }) },
      );
      const result = await gateAndRunBuiltinTool("Read", input, h.gate);
      expect(result.ok).toBe(false);
      expect(result.output).toContain("OpsCrew could not mask this result, so it is not shown");
      expect(JSON.stringify([result, h.audit, h.events])).not.toContain(SECRET);
    }
  });

  it("audits a failed tool run with its redacted, shortened output", async () => {
    const root = await makeTempProject();
    const h = harness(root, { decision: "allow" });
    h.runner.next = {
      exitCode: 1,
      stdout: "",
      stderr: `${SECRET} ${"x".repeat(400)}`,
      timedOut: false,
    };

    const result = await gateAndRunBuiltinTool("Bash", { command: "ls" }, h.gate);

    expect(result.ok).toBe(false);
    expect(result.output).not.toContain(SECRET);
    const entry = h.audit[0];
    expect(entry?.decision).toBe("allow");
    expect(entry?.detail?.startsWith("failed: ")).toBe(true);
    expect(entry?.detail).not.toContain(SECRET);
    expect(entry?.detail?.endsWith("…")).toBe(true);
    expect(h.events.at(-1)).toEqual({ kind: "tool-result", tool: "Bash", message: "Bash failed" });
  });

  it("redacts a secret at the cut of the output and of the audit's detail before shortening", async () => {
    const root = await makeTempProject();
    const h = harness(root, { decision: "allow" });
    h.runner.next = {
      exitCode: 1,
      stdout: "",
      // One token across the audit's 300 characters, one across the output's 64,000.
      stderr: `${"-".repeat(270)}${SECRET}${"-".repeat(63_675)}${SECRET} ${"-".repeat(100)}`,
      timedOut: false,
    };

    const result = await gateAndRunBuiltinTool("Bash", { command: "ls" }, h.gate);

    expect(result.output).toContain("more characters truncated");
    expect(result.output).not.toContain("ghp_");
    expect(h.audit[0]?.detail).toContain("[REDACTED]");
    expect(h.audit[0]?.detail).not.toContain("ghp_");
  });

  it("denies what the policy denies: audited, reported, and the tool never runs", async () => {
    const root = await makeTempProject();
    const h = harness(root, { decision: "deny", reason: `Blocked ${SECRET}.` });

    const result = await gateAndRunBuiltinTool("Bash", { command: `echo ${SECRET}` }, h.gate);

    expect(result).toEqual({ ok: false, output: "Tool call denied: Blocked [REDACTED]." });
    expect(h.runner.calls).toHaveLength(0);
    expect(h.audit).toEqual([
      {
        kind: "tool-denied",
        actor: "opscrew",
        action: "Bash",
        phase: "adapt",
        target: "echo [REDACTED]",
        decision: "deny",
        detail: "Blocked [REDACTED].",
      },
    ]);
    expect(h.events).toEqual([
      { kind: "tool-denied", tool: "Bash", message: "Bash denied: Blocked [REDACTED]." },
    ]);
  });

  it("denies an `ask` when no approval handler is there, and the tool never runs", async () => {
    const root = await makeTempProject();
    const h = harness(root, { decision: "ask", reason: "Bash needs approval." });

    const result = await gateAndRunBuiltinTool("Bash", { command: "make" }, h.gate);

    const reason =
      "Bash needs approval. No one is available to approve it in this run, so it was denied.";
    expect(result).toEqual({ ok: false, output: `Tool call denied: ${reason}` });
    expect(h.runner.calls).toHaveLength(0);
    expect(h.audit).toEqual([
      {
        kind: "tool-denied",
        actor: "opscrew",
        action: "Bash",
        phase: "adapt",
        target: "make",
        decision: "deny",
        detail: reason,
      },
    ]);
  });

  it("runs an approved `ask` and audits it as approved", async () => {
    const root = await makeTempProject();
    const h = harness(root, { decision: "ask", reason: `Bash needs approval (${SECRET}).` });
    const gate = { ...h.gate, approvals: approving(h, async () => ({ approved: true })) };

    const result = await gateAndRunBuiltinTool("Bash", { command: "make" }, gate);

    expect(result.ok).toBe(true);
    expect(h.runner.calls).toHaveLength(1);
    expect(h.approvalRequests).toEqual([
      {
        kind: "tool-call",
        title: "Allow the adapt agent to use Bash?",
        details: "Bash: make\nBash needs approval ([REDACTED]).",
      },
    ]);
    expect(h.audit).toEqual([
      {
        kind: "tool-call",
        actor: "agent",
        action: "Bash",
        phase: "adapt",
        target: "make",
        decision: "approved",
      },
    ]);
  });

  it("shows the redacted new content of a GitHub Actions file in its approval request", async () => {
    const root = await makeTempProject();
    const h = harness(root, { decision: "ask", reason: "Workflow change." });
    const gate = { ...h.gate, approvals: approving(h, async () => ({ approved: false })) };
    const content = `token: ${SECRET}\n${"y".repeat(4100)}`;

    await gateAndRunBuiltinTool("Write", { file_path: ".github/workflows/ci.yml", content }, gate);

    const details = h.approvalRequests[0]?.details ?? "";
    expect(
      details.startsWith(
        "Write: .github/workflows/ci.yml\nWorkflow change.\n\nThe new content:\ntoken: [REDACTED]\n",
      ),
    ).toBe(true);
    expect(details).not.toContain(SECRET);
    const shown = redact(content);
    expect(details).toContain(`\n… ${shown.length - 4000} more characters not shown`);
  });

  it("denies an `ask` the user refuses or whose approval handler throws, audited as refused", async () => {
    const root = await makeTempProject();
    for (const answer of [
      async () => ({ approved: false }),
      async (): Promise<{ approved: boolean }> => {
        throw new Error("prompt closed");
      },
    ]) {
      const h = harness(root, { decision: "ask", reason: "Bash needs approval." });
      const gate = { ...h.gate, approvals: approving(h, answer) };

      const result = await gateAndRunBuiltinTool("Bash", { command: "make" }, gate);

      const reason = "Bash needs approval. The request was not approved.";
      expect(result).toEqual({ ok: false, output: `Tool call denied: ${reason}` });
      expect(h.runner.calls).toHaveLength(0);
      expect(h.audit).toEqual([
        {
          kind: "tool-denied",
          actor: "opscrew",
          action: "Bash",
          phase: "adapt",
          target: "make",
          decision: "refused",
          detail: reason,
        },
      ]);
      expect(h.events).toEqual([
        { kind: "tool-denied", tool: "Bash", message: `Bash denied: ${reason}` },
      ]);
    }
  });

  it("denies a tool not enabled for the phase without asking the policy", async () => {
    const root = await makeTempProject();
    const h = harness(
      root,
      { decision: "allow" },
      { profile: "read-only", enabledTools: new Set(["Read"]) },
    );

    const result = await gateAndRunBuiltinTool("Bash", { command: "ls" }, h.gate);

    const reason = "Bash is not enabled for this phase (read-only profile).";
    expect(result).toEqual({ ok: false, output: `Tool call denied: ${reason}` });
    expect(h.policyCalls).toHaveLength(0);
    expect(h.runner.calls).toHaveLength(0);
    expect(h.audit).toEqual([
      {
        kind: "tool-denied",
        actor: "opscrew",
        action: "Bash",
        phase: "adapt",
        target: "ls",
        decision: "deny",
        detail: reason,
      },
    ]);
  });

  it("denies bad JSON arguments and arguments that are not an object", async () => {
    const root = await makeTempProject();
    const h = harness(root, { decision: "allow" });

    const bad = await gateAndRunBuiltinTool("Read", "{not json", h.gate);
    const notObject = await gateAndRunBuiltinTool("Read", "[1, 2]", h.gate);

    expect(bad).toEqual({
      ok: false,
      output: "Tool call denied: Invalid JSON arguments for tool `Read`.",
    });
    expect(notObject).toEqual({
      ok: false,
      output: "Tool call denied: Tool `Read` requires a JSON object of arguments.",
    });
    expect(h.policyCalls).toHaveLength(0);
    expect(h.audit.map((entry) => [entry.kind, entry.decision, entry.target])).toEqual([
      ["tool-denied", "deny", undefined],
      ["tool-denied", "deny", undefined],
    ]);
  });

  it("keeps going when the audit log fails to write", async () => {
    const root = await makeTempProject();
    const failing = {
      append: async () => {
        throw new Error("disk full");
      },
    };
    const allowed = harness(root, { decision: "allow" }, { audit: failing });
    const denied = harness(root, { decision: "deny", reason: "No." }, { audit: failing });

    const ran = await gateAndRunBuiltinTool("Bash", { command: "ls" }, allowed.gate);
    const refused = await gateAndRunBuiltinTool("Bash", { command: "ls" }, denied.gate);

    expect(ran.ok).toBe(true);
    expect(refused).toEqual({ ok: false, output: "Tool call denied: No." });
    expect(denied.runner.calls).toHaveLength(0);
  });

  describe("a key in a part of a file or of a command's output", () => {
    const key = fakeSecret("private-key-pem", "window").split("\n");
    const body = key.slice(1, -1);
    const enabledTools = new Set(["Read", "Grep", "Bash"]);
    const real = () => {
      const redactor = new Redactor();
      return { redact: redactor.redact, redactLines: lineRedactor(redactor), enabledTools };
    };
    const leaked = (output: string) => body.filter((line) => output.includes(line));

    it("reads a window inside the key with every line masked and numbered right", async () => {
      const root = await makeTempProject();
      await writeFile(path.join(root, "app.txt"), ["one", ...key, "after", "last"].join("\n"));
      const h = harness(root, { decision: "allow" }, real());
      const read = async (offset: number, limit: number) =>
        (
          await gateAndRunBuiltinTool("Read", { file_path: "app.txt", offset, limit }, h.gate)
        ).output.split("\n");
      const mark = "[REDACTED:pem-private-key]";
      expect((await read(5, 2)).slice(0, 2)).toEqual([`5\t${mark}`, `6\t${mark}`]);
      const tail = key.length + 1;
      expect(await read(tail, 10)).toEqual([
        `${tail}\t${mark}`,
        `${tail + 1}\tafter`,
        `${tail + 2}\tlast`,
      ]);
      const all = await read(1, 100);
      expect(all).toHaveLength(key.length + 3);
      expect(leaked(all.join("\n"))).toEqual([]);
    });

    it("reads a window inside a registered value with several lines", async () => {
      const root = await makeTempProject();
      await writeFile(path.join(root, "a.txt"), "top\nfirst part\nsecond part\nend");
      const redactor = new Redactor();
      redactor.addLiteral("first part\nsecond part", "MY_VALUE");
      const h = harness(
        root,
        { decision: "allow" },
        { redact: redactor.redact, redactLines: lineRedactor(redactor) },
      );
      const result = await gateAndRunBuiltinTool("Read", { file_path: "a.txt", offset: 3 }, h.gate);
      expect(result.output).toBe("3\t[REDACTED:MY_VALUE]\n4\tend");
    });

    it("finds a line of the key and shows it masked, at its own number", async () => {
      const root = await makeTempProject();
      await writeFile(path.join(root, "app.txt"), ["one", ...key, "after"].join("\n"));
      const h = harness(root, { decision: "allow" }, real());
      const pattern = `^${(body[3] as string).slice(0, 8).replace(/[+/]/g, "\\$&")}|after`;
      const result = await gateAndRunBuiltinTool("Grep", { pattern }, h.gate);
      expect(result.output).toBe(
        `app.txt:6:[REDACTED:pem-private-key]\napp.txt:${key.length + 2}:after`,
      );
    });

    it("masks a diff's hunk and a tail that start inside the key, also when the command fails", async () => {
      const root = await makeTempProject();
      const h = harness(root, { decision: "allow" }, real());
      const hunk = ["@@ -4,3 +4,3 @@", ` ${body[4]}`, `-${body[5]}`, `+${body[6]}`].join("\n");
      const tail = [...key.slice(-3), "after"].join("\n");
      for (const exitCode of [0, 1]) {
        h.runner.next = {
          exitCode,
          stdout: `${hunk}\n${tail}`,
          stderr: body[8] as string,
          timedOut: false,
        };
        const result = await gateAndRunBuiltinTool("Bash", { command: "git diff" }, h.gate);
        expect(leaked(result.output)).toEqual([]);
        expect(result.output).toContain("@@ -4,3 +4,3 @@");
        expect(result.output).toContain("\nafter");
      }
      expect(leaked(JSON.stringify(h.audit))).toEqual([]);
    });
  });

  it("writes no placeholder the file does not hold already", async () => {
    const root = await makeTempProject();
    const file = path.join(root, "app.txt");
    const mark = "[REDACTED:github-token]";
    const before = `one\ntoken here\nexample ${mark}\n`;
    await writeFile(file, before);
    const run = (tool: "Edit" | "Write", input: Record<string, unknown>) =>
      executeBuiltinTool(
        tool,
        { file_path: "app.txt", ...input },
        ctxFor(root, new RecordingRunner()),
      );
    const refused = [
      await run("Write", { content: `two\ntoken ${mark}\nexample ${mark}\n` }),
      await run("Edit", { old_string: "token here", new_string: `token ${mark}` }),
      await executeBuiltinTool(
        "Write",
        { file_path: "new.txt", content: mark },
        ctxFor(root, new RecordingRunner()),
      ),
    ];
    for (const result of refused) {
      expect(result.ok).toBe(false);
      expect(result.output).toContain(mark);
      expect(result.output).toContain("Edit");
    }
    expect(await readFile(file, "utf8")).toBe(before);
    expect((await run("Write", { content: `two\nexample ${mark}\n` })).ok).toBe(true);
    expect(
      (await run("Edit", { old_string: `example ${mark}`, new_string: `an ${mark}` })).ok,
    ).toBe(true);
  });
});
