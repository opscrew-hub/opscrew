/**
 * Feature 084's release gate: the Python runtimes this release takes in `app.build.pythonRuntime`.
 * A runtime joins it once its smoke tests pass on native amd64 and arm64 runners; enabling one is
 * only a change to this list. None has passed yet, so every `pythonRuntime` is refused and a
 * Python app builds as it did before feature 084.
 */
import type { PythonRuntime } from "./python-runtime";

const enabled: PythonRuntime[] = [];

/** The `PYTHON_RUNTIMES` this release takes, in that list's order. */
export const ENABLED_PYTHON_RUNTIMES: readonly PythonRuntime[] = enabled;

/**
 * For tests only: makes `runtimes` the gate, so a test checks the rules as they run once a runtime
 * is enabled, and returns a function that puts the gate back as it was. Never call it from
 * production code: the gate is the release's.
 */
export function setEnabledPythonRuntimesForTests(runtimes: readonly PythonRuntime[]): () => void {
  const before = [...enabled];
  enabled.splice(0, enabled.length, ...runtimes);
  return () => {
    enabled.splice(0, enabled.length, ...before);
  };
}
