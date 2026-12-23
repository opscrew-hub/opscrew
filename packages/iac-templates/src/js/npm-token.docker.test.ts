/**
 * A private npm registry's token in a real build of a JavaScript runtime's image (feature 086,
 * SC-8603): with `NPM_TOKEN` as a BuildKit secret, the install step reads it, and the build's log,
 * the image and the build stage's own files, history and environment don't hold it.
 *
 * Runs only with `OPSCREW_DOCKER_TESTS=1` and a Docker that can build. The app has no packages, so
 * no registry is asked: its install script writes down whether it saw the token. Deno runs no such
 * script, so there the test puts the same command before `deno install` in the Dockerfile's step.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeSecret } from "@opscrew/core/testing";
import type { AppBuild } from "@opscrew/plan-schema";
import { afterAll, describe, expect, it } from "vitest";
import { docker, hasImage } from "../__fixtures__/docker";
import { renderDockerAssets } from "../docker";
import { IMAGES } from "../pins";
import { facts } from "./__fixtures__/facts";

const SKIP =
  process.env.OPSCREW_DOCKER_TESTS === "1" ? undefined : "set OPSCREW_DOCKER_TESTS=1 to run it";
if (SKIP !== undefined) console.warn(`Skipping the npm token's smoke test: ${SKIP}.`);

const THIRTY_MINUTES = 1_800_000;
const images: string[] = [];
const dirs: string[] = [];
/** The pinned images go with the rest when this run pulled them. */
const bases = [
  IMAGES.bunSlim.ref,
  IMAGES.nodeAlpine.ref,
  IMAGES.debianBookwormSlim.ref,
  IMAGES.denoBin.ref,
  "node:12-alpine",
];
const hadBases = new Set(SKIP === undefined ? bases.filter((ref) => hasImage(ref)) : bases);

afterAll(() => {
  for (const tag of images) {
    if (hasImage(tag)) docker(["image", "rm", "-f", tag], { timeoutMs: 120_000 });
  }
  for (const ref of bases) {
    if (!hadBases.has(ref) && hasImage(ref)) docker(["image", "rm", ref], { timeoutMs: 120_000 });
  }
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
}, 600_000);

/** The files of the image `tag` that hold `text`, read as root without the network. */
function filesWith(tag: string, text: string): string {
  const search = 'grep -rlF --exclude-dir=proc --exclude-dir=sys -e "$0" / 2>/dev/null; true';
  const run = ["run", "--rm", "--network=none", "--user=0", "--entrypoint=/bin/sh"];
  return docker([...run, tag, "-c", search, text]);
}

describe.skipIf(SKIP !== undefined)("a private npm registry's token in the image", () => {
  it.each(["bun", "node", "deno"] as const)(
    "reaches the install on %s and stays out of the log and every layer",
    (jsRuntime) => {
      const ctx = mkdtempSync(join(tmpdir(), "opscrew-js-token-image-"));
      dirs.push(ctx);
      const saw = 'test -n "$NPM_TOKEN" && echo yes > saw-token.txt';
      if (jsRuntime === "deno") {
        writeFileSync(join(ctx, "deno.json"), "{}\n");
        writeFileSync(join(ctx, "deno.lock"), '{ "version": "5" }\n');
      } else {
        const manifest = { name: "app", private: true, scripts: { postinstall: saw } };
        writeFileSync(join(ctx, "package.json"), JSON.stringify(manifest));
      }
      writeFileSync(join(ctx, "server.js"), 'console.log("never started")\n');
      // biome-ignore lint/suspicious/noTemplateCurlyInString: npm's own syntax, not a template.
      writeFileSync(join(ctx, ".npmrc"), "//npm.example.com/:_authToken=${NPM_TOKEN}\n");
      const build = {
        builder: "generated-dockerfile",
        chosen: "auto",
        reason: "smoke test",
        runtime: { language: "node", version: "24" },
        probe: jsRuntime,
        jsRuntime,
      } as AppBuild;
      const files = renderDockerAssets(
        facts(
          jsRuntime === "deno"
            ? { packageManager: "none", frameworks: [], build: {} }
            : {
                packageManager: jsRuntime === "bun" ? "bun" : "npm",
                build: { startCommand: "node server.js" },
              },
        ),
        {
          appPort: 3000,
          healthPath: "/",
          app: {
            build,
            env: [{ name: "NPM_TOKEN", secret: true, source: "user", buildSecret: true }],
          },
          jsApp: { entry: "server.js" },
        },
      );
      for (const file of files) {
        const step = "deno install --frozen";
        const content =
          jsRuntime === "deno" && file.path === "Dockerfile"
            ? file.content.replace(step, () => `${saw} && ${step}`)
            : file.content;
        writeFileSync(join(ctx, file.path), content);
      }

      const token = fakeSecret("generic-password", "npm-build");
      const built = (...options: string[]) => {
        const tag = `opscrew-js-token-smoke-${randomBytes(4).toString("hex")}:test`;
        images.push(tag);
        const secret = "--secret=id=NPM_TOKEN,env=NPM_TOKEN";
        const args = ["build", "--progress=plain", secret, ...options, "-t", tag, ctx];
        const result = spawnSync("docker", args, {
          encoding: "utf8",
          env: { ...process.env, MSYS_NO_PATHCONV: "1", NPM_TOKEN: token },
          timeout: THIRTY_MINUTES,
          maxBuffer: 64 * 1024 * 1024,
        });
        const log = `${result.stdout}${result.stderr}`;
        expect(log.includes(token), "the token in the build's log").toBe(false);
        expect(result.status, log.slice(-6000)).toBe(0);
        return tag;
      };
      const image = built();
      const cat = ["run", "--rm", "--network=none", "--entrypoint=/bin/cat"];
      expect(docker([...cat, image, "/app/saw-token.txt"])).toBe("yes");
      // The build stage's own layers too: a registry cache or a builder may keep them.
      for (const tag of [image, built("--target=build")]) {
        expect(filesWith(tag, token)).toBe("");
        const history = docker(["history", "--no-trunc", "--format", "{{.CreatedBy}}", tag]);
        const config = docker(["image", "inspect", "-f", "{{json .Config}}", tag]);
        expect(`${history}\n${config}`.includes(token)).toBe(false);
      }
    },
    THIRTY_MINUTES,
  );
});

describe.skipIf(SKIP !== undefined)("a token written in the settings files of an app", () => {
  /** Builds the image of a Node.js app without jsRuntime with `yarnrc` as its `.yarnrc.yml`. */
  const build = (token: string, yarnrc: string, node = "24") => {
    const ctx = mkdtempSync(join(tmpdir(), "opscrew-js-token-image-"));
    dirs.push(ctx);
    const manifest = { name: "app", private: true, scripts: { start: "node server.js" } };
    writeFileSync(join(ctx, "package.json"), JSON.stringify(manifest));
    writeFileSync(join(ctx, "server.js"), 'console.log("never started")\n');
    writeFileSync(join(ctx, ".npmrc"), `//npm.example.com/:_authToken=${token}\nfund=false\n`);
    writeFileSync(join(ctx, ".yarnrc.yml"), yarnrc);
    const files = renderDockerAssets(
      facts({
        packageManager: "npm",
        build: { startCommand: "npm start" },
        runtimeVersions: { node },
      }),
      { appPort: 3000, healthPath: "/", npmTokenFiles: [".npmrc", ".yarnrc.yml"] },
    );
    for (const file of files) writeFileSync(join(ctx, file.path), file.content);
    const tag = `opscrew-js-token-smoke-${randomBytes(4).toString("hex")}:test`;
    images.push(tag);
    const result = spawnSync("docker", ["build", "--progress=plain", "-t", tag, ctx], {
      encoding: "utf8",
      env: { ...process.env, MSYS_NO_PATHCONV: "1" },
      timeout: THIRTY_MINUTES,
      maxBuffer: 64 * 1024 * 1024,
    });
    return { tag, status: result.status, log: `${result.stdout}${result.stderr}` };
  };

  it(
    "is taken out of an image with an old Node.js too",
    () => {
      const token = fakeSecret("generic-password", "npm-build");
      const { tag, status, log } = build(token, `npmAuthToken: "${token}"\n`, "12");
      expect(log.includes(token), "the token in the build's log").toBe(false);
      expect(status, log.slice(-6000)).toBe(0);
      expect(docker(["run", "--rm", "--entrypoint=node", tag, "--version"])).toMatch(/^v12\./);
      expect(filesWith(tag, token)).toBe("");
    },
    THIRTY_MINUTES,
  );

  it(
    "is taken out of a Node.js image without a runtime, or the build fails",
    () => {
      const token = fakeSecret("generic-password", "npm-build");
      const { tag, status, log } = build(token, `npmAuthIdent: ci:a,#}${token}\nnodeLinker: pnp\n`);
      expect(log.includes(token), "the token in the build's log").toBe(false);
      expect(status, log.slice(-6000)).toBe(0);
      expect(filesWith(tag, token)).toBe("");
      const cat = ["run", "--rm", "--network=none", "--entrypoint=/bin/cat", tag];
      expect(docker([...cat, "/app/.npmrc"])).toBe("//npm.example.com/:_authToken=\nfund=false");
      expect(docker([...cat, "/app/.yarnrc.yml"])).toBe('npmAuthIdent: ""\nnodeLinker: pnp');

      const refused = build(token, `npmAuthToken: >-\n  ${token}\n`);
      expect(refused.status).not.toBe(0);
      expect(refused.log).toContain(
        "can't take the package registry's token out of /app/.yarnrc.yml",
      );
      expect(refused.log.includes(token), "the token in the build's log").toBe(false);
    },
    THIRTY_MINUTES,
  );
});
