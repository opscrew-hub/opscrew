import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { createTestPhaseDeps } from "../testing";
import { elixirAnalyzeRisks, elixirBuiltApp, withElixirFacts } from "./elixir";
import { runAnalyze } from "./run";

async function writeFiles(root: string, files: Record<string, string>): Promise<void> {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, ...rel.split("/"));
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, content, "utf8");
  }
}

const PHOENIX_MIX = [
  "defmodule DemoPhoenix.MixProject do",
  "  use Mix.Project",
  '  def project, do: [app: :demo_phoenix, version: "0.1.0", elixir: "~> 1.15", aliases: aliases(), deps: deps()]',
  "  defp deps do",
  "    [",
  '      {:phoenix, "~> 1.7.14"},',
  '      {:phoenix_live_view, "~> 1.0"},',
  '      {:bandit, "~> 1.5"},',
  '      {:ecto_sql, "~> 3.12"},',
  '      {:postgrex, ">= 0.0.0"},',
  '      {:oban, "~> 2.18"},',
  '      {:esbuild, "~> 0.8", runtime: Mix.env() == :dev},',
  '      {:tailwind, "~> 0.2", runtime: Mix.env() == :dev}',
  "    ]",
  "  end",
  '  defp aliases, do: ["assets.deploy": ["tailwind demo_phoenix --minify", "esbuild demo_phoenix --minify", "phx.digest"]]',
  "end",
  "",
].join("\n");

const PHOENIX_LOCK = [
  "%{",
  '  "bandit": {:hex, :bandit, "1.5.7", "a", [:mix], [], "hexpm", "b"},',
  '  "ecto_sql": {:hex, :ecto_sql, "3.12.0", "a", [:mix], [], "hexpm", "b"},',
  '  "oban": {:hex, :oban, "2.18.2", "a", [:mix], [], "hexpm", "b"},',
  '  "phoenix": {:hex, :phoenix, "1.7.14", "a", [:mix], [], "hexpm", "b"},',
  '  "phoenix_live_view": {:hex, :phoenix_live_view, "1.0.0", "a", [:mix], [], "hexpm", "b"},',
  '  "postgrex": {:hex, :postgrex, "0.19.1", "a", [:mix], [], "hexpm", "b"}',
  "}",
  "",
].join("\n");

const RELEASE_EX = ["defmodule DemoPhoenix.Release do", "  def migrate, do: :ok", "end", ""].join(
  "\n",
);

describe("analyze: Elixir / Phoenix (087)", () => {
  it("analyzes a Phoenix (Bandit + Ecto + Oban + LiveView) repo with human-readable names and elixirBuiltApp", async () => {
    const deps = await createTestPhaseDeps();
    await writeFiles(deps.paths.root, {
      "mix.exs": PHOENIX_MIX,
      "mix.lock": PHOENIX_LOCK,
      "config/config.exs": "import Config\n",
      "lib/demo_phoenix/release.ex": RELEASE_EX,
      "priv/repo/migrations/20260101000000_init.exs": "defmodule M, do: nil\n",
    });

    const result = await runAnalyze(deps, { ai: false });
    const { facts } = result.architecture;
    expect(facts.languages).toEqual(["elixir"]);
    expect(facts.frameworks).toEqual([{ name: "phoenix", version: "~> 1.7.14", path: "." }]);
    expect(facts.appKind).toBe("fullstack");
    expect(facts.port).toBe(4000);
    expect(facts.build.releaseCommand).toBe('bin/demo_phoenix eval "DemoPhoenix.Release.migrate"');
    expect(result.architecture.summary).toContain("Phoenix");
    expect(result.architecture.summary).toContain("Elixir");
    // No mix.lock or missing-release risk when both exist
    expect(result.architecture.risks.join("\n")).not.toContain("mix.lock");
    expect(result.architecture.risks.join("\n")).not.toContain("mix phx.gen.release");

    const built = await elixirBuiltApp(deps.paths.root, facts);
    expect(built).toEqual({
      appName: "demo_phoenix",
      phoenix: true,
      liveView: true,
      httpServer: "bandit",
      ectoSql: true,
      releaseModule: "DemoPhoenix.Release",
      hasAssetsDeploy: true,
      assetTools: ["esbuild", "tailwind"],
      hasConfig: true,
    });
  });

  it("refines a plain Plug (Cowboy) repo to api + port 4000 and flags missing mix.lock / release module", async () => {
    const deps = await createTestPhaseDeps();
    await writeFiles(deps.paths.root, {
      "mix.exs": [
        "defmodule MiniPlug.MixProject do",
        "  use Mix.Project",
        '  def project, do: [app: :mini_plug, version: "0.1.0", elixir: "~> 1.17", deps: deps()]',
        '  defp deps, do: [{:plug_cowboy, "~> 2.7"}, {:ecto_sql, "~> 3.12"}]',
        "end",
        "",
      ].join("\n"),
    });

    const result = await runAnalyze(deps, { ai: false });
    expect(result.architecture.facts.appKind).toBe("api");
    expect(result.architecture.facts.port).toBe(4000);
    expect(result.architecture.risks).toEqual(
      expect.arrayContaining([
        expect.stringContaining("mix.lock"),
        expect.stringContaining("mix phx.gen.release"),
      ]),
    );

    const built = await elixirBuiltApp(deps.paths.root, result.architecture.facts);
    expect(built).toEqual({
      appName: "mini_plug",
      phoenix: false,
      liveView: false,
      httpServer: "plug_cowboy",
      ectoSql: true,
      hasAssetsDeploy: false,
      assetTools: [],
      hasConfig: false,
    });
  });

  it("leaves non-Elixir facts untouched in withElixirFacts and elixirAnalyzeRisks", () => {
    const nonElixir = {
      mixProject: false,
      hasMixLock: false,
      ectoSql: false,
      migrationsAtStartup: false,
    };
    const fakeFacts = {
      name: "web",
      languages: ["typescript"],
      packageManager: "pnpm",
      frameworks: [],
      appKind: "unknown",
      platformExport: { platform: "none", evidence: [] },
      build: {},
      runtimeVersions: {},
      envVars: [],
      services: [],
      docker: {},
      monorepo: false,
      appDir: ".",
      git: {},
    } as Parameters<typeof withElixirFacts>[0];
    expect(withElixirFacts(fakeFacts, nonElixir)).toBe(fakeFacts);
    expect(elixirAnalyzeRisks(fakeFacts, nonElixir)).toEqual([]);
  });
});
