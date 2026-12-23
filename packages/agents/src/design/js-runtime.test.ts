// Feature 086 (T8607): the JavaScript runtime in design. Every runtime is let through the release
// gate here, whatever the release's own gate holds; some tests empty it.
import { OpsCrewError } from "@opscrew/core";
import type { JsRuntimeSignals } from "@opscrew/detect";
import {
  type AppBuild,
  type DeployPlan,
  JS_RUNTIMES,
  type ProjectFacts,
} from "@opscrew/plan-schema";
import { setEnabledJsRuntimesForTests } from "@opscrew/plan-schema/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { jsRuntimeDockerfileOf } from "../adapt/build-files";
import { makeFacts } from "../testing";
import { chooseBuilder } from "./builder";
import { checkJsPlan, jsDockerfileWarning } from "./js-checks";
import {
  designJsBuild,
  type JsBuildInput,
  type JsSettings,
  jsFrameworkOf,
  jsSetFlags,
} from "./js-runtime";

let restore: () => void;
beforeEach(() => {
  restore = setEnabledJsRuntimesForTests(JS_RUNTIMES);
});
afterEach(() => restore());

const app = (o: Partial<ProjectFacts> = {}) =>
  makeFacts({ languages: ["typescript"], frameworks: [], appKind: "api", port: 3000, ...o });
const framework = (name: string) => ({ frameworks: [{ name, path: "." }] });

const NODE = app({ packageManager: "npm", ...framework("express") });
const BUN = app({ packageManager: "bun" });
const DENO = app({ packageManager: "none", appKind: "unknown", build: {} });

const signals = (
  runtime: JsRuntimeSignals["runtime"],
  marker?: JsRuntimeSignals["signals"][number]["marker"],
  o: Partial<JsRuntimeSignals> = {},
): JsRuntimeSignals => ({
  ...(runtime === undefined ? {} : { runtime }),
  signals: marker === undefined ? [] : [{ marker, file: "src/main.ts" }],
  ...o,
});
const ON_NODE = signals("node", "package.json");
const ELYSIA = signals("bun", "elysia");
const OAK = signals("deno", "oak");

const input = (o: Partial<JsBuildInput> = {}): JsBuildInput => ({
  facts: BUN,
  signals: ELYSIA,
  builder: "railpack",
  chosen: "auto",
  needsRuntime: true,
  command: "opscrew design",
  ...o,
});
const deno = (o: Partial<JsBuildInput> = {}) => input({ facts: DENO, signals: OAK, ...o });

const recorded = (o: Partial<AppBuild> = {}): AppBuild => ({
  builder: "generated-dockerfile",
  chosen: "auto",
  reason: "The reason.",
  runtime: { language: "node", version: "24" },
  probe: "node",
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

describe("jsSetFlags", () => {
  it("reads the runtime, in either place's name, and leaves the other flags", () => {
    expect(
      jsSetFlags(["build.jsRuntime=node", "build.phpWorkers=2", "app.build.jsRuntime=bun"]),
    ).toEqual({ settings: { jsRuntime: "bun" }, rest: ["build.phpWorkers=2"] });
    expect(jsSetFlags(["build.javaNativeImage=true"]).settings).toEqual({});
  });

  it("refuses another form, no value, an unknown runtime, and Deno's permissions", () => {
    expect(refusal(() => jsSetFlags(["jsRuntime=bun"]))).toContain(
      "Write it as --set build.jsRuntime=<value>.",
    );
    expect(refusal(() => jsSetFlags(["build.jsRuntime="]))).toContain("has no value");
    expect(refusal(() => jsSetFlags(["build.jsRuntime=workerd"]))).toContain(
      'must be one of "node", "bun", "deno"',
    );
    expect(refusal(() => jsSetFlags(["build.denoPermissions=net"]))).toContain(
      "Write them in opscrew/plan.yaml as app.build.denoPermissions",
    );
  });

  it("says the release takes no runtime while the gate is empty", () => {
    const close = setEnabledJsRuntimesForTests([]);
    try {
      expect(refusal(() => jsSetFlags(["build.jsRuntime=bun"]))).toMatch(
        /no JavaScript runtime is available in this release.*\| Run opscrew design again without it\./,
      );
    } finally {
      close();
    }
  });
});

describe("jsFrameworkOf", () => {
  it("puts a framework that serves the app before the markers, and those before a web server", () => {
    expect(jsFrameworkOf(app(framework("next")), ELYSIA)).toBe("next");
    expect(jsFrameworkOf(app(framework("hono")), ELYSIA)).toBe("elysia");
    expect(jsFrameworkOf(app(framework("hono")), ON_NODE)).toBe("hono");
    expect(jsFrameworkOf(DENO, OAK)).toBe("oak");
    expect(jsFrameworkOf(DENO, signals("deno", "fresh"))).toBe("fresh");
    expect(jsFrameworkOf(DENO, signals("deno", "Deno.serve"))).toBe("server");
    expect(jsFrameworkOf(app({ appKind: "static-spa" }), ON_NODE)).toBeUndefined();
  });
});

describe("designJsBuild", () => {
  it("moves an app of Railpack's to OpsCrew's Dockerfile when a runtime is set, with the diff", () => {
    const before = recorded({ builder: "railpack", probe: "bash" });
    const { builder, reason, settings, lines } = designJsBuild(
      input({ recorded: before, set: { jsRuntime: "bun" } }),
    );
    expect(builder).toBe("generated-dockerfile");
    expect(reason).toContain('jsRuntime "bun" runs in the Dockerfile OpsCrew writes');
    expect(settings).toEqual({ jsRuntime: "bun" });
    expect(lines).toEqual([
      "The JavaScript build changes in opscrew/plan.yaml:",
      "  app.build.builder: railpack → generated-dockerfile",
      "  + app.build.jsRuntime: bun",
    ]);
  });

  it("only proposes what detection finds, with the plan diff its --set would make", () => {
    const { builder, settings, lines } = designJsBuild(input());
    expect(builder).toBe("railpack");
    expect(settings).toEqual({});
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain("`opscrew design --set build.jsRuntime=bun`");
    expect(lines.slice(1)).toEqual([
      "  app.build.builder: railpack → generated-dockerfile",
      "  + app.build.jsRuntime: bun",
    ]);
    expect(designJsBuild(deno()).lines).toContain(
      '  + app.build.denoPermissions: ["net","env","read=/app"]',
    );
    const node = input({ facts: NODE, signals: ON_NODE, builder: "generated-dockerfile" });
    expect(designJsBuild({ ...node, needsRuntime: false }).lines.slice(1)).toEqual([
      "  + app.build.jsRuntime: node",
    ]);
  });

  it("proposes nothing it would refuse, or the release or the builder can't take", () => {
    const none = (o: Partial<JsBuildInput>) => expect(designJsBuild(input(o)).lines).toEqual([]);
    none({ builder: "own-dockerfile" });
    none({ chosen: "user" });
    none({ buildSecrets: ["SENTRY_AUTH_TOKEN"] });
    // A Bun lockfile alone: Node.js runs the app, and Railpack builds it.
    none({ signals: ON_NODE });
    none({ signals: signals(undefined) });
    none({ facts: app({ ...framework("next"), packageManager: "bun" }) });
    none({
      render: () => {
        throw new OpsCrewError("INVALID_INPUT", "No entry file.");
      },
    });
    const close = setEnabledJsRuntimesForTests(["node"]);
    try {
      none({});
    } finally {
      close();
    }
    expect(designJsBuild(input({ buildSecrets: ["NPM_TOKEN"] })).lines).not.toEqual([]);
  });

  it("refuses a framework outside the matrix, naming the runtimes that fit", () => {
    const next = app({ ...framework("next"), packageManager: "bun" });
    const set: JsSettings = { jsRuntime: "bun" };
    expect(refusal(() => designJsBuild(input({ facts: next, set })))).toBe(
      'jsRuntime "bun" (--set build.jsRuntime) doesn\'t serve a Next.js app. | Set it to "node", or remove it, then run opscrew design again.',
    );
    const elysia = { ...set, jsRuntime: "deno" as const };
    expect(refusal(() => designJsBuild(input({ set: elysia })))).toMatch(
      /doesn't serve an Elysia app\. \| Set it to "node" or "bun"/,
    );
    expect(refusal(() => designJsBuild(deno({ set })))).toMatch(
      /doesn't serve an Oak app\. \| Set it to "deno", or remove it/,
    );
    const fresh = signals("deno", "fresh");
    expect(
      refusal(() => designJsBuild(deno({ signals: fresh, set: { jsRuntime: "node" } }))),
    ).toMatch(/doesn't serve a Fresh app\. \| Set it to "deno"/);
    const close = setEnabledJsRuntimesForTests(["bun"]);
    try {
      expect(refusal(() => designJsBuild(input({ facts: next, set })))).toContain(
        "No JavaScript runtime of this release fits it: remove jsRuntime",
      );
    } finally {
      close();
    }
  });

  it("refuses a static site, whatever the runtime", () => {
    const site = app({ appKind: "static-spa", ...framework("vite") });
    for (const jsRuntime of JS_RUNTIMES) {
      expect(refusal(() => designJsBuild(input({ facts: site, set: { jsRuntime } })))).toContain(
        "is only for an app that runs a server, and this is a static site",
      );
    }
  });

  it("refuses code written for another runtime, naming the file", () => {
    const own = signals("bun", "Bun.serve");
    expect(refusal(() => designJsBuild(input({ signals: own, set: { jsRuntime: "node" } })))).toBe(
      'jsRuntime "node" (--set build.jsRuntime) can\'t run this app: its code is written for Bun (Bun.serve in src/main.ts). | Set it to "bun", or remove it, then run opscrew design again.',
    );
  });

  it("refuses Railpack or Buildpacks when the user chose it", () => {
    expect(
      refusal(() => designJsBuild(input({ chosen: "user", set: { jsRuntime: "bun" } }))),
    ).toMatch(/you chose Railpack.*Set app\.build\.builder to generated-dockerfile/);
  });

  it("refuses OpsCrew's Dockerfile for a Bun app without a runtime, not for a Node.js one", () => {
    const chosen = { builder: "generated-dockerfile", chosen: "user" } as const;
    expect(refusal(() => designJsBuild(input(chosen)))).toContain(
      "such as `opscrew design --set build.jsRuntime=bun`",
    );
    const node = input({ ...chosen, facts: NODE, signals: ON_NODE, needsRuntime: false });
    expect(designJsBuild(node).settings).toEqual({});
  });

  it("gives a Deno app the default permissions, and keeps the plan's own", () => {
    const first = designJsBuild(deno({ set: { jsRuntime: "deno" } }));
    expect(first.settings).toEqual({
      jsRuntime: "deno",
      denoPermissions: ["net", "env", "read=/app"],
    });
    expect(first.lines.join("\n")).toContain("it can write nothing");
    const own: JsSettings = { jsRuntime: "deno", denoPermissions: ["net=0.0.0.0:3000"] };
    const again = designJsBuild(
      deno({ builder: "generated-dockerfile", recorded: recorded({ ...own, probe: "deno" }) }),
    );
    expect(again).toMatchObject({ settings: own, lines: [], warnings: [] });
    // An empty list is a choice too: Deno then allows nothing.
    const none = deno({
      set: { jsRuntime: "deno" },
      declared: { settings: { denoPermissions: [] }, file: "opscrew/declared.yaml" },
    });
    expect(designJsBuild(none).settings.denoPermissions).toEqual([]);
  });

  it("drops the permissions an edited plan left behind, and refuses the user's own", () => {
    const denoPermissions = ["net"];
    const { settings, lines } = designJsBuild(
      deno({ recorded: recorded({ denoPermissions }), chosen: "user" }),
    );
    expect(settings).toEqual({});
    expect(lines).toContain('  - app.build.denoPermissions: ["net"]');
    const declared = { settings: { denoPermissions }, file: "opscrew/declared.yaml" };
    expect(refusal(() => designJsBuild(input({ declared, set: { jsRuntime: "bun" } })))).toBe(
      'app.build.denoPermissions in opscrew/declared.yaml is only for jsRuntime "deno", and app.build.jsRuntime is "bun". | Remove it, or set app.build.jsRuntime to "deno", then run opscrew design again.',
    );
  });

  it("leaves the settings out of a plan with the user's own Dockerfile, with the diff", () => {
    const { builder, settings, lines } = designJsBuild(
      input({
        builder: "own-dockerfile",
        set: { jsRuntime: "bun" },
        recorded: recorded({ jsRuntime: "node" }),
      }),
    );
    expect(builder).toBe("own-dockerfile");
    expect(settings).toEqual({});
    expect(lines[1]).toBe("  - app.build.jsRuntime: bun (--set build.jsRuntime)");
    expect(lines).toContain("  - app.build.jsRuntime: node");
  });

  it("says what the renderer refuses, with what to change", () => {
    const render = () => {
      throw new OpsCrewError("INVALID_INPUT", "No entry file.", { hint: "Name one." });
    };
    expect(refusal(() => designJsBuild(input({ render, set: { jsRuntime: "bun" } })))).toMatch(
      /OpsCrew can't write its Dockerfile for jsRuntime "bun".*No entry file\. \| Name one\. Or build/,
    );
  });

  it("warns about a missing lockfile, another major version, and flags the image doesn't pass", () => {
    const start = {
      command: "deno run -A --unstable-kv --env-file=.env main.ts",
      file: "deno.json",
    };
    const { warnings } = designJsBuild(
      deno({
        signals: { ...OAK, start, version: { version: "1.46.3", file: ".dvmrc" } },
        lockfile: () => false,
        set: { jsRuntime: "deno" },
      }),
    );
    expect(warnings).toHaveLength(3);
    expect(warnings[0]).toContain("Run `deno install` and commit deno.lock.");
    expect(warnings[1]).toMatch(/declares Deno 1\.46\.3 \(\.dvmrc\).*has Deno 2\.\d+\.\d+/);
    expect(warnings[2]).toContain("not with --unstable-kv and --env-file of the start command");
    const fine = { ...ELYSIA, version: { version: "^1.2", file: "package.json" } };
    const bun = input({ signals: fine, lockfile: () => true, set: { jsRuntime: "bun" } });
    expect(designJsBuild(bun).warnings).toEqual([]);
  });

  it("warns that a logger Deno's sandbox stops ends the app, on Deno only", () => {
    const on = (jsRuntime: "deno" | "node", logger: JsRuntimeSignals["logger"]) =>
      designJsBuild(
        input({
          facts: NODE,
          signals: { ...ON_NODE, logger },
          lockfile: () => true,
          needsRuntime: false,
          set: { jsRuntime },
        }),
      ).warnings;
    expect(on("deno", "fastify")).toEqual([
      expect.stringMatching(
        /^The app uses Fastify.*--allow-sys.*Leave Fastify's `logger` option out/,
      ),
    ]);
    expect(on("deno", "pino")).toEqual([
      expect.stringMatching(/^The app logs with pino.*--allow-sys/),
    ]);
    expect(on("deno", undefined)).toEqual([]);
    expect(on("node", "fastify")).toEqual([]);
  });
});

describe("chooseBuilder with OpsCrew's Dockerfile chosen", () => {
  const declared = { builder: "generated-dockerfile" as const, file: "opscrew/declared.yaml" };
  it("takes a Bun app only once the release takes Bun", () => {
    expect(chooseBuilder(BUN, undefined, "amd64", declared)).toMatchObject({ chosen: "user" });
    const close = setEnabledJsRuntimesForTests([]);
    try {
      expect(chooseBuilder(BUN, undefined, "amd64", declared)).toHaveProperty("refused");
    } finally {
      close();
    }
    // Without a choice, a Bun app stays with Railpack.
    expect(chooseBuilder(BUN, undefined, "amd64")).toMatchObject({ builder: "railpack" });
  });
});

/** A plan with only what the checks read. */
function plan(
  build: Partial<AppBuild>,
  o: {
    release?: string;
    workers?: [string, string][];
    cron?: [string, string][];
    keep?: string;
    app?: Partial<DeployPlan["app"]>;
    seed?: string;
    off?: boolean;
  } = {},
): DeployPlan {
  const named = (list: [string, string][] = []) =>
    list.map(([name, command]) => ({ name, command, enabled: o.off !== true }));
  return {
    app: {
      build: recorded(build),
      dockerfile: "Dockerfile",
      buildContext: ".",
      env: [],
      ...(o.release === undefined ? {} : { releaseCommand: o.release }),
      ...o.app,
    },
    ...(o.seed === undefined ? {} : { environment: { previews: { seed: o.seed } } }),
    processes: { workers: named(o.workers), cron: named(o.cron) },
    ...(o.keep === undefined ? {} : { storage: { files: { dir: o.keep } } }),
  } as unknown as DeployPlan;
}

describe("checkJsPlan", () => {
  const DENO_RUN = "deno run --cached-only --allow-net worker.ts";

  it("refuses a command that opens Deno's sandbox, through a task of deno.json too", () => {
    const { refused } = checkJsPlan(
      plan(
        { jsRuntime: "deno" },
        {
          release: "deno run -A --cached-only migrate.ts",
          workers: [["mail", "deno task mail"]],
          cron: [["clean", "deno run --cached-only --allow-run clean.ts"]],
        },
      ),
      {},
      { tasks: { mail: "deno run --allow-all --cached-only mail.ts" } },
    );
    expect(refused).toHaveLength(3);
    expect(refused.join("\n")).toContain("The worker mail");
    expect(refused.join("\n")).toContain("The cron job clean");
  });

  it("checks every command that runs in the image, those turned off too", () => {
    const open = "deno run -A --cached-only x.ts";
    const refused = (o: Parameters<typeof plan>[1]) =>
      checkJsPlan(plan({ jsRuntime: "deno" }, o), {}, {}).refused.join("\n");
    expect(refused({ app: { healthCheck: { kind: "command", command: open } } })).toContain(
      "The health check",
    );
    expect(refused({ seed: open })).toContain("The previews' seed");
    expect(refused({ workers: [["mail", open]], off: true })).toContain("The worker mail");
    expect(refused({ cron: [["clean", open]], off: true })).toContain("The cron job clean");
    const migrations = (status: string, down: string) => ({
      app: { migrations: { tool: "prisma", status, down } } as unknown as Partial<
        DeployPlan["app"]
      >,
    });
    const read = "deno run --cached-only --allow-net m.ts";
    expect(refused(migrations(open, read))).toContain("The migrations' status command");
    expect(refused(migrations(read, `${open} {version}`))).toContain(
      "The migrations' down command",
    );
    expect(refused(migrations(read, `${read} down {version}`))).toBe("");
    // A program the image lacks matters once the worker is turned on.
    const off = plan({ jsRuntime: "deno" }, { workers: [["old", "node old.js"]], off: true });
    expect(checkJsPlan(off, {}, {})).toEqual({ refused: [], warnings: [] });
  });

  it("warns about a command whose program's name isn't written in it", () => {
    const hidden = plan({ jsRuntime: "deno" }, { workers: [["mail", "$RUN w.ts"]] });
    const { refused, warnings } = checkJsPlan(hidden, {}, {});
    expect(refused).toEqual([]);
    expect(warnings[0]).toContain("The worker mail takes the name of a program from a variable");
  });

  it("refuses a command that names Deno in a form it doesn't read, with the form to write", () => {
    const refused = (command: string, tasks = {}) =>
      checkJsPlan(
        plan({ jsRuntime: "deno" }, { workers: [["mail", command]] }),
        {},
        { tasks },
        "api",
      ).refused;
    for (const command of [
      "deno x npm:prisma migrate deploy",
      "timeout 300 deno run --cached-only w.ts",
      "true;deno run --cached-only w.ts",
      "cd api && deno task gone",
      // Its tasks were read in api/, and the image's commands start above it.
      "deno task mail",
    ]) {
      const found = refused(command, { mail: DENO_RUN });
      expect(found, command).toHaveLength(1);
      expect(found[0], command).toMatch(/The worker mail[\s\S]*deno run/);
    }
    expect(refused("cd api && deno task mail", { mail: DENO_RUN })).toEqual([]);
    expect(refused("MODE=mail deno run --cached-only --allow-net w.ts")).toEqual([]);
  });

  it("warns about a command that may download code or whose program the image lacks", () => {
    const denoPlan = plan(
      { jsRuntime: "deno" },
      {
        workers: [
          ["mail", "deno run --allow-net mail.ts"],
          ["old", "node old.js"],
        ],
      },
    );
    const { refused, warnings } = checkJsPlan(denoPlan, {}, {});
    expect(refused).toEqual([]);
    expect(warnings).toHaveLength(2);
    expect(warnings[1]).toContain("The worker old runs `node`, which the app's Deno image");
    const bun = plan({ jsRuntime: "bun" }, { workers: [["mail", "npm run mail"]] });
    expect(checkJsPlan(bun, {}, {}).warnings).toEqual([
      expect.stringContaining("Change it to `bun run mail` in opscrew/plan.yaml"),
    ]);
  });

  it("warns when Deno may not write a folder the plan keeps, with the entry that lets it", () => {
    const warnings = (denoPermissions: string[]) =>
      checkJsPlan(plan({ jsRuntime: "deno", denoPermissions }, { keep: "data" }), {}, {}).warnings;
    expect(warnings(["net", "read=/app"])).toEqual([
      expect.stringContaining('Add "write=/app/data" to app.build.denoPermissions'),
    ]);
    expect(warnings(["write=/tmp"])[0]).toContain('"write=/tmp" to "write=/tmp,/app/data"');
    expect(warnings(["write"])).toEqual([]);
    expect(warnings(["write=/app/data/"])).toEqual([]);
  });

  it("says which settings file with a registry's token stays out of the image", () => {
    const { warnings } = checkJsPlan(
      plan({ jsRuntime: "node" }),
      { npmTokenFiles: [".npmrc"] },
      {},
    );
    expect(warnings).toEqual([expect.stringMatching(/^\.npmrc holds .*\$\{NPM_TOKEN\} in its/)]);
    const bun = { npmTokenFiles: ["bunfig.toml", "api/.npmrc"] };
    expect(checkJsPlan(plan({ jsRuntime: "bun" }), bun, {}).warnings).toEqual([
      expect.stringMatching(
        /^bunfig\.toml and api\/\.npmrc hold .* write \$NPM_TOKEN or \$\{NPM_TOKEN\} in its/,
      ),
    ]);
  });

  it("checks nothing of a plan without a runtime", () => {
    expect(
      checkJsPlan(
        plan({}, { workers: [["mail", DENO_RUN.replace("--cached-only", "-A")]] }),
        {},
        {},
      ),
    ).toEqual({ refused: [], warnings: [] });
  });
});

describe("jsDockerfileWarning", () => {
  const rendered = (settings: JsSettings, entry = "main.ts") =>
    jsRuntimeDockerfileOf(
      settings.jsRuntime === "deno" ? DENO : BUN,
      { build: recorded(settings), env: [] },
      3000,
      { entry },
    );
  const warning = (existing: string, planned: string) =>
    jsDockerfileWarning("Dockerfile", existing, planned, "opscrew design");
  const onDeno = (denoPermissions: string[]) => rendered({ jsRuntime: "deno", denoPermissions });

  it("names each setting that differs from the plan's, and nothing when they agree", () => {
    const now = onDeno(["net", "env"]);
    expect(warning(now, now)).toBeUndefined();
    expect(warning(rendered({ jsRuntime: "bun" }), now)).toContain(
      "app.build.jsRuntime (bun in the Dockerfile, deno in the plan)",
    );
    expect(warning("FROM node:24\n", now)).toContain("not set in the Dockerfile");
    expect(warning(onDeno(["net", "env", "write"]), now)).toContain(
      "app.build.denoPermissions (env net write in the Dockerfile, env net in the plan)",
    );
    const bun = rendered({ jsRuntime: "bun" });
    expect(warning(rendered({ jsRuntime: "bun" }, "src/other.ts"), bun)).toContain(
      "the command that starts the server",
    );
  });
});
