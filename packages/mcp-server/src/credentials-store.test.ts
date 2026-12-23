import { chmod, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { forbiddenFetch, ScriptedRunner, testPlan } from "@opscrew/agents/testing";
import {
  credentialsFile,
  OpsCrewError,
  Redactor,
  removeStoredToken,
  writeStoredToken,
} from "@opscrew/core";
import { fakeSecret, tempDir } from "@opscrew/core/testing";
import { writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { CollectingReporter, type OpscrewMcpDeps, resolveMcpDeps } from "./deps";
import { createOpscrewMcpServer } from "./server";

/** The names the CLI would pass (its `CREDENTIAL_VARIABLES` minus settings), cut to this test's. */
const ALLOWED = ["DIGITALOCEAN_TOKEN", "HCLOUD_TOKEN"];

/** A project with a DigitalOcean plan, OpsCrew's home beside it, and the credentials file there. */
async function setup() {
  const root = await tempDir("opscrew-mcp-credentials-");
  const project = path.join(root, "repo");
  const home = path.join(root, "home");
  await writeArtifact(
    "plan",
    path.join(project, "opscrew", "plan.yaml"),
    testPlan({ provider: "digitalocean" }),
  );
  const io = { file: credentialsFile({ homeDir: home }), allowed: ALLOWED };
  return { root, project, home, io };
}

/** The deps of a server started with `env` (no token in it unless given). */
function serverDeps(
  where: Awaited<ReturnType<typeof setup>>,
  env: Record<string, string> = {},
  extra: Partial<OpscrewMcpDeps> = {},
): OpscrewMcpDeps {
  return {
    version: "0.0.0-test",
    env: { OPSCREW_HOME: where.home, ...env },
    fetch: forbiddenFetch,
    runner: new ScriptedRunner(() => ({ exitCode: 127, stdout: "", stderr: "not found" })),
    cwd: where.project,
    credentials: where.io,
    ...extra,
  };
}

/** An in-process server and a connected client. */
async function connect(deps: OpscrewMcpDeps) {
  const server = createOpscrewMcpServer(deps);
  const client = new Client({ name: "opscrew-test", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  return client;
}

/** `opscrew_init_check` offline: the provider check's status, and the whole result as text. */
async function providerCheck(client: Client) {
  const result = (await client.callTool({
    name: "opscrew_init_check",
    arguments: { offline: true },
  })) as CallToolResult;
  const data = result.structuredContent as { checks: { id: string; status: string }[] };
  return {
    status: data.checks.find((check) => check.id === "provider")?.status,
    text: JSON.stringify(result),
  };
}

/** Every file under `dir` but the credentials file, as text. */
async function filesBut(dir: string, skip: string): Promise<string> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  const texts = await Promise.all(
    entries
      .filter((entry) => entry.isFile())
      .map((entry) => path.join(entry.parentPath, entry.name))
      .filter((file) => file !== skip)
      .map((file) => readFile(file, "utf8")),
  );
  return texts.join("\n");
}

describe("a running MCP server and the credentials file", () => {
  it("uses a token stored after it started at the next call, and loses a removed one (SC-9701)", async () => {
    const where = await setup();
    const token = fakeSecret("digitalocean-token");
    const client = await connect(serverDeps(where));

    expect((await providerCheck(client)).status).toBe("fail");
    await writeStoredToken(where.io, "DIGITALOCEAN_TOKEN", token);
    const stored = await providerCheck(client);
    expect(stored.status).toBe("pass");
    expect(stored.text).toContain("DIGITALOCEAN_TOKEN");
    expect(stored.text).not.toContain(token);
    expect(await removeStoredToken(where.io, "DIGITALOCEAN_TOKEN")).toBe(true);
    expect((await providerCheck(client)).status).toBe("fail");

    // Nothing OpsCrew wrote (audit log, state, the repository) holds the value.
    expect(await filesBut(where.root, where.io.file)).not.toContain(token);
    await client.close();
  });

  it("lets the environment win over the file, and fills in only what it lacks", async () => {
    const where = await setup();
    const fromEnv = fakeSecret("digitalocean-token", "env");
    await writeStoredToken(
      where.io,
      "DIGITALOCEAN_TOKEN",
      fakeSecret("digitalocean-token", "file"),
    );
    // No built-in redaction rule matches a Hetzner token: only its registration masks it.
    const hcloud = fakeSecret("hcloud-token");
    await writeStoredToken(where.io, "HCLOUD_TOKEN", hcloud);
    const deps = resolveMcpDeps(serverDeps(where, { DIGITALOCEAN_TOKEN: fromEnv }));
    const reporter = new CollectingReporter(deps.redactor.redact);
    expect(deps.redactor.redact(`token ${hcloud}`)).toBe(`token ${hcloud}`);

    const phase = await deps.createPhaseDeps(where.project, { reporter, redactor: deps.redactor });

    expect(phase.env.DIGITALOCEAN_TOKEN).toBe(fromEnv);
    expect(phase.env.HCLOUD_TOKEN).toBe(hcloud);
    // A value read from the file is masked in everything the server returns.
    expect(deps.redactor.redact(`token ${hcloud}`)).toBe("token [REDACTED:HCLOUD_TOKEN]");
    expect(reporter.messages).toEqual([]);
  });

  it("never reads a token from the repository's .env or OPSCREW_APP_ENV_FILE", async () => {
    const where = await setup();
    const token = fakeSecret("digitalocean-token");
    await writeFile(path.join(where.project, ".env"), `DIGITALOCEAN_TOKEN=${token}\n`);
    const appEnv = path.join(where.root, "app.env");
    await writeFile(appEnv, `DIGITALOCEAN_TOKEN=${token}\n`);
    const client = await connect(serverDeps(where, { OPSCREW_APP_ENV_FILE: appEnv }));

    const check = await providerCheck(client);

    expect(check.status).toBe("fail");
    expect(check.text).not.toContain(token);
    await client.close();
  });

  it("reads no file when the server is given none", async () => {
    const where = await setup();
    await writeStoredToken(where.io, "DIGITALOCEAN_TOKEN", fakeSecret("digitalocean-token"));
    const { credentials: _none, ...withoutFile } = serverDeps(where);
    const client = await connect(withoutFile);

    expect((await providerCheck(client)).status).toBe("fail");
    await client.close();
  });

  it("warns about an ignored line by its number only, and still uses the rest", async () => {
    const where = await setup();
    const token = fakeSecret("digitalocean-token");
    await writeStoredToken(where.io, "DIGITALOCEAN_TOKEN", token);
    const stray = fakeSecret("hcloud-token", "stray");
    await writeFile(
      where.io.file,
      `${await readFile(where.io.file, "utf8")}NOT_A_TOKEN_NAME=${stray}\n`,
    );
    const client = await connect(serverDeps(where));

    const check = await providerCheck(client);

    expect(check.status).toBe("pass");
    expect(check.text).toContain("Line 2 of credentials.env");
    expect(check.text).not.toContain(stray);
    expect(check.text).not.toContain(token);
    await client.close();
  });

  it.runIf(process.platform !== "win32")(
    "doesn't read a file others can open, and says how to fix it",
    async () => {
      const where = await setup();
      const token = fakeSecret("digitalocean-token");
      await writeStoredToken(where.io, "DIGITALOCEAN_TOKEN", token);
      await chmod(where.io.file, 0o644);
      const client = await connect(serverDeps(where));

      const check = await providerCheck(client);

      expect(check.status).toBe("fail");
      expect(check.text).toContain("chmod 600");
      expect(check.text).not.toContain(token);
      await client.close();
    },
  );

  it("goes on with the environment alone when it can't read the file, saying what to do", async () => {
    const where = await setup();
    await mkdir(where.io.file, { recursive: true });
    const client = await connect(
      serverDeps(where, { DIGITALOCEAN_TOKEN: fakeSecret("digitalocean-token") }),
    );

    const check = await providerCheck(client);

    expect(check.status).toBe("pass");
    // The result is JSON, where a Windows path's backslashes are escaped: match the words only.
    expect(check.text).toContain("OpsCrew can't read ");
    expect(check.text).toContain("or remove it, then try again");
    await client.close();
  });

  it("names the missing variable and its `credentials set` command, and says to call again", async () => {
    const where = await setup();
    const client = await connect(
      serverDeps(
        where,
        {},
        {
          createPhaseDeps: () => {
            throw new OpsCrewError("CREDENTIALS_MISSING", "DIGITALOCEAN_TOKEN is not set.", {
              hint: "Create a token in DigitalOcean's control panel.",
            });
          },
        },
      ),
    );

    const result = (await client.callTool({
      name: "opscrew_init_check",
      arguments: { offline: true },
    })) as CallToolResult;

    expect(result.isError).toBe(true);
    const text = JSON.stringify(result.content);
    expect(text).toContain("DIGITALOCEAN_TOKEN is not set.");
    expect(text).toContain("Create a token in DigitalOcean's control panel.");
    expect(text).toContain("`npx opscrew credentials set DIGITALOCEAN_TOKEN`");
    expect(text).toContain("call the tool again");
    await client.close();
  });

  it("takes no token and no credentials file path in any tool's input", async () => {
    const where = await setup();
    const client = await connect(serverDeps(where));
    const { tools } = await client.listTools();

    /** A string the caller chooses freely: not an enum, nor a list of enum values. */
    const freeText = (schema: Record<string, unknown>): boolean => {
      if (schema.type === "array") return freeText((schema.items ?? {}) as Record<string, unknown>);
      return schema.type === "string" && schema.enum === undefined;
    };
    for (const tool of tools) {
      const properties = (tool.inputSchema.properties ?? {}) as Record<
        string,
        Record<string, unknown>
      >;
      for (const [name, schema] of Object.entries(properties)) {
        const label = `${tool.name}.${name}`;
        expect(ALLOWED, label).not.toContain(name);
        // allowOldSecrets takes the names of Worker secrets the user confirmed, never their values.
        const names = [
          "opscrew_promote.allowOldSecrets",
          "opscrew_rollback.allowOldSecrets",
        ].includes(label);
        if (/token|credential|api_?key|password|secret/i.test(name) && !names) {
          expect(freeText(schema), label).toBe(false);
        }
        expect(JSON.stringify(schema), label).not.toContain("credentials.env");
      }
    }
    expect(tools.map((tool) => tool.name).filter((name) => /credentials_set/.test(name))).toEqual(
      [],
    );
    await client.close();
  });

  it("tells the model where tokens come from: the environment or `credentials set`", async () => {
    const where = await setup();
    const client = await connect(serverDeps(where));
    const instructions = client.getInstructions() ?? "";

    expect(instructions).toContain("`npx opscrew credentials set <NAME>`");
    expect(instructions).toContain("never pass a token as a tool input");
    await client.close();
  });
});

describe("resolveMcpDeps", () => {
  it("returns the environment as it is when no credentials file is given", async () => {
    const env = { OPSCREW_HOME: "/nowhere" };
    const deps = resolveMcpDeps({
      version: "0.0.0-test",
      env,
      fetch: forbiddenFetch,
      runner: new ScriptedRunner(() => ({ exitCode: 0, stdout: "", stderr: "" })),
      cwd: "/nowhere",
      redactor: new Redactor(),
    });

    expect(await deps.callEnv(new CollectingReporter((text) => text))).toBe(env);
    expect(deps.tokenNames).toEqual([]);
  });
});
