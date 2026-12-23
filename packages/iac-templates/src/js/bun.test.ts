import type { AppBuild, DeployPlan, ProjectFacts } from "@opscrew/plan-schema";
import { scanDockerfile } from "@opscrew/secops";
import { describe, expect, it } from "vitest";
import { type DockerAssetOptions, renderDockerAssets } from "../docker";
import { IMAGES } from "../pins";
import { facts } from "./__fixtures__/facts";

const BUILD = {
  builder: "generated-dockerfile",
  chosen: "user",
  reason: "test",
  runtime: { language: "node", version: "24" },
  probe: "bun",
  jsRuntime: "bun",
} as AppBuild;
const TOKEN = { name: "NPM_TOKEN", secret: true, source: "user", buildSecret: true } as const;

/** An Elysia app as detection reads it: OpsCrew has no stack for one. */
const elysia = (overrides: Partial<ProjectFacts> = {}) =>
  facts({ packageManager: "bun", frameworks: [], appKind: "unknown", build: {}, ...overrides });

function render(
  f: ProjectFacts,
  o: Partial<DockerAssetOptions> & { env?: DeployPlan["app"]["env"]; release?: string } = {},
) {
  const { env, release, ...options } = o;
  return renderDockerAssets(f, {
    appPort: 3000,
    healthPath: "/healthz",
    app: {
      build: BUILD,
      env: env ?? [],
      ...(release === undefined ? {} : { releaseCommand: release }),
    },
    jsApp: { entry: "src/index.ts" },
    ...options,
  });
}
const dockerfile = (...args: Parameters<typeof render>) =>
  render(...args).find((file) => file.path.endsWith("Dockerfile"))?.content ?? "";
const runtimeStage = (content: string) => content.slice(content.lastIndexOf("\nFROM "));

describe('the image of jsRuntime "bun"', () => {
  it("is Bun's pinned slim image in both stages, installed from bun.lock", () => {
    const content = dockerfile(elysia());
    expect(content.match(/^FROM oven\/bun\S+/gm)).toEqual([
      `FROM ${IMAGES.bunSlim.ref}`,
      `FROM ${IMAGES.bunSlim.ref}`,
    ]);
    expect(content).toContain("\nRUN bun install --frozen-lockfile\n");
    expect(content).toMatch(/rm -rf \{\} \+ && bun install --frozen-lockfile --production\n/);
    expect(content).toContain("no bun.lock, so the image could get other versions");
    expect(content).toContain('(jsRuntime "bun" in opscrew/plan.yaml)');
    expect(scanDockerfile("Dockerfile", content)).toEqual([]);
  });

  it("starts the entry file as uid 10001 under tini, with auto-install off", () => {
    const stage = runtimeStage(dockerfile(elysia()));
    expect(stage).toContain("\nENV NODE_ENV=production PORT=3000 HOST=0.0.0.0\n");
    expect(stage).toContain("\ncd /app\nexec bun --no-install ./src/index.ts\n");
    expect(stage).toContain("\nUSER 10001:10001\n");
    expect(stage).toContain("\nSTOPSIGNAL SIGTERM\n");
    expect(stage).toContain('\nENTRYPOINT ["/usr/local/bin/tini", "--",');
    expect(stage).not.toMatch(/^CMD/m);
    // The app's files stay root's.
    expect(stage).toContain("\nCOPY --from=build /app ./\n");
    expect(stage).not.toContain("--chown");
  });

  it("builds first when the app has a build, and runs its output", () => {
    const content = dockerfile(elysia({ build: { buildCommand: "bun run build" } }), {
      jsApp: { entry: "dist/index.js" },
    });
    const build = content.indexOf("\nRUN bun run build\n");
    expect(build).toBeGreaterThan(content.indexOf("bun install --frozen-lockfile\n"));
    expect(build).toBeLessThan(content.indexOf("--production\n"));
    expect(content).toContain("exec bun --no-install ./dist/index.js\n");
  });

  it("starts an app of a workspace in its folder, with the root's lockfile", () => {
    const workspace = dockerfile(elysia({ appDir: "apps/my api", monorepo: true }), {
      jsApp: { entry: "apps/my api/src/index.ts" },
    });
    expect(workspace).toContain("\nRUN bun install --frozen-lockfile\n");
    expect(workspace).toContain("\ncd '/app/apps/my api'\nexec bun --no-install ./src/index.ts\n");
    const alone = dockerfile(elysia({ appDir: "api" }), { jsApp: { entry: "api/index.ts" } });
    expect(alone).toContain("\nRUN cd api && bun install --frozen-lockfile\n");
    expect(alone).toContain("\ncd /app/api\nexec bun --no-install ./index.ts\n");
  });

  it("mounts the npm token as a build secret in the install steps only", () => {
    const content = dockerfile(elysia({ build: { buildCommand: "bun run build" } }), {
      env: [TOKEN],
    });
    const mounts = content.split("\n").filter((line) => line.includes("NPM_TOKEN"));
    expect(mounts).toHaveLength(2);
    for (const line of mounts) {
      expect(line).toMatch(/^RUN --mount=type=secret,id=NPM_TOKEN,env=NPM_TOKEN .*bun install/);
    }
    expect(dockerfile(elysia())).not.toContain("NPM_TOKEN");
  });

  it("keeps the development packages for a release command that runs one's tool", () => {
    const tool = dockerfile(elysia(), { release: "bunx --no-install prisma migrate deploy" });
    expect(tool).not.toContain("--production");
    expect(dockerfile(elysia(), { release: "bun src/migrate.ts" })).toContain("--production");
  });

  it("gives the app's user only the folders a volume keeps, and adds supercronic for cron", () => {
    const content = dockerfile(elysia(), { sqliteFolder: "/app/data", supercronic: "arm64" });
    expect(content).toContain("RUN mkdir -p /app/data && chown -R 10001:10001 /app/data\n");
    expect(content).toContain("/usr/local/bin/supercronic\n");
  });

  it("keeps files with a registry's token out of the build, and changes nothing without a runtime", () => {
    const ignore = (jsRuntime: boolean) =>
      renderDockerAssets(elysia({ frameworks: [{ name: "hono", path: "." }], appKind: "api" }), {
        appPort: 3000,
        healthPath: "/",
        app: {
          build: jsRuntime ? BUILD : ({ ...BUILD, jsRuntime: undefined } as AppBuild),
          env: [],
        },
        jsApp: { entry: "src/index.ts", npmTokenFiles: [".npmrc"] },
      }).find((file) => file.path === ".dockerignore")?.content;
    expect(ignore(true)).toMatch(/\n\.npmrc\n/);
    expect(ignore(false)).not.toContain(".npmrc");
    expect(ignore(false)).not.toContain("JavaScript runtimes");
  });

  it("refuses an app without a known entry file, another package manager, and a bad path", () => {
    expect(() => render(elysia(), { jsApp: {} })).toThrow(/without the file that starts/);
    expect(() => render(elysia({ packageManager: "npm" }))).toThrow(/this app uses npm/);
    for (const entry of ["../x.ts", "/etc/x.ts", "a\nRUN x.ts", "-e.ts"]) {
      expect(() => render(elysia(), { jsApp: { entry } }), entry).toThrow(/path in the repository/);
    }
    // A shell sees the name of a file as one word.
    expect(dockerfile(elysia(), { jsApp: { entry: "src/$(id).ts" } })).toContain(
      "exec bun --no-install './src/$(id).ts'\n",
    );
  });
});
