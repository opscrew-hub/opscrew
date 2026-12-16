import { afterEach, describe, expect, it } from "vitest";
import {
  builtInHealthEndpoint,
  detectPhpRuntime,
  detectProject,
  detectSite,
  inspectDjangoTrustedProxy,
  inspectUvicornTrustedProxy,
} from "./index";
import { readUnits } from "./manifests";
import { scanSource } from "./sources";
import { makeTree, removeTree } from "./test-helpers";

/**
 * Line-anchored patterns (`^…` with the `m` flag) must stay on their own line: a leading `\s*`
 * also matches line breaks, so on a file with many blank lines every line start would rescan all
 * the blank lines after it. Each case below feeds an entry point its normal files with
 * `{{PAD}}` replaced by 200,000 blank lines (placed before a line the pattern doesn't match, so
 * the scan can't stop early), and checks that the result is the same as without them and comes
 * back quickly, with LF and with CRLF line ends.
 */
const BLANK_LINES = 200_000;
const LIMIT_MS = 1_000;

type Files = Record<string, string>;

const roots: string[] = [];
async function tree(files: Files): Promise<string> {
  const root = await makeTree(files, "line-patterns");
  roots.push(root);
  return root;
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map(removeTree));
});

/** `files` with `{{PAD}}` removed or replaced by blank lines, and `eol` as the line end. */
function variant(files: Files, padded: boolean, eol: string): Files {
  const pad = padded ? "\n".repeat(BLANK_LINES) : "";
  return Object.fromEntries(
    Object.entries(files).map(([path, text]) => [
      path,
      text.replaceAll("{{PAD}}", pad).replaceAll("\n", eol),
    ]),
  );
}

/** Checks `run` gives `expected` on `files`, and the same, quickly, with the blank lines. */
async function expectUnchanged<T>(files: Files, run: (files: Files) => Promise<T>, expected: T) {
  for (const eol of ["\n", "\r\n"]) {
    expect(await run(variant(files, false, eol))).toEqual(expected);
    const padded = variant(files, true, eol);
    const started = performance.now();
    const result = await run(padded);
    const elapsed = performance.now() - started;
    expect(result).toEqual(expected);
    expect(elapsed).toBeLessThan(LIMIT_MS);
  }
}

/** Runs `detectProject` on a temporary tree of `files` and picks a part of its facts. */
function facts<T>(pick: (facts: Awaited<ReturnType<typeof detectProject>>) => T) {
  return async (files: Files) => pick(await detectProject(await tree(files)));
}

const TIMEOUT = 60_000;

describe("line-anchored patterns on files with many blank lines", () => {
  it(
    "reads a Dockerfile's EXPOSE",
    async () => {
      await expectUnchanged(
        {
          "package.json": JSON.stringify({
            name: "api",
            scripts: { start: "node server.js" },
            dependencies: { express: "^5.0.0" },
          }),
          "server.js": 'require("express")().listen(process.env.PORT);\n',
          Dockerfile: 'FROM node:22\n{{PAD}}WORKDIR /app\nEXPOSE 4000\nCMD ["node", "server.js"]\n',
        },
        facts((f) => f.port),
        4000,
      );
    },
    TIMEOUT,
  );

  it(
    "recognizes Laravel Sail's runtime Dockerfile",
    async () => {
      await expectUnchanged(
        {
          "composer.json": JSON.stringify({
            name: "acme/orders",
            require: { "laravel/framework": "^12.0" },
            "require-dev": { "laravel/sail": "^1.41" },
          }),
          "public/index.php": "<?php\n",
          "docker/8.4/Dockerfile": [
            "FROM ubuntu:24.04",
            "{{PAD}}RUN apt-get update && apt-get install -y supervisor php8.4-cli",
            "COPY start-container /usr/local/bin/start-container",
            "COPY supervisord.conf /etc/supervisor/conf.d/supervisord.conf",
            "EXPOSE 80/tcp",
            'ENTRYPOINT ["start-container"]',
            "",
          ].join("\n"),
        },
        facts((f) => ({ dockerfile: f.docker.dockerfile, port: f.port })),
        { dockerfile: undefined, port: 8000 },
      );
    },
    TIMEOUT,
  );

  it(
    "reads Gradle dependencies and version-catalog aliases",
    async () => {
      await expectUnchanged(
        {
          "build.gradle.kts": [
            "plugins {",
            "    java",
            "{{PAD}}    application",
            "}",
            "dependencies {",
            "    implementation(",
            '{{PAD}}        "org.postgresql:postgresql:42.7.4"',
            "    )",
            "{{PAD}}    implementation(libs.spring.kafka)",
            "    testImplementation(libs.nats)",
            "}",
          ].join("\n"),
          "gradle/libs.versions.toml": [
            "[libraries]",
            'spring-kafka = { module = "org.springframework.kafka:spring-kafka", version = "3.3.0" }',
            'nats = { group = "io.nats", name = "jnats", version = "2.20.0" }',
            "",
          ].join("\n"),
        },
        async (files) =>
          (await readUnits(Object.keys(files), async (path) => files[path]))[0]?.dependencies,
        [
          { ecosystem: "maven", name: "io.nats:jnats", dev: true, extras: [] },
          {
            ecosystem: "maven",
            name: "org.postgresql:postgresql",
            version: "42.7.4",
            dev: false,
            extras: [],
          },
          {
            ecosystem: "maven",
            name: "org.springframework.kafka:spring-kafka",
            dev: false,
            extras: [],
          },
        ],
      );
    },
    TIMEOUT,
  );

  it(
    "reads Octane's server from .env.example",
    async () => {
      await expectUnchanged(
        {
          "composer.json": JSON.stringify({
            require: { "laravel/framework": "^12.0", "laravel/octane": "^2.6" },
          }),
          ".env.example": "{{PAD}}APP_NAME=Laravel\nOCTANE_SERVER=swoole # or frankenphp\n",
        },
        async (files) => (await detectPhpRuntime(await tree(files))).octane,
        { server: "swoole" },
      );
    },
    TIMEOUT,
  );

  it(
    "finds goose's annotated SQL migrations",
    async () => {
      await expectUnchanged(
        {
          "go.mod":
            "module example.com/api\n\ngo 1.24\n\nrequire (\n\tgithub.com/pressly/goose/v3 v3.24.0\n)\n",
          "main.go": "package main\n\nfunc main() {}\n",
          "db/migrations/20240101000000_init.sql":
            "{{PAD}}-- The first table.\n-- +goose Up\nCREATE TABLE a();\n",
        },
        facts((f) => f.build.releaseCommand),
        'goose -dir db/migrations postgres "$DATABASE_URL" up',
      );
    },
    TIMEOUT,
  );

  it(
    "finds Yoyo's Python migration steps",
    async () => {
      const database = `"$(printf %s "$DATABASE_URL" | sed 's#^postgres://#postgresql://#')"`;
      await expectUnchanged(
        {
          "requirements.txt": "flask\nyoyo-migrations\npsycopg2\n",
          "app.py": "from fastapi import FastAPI\napp = FastAPI()\n",
          "migrations/0001_users.py": `{{PAD}}"""Users."""\nfrom yoyo import step\nsteps = [step('CREATE TABLE a()')]\n`,
        },
        facts((f) => f.build.releaseCommand),
        `yoyo apply --batch --database ${database} migrations`,
      );
    },
    TIMEOUT,
  );

  it(
    "reads the Gemfile's Ruby version",
    async () => {
      await expectUnchanged(
        {
          Gemfile:
            '{{PAD}}source "https://rubygems.org"\nruby "3.4.2"\n\ngem "rails", "~> 8.1.4"\n',
        },
        facts((f) => f.runtimeVersions),
        { ruby: "3.4.2" },
      );
    },
    TIMEOUT,
  );

  it(
    "follows Hugo's publishDir",
    async () => {
      await expectUnchanged(
        {
          "config.toml": '{{PAD}}title = "Example"\npublishDir = "build/site"\n',
          "content/about.md": "# About\n",
        },
        async (files) => {
          const root = await tree(files);
          return (await detectSite(root, await detectProject(root)))?.outputDir;
        },
        "build/site",
      );
    },
    TIMEOUT,
  );

  it(
    "scans a source file for Dramatiq actors and sqlite3 imports",
    async () => {
      await expectUnchanged(
        {
          "tasks.py":
            "import dramatiq\n{{PAD}}def helper(): ...\n@dramatiq.actor\ndef send(): ...\nimport sqlite3\n",
        },
        async (files) => {
          const signals = scanSource(files["tasks.py"] as string);
          return { markers: signals.markers, usesSqlite: signals.usesSqlite };
        },
        { markers: ["dramatiq-actor"], usesSqlite: true },
      );
    },
    TIMEOUT,
  );

  it(
    "finds Rails' built-in health route",
    async () => {
      await expectUnchanged(
        {
          "config/routes.rb":
            'Rails.application.routes.draw do\n{{PAD}}  root "home#index"\n  get "up" => "rails/health#show", as: :rails_health_check\nend\n',
        },
        async (files) => builtInHealthEndpoint(files),
        "/up",
      );
    },
    TIMEOUT,
  );

  it(
    "flags Django's file sessions and local uploads",
    async () => {
      const settings = [
        "{{PAD}}SECRET_KEY = 'dev-only'",
        "# Sessions",
        "SESSION_ENGINE = 'django.contrib.sessions.backends.file'",
        "MEDIA_ROOT = BASE_DIR / 'media'",
        "",
      ].join("\n");
      await expectUnchanged(
        {
          "requirements.txt": "Django==5.1\n",
          "manage.py": "#!/usr/bin/env python\n",
          "mysite/settings.py": settings,
          "mysite/settings/production.py": settings,
        },
        facts((f) => f.statelessIssues?.map((issue) => [issue.kind, issue.evidence])),
        [
          ["local-sessions", "SESSION_ENGINE=django.contrib.sessions.backends.file"],
          ["local-uploads", "MEDIA_ROOT (without django-storages)"],
        ],
      );
    },
    TIMEOUT,
  );

  it(
    "flags Laravel's file sessions in config/session.php",
    async () => {
      await expectUnchanged(
        {
          "composer.json": JSON.stringify({
            name: "acme/laravel-app",
            require: { php: "^8.3", "laravel/framework": "^11.0" },
          }),
          "config/session.php":
            "<?php\n{{PAD}}return [\n    // Sessions\n    'driver' => env('SESSION_DRIVER', 'file'),\n];\n",
        },
        facts((f) => f.statelessIssues?.map((issue) => [issue.kind, issue.evidence])),
        [["local-sessions", "SESSION_DRIVER=file"]],
      );
    },
    TIMEOUT,
  );

  it(
    "finds Rails' production SQLite databases",
    async () => {
      await expectUnchanged(
        {
          Gemfile: 'gem "rails", "~> 8.0"\ngem "sqlite3", ">= 2.1"\n',
          "config/database.yml": [
            "default: &default",
            "  adapter: sqlite3",
            "production:",
            "  primary:",
            "{{PAD}}    <<: *default",
            "    database: storage/production.sqlite3",
            "",
          ].join("\n"),
        },
        facts((f) => f.sqlite?.paths),
        ["storage/production.sqlite3"],
      );
    },
    TIMEOUT,
  );

  it(
    "reads Django's SECURE_PROXY_SSL_HEADER",
    async () => {
      await expectUnchanged(
        {
          "settings.py":
            '{{PAD}}DEBUG = False\nSECURE_PROXY_SSL_HEADER = ("HTTP_X_FORWARDED_PROTO", "https")\n',
        },
        async (files) => inspectDjangoTrustedProxy(files["settings.py"] as string).state,
        "safe",
      );
    },
    TIMEOUT,
  );

  it(
    "reads uvicorn's FORWARDED_ALLOW_IPS and command in a Dockerfile",
    async () => {
      await expectUnchanged(
        {
          Dockerfile:
            '{{PAD}}FROM python:3.13\nENV FORWARDED_ALLOW_IPS="*"\nCMD ["uvicorn", "app:app"]\n',
        },
        async (files) =>
          inspectUvicornTrustedProxy("Dockerfile", files.Dockerfile as string)?.state,
        "unsafe-wildcard",
      );
    },
    TIMEOUT,
  );
});
