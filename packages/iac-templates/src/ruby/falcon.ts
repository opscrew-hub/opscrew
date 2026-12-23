/**
 * Feature 085's Falcon image (T8505): the fiber-based server (`falcon`), which serves many slow
 * requests in few processes, on the shared Ruby image (`rubyRuntimeDockerfile`'s `web`).
 *
 * Falcon starts as `falcon host` with OpsCrew's own service file ({@link falconServiceFile}), the
 * way its deployment guide gives for production (`falcon serve` is "not designed for deployment").
 * The service serves the app's `config.ru` over HTTP/1.1, which kamal-proxy speaks, with the
 * sizer's worker processes; the app's own `falcon.rb` is not read. A Rails app is loaded once,
 * before the workers fork, so they share its memory; Falcon's gem sets Rails' isolation level to
 * fibers.
 *
 * On SIGTERM each worker stops accepting and finishes the requests in flight, and Falcon's main
 * process kills a worker still busy after the drain (`ASYNC_CONTAINER_GRACEFUL_STOP`, 10 seconds
 * when unset). The build stops, saying what to change, when the app's `Gemfile.lock` lacks Falcon
 * or has a gem too old for that ({@link RubyWebServer}'s `gems`).
 */
import type { RubyFramework } from "@opscrew/plan-schema";
import { TARGET_TIMEOUT_SECONDS } from "../workflow/kamal-proxy";
import type { RubyWebServer } from "./dockerfile";

/** Where the image keeps the service file `falcon host` loads. */
export const FALCON_SERVICE_PATH = "/usr/local/lib/opscrew-ruby/falcon.rb";

/**
 * The service file (module comment) of an app of `framework` on `port`. It reads the sizer's
 * `WEB_CONCURRENCY`, and stops Falcon with a plain message when that is not a whole number of at
 * least 1.
 */
export function falconServiceFile(framework: RubyFramework, port: number): string {
  return `# OpsCrew's Falcon service (feature 085): the app's config.ru on the address and workers OpsCrew sets.
require "falcon/environment/rack"

# The sizer's workers, one process each.
workers = ENV.fetch("WEB_CONCURRENCY", "")
unless workers.match?(/\\A[1-9][0-9]{0,8}\\z/)
  abort "opscrew: WEB_CONCURRENCY must be a whole number of at least 1, not #{workers.inspect}; OpsCrew's entrypoint sets it, so remove the value the container is given."
end
# A number here, not in the service below, whose block takes any method call for a setting.
workers = workers.to_i

service "falcon" do
  include Falcon::Environment::Rack

  root "/app"
  count workers
${
  framework === "rails"
    ? `  # Rails, loaded once before the workers fork, so they share its memory.
  preload "/app/config/environment"
`
    : ""
}  # A worker that answers nothing at all is restarted after the ${TARGET_TIMEOUT_SECONDS} seconds kamal-proxy waits for a
  # request, not Falcon's 30, which a long computation in one request can take.
  health_check_timeout ${TARGET_TIMEOUT_SECONDS}

  endpoint do
    Async::HTTP::Endpoint
      .parse("http://0.0.0.0:${port}")
      .with(protocol: Async::HTTP::Protocol::HTTP11, **endpoint_options)
  end
end
`;
}

/** The web server of an app of `framework` on `port` (module comment). */
export function falconWebServer(framework: RubyFramework, port: number): RubyWebServer {
  return {
    title: "Falcon with its workers",
    command: [
      "env",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell variable, not JavaScript.
      "ASYNC_CONTAINER_GRACEFUL_STOP=${OPSCREW_RUBY_DRAIN_SECONDS}",
      "bundle",
      "exec",
      "falcon",
      "host",
      FALCON_SERVICE_PATH,
    ],
    files: [{ path: FALCON_SERVICE_PATH, content: falconServiceFile(framework, port) }],
    // io-endpoint, which async-http needs, depends on the openssl gem, compiled at the install.
    buildPackages: ["libssl-dev"],
    gems: [
      {
        name: "falcon",
        minimum: "0.55.2",
        why: "the service file that sets the address and workers",
      },
      {
        name: "async-container",
        minimum: "0.37.0",
        why: "ASYNC_CONTAINER_GRACEFUL_STOP, the drain OpsCrew sets",
      },
      {
        name: "async-http",
        minimum: "0.94.2",
        why: "finishing the requests in flight when the app stops",
      },
    ],
  };
}
