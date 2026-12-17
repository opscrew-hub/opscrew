/**
 * Feature 085's Puma images (T8504): Puma with its workers (`puma`), and Puma behind Thruster,
 * Rails 8's HTTP proxy, which caches and compresses the responses and serves `X-Sendfile` files
 * (`puma-thruster`), on the shared Ruby image (`rubyRuntimeDockerfile`'s `web`).
 *
 * Puma starts as `bundle exec puma` without `--config`, so it reads the app's own
 * `config/puma.rb` (its plugins, hooks and pid file) as it does anywhere, and OpsCrew's settings
 * come from the command line, which Puma puts above every config file:
 * - the bind: the app's port on every address; behind Thruster, Puma takes
 *   {@link RUBY_THRUSTER_TARGET_PORT} on loopback only, and Thruster the app's port;
 * - the threads, `RAILS_MAX_THREADS` (the image's: `rubyThreads`, else Rails' default), as both the
 *   least and the most;
 * - OpsCrew's Puma plugin ({@link PUMA_PLUGIN}), for what has no flag of its own: the workers,
 *   `WEB_CONCURRENCY` from the sizer, with one worker in single mode (a cluster of one adds a
 *   master process for nothing); the drain, `OPSCREW_RUBY_DRAIN_SECONDS`, as the time a worker
 *   (`worker_shutdown_timeout`) and each request (`force_shutdown_after`) get to finish after
 *   SIGTERM; and exit status 0 once they have, instead of SIGTERM's 143.
 *
 * Thruster relays SIGTERM to Puma and keeps serving the requests in flight until Puma exits. With
 * its TLS off, as here behind kamal-proxy, it passes on the `X-Forwarded-*` headers it is sent.
 * The build stops, saying what to change, when the app's `Gemfile.lock` lacks a server or has one
 * older than these flags need ({@link RubyWebServer}'s `gems`).
 */
import { OpsCrewError } from "@opscrew/core";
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
 * OpsCrew's Puma plugin (module comment). Puma calls a plugin's `config` with the configuration of
 * the level that loaded it, the command line's for `--plugin`, so these settings win over the
 * app's `config/puma.rb`. It reads only the sizer's `WEB_CONCURRENCY` and the drain, both of which
 * the entrypoint checks before it starts Puma.
 */
export const PUMA_PLUGIN = `# OpsCrew's Puma plugin (feature 085): the settings Puma has no command-line flag for, from the
# environment OpsCrew's entrypoint checks. Loaded with --plugin, so they win over config/puma.rb.
require "puma/plugin"

Puma::Plugin.create do
  def config(dsl)
    # The sizer's workers; one runs in single mode, without a master process to manage it.
    workers = Integer(ENV.fetch("WEB_CONCURRENCY"), 10)
    dsl.workers(workers > 1 ? workers : 0)
    # The drain: how long a worker, and each request, gets to finish after SIGTERM.
    drain = Integer(ENV.fetch("OPSCREW_RUBY_DRAIN_SECONDS"), 10)
    dsl.worker_shutdown_timeout(drain)
    dsl.force_shutdown_after(drain)
    # Exit 0 once the requests in flight have finished, not with SIGTERM's status.
    dsl.raise_exception_on_sigterm(false)
  end
end
`;

/** The command-line words every Puma here starts with: OpsCrew's plugin, from its folder. */
const PLUGIN_FLAGS = [`--include=${PUMA_PLUGIN_ROOT}`, "--plugin=opscrew"];

// biome-ignore lint/suspicious/noTemplateCurlyInString: a variable the entrypoint expands.
const THREADS = "--threads=${RAILS_MAX_THREADS}:${RAILS_MAX_THREADS}";

/** Puma's release with `--plugin` (6.5.0), which loads OpsCrew's settings. */
const PUMA_GEM = {
  name: "puma",
  minimum: "6.5.0",
  why: "the --plugin option, which loads the workers and the drain OpsCrew sets",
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
  const files = [{ path: PUMA_PLUGIN_PATH, content: PUMA_PLUGIN }];
  if (runtime === "puma") {
    return {
      title: "Puma",
      command: ["bundle", "exec", "puma", ...PLUGIN_FLAGS, `--bind=tcp://0.0.0.0:${port}`, THREADS],
      env: {},
      files,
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
    command: [
      "bundle",
      "exec",
      "thrust",
      "puma",
      ...PLUGIN_FLAGS,
      `--bind=tcp://127.0.0.1:${RUBY_THRUSTER_TARGET_PORT}`,
      THREADS,
    ],
    // Thruster's prefixed names win over the unprefixed ones an app may use for itself.
    env: {
      THRUSTER_HTTP_PORT: String(port),
      THRUSTER_TARGET_PORT: String(RUBY_THRUSTER_TARGET_PORT),
    },
    files,
    gems: [PUMA_GEM, THRUSTER_GEM],
  };
}
