import { PYTHON_SET_FIELDS } from "@opscrew/agents";
import { describe, expect, it } from "vitest";
import { createProgram } from "../program";
import { createTestContext } from "../test-context";

/** The help text of `opscrew design --set`. */
function setHelp(): string | undefined {
  const design = createProgram(createTestContext()).commands.find((c) => c.name() === "design");
  return design?.options.find((option) => option.long === "--set")?.description;
}

describe("opscrew design --set's help", () => {
  it("names every Python build setting design takes, with an example", () => {
    const help = setHelp();
    expect(PYTHON_SET_FIELDS).toEqual(["pythonRuntime", "pythonWorkers"]);
    expect(help).toContain(
      "a Python app's build (build.<setting>=<value>, for build.pythonRuntime, build.pythonWorkers; e.g. build.pythonRuntime=uvicorn)",
    );
  });

  it("still names the managed-cloud components, and that the flag repeats", () => {
    const help = setHelp();
    expect(help).toContain("a managed-cloud component (e.g. compute.service=ec2-compose)");
    expect(help).toContain("repeatable");
  });
});
