/**
 * A package registry's token written in the settings files of a PHP app with a front end, in a real
 * build of its build stages: the front end's install has it, and the `/app` the image takes doesn't.
 *
 * Runs only with `OPSCREW_DOCKER_TESTS=1` and a Docker that can build. The app has no packages, so
 * no registry is asked.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fakeSecret } from "@opscrew/core/testing";
import { afterAll, describe, expect, it } from "vitest";
import { docker, hasImage } from "../__fixtures__/docker";
import { facts } from "../js/__fixtures__/facts";
import { IMAGES, PHP_RUNTIME_IMAGES } from "../pins";
import { phpBuildStages } from "./build-stage";

const SKIP =
  process.env.OPSCREW_DOCKER_TESTS === "1" ? undefined : "set OPSCREW_DOCKER_TESTS=1 to run it";
if (SKIP !== undefined) console.warn(`Skipping the PHP npm token's smoke test: ${SKIP}.`);

const THIRTY_MINUTES = 1_800_000;
const PHP = PHP_RUNTIME_IMAGES["8.4"].fpmAlpine.ref;
const tag = `opscrew-php-token-smoke-${randomBytes(4).toString("hex")}:test`;
let dir: string | undefined;
/** The pinned images go with the rest when this run pulled them. */
const bases = [PHP, IMAGES.nodeAlpine.ref];
const hadBases = new Set(SKIP === undefined ? bases.filter((ref) => hasImage(ref)) : bases);

afterAll(() => {
  if (SKIP !== undefined) return;
  if (hasImage(tag)) docker(["image", "rm", "-f", tag], { timeoutMs: 120_000 });
  for (const ref of bases) {
    if (!hadBases.has(ref) && hasImage(ref)) docker(["image", "rm", ref], { timeoutMs: 120_000 });
  }
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
}, 600_000);

describe.skipIf(SKIP !== undefined)("a token in a PHP app's npm settings", () => {
  it(
    "is there for the front end's build and gone from /app",
    () => {
      const token = fakeSecret("generic-password", "npm-build");
      dir = mkdtempSync(join(tmpdir(), "opscrew-php-token-image-"));
      const saw = "grep -q _authToken=. .npmrc && echo yes > saw-token.txt";
      const app: Record<string, string> = {
        "web/index.php": "<?php\n",
        "web/package.json": JSON.stringify({ name: "app", private: true, scripts: { build: saw } }),
        "web/.npmrc": `//npm.example.com/:_authToken=${token}\nfund=false\n`,
        "web/admin/.yarnrc.yml": `npmAuthToken: "${token}"\nnodeLinker: node-modules\n`,
      };
      const { stages, stage } = phpBuildStages({
        runtime: "php-fpm",
        framework: "php",
        base: "php",
        libc: "musl",
        facts: facts({
          languages: ["php"],
          frameworks: [],
          packageManager: "npm",
          appDir: "web",
          build: { buildCommand: "npm run build" },
        }),
        composer: false,
        npmTokenFiles: ["web/.npmrc", "web/admin/.yarnrc.yml"],
      });
      app.Dockerfile = [
        `# syntax=${IMAGES.dockerfileSyntax.ref}`,
        `FROM ${PHP} AS php`,
        ...stages,
        `FROM ${PHP}`,
        `COPY --from=${stage} /app /app`,
        "",
      ].join("\n");
      for (const [path, text] of Object.entries(app)) {
        mkdirSync(dirname(join(dir, path)), { recursive: true });
        writeFileSync(join(dir, path), text);
      }
      const result = spawnSync("docker", ["build", "--progress=plain", "-t", tag, dir], {
        encoding: "utf8",
        env: { ...process.env, MSYS_NO_PATHCONV: "1" },
        timeout: THIRTY_MINUTES,
        maxBuffer: 64 * 1024 * 1024,
      });
      const log = `${result.stdout}${result.stderr}`;
      expect(log.includes(token), "the token in the build's log").toBe(false);
      expect(result.status, log.slice(-6000)).toBe(0);
      const sh = ["run", "--rm", "--network=none", "--entrypoint=/bin/sh", tag, "-c"];
      expect(docker([...sh, "cat /app/saw-token.txt /app/.npmrc /app/admin/.yarnrc.yml"])).toBe(
        'yes\n//npm.example.com/:_authToken=\nfund=false\nnpmAuthToken: ""\nnodeLinker: node-modules',
      );
      expect(docker([...sh, 'grep -rlF -e "$0" /app; true', token])).toBe("");
    },
    THIRTY_MINUTES,
  );
});
