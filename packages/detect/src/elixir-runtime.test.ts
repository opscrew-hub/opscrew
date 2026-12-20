import { afterEach, describe, expect, it } from "vitest";
import { detectElixirRuntime, detectProject, parseMixLock, splitElixirOtpVersion } from "./index";
import { makeTree, removeTree } from "./test-helpers";

const created: string[] = [];

async function tree(files: Record<string, string>) {
  const root = await makeTree(files, "elixir");
  created.push(root);
  return root;
}

afterEach(async () => {
  while (created.length > 0) {
    const dir = created.pop();
    if (dir) await removeTree(dir);
  }
});

const PHOENIX_BANDIT_MIX = `defmodule DemoApp.MixProject do
  use Mix.Project

  def project do
    [
      app: :demo_app,
      version: "0.1.0",
      elixir: "~> 1.18",
      aliases: aliases(),
      deps: deps()
    ]
  end

  defp deps do
    [
      {:phoenix, "~> 1.7.14"},
      {:phoenix_ecto, "~> 4.5"},
      {:ecto_sql, "~> 3.12"},
      {:postgrex, ">= 0.0.0"},
      {:phoenix_live_view, "~> 1.0.0"},
      {:bandit, "~> 1.5"},
      {:oban, "~> 2.18"},
      {:esbuild, "~> 0.8", runtime: Mix.env() == :dev},
      {:tailwind, "~> 0.2", runtime: Mix.env() == :dev},
      {:phoenix_live_reload, "~> 1.2", only: :dev},
      {:floki, ">= 0.30.0", only: :test},
      {:credo, "~> 1.7", only: [:dev, :test], runtime: false}
    ]
  end

  defp aliases do
    [
      "assets.deploy": [
        "tailwind demo_app --minify",
        "esbuild demo_app --minify",
        "phx.digest"
      ]
    ]
  end
end
`;

const PHOENIX_LOCK = `%{
  "bandit": {:hex, :bandit, "1.5.7", "abc", [:mix], [], "hexpm", "def"},
  "ecto_sql": {:hex, :ecto_sql, "3.12.0", "abc", [:mix], [], "hexpm", "def"},
  "esbuild": {:hex, :esbuild, "0.8.2", "abc", [:mix], [], "hexpm", "def"},
  "oban": {:hex, :oban, "2.18.2", "abc", [:mix], [], "hexpm", "def"},
  "phoenix": {:hex, :phoenix, "1.7.14", "abc", [:mix], [], "hexpm", "def"},
  "phoenix_live_view": {:hex, :phoenix_live_view, "1.0.0", "abc", [:mix], [], "hexpm", "def"},
  "postgrex": {:hex, :postgrex, "0.19.1", "abc", [:mix], [], "hexpm", "def"},
  "tailwind": {:hex, :tailwind, "0.2.4", "abc", [:mix], [], "hexpm", "def"},
}
`;

const RELEASE_EX = `defmodule DemoApp.Release do
  @app :demo_app

  def migrate do
    for repo <- repos() do
      {:ok, _, _} = Ecto.Migrator.with_repo(repo, &Ecto.Migrator.run(&1, :up, all: true))
    end
  end
end
`;

describe("detectElixirRuntime", () => {
  it("returns empty signals when mix.exs is absent", async () => {
    const root = await tree({ "package.json": '{"name":"web"}' });
    expect(await detectElixirRuntime(root)).toEqual({
      mixProject: false,
      hasMixLock: false,
      phoenix: false,
      liveView: false,
      ecto: false,
      ectoSql: false,
      migrationsAtStartup: false,
      oban: false,
      assetTools: [],
      hasAssetsDeploy: false,
    });
  });

  it("detects Phoenix + Bandit + LiveView + Ecto Release + Oban + assets + versions", async () => {
    const root = await tree({
      "mix.exs": PHOENIX_BANDIT_MIX,
      "mix.lock": PHOENIX_LOCK,
      ".tool-versions": "erlang 27.2\nelixir 1.18.2-otp-27\n",
      "lib/demo_app/release.ex": RELEASE_EX,
      "lib/demo_app/application.ex": "defmodule DemoApp.Application do\nend\n",
      "priv/repo/migrations/20260101000000_create_users.exs": "",
    });

    const signals = await detectElixirRuntime(root);
    expect(signals).toEqual({
      mixProject: true,
      hasMixLock: true,
      appName: "demo_app",
      phoenix: true,
      liveView: true,
      httpServer: "bandit",
      ecto: true,
      ectoSql: true,
      releaseModule: "DemoApp.Release",
      migrationsAtStartup: false,
      oban: true,
      assetTools: ["esbuild", "tailwind"],
      hasAssetsDeploy: true,
      elixir: { version: "1.18.2", minor: "1.18", from: ".tool-versions", file: ".tool-versions" },
      otp: { version: "27.2", major: "27", from: ".tool-versions", file: ".tool-versions" },
    });
  });

  it("detects plain Plug + plug_cowboy without Phoenix, Ecto, Oban, or assets", async () => {
    const root = await tree({
      "mix.exs": `defmodule MiniPlug.MixProject do
  use Mix.Project
  def project, do: [app: :mini_plug, version: "0.1.0", elixir: "~> 1.17", deps: deps()]
  defp deps do
    [
      {:plug_cowboy, "~> 2.7"},
      {:jason, "~> 1.4"}
    ]
  end
end
`,
      "mix.lock":
        '%{\n  "plug_cowboy": {:hex, :plug_cowboy, "2.7.2", "a", [:mix], [], "hexpm", "b"}\n}\n',
    });

    const signals = await detectElixirRuntime(root);
    expect(signals).toEqual({
      mixProject: true,
      hasMixLock: true,
      appName: "mini_plug",
      phoenix: false,
      liveView: false,
      httpServer: "plug_cowboy",
      ecto: false,
      ectoSql: false,
      migrationsAtStartup: false,
      oban: false,
      assetTools: [],
      hasAssetsDeploy: false,
      elixir: { version: "1.17", minor: "1.17", from: "mix.exs", file: "mix.exs" },
    });
  });

  it("defaults to plug_cowboy when both bandit and plug_cowboy exist with no adapter configured, and scans config.exs, prod.exs, and runtime.exs", async () => {
    const dualMix = `defmodule Dual.MixProject do
  use Mix.Project
  def project, do: [app: :dual, elixir: "~> 1.18", deps: deps()]
  defp deps, do: [{:phoenix, "~> 1.7"}, {:bandit, "~> 1.5"}, {:plug_cowboy, "~> 2.7"}]
end
`;
    const rootNoAdapter = await tree({ "mix.exs": dualMix });
    expect((await detectElixirRuntime(rootNoAdapter)).httpServer).toBe("plug_cowboy");

    const rootProdBandit = await tree({
      "mix.exs": dualMix,
      "config/config.exs": "import Config\n",
      "config/prod.exs": `import Config
config :dual, DualWeb.Endpoint,
  adapter: Bandit.PhoenixAdapter
`,
    });
    expect((await detectElixirRuntime(rootProdBandit)).httpServer).toBe("bandit");

    const rootRuntimeBandit = await tree({
      "mix.exs": dualMix,
      "config/config.exs": `import Config
config :dual, DualWeb.Endpoint,
  adapter: Phoenix.Endpoint.Cowboy2Adapter
`,
      "config/runtime.exs": `import Config
config :dual, DualWeb.Endpoint,
  adapter: Bandit.PhoenixAdapter
`,
    });
    expect((await detectElixirRuntime(rootRuntimeBandit)).httpServer).toBe("bandit");
  });

  it("ignores commented-out deps after a quoted version string on the same line", async () => {
    const root = await tree({
      "mix.exs": `defmodule Commented.MixProject do
  use Mix.Project
  def project, do: [app: :commented, elixir: "~> 1.18", deps: deps()]
  defp deps do
    [
      {:bandit, "~> 1.5"}, # {:oban, "~> 2.18"}
      {:postgrex, ">= 0.0.0"} # {:phoenix, "~> 1.7"}
    ]
  end
end
`,
    });
    const signals = await detectElixirRuntime(root);
    expect(signals.httpServer).toBe("bandit");
    expect(signals.oban).toBe(false);
    expect(signals.phoenix).toBe(false);
  });

  it("normalizes mix.exs constraints and handles mise.toml array values in both detectElixirRuntime and detectProject", async () => {
    const rootMixOnly = await tree({
      "mix.exs": `defmodule ConstraintApp.MixProject do
  use Mix.Project
  def project, do: [app: :constraint_app, elixir: "~> 1.17", deps: deps()]
  defp deps, do: [{:phoenix, "~> 1.7"}]
end
`,
    });
    const factsMixOnly = await detectProject(rootMixOnly);
    expect(factsMixOnly.runtimeVersions.elixir).toBe("1.17");

    const rootMiseArray = await tree({
      "mix.exs": PHOENIX_BANDIT_MIX,
      "mise.toml": '[tools]\nelixir = ["1.18.2-otp-27"]\n',
    });
    const factsMiseArray = await detectProject(rootMiseArray);
    expect(factsMiseArray.runtimeVersions.elixir).toBe("1.18.2");
    const signalsMiseArray = await detectElixirRuntime(rootMiseArray);
    expect(signalsMiseArray.elixir).toEqual({
      version: "1.18.2",
      minor: "1.18",
      from: "mise.toml",
      file: "mise.toml",
    });
    expect(signalsMiseArray.otp).toEqual({
      version: "27",
      major: "27",
      from: "mise.toml",
      file: "mise.toml",
    });
  });

  it("detects Ecto.Migrator at startup in application.ex", async () => {
    const root = await tree({
      "mix.exs": PHOENIX_BANDIT_MIX,
      "lib/demo_app/application.ex": `defmodule DemoApp.Application do
  def start(_type, _args) do
    children = [DemoApp.Repo, {Ecto.Migrator, repos: [DemoApp.Repo]}]
    Supervisor.start_link(children, strategy: :one_for_one)
  end
end
`,
    });

    const signals = await detectElixirRuntime(root);
    expect(signals.migrationsAtStartup).toBe(true);
    expect(signals.releaseModule).toBeUndefined();
  });

  it("resolves version precedence: .elixir-version > .tool-versions > mise.toml > mix.exs", async () => {
    const root1 = await tree({
      "mix.exs": PHOENIX_BANDIT_MIX,
      ".elixir-version": "1.19.1\n",
      ".erlang-version": "28.0\n",
      ".tool-versions": "erlang 27.2\nelixir 1.18.2-otp-27\n",
    });
    const s1 = await detectElixirRuntime(root1);
    expect(s1.elixir).toEqual({
      version: "1.19.1",
      minor: "1.19",
      from: ".elixir-version",
      file: ".elixir-version",
    });
    expect(s1.otp).toEqual({
      version: "28.0",
      major: "28",
      from: ".erlang-version",
      file: ".erlang-version",
    });

    const root2 = await tree({
      "mix.exs": PHOENIX_BANDIT_MIX,
      ".tool-versions": "elixir 1.18.2-otp-27\n",
    });
    const s2 = await detectElixirRuntime(root2);
    expect(s2.elixir).toEqual({
      version: "1.18.2",
      minor: "1.18",
      from: ".tool-versions",
      file: ".tool-versions",
    });
    expect(s2.otp).toEqual({
      version: "27",
      major: "27",
      from: ".tool-versions",
      file: ".tool-versions",
    });

    const root3 = await tree({
      "mix.exs": PHOENIX_BANDIT_MIX,
      "mise.toml": '[tools]\nelixir = "1.17.3-otp-26"\n',
    });
    const s3 = await detectElixirRuntime(root3);
    expect(s3.elixir).toEqual({
      version: "1.17.3",
      minor: "1.17",
      from: "mise.toml",
      file: "mise.toml",
    });
    expect(s3.otp).toEqual({
      version: "26",
      major: "26",
      from: "mise.toml",
      file: "mise.toml",
    });
  });

  it("ignores dev/test-only deps when computing prod signals", async () => {
    const root = await tree({
      "mix.exs": `defmodule DevOnly.MixProject do
  use Mix.Project
  def project, do: [app: :dev_only, elixir: "~> 1.18", deps: deps()]
  defp deps do
    [
      {:plug_cowboy, "~> 2.7"},
      {:oban, "~> 2.18", only: :test},
      {:phoenix_live_view, "~> 1.0", only: [:dev, :test]}
    ]
  end
end
`,
      "mix.lock": `%{\n  "oban": {:hex, :oban, "2.18.0", "a", [:mix], [], "hexpm", "b"},\n  "phoenix_live_view": {:hex, :phoenix_live_view, "1.0.0", "a", [:mix], [], "hexpm", "b"}\n}\n`,
    });

    const signals = await detectElixirRuntime(root);
    expect(signals.oban).toBe(false);
    expect(signals.liveView).toBe(false);
    expect(signals.httpServer).toBe("plug_cowboy");
  });

  it("integrates with detectProject() for Phoenix apps (language, framework, port, services, releaseCommand, runtimeVersions)", async () => {
    const root = await tree({
      "mix.exs": PHOENIX_BANDIT_MIX,
      "mix.lock": PHOENIX_LOCK,
      ".tool-versions": "erlang 27.2\nelixir 1.18.2-otp-27\n",
      "lib/demo_app/release.ex": RELEASE_EX,
      "priv/repo/migrations/20260101000000_create_users.exs": "",
    });

    const facts = await detectProject(root);
    expect(facts.languages).toEqual(["elixir"]);
    expect(facts.frameworks).toEqual([{ name: "phoenix", version: "~> 1.7.14", path: "." }]);
    expect(facts.appKind).toBe("fullstack");
    expect(facts.port).toBe(4000);
    expect(facts.runtimeVersions.elixir).toBe("1.18.2");
    expect(facts.build.releaseCommand).toBe('bin/demo_app eval "DemoApp.Release.migrate"');
    // Oban runs on Postgres (not a separate queue broker), so services only include postgres + websocket.
    expect(facts.services.map((s) => s.kind)).toEqual(["postgres", "websocket"]);
  });
});

describe("parseMixLock and splitElixirOtpVersion", () => {
  it("extracts package names from mix.lock", () => {
    expect([...parseMixLock(PHOENIX_LOCK)].sort()).toEqual([
      "bandit",
      "ecto_sql",
      "esbuild",
      "oban",
      "phoenix",
      "phoenix_live_view",
      "postgrex",
      "tailwind",
    ]);
  });

  it("splits asdf/mise elixir-otp version strings", () => {
    expect(splitElixirOtpVersion("1.18.2-otp-27")).toEqual({ elixir: "1.18.2", otp: "27" });
    expect(splitElixirOtpVersion("1.18.2")).toEqual({ elixir: "1.18.2" });
  });
});
