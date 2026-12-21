import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fakeSecret } from "@opscrew/core/testing";
import { type Architecture, type ProjectFacts, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import {
  createTestPhaseDeps,
  euCatalog,
  makeFacts,
  makeRequirements,
  type TestPhaseDeps,
} from "../testing";
import { chooseBuilder, runtimeLanguageOf } from "./builder";
import {
  checkElixirApp,
  clampElixirMixFloor,
  designElixirBuild,
  elixirSetFlags,
} from "./elixir-runtime";
import { runDesign } from "./run";

const PHOENIX_MIX = (elixirReq = "~> 1.15") =>
  [
    "defmodule DemoPhoenix.MixProject do",
    "  use Mix.Project",
    `  def project, do: [app: :demo_phoenix, version: "0.1.0", elixir: "${elixirReq}", deps: deps()]`,
    "  defp deps do",
    "    [",
    '      {:phoenix, "~> 1.7.14"},',
    '      {:bandit, "~> 1.5"},',
    '      {:ecto_sql, "~> 3.12"},',
    '      {:postgrex, ">= 0.0.0"},',
    '      {:oban, "~> 2.18"}',
    "    ]",
    "  end",
    "end",
    "",
  ].join("\n");

const CLEAN_RUNTIME_EXS = [
  "import Config",
  "",
  'if System.get_env("PHX_SERVER") in ["true", "1"] do',
  '  secret_key_base = System.fetch_env!("SECRET_KEY_BASE")',
  "  config :demo_phoenix, DemoPhoenixWeb.Endpoint,",
  "    server: true,",
  "    force_ssl: [rewrite_on: [:x_forwarded_proto]],",
  "    secret_key_base: secret_key_base",
  "end",
  "",
].join("\n");

async function setupElixirRepo(
  facts: ProjectFacts,
  files: Record<string, string>,
): Promise<TestPhaseDeps> {
  const deps = await createTestPhaseDeps();
  for (const [rel, text] of Object.entries(files)) {
    const full = join(deps.paths.root, ...rel.split("/"));
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, text, "utf8");
  }
  const architecture: Architecture = {
    schemaVersion: 1,
    generatedAt: "2026-10-11T10:00:00.000Z",
    generator: { tool: "opscrew", version: "0.0.0-test" },
    facts,
    summary: "A Phoenix app.",
    risks: [],
    aiEnriched: false,
  };
  await writeArtifact("architecture", deps.paths.files.architecture, architecture);
  await writeArtifact("requirements", deps.paths.files.requirements, makeRequirements());
  return deps;
}

const phoenixFacts = (overrides: Partial<ProjectFacts> = {}) =>
  makeFacts({
    name: "demo-phoenix",
    languages: ["elixir"],
    packageManager: "none",
    frameworks: [{ name: "phoenix", path: "." }],
    appKind: "fullstack",
    port: 4000,
    runtimeVersions: { elixir: "1.15" },
    services: [{ kind: "postgres", evidence: ["mix.exs: postgrex"] }],
    build: { releaseCommand: 'bin/demo_phoenix eval "DemoPhoenix.Release.migrate"' },
    ...overrides,
  });

describe("elixirSetFlags & clampElixirMixFloor", () => {
  it("parses build.elixirVersion and build.otpVersion and forwards unrelated flags", () => {
    expect(
      elixirSetFlags(["build.elixirVersion=1.19", "build.otpVersion=28", "other.key=1"]),
    ).toEqual({
      settings: { elixirVersion: "1.19", otpVersion: "28" },
      rest: ["other.key=1"],
    });
    expect(elixirSetFlags(["app.build.elixirVersion=1.17"])).toEqual({
      settings: { elixirVersion: "1.17" },
      rest: [],
    });
    expect(() => elixirSetFlags(["build.elixirVersion=1.14"])).toThrow(
      /build\.elixirVersion takes/,
    );
    expect(() => elixirSetFlags(["build.otpVersion=25"])).toThrow(/build\.otpVersion takes/);
    expect(() => elixirSetFlags(["elixirVersion=1.18"])).toThrow(/not how opscrew design takes/);
    // Wrong-case build.elixirversion gives the exact build.elixirVersion hint
    let hint = "";
    try {
      elixirSetFlags(["build.elixirversion=1.18"]);
    } catch (error) {
      hint = (error as { hint?: string }).hint ?? "";
    }
    expect(hint).toBe("Write it as --set build.elixirVersion=<value>.");
  });

  it("treats mix.exs versions as a floor clamped to ELIXIR_VERSIONS", () => {
    expect(clampElixirMixFloor("1.14")).toEqual({ elixir: "1.18", clampedAbove: false });
    expect(clampElixirMixFloor("1.15")).toEqual({ elixir: "1.18", clampedAbove: false });
    expect(clampElixirMixFloor("1.17")).toEqual({ elixir: "1.18", clampedAbove: false });
    expect(clampElixirMixFloor("1.18")).toEqual({ elixir: "1.18", clampedAbove: false });
    expect(clampElixirMixFloor("1.19")).toEqual({ elixir: "1.19", clampedAbove: false });
    expect(clampElixirMixFloor("1.20")).toEqual({ elixir: "1.19", clampedAbove: true });
  });
});

describe("chooseBuilder & designElixirBuild", () => {
  it("selects generated-dockerfile with bash probe for Phoenix (even with frontend JS) and plain Plug", () => {
    const withJsAssets = phoenixFacts({
      languages: ["elixir", "javascript"],
      packageManager: "npm",
    });
    expect(runtimeLanguageOf(withJsAssets)).toBe("elixir");
    const choice = chooseBuilder(withJsAssets, undefined, "amd64");
    expect(choice).toMatchObject({
      builder: "generated-dockerfile",
      chosen: "auto",
      probe: "bash",
      runtime: { language: "elixir" },
    });

    const plainPlug = makeFacts({
      name: "mini-plug",
      languages: ["elixir"],
      packageManager: "none",
      frameworks: [],
      appKind: "api",
      port: 4000,
    });
    expect(runtimeLanguageOf(plainPlug)).toBe("elixir");
    expect(chooseBuilder(plainPlug, undefined, "arm64")).toMatchObject({
      builder: "generated-dockerfile",
      probe: "bash",
      runtime: { language: "elixir", version: "1.18" },
    });
  });

  it("respects precedence: app.build.elixirVersion > runtime.version > mix.exs floor > default", () => {
    const baseSignals = {
      mixProject: true,
      hasMixLock: true,
      appName: "demo_phoenix",
      phoenix: true,
      liveView: false,
      httpServer: "bandit" as const,
      ecto: true,
      ectoSql: true,
      migrationsAtStartup: false,
      oban: false,
      assetTools: [] as ("esbuild" | "tailwind")[],
      hasAssetsDeploy: false,
      elixir: { version: "1.15", minor: "1.15", from: "mix.exs" as const, file: "mix.exs" },
    };

    // 1. mix.exs floor 1.15 -> default 1.18 / OTP 27
    const fromFloor = designElixirBuild({
      facts: phoenixFacts(),
      signals: baseSignals,
      builder: "generated-dockerfile",
      runtime: { language: "elixir", version: "1.15" },
      command: "opscrew design",
    });
    expect(fromFloor.settings).toEqual({ elixirVersion: "1.18", otpVersion: "27" });

    // 2. recorded runtime.version 1.17 overrides mix.exs floor 1.15
    const fromRuntime = designElixirBuild({
      facts: phoenixFacts(),
      signals: baseSignals,
      builder: "generated-dockerfile",
      runtime: { language: "elixir", version: "1.17" },
      recorded: {
        builder: "generated-dockerfile",
        chosen: "auto",
        reason: "x",
        runtime: { language: "elixir", version: "1.17" },
        probe: "bash",
      },
      command: "opscrew design",
    });
    expect(fromRuntime.settings).toEqual({ elixirVersion: "1.17", otpVersion: "27" });

    // 3. explicit app.build.elixirVersion wins over recorded runtime.version
    const fromExplicit = designElixirBuild({
      facts: phoenixFacts(),
      signals: baseSignals,
      builder: "generated-dockerfile",
      runtime: { language: "elixir", version: "1.17" },
      recorded: {
        builder: "generated-dockerfile",
        chosen: "auto",
        reason: "x",
        runtime: { language: "elixir", version: "1.17" },
        probe: "bash",
      },
      set: { elixirVersion: "1.19", otpVersion: "28" },
      command: "opscrew design",
    });
    expect(fromExplicit.settings).toEqual({ elixirVersion: "1.19", otpVersion: "28" });

    // 4. incompatible explicit Elixir + OTP pair throws INVALID_INPUT
    expect(() =>
      designElixirBuild({
        facts: phoenixFacts(),
        signals: baseSignals,
        builder: "generated-dockerfile",
        runtime: { language: "elixir", version: "1.17" },
        set: { elixirVersion: "1.17", otpVersion: "28" },
        command: "opscrew design",
      }),
    ).toThrow(/not compatible with Erlang\/OTP 28/);

    // 5. B3(a): recorded elixirVersion 1.18 + mix.exs floor ~> 1.19 bumps to 1.19 with warning
    const bumped = designElixirBuild({
      facts: phoenixFacts({ runtimeVersions: { elixir: "1.19" } }),
      signals: {
        ...baseSignals,
        elixir: { version: "1.19", minor: "1.19", from: "mix.exs", file: "mix.exs" },
      },
      builder: "generated-dockerfile",
      runtime: { language: "elixir", version: "1.19" },
      recorded: {
        builder: "generated-dockerfile",
        chosen: "auto",
        reason: "x",
        runtime: { language: "elixir", version: "1.18" },
        probe: "bash",
        elixirVersion: "1.18",
        otpVersion: "27",
      },
      command: "opscrew design",
    });
    expect(bumped.settings).toEqual({ elixirVersion: "1.19", otpVersion: "27" });
    expect(bumped.warnings.join("\n")).toContain("moving to Elixir 1.19");

    // 6. B3(b): recorded otpVersion 28 incompatible with resolved Elixir 1.17 re-defaults to 27 with warning
    const redefaultedOtp = designElixirBuild({
      facts: phoenixFacts(),
      signals: {
        ...baseSignals,
        elixir: {
          version: "1.17.3",
          minor: "1.17",
          from: ".elixir-version",
          file: ".elixir-version",
        },
      },
      builder: "generated-dockerfile",
      runtime: { language: "elixir", version: "1.17" },
      recorded: {
        builder: "generated-dockerfile",
        chosen: "auto",
        reason: "x",
        runtime: { language: "elixir", version: "1.19" },
        probe: "bash",
        elixirVersion: "1.19",
        otpVersion: "28",
      },
      command: "opscrew design",
    });
    expect(redefaultedOtp.settings).toEqual({ elixirVersion: "1.17", otpVersion: "27" });
    expect(redefaultedOtp.warnings.join("\n")).toContain("switching to Erlang/OTP 27");

    // 7. B3(c): detected .tool-versions Erlang pin (27) overrides recorded OTP 26
    const upgradedOtp = designElixirBuild({
      facts: phoenixFacts(),
      signals: {
        ...baseSignals,
        otp: { version: "27.2", major: "27", from: ".tool-versions", file: ".tool-versions" },
      },
      builder: "generated-dockerfile",
      runtime: { language: "elixir", version: "1.18" },
      recorded: {
        builder: "generated-dockerfile",
        chosen: "auto",
        reason: "x",
        runtime: { language: "elixir", version: "1.18" },
        probe: "bash",
        elixirVersion: "1.18",
        otpVersion: "26",
      },
      command: "opscrew design",
    });
    expect(upgradedOtp.settings).toEqual({ elixirVersion: "1.18", otpVersion: "27" });
    expect(upgradedOtp.warnings).toEqual([]);
  });
});

describe("runDesign: Elixir / Phoenix end-to-end (087)", () => {
  it("plans a Phoenix app with Mix Release build, clamped floor, SECRET_KEY_BASE, PHX_SERVER, and Ecto releaseCommand", async () => {
    const deps = await setupElixirRepo(phoenixFacts(), {
      "mix.exs": PHOENIX_MIX("~> 1.15"),
      "config/config.exs": "import Config\n",
      "config/prod.exs": "import Config\n",
      "config/runtime.exs": CLEAN_RUNTIME_EXS,
      "lib/demo_phoenix/release.ex":
        "defmodule DemoPhoenix.Release do\n  def migrate, do: :ok\nend\n",
    });

    const result = await runDesign(deps, { catalog: euCatalog() });
    expect(result.plan.app.build).toMatchObject({
      builder: "generated-dockerfile",
      chosen: "auto",
      probe: "bash",
      runtime: { language: "elixir", version: "1.18" },
      elixirVersion: "1.18",
      otpVersion: "27",
    });
    expect(result.plan.app.releaseCommand).toBe(
      'bin/demo_phoenix eval "DemoPhoenix.Release.migrate"',
    );
    const envByName = Object.fromEntries(result.plan.app.env.map((v) => [v.name, v]));
    expect(envByName.SECRET_KEY_BASE).toEqual({
      name: "SECRET_KEY_BASE",
      secret: true,
      source: "generated",
    });
    expect(envByName.PHX_SERVER).toEqual({
      name: "PHX_SERVER",
      secret: false,
      source: "derived",
    });
    expect(envByName.PHX_HOST).toEqual({
      name: "PHX_HOST",
      secret: false,
      source: "derived",
    });

    // Supports --set build.elixirVersion and --set build.otpVersion and preserves them on re-design
    const upgraded = await runDesign(deps, {
      catalog: euCatalog(),
      setFlags: ["build.elixirVersion=1.19", "build.otpVersion=28"],
    });
    expect(upgraded.plan.app.build).toMatchObject({
      runtime: { language: "elixir", version: "1.19" },
      elixirVersion: "1.19",
      otpVersion: "28",
    });
  });

  it("refuses design when config/prod.exs disables check_origin or hardcodes SECRET_KEY_BASE", async () => {
    const secret = fakeSecret("generic-password");
    const deps = await setupElixirRepo(phoenixFacts(), {
      "mix.exs": PHOENIX_MIX("~> 1.18"),
      "config/prod.exs": [
        "import Config",
        "config :demo_phoenix, DemoPhoenixWeb.Endpoint,",
        "  check_origin: false,",
        `  secret_key_base: "${secret}"`,
      ].join("\n"),
    });

    await expect(runDesign(deps, { catalog: euCatalog() })).rejects.toThrow(
      /check_origin is disabled/,
    );
  });

  it("rejects --set build.elixirVersion on a non-Elixir app", async () => {
    const deps = await setupElixirRepo(
      makeFacts({
        name: "api",
        languages: ["typescript"],
        packageManager: "npm",
        frameworks: [{ name: "express", path: "." }],
        appKind: "api",
        port: 3000,
      }),
      { "package.json": '{"name":"api"}\n' },
    );

    await expect(
      runDesign(deps, { catalog: euCatalog(), setFlags: ["build.elixirVersion=1.18"] }),
    ).rejects.toThrow(/only for an Elixir app/);
  });

  it("checks root config/prod.exs fallback for a monorepo/umbrella subdir app", async () => {
    const deps = await setupElixirRepo(phoenixFacts({ appDir: "apps/web", monorepo: true }), {
      "apps/web/mix.exs": PHOENIX_MIX("~> 1.18"),
      "config/prod.exs":
        "import Config\nconfig :demo_phoenix, DemoPhoenixWeb.Endpoint, check_origin: false\n",
    });
    const plan = (
      await runDesign(
        await setupElixirRepo(phoenixFacts(), {
          "mix.exs": PHOENIX_MIX("~> 1.18"),
          "config/runtime.exs": CLEAN_RUNTIME_EXS,
        }),
        { catalog: euCatalog() },
      )
    ).plan;
    const checked = await checkElixirApp(
      deps.paths.root,
      phoenixFacts({ appDir: "apps/web", monorepo: true }),
      plan,
      {
        mixProject: true,
        hasMixLock: true,
        appName: "demo_phoenix",
        phoenix: true,
        liveView: false,
        httpServer: "bandit",
        ecto: true,
        ectoSql: true,
        migrationsAtStartup: false,
        oban: false,
        assetTools: [],
        hasAssetsDeploy: false,
      },
    );
    expect(checked.refused).toEqual([expect.stringContaining("check_origin is disabled")]);
  });
});
