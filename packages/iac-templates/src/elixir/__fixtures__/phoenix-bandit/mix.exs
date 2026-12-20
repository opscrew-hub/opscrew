defmodule DemoPhoenix.MixProject do
  use Mix.Project

  def project do
    [
      app: :demo_phoenix,
      version: "0.1.0",
      elixir: "~> 1.18",
      start_permanent: Mix.env() == :prod,
      aliases: aliases(),
      deps: deps()
    ]
  end

  def application do
    [
      mod: {DemoPhoenix.Application, []},
      extra_applications: [:logger, :runtime_tools]
    ]
  end

  defp deps do
    [
      {:phoenix, "~> 1.7.14"},
      {:bandit, "~> 1.5"},
      {:ecto_sql, "~> 3.12"},
      {:jason, "~> 1.4"}
    ]
  end

  defp aliases do
    [
      "assets.deploy": [&build_assets/1]
    ]
  end

  defp build_assets(_args) do
    File.mkdir_p!("priv/static")
    File.write!("priv/static/app.css", "body { color: #111; }\n")
  end
end
