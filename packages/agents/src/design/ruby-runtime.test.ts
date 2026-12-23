// Feature 085 (T8507): the Ruby runtime in design. Every runtime is let through the release gate
// here, whatever the release's own gate holds; one test empties it.
import type { OpsCrewError } from "@opscrew/core";
import type { RubyRuntimeSignals } from "@opscrew/detect";
import { type AppBuild, type DeployPlan, RUBY_RUNTIMES } from "@opscrew/plan-schema";
import { setEnabledRubyRuntimesForTests } from "@opscrew/plan-schema/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { rubyRuntimeDockerfileOf } from "../adapt/build-files";
import { makeFacts } from "../testing";
import {
  designRubyBuild,
  type RubyBuildInput,
  type RubySettings,
  rubyDockerfileWarning,
  rubyPlanWarnings,
  rubySetFlags,
  rubyUnusedTokenWarning,
} from "./ruby-runtime";

let restore: () => void;
beforeEach(() => {
  restore = setEnabledRubyRuntimesForTests(RUBY_RUNTIMES);
});
afterEach(() => restore());

const RAILS = makeFacts({
  name: "shop",
  languages: ["ruby"],
  packageManager: "none",
  port: 3000,
  frameworks: [{ name: "rails", path: "." }],
});
const RACK = makeFacts({ ...RAILS, frameworks: [] });

const RAILS_SIGNALS: RubyRuntimeSignals = {
  servers: ["puma"],
  railsMajor: 8,
  bootsnap: true,
  ruby: { version: "3.4.2", minor: "3.4", from: ".ruby-version", file: ".ruby-version" },
  assetPipelines: ["propshaft"],
  activeStorage: false,
};
const RACK_SIGNALS: RubyRuntimeSignals = {
  servers: ["puma"],
  bootsnap: false,
  assetPipelines: [],
  activeStorage: false,
};

const input = (o: Partial<RubyBuildInput> = {}): RubyBuildInput => ({
  facts: RAILS,
  signals: RAILS_SIGNALS,
  builder: "buildpacks",
  chosen: "auto",
  command: "opscrew design",
  ...o,
});

const recorded = (o: Partial<AppBuild> = {}): AppBuild => ({
  builder: "generated-dockerfile",
  chosen: "auto",
  reason: "The reason.",
  runtime: { language: "ruby", version: "3.4.2" },
  probe: "ruby",
  ...o,
});

const refusal = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    const { message, hint } = error as OpsCrewError;
    return `${message} | ${hint}`;
  }
  throw new Error("Expected a refusal.");
};

describe("rubySetFlags", () => {
  it("reads the three settings, in either place's name, and leaves the other flags", () => {
    expect(
      rubySetFlags([
        "build.rubyRuntime=puma",
        "app.build.rubyWorkers=auto",
        "build.rubyThreads=5",
        "build.phpWorkers=2",
      ]),
    ).toEqual({
      settings: { rubyRuntime: "puma", rubyWorkers: "auto", rubyThreads: 5 },
      rest: ["build.phpWorkers=2"],
    });
    expect(rubySetFlags(undefined)).toEqual({ settings: {}, rest: [] });
  });

  it("refuses another form, another field, no value and a value the plan refuses", () => {
    expect(refusal(() => rubySetFlags(["rubyRuntime=puma"]))).toContain(
      "Write it as --set build.rubyRuntime=<value>.",
    );
    expect(refusal(() => rubySetFlags(["build.rubyYjit=false"]))).toContain(
      "names no Ruby setting opscrew design takes. | Use build.rubyRuntime, build.rubyWorkers and build.rubyThreads",
    );
    expect(refusal(() => rubySetFlags(["build.rubyWorkers="]))).toContain("has no value");
    expect(refusal(() => rubySetFlags(["build.rubyWorkers=33"]))).toContain(
      'takes a whole number from 1 to 32, or "auto"',
    );
    expect(refusal(() => rubySetFlags(["build.rubyThreads=auto"]))).toContain(
      "takes a whole number from 1 to 16.",
    );
    expect(refusal(() => rubySetFlags(["build.rubyRuntime=unicorn"]))).toContain(
      'must be one of "puma", "puma-thruster", "falcon"',
    );
  });
});

describe("designRubyBuild", () => {
  it("moves the build to OpsCrew's Dockerfile and takes the Ruby version the app declares", () => {
    const design = designRubyBuild(
      input({
        set: { rubyRuntime: "puma", rubyWorkers: 2 },
        recorded: recorded({ builder: "buildpacks" }),
      }),
    );
    expect(design.builder).toBe("generated-dockerfile");
    expect(design.settings).toEqual({ rubyRuntime: "puma", rubyWorkers: 2, rubyVersion: "3.4" });
    expect(design.lines).toEqual([
      "The Ruby build changes in opscrew/plan.yaml:",
      "  app.build.builder: buildpacks → generated-dockerfile",
      "  + app.build.rubyRuntime: puma",
      "  + app.build.rubyVersion: 3.4",
      "  + app.build.rubyWorkers: 2",
    ]);
    expect(design.warnings).toEqual([]);
  });

  it("leaves rubyVersion out when the app declares none, or one OpsCrew has no image for", () => {
    const set: RubySettings = { rubyRuntime: "puma" };
    expect(designRubyBuild(input({ facts: RACK, signals: RACK_SIGNALS, set })).settings).toEqual(
      set,
    );
    const old = { ...RAILS_SIGNALS.ruby, version: "3.1.4", minor: "3.1" } as const;
    const signals = { ...RAILS_SIGNALS, ruby: old } as RubyRuntimeSignals;
    expect(designRubyBuild(input({ signals, set })).settings).toEqual(set);
  });

  it("warns about a rubyVersion that isn't the app's, and a server the app doesn't install", () => {
    const { settings, warnings } = designRubyBuild(
      input({ set: { rubyRuntime: "falcon", rubyVersion: "4.0" } }),
    );
    expect(settings.rubyVersion).toBe("4.0");
    expect(warnings).toEqual([
      expect.stringContaining("the app declares Ruby 3.4.2 (.ruby-version)"),
      expect.stringContaining("Add it to the Gemfile (`bundle add falcon`)"),
    ]);
  });

  it("checks the framework against detection", () => {
    const text = refusal(() =>
      designRubyBuild(
        input({ facts: RACK, signals: RACK_SIGNALS, set: { rubyRuntime: "puma-thruster" } }),
      ),
    );
    expect(text).toContain("serves only a Rails app, and this is a Rack app without Rails.");
    expect(text).toContain('Set it to "puma" or "falcon"');
  });

  it("drops the build-time and runtime-env fields on the user's own Dockerfile, with the diff", () => {
    const design = designRubyBuild(
      input({
        builder: "own-dockerfile",
        set: { rubyRuntime: "puma", rubyWorkers: 3 },
        declared: { settings: { rubyYjit: false }, file: "opscrew/declared.yaml" },
        recorded: recorded({ rubyRuntime: "puma", rubyVersion: "3.4", rubyThreads: 5 }),
      }),
    );
    expect(design.builder).toBe("own-dockerfile");
    expect(design.settings).toEqual({ rubyRuntime: "puma" });
    expect(design.lines).toEqual([
      expect.stringContaining("OpsCrew never rewrites it or its entrypoint"),
      "  - app.build.rubyYjit: false (app.build.rubyYjit in opscrew/declared.yaml)",
      "  - app.build.rubyWorkers: 3 (--set build.rubyWorkers)",
      "The Ruby build changes in opscrew/plan.yaml:",
      "  app.build.builder: generated-dockerfile → own-dockerfile",
      "  - app.build.rubyVersion: 3.4",
      "  - app.build.rubyThreads: 5",
    ]);
  });

  it("refuses a builder the user chose, tuning without a runtime, and OpsCrew's Dockerfile without one", () => {
    expect(
      refusal(() =>
        designRubyBuild(
          input({ builder: "railpack", chosen: "user", set: { rubyRuntime: "puma" } }),
        ),
      ),
    ).toContain("Set app.build.builder to generated-dockerfile");
    expect(refusal(() => designRubyBuild(input({ set: { rubyWorkers: 2 } })))).toContain(
      "Set one, such as `opscrew design --set build.rubyRuntime=puma`",
    );
    expect(
      refusal(() => designRubyBuild(input({ builder: "generated-dockerfile", chosen: "user" }))),
    ).toContain("app.build.rubyRuntime is left out");
  });

  it("refuses threads given for Falcon, and drops those plan.yaml kept from Puma", () => {
    const signals: RubyRuntimeSignals = { ...RAILS_SIGNALS, servers: ["falcon", "puma"] };
    expect(
      refusal(() =>
        designRubyBuild(input({ signals, set: { rubyRuntime: "falcon", rubyThreads: 5 } })),
      ),
    ).toContain("with no thread pool");
    const design = designRubyBuild(
      input({
        signals,
        set: { rubyRuntime: "falcon" },
        recorded: recorded({ rubyRuntime: "puma", rubyVersion: "3.4", rubyThreads: 5 }),
      }),
    );
    expect(design.settings).toEqual({ rubyRuntime: "falcon", rubyVersion: "3.4" });
    expect(design.lines).toContain("  - app.build.rubyThreads: 5");
  });

  it("proposes the server the app installs, with the plan diff, and changes nothing", () => {
    const { builder, settings, lines } = designRubyBuild(input());
    expect(builder).toBe("buildpacks");
    expect(settings).toEqual({});
    expect(lines).toEqual([
      expect.stringContaining("run `opscrew design --set build.rubyRuntime=puma`"),
      "  app.build.builder: buildpacks → generated-dockerfile",
      "  + app.build.rubyRuntime: puma",
      "  + app.build.rubyVersion: 3.4",
    ]);
    const proposed = (o: Partial<RubyBuildInput>) =>
      /build\.rubyRuntime=([\w-]+)/.exec(designRubyBuild(input(o)).lines[0] ?? "")?.[1];
    const servers = (...list: RubyRuntimeSignals["servers"]) => ({
      signals: { ...RAILS_SIGNALS, servers: list },
    });
    expect(proposed(servers("puma", "thruster"))).toBe("puma-thruster");
    expect(proposed(servers("falcon", "puma"))).toBe("falcon");
    expect(proposed(servers())).toBeUndefined();
    expect(proposed({ builder: "own-dockerfile" })).toBeUndefined();
    expect(proposed({ builder: "railpack", chosen: "user" })).toBeUndefined();
    // The plan refuses OpsCrew's Dockerfile with a build secret it doesn't mount.
    expect(proposed({ buildSecrets: ["NPM_TOKEN"] })).toBe("puma");
    expect(proposed({ buildSecrets: ["BUNDLE_GEMS__EXAMPLE__COM"] })).toBeUndefined();
  });

  it("proposes and takes nothing while the release gate is empty", () => {
    restore();
    restore = setEnabledRubyRuntimesForTests([]);
    expect(designRubyBuild(input())).toEqual({
      builder: "buildpacks",
      settings: {},
      lines: [],
      warnings: [],
    });
    expect(refusal(() => rubySetFlags(["build.rubyRuntime=puma"]))).toContain(
      "no Ruby runtime is available in this release",
    );
  });
});

describe("rubyPlanWarnings", () => {
  const plan = (env: string[], build: Partial<AppBuild> = {}) =>
    ({
      app: {
        memoryMb: 512,
        build: recorded(build),
        env: env.map((name) => ({ name, secret: true, source: "generated" })),
      },
    }) as unknown as Pick<DeployPlan, "app">;

  it("warns when a Rails app has no SECRET_KEY_BASE in its values", () => {
    const warn = (env: string[], facts = RAILS, signals: RubyRuntimeSignals = RAILS_SIGNALS) =>
      rubyPlanWarnings(plan(env), facts, signals, "opscrew design");
    expect(warn([])).toEqual([expect.stringContaining("no SECRET_KEY_BASE among its values")]);
    expect(warn(["SECRET_KEY_BASE"])).toEqual([]);
    expect(warn([], RACK, RACK_SIGNALS)).toEqual([]);
  });

  it("warns when the workers need more memory than the container has", () => {
    const [warning] = rubyPlanWarnings(
      plan(["SECRET_KEY_BASE"], { rubyRuntime: "puma", rubyWorkers: 8 }),
      RAILS,
      RAILS_SIGNALS,
      "opscrew design",
    );
    expect(warning).toContain("8 Ruby workers");
    expect(warning).toContain("--set build.rubyWorkers=<n>");
  });
});

describe("rubyDockerfileWarning", () => {
  const dockerfile = (settings: RubySettings) =>
    rubyRuntimeDockerfileOf(RAILS, { build: recorded(settings) }, 3000, {
      framework: "rails",
      bootsnap: true,
      assetPipelines: ["propshaft"],
      activeStorage: false,
    });
  const warning = (existing: string, planned: RubySettings) =>
    rubyDockerfileWarning("Dockerfile", existing, dockerfile(planned), "opscrew design");

  it("names each setting the Dockerfile was not written for, and says nothing when they agree", () => {
    const puma = dockerfile({ rubyRuntime: "puma", rubyVersion: "3.4" });
    expect(warning(puma, { rubyRuntime: "puma", rubyVersion: "3.4" })).toBeUndefined();
    const text = warning(puma, {
      rubyRuntime: "puma",
      rubyVersion: "4.0",
      rubyWorkers: 3,
      rubyThreads: 5,
      rubyYjit: false,
      rubyJemalloc: false,
    });
    for (const part of [
      "app.build.rubyVersion (3.4 in the Dockerfile, 4.0 in the plan)",
      "app.build.rubyWorkers (auto in the Dockerfile, 3 in the plan)",
      "app.build.rubyThreads (3 in the Dockerfile, 5 in the plan)",
      "app.build.rubyYjit (true in the Dockerfile, false in the plan)",
      "app.build.rubyJemalloc (true in the Dockerfile, false in the plan)",
    ]) {
      expect(text).toContain(part);
    }
  });

  it("names only the runtime for a Dockerfile that isn't OpsCrew's", () => {
    expect(warning("FROM ruby:3.3\n", { rubyRuntime: "puma" })).toContain(
      "than the plan's: app.build.rubyRuntime (not set in the Dockerfile, puma in the plan).",
    );
  });

  it("names the npm token's mount when only one of them has it, and a token nothing uses", () => {
    const facts = makeFacts({ ...RAILS, packageManager: "npm" });
    const token = [
      { name: "NPM_TOKEN", secret: true, source: "user" as const, buildSecret: true },
    ] as DeployPlan["app"]["env"];
    const write = (env: DeployPlan["app"]["env"], from = facts) =>
      rubyRuntimeDockerfileOf(
        from,
        { build: recorded({ rubyRuntime: "puma", rubyVersion: "3.4" }), env },
        3000,
        {
          framework: "rails",
          bootsnap: true,
          assetPipelines: ["jsbundling"],
          activeStorage: false,
        },
      );
    const compare = (existing: string, planned: string) =>
      rubyDockerfileWarning("Dockerfile", existing, planned, "opscrew design");
    expect(compare(write([]), write(token))).toContain(
      "NPM_TOKEN (not given to the install step in the Dockerfile, marked in the plan)",
    );
    expect(compare(write(token), write([]))).toContain("NPM_TOKEN (given to the install step");
    expect(compare(write(token), write(token))).toBeUndefined();
    expect(rubyUnusedTokenWarning({ env: token }, write(token))).toBeUndefined();
    expect(rubyUnusedTokenWarning({ env: [] }, write([]))).toBeUndefined();
    expect(rubyUnusedTokenWarning({ env: token }, dockerfile({ rubyRuntime: "puma" }))).toContain(
      "nothing would use it",
    );
  });
});
