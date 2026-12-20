defmodule DemoPlug.Application do
  @moduledoc false
  use Application

  @impl true
  def start(_type, _args) do
    port = String.to_integer(System.get_env("PORT") || "4000")

    children = [
      {Plug.Cowboy,
       scheme: :http,
       plug: DemoPlug.Router,
       options: [
         ip: {0, 0, 0, 0},
         port: port,
         transport_options: [shutdown: 15_000]
       ]}
    ]

    opts = [strategy: :one_for_one, name: DemoPlug.Supervisor]
    Supervisor.start_link(children, opts)
  end
end
