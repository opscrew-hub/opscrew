import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { type Architecture, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { generatedValuesFile } from "../shared/app-secrets";
import {
  createTestPhaseDeps,
  euCatalog,
  makeRequirements,
  nextPostgresFacts,
  type TestPhaseDeps,
  testKeyMaker,
} from "../testing";
import { runDesign } from "./run";

/** A Next.js app with PostgreSQL `db`, declared as a native LinuxGSM game on Hetzner. */
async function nativeGame(): Promise<TestPhaseDeps> {
  const deps = await createTestPhaseDeps();
  const architecture: Architecture = {
    schemaVersion: 1,
    generatedAt: "2026-10-11T10:00:00.000Z",
    generator: { tool: "opscrew", version: "0.0.0-test" },
    facts: nextPostgresFacts(),
    summary: "A test game.",
    risks: [],
    aiEnriched: false,
  };
  await writeArtifact("architecture", deps.paths.files.architecture, architecture);
  await writeArtifact(
    "requirements",
    deps.paths.files.requirements,
    makeRequirements({ provider: "hetzner" }),
  );
  await mkdir(dirname(deps.paths.files.declared), { recursive: true });
  await writeFile(
    deps.paths.files.declared,
    [
      "schemaVersion: 1",
      "game:",
      "  runtime: linuxgsm",
      "  linuxgsm: { serverScript: armarserver }",
      "",
    ].join("\n"),
    "utf8",
  );
  return deps;
}

/** Edits plan.yaml as a user does: `db` on the extra server `data`, with `options` when given. */
async function placeDb(deps: TestPhaseDeps, options?: Record<string, unknown>): Promise<void> {
  const file = deps.paths.files.plan;
  const raw = parse(await readFile(file, "utf8"));
  raw.servers = [{ name: "data" }];
  const db = raw.services.find((s: { name: string }) => s.name === "db");
  db.server = "data";
  if (options !== undefined) db.options = options;
  await writeFile(file, stringify(raw));
}

const LINUXGSM = "Bare-metal LinuxGSM runtime: armarserver";

describe("the design summary of a native game with a service on another server (093, FR-9340)", () => {
  it("adds one line per such service with its server, address, port and the login in app.env", async () => {
    const deps = await nativeGame();
    const first = await runDesign(deps, { catalog: euCatalog() });
    await placeDb(deps);
    const result = await runDesign(deps, { catalog: euCatalog(), keys: testKeyMaker() });
    const name = result.plan.app.name;
    const data = result.plan.network?.members.find((m) => m.name === "data");
    expect(data).toBeDefined();
    const line = `Service db runs on server data: the game reaches it at ${data?.address}:5432 over the private network. The game and any mod or plugin it loads connect there with the login in /srv/apps/${name}/app.env on the game server.`;
    expect(result.lines).toContain(line);
    expect(result.lines.filter((l) => l.startsWith("Service "))).toEqual([line]);
    // It follows the runtime line, and the per-server price and delay lines stay.
    const at = result.lines.findIndex((l) => l.startsWith(LINUXGSM));
    expect(result.lines[at + 1]).toBe(line);
    expect(result.lines.some((l) => l.startsWith("Server data: "))).toBe(true);
    expect(result.lines.some((l) => l.startsWith("Monthly total for the app's 2 servers"))).toBe(
      true,
    );
    expect(result.lines.some((l) => l.startsWith("Each query from the app to db"))).toBe(true);
    expect(deps.reporter.text()).toContain(line);
    // Without a service on another server, only the game host's loopback line appears.
    expect(first.lines.some((l) => l.startsWith(LINUXGSM))).toBe(true);
    expect(first.lines.filter((l) => l.includes("over the private network"))).toEqual([]);
    const localLine = `Service db runs on the game server: the game reaches it at 127.0.0.1:5432 (loopback only). The game and any mod or plugin it loads connect there with the login in /srv/apps/${first.plan.app.name}/app.env on the game server.`;
    expect(first.lines.filter((l) => l.startsWith("Service "))).toEqual([localLine]);
  });

  it("names the pooler's port when PostgreSQL has one", async () => {
    const deps = await nativeGame();
    await runDesign(deps, { catalog: euCatalog() });
    await placeDb(deps, { logins: "separate", pooler: "pgbouncer" });
    const result = await runDesign(deps, { catalog: euCatalog(), keys: testKeyMaker() });
    const line = result.lines.find((l) => l.startsWith("Service db runs on server data"));
    expect(line).toMatch(/at \S+:6432 over the private network/);
  });

  it("prints none of the generated passwords or keys", async () => {
    const deps = await nativeGame();
    await runDesign(deps, { catalog: euCatalog() });
    await placeDb(deps);
    const result = await runDesign(deps, { catalog: euCatalog(), keys: testKeyMaker() });
    const leaves = (value: unknown): string[] =>
      typeof value === "string"
        ? [value]
        : value !== null && typeof value === "object"
          ? Object.values(value).flatMap(leaves)
          : [];
    const generated = leaves(JSON.parse(await readFile(generatedValuesFile(deps), "utf8")));
    expect(generated.length).toBeGreaterThan(0);
    const text = [...result.lines, deps.reporter.text()].join("\n");
    for (const value of generated) expect(text).not.toContain(value);
  });
});

describe("the design summary of a native game with supporting services on its own host (#423)", () => {
  it("names 127.0.0.1:<port> for a service on the game host and prints no secrets", async () => {
    const deps = await nativeGame();
    const result = await runDesign(deps, { catalog: euCatalog() });
    const name = result.plan.app.name;
    const line = `Service db runs on the game server: the game reaches it at 127.0.0.1:5432 (loopback only). The game and any mod or plugin it loads connect there with the login in /srv/apps/${name}/app.env on the game server.`;
    expect(result.lines).toContain(line);
    const at = result.lines.findIndex((l) => l.startsWith(LINUXGSM));
    expect(result.lines[at + 1]).toBe(line);
    expect(deps.reporter.text()).toContain(line);
    const text = [...result.lines, deps.reporter.text()].join("\n");
    expect(text).not.toMatch(/POSTGRES_PASSWORD|DATABASE_URL=|postgresql:\/\//);
  });

  it("names 127.0.0.1:6432 when PostgreSQL on the game host has a PgBouncer pooler", async () => {
    const deps = await nativeGame();
    await runDesign(deps, { catalog: euCatalog() });
    const file = deps.paths.files.plan;
    const raw = parse(await readFile(file, "utf8"));
    const db = raw.services.find((s: { name: string }) => s.name === "db");
    db.options = { logins: "separate", pooler: "pgbouncer" };
    await writeFile(file, stringify(raw));
    const result = await runDesign(deps, { catalog: euCatalog() });
    const line = result.lines.find((l) => l.startsWith("Service db runs on the game server"));
    expect(line).toContain("127.0.0.1:6432 (loopback only)");
    const text = [...result.lines, deps.reporter.text()].join("\n");
    expect(text).not.toMatch(/POSTGRES_PASSWORD|DATABASE_URL=|postgresql:\/\//);
  });

  it("emits no loopback line for a native game without supporting services or for a Docker app", async () => {
    const nativeNoServices = await nativeGame();
    const archPath = nativeNoServices.paths.files.architecture;
    const arch = JSON.parse(await readFile(archPath, "utf8")) as Architecture;
    await writeArtifact("architecture", archPath, {
      ...arch,
      facts: { ...arch.facts, services: [] },
    });
    const nativeResult = await runDesign(nativeNoServices, { catalog: euCatalog() });
    expect(nativeResult.lines.filter((l) => l.startsWith("Service "))).toEqual([]);

    const dockerDeps = await createTestPhaseDeps();
    await writeArtifact("architecture", dockerDeps.paths.files.architecture, {
      schemaVersion: 1,
      generatedAt: "2026-10-11T10:00:00.000Z",
      generator: { tool: "opscrew", version: "0.0.0-test" },
      facts: nextPostgresFacts(),
      summary: "A Docker app.",
      risks: [],
      aiEnriched: false,
    });
    await writeArtifact(
      "requirements",
      dockerDeps.paths.files.requirements,
      makeRequirements({ provider: "hetzner" }),
    );
    const dockerResult = await runDesign(dockerDeps, { catalog: euCatalog() });
    const dockerText = dockerResult.lines.join("\n");
    expect(dockerText).not.toContain("127.0.0.1:5432");
    expect(dockerText).not.toContain("runs on the game server");
  });
});
