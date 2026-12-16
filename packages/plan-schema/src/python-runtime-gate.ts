/**
 * Feature 084's release gate: the Python runtimes this release takes in `app.build.pythonRuntime`.
 * A runtime joins it once its smoke tests pass on native amd64 and arm64 runners; enabling one is
 * only a change to this list. None has passed yet, so every `pythonRuntime` is refused and a
 * Python app builds as it did before feature 084.
 */
import type { PythonRuntime } from "./python-runtime";

/** The `PYTHON_RUNTIMES` this release takes, in that list's order. */
export const ENABLED_PYTHON_RUNTIMES: readonly PythonRuntime[] = [];
