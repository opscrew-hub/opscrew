import { randomBytes } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  dotenvxFile,
  dotenvxValue,
  gitCryptBlob,
  sopsDotenv,
  sopsValue,
} from "@opscrew/core/testing";
import { ProjectFactsSchema } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { detectProject, detectProjectDetails } from "./index";
import { makeTree, removeTree, writeTree } from "./test-helpers";

const FIXTURES = fileURLToPath(new URL("../test/fixtures/", import.meta.url));
const FIXTURE_NAMES = [
  "base44",
  "bolt-vite",
  "django-postgres",
  "express-api",
  "fastapi-redis",
  "laravel-pgsql",
  "laravel-sail",
  "lovable-vite-supabase",
  "monorepo-three-apps",
  "monorepo-turbo",
  "monorepo-two-apps",
  "nextjs-prisma-postgres",
  "nextjs-static-export",
  "php-plain",
  "python-requirements",
  "replit-express",
  "static-vite",
  "v0-next",
];

const roots: string[] = [];
async function tree(files: Record<string, string>): Promise<string> {
  const root = await makeTree(files, "project");
  roots.push(root);
  return root;
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map(removeTree));
});

describe("fixture repositories", () => {
  it("has exactly the expected fixture set", async () => {
    const entries = await readdir(FIXTURES, { withFileTypes: true });
    expect(
      entries
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
        .sort(),
    ).toEqual(FIXTURE_NAMES);
  });

  it.each(FIXTURE_NAMES)("%s matches expected.json", async (name) => {
    const expected = JSON.parse(await readFile(join(FIXTURES, name, "expected.json"), "utf8"));
    const facts = await detectProject(join(FIXTURES, name));
    expect(ProjectFactsSchema.parse(facts)).toEqual(facts);
    expect(facts).toMatchObject(expected);
  });

  it("is deterministic", async () => {
    const root = join(FIXTURES, "nextjs-prisma-postgres");
    expect(await detectProject(root)).toEqual(await detectProject(root));
  });
});

describe("detectProject scenarios", () => {
  it("never puts a remote-URL token into the facts", async () => {
    const token = `tok${randomBytes(12).toString("hex")}`;
    const root = await tree({
      ".git/config": `[remote "origin"]\r\n\turl = https://x-access-token:${token}@github.com/acme/shop.git\r\n`,
      ".git/HEAD": "ref: refs/heads/main\n",
      "package.json": JSON.stringify({ name: "shop", dependencies: { express: "^4" } }),
    });
    const facts = await detectProject(root);
    expect(facts.git).toEqual({
      remoteUrl: "https://github.com/acme/shop.git",
      owner: "acme",
      repo: "shop",
      currentBranch: "main",
    });
    expect(JSON.stringify(facts)).not.toContain(token);
  });

  it("describes the root and lists candidates when a monorepo has several apps", async () => {
    const root = await tree({
      "package.json": JSON.stringify({ name: "mono", workspaces: ["apps/*"] }),
      "apps/api/package.json": JSON.stringify({
        name: "api",
        scripts: { start: "node index.js" },
        dependencies: { express: "^4" },
      }),
      "apps/web/package.json": JSON.stringify({
        name: "web",
        scripts: { start: "next start" },
        dependencies: { next: "^15", react: "^19" },
      }),
    });
    const result = await detectProjectDetails(root);
    expect(result.appDir).toBe(".");
    expect(result.appCandidates).toEqual(["apps/api", "apps/web"]);
    expect(result.facts).toMatchObject({
      name: "mono",
      monorepo: true,
      appKind: "unknown",
      frameworks: [
        { name: "express", path: "apps/api" },
        { name: "next", path: "apps/web" },
        { name: "react", path: "apps/web" },
      ],
    });
    expect(result.facts.port).toBeUndefined();
  });

  it("handles a repository with no manifests", async () => {
    const root = await tree({ "notes.txt": "hello" });
    const result = await detectProjectDetails(root);
    expect(result.facts).toEqual({
      name: basename(root),
      languages: [],
      packageManager: "none",
      frameworks: [],
      appKind: "unknown",
      platformExport: { platform: "none", evidence: [] },
      build: {},
      runtimeVersions: {},
      envVars: [],
      services: [],
      docker: {},
      monorepo: false,
      appDir: ".",
      git: {},
    });
    expect(result.truncated).toBe(false);
  });

  it("reports truncation when maxFiles is reached", async () => {
    const root = await tree({ "a.js": "", "b.js": "", "c.js": "" });
    expect((await detectProjectDetails(root, { maxFiles: 2 })).truncated).toBe(true);
  });

  it.each([
    [{ express: "^4", vite: "^5", react: "^18" }, "fullstack"],
    [{ bullmq: "^5" }, "worker"],
    [{ astro: "^5", "@astrojs/node": "^9" }, "ssr"],
    [{ astro: "^5" }, "static-spa"],
    [{ "react-scripts": "5.0.1", react: "^18" }, "static-spa"],
    [{ "@sveltejs/kit": "^2", svelte: "^5" }, "ssr"],
    [{ lodash: "^4" }, "unknown"],
  ])("maps %j to %s", async (dependencies, appKind) => {
    const root = await tree({ "package.json": JSON.stringify({ name: "x", dependencies }) });
    expect((await detectProject(root)).appKind).toBe(appKind);
  });

  it("adds queue + redis for BullMQ and uses build output dirs", async () => {
    const worker = await tree({
      "package.json": JSON.stringify({ name: "w", dependencies: { bullmq: "^5" } }),
    });
    expect((await detectProject(worker)).services).toEqual([
      { kind: "queue", evidence: ["dependency:bullmq"] },
      { kind: "redis", evidence: ["dependency:bullmq"] },
    ]);
    const node = await tree({
      "package.json": JSON.stringify({
        name: "n",
        dependencies: {
          express: "^5",
          "bee-queue": "^1",
          agenda: "^5",
          "@temporalio/worker": "^1",
        },
      }),
    });
    const python = await tree({ "requirements.txt": "flask==3.1.0\ndramatiq\nhuey\narq\n" });
    const evidence = async (root: string, kind: string) =>
      (await detectProject(root)).services.find((s) => s.kind === kind)?.evidence.toSorted();
    // Every background-job library shows as a queue, so OpsCrew can say it is not deployed (FR-812).
    expect(await evidence(node, "queue")).toEqual([
      "dependency:@temporalio/worker",
      "dependency:agenda",
      "dependency:bee-queue",
    ]);
    expect(await evidence(node, "redis")).toEqual(["dependency:bee-queue"]);
    expect(await evidence(node, "mongodb")).toEqual(["dependency:agenda"]);
    expect(await evidence(python, "queue")).toEqual([
      "dependency:arq",
      "dependency:dramatiq",
      "dependency:huey",
    ]);
    expect(await evidence(python, "redis")).toEqual(["dependency:arq"]);
    const cra = await tree({
      "package.json": JSON.stringify({
        name: "c",
        scripts: { build: "react-scripts build" },
        dependencies: { "react-scripts": "5.0.1", react: "^18" },
      }),
    });
    expect((await detectProject(cra)).build.outputDir).toBe("build");
  });

  it("treats Django REST framework without templates as an API", async () => {
    const root = await tree({
      "requirements.txt": "Django==5.1\ndjangorestframework==3.15\n",
      "manage.py": "",
      "proj/wsgi.py": "from django.core.wsgi import get_wsgi_application\n",
    });
    const facts = await detectProject(root);
    expect(facts.appKind).toBe("api");
    expect(facts.build.startCommand).toBe("gunicorn proj.wsgi:application --bind 0.0.0.0:8000");
  });

  it("uses the Angular output path", async () => {
    const root = await tree({
      "package.json": JSON.stringify({ name: "ng", dependencies: { "@angular/core": "^19" } }),
      "angular.json": JSON.stringify({
        projects: {
          shop: {
            architect: {
              build: {
                builder: "@angular/build:application",
                options: { outputPath: "dist/shop" },
              },
            },
          },
        },
      }),
    });
    expect((await detectProject(root)).build.outputDir).toBe("dist/shop/browser");
  });

  it("marks client-exposed secret names as secret-likely and reads CRLF .env.example", async () => {
    const root = await tree({
      "package.json": JSON.stringify({ name: "x", devDependencies: { vite: "^5" } }),
      ".env.example": "VITE_SUPABASE_SERVICE_ROLE_KEY=\r\nVITE_SUPABASE_URL=\r\n",
    });
    expect((await detectProject(root)).envVars).toEqual([
      {
        name: "VITE_SUPABASE_SERVICE_ROLE_KEY",
        files: [".env.example"],
        clientExposed: true,
        secretLikely: true,
      },
      {
        name: "VITE_SUPABASE_URL",
        files: [".env.example"],
        clientExposed: true,
        secretLikely: false,
      },
    ]);
  });

  it("counts the names in an encrypted env file, never its ciphertext or the tool's own fields", async () => {
    const encrypted = {
      sops: sopsDotenv({
        APP_KEY: sopsValue("key"),
        DATABASE_URL: sopsValue("url"),
        DB_CONNECTION: sopsValue("driver"),
      }),
      dotenvx: dotenvxFile([
        `APP_KEY=${dotenvxValue("key")}`,
        "# DB_CONNECTION=mysql",
        `DATABASE_URL="${dotenvxValue("url")}"`,
        `DB_CONNECTION=${dotenvxValue("driver")}`,
      ]),
    };
    for (const text of Object.values(encrypted)) {
      for (const file of [".env", ".env.production", "config/prod.env"]) {
        const facts = await detectProject(
          await tree({ "package.json": JSON.stringify({ name: "x" }), [file]: text }),
        );
        expect(facts.envVars.map(({ name, files, urlScheme }) => [name, files, urlScheme])).toEqual(
          ["APP_KEY", "DATABASE_URL", "DB_CONNECTION"].map((name) => [name, [file], undefined]),
        );
        // From the name DATABASE_URL alone, as with an example file: no ciphertext chose it.
        expect(facts.services.map(({ kind }) => kind)).toEqual(["postgres"]);
        expect(JSON.stringify(facts)).not.toMatch(/ENC\[|encrypted:/);
      }
    }
  });

  it("reads the plain settings of an encrypted env file", async () => {
    const text = dotenvxFile([
      `DB_PASSWORD=${dotenvxValue("password")}`,
      "CACHE_URL=redis://cache:6379/0",
    ]);
    const facts = await detectProject(
      await tree({ "package.json": JSON.stringify({ name: "x" }), ".env.production": text }),
    );
    expect(facts.envVars.find(({ name }) => name === "CACHE_URL")?.urlScheme).toBe("redis");
  });

  it("still leaves out a local env file that is plain, or encrypted whole", async () => {
    const root = await tree({
      "package.json": JSON.stringify({ name: "x" }),
      ".env": "LOCAL_ONLY=1\n",
      ".env.production": gitCryptBlob().toString("utf8"),
    });
    expect((await detectProject(root)).envVars).toEqual([]);
  });

  it("records a default only when every read in the code has one", async () => {
    const root = await tree({
      "requirements.txt": "Django==5.1\n",
      "mysite/settings.py": [
        'SECRET_KEY = os.environ["DJANGO_SECRET_KEY"]',
        'DEBUG = os.environ.get("DJANGO_DEBUG") == "1"',
        'ALLOWED_HOSTS = os.environ.get("DJANGO_ALLOWED_HOSTS", "localhost").split(",")',
        'LEVEL = os.environ.get("LOG_LEVEL", "info")',
      ].join("\n"),
      "mysite/logs.py": 'LEVEL = os.environ["LOG_LEVEL"]\n',
      ".env.example": "DJANGO_DEBUG=\nSENTRY_DSN=\n",
    });
    const defaults = Object.fromEntries(
      (await detectProject(root)).envVars.map((v) => [v.name, v.hasDefault ?? false]),
    );
    expect(defaults).toEqual({
      DJANGO_ALLOWED_HOSTS: true,
      // Also listed in .env.example; the code's default still counts.
      DJANGO_DEBUG: true,
      DJANGO_SECRET_KEY: false,
      // Read with a default in one file and without one in another.
      LOG_LEVEL: false,
      // Only in .env.example: required.
      SENTRY_DSN: false,
    });
  });

  it("breaks platform ties in the documented order", async () => {
    const root = await tree({
      ".bolt/prompt": "x",
      "package.json": JSON.stringify({ name: "x", devDependencies: { "lovable-tagger": "^1" } }),
    });
    expect((await detectProject(root)).platformExport).toEqual({
      platform: "lovable",
      evidence: ["devDependency:lovable-tagger"],
    });
  });

  it("does not read gitignored files", async () => {
    const root = await tree({
      ".gitignore": "generated/\n",
      "package.json": JSON.stringify({ name: "x", dependencies: { express: "^4" } }),
      "generated/client.js": "process.env.HIDDEN_VAR",
      "index.js": "process.env.SHOWN_VAR",
    });
    expect((await detectProject(root)).envVars.map((v) => v.name)).toEqual(["SHOWN_VAR"]);
  });

  it("finds an app in a subdirectory and runs its commands there", async () => {
    const root = await tree({
      "backend/requirements.txt": "fastapi\nuvicorn\n",
      "backend/main.py": "from fastapi import FastAPI\napp = FastAPI()\n",
    });
    const result = await detectProjectDetails(root);
    expect(result.appDir).toBe("backend");
    expect(result.facts.appDir).toBe("backend");
    expect(result.facts.build).toEqual({
      installCommand: "cd backend && pip install -r requirements.txt",
      startCommand: "cd backend && uvicorn main:app --host 0.0.0.0 --port 8000",
    });
    expect(result.facts.frameworks).toEqual([{ name: "fastapi", path: "backend" }]);
  });
});

describe("Redwood projects", () => {
  it("deploy the api side, built and served with the Redwood CLI", async () => {
    const result = await detectProjectDetails(
      await tree({
        "package.json": JSON.stringify({
          private: true,
          workspaces: { packages: ["api", "web"] },
          devDependencies: { "@redwoodjs/core": "8.4.0" },
          packageManager: "yarn@4.6.0",
        }),
        "yarn.lock": "",
        ".yarnrc.yml": "nodeLinker: node-modules\n",
        "redwood.toml":
          '[web]\n  port = 8910\n  apiUrl = "/.redwood/functions"\n[api]\n  port = 8911\n',
        "api/package.json": JSON.stringify({
          name: "api",
          dependencies: { "@redwoodjs/api": "8.4.0", "@redwoodjs/graphql-server": "8.4.0" },
        }),
        "api/src/functions/graphql.ts": "export const handler = createGraphQLHandler({});\n",
        "api/db/schema.prisma":
          'datasource db {\n  provider = "postgresql"\n  url = env("DATABASE_URL")\n}\n',
        "api/db/migrations/20240101000000_init/migration.sql": "CREATE TABLE a();",
        "web/package.json": JSON.stringify({
          name: "web",
          dependencies: { "@redwoodjs/web": "8.4.0", react: "^18" },
        }),
        "web/src/App.tsx": "export default function App() { return null; }\n",
      }),
    );
    expect(result.appDir).toBe("api");
    expect(result.appCandidates).toEqual([]);
    expect(result.facts.port).toBe(8911);
    expect(result.facts.build).toMatchObject({
      buildCommand: "yarn rw build api",
      startCommand: "yarn rw serve api --port 8911",
      releaseCommand: "yarn rw prisma migrate deploy",
    });
    expect(result.facts.frameworks.map((f) => `${f.path}:${f.name}`)).toContain("api:redwood");
    // The web side is not silently dropped: the facts say it is not served yet.
    expect(result.facts.notes).toHaveLength(1);
    expect(result.facts.notes?.[0]).toContain("OpsCrew deploys only its api side (api)");
    expect(result.facts.notes?.[0]).toContain("The web side is not served yet");
  });
});

describe("production start command", () => {
  const nest = (scripts: Record<string, string>) =>
    tree({
      "package.json": JSON.stringify({
        name: "api",
        scripts,
        dependencies: { "@nestjs/core": "^11", "@nestjs/common": "^11" },
      }),
      "package-lock.json": "{}",
      "src/main.ts": "bootstrap();",
      "src/app.controller.ts":
        '@Controller()\nexport class AppController {\n  @Get("health")\n  health() {}\n}',
    });

  it("prefers start:prod and finds the decorator health route (NestJS)", async () => {
    const root = await nest({
      build: "nest build",
      start: "nest start",
      "start:prod": "node dist/main",
    });
    const facts = await detectProject(root);
    expect(facts.build.startCommand).toBe("npm run start:prod");
    expect(facts.healthEndpoint).toBe("/health");
  });

  it("runs the built entry point when start recompiles and there is no start:prod", async () => {
    const root = await nest({ build: "nest build", start: "nest start" });
    expect((await detectProject(root)).build.startCommand).toBe("node dist/main");
  });

  it("uses main when start runs a TypeScript runner or watcher", async () => {
    for (const start of [
      "ts-node src/index.ts",
      "tsx src/index.ts",
      "nodemon src/index.js",
      "ts-node-dev src/index.ts",
      "node --watch src/index.js",
    ]) {
      const root = await tree({
        "package.json": JSON.stringify({
          name: "svc",
          main: "dist/index.js",
          scripts: { build: "tsc", start },
          dependencies: { express: "^5" },
        }),
      });
      expect((await detectProject(root)).build.startCommand).toBe("node dist/index.js");
    }
  });

  it("keeps start when no built entry point can be inferred", async () => {
    const root = await tree({
      "package.json": JSON.stringify({
        name: "svc",
        main: "src/index.ts",
        scripts: { start: "tsx src/index.ts" },
        dependencies: { express: "^5" },
      }),
    });
    expect((await detectProject(root)).build.startCommand).toBe("npm start");
  });

  it("starts a SvelteKit app built with adapter-node and finds its +server health route", async () => {
    const root = await tree({
      "package.json": JSON.stringify({
        name: "kit",
        type: "module",
        scripts: { build: "vite build", dev: "vite dev" },
        devDependencies: {
          "@sveltejs/adapter-node": "6.0.0",
          "@sveltejs/kit": "3.0.1",
          svelte: "5.57.2",
          vite: "8.3.4",
        },
      }),
      "src/routes/+page.svelte": "<h1>Hi</h1>",
      "src/routes/health/+server.ts":
        "import { json } from '@sveltejs/kit';\nexport const GET = () => json({ status: 'ok' });",
    });
    const facts = await detectProject(root);
    expect(facts.appKind).toBe("ssr");
    expect(facts.port).toBe(3000);
    expect(facts.build.startCommand).toBe("node build");
    expect(facts.healthEndpoint).toBe("/health");
  });

  it("starts a standalone Astro server and finds its endpoint health route", async () => {
    const root = await tree({
      "package.json": JSON.stringify({
        name: "astro-ssr",
        type: "module",
        scripts: { build: "astro build", dev: "astro dev" },
        dependencies: { "@astrojs/node": "11.1.7", astro: "7.3.8" },
      }),
      "astro.config.mjs":
        "import node from '@astrojs/node';\nexport default defineConfig({ output: 'server', adapter: node({ mode: 'standalone' }) });",
      "src/pages/index.astro": "<h1>Hi</h1>",
      "src/pages/health.ts": "export const GET = () => Response.json({ status: 'ok' });",
    });
    const facts = await detectProject(root);
    expect(facts.appKind).toBe("ssr");
    expect(facts.build.startCommand).toBe("node ./dist/server/entry.mjs");
    expect(facts.healthEndpoint).toBe("/health");
  });

  it("does not start an Astro node adapter in middleware mode on its own", async () => {
    const root = await tree({
      "package.json": JSON.stringify({
        name: "astro-mw",
        dependencies: { "@astrojs/node": "11.1.7", astro: "7.3.8" },
      }),
      "astro.config.mjs": "export default defineConfig({ adapter: node({ mode: 'middleware' }) });",
    });
    expect((await detectProject(root)).build.startCommand).toBeUndefined();
  });

  it("detects React Router framework mode as SSR on port 3000 with its serve script", async () => {
    const root = await tree({
      "package.json": JSON.stringify({
        name: "rr",
        type: "module",
        scripts: {
          build: "react-router build",
          dev: "react-router dev",
          start: "react-router-serve ./build/server/index.js",
        },
        dependencies: {
          "@react-router/node": "8.4.0",
          "@react-router/serve": "8.4.0",
          react: "19.3.0",
          "react-dom": "19.3.0",
          "react-router": "8.4.0",
        },
        devDependencies: { "@react-router/dev": "8.4.0", vite: "8.3.4" },
      }),
      "app/routes.ts":
        'import { index, route } from "@react-router/dev/routes";\nexport default [index("routes/home.tsx"), route("health", "routes/health.ts")];',
      "app/routes/health.ts": "export function loader() { return Response.json({}); }",
    });
    const facts = await detectProject(root);
    expect(facts.appKind).toBe("ssr");
    expect(facts.port).toBe(3000);
    expect(facts.frameworks.map((f) => f.name)).toEqual(["react", "react-router", "vite"]);
    expect(facts.build.startCommand).toBe("npm start");
    expect(facts.healthEndpoint).toBe("/health");
  });

  it("treats react-router with @react-router/node as framework mode", async () => {
    const root = await tree({
      "package.json": JSON.stringify({
        name: "rr",
        dependencies: { "@react-router/node": "8", react: "19", "react-router": "8" },
      }),
    });
    expect((await detectProject(root)).appKind).toBe("ssr");
  });

  it("keeps a library-mode react-router SPA static", async () => {
    const root = await tree({
      "package.json": JSON.stringify({
        name: "spa",
        dependencies: { react: "19", "react-router": "8" },
        devDependencies: { vite: "8" },
      }),
    });
    expect((await detectProject(root)).appKind).toBe("static-spa");
  });

  it("keeps an ordinary start script", async () => {
    const root = await tree({
      "package.json": JSON.stringify({
        name: "svc",
        main: "dist/index.js",
        scripts: { start: "node server.js" },
        dependencies: { express: "^5" },
      }),
    });
    expect((await detectProject(root)).build.startCommand).toBe("npm start");
  });
});

describe("health endpoints the plan can check", () => {
  it("uses the endpoint Rails 7.1+ and Laravel 11+ answer by themselves (/up)", async () => {
    const rails = await tree({
      Gemfile: 'source "https://rubygems.org"\ngem "rails", "~> 7.2.0"\n',
      "config/routes.rb": [
        "Rails.application.routes.draw do",
        '  get "up" => "rails/health#show", as: :rails_health_check',
        "end",
      ].join("\n"),
      "app/controllers/application_controller.rb": "class ApplicationController; end\n",
    });
    expect((await detectProject(rails)).healthEndpoint).toBe("/up");
    const laravel = await tree({
      "composer.json": JSON.stringify({ require: { "laravel/framework": "^11.0" } }),
      "bootstrap/app.php": [
        "<?php",
        "return Application::configure(basePath: dirname(__DIR__))",
        "    ->withRouting(",
        "        web: __DIR__.'/../routes/web.php',",
        "        health: '/up',",
        "    )->create();",
      ].join("\n"),
    });
    expect((await detectProject(laravel)).healthEndpoint).toBe("/up");
  });

  it("uses Spring Boot Actuator's /actuator/health, and an explicit code route first", async () => {
    const pom =
      "<project><dependencies><dependency><artifactId>spring-boot-starter-actuator</artifactId></dependency></dependencies></project>\n";
    const spring = await tree({
      "pom.xml": pom,
      "src/main/resources/application.properties": "server.servlet.context-path=/shop\n",
    });
    expect((await detectProject(spring)).healthEndpoint).toBe("/shop/actuator/health");
    const hidden = await tree({
      "pom.xml": pom,
      "src/main/resources/application.yml":
        "management:\n  endpoints:\n    web:\n      exposure:\n        include: info\n",
    });
    expect((await detectProject(hidden)).healthEndpoint).toBeUndefined();
    const express = await tree({
      "package.json": JSON.stringify({ dependencies: { express: "^5" } }),
      "server.js": 'app.get("/healthz", (req, res) => res.send("ok"));\n',
      "config/routes.rb": 'get "up" => "rails/health#show"\n',
    });
    expect((await detectProject(express)).healthEndpoint).toBe("/healthz");
  });

  it("puts a NestJS controller route under the global prefix unless it is excluded", async () => {
    const nest = (call: string) =>
      tree({
        "package.json": JSON.stringify({ dependencies: { "@nestjs/core": "^11" } }),
        "src/main.ts": `async function bootstrap() {\n  const app = await NestFactory.create(AppModule);\n  ${call}\n  await app.listen(3000);\n}\n`,
        "src/health.controller.ts":
          '@Controller("health")\nexport class HealthController {\n  @Get()\n  check() {}\n}\n',
      });
    const endpoint = async (call: string) => (await detectProject(await nest(call))).healthEndpoint;
    expect(await endpoint('app.setGlobalPrefix("api");')).toBe("/api/health");
    for (const excluded of [
      "app.setGlobalPrefix('api', { exclude: ['health'] });",
      "app.setGlobalPrefix('/api/', { exclude: ['/health'] });",
      "app.setGlobalPrefix('api', { exclude: [{ path: 'health', method: RequestMethod.GET }] });",
    ]) {
      expect(await endpoint(excluded), excluded).toBe("/health");
    }
    expect(
      await endpoint("app.setGlobalPrefix('api', { exclude: ['healthz', 'health/(.*)'] });"),
    ).toBe("/api/health");
  });

  it("puts a Next.js route under a literal basePath", async () => {
    const root = await tree({
      "package.json": JSON.stringify({ dependencies: { next: "^15", react: "^19" } }),
      "next.config.mjs": 'export default { basePath: "/docs/" };\n',
      "app/page.tsx": "export default function Page() {}\n",
      "app/api/health/route.ts": "export function GET() {}\n",
    });
    expect((await detectProject(root)).healthEndpoint).toBe("/docs/api/health");
  });
});

describe("the app's own Dockerfile", () => {
  const express = (files: Record<string, string>) =>
    tree({
      "package.json": JSON.stringify({ name: "api", dependencies: { express: "^5" } }),
      "server.js": "app.listen(process.env.PORT);\n",
      ...files,
    });

  it("is never a dev container's or a development, test or local Dockerfile", async () => {
    const root = await express({
      ".devcontainer/Dockerfile": "FROM mcr.microsoft.com/devcontainers/javascript-node:22\n",
      ".devcontainer/devcontainer.json": "{}\n",
      "Dockerfile.dev": "FROM node:22\n",
      "docker/Dockerfile.development": "FROM node:22\n",
      "Dockerfile.test": "FROM node:22\n",
      "Dockerfile.local": "FROM node:22\n",
      "dev.Dockerfile": "FROM node:22\n",
    });
    const facts = await detectProject(root);
    expect(facts.docker.dockerfile).toBeUndefined();
    // Their base images are no evidence of the app's runtime version either.
    expect(facts.runtimeEvidence).toBeUndefined();
  });

  it("is a production Dockerfile anywhere in the app, the shallowest first", async () => {
    const root = await express({
      ".devcontainer/Dockerfile": "FROM node:22\n",
      "Dockerfile.dev": "FROM node:22\n",
      "docker/Dockerfile.prod": "FROM node:24\n",
    });
    expect((await detectProject(root)).docker.dockerfile).toBe("docker/Dockerfile.prod");
  });
});

describe("plain PHP apps", () => {
  const php = (composer: Record<string, unknown>, files: Record<string, string> = {}) =>
    tree({
      "composer.json": JSON.stringify({ name: "acme/site", ...composer }),
      "public/index.php": "<?php\necho 'hello';\n",
      ...files,
    });

  it("is a server-rendered web app on 8080 serving public/, healthy at /", async () => {
    const facts = await detectProject(await php({ require: { php: ">=8.3" } }));
    expect(facts.appKind).toBe("fullstack");
    expect(facts.port).toBe(8080);
    expect(facts.healthEndpoint).toBe("/");
    expect(facts.webRoot).toBe("public");
    expect(facts.frameworks).toEqual([]);
  });

  it("reads none of OpsCrew's own files on a second analyze", async () => {
    const root = await php({ require: { php: ">=8.3", "ext-pdo_mysql": "*" } });
    const before = await detectProject(root);
    await writeTree(root, {
      "opscrew/check/check.mjs":
        "const summary = process.env.GITHUB_STEP_SUMMARY;\nconst tmp = process.env.RUNNER_TEMP;\n",
      "opscrew/runtime/compose.yaml":
        "services:\n  app:\n    image: app\n    ports: ['3000:3000']\n  redis:\n    image: redis:7\n",
      "opscrew/runtime/Dockerfile": "FROM node:20\nEXPOSE 3000\n",
      ".github/workflows/opscrew-deploy.yml":
        "on: push\njobs:\n  deploy:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/setup-node@v4\n        with:\n          node-version: 18\n",
    });
    expect(await detectProject(root)).toEqual(before);
  });

  it("reads a folder named opscrew below the root as an ordinary folder", async () => {
    const root = await tree({
      "package.json": JSON.stringify({ name: "x", dependencies: { express: "^4" } }),
      "index.js": "process.env.SHOWN_VAR",
      "apps/x/opscrew/worker.js": "process.env.NESTED_VAR",
    });
    expect((await detectProject(root)).envVars.map((v) => v.name)).toEqual([
      "NESTED_VAR",
      "SHOWN_VAR",
    ]);
  });

  it("names Symfony and still serves it like a plain PHP app from public/", async () => {
    const facts = await detectProject(
      await php({ require: { php: ">=8.2", "symfony/framework-bundle": "7.3.*" } }),
    );
    expect(facts.frameworks).toEqual([{ name: "symfony", version: "7.3.*", path: "." }]);
    expect(facts.appKind).toBe("fullstack");
    expect(facts.port).toBe(8080);
    expect(facts.healthEndpoint).toBe("/");
    expect(facts.webRoot).toBe("public");
  });

  it("serves WordPress installed with Composer into public/ like a plain PHP app", async () => {
    const facts = await detectProject(
      await php(
        {
          require: { php: ">=8.2", "johnpbloch/wordpress": "^6.8" },
          extra: { "wordpress-install-dir": "public/wp" },
        },
        { "public/wp-config.php": "<?php\n" },
      ),
    );
    expect(facts.frameworks).toEqual([{ name: "wordpress", version: "^6.8", path: "." }]);
    expect(facts.appKind).toBe("fullstack");
    expect(facts.port).toBe(8080);
    expect(facts.healthEndpoint).toBe("/");
    expect(facts.webRoot).toBe("public");
  });

  it("names WordPress installed with Composer (Bedrock's roots/wordpress)", async () => {
    const facts = await detectProject(
      await tree({
        "composer.json": JSON.stringify({
          require: { php: ">=8.2", "roots/wordpress": "^6.8", "roots/bedrock-autoloader": "^1" },
        }),
        "config/application.php": "<?php\n",
        "web/index.php": "<?php\n",
        "web/wp-config.php": "<?php\n",
      }),
    );
    expect(facts.frameworks).toEqual([{ name: "wordpress", version: "^6.8", path: "." }]);
    expect(facts.appKind).toBe("fullstack");
    // Bedrock serves web/, not public/: none of the plain-PHP defaults apply.
    expect(facts.webRoot).toBeUndefined();
    expect(facts.port).toBeUndefined();
    expect(facts.healthEndpoint).toBeUndefined();
  });

  it("stays unknown without public/index.php", async () => {
    const root = await tree({
      "composer.json": JSON.stringify({ require: { php: ">=8.3" } }),
      "index.php": "<?php\necho 'hello';\n",
    });
    const facts = await detectProject(root);
    expect(facts.appKind).toBe("unknown");
    expect(facts.webRoot).toBeUndefined();
  });

  it("needs composer.json: public/index.php beside another manifest stays as today", async () => {
    const root = await tree({
      "package.json": JSON.stringify({ name: "site", dependencies: { lodash: "^4" } }),
      "public/index.php": "<?php\necho 'hello';\n",
      "storage/.gitignore": "*\n!.gitignore\n",
    });
    const facts = await detectProject(root);
    expect(facts.appKind).toBe("unknown");
    expect(facts.port).toBeUndefined();
    expect(facts.webRoot).toBeUndefined();
    expect(facts.files).toBeUndefined();
  });

  it("runs the services of composer.json's required extensions, never require-dev's", async () => {
    const facts = await detectProject(
      await php({
        require: {
          "ext-pdo_mysql": "*",
          "ext-mysqli": "*",
          "ext-pdo_pgsql": "*",
          "ext-pgsql": "*",
          "ext-mongodb": "*",
          "ext-redis": "*",
          "ext-amqp": "*",
        },
      }),
    );
    expect(facts.services.map(({ kind, evidence }) => ({ kind, evidence }))).toEqual([
      { kind: "amqp", evidence: ["dependency:ext-amqp"] },
      { kind: "mongodb", evidence: ["dependency:ext-mongodb"] },
      { kind: "mysql", evidence: ["dependency:ext-mysqli", "dependency:ext-pdo_mysql"] },
      { kind: "postgres", evidence: ["dependency:ext-pdo_pgsql", "dependency:ext-pgsql"] },
      { kind: "redis", evidence: ["dependency:ext-redis"] },
    ]);
    const dev = await detectProject(await php({ "require-dev": { "ext-pdo_mysql": "*" } }));
    expect(dev.services).toEqual([]);
  });

  it("makes a variable optional that PHP code reads with a default, and adds no name", async () => {
    const facts = await detectProject(
      await php(
        { require: {} },
        {
          ".env.example": "DB_HOST=\nDB_PORT=\nDB_NAME=\nDB_USERNAME=\nAPP_URL=\n",
          "src/config.php": [
            "<?php",
            "return [",
            "  'host' => getenv('DB_HOST') ?: 'localhost',",
            "  'port' => $_ENV['DB_PORT'] ?? 3306,",
            "  'name' => env('DB_NAME', 'app'),",
            "  'user' => getenv('DB_USERNAME'),",
            "  'flag' => getenv('EXTRA_FLAG') ?: 'off',",
            "];",
          ].join("\n"),
          // Read again without a default: the variable is required.
          "src/db.php": "<?php\n$host = getenv('DB_HOST');\n$port = $_ENV['DB_PORT'] ?? 3306;\n",
          "assets/app.js": "const name = process.env.DB_NAME;\n",
        },
      ),
    );
    expect(
      Object.fromEntries(facts.envVars.map((v) => [v.name, [v.files, v.hasDefault ?? false]])),
    ).toEqual({
      APP_URL: [[".env.example"], false],
      DB_HOST: [[".env.example"], false],
      DB_NAME: [[".env.example", "assets/app.js"], false],
      DB_PORT: [[".env.example"], true],
      DB_USERNAME: [[".env.example"], false],
    });
  });

  it("keeps its storage/ folder", async () => {
    const facts = await detectProject(
      await php({ require: {} }, { "storage/.gitignore": "*\n!.gitignore\n" }),
    );
    expect(facts.files).toEqual({ dir: "storage" });
    expect((await detectProject(await php({ require: {} }))).files).toBeUndefined();
  });

  it("runs cron.php at the root or bin/cron.php every minute", async () => {
    const root = await detectProject(await php({ require: {} }, { "cron.php": "<?php\n" }));
    expect(root.cronJobs).toEqual([
      { schedule: "* * * * *", command: "php cron.php", source: "cron.php" },
    ]);
    const bin = await detectProject(await php({ require: {} }, { "bin/cron.php": "<?php\n" }));
    expect(bin.cronJobs).toEqual([
      { schedule: "* * * * *", command: "php bin/cron.php", source: "cron.php" },
    ]);
  });
});

describe("Laravel apps", () => {
  const SAIL_DOCKERFILE = [
    "FROM ubuntu:24.04",
    'LABEL maintainer="Taylor Otwell"',
    "WORKDIR /var/www/html",
    "RUN apt-get update && apt-get install -y supervisor php8.4-cli",
    "COPY start-container /usr/local/bin/start-container",
    "COPY supervisord.conf /etc/supervisor/conf.d/supervisord.conf",
    "EXPOSE 80/tcp",
    'ENTRYPOINT ["start-container"]',
    "",
  ].join("\n");
  const laravel = (composer: Record<string, unknown>, files: Record<string, string> = {}) =>
    tree({
      "composer.json": JSON.stringify({
        name: "acme/orders",
        require: { "laravel/framework": "^12.0" },
        ...composer,
      }),
      "public/index.php": "<?php\n",
      ...files,
    });
  const sail = { "require-dev": { "laravel/sail": "^1.41" } };

  it("does not take Sail's runtime Dockerfile or its port, and keeps its compose services", async () => {
    const facts = await detectProject(
      await laravel(sail, {
        "docker/8.4/Dockerfile": SAIL_DOCKERFILE,
        "compose.yaml": "services:\n  redis:\n    image: 'redis:alpine'\n",
        ".env.example": "CACHE_STORE=redis\n",
      }),
    );
    expect(facts.docker.dockerfile).toBeUndefined();
    expect(facts.docker.compose).toBe("compose.yaml");
    expect(facts.port).toBe(8000);
    expect(facts.build.workdir).toBeUndefined();
    expect(facts.services.find((service) => service.kind === "redis")?.evidence).toContain(
      "compose-image:redis",
    );
  });

  it("never asks for Sail's development settings WWWUSER and WWWGROUP", async () => {
    const facts = await detectProject(join(FIXTURES, "laravel-sail"));
    const sailSettings = facts.envVars.filter((v) => ["WWWUSER", "WWWGROUP"].includes(v.name));
    expect(sailSettings.map((v) => [v.name, v.hasDefault])).toEqual([
      ["WWWGROUP", true],
      ["WWWUSER", true],
    ]);
    const noSail = await detectProject(
      await laravel({}, { ".env.example": "WWWUSER=1000\nWWWGROUP=1000\n" }),
    );
    expect(noSail.envVars.every((v) => v.hasDefault === undefined)).toBe(true);
  });

  it("still takes a Dockerfile at the root, and Sail's without Sail or another one", async () => {
    const root = await detectProject(
      await laravel(sail, {
        Dockerfile: "FROM php:8.4-fpm\nEXPOSE 9000\n",
        "docker/8.4/Dockerfile": SAIL_DOCKERFILE,
      }),
    );
    expect(root.docker.dockerfile).toBe("Dockerfile");
    expect(root.port).toBe(9000);
    const noSail = await detectProject(
      await laravel({}, { "docker/8.4/Dockerfile": SAIL_DOCKERFILE }),
    );
    expect(noSail.docker.dockerfile).toBe("docker/8.4/Dockerfile");
    const own = await detectProject(
      await laravel(sail, { "docker/prod/Dockerfile": "FROM php:8.4\nEXPOSE 8080\n" }),
    );
    expect(own.docker.dockerfile).toBe("docker/prod/Dockerfile");
    expect(own.port).toBe(8080);
  });

  it("makes a variable optional that config/*.php reads with a default", async () => {
    const facts = await detectProject(
      await laravel(
        {},
        {
          ".env.example":
            "DB_HOST=127.0.0.1\nDB_PASSWORD=\nREDIS_PASSWORD=null\nAPP_KEY=\nLOG_LEVEL=debug\n",
          "config/database.php": [
            "<?php",
            "return [",
            "  'host' => env('DB_HOST', '127.0.0.1'),",
            "  'password' => env('DB_PASSWORD', ''),",
            "  'redis' => env('REDIS_PASSWORD', NULL),",
            "];",
          ].join("\n"),
          "config/app.php":
            "<?php\nreturn ['key' => env('APP_KEY'), 'level' => env(\"LOG_LEVEL\", 'debug')];\n",
        },
      ),
    );
    expect(Object.fromEntries(facts.envVars.map((v) => [v.name, v.hasDefault ?? false]))).toEqual({
      APP_KEY: false,
      DB_HOST: true,
      DB_PASSWORD: false,
      LOG_LEVEL: true,
      REDIS_PASSWORD: false,
    });
  });

  it("makes a variable optional that Laravel's own config reads with a default, unless the app publishes that file", async () => {
    // Laravel 11 and later read the config files an app does not publish from the framework.
    const facts = await detectProject(
      await laravel(
        {},
        {
          ".env.example": [
            "MAIL_MAILER=log",
            "MAIL_HOST=127.0.0.1",
            "MAIL_USERNAME=",
            "SESSION_DRIVER=database",
            "SESSION_SECURE_COOKIE=true",
            "CACHE_STORE=database",
            "QUEUE_CONNECTION=database",
            "APP_KEY=",
            "SHOP_API_TOKEN=",
            "",
          ].join("\n"),
          // The app publishes its own queue settings, which read the connection without a default.
          "config/queue.php": "<?php\nreturn ['default' => env('QUEUE_CONNECTION')];\n",
        },
      ),
    );
    expect(Object.fromEntries(facts.envVars.map((v) => [v.name, v.hasDefault ?? false]))).toEqual({
      APP_KEY: false,
      CACHE_STORE: true,
      MAIL_HOST: true,
      MAIL_MAILER: true,
      MAIL_USERNAME: false,
      QUEUE_CONNECTION: false,
      SESSION_DRIVER: true,
      SESSION_SECURE_COOKIE: false,
      SHOP_API_TOKEN: false,
    });
  });

  it("gives the SQL database DB_CONNECTION chose DB_URL, which Laravel reads, when the example comments out DB_HOST", async () => {
    // As `laravel new` writes it: the connection set, its parts commented out.
    const example = (connection: string, ...lines: string[]) => ({
      ".env.example": [
        `DB_CONNECTION=${connection}`,
        "# DB_HOST=127.0.0.1",
        "# DB_PORT=3306",
        "# DB_DATABASE=laravel",
        "# DB_USERNAME=root",
        "# DB_PASSWORD=",
        ...lines,
        "",
      ].join("\n"),
    });
    for (const [connection, kind] of [
      ["pgsql", "postgres"],
      ["mysql", "mysql"],
      ["mariadb", "mariadb"],
    ] as const) {
      const facts = await detectProject(await laravel({}, example(connection)));
      expect(facts.services, connection).toEqual([
        { kind, evidence: [`env:DB_CONNECTION=${connection}`], variable: "DB_URL" },
      ]);
    }
    // The split settings, or a URL variable the app names, stay what the app reads.
    const split = await detectProject(await laravel({}, example("pgsql", "DB_HOST=127.0.0.1")));
    expect(split.services[0]?.variable).toBeUndefined();
    const own = await detectProject(await laravel({}, example("pgsql", "DATABASE_URL=")));
    expect(own.services[0]?.variable).toBe("DATABASE_URL");
    const sqlite = await detectProject(await laravel({}, example("sqlite")));
    expect(sqlite.services.map((service) => service.variable)).toEqual([undefined]);
  });

  it("keeps its uploads in storage/app, apart from SQLite's folder", async () => {
    const facts = await detectProject(await laravel({}));
    expect(facts.files).toEqual({ dir: "storage/app" });
    const sqlite = await detectProject(
      await laravel({}, { ".env.example": "DB_CONNECTION=sqlite\n" }),
    );
    expect(sqlite.files).toEqual({ dir: "storage/app" });
    expect(sqlite.sqlite?.dir).toBe("database");
  });

  it("gets none of a plain PHP app's web root, front-page health path or cron.php job", async () => {
    const facts = await detectProject(
      await laravel({}, { "storage/.gitignore": "*\n", "bin/cron.php": "<?php\n" }),
    );
    expect(facts.port).toBe(8000);
    expect(facts.webRoot).toBeUndefined();
    expect(facts.healthEndpoint).toBeUndefined();
    expect(facts.cronJobs).toBeUndefined();
    expect(facts.files).toEqual({ dir: "storage/app" });
  });

  it("stays a PHP app with its migrations beside its own Dockerfile and a tooling Python script", async () => {
    const facts = await detectProject(
      await laravel(
        {},
        {
          artisan: "#!/usr/bin/env php\n<?php\n",
          "database/migrations/0001_01_01_000000_create_users_table.php": "<?php\n",
          Dockerfile: "FROM php:8.4-cli\nWORKDIR /app\nEXPOSE 8080\n",
          "package.json": JSON.stringify({ private: true, scripts: { build: "vite build" } }),
          "resources/js/app.ts": "export {};\n",
          ".tooling/scripts/sections.py": "print('tooling')\n",
        },
      ),
    );
    expect(facts.languages).toEqual(["php", "typescript"]);
    expect(facts.docker.dockerfile).toBe("Dockerfile");
    expect(facts.build.releaseCommand).toBe("php artisan migrate --force");
  });

  it("answers a Route::get health route of routes/*.php", async () => {
    const facts = await detectProject(
      await laravel(
        {},
        {
          "routes/web.php":
            "<?php\nRoute::get('/', fn () => view('welcome'));\nRoute::get(\"/ping\", fn () => 'pong');\n",
        },
      ),
    );
    expect(facts.healthEndpoint).toBe("/ping");
  });
});

describe("non-app env var filtering (#202)", () => {
  it("ignores env vars in tests/, e2e/, fixtures/, docs/, and test files while keeping runtime code, config/, tools/, and .env.example", async () => {
    const dir = await tree({
      "package.json": JSON.stringify({
        name: "app",
        dependencies: { express: "^5.0.0" },
        scripts: { start: "node src/server.js" },
      }),
      ".env.example": "EXAMPLE_API_URL=\n",
      "src/server.ts": "export const db = process.env.DATABASE_URL;\n",
      "config/queue.ts": "export const q = process.env.QUEUE_TIMEOUT ?? '30';\n",
      "tools/build-config.ts": "export const url = process.env.BUILD_ASSET_URL;\n",
      "src/server.test.ts": "export const testPw = process.env.TEST_ONLY_PASSWORD;\n",
      "tests/e2e/smoke.spec.ts": "export const e2e = process.env.SMOKE_TEST_EMAIL;\n",
      "tests/.env.example": "TEST_EXAMPLE_VAR=\n",
      "fixtures/sample.ts": "export const fix = process.env.FIXTURE_ONLY_VAR;\n",
      "docs/snippet.ts": "export const doc = process.env.DOCS_SAMPLE_KEY;\n",
    });
    const facts = await detectProject(dir);
    expect(facts.envVars.map((v) => v.name)).toEqual([
      "BUILD_ASSET_URL",
      "DATABASE_URL",
      "EXAMPLE_API_URL",
      "QUEUE_TIMEOUT",
    ]);
  });

  it("keeps plugins/ env vars for Nuxt apps where plugins/ is runtime code", async () => {
    const dir = await tree({
      "package.json": JSON.stringify({
        name: "nuxt-app",
        dependencies: { nuxt: "^3.14.0" },
        scripts: { build: "nuxt build", start: "node .output/server/index.mjs" },
      }),
      "plugins/api.ts": "export const key = process.env.NUXT_API_KEY;\n",
      "tests/api.test.ts": "export const fake = process.env.TEST_ONLY_KEY;\n",
    });
    const facts = await detectProject(dir);
    expect(facts.envVars.map((v) => v.name)).toEqual(["NUXT_API_KEY"]);
  });

  it("keeps plugins/ env vars for Fastify apps that autoload runtime plugins", async () => {
    const dir = await tree({
      "package.json": JSON.stringify({
        name: "fastify-app",
        dependencies: { fastify: "^5.0.0", "@fastify/autoload": "^6.0.0" },
        scripts: { start: "fastify start -l info app.js" },
      }),
      "routes/root.js": "export default async () => ({ app: process.env.APP_NAME });\n",
      "plugins/db.js":
        "export const db = process.env.DATABASE_URL;\nexport const secret = process.env.SESSION_SECRET;\n",
      "test/routes/root.test.js": "export const unused = process.env.TEST_DB_URL;\n",
    });
    const facts = await detectProject(dir);
    expect(facts.envVars.map((v) => v.name)).toEqual([
      "APP_NAME",
      "DATABASE_URL",
      "SESSION_SECRET",
    ]);
  });

  it("keeps env vars for an app rooted in sites/docs while excluding nested docs/ and tests/", async () => {
    const dir = await tree({
      "package.json": JSON.stringify({ name: "mono", private: true, workspaces: ["sites/*"] }),
      "sites/docs/package.json": JSON.stringify({
        name: "docs-site",
        dependencies: { express: "^5.0.0" },
        scripts: { start: "node src/index.js" },
      }),
      "sites/docs/src/index.ts": "export const key = process.env.DOCS_SEARCH_KEY;\n",
      "sites/docs/docs/example.ts": "export const sample = process.env.NESTED_DOC_SAMPLE;\n",
      "sites/docs/tests/search.test.ts": "export const testKey = process.env.DOCS_TEST_KEY;\n",
    });
    const facts = await detectProject(dir, { appDir: "sites/docs", rootFiles: false });
    expect(facts.envVars.map((v) => v.name)).toEqual(["DOCS_SEARCH_KEY"]);
  });

  it("classifies APP_KEY, APP_KEYS and APP_PREVIOUS_KEYS as secrets while keeping DB_FOREIGN_KEYS plain (#487)", async () => {
    const dir = await tree({
      "package.json": JSON.stringify({
        name: "keyring-app",
        dependencies: { express: "^5.0.0" },
        scripts: { start: "node server.js" },
      }),
      ".env.example": ["APP_KEY=", "APP_KEYS=", "APP_PREVIOUS_KEYS=", "DB_FOREIGN_KEYS=", ""].join(
        "\n",
      ),
    });
    const facts = await detectProject(dir);
    const byName = Object.fromEntries(facts.envVars.map((v) => [v.name, v.secretLikely]));
    expect(byName).toEqual({
      APP_KEY: true,
      APP_KEYS: true,
      APP_PREVIOUS_KEYS: true,
      DB_FOREIGN_KEYS: false,
    });
  });
});

// #629: the port of a static site whose own Dockerfile serves it.
describe("a static site's port", () => {
  const site = (files: Record<string, string>) =>
    tree({
      "package.json": JSON.stringify({
        name: "site",
        scripts: { build: "vite build" },
        devDependencies: { vite: "^7" },
      }),
      "index.html": "<!doctype html>\n",
      ...files,
    });

  it("is the one its own Dockerfile exposes, else none", async () => {
    const nginx = "FROM nginx:1.29\nCOPY dist /usr/share/nginx/html\n";
    const exposed = await detectProject(await site({ Dockerfile: `${nginx}EXPOSE 80\n` }));
    expect(exposed).toMatchObject({ appKind: "static-spa", port: 80 });
    expect((await detectProject(await site({ Dockerfile: nginx }))).port).toBeUndefined();
    // Only the last stage is in the image.
    const stages = `FROM node:24 AS dev\nEXPOSE 5173\n${nginx}`;
    const last = await detectProject(await site({ Dockerfile: `${stages}EXPOSE 8081\n` }));
    expect(last.port).toBe(8081);
    expect((await detectProject(await site({ Dockerfile: stages }))).port).toBeUndefined();
    expect((await detectProject(await site({}))).port).toBeUndefined();
  });
});

it("takes nothing from another worktree or an editor's folder (#804)", async () => {
  const root = await tree({
    ".git/HEAD": "ref: refs/heads/main\n",
    ".git/refs/heads/main": "",
    "package.json": '{"name":"shop","scripts":{"start":"node index.js"}}',
    "index.js": "console.log(process.env.API_URL);\n",
    ".env.example": "API_URL=\n",
    ".claude/worktrees/other/.git": "gitdir: /gone/.git/worktrees/other\n",
    ".claude/worktrees/other/.env.example": "ONLY_IN_WORKTREE=\n",
    ".claude/worktrees/other/Dockerfile": "FROM node:24\n",
    "copy/.git": "gitdir: /gone/.git/worktrees/copy\n",
    "copy/package.json": '{"name":"copy","dependencies":{"express":"^5.0.0"}}',
    "copy/index.js": "console.log(process.env.ONLY_IN_COPY);\n",
    ".vscode/task.js": "console.log(process.env.ONLY_IN_EDITOR);\n",
  });
  const facts = await detectProject(root);
  expect(facts.envVars.map((variable) => variable.name)).toEqual(["API_URL"]);
  expect(facts.docker.dockerfile).toBeUndefined();
  expect(facts.frameworks).toEqual([]);
});
