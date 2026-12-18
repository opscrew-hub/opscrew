/**
 * Feature 085's Puma images (T8504): Puma with its workers (`puma`), and Puma behind Thruster,
 * Rails 8's HTTP proxy, which caches and compresses the responses and serves `X-Sendfile` files
 * (`puma-thruster`), on the shared Ruby image (`rubyRuntimeDockerfile`'s `web`).
 *
 * Puma starts as `bundle exec puma --include=… --plugin=opscrew`, without `--config`, so it reads
 * the app's own `config/puma.rb` (its plugins, hooks and pid file) as it does anywhere. OpsCrew's
 * settings all come from OpsCrew's Puma plugin ({@link pumaPlugin}), which Puma loads at the
 * command line's level, above every config file: the address, the threads, the workers and the
 * drain. They are not command-line flags, because Puma 6.5 to 8.1 drop the first option the
 * command line sets when they give a plugin its settings, and that was `--bind`.
 *
 * Thruster relays SIGTERM to Puma and keeps serving the requests in flight until Puma exits. With
 * its TLS off, as here behind kamal-proxy, it passes on the `X-Forwarded-*` headers it is sent.
 * The build stops, saying what to change, when the app's `Gemfile.lock` lacks a server or has one
 * older than the plugin and those headers need ({@link RubyWebServer}'s `gems`).
 */
import { OpsCrewError } from "@opscrew/core";
import { TARGET_TIMEOUT_SECONDS } from "../workflow/kamal-proxy";
import type { RubyWebServer } from "./dockerfile";

/** The runtimes this module serves. */
export type PumaRuntime = "puma" | "puma-thruster";

/** The folder Puma's `--include` adds to Ruby's load path, where it finds OpsCrew's plugin. */
export const PUMA_PLUGIN_ROOT = "/usr/local/lib/opscrew-ruby";

/** Where the image keeps OpsCrew's Puma plugin: `puma/plugin/<name>.rb`, as Puma looks it up. */
export const PUMA_PLUGIN_PATH = `${PUMA_PLUGIN_ROOT}/puma/plugin/opscrew.rb`;

/**
 * The port Puma listens on, on loopback only, behind Thruster, which takes the app's port. Not
 * Thruster's default 3000, which is a Rails app's own port.
 */
export const RUBY_THRUSTER_TARGET_PORT = 3001;

/**
 * How much longer than the drain Puma's master gives a worker to stop
 * (`worker_shutdown_timeout`), so the worker's own forced shutdown (`force_shutdown_after`, the
 * drain) runs before the master kills it. Shorter than the stop grace's buffer
 * (`RUBY_STOP_BUFFER_SECONDS`), so the master stops before Docker kills the container.
 */
export const PUMA_WORKER_STOP_EXTRA_SECONDS = 5;

/**
 * Thruster's response cache: 16 MiB, not its default 64 MiB. The worker sizer's memory budget
 * leaves it out, so it stays small.
 */
export const RUBY_THRUSTER_CACHE_BYTES = 16 * 1024 * 1024;

/** The address Puma takes: every address, or loopback only behind Thruster. */
export type PumaHost = "0.0.0.0" | "127.0.0.1";

/**
 * OpsCrew's Puma plugin (module comment), binding `host`:`port`. Puma calls a plugin's `config`
 * with the configuration of the level that loaded it, the command line's for `--plugin`, so these
 * settings win over the app's `config/puma.rb`. It reads the image's threads (`RAILS_MAX_THREADS`),
 * the sizer's `WEB_CONCURRENCY` and the drain, which the entrypoint checks before it starts Puma,
 * and stops Puma with a plain message when one is not a whole number of at least 1.
 */
export function pumaPlugin(host: PumaHost, port: number): string {
  return `# OpsCrew's Puma plugin (feature 085): the address, threads, workers and drain OpsCrew sets.
# Loaded with --plugin, so they win over config/puma.rb. They are not command-line flags: Puma 6.5
# to 8.1 drop the first option the command line sets when they give a plugin its settings.
require "puma/plugin"

Puma::Plugin.create do
  def config(dsl)
    # Only the address OpsCrew gives Puma, whatever config/puma.rb binds.
    dsl.clear_binds!
    dsl.bind("tcp://${host}:${port}")
    # The image's threads, as both the least and the most.
    threads = opscrew_count("RAILS_MAX_THREADS")
    dsl.threads(threads, threads)
    # The sizer's workers; one runs in single mode, without a master process to manage it.
    workers = opscrew_count("WEB_CONCURRENCY")
    dsl.workers(workers > 1 ? workers : 0)
    # The drain: how long each request gets to finish after SIGTERM. A worker gets
    # ${PUMA_WORKER_STOP_EXTRA_SECONDS} seconds more, so its own forced shutdown runs before the master kills it.
    drain = opscrew_count("OPSCREW_RUBY_DRAIN_SECONDS")
    dsl.force_shutdown_after(drain)
    dsl.worker_shutdown_timeout(drain + ${PUMA_WORKER_STOP_EXTRA_SECONDS})
    # Exit 0 once the requests in flight have finished, not with SIGTERM's status.
    dsl.raise_exception_on_sigterm(false)
  end

  # The whole number of at least 1 in the variable \`name\`, or a stop that says so.
  def opscrew_count(name)
    value = ENV.fetch(name, "")
    unless value.match?(/\\A[1-9][0-9]{0,8}\\z/)
      abort "opscrew: #{name} must be a whole number of at least 1, not #{value.inspect}; OpsCrew's image and entrypoint set it, so remove the value the container is given."
    end
    Integer(value, 10)
  end
end
`;
}

/** The command line every Puma here starts with: only OpsCrew's plugin, from its folder. */
const PUMA = ["puma", `--include=${PUMA_PLUGIN_ROOT}`, "--plugin=opscrew"];

/** Puma's release with `--plugin` (6.5.0), which loads OpsCrew's settings. */
const PUMA_GEM = {
  name: "puma",
  minimum: "6.5.0",
  why: "the --plugin option, which loads the address, threads, workers and drain OpsCrew sets",
};

/** Thruster's release that keeps the `X-Forwarded-*` headers it is sent (0.1.7). */
const THRUSTER_GEM = {
  name: "thruster",
  minimum: "0.1.7",
  why: "keeping the X-Forwarded-* headers kamal-proxy sets",
};

/**
 * The web server of `runtime` (module comment) for an app on `port`.
 * @throws OpsCrewError `INVALID_INPUT` for Thruster on the port Puma takes behind it
 * ({@link RUBY_THRUSTER_TARGET_PORT}).
 */
export function pumaWebServer(runtime: PumaRuntime, port: number): RubyWebServer {
  if (runtime === "puma") {
    return {
      title: "Puma",
      command: ["bundle", "exec", ...PUMA],
      env: {},
      files: [{ path: PUMA_PLUGIN_PATH, content: pumaPlugin("0.0.0.0", port) }],
      gems: [PUMA_GEM],
    };
  }
  if (port === RUBY_THRUSTER_TARGET_PORT) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Puma listens on port ${RUBY_THRUSTER_TARGET_PORT} behind Thruster, so the app can't take that port with rubyRuntime "puma-thruster".`,
      { hint: "Give the app another port (app.port in opscrew/plan.yaml), such as 3000." },
    );
  }
  return {
    title: "Puma behind Thruster",
    command: ["bundle", "exec", "thrust", ...PUMA],
    // Thruster's prefixed names win over the unprefixed ones an app may use for itself. It reads
    // and writes a request for as long as kamal-proxy waits for one (its defaults are 30 seconds),
    // and caches less than its default.
    env: {
      THRUSTER_HTTP_PORT: String(port),
      THRUSTER_TARGET_PORT: String(RUBY_THRUSTER_TARGET_PORT),
      THRUSTER_HTTP_READ_TIMEOUT: String(TARGET_TIMEOUT_SECONDS),
      THRUSTER_HTTP_WRITE_TIMEOUT: String(TARGET_TIMEOUT_SECONDS),
      THRUSTER_CACHE_SIZE: String(RUBY_THRUSTER_CACHE_BYTES),
    },
    files: [
      { path: PUMA_PLUGIN_PATH, content: pumaPlugin("127.0.0.1", RUBY_THRUSTER_TARGET_PORT) },
    ],
    gems: [PUMA_GEM, THRUSTER_GEM],
  };
}
