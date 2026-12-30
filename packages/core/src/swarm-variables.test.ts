import { describe, expect, it } from "vitest";
import { requireSwarmVariableNames } from "./swarm-variables";

describe("requireSwarmVariableNames", () => {
  it("refuses what the deploy's shell or the Docker CLI reads as its own, in any case", () => {
    for (const name of [
      "PATH",
      "STACK_NAME",
      "https_proxy",
      "HTTPS_PROXY",
      "DOCKER_HOST",
      "DOCKER_CONFIG",
      "LD_PRELOAD",
      "HOME",
    ]) {
      expect(() => requireSwarmVariableNames(["DATABASE_URL", name]), name).toThrow(
        expect.objectContaining({
          code: "INVALID_INPUT",
          message: expect.stringContaining(`uses the variable ${name},`),
          hint: expect.stringContaining(`Rename ${name} in the app`),
        }),
      );
    }
    expect(() => requireSwarmVariableNames(["PATH", "IFS", "PATH"])).toThrow(
      /variables PATH, IFS,/,
    );
  });

  it("allows names that only look like one", () => {
    expect(() =>
      requireSwarmVariableNames(["DATABASE_URL", "APP_PATH", "MY_DOCKER_HOST", "STACK", "P"]),
    ).not.toThrow();
  });
});
