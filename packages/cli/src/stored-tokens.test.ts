import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { PassThrough } from "node:stream";
import { testPlan } from "@opscrew/agents/testing";
import { credentialsFile, OpsCrewError, removeStoredToken, writeStoredToken } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { writeArtifact } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { tokenEnvOf } from "./context";
import { CREDENTIAL_TOKEN_NAMES } from "./credentials-names";
import { createPhaseDeps, withServices } from "./deps";
import { createProgram, runProgram } from "./program";
import { projectContext, run, type TempProject, tempProject } from "./ui/__fixtures__/harness";

let project: TempProject | undefined;
afterEach(async () => {
  await project?.cleanup();
  project = undefined;
});

/** A project whose context reads the credentials file in its OpsCrew home, as the real CLI's does. */
async function setup() {
  project = await tempProject();
  const ctx = projectContext(project);
  const file = credentialsFile({ homeDir: project.env.OPSCREW_HOME as string });
  ctx.credentialsFile = file;
  return { ctx, io: { file, allowed: CREDENTIAL_TOKEN_NAMES }, root: project.root };
}

/**
 * Runs `opscrew probe` through the real program (its preAction included): the probe builds the
 * command's `PhaseDeps` and returns their environment, or throws `error`.
 */
async function probe(ctx: Awaited<ReturnType<typeof setup>>["ctx"], error?: Error) {
  let env: Record<string, string | undefined> = {};
  const program = createProgram(ctx);
  program.command("probe").action(() => {
    if (error !== undefined) throw error;
    env = createPhaseDeps(ctx, { ai: false }).env;
  });
  const code = await runProgram(program, ["node", "opscrew", "probe"], ctx);
  return { code, env };
}

describe("the CLI's tokens and the credentials file", () => {
  it("uses a stored token in a command, the environment winning over the file", async () => {
    const { ctx, io } = await setup();
    const stored = fakeSecret("hcloud-token", "file");
    const fromEnv = fakeSecret("cloudflare-token", "env");
    await writeStoredToken(io, "HCLOUD_TOKEN", stored);
    await writeStoredToken(io, "CLOUDFLARE_API_TOKEN", fakeSecret("cloudflare-token", "file"));
    ctx.env.CLOUDFLARE_API_TOKEN = fromEnv;

    const { code, env } = await probe(ctx);

    expect(code).toBe(0);
    expect(env.HCLOUD_TOKEN).toBe(stored);
    expect(env.CLOUDFLARE_API_TOKEN).toBe(fromEnv);
    // `ctx.env` stays the environment alone: `credentials list` tells the two apart.
    expect(ctx.env.HCLOUD_TOKEN).toBeUndefined();
    expect(tokenEnvOf(ctx).HCLOUD_TOKEN).toBe(stored);
    // The value is masked in anything the CLI prints.
    ctx.stdout(`token ${stored}`);
    expect(ctx.output).not.toContain(stored);
  });

  it("misses a removed token at the next command", async () => {
    const { ctx, io } = await setup();
    const token = fakeSecret("hcloud-token");
    await writeStoredToken(io, "HCLOUD_TOKEN", token);
    expect((await probe(ctx)).env.HCLOUD_TOKEN).toBe(token);

    await removeStoredToken(io, "HCLOUD_TOKEN");

    expect((await probe(ctx)).env.HCLOUD_TOKEN).toBeUndefined();
  });

  it("goes on with the environment alone when it can't read the file, saying what to do", async () => {
    const { ctx, io } = await setup();
    await mkdir(io.file, { recursive: true });
    ctx.env.CLOUDFLARE_API_TOKEN = fakeSecret("cloudflare-token");

    const { code, env } = await probe(ctx);

    expect(code).toBe(0);
    expect(env.CLOUDFLARE_API_TOKEN).toBe(ctx.env.CLOUDFLARE_API_TOKEN);
    expect(env.HCLOUD_TOKEN).toBeUndefined();
    expect(ctx.errors).toContain(`OpsCrew can't read ${io.file}.`);
    expect(ctx.errors).toContain("or remove it, then try again");
  });

  it("never reads a token from the repository's .env or OPSCREW_APP_ENV_FILE", async () => {
    const { ctx, root } = await setup();
    const token = fakeSecret("hcloud-token");
    await writeFile(path.join(root, ".env"), `HCLOUD_TOKEN=${token}\n`);
    const appEnv = path.join(root, "..", "app.env");
    await writeFile(appEnv, `HCLOUD_TOKEN=${token}\n`);
    ctx.env.OPSCREW_APP_ENV_FILE = appEnv;

    const { env } = await probe(ctx);

    expect(env.HCLOUD_TOKEN).toBeUndefined();
    expect(`${ctx.output}${ctx.errors}`).not.toContain(token);
  });

  it("reads no file in a context without one, as in tests", async () => {
    const { ctx, io } = await setup();
    await writeStoredToken(io, "HCLOUD_TOKEN", fakeSecret("hcloud-token"));
    delete ctx.credentialsFile;

    expect((await probe(ctx)).env.HCLOUD_TOKEN).toBeUndefined();
  });

  it("warns about an ignored line by its number only", async () => {
    const { ctx, io } = await setup();
    const token = fakeSecret("hcloud-token");
    await writeStoredToken(io, "HCLOUD_TOKEN", token);
    const stray = fakeSecret("github-token");
    await writeFile(io.file, `${await readFile(io.file, "utf8")}NOT_A_TOKEN_NAME=${stray}\n`);

    const { env } = await probe(ctx);

    expect(env.HCLOUD_TOKEN).toBe(token);
    expect(ctx.errors).toContain("Line 2 of credentials.env");
    expect(`${ctx.output}${ctx.errors}`).not.toContain(stray);
    expect(`${ctx.output}${ctx.errors}`).not.toContain(token);
  });

  it.runIf(process.platform !== "win32")(
    "doesn't read a file others can open, and says how to fix it",
    async () => {
      const { ctx, io } = await setup();
      const token = fakeSecret("hcloud-token");
      await writeStoredToken(io, "HCLOUD_TOKEN", token);
      await chmod(io.file, 0o644);

      const { code, env } = await probe(ctx);

      expect(code).toBe(0);
      expect(env.HCLOUD_TOKEN).toBeUndefined();
      expect(ctx.errors).toContain("chmod 600");
      expect(`${ctx.output}${ctx.errors}`).not.toContain(token);
    },
  );

  it("names the missing variable's `credentials set` command when a token is missing", async () => {
    const { ctx } = await setup();
    const missing = new OpsCrewError("CREDENTIALS_MISSING", "HCLOUD_TOKEN is not set.", {
      hint: "Create a token in the Hetzner Console.",
    });

    expect((await probe(ctx, missing)).code).toBe(2);
    expect(ctx.errors).toContain("HCLOUD_TOKEN is not set.");
    expect(ctx.errors).toContain("Create a token in the Hetzner Console.");
    expect(ctx.errors).toContain("`npx opscrew credentials set HCLOUD_TOKEN`");
    expect(ctx.errors).toContain("run the command again");
  });

  it("gives the MCP server the file, read at each tool call, not when it started", async () => {
    const { ctx, io, root } = await setup();
    await writeArtifact(
      "plan",
      path.join(root, "opscrew", "plan.yaml"),
      testPlan({ provider: "digitalocean" }),
    );
    const token = fakeSecret("digitalocean-token");
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const replies = responses(stdout);
    withServices(ctx, { mcp: { stdin, stdout } });
    const exit = run(ctx, "mcp");
    const send = (message: unknown) => stdin.write(`${JSON.stringify(message)}\n`);
    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "test", version: "0.0.0" },
      },
    });
    await replies.waitFor(1);
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    const providerStatus = async (id: number) => {
      send({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name: "opscrew_init_check", arguments: { offline: true } },
      });
      const reply = (await replies.waitFor(id)) as {
        result: { structuredContent: { checks: { id: string; status: string }[] } };
      };
      expect(JSON.stringify(reply)).not.toContain(token);
      return reply.result.structuredContent.checks.find((check) => check.id === "provider")?.status;
    };

    expect(await providerStatus(2)).toBe("fail");
    await writeStoredToken(io, "DIGITALOCEAN_TOKEN", token);
    expect(await providerStatus(3)).toBe("pass");
    // The `mcp` command itself read nothing: the server reads the file at each call.
    expect(ctx.storedTokens).toBeUndefined();

    stdin.end();
    expect(await exit).toBe(0);
    expect(`${ctx.output}${ctx.errors}`).not.toContain(token);
  });
});

/** Collects the newline-delimited JSON-RPC responses written to `stream`. */
function responses(stream: PassThrough) {
  const received: Array<Record<string, unknown>> = [];
  let buffer = "";
  stream.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let index = buffer.indexOf("\n");
    while (index >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line) received.push(JSON.parse(line));
      index = buffer.indexOf("\n");
    }
  });
  return {
    async waitFor(id: number) {
      for (let i = 0; i < 1000; i++) {
        const found = received.find((message) => message.id === id);
        if (found) return found;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error(`No response with id ${id}`);
    },
  };
}
