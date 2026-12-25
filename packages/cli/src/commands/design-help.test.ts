import { JS_SET_FIELDS, PYTHON_SET_FIELDS, RUBY_SET_FIELDS } from "@opscrew/agents";
import {
  setEnabledJsRuntimesForTests,
  setEnabledPythonRuntimesForTests,
  setEnabledRubyRuntimesForTests,
} from "@opscrew/plan-schema/testing";
import { afterEach, describe, expect, it } from "vitest";
import { createProgram } from "../program";
import { createTestContext } from "../test-context";

/** The help text of `opscrew design --set`. */
function setHelp(): string | undefined {
  const design = createProgram(createTestContext()).commands.find((c) => c.name() === "design");
  return design?.options.find((option) => option.long === "--set")?.description;
}

describe("opscrew design --set's help", () => {
  let restore: (() => void) | undefined;
  afterEach(() => {
    restore?.();
    restore = undefined;
  });

  it("names every Python build setting design takes, with a runtime of this release", () => {
    expect(PYTHON_SET_FIELDS).toEqual(["pythonRuntime", "pythonWorkers"]);
    const help = setHelp();
    expect(help).toContain(
      "a Python app's build (build.<setting>=<value>, for build.pythonRuntime, build.pythonWorkers; e.g. build.pythonRuntime=gunicorn)",
    );
    expect(help).not.toContain("once a Python runtime is available");
  });

  it("takes its example from the release gate's first runtime", () => {
    restore = setEnabledPythonRuntimesForTests(["uvicorn", "granian"]);
    expect(setHelp()).toContain(
      "a Python app's build (build.<setting>=<value>, for build.pythonRuntime, build.pythonWorkers; e.g. build.pythonRuntime=uvicorn)",
    );
  });

  it("gives no example design would refuse when a release takes no Python runtime", () => {
    restore = setEnabledPythonRuntimesForTests([]);
    const help = setHelp();
    expect(help).toContain(
      "a Python app's build (build.<setting>=<value>, for build.pythonRuntime, build.pythonWorkers, once a Python runtime is available: this release takes none yet)",
    );
    expect(help).not.toContain("build.pythonRuntime=");
  });

  it("names the Ruby build settings, with a runtime of this release, and no example without one (085)", () => {
    expect(RUBY_SET_FIELDS).toEqual(["rubyRuntime", "rubyWorkers", "rubyThreads"]);
    const fields =
      "a Ruby app's build (build.<setting>=<value>, for build.rubyRuntime, build.rubyWorkers, build.rubyThreads";
    expect(setHelp()).toContain(`${fields}; e.g. build.rubyRuntime=puma)`);
    restore = setEnabledRubyRuntimesForTests([]);
    expect(setHelp()).toContain(
      `${fields}, once a Ruby runtime is available: this release takes none yet)`,
    );
    restore();
    restore = setEnabledRubyRuntimesForTests(["falcon"]);
    expect(setHelp()).toContain(`${fields}; e.g. build.rubyRuntime=falcon)`);
  });

  it("names the JavaScript build setting, with a runtime of this release, and no example without one (086)", () => {
    expect(JS_SET_FIELDS).toEqual(["jsRuntime"]);
    const fields = "a JavaScript app's build (build.<setting>=<value>, for build.jsRuntime";
    expect(setHelp()).toContain(`${fields}; e.g. build.jsRuntime=node)`);
    restore = setEnabledJsRuntimesForTests([]);
    expect(setHelp()).toContain(
      `${fields}, once a JavaScript runtime is available: this release takes none yet)`,
    );
    restore();
    restore = setEnabledJsRuntimesForTests(["bun"]);
    expect(setHelp()).toContain(`${fields}; e.g. build.jsRuntime=bun)`);
  });

  it("names the PHP build settings too, beside the Python ones (083 and 084)", () => {
    const help = setHelp();
    expect(help).toContain("a PHP app's build (build.<setting>=<value>, for build.phpRuntime,");
    expect(help).toContain("e.g. build.phpRuntime=php-fpm), a Python app's build");
  });

  it("gives the registry's example only for the hosts that take one, also in env add (#594)", () => {
    const example = "Azure DevOps or Bitbucket: cicd.registryHost=ghcr.io/acme";
    expect(setHelp()).toContain(example);
    const env = createProgram(createTestContext()).commands.find((c) => c.name() === "env");
    const add = env?.commands.find((c) => c.name() === "add");
    expect(add?.options.find((option) => option.long === "--set")?.description).toContain(example);
  });

  it("still names the managed-cloud components, and that the flag repeats", () => {
    const help = setHelp();
    expect(help).toContain("a managed-cloud component (e.g. compute.service=ec2-compose)");
    expect(help).toContain("repeatable");
  });
});
