import { afterEach, describe, expect, it } from "vitest";
import { detectJsRuntime } from "./index";
import { makeTree, removeTree } from "./test-helpers";

const roots: string[] = [];
async function runtimeOf(files: Record<string, string>, appDir?: string) {
  const root = await makeTree(files, "js-runtime");
  roots.push(root);
  return detectJsRuntime(root, appDir);
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map(removeTree));
});

const json = (value: object) => JSON.stringify(value, null, 2);
const pkg = (fields: object = {}) => json({ name: "app", ...fields });
const markers = (found: Awaited<ReturnType<typeof detectJsRuntime>>) =>
  found.signals.map((signal) => signal.marker);

describe("Bun", () => {
  it("reads elysia in the app's dependencies, with the lockfile beside it", async () => {
    // As `bun create elysia` writes it: no start script, and a `module` file that doesn't exist.
    const found = await runtimeOf({
      "package.json": pkg({
        scripts: { dev: "bun run --watch src/index.ts" },
        dependencies: { elysia: "latest" },
        module: "src/index.js",
      }),
      "bun.lock": "{}",
      "src/index.ts": 'import { Elysia } from "elysia";\nnew Elysia().listen(3000);\n',
    });
    expect(found).toEqual({
      runtime: "bun",
      signals: [
        { marker: "elysia", file: "package.json" },
        { marker: "dev-script", file: "package.json" },
        { marker: "bun-lockfile", file: "bun.lock" },
      ],
      entry: "src/index.ts",
    });
  });

  it("ignores elysia as a development dependency", async () => {
    const found = await runtimeOf({ "package.json": pkg({ devDependencies: { elysia: "1" } }) });
    expect(found.runtime).toBe("node");
  });

  it("reads Bun.serve in the app's code, called on Bun or imported from it", async () => {
    for (const text of [
      "Bun.serve({ fetch: () => new Response() });\n",
      "Bun.serve<Data>({ fetch });\n",
      'import { serve } from "bun";\nserve({ fetch });\n',
    ]) {
      const found = await runtimeOf({ "package.json": pkg(), "src/server.ts": text });
      expect(found, text).toEqual({
        runtime: "bun",
        signals: [{ marker: "Bun.serve", file: "src/server.ts" }],
        entry: "src/server.ts",
      });
    }
  });

  it("reads Bun.serve without a package.json", async () => {
    expect((await runtimeOf({ "index.ts": "Bun.serve({ fetch });\n" })).runtime).toBe("bun");
  });

  it("reads bun:sqlite in the app's code", async () => {
    const found = await runtimeOf({
      "package.json": pkg({ module: "./index.ts" }),
      "index.ts": 'import "./db";\n',
      "db.ts": 'import { Database } from "bun:sqlite";\n',
    });
    expect(found).toEqual({
      runtime: "bun",
      signals: [{ marker: "bun:sqlite", file: "db.ts" }],
      entry: "index.ts",
    });
  });

  it("reads engines.bun, which is also the version", async () => {
    expect(await runtimeOf({ "package.json": pkg({ engines: { bun: ">=1.2" } }) })).toEqual({
      runtime: "bun",
      signals: [{ marker: "engines.bun", file: "package.json" }],
      version: { version: ">=1.2", file: "package.json" },
    });
  });

  it("reads a start script that runs Bun, also through another script", async () => {
    for (const scripts of [
      { start: "bun src/index.ts" },
      { start: "bun run --env-file .env ./src/index.ts" },
      { start: "NODE_ENV=production bun run serve", serve: "bun --smol src/index.ts" },
      { start: "bun run build && bun src/index.ts", build: "tsc" },
      { start: "npm run serve", serve: "bun src/index.ts" },
    ]) {
      const found = await runtimeOf({
        "package.json": pkg({ scripts, dependencies: { hono: "4" } }),
      });
      expect(found, scripts.start).toEqual({
        runtime: "bun",
        signals: [{ marker: "start-script", file: "package.json" }],
        start: { command: scripts.start, file: "package.json" },
        entry: "src/index.ts",
      });
    }
  });

  it("lets the markers decide when the start script runs a compiled binary", async () => {
    const found = await runtimeOf({
      "package.json": pkg({ scripts: { start: "./server" }, dependencies: { elysia: "1" } }),
    });
    expect(found.runtime).toBe("bun");
    expect(found.start?.command).toBe("./server");
  });

  it("takes the version from .bun-version, then packageManager, then engines.bun", async () => {
    const manifest = pkg({ packageManager: "bun@1.3.1+sha256.abc", engines: { bun: "^1.2" } });
    const pinned = await runtimeOf({ "package.json": manifest, ".bun-version": "1.3.4\n" });
    expect(pinned.version).toEqual({ version: "1.3.4", file: ".bun-version" });
    const managed = await runtimeOf({ "package.json": manifest });
    expect(managed.version).toEqual({ version: "1.3.1", file: "package.json" });
  });
});

describe("Deno", () => {
  it("reads deno.json, with its start task and entry file", async () => {
    const found = await runtimeOf({
      "deno.json": json({ tasks: { start: "deno run --allow-net main.ts" } }),
      "main.ts": "Deno.serve(() => new Response());\n",
      ".dvmrc": "2.6.0\n",
    });
    expect(found).toEqual({
      runtime: "deno",
      signals: [
        { marker: "deno-task", file: "deno.json" },
        { marker: "Deno.serve", file: "main.ts" },
        { marker: "deno-config", file: "deno.json" },
      ],
      version: { version: "2.6.0", file: ".dvmrc" },
      start: { command: "deno run --allow-net main.ts", file: "deno.json" },
      entry: "main.ts",
    });
  });

  it("reads deno.jsonc with comments, trailing commas and a task with a description", async () => {
    const found = await runtimeOf({
      "deno.jsonc": `{
  // Starts the server; see https://docs.deno.com
  "tasks": {
    "start": { "description": "a, ]", "command": "deno task serve", },
    "serve": "deno serve -A src/app.ts", /* the server */
  },
}
`,
    });
    expect(found.runtime).toBe("deno");
    expect(found.start).toEqual({ command: "deno task serve", file: "deno.jsonc" });
    expect(found.entry).toBe("src/app.ts");
  });

  it("reads deno.lock alone", async () => {
    expect(await runtimeOf({ "deno.lock": "{}" })).toEqual({
      runtime: "deno",
      signals: [{ marker: "deno-lockfile", file: "deno.lock" }],
    });
  });

  it("reads Fresh, Oak and Hono-on-Deno from the code's imports", async () => {
    const cases: [string, string, object?][] = [
      ["fresh", '"fresh"', { fresh: "jsr:@fresh/core@^2.0.0" }],
      ["fresh", '"$fresh/server.ts"'],
      ["oak", '"@oak/oak"', { "@oak/oak": "jsr:@oak/oak@^17" }],
      ["oak", '"https://deno.land/x/oak@v17.1.0/mod.ts"'],
      ["hono", '"hono"', { hono: "npm:hono@^4" }],
      ["hono", '"jsr:@hono/hono@4"'],
      ["hono", '"h/logger"', { "h/": "jsr:/@hono/hono/", "h/logger": "jsr:@hono/hono/logger" }],
    ];
    for (const [marker, specifier, imports] of cases) {
      const found = await runtimeOf({
        ...(imports === undefined ? {} : { "deno.json": json({ imports }) }),
        "main.ts": `import { x } from ${specifier};\n`,
      });
      expect(found.runtime, specifier).toBe("deno");
      expect(found.signals[0], specifier).toEqual({ marker, file: "main.ts" });
      expect(found.entry, specifier).toBe("main.ts");
    }
  });

  it("takes its npm packages from a package.json that starts nothing else", async () => {
    const found = await runtimeOf({
      "package.json": pkg({ dependencies: { postgres: "3" } }),
      "deno.json": "{}",
      "main.ts": "Deno.serve(() => new Response());\n",
    });
    expect(found.runtime).toBe("deno");
    expect(markers(found)).toEqual(["Deno.serve", "deno-config"]);
  });

  it("reads a package.json start script that runs Deno", async () => {
    const found = await runtimeOf({
      "package.json": pkg({ scripts: { start: "deno run -A npm:srvx" } }),
    });
    expect(found.runtime).toBe("deno");
    expect(found.entry).toBeUndefined();
  });
});

describe("Node.js", () => {
  it("stays Node when a Bun lockfile is beside a Node server", async () => {
    const found = await runtimeOf({
      "package.json": pkg({
        scripts: { start: "node src/server.js" },
        dependencies: { express: "5" },
        engines: { node: ">=22" },
      }),
      "bun.lock": "{}",
    });
    expect(found).toEqual({
      runtime: "node",
      signals: [{ marker: "start-script", file: "package.json" }],
      version: { version: ">=22", file: "package.json" },
      start: { command: "node src/server.js", file: "package.json" },
      entry: "src/server.js",
    });
    const lockOnly = await runtimeOf({ "package.json": pkg(), "bun.lockb": "" });
    expect(lockOnly.runtime).toBe("node");
    expect(markers(lockOnly)).toEqual(["package.json"]);
  });

  it("stays Node when deno.json is only tooling beside a package.json start script", async () => {
    const found = await runtimeOf({
      "package.json": pkg({ scripts: { start: "node dist/index.js" } }),
      "deno.json": json({ fmt: { lineWidth: 100 }, tasks: { lint: "deno lint" } }),
      "deno.lock": "{}",
    });
    expect(found.runtime).toBe("node");
    expect(found.entry).toBe("dist/index.js");
  });

  it("stays Node when deno.json is only tooling and package.json has no start script", async () => {
    const found = await runtimeOf({
      "package.json": pkg({ scripts: { dev: "bunx --bun vite" } }),
      "deno.json": json({ lint: {} }),
    });
    expect(found.runtime).toBe("node");
  });

  it("stays Node when Bun only runs a package's command", async () => {
    for (const start of ["bun run next start", "bunx next start", "next start"]) {
      const found = await runtimeOf({
        "package.json": pkg({ scripts: { start }, engines: { bun: "1" } }),
      });
      expect(found.runtime, start).toBe("node");
    }
    const forced = await runtimeOf({
      "package.json": pkg({ scripts: { start: "bun --bun next" } }),
    });
    expect(forced.runtime).toBe("bun");
  });

  it("ignores comments, tests, scripts, and hosted edge functions on Deno", async () => {
    const found = await runtimeOf({
      "package.json": pkg(),
      "deno.json": "{}",
      "src/main.ts": "// Bun.serve({})\n/* Deno.serve() */\n",
      "src/main.test.ts": "Bun.serve({ fetch });\n",
      "scripts/seed.ts": 'import { Database } from "bun:sqlite";\n',
      "supabase/functions/hello/index.ts": "Deno.serve(() => new Response());\n",
    });
    expect(found.runtime).toBe("node");
  });

  it("ends on scripts that call each other", async () => {
    const scripts = { start: "npm run a", a: "npm run start" };
    expect((await runtimeOf({ "package.json": pkg({ scripts }) })).runtime).toBe("node");
  });
});

describe("the app's folder", () => {
  it("reads a monorepo member's own folder first, and the root's lockfile and version", async () => {
    const files = {
      "package.json": pkg({ workspaces: ["apps/*"], scripts: { start: "node index.js" } }),
      ".bun-version": "1.3.4",
      "bun.lock": "{}",
      "apps/api/package.json": pkg({ scripts: { start: "bun ./src/index.ts" } }),
      "apps/edge/deno.json": "{}",
      "apps/edge/main.ts": "Deno.serve(() => new Response());\n",
    };
    expect(await runtimeOf(files, "apps/api")).toEqual({
      runtime: "bun",
      signals: [
        { marker: "start-script", file: "apps/api/package.json" },
        { marker: "bun-lockfile", file: "bun.lock" },
      ],
      version: { version: "1.3.4", file: ".bun-version" },
      start: { command: "bun ./src/index.ts", file: "apps/api/package.json" },
      entry: "apps/api/src/index.ts",
    });
    expect((await runtimeOf(files, "./apps/edge/")).runtime).toBe("deno");
    expect((await runtimeOf(files)).runtime).toBe("node");
  });

  it("resolves a Deno workspace member's imports through the root's import map", async () => {
    const found = await runtimeOf(
      {
        "deno.json": json({ workspace: ["./api"], imports: { oak: "jsr:@oak/oak@17" } }),
        "api/deno.json": "{}",
        "api/main.ts": 'import { Application } from "oak";\n',
      },
      "api",
    );
    expect(markers(found)).toEqual(["oak", "deno-config"]);
  });

  it("leaves out the code of another app in a subfolder", async () => {
    const found = await runtimeOf({
      "package.json": pkg(),
      "server/package.json": pkg(),
      "server/index.ts": "Bun.serve({ fetch });\n",
    });
    expect(found.runtime).toBe("node");
  });

  it("falls back to the repository root's manifest", async () => {
    const found = await runtimeOf(
      { "package.json": pkg({ engines: { bun: "1.3" } }), "app/index.ts": "export {};\n" },
      "app",
    );
    expect(found.runtime).toBe("bun");
  });
});

it("finds no runtime in a repository without JavaScript", async () => {
  expect(await runtimeOf({ "main.py": "print()\n" })).toEqual({ signals: [] });
});
