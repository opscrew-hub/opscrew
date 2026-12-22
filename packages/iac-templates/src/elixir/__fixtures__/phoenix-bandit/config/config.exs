import Config

config :demo_phoenix, DemoPhoenixWeb.Endpoint,
  adapter: Bandit.PhoenixAdapter,
  url: [host: "localhost"],
  render_errors: [formats: [json: DemoPhoenixWeb.ErrorJSON], layout: false]

config :phoenix, :json_library, Jason
