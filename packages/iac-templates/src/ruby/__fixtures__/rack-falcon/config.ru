# A plain Rack app on fibers: its health, the scheme it sees, and a request that takes a while
# without blocking the worker (Falcon runs `sleep` on its event loop).
require "json"
require "rack"

run(lambda do |env|
  request = Rack::Request.new(env)
  case request.path_info
  when "/up"
    [200, { "content-type" => "text/plain" }, ["ok"]]
  when "/whoami"
    body = JSON.generate(scheme: request.scheme, pid: Process.pid)
    [200, { "content-type" => "application/json" }, [body]]
  when "/slow"
    sleep Float(request.params.fetch("s", "1"))
    [200, { "content-type" => "text/plain" }, ["done"]]
  else
    [404, { "content-type" => "text/plain" }, ["not found"]]
  end
end)
