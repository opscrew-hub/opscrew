/**
 * Feature 086's release gate: the JavaScript runtimes this release takes in `app.build.jsRuntime`.
 * A runtime joins it once its smoke tests pass on native amd64 and arm64 runners; enabling one is
 * only a change to this list. Every runtime passed on both architectures (2026-12-23), so all of
 * `JS_RUNTIMES` are in it. A plan without `jsRuntime` still builds as it did before feature 086.
 */
import type { JsRuntime } from "./js-runtime";

// Written out, not read from `JS_RUNTIMES`: js-runtime.ts imports this file.
const enabled: JsRuntime[] = ["node", "bun", "deno"];

/** The `JS_RUNTIMES` this release takes, in that list's order. */
export const ENABLED_JS_RUNTIMES: readonly JsRuntime[] = enabled;

/**
 * For tests only: makes `runtimes` the gate, so a test checks the rules under another gate (an
 * empty one, or a subset), and returns a function that puts the gate back as it was. Never call
 * it from production code: the gate is the release's.
 */
export function setEnabledJsRuntimesForTests(runtimes: readonly JsRuntime[]): () => void {
  const before = [...enabled];
  enabled.splice(0, enabled.length, ...runtimes);
  return () => {
    enabled.splice(0, enabled.length, ...before);
  };
}
