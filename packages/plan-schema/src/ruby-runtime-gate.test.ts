import { afterEach, describe, expect, it } from "vitest";
import { RUBY_RUNTIMES, RubyRuntimeSchema } from "./ruby-runtime";
import { ENABLED_RUBY_RUNTIMES, setEnabledRubyRuntimesForTests } from "./ruby-runtime-gate";

describe("the Ruby release gate", () => {
  it("is every runtime, in RUBY_RUNTIMES' order, each of which the schema takes", () => {
    expect(ENABLED_RUBY_RUNTIMES).toEqual([...RUBY_RUNTIMES]);
    for (const runtime of RUBY_RUNTIMES) {
      expect(RubyRuntimeSchema.safeParse(runtime).success, runtime).toBe(true);
    }
  });
});

describe("the Ruby release gate's test seam", () => {
  let restore: (() => void) | undefined;
  afterEach(() => {
    restore?.();
    restore = undefined;
  });

  it("lets a test enable runtimes, which the schema then takes, and puts the gate back", () => {
    restore = setEnabledRubyRuntimesForTests(["puma", "falcon"]);
    expect(ENABLED_RUBY_RUNTIMES).toEqual(["puma", "falcon"]);
    expect(RubyRuntimeSchema.safeParse("falcon").success).toBe(true);
    expect(RubyRuntimeSchema.safeParse("puma-thruster").error?.issues[0]?.message).toBe(
      '"puma-thruster" is not available in this release yet: its smoke tests have not passed on amd64 and arm64; choose one of "puma", "falcon"',
    );
    expect(RubyRuntimeSchema.safeParse("unicorn").error?.issues[0]?.message).toBe(
      'must be one of "puma", "falcon"',
    );
    restore();
    restore = undefined;
    expect(ENABLED_RUBY_RUNTIMES).toEqual([...RUBY_RUNTIMES]);
    expect(RubyRuntimeSchema.safeParse("puma-thruster").success).toBe(true);
  });

  it("takes every runtime, and none", () => {
    restore = setEnabledRubyRuntimesForTests(RUBY_RUNTIMES);
    for (const runtime of RUBY_RUNTIMES) {
      expect(RubyRuntimeSchema.safeParse(runtime).success, runtime).toBe(true);
    }
    restore();
    restore = setEnabledRubyRuntimesForTests([]);
    expect(RubyRuntimeSchema.safeParse("puma").success).toBe(false);
  });
});

describe("where the seam is exported", () => {
  it("is on the testing subpath, never on the package root", async () => {
    expect(await import("./index")).not.toHaveProperty("setEnabledRubyRuntimesForTests");
    expect((await import("./testing")).setEnabledRubyRuntimesForTests).toBe(
      setEnabledRubyRuntimesForTests,
    );
    // It loads the whole package twice, which takes seconds on a busy computer.
  }, 30_000);
});
