defmodule DemoPhoenixWeb.Endpoint do
  use Phoenix.Endpoint, otp_app: :demo_phoenix

  plug Plug.Static,
    at: "/assets",
    from: {:demo_phoenix, "priv/static"},
    gzip: false

  plug DemoPhoenixWeb.Router
end
