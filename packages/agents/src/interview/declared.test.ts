import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { exists } from "@opscrew/core";
import { ArtifactError, type Question, writeArtifact } from "@opscrew/plan-schema";
import { CLOUD_PROVIDERS } from "@opscrew/providers";
import { describe, expect, it } from "vitest";
import { createTestPhaseDeps, makeFacts, makeRequirements } from "../testing";
import type { ComponentQuestion } from "./components";
import { SERVER_KIND_ID, type ServerQuestion } from "./own-server";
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

  it("skips domain, dnsProvider and server.serve and restricts targets when declared.yaml sets app.healthCheck (068 T6807)", async () => {
    const { deps } = await projectWithFacts(makeFacts({ port: 3000 }));
    // Even if an earlier web interview saved a domain and Cloudflare DNS, no-web clears them.
    await writeArtifact(
      "requirements",
      deps.paths.files.requirements,
      makeRequirements({
        provider: "portainer",
        region: undefined,
        domain: "old.example.com",
        dnsProvider: "cloudflare",
      }),
    );
    await mkdir(dirname(deps.paths.files.declared), { recursive: true });
    await writeFile(
      deps.paths.files.declared,
      "schemaVersion: 1\napp:\n  healthCheck:\n    kind: process\n",
      "utf8",
    );

    const askedMain: Question[] = [];
    const askedServer: ServerQuestion[] = [];
    const result = await runInterview(deps, {
      advanced: true,
      ask: async (questions) => {
        askedMain.push(...questions);
        if (questions.length === 1 && questions[0]?.id === "budgetMonthly") {
          return { budgetMonthly: "10 EUR" };
        }
        return {
          provider: "own",
          expectedMonthlyUsers: "<1k",
          uptime: "standard",
        };
      },
      askServer: async (questions) => {
        askedServer.push(...questions);
        if (questions.some((q) => q.id === SERVER_KIND_ID)) return { [SERVER_KIND_ID]: "own" };
        if (questions.some((q) => q.id === "server.host")) return { "server.host": "203.0.113.10" };
        if (questions.some((q) => q.id === "server.home")) return { "server.home": "no" };
        return {
          "server.port": "22",
          "server.user": "root",
          "server.key": "agent",
          "server.reachable": "yes",
        };
      },
    });

    expect(askedMain.map((q) => q.id)).not.toContain("domain");
    expect(askedMain.map((q) => q.id)).not.toContain("dnsProvider");
    const provider = askedMain.find((q) => q.id === "provider");
    expect(provider?.options?.map((o) => o.value)).toEqual([
      ...CLOUD_PROVIDERS.map(({ id }) => id),
      "own",
      "kubernetes",
    ]);
    expect(provider?.help).toContain(
      "the app has no web process, which runs only on a server OpsCrew creates, your own server or your Kubernetes cluster",
    );
    expect(askedServer.map((q) => q.id)).not.toContain("server.serve");
    expect(result.requirements.domain).toBeUndefined();
    expect(result.requirements.dnsProvider).toBe("none");
    expect(result.ownServer?.serve).toBe("dns-only");
  });

  it("skips domain, dnsProvider and server.serve for facts with appKind: worker (068 T6807)", async () => {
    const { deps } = await projectWithFacts(
      makeFacts({
        appKind: "worker",
        languages: ["python"],
        frameworks: [{ name: "celery", path: "." }],
      }),
    );

    const askedMain: Question[] = [];
    const result = await runInterview(deps, {
      ask: async (questions) => {
        askedMain.push(...questions);
        if (questions.length === 1 && questions[0]?.id === "budgetMonthly") {
          return { budgetMonthly: "10 EUR" };
        }
        return {
          provider: "hetzner",
          region: "eu-central",
          expectedMonthlyUsers: "<1k",
          uptime: "standard",
        };
      },
    });

    expect(askedMain.map((q) => q.id)).not.toContain("domain");
    expect(askedMain.map((q) => q.id)).not.toContain("dnsProvider");
    const provider = askedMain.find((q) => q.id === "provider");
    expect(provider?.options?.map((o) => o.value)).toEqual([
      ...CLOUD_PROVIDERS.map(({ id }) => id),
      "own",
      "kubernetes",
    ]);
    expect(provider?.help).toContain(
      "the app has no web process, which runs only on a server OpsCrew creates, your own server or your Kubernetes cluster",
    );
    expect(result.requirements.domain).toBeUndefined();
    expect(result.requirements.dnsProvider).toBe("none");
  });
});
