import Config

if System.get_env("PHX_SERVER") in ["true", "1"] do
  secret_key_base =
    System.get_env("SECRET_KEY_BASE") ||
      raise """
      environment variable SECRET_KEY_BASE is missing.
      Generate one with `mix phx.gen.secret` or OpsCrew's secret store.
      """

  port = String.to_integer(System.get_env("PORT") || "4000")

  config :demo_phoenix, DemoPhoenixWeb.Endpoint,
    server: true,
    http: [
      ip: {0, 0, 0, 0},
      port: port,
      thousand_island_options: [shutdown_timeout: 15_000]
    ],
    secret_key_base: secret_key_base
end
