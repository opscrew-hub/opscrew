import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AppBuild, DeployPlan, ProjectFacts } from "@opscrew/plan-schema";
import { checkElixirRuntimeConfig } from "@opscrew/secops";
import { describe, expect, it } from "vitest";
import { makeFacts } from "../testing";
import { makePlan } from "./__fixtures__/repo";
import { renderDockerFiles } from "./build-files";

async function repo(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "opscrew-elixir-image-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, ...rel.split("/"));
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, content, "utf8");
  }
  return root;
}

function elixirPlan(build: Partial<AppBuild> = {}): DeployPlan {
  const base = makePlan([]);
  return {
    ...base,
    app: {
      ...base.app,
      port: 4000,
      healthPath: "/up",
      releaseCommand: 'bin/demo_phoenix eval "DemoPhoenix.Release.migrate"',
      build: {
        builder: "generated-dockerfile",
        chosen: "auto",
        reason: "OpsCrew builds a hardened multi-stage Mix Release image.",
        runtime: { language: "elixir", version: "1.18" },
        probe: "bash",
        elixirVersion: "1.18",
        otpVersion: "27",
        ...build,
      },
    },
  };
}

const offlineFetch = async () => {
  throw new Error("offline");
};

describe("adapt: Elixir Mix Release image wiring (087)", () => {
  it("passes elixirApp from detectElixirRuntime into renderDockerAssets for Phoenix (Bandit + Ecto + assets.deploy)", async () => {
    const root = await repo({
      "mix.exs": [
        "defmodule DemoPhoenix.MixProject do",
        "  use Mix.Project",
        '  def project, do: [app: :demo_phoenix, version: "0.1.0", elixir: "~> 1.18", aliases: aliases(), deps: deps()]',
        '  defp deps, do: [{:phoenix, "~> 1.7.14"}, {:bandit, "~> 1.5"}, {:ecto_sql, "~> 3.12"}, {:esbuild, "~> 0.8"}]',
        '  defp aliases, do: ["assets.deploy": ["esbuild demo_phoenix --minify", "phx.digest"]]',
        "end",
        "",
      ].join("\n"),
      "config/config.exs": "import Config\n",
      "lib/demo_phoenix/release.ex":
        "defmodule DemoPhoenix.Release do\n  def migrate, do: :ok\nend\n",
    });

    const facts: ProjectFacts = makeFacts({
      name: "demo-phoenix",
      languages: ["elixir"],
      packageManager: "none",
      frameworks: [{ name: "phoenix", path: "." }],
      appKind: "fullstack",
      port: 4000,
      runtimeVersions: { elixir: "1.18" },
    });

    const files = await renderDockerFiles({ fetch: offlineFetch }, facts, elixirPlan(), {
      dockerfile: true,
      warn: () => undefined,
      root,
    });

    const dockerfile = files.find((f) => f.path === "Dockerfile")?.content ?? "";
    const dockerignore = files.find((f) => f.path === ".dockerignore")?.content ?? "";

    expect(dockerfile).toContain("Multi-stage Mix Release (Bandit)");
    expect(dockerfile).toContain("RUN mix assets.deploy");
    expect(dockerfile).toContain("COPY config/config.exs config/prod.exs* config/");
    expect(dockerfile).toContain("PHX_SERVER=true");
    expect(dockerfile).toContain("RELEASE_DISTRIBUTION=none");
    expect(dockerfile).toContain("ERL_EPMD_ADDRESS=127.0.0.1");
    expect(dockerfile).toContain("RELEASE_TMP=/tmp/elixir");
    expect(dockerfile).toContain('CMD ["/app/bin/demo_phoenix", "start"]');
    expect(dockerfile).toContain('bin/demo_phoenix eval "DemoPhoenix.Release.migrate"');
    expect(dockerignore).toContain("_build");
    expect(dockerignore).toContain("deps");
    expect(
      checkElixirRuntimeConfig({
        phoenix: true,
        files: [{ path: "Dockerfile", content: dockerfile }],
      }),
    ).toEqual([]);
  });

  it("renders a minimal Plug (Cowboy) Mix Release Dockerfile without config/ or PHX_SERVER", async () => {
    const root = await repo({
      "mix.exs": [
        "defmodule MiniPlug.MixProject do",
        "  use Mix.Project",
        '  def project, do: [app: :mini_plug, version: "0.1.0", elixir: "~> 1.17", deps: deps()]',
        '  defp deps, do: [{:plug_cowboy, "~> 2.7"}]',
        "end",
        "",
      ].join("\n"),
    });

    const facts: ProjectFacts = makeFacts({
      name: "mini-plug",
      languages: ["elixir"],
      packageManager: "none",
      frameworks: [],
      appKind: "api",
      port: 4000,
      runtimeVersions: { elixir: "1.17" },
    });

    const plan = elixirPlan({
      runtime: { language: "elixir", version: "1.17" },
      elixirVersion: "1.17",
      otpVersion: "27",
    });
    delete plan.app.releaseCommand;

    const files = await renderDockerFiles({ fetch: offlineFetch }, facts, plan, {
      dockerfile: true,
      warn: () => undefined,
      root,
    });

    const dockerfile = files.find((f) => f.path === "Dockerfile")?.content ?? "";
    expect(dockerfile).toContain("Multi-stage Mix Release (Plug.Cowboy)");
    expect(dockerfile).toContain("Elixir 1.17 / Erlang/OTP 27");
    expect(dockerfile).not.toContain("PHX_SERVER");
    expect(dockerfile).not.toContain("COPY config/config.exs");
    expect(dockerfile).not.toContain("mix assets.deploy");
    expect(dockerfile).toContain('CMD ["/app/bin/mini_plug", "start"]');
    expect(
      checkElixirRuntimeConfig({
        phoenix: false,
        files: [{ path: "Dockerfile", content: dockerfile }],
      }),
    ).toEqual([]);
  });
});
