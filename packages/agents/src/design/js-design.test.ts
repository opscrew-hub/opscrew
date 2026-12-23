// Feature 086 (T8607): `opscrew design` for an app with a JavaScript runtime, and what adapt
// renders of it. `open` lets every runtime through the release gate, whatever the release's own
// holds; the tests that empty it keep what design does for a release that takes none.
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fakeSecret } from "@opscrew/core/testing";
import {
  ENABLED_JS_RUNTIMES,
  JS_RUNTIMES,
  type ProjectFacts,
  writeArtifact,
} from "@opscrew/plan-schema";
import { setEnabledJsRuntimesForTests } from "@opscrew/plan-schema/testing";
import { afterEach, describe, expect, it } from "vitest";
import { renderDockerFiles } from "../adapt/build-files";
import {
  createTestPhaseDeps,
  euCatalog,
  makeFacts,
  makeRequirements,
  type TestPhaseDeps,
} from "../testing";
import { runDesign } from "./run";

let restore: (() => void) | undefined;
afterEach(() => {
  restore?.();
  restore = undefined;
});
const open = () => {
  restore = setEnabledJsRuntimesForTests(JS_RUNTIMES);
};

const js = (o: Partial<ProjectFacts> = {}) =>
  makeFacts({
    name: "shop",
    languages: ["typescript"],
    frameworks: [],
    appKind: "api",
    port: 3000,
    ...o,
  });

const json = (value: object) => `${JSON.stringify(value, null, 2)}\n`;

/** Elysia on Bun, as detection reads it. */
const ELYSIA = {
  facts: js({ packageManager: "bun", build: { startCommand: "bun run start" } }),
  files: {
    "package.json": json({
      name: "shop",
      scripts: { start: "bun src/index.ts" },
      dependencies: { elysia: "1.4.0" },
    }),
    "bun.lock": "{}\n",
    "src/index.ts": 'import { Elysia } from "elysia";\nnew Elysia().listen(3000);\n',
  },
};
/** Oak on Deno, as detection reads it: it names no framework, start command or package manager. */
const OAK = {
  facts: js({ packageManager: "none", appKind: "unknown", build: {} }),
  files: {
    "deno.json": json({
      tasks: { start: "deno run -A main.ts", mail: "deno run -A mail.ts" },
      imports: { "@oak/oak": "jsr:@oak/oak@^17" },
    }),
    "deno.lock": "{}\n",
    "main.ts": 'import { Application } from "@oak/oak";\nDeno.serve(() => new Response());\n',
  },
};
/** Express on Node.js. */
const EXPRESS = {
  facts: js({
    packageManager: "npm",
    frameworks: [{ name: "express", path: "." }],
    build: { startCommand: "node server.js" },
  }),
  files: {
    "package.json": json({
      name: "shop",
      scripts: { start: "node server.js" },
      dependencies: { express: "5.1.0" },
    }),
    "package-lock.json": "{}\n",
  },
};
/** Next.js started with Bun, with `engines.bun`: detection finds Bun, and OpsCrew must not. */
const NEXT_ON_BUN = {
  facts: js({
    packageManager: "bun",
    appKind: "fullstack",
    frameworks: [{ name: "next", path: "." }],
    build: { startCommand: "bun run start" },
  }),
  files: {
    "package.json": json({
      name: "shop",
      engines: { bun: ">=1.2" },
      scripts: { start: "bun --bun run node_modules/next/dist/bin/next start" },
      dependencies: { next: "16.0.0", react: "19.2.0" },
    }),
    "bun.lock": "{}\n",
  },
};

async function setup(
  { facts, files }: { facts: ProjectFacts; files: Record<string, string> },
  more: Record<string, string> = {},
): Promise<TestPhaseDeps> {
  const deps = await createTestPhaseDeps();
  for (const [path, text] of Object.entries({ ...files, ...more })) {
    await mkdir(dirname(join(deps.paths.root, path)), { recursive: true });
    await writeFile(join(deps.paths.root, path), text);
  }
  await writeArtifact("architecture", deps.paths.files.architecture, {
    schemaVersion: 1,
    generatedAt: "2026-12-23T10:00:00.000Z",
    generator: { tool: "opscrew", version: "0.0.0-test" },
    facts,
    summary: "An app.",
    risks: [],
    aiEnriched: false,
  });
  await writeArtifact("requirements", deps.paths.files.requirements, makeRequirements());
  return deps;
}

const design = (deps: TestPhaseDeps, ...setFlags: string[]) =>
  runDesign(deps, { catalog: euCatalog(), setFlags });

/** The files adapt renders for the plan, with the registry out of reach. */
async function rendered(
  deps: TestPhaseDeps,
  facts: ProjectFacts,
  plan: Awaited<ReturnType<typeof design>>["plan"],
) {
  const fetch = async () => {
    throw new Error("offline");
  };
  const files = await renderDockerFiles({ fetch }, facts, plan, {
    dockerfile: true,
    warn: () => undefined,
    root: deps.paths.root,
  });
  return (path: string) => files.find((file) => file.path === path)?.content ?? "";
}

describe("design: JavaScript runtimes (086)", () => {
  it("runs Elysia on Bun when --set names it, keeps it, and adapt renders it", async () => {
    open();
    const deps = await setup(ELYSIA);
    const first = await design(deps, "build.jsRuntime=bun");
    expect(first.plan.app.build).toMatchObject({
      builder: "generated-dockerfile",
      chosen: "auto",
      probe: "bun",
      runtime: { language: "node" },
      jsRuntime: "bun",
    });
    expect(first.plan.codeChanges.map((change) => change.kind)).toContain("dockerfile");
    const again = await design(deps);
    expect(again.plan.app.build).toEqual(first.plan.app.build);
    expect(deps.reporter.text()).not.toContain("The JavaScript build changes");
    const dockerfile = (await rendered(deps, ELYSIA.facts, again.plan))("Dockerfile");
    expect(dockerfile).toContain('(jsRuntime "bun" in opscrew/plan.yaml)');
    expect(dockerfile).toContain("exec bun --no-install ./src/index.ts");
  });

  it("runs Oak on Deno with the plan's permissions, never the start command's", async () => {
    open();
    const deps = await setup(OAK);
    const { plan } = await design(deps, "build.jsRuntime=deno");
    expect(plan.app.build).toMatchObject({
      builder: "generated-dockerfile",
      probe: "deno",
      runtime: { language: "node" },
      jsRuntime: "deno",
      denoPermissions: ["net", "env", "read=/app"],
    });
    const dockerfile = (await rendered(deps, OAK.facts, plan))("Dockerfile");
    expect(dockerfile).toContain(
      "exec deno run --no-prompt --cached-only --frozen --allow-net --allow-env --allow-read=/app ./main.ts",
    );
    expect(dockerfile).not.toMatch(/\s-A\b|--allow-all/);
  });

  it.each([
    ["Elysia", ELYSIA, "bun"],
    ["Oak", OAK, "deno"],
    ["Express", EXPRESS, "node"],
  ])("only proposes a runtime for %s, with the plan diff", async (_name, source, runtime) => {
    restore = setEnabledJsRuntimesForTests([]);
    const closed = await design(await setup(source));
    restore();
    open();
    const deps = await setup(source);
    const { plan } = await design(deps);
    expect(plan.app.build).toEqual(closed.plan.app.build);
    expect(plan.codeChanges).toEqual(closed.plan.codeChanges);
    expect(deps.reporter.text()).toContain(`opscrew design --set build.jsRuntime=${runtime}`);
    expect(deps.reporter.text()).toContain(`+ app.build.jsRuntime: ${runtime}`);
  });

  it.each([
    ["Elysia", ELYSIA, "bun"],
    ["Oak", OAK, "deno"],
    ["Express", EXPRESS, "node"],
  ])(
    "leaves %s planned before the gate opened as it was, and only proposes",
    async (_name, source, runtime) => {
      expect(ENABLED_JS_RUNTIMES).toEqual(JS_RUNTIMES);
      restore = setEnabledJsRuntimesForTests([]);
      const deps = await setup(source);
      const before = await design(deps);
      restore();
      restore = undefined;
      const after = await design(deps);
      expect(after.plan).toEqual(before.plan);
      expect(deps.reporter.text()).toContain(`opscrew design --set build.jsRuntime=${runtime}`);
    },
  );

  it("says nothing and takes no runtime while the release gate is empty", async () => {
    restore = setEnabledJsRuntimesForTests([]);
    const deps = await setup(ELYSIA);
    const { plan } = await design(deps);
    expect(plan.app.build).not.toHaveProperty("jsRuntime");
    expect(deps.reporter.text()).not.toContain("jsRuntime");
    await expect(design(deps, "build.jsRuntime=bun")).rejects.toThrow(
      /no JavaScript runtime is available in this release/,
    );
  });

  it("refuses Bun for a Next.js app, also one with engines.bun that Bun starts", async () => {
    open();
    const deps = await setup(NEXT_ON_BUN);
    await expect(design(deps, "build.jsRuntime=bun")).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: expect.stringContaining("doesn't serve a Next.js app"),
      hint: expect.stringContaining('Set it to "node"'),
    });
    await design(deps);
    expect(deps.reporter.text()).not.toContain("build.jsRuntime=bun");
  });

  it("refuses a static site and another language's app", async () => {
    open();
    const site = js({ appKind: "static-spa", frameworks: [{ name: "vite", path: "." }] });
    const files = { "package.json": json({ name: "site", scripts: { build: "vite build" } }) };
    await expect(
      design(await setup({ facts: site, files }), "build.jsRuntime=node"),
    ).rejects.toThrow(/static site/);
    const ruby = makeFacts({
      name: "shop",
      languages: ["ruby"],
      packageManager: "none",
      frameworks: [{ name: "rails", path: "." }],
    });
    await expect(
      design(await setup({ facts: ruby, files: {} }), "build.jsRuntime=node"),
    ).rejects.toThrow(/only for a JavaScript or TypeScript app/);
  });

  it("refuses a worker that runs Deno with every permission", async () => {
    open();
    const facts = {
      ...OAK.facts,
      workers: [
        {
          name: "mail",
          command: "deno task mail",
          evidence: ["Procfile"],
          source: "procfile" as const,
          single: false,
        },
      ],
    };
    await expect(
      design(await setup({ facts, files: OAK.files }), "build.jsRuntime=deno"),
    ).rejects.toThrow(/its check of the plan's commands found 1 problem[\s\S]*The worker mail/);
  });

  it("keeps a settings file with a registry's token out of the image, and says so", async () => {
    open();
    const token = fakeSecret("generic-password", "npm");
    const deps = await setup(EXPRESS, {
      ".npmrc": `//npm.example.com/:_authToken=${token}\n`,
    });
    const { plan } = await design(deps, "build.jsRuntime=node");
    const output = deps.reporter.text();
    expect(output).toContain(".npmrc holds a package registry's token");
    expect(output).not.toContain(token);
    const ignore = (await rendered(deps, EXPRESS.facts, plan))(".dockerignore").split("\n");
    expect(ignore).toContain(".npmrc");
  });

  it("keeps every settings file with a token out, also outside the app's folder", async () => {
    open();
    const token = fakeSecret("generic-password", "npm");
    const facts = { ...ELYSIA.facts, appDir: "apps/api" };
    const files = Object.fromEntries(
      Object.entries(ELYSIA.files).map(([path, text]) => [`apps/api/${path}`, text]),
    );
    const deps = await setup(
      { facts, files },
      {
        ".npmrc": `//npm.example.com/:_authToken=${token}\n`,
        "apps/api/bunfig.toml": `[install.scopes]\nacme = { url = "https://npm.example.com", token = "${token}" }\n`,
        "packages/ui/.yarnrc.yml": `npmAuthToken: ${token}\n`,
        // Git tracks a file it was told of before .gitignore named it.
        ".gitignore": "legacy\n",
        "legacy/.npmrc": `//npm.example.com/:_authToken=${token}\n`,
        "packages/build/.npmrc": `//npm.example.com/:_authToken=${token}\n`,
        // Names the variable, so it stays in the image.
        "packages/db/bunfig.toml":
          '[install]\nregistry = { url = "https://npm.example.com", token = "$NPM_TOKEN" }\n',
      },
    );
    const { plan } = await design(deps, "build.jsRuntime=bun");
    const output = deps.reporter.text();
    for (const path of [".npmrc", "apps/api/bunfig.toml", "packages/ui/.yarnrc.yml"]) {
      expect(output).toMatch(new RegExp(`${path.replaceAll(".", "\\.")}[^\n]* hold a package`));
    }
    expect(output).not.toContain(token);
    const ignore = (await rendered(deps, facts, plan))(".dockerignore").split("\n");
    for (const path of [
      ".npmrc",
      "apps/api/bunfig.toml",
      "packages/ui/.yarnrc.yml",
      "legacy/.npmrc",
      "packages/build/.npmrc",
    ]) {
      expect(ignore).toContain(path);
    }
    expect(ignore.filter((line) => line.includes("packages/db"))).toEqual([]);
  });

  it("takes a registry's token out of the image of an app without a runtime, and says so", async () => {
    const token = fakeSecret("generic-password", "npm");
    const npmrc = { ".npmrc": `//npm.example.com/:_authToken=${token}\n` };
    const deps = await setup(EXPRESS, npmrc);
    const { plan } = await design(deps);
    expect(plan.app.build?.jsRuntime).toBeUndefined();
    expect(deps.reporter.text()).toContain("takes the token out before it makes the image");
    const file = await rendered(deps, EXPRESS.facts, plan);
    expect(file("Dockerfile")).toContain("RUN node - '/app/.npmrc' <<'EOF'");
    // The build installs with it, so the build context keeps the file.
    expect(file(".dockerignore").split("\n")).not.toContain(".npmrc");

    // The Dockerfile an earlier release wrote, which copies the token.
    const old = await setup(EXPRESS, { ...npmrc, Dockerfile: "FROM node:24-alpine\nCOPY . .\n" });
    await design(old);
    const output = old.reporter.text();
    expect(output).toContain("Dockerfile doesn't keep it out of the image");
    expect(output).toContain("Then delete Dockerfile and run `opscrew analyze`");
    expect(output).not.toContain(token);

    // A form the image's build can't empty.
    const block = await setup(EXPRESS, { ".yarnrc.yml": `npmAuthToken: >-\n  ${token}\n` });
    await expect(design(block)).rejects.toThrow(
      "can't take the package registry's token out of .yarnrc.yml",
    );

    const clean = await setup(EXPRESS);
    await design(clean);
    expect(clean.reporter.text()).not.toContain("registry's token");
  });
});
