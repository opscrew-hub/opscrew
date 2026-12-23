import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { exists } from "@opscrew/core";
import { type Question, readArtifact, writeArtifact } from "@opscrew/plan-schema";
import { setMailServerEnabledForTests } from "@opscrew/plan-schema/testing";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { createTestPhaseDeps, nextPostgresFacts } from "../testing";
import { runInterview } from "./run";

async function mailProject() {
  const deps = await createTestPhaseDeps();
  await writeArtifact("architecture", deps.paths.files.architecture, {
    schemaVersion: 1,
    generatedAt: "2026-12-23T10:00:00.000Z",
    generator: { tool: "opscrew", version: "0.0.0-test" },
    facts: nextPostgresFacts(),
    summary: "A repository.",
    risks: [],
    aiEnriched: false,
  });
  await mkdir(dirname(deps.paths.files.declared), { recursive: true });
  await writeFile(
    deps.paths.files.declared,
    "schemaVersion: 1\nmailServer: { runtime: mailcow, hostname: mail.example.com, domain: example.com, timezone: UTC }\n",
    "utf8",
  );
  return deps;
}

const ANSWERS = {
  provider: "hetzner",
  region: "eu-central",
  budgetMonthly: "25 EUR",
  uptime: "standard",
};

describe("the interview for a mail server (103)", () => {
  it("stops while the release's gate is closed, before it asks anything", async () => {
    const restore = setMailServerEnabledForTests(false);
    onTestFinished(restore);
    const deps = await mailProject();
    let asked = false;
    const run = runInterview(deps, {
      ask: async () => {
        asked = true;
        return {};
      },
    });
    await expect(run).rejects.toThrow("isn't available in this version of OpsCrew yet");
    expect(asked).toBe(false);
    expect(await exists(deps.paths.files.requirements)).toBe(false);
  });

  describe("with the gate open", () => {
    let restore: () => void;
    beforeEach(() => {
      restore = setMailServerEnabledForTests(true);
    });
    afterEach(() => restore());

    it("asks where it runs, where its DNS is and how bad losing the mail is, nothing of an app", async () => {
      const deps = await mailProject();
      const asked: Question[] = [];
      const { requirements } = await runInterview(deps, {
        advanced: true,
        ask: async (questions) => {
          asked.push(...questions);
          return Object.fromEntries(
            Object.entries({
              ...ANSWERS,
              dnsProvider: "cloudflare",
              dataCriticality: "critical",
            }).filter(([id]) => questions.some((question) => question.id === id)),
          );
        },
      });
      const ids: string[] = asked.map((question) => question.id);
      expect(ids).toEqual(expect.arrayContaining(["provider", "dnsProvider", "dataCriticality"]));
      for (const id of [
        "domain",
        "expectedMonthlyUsers",
        "signImages",
        "deployTags",
        "encryptData",
      ]) {
        expect(ids).not.toContain(id);
      }
      const provider = asked.find((question) => question.id === "provider");
      expect(provider?.help).toContain("mailcow's containers can control the whole server");
      const offered = provider?.options?.map((option) => option.value) ?? [];
      expect(offered).toContain("own");
      for (const id of ["portainer", "localhost", "aws", "hosting"]) {
        expect(offered).not.toContain(id);
      }
      expect(requirements).toMatchObject({
        domain: "mail.example.com",
        dnsProvider: "cloudflare",
        dataCriticality: "critical",
      });
    });

    it("takes the name from declared.yaml over an answer, and a deep one on Cloudflare", async () => {
      const deps = await mailProject();
      await writeFile(
        deps.paths.files.declared,
        "schemaVersion: 1\nmailServer: { runtime: mailcow, hostname: mail.team.example.com, domain: team.example.com, timezone: UTC }\n",
        "utf8",
      );
      const { requirements } = await runInterview(deps, {
        answers: { ...ANSWERS, domain: "www.example.com", dnsProvider: "cloudflare" },
      });
      expect(requirements.domain).toBe("mail.team.example.com");
      // Losing mail matters unless the user says otherwise.
      expect(requirements.dataCriticality).toBe("important");
      expect(deps.reporter.text()).toContain("The answer for domain was ignored");
      expect(await readArtifact("requirements", deps.paths.files.requirements)).toEqual(
        requirements,
      );
      // Again, with the earlier answers: the DNS answer stays.
      const again = await runInterview(deps, { answers: {} });
      expect(again.requirements.dnsProvider).toBe("cloudflare");
    });
  });
});
