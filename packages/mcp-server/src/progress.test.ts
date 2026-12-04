import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { createTestPhaseDeps, forbiddenFetch, ScriptedRunner } from "@opscrew/agents/testing";
import { fakeSecret } from "@opscrew/core/testing";
import { afterEach, describe, expect, it } from "vitest";
import { createOpscrewMcpServer } from "./server";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

const TOKEN = fakeSecret("hcloud-token", "progress");
const STEPS = ["Reading the project", `Calling the API with ${TOKEN}`, "Waiting for the server"];

/**
 * A connected client whose server reports {@link STEPS} while it builds a call's phase deps, as a
 * long phase reports its steps, with `HCLOUD_TOKEN` set to {@link TOKEN}.
 */
async function connect() {
  const dir = await mkdtemp(path.join(tmpdir(), "opscrew-mcp-progress-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, "package.json"), JSON.stringify({ name: "shop" }));
  const server = createOpscrewMcpServer({
    version: "0.0.0-test",
    env: { OPSCREW_HOME: path.join(dir, "home"), HCLOUD_TOKEN: TOKEN },
    fetch: forbiddenFetch,
    runner: new ScriptedRunner(),
    cwd: dir,
    createPhaseDeps: (projectDir, extras) => {
      for (const step of STEPS) extras.reporter.step(step);
      extras.reporter.info("Not a step");
      return createTestPhaseDeps({
        root: projectDir,
        reporter: extras.reporter,
        redactor: extras.redactor,
      });
    },
  });
  const client = new Client({ name: "opscrew-test", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  cleanups.push(async () => {
    await client.close();
    await server.close();
  });
  const errors: Error[] = [];
  client.onerror = (error) => errors.push(error);
  return { client, errors };
}

describe("progress notifications (issue #145)", () => {
  it("sends each step as progress with a rising counter when the request has a token", async () => {
    const { client, errors } = await connect();
    const seen: { progress: number; message?: string }[] = [];
    const result = await client.callTool(
      { name: "opscrew_app_list", arguments: {} },
      { onprogress: (progress) => seen.push(progress) },
    );
    expect(result.isError).toBeFalsy();
    expect(seen.map((p) => p.message)).toEqual([
      STEPS[0],
      expect.stringContaining("Calling the API with"),
      STEPS[2],
    ]);
    const counts = seen.map((p) => p.progress);
    expect(counts).toEqual([...counts].sort((a, b) => a - b));
    expect(new Set(counts).size).toBe(counts.length);
    expect(JSON.stringify(seen)).not.toContain(TOKEN);
    expect(errors).toEqual([]);
  });

  it("sends nothing when the request has no token", async () => {
    const { client, errors } = await connect();
    const notifications: unknown[] = [];
    client.setNotificationHandler("notifications/progress", (notification) => {
      notifications.push(notification);
    });
    const result = await client.callTool({ name: "opscrew_app_list", arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(notifications).toEqual([]);
    expect(errors).toEqual([]);
  });
});
