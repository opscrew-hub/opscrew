defmodule DemoPhoenix.Release do
  @moduledoc false
  @app :demo_phoenix

  def migrate do
    Application.load(@app)

    unless Code.ensure_loaded?(Ecto.Migrator) do
      raise "Ecto.Migrator is not available in the release"
    end

    release_tmp = System.get_env("RELEASE_TMP") || raise "RELEASE_TMP is not set"
    probe_file = Path.join(release_tmp, "migrate-probe")
    File.mkdir_p!(release_tmp)
    File.write!(probe_file, "ok")
    File.rm!(probe_file)

    IO.puts("DemoPhoenix.Release.migrate ok")
  end
end
