import type { AppBuild, DeployPlan, ProjectFacts } from "@opscrew/plan-schema";
import { scanDockerfile } from "@opscrew/secops";
import { describe, expect, it } from "vitest";
import { type DockerAssetOptions, renderDockerAssets } from "../docker";
import { IMAGES } from "../pins";
import { facts } from "./__fixtures__/facts";
import { denoPermissionFlags } from "./deno";

const TOKEN = { name: "NPM_TOKEN", secret: true, source: "user", buildSecret: true } as const;

/** An Oak app as detection reads it: only `deno.json`, so no package manager and no stack. */
const oak = (overrides: Partial<ProjectFacts> = {}) =>
  facts({ packageManager: "none", frameworks: [], appKind: "unknown", build: {}, ...overrides });

function dockerfile(
  f: ProjectFacts,
  o: Partial<DockerAssetOptions> & {
    env?: DeployPlan["app"]["env"];
    denoPermissions?: string[];
  } = {},
): string {
  const { env, denoPermissions, ...options } = o;
  const build = {
    builder: "generated-dockerfile",
    chosen: "user",
    reason: "test",
    runtime: { language: "node", version: "24" },
    probe: "deno",
    jsRuntime: "deno",
    ...(denoPermissions === undefined ? {} : { denoPermissions }),
  } as AppBuild;
  const files = renderDockerAssets(f, {
    appPort: 3000,
    healthPath: "/healthz",
    app: { build, env: env ?? [] },
    jsApp: { entry: "main.ts" },
    ...options,
  });
  return files.find((file) => file.path.endsWith("Dockerfile"))?.content ?? "";
}
const runtimeStage = (content: string) => content.slice(content.lastIndexOf("\nFROM "));

describe('the image of jsRuntime "deno"', () => {
  it("is the pinned Deno on the pinned Debian, its modules cached from deno.lock in the build", () => {
    const content = dockerfile(oak());
    const base = IMAGES.debianBookwormSlim.ref;
    expect(content.match(/^FROM debian\S+/gm)).toEqual([`FROM ${base}`, `FROM ${base}`]);
    expect(content.split(`COPY --from=${IMAGES.denoBin.ref} /deno `)).toHaveLength(3);
    expect(content).toContain("\nENV DENO_DIR=/app/.deno-cache DENO_NO_UPDATE_CHECK=1\n");
    expect(content).toContain("\nRUN deno install --frozen\n");
    expect(content).toContain("\nRUN deno cache --frozen ./main.ts\n");
    expect(content).toContain('(jsRuntime "deno" in opscrew/plan.yaml)');
    expect(scanDockerfile("Dockerfile", content)).toEqual([]);
  });

  it("starts from the cache alone, with the plan's permissions, as uid 10001 under tini", () => {
    const stage = runtimeStage(
      dockerfile(oak(), { denoPermissions: ["net=0.0.0.0:3000", "env=PORT,DATABASE_URL", "read"] }),
    );
    expect(stage).toContain(
      "\ncd /app\nexec deno run --no-prompt --cached-only --frozen --allow-net=0.0.0.0:3000 --allow-env=PORT,DATABASE_URL --allow-read ./main.ts\n",
    );
    expect(stage).toContain("DENO_SERVE_ADDRESS=tcp:0.0.0.0:3000");
    expect(stage).toContain("DENO_USE_CGROUPS=1");
    expect(stage).toContain("\nUSER 10001:10001\n");
    expect(stage).toContain('\nENTRYPOINT ["/usr/local/bin/tini", "--",');
    expect(stage).toContain("\nCOPY --from=build /app ./\n");
  });

  it("gives no permission the plan doesn't list, whatever the app's own start command has", () => {
    const f = oak({ build: { startCommand: "deno run -A --allow-run main.ts" } });
    const content = dockerfile(f);
    expect(content).toContain("exec deno run --no-prompt --cached-only --frozen ./main.ts\n");
    expect(content).not.toMatch(/--allow-|\s-A\b/);
    expect(dockerfile(f, { denoPermissions: [] })).toBe(content);
  });

  it("refuses a permission the schema would not take, should a plan bring one", () => {
    expect(denoPermissionFlags(["net", "read=/app/data"])).toEqual([
      "--allow-net",
      "--allow-read=/app/data",
    ]);
    const paths = ["read=..", "read=/app/../etc", "write=/app/data,../x"];
    const others = ["all", "run", "ffi=./x.so", "net --allow-run", "net=x\n-A", "env=$(id)"];
    for (const bad of [...others, ...paths]) {
      expect(() => denoPermissionFlags([bad]), bad).toThrow(/can't give Deno/);
    }
  });

  it("builds a Fresh app with its task and serves the output's default export", () => {
    const content = dockerfile(oak(), {
      jsApp: { entry: "_fresh/server.js", serve: true, buildTask: true },
      denoPermissions: ["env", "read=/app"],
    });
    const steps = ["deno install --frozen", "deno task build", "deno cache --frozen ./_fresh/"];
    const at = steps.map((step) => content.indexOf(`\nRUN ${step}`));
    expect(at).toEqual([...at].sort((a, b) => a - b));
    expect(at).not.toContain(-1);
    expect(content).toContain(
      "\nexec deno serve --no-prompt --cached-only --frozen --host 0.0.0.0 --port 3000 --allow-env --allow-read=/app ./_fresh/server.js\n",
    );
  });

  it("works in the app's folder", () => {
    const content = dockerfile(oak({ appDir: "api" }), { jsApp: { entry: "api/src/main.ts" } });
    expect(content).toContain("\nRUN cd api && deno install --frozen\n");
    expect(content).toContain("\nRUN cd api && deno cache --frozen ./src/main.ts\n");
    expect(content).toContain("\ncd /app/api\nexec deno run ");
  });

  it("mounts the npm token as a build secret in the download steps only", () => {
    const content = dockerfile(oak(), {
      env: [TOKEN],
      jsApp: { entry: "main.ts", buildTask: true },
    });
    const lines = content.split("\n").filter((line) => line.includes("NPM_TOKEN"));
    expect(lines).toEqual([
      "RUN --mount=type=secret,id=NPM_TOKEN,env=NPM_TOKEN deno install --frozen",
      "RUN --mount=type=secret,id=NPM_TOKEN,env=NPM_TOKEN deno cache --frozen ./main.ts",
    ]);
  });

  it("refuses an app without a known entry file, and one that isn't a JavaScript server", () => {
    expect(() => dockerfile(oak(), { jsApp: {} })).toThrow(/deno run main\.ts|without the file/);
    const python = oak({ languages: ["python"], frameworks: [{ name: "django", path: "." }] });
    expect(() => dockerfile(python)).toThrow(/only for an app that runs a JavaScript server/);
  });
});
