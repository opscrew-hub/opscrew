/**
 * Feature 085's release gate: the Ruby runtimes this release takes in `app.build.rubyRuntime`. A
 * runtime joins it once its smoke tests pass on native amd64 and arm64 runners; enabling one is
 * only a change to this list. Every runtime passed on both architectures (2026-12-23), so all of
 * `RUBY_RUNTIMES` are in it. A plan without `rubyRuntime` still builds as it did before feature 085.
 */
import type { RubyRuntime } from "./ruby-runtime";

// Written out, not read from `RUBY_RUNTIMES`: ruby-runtime.ts imports this file.
const enabled: RubyRuntime[] = ["puma", "puma-thruster", "falcon"];

/** The `RUBY_RUNTIMES` this release takes, in that list's order. */
export const ENABLED_RUBY_RUNTIMES: readonly RubyRuntime[] = enabled;

/**
 * For tests only: makes `runtimes` the gate, so a test checks the rules under another gate (an
 * empty one, or a subset), and returns a function that puts the gate back as it was. Never call
 * it from production code: the gate is the release's.
 */
export function setEnabledRubyRuntimesForTests(runtimes: readonly RubyRuntime[]): () => void {
  const before = [...enabled];
  enabled.splice(0, enabled.length, ...runtimes);
  return () => {
    enabled.splice(0, enabled.length, ...before);
  };
}
