import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readArtifact, serializeArtifact } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { contextFor, scanWith } from "../scan/test-utils";
import { createConfigScanner } from "./config";

const PLAN_FIXTURE = fileURLToPath(
  new URL("../../../plan-schema/src/__fixtures__/plan.yaml", import.meta.url),
);
const SHOUTCAST = "config/dockerfile-shoutcast-arm64";
const ICECAST = "config/dockerfile-icecast-2-4";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** The streaming servers' findings in a project of `files`. */
async function scan(files: Record<string, string>) {
  const dir = await mkdtemp(path.join(tmpdir(), "opscrew-streaming-"));
  dirs.push(dir);
  for (const [file, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await writeFile(path.join(dir, file), text);
  }
  const findings = await scanWith(createConfigScanner(), await contextFor(dir));
  return findings.filter(({ ruleId }) => ruleId === SHOUTCAST || ruleId === ICECAST);
}

/** A plan for the user's own server with `arch`, which builds `dockerfile`. */
async function plan(arch: "amd64" | "arm64", dockerfile = "Dockerfile", companions: object[] = []) {
  const base = await readArtifact("plan", PLAN_FIXTURE);
  return serializeArtifact("plan", {
    ...base,
    app: { ...base.app, dockerfile },
    target: { provider: "own", mode: "vps-compose", arch, access: "public" },
    ...(companions.length === 0 ? {} : { companions }),
  } as typeof base);
}

describe("SHOUTcast on ARM64", () => {
  const Dockerfile = [
    "FROM debian:13 AS base",
    "FROM --platform=$TARGETPLATFORM acme/shoutcast:2.6 AS shoutcast",
    "FROM shoutcast",
    "",
  ].join("\n");

  it("fails when the plan's server is ARM64, and names the plan", async () => {
    const found = await scan({ Dockerfile, "opscrew/plan.yaml": await plan("arm64") });
    expect(found).toMatchObject([
      { ruleId: SHOUTCAST, severity: "medium", file: "Dockerfile", line: 2 },
    ]);
    expect(found[0]?.remediation).toContain("amd64) for opscrew/plan.yaml");
  });

  it("reads another environment's and a further app's plan, each for its own Dockerfile", async () => {
    const file = "opscrew/apps/radio/environments/staging/plan.yaml";
    const found = await scan({
      Dockerfile,
      "radio/Dockerfile": Dockerfile,
      "opscrew/plan.yaml": await plan("amd64"),
      [file]: await plan("arm64", "radio/Dockerfile"),
    });
    expect(found.map((finding) => finding.file)).toEqual(["radio/Dockerfile"]);
    expect(found[0]?.description).toContain(file);
  });

  it("passes on amd64, without a plan, with an invalid plan, and for another image", async () => {
    expect(await scan({ Dockerfile, "opscrew/plan.yaml": await plan("amd64") })).toEqual([]);
    expect(await scan({ Dockerfile })).toEqual([]);
    expect(await scan({ Dockerfile, "opscrew/plan.yaml": "schemaVersion: 1\n" })).toEqual([]);
    const arm64 = { "opscrew/plan.yaml": await plan("arm64") };
    expect(await scan({ ...arm64, Dockerfile: "FROM node:24-alpine\n" })).toEqual([]);
  });
});

describe("Icecast 2.4", () => {
  const from = (image: string) => scan({ Dockerfile: `FROM ${image}\n` });

  it.each([
    "acme/icecast:2.4.4",
    "acme/icecast:debian-2.4.4",
    "acme/icecast:alpine_2.4.4",
    "ghcr.io/acme/docker-icecast2:v2.4",
    `registry.example.com:5000/icecast:2.4.4-alpine@sha256:${"0".repeat(64)}`,
  ])("fails for %s", async (image) => {
    const found = await from(image);
    expect(found).toMatchObject([{ ruleId: ICECAST, severity: "medium", line: 1 }]);
    expect(found[0]?.remediation).toContain("Icecast 2.5");
  });

  it.each([
    "acme/icecast:2.5.0",
    "acme/icecast:2.40",
    "acme/icecast:debian-2.40",
    "acme/icecast",
    // Icecast-KH, which AzuraCast uses, is maintained on its own.
    "ghcr.io/azuracast/icecast-kh-ac:2.4.0-kh22-ac1",
    "acme/icecast:2.4.0-kh22",
    "acme/icecast:kh-2.4.0",
    "acme/icecast-exporter:2.4.1",
  ])("passes for %s", async (image) => {
    expect(await from(image)).toEqual([]);
  });
});

describe("a plan's companions", () => {
  const companion = (repository: string, tag: string, enabled = true) => ({
    name: "stream",
    image: { repository, tag, digest: `sha256:${"a".repeat(64)}` },
    memoryMb: 256,
    enabled,
  });
  const file = "opscrew/plan.yaml";
  const run = async (arch: "amd64" | "arm64", one: object) =>
    scan({ [file]: await plan(arch, "Dockerfile", [one]) });

  it("fails for Icecast 2.4, and for SHOUTcast on ARM64, in the plan's file", async () => {
    const icecast = await run("amd64", companion("acme/icecast", "2.4.4"));
    expect(icecast).toMatchObject([{ ruleId: ICECAST, file }]);
    expect(icecast[0]?.evidence).toContain("companion stream: acme/icecast:2.4.4");
    expect(await run("arm64", companion("acme/shoutcast", "2.6"))).toMatchObject([
      { ruleId: SHOUTCAST, file },
    ]);
  });

  it("passes for Icecast 2.5, SHOUTcast on amd64, and a companion that is off", async () => {
    expect(await run("arm64", companion("acme/icecast", "2.5.0"))).toEqual([]);
    expect(await run("amd64", companion("acme/shoutcast", "2.6"))).toEqual([]);
    expect(await run("amd64", companion("acme/icecast", "2.4.4", false))).toEqual([]);
  });
});
