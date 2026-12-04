import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { exists } from "@opscrew/core";
import { ArtifactError, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { createTestPhaseDeps, makeFacts } from "../testing";
import type { ComponentQuestion } from "./components";
import { runInterview } from "./run";

async function projectWithFacts(facts = makeFacts()) {
  const root = await mkdtemp(join(tmpdir(), "opscrew-interview-declared-"));
  const deps = await createTestPhaseDeps({ root });
  await writeArtifact("architecture", deps.paths.files.architecture, {
    schemaVersion: 1,
    generatedAt: "2026-10-11T12:00:00.000Z",
    generator: { tool: "opscrew", version: "0.2.13" },
    facts,
    summary: "Test app",
    risks: [],
    aiEnriched: false,
  });
  return { root, deps };
}

describe("runInterview with opscrew/declared.yaml (066 T6603)", () => {
  it("refuses an invalid opscrew/declared.yaml before asking questions or writing requirements", async () => {
    const { deps } = await projectWithFacts();
    await mkdir(dirname(deps.paths.files.declared), { recursive: true });
    await writeFile(
      deps.paths.files.declared,
      "schemaVersion: 1\napp:\n  port: not-a-number\n",
      "utf8",
    );

    let asked = false;
    const error = await runInterview(deps, {
      ask: async () => {
        asked = true;
        return {};
      },
    }).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(ArtifactError);
    expect((error as ArtifactError).message).toContain("declared.yaml");
    expect(asked).toBe(false);
    expect(await exists(deps.paths.files.requirements)).toBe(false);
  });

  it("skips worker command and keepExternalServices questions answered by declared.yaml (US1 S2, FR-6606)", async () => {
    const facts = makeFacts({
      services: [{ kind: "postgres", evidence: ["dependency:pg"] }],
      hostedServices: [{ kind: "postgres", variable: "DATABASE_URL", provider: "Neon" }],
      workers: [
        { name: "bullmq", source: "library", single: false, evidence: ["dependency:bullmq"] },
      ],
    });
    const { deps } = await projectWithFacts(facts);
    await mkdir(dirname(deps.paths.files.declared), { recursive: true });
    await writeFile(
      deps.paths.files.declared,
      [
        "schemaVersion: 1",
        "services:",
        "  - kind: postgres",
        "processes:",
        "  workers:",
        "    - name: bullmq",
        "      command: node dist/worker.js",
        "",
      ].join("\n"),
      "utf8",
    );

    const askedComponents: ComponentQuestion[] = [];
    const result = await runInterview(deps, {
      ask: async () => ({
        provider: "hetzner",
        region: "eu-central",
        expectedMonthlyUsers: "<1k",
        uptime: "standard",
        dataCriticality: "important",
        budgetMonthly: "25 EUR",
        domain: "",
      }),
      askComponents: async (questions) => {
        askedComponents.push(...questions);
        return {};
      },
    });

    expect(askedComponents.map((q) => q.id)).toEqual([]);
    expect(result.questions.some((q) => q.id === "dataCriticality")).toBe(true);
  });

  it("asks dataCriticality when declared.yaml adds a database detection did not find", async () => {
    // Without declared.yaml, makeFacts() has no database so dataCriticality is skipped (inferred "none").
    const { deps } = await projectWithFacts(makeFacts());
    await mkdir(dirname(deps.paths.files.declared), { recursive: true });
    await writeFile(
      deps.paths.files.declared,
      "schemaVersion: 1\nservices:\n  - kind: postgres\n",
      "utf8",
    );

    const result = await runInterview(deps, {
      answers: {
        provider: "hetzner",
        region: "eu-central",
        expectedMonthlyUsers: "<1k",
        uptime: "standard",
        dataCriticality: "critical",
        budgetMonthly: "25 EUR",
        domain: "",
      },
    });
    expect(result.questions.some((q) => q.id === "dataCriticality")).toBe(true);
    expect(result.requirements.dataCriticality).toBe("critical");
  });
});
