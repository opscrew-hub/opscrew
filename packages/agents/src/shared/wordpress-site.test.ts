import { readFile, writeFile } from "node:fs/promises";
import { writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { createTestPhaseDeps, makeFacts, writeArchitecture } from "../testing";
import { isWordPressSite } from "./wordpress-site";

/** Writes the analysis of an app with the frameworks `names`. */
async function analyzed(names: string[]) {
  const deps = await createTestPhaseDeps();
  await writeArtifact("architecture", deps.paths.files.architecture, {
    schemaVersion: 1,
    generatedAt: "2026-12-17T09:00:00.000Z",
    generator: { tool: "opscrew", version: "0.0.0-test" },
    facts: makeFacts({
      name: "blog",
      languages: ["php"],
      frameworks: names.map((name) => ({ name, path: "." })),
    }),
    summary: "A site.",
    risks: [],
    aiEnriched: false,
  });
  return deps;
}

describe("isWordPressSite (T8313)", () => {
  it("is true for an app the analysis names WordPress", async () => {
    expect(await isWordPressSite((await analyzed(["wordpress"])).paths)).toBe(true);
  });

  it("is false for any other app, and without an analysis", async () => {
    expect(await isWordPressSite((await analyzed(["laravel"])).paths)).toBe(false);
    expect(await isWordPressSite((await analyzed([])).paths)).toBe(false);
    const deps = await createTestPhaseDeps();
    expect(await isWordPressSite(deps.paths)).toBe(false);
    await writeArchitecture(deps.paths.files.architecture, "shop");
    expect(await isWordPressSite(deps.paths)).toBe(false);
  });

  it("reads only the frameworks: an analysis invalid in another field does not stop it", async () => {
    // Drift, retarget, a Cloudflare move, Portainer and serverless plans all ask this.
    for (const [name, expected] of [
      ["wordpress", true],
      ["laravel", false],
    ] as const) {
      const deps = await analyzed([name]);
      const file = deps.paths.files.architecture;
      const analysis = JSON.parse(await readFile(file, "utf8"));
      await writeFile(file, JSON.stringify({ ...analysis, summary: 42, risks: "none" }));
      expect(await isWordPressSite(deps.paths)).toBe(expected);
    }
  });

  it("stops on frameworks it cannot read", async () => {
    const deps = await analyzed(["wordpress"]);
    const file = deps.paths.files.architecture;
    const analysis = JSON.parse(await readFile(file, "utf8"));
    await writeFile(
      file,
      JSON.stringify({ ...analysis, facts: { ...analysis.facts, frameworks: "wordpress" } }),
    );
    await expect(isWordPressSite(deps.paths)).rejects.toMatchObject({ code: "ARTIFACT_INVALID" });
  });

  it("stops on an analysis it cannot read, rather than guess", async () => {
    const deps = await analyzed(["wordpress"]);
    await writeFile(deps.paths.files.architecture, "{ not json");
    await expect(isWordPressSite(deps.paths)).rejects.toMatchObject({ code: "ARTIFACT_INVALID" });
  });
});
