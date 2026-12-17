/**
 * Feature 085's shared Ruby image on Docker (T8503): a Rack app (`__fixtures__/rack-base`) with a
 * plain-Ruby gem and one with a C extension, built from the Dockerfile {@link rubyRuntimeDockerfile}
 * writes and the `.dockerignore` OpsCrew writes beside it, with a stand-in web command (`ruby
 * web.rb`, which prints what it sees and exits) in place of a runtime's server, which T8504 and
 * T8505 add with their own smoke tests. The container starts as OpsCrew starts an app's (uid
 * 10001, every capability dropped, no-new-privileges, `/tmp` a 0700 tmpfs of uid 10001, a memory
 * and CPU limit, the drain in the environment), here also with a read-only file system and no
 * network.
 *
 * It checks the web command runs as uid 10001 under tini with `WEB_CONCURRENCY` sized from the
 * container's limits, YJIT on, jemalloc preloaded and the gems loaded (the C extension built in
 * the build stage); that a command runs as it is, unsized; and that the image has no compiler.
 *
 * Runs only with `OPSCREW_DOCKER_TESTS=1` and a Docker that can build: the build downloads the
 * pinned Ruby image, tini and the fixture's gems from rubygems.org.
 */

import { randomBytes } from "node:crypto";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ProjectFacts } from "@opscrew/plan-schema";
import { afterAll, describe, expect, it } from "vitest";
import { docker, hasImage } from "../__fixtures__/docker";
import { dockerignore } from "../docker";
import { RUBY_RUNTIME_IMAGES, RUNTIME_DEFAULTS, type RubyMinor } from "../pins";
import { rubyRuntimeDockerfile } from "./dockerfile";
import { RUBY_TMPFS, rubyEntrypointEnv } from "./entrypoint";

const SKIP =
  process.env.OPSCREW_DOCKER_TESTS === "1" ? undefined : "set OPSCREW_DOCKER_TESTS=1 to run it";
if (SKIP !== undefined) console.warn(`Skipping the shared Ruby image's smoke test: ${SKIP}.`);

const THIRTY_MINUTES = 1_800_000;

/** How OpsCrew starts an app's container, short of its network, and read-only here. */
const HARDENED = [
  "--rm",
  "--network=none",
  "--read-only",
  `--tmpfs=${RUBY_TMPFS}`,
  "--cap-drop=ALL",
  "--security-opt=no-new-privileges",
  "--user=10001:10001",
  "--memory=1g",
  "--cpus=2",
];

const images: string[] = [];
const dirs: string[] = [];
/** The pinned Ruby image, when this run pulled it: it goes with the rest. */
const rubyBase = RUBY_RUNTIME_IMAGES[RUNTIME_DEFAULTS.ruby as RubyMinor].ref;
const hadRubyBase = SKIP === undefined && hasImage(rubyBase);

afterAll(() => {
  for (const tag of images) docker(["image", "rm", "-f", tag], { timeoutMs: 120_000 });
  if (SKIP === undefined && !hadRubyBase && hasImage(rubyBase)) {
    docker(["image", "rm", rubyBase], { timeoutMs: 120_000 });
  }
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const FACTS: ProjectFacts = {
  name: "app",
  languages: ["ruby"],
  packageManager: "none",
  frameworks: [{ name: "sinatra", path: "." }],
  appKind: "api",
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

/** Builds the fixture's image, as OpsCrew writes its Dockerfile and `.dockerignore`; its tag. */
function build(): string {
  const dir = mkdtempSync(join(tmpdir(), "opscrew-ruby-image-"));
  dirs.push(dir);
  const ctx = join(dir, "context");
  cpSync(fileURLToPath(new URL("./__fixtures__/rack-base", import.meta.url)), ctx, {
    recursive: true,
  });
  const dockerfile = rubyRuntimeDockerfile(FACTS, {
    build: { rubyRuntime: "puma" },
    app: { framework: "ruby", bootsnap: false, assetPipelines: [], activeStorage: false },
    web: { title: "a stand-in for the server", command: ["ruby", "web.rb"] },
    port: 3000,
    planFile: "opscrew/plan.yaml",
  });
  writeFileSync(join(ctx, "Dockerfile"), dockerfile);
  writeFileSync(join(ctx, ".dockerignore"), dockerignore(FACTS, true, "puma"));
  const tag = `opscrew-ruby-smoke-${randomBytes(4).toString("hex")}:test`;
  images.push(tag);
  docker(["build", "--quiet", "-t", tag, ctx], { timeoutMs: THIRTY_MINUTES });
  return tag;
}

describe.skipIf(SKIP !== undefined)("the shared Ruby image on Docker", () => {
  let tag = "";

  it("builds", () => {
    tag = build();
  });

  it("starts the web command as uid 10001 under tini, sized, with YJIT and jemalloc", () => {
    const env = Object.entries(rubyEntrypointEnv(20)).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
    const seen = JSON.parse(
      docker(["run", ...HARDENED, ...env, tag])
        .split("\n")
        .at(-1) ?? "",
    );
    expect(seen).toEqual({
      uid: 10001,
      gid: 10001,
      // min(2 CPUs x 1, (1024 - 128) / 160)
      workers: "2",
      yjit: true,
      jemalloc: true,
      pid1: "tini",
      ruby: expect.stringMatching(new RegExp(`^${RUNTIME_DEFAULTS.ruby.replace(".", "\\.")}\\.`)),
      rack: expect.any(String),
      msgpack: [1, "a"],
    });
  });

  it("runs a worker's command as it is, without sizing it", () => {
    const out = docker([
      "run",
      ...HARDENED,
      tag,
      "ruby",
      "-e",
      'puts ENV.fetch("WEB_CONCURRENCY", "unset")',
    ]);
    expect(out).toBe("unset");
  });

  it("has no compiler", () => {
    const out = docker([
      "run",
      ...HARDENED,
      tag,
      "sh",
      "-c",
      "for c in cc gcc g++ make; do command -v $c; done; echo checked",
    ]);
    expect(out).toBe("checked");
  });
});
