import { describe, expect, it } from "vitest";
import { detectProject } from "./detect";
import { makeTree, removeTree } from "./test-helpers";
import {
  dockerfileBase,
  dockerfileStorage,
  dockerfileUser,
  dockerfileWorkdir,
  fileCapabilityNote,
} from "./workdir";

describe("dockerfileWorkdir", () => {
  it("reads the last WORKDIR of the last stage, resolving relative ones", () => {
    const text = [
      "FROM node:24 AS build",
      "WORKDIR /build",
      "RUN npm ci",
      "",
      "# The runtime stage.",
      "FROM node:24-slim",
      "WORKDIR /srv",
      "WORKDIR app/",
      "COPY --from=build /build ./",
      'CMD ["node", "server.js"]',
    ].join("\n");
    expect(dockerfileWorkdir(text)).toBe("/srv/app");
    expect(dockerfileWorkdir('FROM python:3.13\nworkdir "/opt/app"\n')).toBe("/opt/app");
    expect(dockerfileWorkdir("FROM node:24\nWORKDIR /a\nWORKDIR ../b\n")).toBe("/b");
  });

  it("is unknown without a WORKDIR in the last stage, a relative one alone, or a variable", () => {
    expect(dockerfileWorkdir("FROM node:24 AS build\nWORKDIR /app\nFROM nginx\n")).toBeUndefined();
    expect(dockerfileWorkdir("FROM node:24\nWORKDIR app\n")).toBeUndefined();
    expect(dockerfileWorkdir("FROM node:24\nWORKDIR $APP_HOME\n")).toBeUndefined();
    expect(dockerfileWorkdir("FROM node:24\nWORKDIR /srv\nWORKDIR $DIR/app\n")).toBeUndefined();
    // A later absolute WORKDIR is known again.
    expect(dockerfileWorkdir("FROM node:24\nWORKDIR $APP\nWORKDIR /app\n")).toBe("/app");
  });

  it("inherits WORKDIR from parent stages referenced by FROM <alias>", () => {
    const octane = [
      "FROM dunglas/frankenphp:1-php8.4 AS base",
      "WORKDIR /app",
      "FROM node:22 AS assets",
      "WORKDIR /frontend",
      "RUN npm run build",
      "FROM base AS prod",
      "COPY --from=assets /frontend/dist ./public",
      'CMD ["php", "artisan", "octane:frankenphp"]',
    ].join("\n");
    expect(dockerfileWorkdir(octane)).toBe("/app");

    // Multi-hop inheritance with a relative WORKDIR, --platform flag, and case-insensitive alias.
    const multiHop = [
      "FROM php:8.4-cli AS Base",
      "WORKDIR /srv",
      "FROM --platform=$BUILDPLATFORM base AS middle",
      "WORKDIR app",
      "FROM MIDDLE AS runtime",
      "WORKDIR public",
    ].join("\n");
    expect(dockerfileWorkdir(multiHop)).toBe("/srv/app/public");

    // Child stage overriding inherited WORKDIR with a variable makes it unknown again.
    expect(
      dockerfileWorkdir("FROM php:8.4 AS base\nWORKDIR /app\nFROM base\nWORKDIR $SUB\n"),
    ).toBeUndefined();
  });

  it("fileCapabilityNote handles setcap -r in either base or final stage across FROM <alias>", () => {
    const droppedInFinal = [
      "FROM dunglas/frankenphp:1-php8.4 AS base",
      "WORKDIR /app",
      "FROM base AS prod",
      "RUN setcap -r /usr/local/bin/frankenphp",
    ].join("\n");
    expect(fileCapabilityNote(droppedInFinal, "Dockerfile")).toBeUndefined();

    const droppedInBase = [
      "FROM dunglas/frankenphp:1-php8.4 AS base",
      "RUN setcap -r /usr/local/bin/frankenphp",
      "FROM base AS prod",
      "WORKDIR /app",
    ].join("\n");
    expect(fileCapabilityNote(droppedInBase, "Dockerfile")).toBeUndefined();

    const notDropped = [
      "FROM dunglas/frankenphp:1-php8.4 AS base",
      "WORKDIR /app",
      "FROM base AS prod",
    ].join("\n");
    expect(fileCapabilityNote(notDropped, "Dockerfile")).toContain("cap_net_bind_service");
  });

  it("inherits VOLUME and ENV storage folders from parent stages via FROM <alias>", () => {
    const text = [
      "FROM dunglas/frankenphp:1-php8.4 AS base",
      "WORKDIR /app",
      "VOLUME /app/storage",
      "ENV SQLITE_PATH=/var/lib/app/db.sqlite",
      "FROM node:22 AS assets",
      "VOLUME /ignored-builder-vol",
      "FROM base AS prod",
      "COPY --from=assets /dist ./public",
    ].join("\n");
    expect(dockerfileStorage(text)).toEqual({
      sqliteDirs: ["/var/lib/app"],
      filesDirs: ["storage"],
    });
  });

  it("is in the facts of an app with its own Dockerfile", async () => {
    const root = await makeTree(
      {
        "package.json": JSON.stringify({ name: "api", dependencies: { express: "^5.0.0" } }),
        Dockerfile: "FROM node:24-alpine\nWORKDIR /usr/src/app\nCOPY . .\nCMD node server.js\n",
      },
      "workdir",
    );
    try {
      expect((await detectProject(root)).build.workdir).toBe("/usr/src/app");
    } finally {
      await removeTree(root);
    }
  });
});

describe("fileCapabilityNote", () => {
  it("warns of a FrankenPHP or Caddy base image, named with the binary and how to drop it", () => {
    const franken = fileCapabilityNote(
      [
        "FROM composer:2 AS vendor",
        "RUN composer install",
        `FROM dunglas/frankenphp:1-php8.4-bookworm@sha256:${"a".repeat(64)}`,
        "COPY --from=vendor /src /app",
      ].join("\n"),
      "Dockerfile",
    );
    expect(franken).toContain("Dockerfile builds on dunglas/frankenphp");
    expect(franken).toContain("cap_net_bind_service");
    expect(franken).toContain("cap_drop: ALL");
    expect(franken).toContain("`RUN setcap -r /usr/local/bin/frankenphp`");
    expect(franken).toContain(
      "`RUN cp /usr/local/bin/frankenphp /tmp/frankenphp && mv /tmp/frankenphp /usr/local/bin/frankenphp`",
    );
    // Through a stage alias, with a platform flag and a registry.
    const caddy = fileCapabilityNote(
      "FROM --platform=$BUILDPLATFORM docker.io/library/caddy:2-alpine AS web\nFROM web\n",
      "docker/Dockerfile",
    );
    expect(caddy).toContain("docker/Dockerfile builds on docker.io/library/caddy");
    expect(caddy).toContain("`RUN setcap -r /usr/bin/caddy`");
  });

  it("says nothing when the Dockerfile drops the capability, or builds on another image", () => {
    const base = "FROM dunglas/frankenphp:1-php8.4\n";
    expect(
      fileCapabilityNote(`${base}RUN setcap -r /usr/local/bin/frankenphp\n`, "Dockerfile"),
    ).toBeUndefined();
    expect(
      fileCapabilityNote(
        `${base}RUN cp /usr/local/bin/frankenphp /tmp/frankenphp \\\n  && mv /tmp/frankenphp /usr/local/bin/frankenphp\n`,
        "Dockerfile",
      ),
    ).toBeUndefined();
    // Only the last stage runs: a Caddy build stage is not the app's image.
    expect(
      fileCapabilityNote(
        "FROM caddy:2 AS files\nFROM php:8.4-cli\nCOPY --from=files /srv /srv\n",
        "Dockerfile",
      ),
    ).toBeUndefined();
    expect(fileCapabilityNote("FROM caddy-builder:2\n", "Dockerfile")).toBeUndefined();
  });

  it("still warns when the Dockerfile adds the capability, or copies other files", () => {
    const franken = "FROM dunglas/frankenphp:1-php8.4\n";
    for (const line of [
      // FrankenPHP's non-root setup adds the capability, which cap_drop ALL cannot grant.
      "RUN setcap CAP_NET_BIND_SERVICE=+eip /usr/local/bin/frankenphp",
      "RUN cp docker/frankenphp.ini /usr/local/etc/php/conf.d/frankenphp.ini",
    ]) {
      expect(fileCapabilityNote(`${franken}${line}\n`, "Dockerfile"), line).toContain(
        "cap_net_bind_service",
      );
    }
    expect(
      fileCapabilityNote("FROM caddy:2\nRUN cp Caddyfile /etc/caddy/Caddyfile\n", "Dockerfile"),
    ).toContain("/usr/bin/caddy");
    // A removal with other flags still counts.
    expect(
      fileCapabilityNote(`${franken}RUN setcap -v -r /usr/local/bin/frankenphp\n`, "Dockerfile"),
    ).toBeUndefined();
  });

  it("is among the notes of an app with its own Dockerfile", async () => {
    const root = await makeTree(
      {
        "composer.json": JSON.stringify({ require: { "laravel/framework": "^12.0" } }),
        "public/index.php": "<?php\n",
        Dockerfile: "FROM dunglas/frankenphp:1-php8.4\nWORKDIR /app\nEXPOSE 8080\n",
      },
      "capability",
    );
    try {
      const notes = (await detectProject(root)).notes ?? [];
      expect(notes.filter((note) => note.includes("cap_net_bind_service"))).toHaveLength(1);
    } finally {
      await removeTree(root);
    }
  });
});

describe("dockerfileStorage (#143)", () => {
  it("reads VOLUME and ENV data folders from the last stage in file order, skipping /, workdir, and variables", () => {
    const text = [
      "FROM python:3.12 AS build",
      "ENV BUILD_SQLITE_DIR=/build/sqlite BUILD_DATA_DIR=/build/data",
      "VOLUME /build/vol",
      "",
      "FROM python:3.12-slim",
      "WORKDIR /app",
      "ENV APP_SQLITE_DIR=/var/lib/app/sqlite \\",
      "    APP_ASSETS_DIR=/var/lib/app/assets \\",
      "    EXTRA_DB_DIR=/var/lib/app/sqlite2 \\",
      "    ROOT_DATA_DIR=/ \\",
      "    WORK_DATA_DIR=/app \\",
      "    DYNAMIC_DATA_DIR=$HOME/data \\",
      "    REL_DATA_DIR=relative/dir",
      'VOLUME ["/var/lib/app/uploads", "/app"]',
      "ENV SQLITE_FILE /var/lib/app/sqlite3/main.db",
    ].join("\n");

    expect(dockerfileStorage(text)).toEqual({
      sqliteDirs: ["/var/lib/app/sqlite", "/var/lib/app/sqlite2", "/var/lib/app/sqlite3"],
      filesDirs: ["/var/lib/app/assets", "/var/lib/app/uploads"],
    });
  });

  it("detects Python sqlite3 + Dockerfile absolute folders end-to-end and records extras (#143)", async () => {
    const root = await makeTree(
      {
        "requirements.txt": "fastapi==0.115.0\nuvicorn==0.30.0\n",
        "main.py": [
          "import os",
          "import sqlite3",
          'def connect(): return sqlite3.connect(os.path.join(os.environ["APP_SQLITE_DIR"], "app.db"))',
          "",
        ].join("\n"),
        Dockerfile: [
          "FROM python:3.12-slim",
          "WORKDIR /app",
          "ENV APP_SQLITE_DIR=/var/lib/app/sqlite \\",
          "    APP_ASSETS_DIR=/var/lib/app/assets \\",
          "    EXTRA_SQLITE_DIR=/var/lib/app/other-db \\",
          "    EXTRA_UPLOAD_DIR=/var/lib/app/uploads",
          "VOLUME /var/lib/app/sqlite/nested",
          'CMD ["uvicorn", "main:app"]',
          "",
        ].join("\n"),
      },
      "dockerfile-storage",
    );
    try {
      const facts = await detectProject(root);
      expect(facts.services.some((s) => s.kind === "sqlite")).toBe(true);
      expect(facts.sqlite).toEqual({
        paths: [],
        dir: "/var/lib/app/sqlite",
        extraDirs: ["/var/lib/app/other-db"],
      });
      // Nested /var/lib/app/sqlite/nested is filtered out so it does not collide with sqlite.dir.
      expect(facts.files).toEqual({
        dir: "/var/lib/app/assets",
        extraDirs: ["/var/lib/app/uploads"],
      });
    } finally {
      await removeTree(root);
    }
  });

  it("ignores SQLITE ENV folders when the app does not use SQLite (#143)", async () => {
    const root = await makeTree(
      {
        "requirements.txt": "fastapi==0.115.0\n",
        "main.py": "from fastapi import FastAPI\napp = FastAPI()\n",
        Dockerfile: [
          "FROM python:3.12-slim",
          "WORKDIR /app",
          "ENV APP_SQLITE_DIR=/var/lib/app/sqlite \\",
          "    APP_ASSETS_DIR=/var/lib/app/assets",
          "",
        ].join("\n"),
      },
      "dockerfile-no-sqlite",
    );
    try {
      const facts = await detectProject(root);
      expect(facts.sqlite).toBeUndefined();
      expect(facts.files).toEqual({ dir: "/var/lib/app/assets" });
    } finally {
      await removeTree(root);
    }
  });

  it("refuses folders that contain WORKDIR, skips *_URL env vars, and makes folders inside WORKDIR relative", async () => {
    const text = [
      "FROM python:3.12-slim",
      "WORKDIR /var/www/app",
      "ENV PARENT_DATA_DIR=/var \\",
      "    GRANDPARENT_SQLITE_DIR=/var/www \\",
      "    MEDIA_URL=/media/ \\",
      "    ASSETS_URL=/assets/ \\",
      "    STORAGE_URL=/storage/ \\",
      "    MEDIA_ROOT=/var/lib/app/media \\",
      "    APP_SQLITE_DIR=/var/www/app/data/db \\",
      "    APP_UPLOAD_DIR=/var/www/app/uploads",
      "VOLUME /var /var/www /var/www/app /var/www/app/cache /var/www/app-extra",
    ].join("\n");

    expect(dockerfileStorage(text)).toEqual({
      sqliteDirs: ["data/db"],
      filesDirs: ["/var/lib/app/media", "uploads", "cache", "/var/www/app-extra"],
    });

    // End-to-end: absolute Dockerfile folders inside WORKDIR become relative in ProjectFacts.
    const root = await makeTree(
      {
        "requirements.txt": "fastapi==0.115.0\n",
        "main.py": "import os, sqlite3\nsqlite3.connect(os.environ['APP_SQLITE_DIR'])\n",
        Dockerfile: [
          "FROM python:3.12-slim",
          "WORKDIR /var/www/app",
          "ENV APP_SQLITE_DIR=/var/www/app/data \\",
          "    MEDIA_URL=/media/ \\",
          "    APP_ASSETS_DIR=/var/www/app/assets",
          "VOLUME /var",
          "",
        ].join("\n"),
      },
      "dockerfile-relative-inside-workdir",
    );
    try {
      const facts = await detectProject(root);
      expect(facts.sqlite).toEqual({ paths: [], dir: "data" });
      expect(facts.files).toEqual({ dir: "assets" });
    } finally {
      await removeTree(root);
    }
  });
});

describe("dockerfileUser", () => {
  it.each([
    ["FROM node:24-slim\nUSER node\n", { user: "node", uid: 1000 }],
    ["FROM docker.io/library/node:24@sha256:abc\nUSER node:node\n", { user: "node", uid: 1000 }],
    ["FROM python:3.13\nUSER 10001:10001\n", { user: "10001", uid: 10001 }],
    ["FROM python:3.13\nUSER nobody\n", { user: "nobody", uid: 65534 }],
    ["FROM gcr.io/distroless/static\nUSER nonroot:nonroot\n", { user: "nonroot", uid: 65532 }],
    [
      "FROM python:3.13\nRUN apt-get update && useradd --uid 1234 -m app\nUSER app\n",
      { user: "app", uid: 1234 },
    ],
    ["FROM alpine\nRUN adduser -D -u 1500 app\nUSER app\n", { user: "app", uid: 1500 }],
    ["FROM alpine\nRUN adduser -D app\nUSER app\n", { user: "app" }],
    ["FROM python:3.13\nUSER node\n", { user: "node" }],
    ["FROM node:24\nUSER node\nUSER root\n", { user: "root", uid: 0 }],
    [
      "FROM node:24 AS base\nUSER node\nFROM alpine AS other\nUSER 5\nFROM base\nCMD x\n",
      { user: "node", uid: 1000 },
    ],
  ])("reads the user and, where the file says it, its number: %j", (text, expected) => {
    expect(dockerfileUser(text)).toEqual(expected);
  });

  it("is unknown without a USER, or when it is a variable", () => {
    expect(dockerfileUser("FROM node:24\nCMD node server.js\n")).toBeUndefined();
    expect(dockerfileUser("FROM node:24 AS build\nUSER node\nFROM nginx\n")).toBeUndefined();
    expect(dockerfileUser("FROM node:24\nUSER $APP_USER\n")).toBeUndefined();
  });
});

describe("dockerfileBase", () => {
  it("follows stages and ARG defaults to the image, and reads the last ENV value", () => {
    expect(
      dockerfileBase(
        "ARG T=pz\nFROM a/b:$T AS base\nENV X=1 G='one'\nFROM base\nENV G two\n# ENV G=three\n",
        "G",
      ),
    ).toEqual({ image: "a/b:pz", value: "two" });
    expect(dockerfileBase("FROM a/b\nENV OTHERG=1 G=$X\n", "G")).toEqual({ image: "a/b" });
    expect(dockerfileBase("RUN x\n", "G")).toBeUndefined();
  });
});
