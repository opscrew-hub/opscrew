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
        { marker: "elysia", file: "src/index.ts" },
        { marker: "dev-script", file: "package.json" },
        { marker: "bun-lockfile", file: "bun.lock" },
      ],
      entry: "src/index.ts",
    });
  });

  const SERVER = 'import { Elysia } from "elysia";\nnew Elysia().listen(3000);\n';

  it("ignores elysia as a development dependency", async () => {
    const found = await runtimeOf({
      "package.json": pkg({ devDependencies: { elysia: "1" } }),
      "index.ts": SERVER,
    });
    expect(found.runtime).toBe("node");
  });

  it("ignores elysia when the code imports only its types, as a typed client does", async () => {
    for (const text of [
      'import { treaty } from "@elysiajs/eden";\nimport type { Elysia } from "elysia";\n',
      'import { type Elysia, type Context } from "elysia";\n',
      'import type * as E from "elysia";\n',
      'export type { Elysia } from "elysia";\n',
      "export {};\n",
    ]) {
      const found = await runtimeOf({
        "package.json": pkg({
          scripts: { dev: "vite" },
          dependencies: { elysia: "1", "@elysiajs/eden": "1" },
        }),
        "src/main.ts": text,
      });
      expect(found.runtime, text).toBe("node");
    }
    for (const text of [
      'import { type Context, Elysia } from "elysia";\n',
      'import type { A } from "./a";\nimport Elysia from "elysia";\n',
      'const { Elysia } = await import("elysia");\n',
    ]) {
      const files = { "package.json": pkg({ dependencies: { elysia: "1" } }), "src/main.ts": text };
      expect((await runtimeOf(files)).runtime, text).toBe("bun");
    }
  });

  it("leaves an Elysia app on Node by its adapter or a dev script that runs Node", async () => {
    for (const fields of [
      { dependencies: { elysia: "1", "@elysiajs/node": "1" } },
      { dependencies: { elysia: "1" }, scripts: { dev: "tsx watch src/index.ts" } },
    ]) {
      const found = await runtimeOf({ "package.json": pkg(fields), "src/index.ts": SERVER });
      expect(found.runtime, JSON.stringify(fields)).toBe("node");
    }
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
      "index.ts": SERVER,
    });
    expect(found.runtime).toBe("bun");
    expect(found.start?.command).toBe("./server");
  });

  it("reads Bun behind its flags, a wrapper's --, npx and a path without an extension", async () => {
    for (const start of [
      "bun --port 3000 src/index.ts",
      "bun run src/index",
      "bun run ./src",
      "bun ./src/",
      "dotenvx run -- bun src/index.ts",
      "dotenvx run -f .env -- bun run src/index.ts",
      "npx bun src/index.ts",
      "npx -y bun@1.3 run src/index.ts",
      "bun src/index.ts | pino-pretty",
    ]) {
      const found = await runtimeOf({
        "package.json": pkg({ scripts: { start } }),
        "src/index.ts": "export default {};\n",
      });
      expect(markers(found), start).toEqual(["start-script"]);
      expect(found.runtime, start).toBe("bun");
      expect(found.entry, start).toBe("src/index.ts");
    }
  });

  it("names no entry for a command that first changes folder", async () => {
    const found = await runtimeOf({
      "package.json": pkg({ scripts: { start: "cd server && bun index.ts" } }),
    });
    expect(found.runtime).toBe("bun");
    expect(found.entry).toBeUndefined();
  });

  it("lets the code decide when what the start script runs isn't certain", async () => {
    for (const start of [
      "bun run --filter api start",
      "turbo run start",
      "npm --prefix server start",
      "npx some-server",
      "nodemon --exec bun src/index.ts",
      'concurrently "tsc -w && node a.js" "bun b.ts"',
      "node a.js & bun b.ts",
      "bun run index",
      "vite preview -- --port 3000",
      "next start",
    ]) {
      const scripts = { start };
      const files = { "package.json": pkg({ scripts }), "index.ts": "Bun.serve({ fetch });\n" };
      const found = await runtimeOf(files);
      expect(found.runtime, start).toBe("bun");
      expect(markers(found), start).toEqual(["Bun.serve"]);
      expect((await runtimeOf({ "package.json": pkg({ scripts }) })).runtime, start).toBe("node");
    }
  });

  it("falls back to .tool-versions and mise.toml for the version", async () => {
    const files = { "package.json": pkg({ scripts: { start: "bun index.ts" } }) };
    const asdf = await runtimeOf({ ...files, ".tool-versions": "nodejs 24.1.0\nbun 1.3.4\n" });
    expect(asdf.version).toEqual({ version: "1.3.4", file: ".tool-versions" });
    const mise = await runtimeOf({ "deno.json": "{}", "mise.toml": '[tools]\ndeno = "2.6"\n' });
    expect(mise.version).toEqual({ version: "2.6", file: "mise.toml" });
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
      tasks: { start: "deno run --allow-net main.ts" },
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

  it("tells deno serve from deno run, also behind a task", async () => {
    const serve = await runtimeOf({
      "deno.json": json({ tasks: { start: "deno task go", go: "deno serve _fresh/server.js" } }),
    });
    expect(serve).toMatchObject({ entry: "_fresh/server.js", serve: true });
    const run = await runtimeOf({
      "deno.json": json({ tasks: { start: "deno run -A main.ts", dev: "deno serve main.ts" } }),
    });
    expect(run.entry).toBe("main.ts");
    expect(run.serve).toBeUndefined();
  });

  it("lists what deno task runs, deno.json's tasks before package.json's scripts", async () => {
    const start = "deno run main.ts";
    const found = await runtimeOf({
      "deno.json": json({ tasks: { start, build: "vite build" } }),
      "package.json": pkg({ scripts: { build: "tsc", migrate: "deno run db.ts" } }),
    });
    expect(found.tasks).toEqual({ start, build: "vite build", migrate: "deno run db.ts" });
    const bun = await runtimeOf({
      "package.json": pkg({ scripts: { start: "bun run index.ts", build: "tsc" } }),
    });
    expect(bun.runtime).toBe("bun");
    expect(bun.tasks).toBeUndefined();
  });

  it("lists the tasks that run before one", async () => {
    const found = await runtimeOf({
      "deno.json": json({
        tasks: {
          start: { command: "deno run main.ts", dependencies: ["build", "check"] },
          all: { dependencies: ["start"] },
          build: "vite build",
        },
      }),
    });
    expect(found.tasks).toEqual({ start: "deno run main.ts", build: "vite build" });
    expect(found.taskDependencies).toEqual({ start: ["build", "check"], all: ["start"] });
  });

  it("names the package that can load pino, from the code's imports", async () => {
    const logger = async (code: string, imports: object = {}) =>
      (
        await runtimeOf({
          "deno.json": json({ imports }),
          "main.ts": `${code}\nDeno.serve(app);\n`,
        })
      ).logger;
    expect(await logger('import Fastify from "npm:fastify@5";')).toBe("fastify");
    expect(await logger('import log from "log";', { log: "npm:pino@^10" })).toBe("pino");
    expect(await logger('import a from "npm:fastify@5";\nimport b from "npm:pino-http";')).toBe(
      "pino",
    );
    expect(await logger('import type { Logger } from "npm:pino@10";')).toBeUndefined();
    expect(await logger('import "npm:pino-pretty";\nimport "npm:fastify-plugin";')).toBeUndefined();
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

  it("finds the entry after a flag's value", async () => {
    const found = await runtimeOf({
      "deno.json": json({ tasks: { start: "deno serve --port 8000 main.ts" } }),
    });
    expect(found.entry).toBe("main.ts");
  });

  it("follows a long chain of tasks that package.json also has, once each", async () => {
    const chain = Object.fromEntries(
      Array.from({ length: 40 }, (_, i) => [i === 0 ? "start" : `t${i}`, `deno task t${i + 1}`]),
    );
    const found = await runtimeOf({
      "package.json": pkg({ scripts: chain }),
      "deno.json": json({ tasks: chain }),
    });
    expect(found.runtime).toBe("deno");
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

  it("takes a production script before the dev one when there is no start", async () => {
    for (const name of ["start:prod", "serve"]) {
      const found = await runtimeOf({
        "package.json": pkg({
          scripts: { dev: "bun --watch src/index.ts", [name]: "node dist/index.js" },
        }),
      });
      expect(found, name).toEqual({
        runtime: "node",
        signals: [{ marker: "start-script", file: "package.json" }],
        start: { command: "node dist/index.js", file: "package.json" },
        entry: "dist/index.js",
      });
    }
    const preview = { dev: "bun src/index.ts", serve: "vite preview" };
    expect((await runtimeOf({ "package.json": pkg({ scripts: preview }) })).runtime).toBe("bun");
  });

  it("stays Node when Bun only runs a package's command", async () => {
    for (const start of ["bun run next start", "bunx next start", "next start"]) {
      const found = await runtimeOf({ "package.json": pkg({ scripts: { start } }) });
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

  it("stays Node for a framework with its own Node server, whatever its markers", async () => {
    const api = 'import { Elysia } from "elysia";\nexport const app = new Elysia();\n';
    const cases: [object, string, string][] = [
      [{ dependencies: { next: "16", elysia: "1" } }, "next start", "app/api/route.ts"],
      [
        { dependencies: { astro: "5", elysia: "1" } },
        "astro preview",
        "src/pages/api/[...slugs].ts",
      ],
      [{ dependencies: { next: "16" }, engines: { bun: "1" } }, "next start", "app/page.tsx"],
      [{ devDependencies: { "@sveltejs/kit": "2" }, engines: { bun: "1" } }, "./run", "src/a.ts"],
    ];
    for (const [fields, start, file] of cases) {
      const text = file === "app/page.tsx" ? "export default () => null;\n" : api;
      const found = await runtimeOf({
        "package.json": pkg({ ...fields, scripts: { start } }),
        [file]: text,
      });
      expect(found.runtime, `${start} ${file}`).toBe("node");
      expect(markers(found)).toEqual(["package.json"]);
    }
    for (const [start, runtime] of [
      ["bun --bun next start", "bun"],
      ["deno run -A npm:next start", "deno"],
    ] as const) {
      const files = { "package.json": pkg({ dependencies: { next: "16" }, scripts: { start } }) };
      expect((await runtimeOf(files)).runtime, start).toBe(runtime);
    }
  });

  it("gives Bun to such a framework when the app can't run without it", async () => {
    const kit = {
      scripts: { dev: "vite dev", build: "vite build", preview: "vite preview" },
      devDependencies: { "@sveltejs/kit": "2", "svelte-adapter-bun": "1" },
    };
    const db = { "src/lib/server/db.ts": 'import { Database } from "bun:sqlite";\n' };
    const svelte = await runtimeOf({ "package.json": pkg(kit), ...db });
    expect(svelte.runtime).toBe("bun");
    expect(svelte.signals).toEqual([
      { marker: "bun-adapter", file: "package.json" },
      { marker: "bun:sqlite", file: "src/lib/server/db.ts" },
    ]);
    const adapter = await runtimeOf({ "package.json": pkg(kit) });
    expect(markers(adapter)).toEqual(["bun-adapter"]);
    const next = pkg({ dependencies: { next: "16" }, scripts: { start: "next start" } });
    for (const [text, marker] of [
      [db["src/lib/server/db.ts"], "bun:sqlite"],
      ['import { dlopen } from "bun:ffi";\n', "bun-import"],
      ["Bun.serve({ fetch });\n", "Bun.serve"],
    ] as const) {
      const found = await runtimeOf({ "package.json": next, "lib/a.ts": text });
      expect(found.runtime, text).toBe("bun");
      expect(markers(found), text).toEqual([marker]);
    }
  });

  it("knows SvelteKit's own Bun adapter", async () => {
    const found = await runtimeOf({
      "package.json": pkg({
        scripts: { build: "vite build" },
        devDependencies: { "@sveltejs/kit": "3", "@sveltejs/adapter-bun": "1" },
      }),
    });
    expect(found.runtime).toBe("bun");
    expect(markers(found)).toEqual(["bun-adapter"]);
  });

  it("ignores Bun's test runner and types, which the running app doesn't load", async () => {
    const next = { dependencies: { next: "16" }, scripts: { start: "next start" } };
    const nest = { dependencies: { "@nestjs/core": "11" }, scripts: { start: "nest start" } };
    for (const [app, file, text] of [
      [next, "testing-library.ts", 'import { afterEach } from "bun:test";\n'],
      [next, "src/lib/a_test.ts", 'import { expect } from "bun:test";\n'],
      [nest, "test-setup.ts", 'import { mock } from "bun:test";\n'],
      [next, "lib/db.ts", 'import type { Database } from "bun:sqlite";\n'],
      [next, "lib/ffi.ts", 'import { type Pointer } from "bun:ffi";\n'],
    ] as const) {
      const found = await runtimeOf({ "package.json": pkg(app), [file]: text });
      expect(found.runtime, `${file}: ${text}`).toBe("node");
    }
  });

  it("keeps such a framework on Node beside a Deno helper", async () => {
    const files = {
      "package.json": pkg({ dependencies: { next: "16" }, scripts: { start: "next start" } }),
      "realtime/main.ts": "Deno.serve(() => new Response());\n",
    };
    expect((await runtimeOf({ ...files, "deno.json": "{}" })).runtime).toBe("node");
    const tasks = { start: "deno run -A realtime/main.ts" };
    const task = await runtimeOf({ ...files, "deno.json": JSON.stringify({ tasks }) });
    expect(task.runtime).toBe("deno");
  });

  it("takes a dev script on the app's own file over a framework, never its own command", async () => {
    const hono = pkg({
      scripts: { dev: "bun --hot src/index.ts" },
      dependencies: { hono: "4" },
      devDependencies: { astro: "5" },
    });
    for (const text of ["Bun.serve({ fetch: app.fetch });\n", "export default app;\n"]) {
      const found = await runtimeOf({ "package.json": hono, "src/index.ts": text });
      expect(found.runtime, text).toBe("bun");
      expect(found.entry, text).toBe("src/index.ts");
    }
    for (const dev of ["bun --bun next dev", "bun run dev", "bunx astro dev"]) {
      for (const scripts of [{ dev, start: "next start" }, { dev }]) {
        const found = await runtimeOf({
          "package.json": pkg({ scripts, dependencies: { next: "16" }, engines: { bun: "1" } }),
        });
        expect(found.runtime, JSON.stringify(scripts)).toBe("node");
      }
    }
  });

  it("counts TanStack Start as such a framework", async () => {
    for (const name of ["@tanstack/react-start", "@tanstack/solid-start"]) {
      const found = await runtimeOf({
        "package.json": pkg({ dependencies: { [name]: "1" }, engines: { bun: "1" } }),
      });
      expect(found.runtime, name).toBe("node");
    }
  });

  it("reads serve only without a start or start:prod script", async () => {
    for (const scripts of [
      { start: "turbo run start", serve: "node mock/server.js" },
      { start: "./server", serve: "bun static.ts" },
      { "start:prod": "./server", serve: "node mock/server.js" },
    ]) {
      const found = await runtimeOf({ "package.json": pkg({ scripts }) });
      expect(found.runtime, JSON.stringify(scripts)).toBe("node");
      expect(markers(found), JSON.stringify(scripts)).toEqual(["package.json"]);
      expect(found.start?.command).toBe(Object.values(scripts)[0]);
      expect(found.entry).toBeUndefined();
    }
  });

  it("takes the first production script that is certain, past a start that isn't", async () => {
    const found = await runtimeOf({
      "package.json": pkg({
        scripts: { start: "nest start", "start:prod": "node dist/main", serve: "bun a.ts" },
        dependencies: { "@nestjs/core": "11" },
        engines: { bun: "1" },
      }),
    });
    expect(found.runtime).toBe("node");
    expect(found.start).toEqual({ command: "node dist/main", file: "package.json" });
  });

  it("reads a Node program behind npx, dotenv and env-cmd", async () => {
    for (const start of [
      "npx tsx src/index.ts",
      "npx --yes tsx@4 src/index.ts",
      "dotenv -e .env node src/index.ts",
      "env-cmd -f .env tsx src/index.ts",
    ]) {
      const found = await runtimeOf({ "package.json": pkg({ scripts: { start } }) });
      expect(markers(found), start).toEqual(["start-script"]);
      expect(found.runtime, start).toBe("node");
      expect(found.entry, start).toBe("src/index.ts");
    }
  });

  it("finds the entry of `node .` and `bun .` in the app's root", async () => {
    for (const runtime of ["node", "bun"]) {
      const scripts = { start: `${runtime} .` };
      const files = { "index.js": "", "server.js": "" };
      const plain = await runtimeOf({ ...files, "package.json": pkg({ scripts }) });
      expect(plain, runtime).toMatchObject({ runtime, entry: "index.js" });
      const main = await runtimeOf({
        ...files,
        "package.json": pkg({ scripts, main: "server.js" }),
      });
      expect(main.entry, runtime).toBe("server.js");
      const built = await runtimeOf({
        ...files,
        "package.json": pkg({ scripts, main: "./dist/server.js" }),
      });
      expect(built.entry, runtime).toBe("dist/server.js");
    }
  });

  it("gives `bun .` package.json's module before its main, and `node .` only the main", async () => {
    const files = { "index.ts": "", "src/app.ts": "" };
    for (const [start, fields, entry] of [
      ["bun .", { module: "src/app.ts" }, "src/app.ts"],
      ["bun .", { module: "src/app.ts", main: "dist/a.js" }, "src/app.ts"],
      ["node .", { module: "src/app.ts", main: "dist/a.js" }, "dist/a.js"],
      ["node .", { module: "src/app.ts" }, "index.ts"],
    ] as const) {
      const found = await runtimeOf({
        ...files,
        "package.json": pkg({ scripts: { start }, ...fields }),
      });
      expect(found.entry, `${start} ${JSON.stringify(fields)}`).toBe(entry);
    }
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

it("reads code with long runs of import names or blank lines quickly", async () => {
  const PAD = 200_000;
  for (const pad of [
    `import {${" serve".repeat(PAD / 5)}\n`,
    "import {".repeat(PAD / 5),
    `import ${"\n".repeat(PAD)}`,
    `Bun.serve${"\r\n".repeat(PAD)};`,
    'from "x" '.repeat(PAD / 10),
  ]) {
    const text = `${pad}\nimport { serve } from "bun";\n`;
    const started = performance.now();
    const found = await runtimeOf({ "package.json": pkg(), "index.ts": text });
    expect(performance.now() - started, pad.slice(0, 20)).toBeLessThan(5_000);
    expect(markers(found), pad.slice(0, 20)).toEqual(["Bun.serve"]);
  }
}, 60_000);

it("finds no runtime in a repository without JavaScript", async () => {
  expect(await runtimeOf({ "main.py": "print()\n" })).toEqual({ signals: [] });
});
