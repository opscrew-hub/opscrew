defmodule DemoPhoenixWeb.Router do
  use Plug.Router

  plug :match
  plug :dispatch

  get "/up" do
    send_resp(conn, 200, "ok")
  end

  get "/whoami" do
    scheme =
      case get_req_header(conn, "x-forwarded-proto") do
        [proto | _] -> proto
        [] -> Atom.to_string(conn.scheme)
      end

    body =
      Jason.encode!(%{
        adapter: "bandit",
        scheme: scheme,
        release_tmp: System.get_env("RELEASE_TMP"),
        distribution: System.get_env("RELEASE_DISTRIBUTION"),
        epmd_address: System.get_env("ERL_EPMD_ADDRESS"),
        node_alive: Node.alive?()
      })

    conn
    |> put_resp_content_type("application/json")
    |> send_resp(200, body)
  end

  get "/slow" do
    conn = fetch_query_params(conn)
    seconds = conn.query_params |> Map.get("s", "3") |> String.to_integer()
    IO.puts("opscrew_slow_started")
    Process.sleep(seconds * 1000)
    send_resp(conn, 200, "done")
  end

  match _ do
    send_resp(conn, 404, "not found")
  end
end
