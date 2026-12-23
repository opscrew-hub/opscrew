/**
 * A private npm registry's token in a real build (feature 085, T8508): an app with a front end,
 * built as OpsCrew's pipelines build it, with `NPM_TOKEN` as a BuildKit secret. The install step
 * reads it; the build's log, the image and the build stage's own files, history and environment
 * don't hold it.
 *
 * Runs only with `OPSCREW_DOCKER_TESTS=1` and a Docker that can build. The front end has no
 * packages, so no registry is asked: its install script writes down whether it saw the token.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fakeSecret } from "@opscrew/core/testing";
import type { AppBuild, ProjectFacts } from "@opscrew/plan-schema";
import { afterAll, describe, expect, it } from "vitest";
import { docker, hasImage } from "../__fixtures__/docker";
import { renderDockerAssets } from "../docker";
import { RUBY_RUNTIME_IMAGES } from "../pins";

const SKIP =
  process.env.OPSCREW_DOCKER_TESTS === "1" ? undefined : "set OPSCREW_DOCKER_TESTS=1 to run it";
if (SKIP !== undefined) console.warn(`Skipping the npm token's smoke test: ${SKIP}.`);

const THIRTY_MINUTES = 1_800_000;
const images: string[] = [];
const dirs: string[] = [];
/** The pinned Ruby image goes with the rest when this run pulled it. */
const base = RUBY_RUNTIME_IMAGES["3.4"].ref;
const hadBase = SKIP !== undefined || hasImage(base);

afterAll(() => {
  for (const tag of images) {
    if (hasImage(tag)) docker(["image", "rm", "-f", tag], { timeoutMs: 120_000 });
  }
  if (!hadBase && hasImage(base)) docker(["image", "rm", base], { timeoutMs: 120_000 });
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
}, 600_000);

const FACTS: ProjectFacts = {
  name: "app",
  languages: ["javascript", "ruby"],
  packageManager: "npm",
  frameworks: [{ name: "rails", path: "." }],
  appKind: "fullstack",
  platformExport: { platform: "none", evidence: [] },
  build: {},
  runtimeVersions: {},
  envVars: [],
  services: [],
  docker: {},
  monorepo: false,
  appDir: ".",
  git: {},
  port: 3000,
};
const BUILD: AppBuild = {
  builder: "generated-dockerfile",
  chosen: "auto",
  reason: "smoke test",
  runtime: { language: "ruby", version: "3.4" },
  probe: "ruby",
  rubyRuntime: "puma",
  rubyVersion: "3.4",
} as AppBuild;

/** The files of the image `tag` that hold `text`, read as root without the network. */
function filesWith(tag: string, text: string): string {
  const search = 'grep -rlF --exclude-dir=proc --exclude-dir=sys -e "$0" / 2>/dev/null; true';
  const run = ["run", "--rm", "--network=none", "--user=0", "--entrypoint=/bin/sh"];
  return docker([...run, tag, "-c", search, text]);
}

describe.skipIf(SKIP !== undefined)("a private npm registry's token in the Ruby image", () => {
  it(
    "reaches the front end's install and stays out of the log and every layer",
    () => {
      const dir = mkdtempSync(join(tmpdir(), "opscrew-npm-token-image-"));
      dirs.push(dir);
      const ctx = join(dir, "context");
      cpSync(fileURLToPath(new URL("./__fixtures__/rails-8", import.meta.url)), ctx, {
        recursive: true,
      });
      const saw = 'mkdir -p public && test -n "$NPM_TOKEN" && echo yes > public/saw-token.txt';
      writeFileSync(
        join(ctx, "package.json"),
        JSON.stringify({ name: "front", private: true, scripts: { postinstall: saw } }),
      );
      // biome-ignore lint/suspicious/noTemplateCurlyInString: npm's own syntax, not a template.
      writeFileSync(join(ctx, ".npmrc"), "//npm.example.com/:_authToken=${NPM_TOKEN}\n");
      const files = renderDockerAssets(FACTS, {
        appPort: 3000,
        healthPath: "/up",
        app: {
          build: BUILD,
          env: [{ name: "NPM_TOKEN", secret: true, source: "user", buildSecret: true }],
        },
        rubyApp: {
          framework: "rails",
          bootsnap: true,
          assetPipelines: ["propshaft", "jsbundling"],
          activeStorage: false,
        },
      });
      for (const file of files) writeFileSync(join(ctx, file.path), file.content);

      const token = fakeSecret("generic-password", "npm-build");
      const build = (...options: string[]) => {
        const tag = `opscrew-npm-token-smoke-${randomBytes(4).toString("hex")}:test`;
        images.push(tag);
        const result = spawnSync(
          "docker",
          [
            "build",
            "--progress=plain",
            "--secret=id=NPM_TOKEN,env=NPM_TOKEN",
            ...options,
            "-t",
            tag,
            ctx,
          ],
          {
            encoding: "utf8",
            env: { ...process.env, MSYS_NO_PATHCONV: "1", NPM_TOKEN: token },
            timeout: THIRTY_MINUTES,
            maxBuffer: 64 * 1024 * 1024,
          },
        );
        const log = `${result.stdout}${result.stderr}`;
        expect(log.includes(token), "the token in the build's log").toBe(false);
        expect(result.status, log.slice(-6000)).toBe(0);
        return tag;
      };
      const image = build();
      const cat = ["run", "--rm", "--network=none", "--entrypoint=/bin/cat"];
      expect(docker([...cat, image, "/app/public/saw-token.txt"])).toBe("yes");
      // The build stage's own layers too: a registry cache or a builder may keep them.
      for (const tag of [image, build("--target=build")]) {
        expect(filesWith(tag, token)).toBe("");
        const history = docker(["history", "--no-trunc", "--format", "{{.CreatedBy}}", tag]);
        const config = docker(["image", "inspect", "-f", "{{json .Config}}", tag]);
        expect(`${history}\n${config}`.includes(token)).toBe(false);
      }
    },
    THIRTY_MINUTES,
  );
});
