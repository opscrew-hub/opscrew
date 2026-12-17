import { afterEach, describe, expect, it } from "vitest";
import { PYTHON_RUNTIMES, PythonRuntimeSchema } from "./python-runtime";
import { ENABLED_PYTHON_RUNTIMES, setEnabledPythonRuntimesForTests } from "./python-runtime-gate";

describe("the Python release gate", () => {
  it("is every runtime, in PYTHON_RUNTIMES' order, each of which the schema takes", () => {
    expect(ENABLED_PYTHON_RUNTIMES).toEqual([...PYTHON_RUNTIMES]);
    for (const runtime of PYTHON_RUNTIMES) {
      expect(PythonRuntimeSchema.safeParse(runtime).success, runtime).toBe(true);
    }
  });
});

describe("the Python release gate's test seam", () => {
  let restore: (() => void) | undefined;
  afterEach(() => {
    restore?.();
    restore = undefined;
  });

  it("lets a test enable runtimes, which the schema then takes, and puts the gate back", () => {
    const before = [...ENABLED_PYTHON_RUNTIMES];
    expect(PythonRuntimeSchema.safeParse("daphne").success).toBe(true);
    restore = setEnabledPythonRuntimesForTests(["uvicorn", "granian"]);
    expect(ENABLED_PYTHON_RUNTIMES).toEqual(["uvicorn", "granian"]);
    expect(PythonRuntimeSchema.safeParse("granian").success).toBe(true);
    expect(PythonRuntimeSchema.safeParse("daphne").error?.issues[0]?.message).toBe(
      '"daphne" is not available in this release yet: its smoke tests have not passed on amd64 and arm64; choose one of "uvicorn", "granian"',
    );
    restore();
    restore = undefined;
    expect(ENABLED_PYTHON_RUNTIMES).toEqual(before);
    expect(PythonRuntimeSchema.safeParse("daphne").success).toBe(true);
  });

  it("takes every runtime, and none", () => {
    restore = setEnabledPythonRuntimesForTests(PYTHON_RUNTIMES);
    for (const runtime of PYTHON_RUNTIMES) {
      expect(PythonRuntimeSchema.safeParse(runtime).success, runtime).toBe(true);
    }
    restore();
    restore = setEnabledPythonRuntimesForTests([]);
    expect(PythonRuntimeSchema.safeParse("gunicorn").success).toBe(false);
  });
});

describe("where the seam is exported", () => {
  it("is on the testing subpath, never on the package root", async () => {
    expect(await import("./index")).not.toHaveProperty("setEnabledPythonRuntimesForTests");
    expect((await import("./testing")).setEnabledPythonRuntimesForTests).toBe(
      setEnabledPythonRuntimesForTests,
    );
  });
});
