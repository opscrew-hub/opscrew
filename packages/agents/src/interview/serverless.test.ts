import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { materializeFixture } from "@opscrew/core/testing";
import { type Question, readArtifact } from "@opscrew/plan-schema";
import { CLOUD_PROVIDERS } from "@opscrew/providers";
import { describe, expect, it } from "vitest";
import { createTestPhaseDeps, makeRequirements, staticSpaFacts } from "../testing";
import { buildQuestions, defaultProvider, type InterviewAnswers } from "./questions";
import { runInterview } from "./run";

/** The cloud server providers' options, first in the question. */
const SERVERS = CLOUD_PROVIDERS.map(({ id }) => id);
/** Those and the clouds whose own services run the app (#540). */
const CLOUD = [...SERVERS, "aws", "azure", "gcp"];

const examples = fileURLToPath(new URL("../../../../examples/", import.meta.url));

const ANSWERS: InterviewAnswers = {
  expectedMonthlyUsers: "<1k",
  budgetMonthly: { amount: 10, currency: "EUR" },
  region: "eu-central",
  uptime: "standard",
  dataCriticality: "none",
  domain: "docs.example.com",
  dnsProvider: "cloudflare",
};

/** Interviews `example` with `answers`, returning the questions asked and the result. */
async function interview(example: string, answers: InterviewAnswers = ANSWERS) {
  const root = await mkdtemp(join(tmpdir(), `opscrew-interview-${example}-`));
  await materializeFixture(join(examples, example), root);
  const deps = await createTestPhaseDeps({ root });
  const asked: Question[] = [];
  const result = await runInterview(deps, {
    ask: async (questions) => {
      asked.push(...questions);
      return answers;
    },
  });
  const provider = asked.find((question) => question.id === "provider");
  return { deps, result, values: provider?.options?.map((option) => option.value), provider };
}

describe("the interview's server-less targets", () => {
  it("offers Cloudflare and GitHub Pages for a static site, and records the answer without a region", async () => {
    const { deps, result, values, provider } = await interview("static-vite", {
      ...ANSWERS,
      provider: "cloudflare-workers",
    });
    expect(values).toEqual([
      ...CLOUD,
      "cloudflare-workers",
      "github-pages",
      "own",
      "portainer",
      "kubernetes",
      "localhost",
    ]);
    expect(provider?.options?.[CLOUD.length]).toEqual({
      value: "cloudflare-workers",
      label: "Cloudflare (no server)",
      hint: expect.stringContaining("free for static files"),
    });
    expect(provider?.options?.[CLOUD.length + 1]).toEqual({
      value: "github-pages",
      label: "GitHub Pages (no server)",
      hint: expect.stringContaining("no commercial use"),
    });
    expect(result.requirements).toMatchObject({
      provider: "cloudflare-workers",
      domain: "docs.example.com",
      dnsProvider: "cloudflare",
    });
    expect(result.requirements.region).toBeUndefined();
    expect(await readArtifact("requirements", deps.paths.files.requirements)).toEqual(
      result.requirements,
    );
  });

  it("offers Cloudflare but not GitHub Pages for a server-rendered app, and neither for an API", async () => {
    expect((await interview("astro-ssr")).values).toEqual([
      ...CLOUD,
      "cloudflare-workers",
      "own",
      "portainer",
      "kubernetes",
      "localhost",
    ]);
    expect((await interview("express-api")).values).toEqual([
      ...CLOUD,
      "own",
      "portainer",
      "kubernetes",
      "localhost",
    ]);
  });

  it("allows Cloudflare hosting with no domain (workers.dev)", async () => {
    const { result } = await interview("static-vite", {
      ...ANSWERS,
      provider: "cloudflare-workers",
      domain: "",
      dnsProvider: "none",
    });
    expect(result.requirements.provider).toBe("cloudflare-workers");
    expect(result.requirements.domain).toBeUndefined();
    expect(result.requirements.dnsProvider).toBe("none");
  });

  it("defaults to a server-less answer given before only while the question offers it", () => {
    const previous = makeRequirements({ provider: "github-pages" });
    const offered = buildQuestions(staticSpaFacts(), previous, [], {
      serverless: ["cloudflare-workers", "github-pages"],
    });
    expect(offered.find((q) => q.id === "provider")?.default).toBe("github-pages");
    expect(defaultProvider(previous, { serverless: ["cloudflare-workers"] })).toBe("hetzner");
    expect(defaultProvider(previous, { inferredProvider: "digitalocean" })).toBe("digitalocean");
  });
});
