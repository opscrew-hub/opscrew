import type { AppBuild, DeployPlan, ProjectFacts } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { renderDockerAssets } from "../docker";
import { facts } from "./__fixtures__/facts";

const BUILD = {
  builder: "generated-dockerfile",
  chosen: "user",
  reason: "test",
  runtime: { language: "node", version: "24" },
  probe: "node",
  jsRuntime: "node",
} as AppBuild;

const TOKEN = { name: "NPM_TOKEN", secret: true, source: "user", buildSecret: true } as const;

function dockerfile(
  f: ProjectFacts,
  o: { env?: DeployPlan["app"]["env"]; build?: AppBuild; sqliteFolder?: string } = {},
): string {
  const files = renderDockerAssets(f, {
    appPort: 3000,
    healthPath: "/healthz",
    app: { build: o.build ?? BUILD, env: o.env ?? [] },
    ...(o.sqliteFolder === undefined ? {} : { sqliteFolder: o.sqliteFolder }),
  });
  return files.find((file) => file.path.endsWith("Dockerfile"))?.content ?? "";
}

/** The lines from the last `FROM` on. */
const runtimeStage = (content: string) => content.slice(content.lastIndexOf("\nFROM "));

const NEXT = facts({
  frameworks: [{ name: "next", version: "16.0.0", path: "." }],
  appKind: "fullstack",
});

describe('the image of jsRuntime "node"', () => {
  it("runs the app as uid 10001 under the pinned tini, through the entrypoint that sizes the heap", () => {
    const content = dockerfile(facts());
    const stage = runtimeStage(content);
    expect(content.match(/^ADD --checksum=sha256:[0-9a-f]{64} .*tini-static-/gm)).toHaveLength(2);
    expect(stage).toContain("\nENV NODE_ENV=production PORT=3000 HOST=0.0.0.0\n");
    // The app's files are root's.
    expect(stage).toContain("\nCOPY --from=build /app ./\n");
    expect(content).not.toContain("--chown");
    expect(stage).toContain("\nUSER 10001:10001\n");
    expect(stage).toContain("\ncd /app\nexec npm start\nOPSCREW_EOF\n");
    expect(stage).toContain("_opscrew_heap=$(( $_opscrew_mem * 75 / 100 ))");
    expect(stage.trimEnd().split("\n").slice(-3)).toEqual([
      "EXPOSE 3000",
      "STOPSIGNAL SIGTERM",
      'ENTRYPOINT ["/usr/local/bin/tini", "--", "/usr/local/bin/opscrew-js-entrypoint"]',
    ]);
    expect(stage).not.toMatch(/^CMD /m);
  });

  it("starts an app in a folder there, and a command that needs a shell through one", () => {
    const start = (startCommand: string, appDir = ".") =>
      /\ncd (.+)\nexec (.+)\n/
        .exec(dockerfile(facts({ appDir, build: { startCommand } })))
        ?.slice(1, 3);
    expect(start("cd api && npm start", "api")).toEqual(["/app/api", "npm start"]);
    expect(start("node dist/main.js")).toEqual(["/app", "node dist/main.js"]);
    expect(start("NODE_ENV=production node a.js")).toEqual([
      "/app",
      "sh -c 'NODE_ENV=production node a.js'",
    ]);
    expect(start("node a.js && node b.js")).toEqual(["/app", "sh -c 'node a.js && node b.js'"]);
  });

  it("keeps a Next.js app's cache in /tmp, for the read-only image", () => {
    const content = dockerfile(NEXT);
    expect(content).toContain('ln -s /tmp/next-cache "$next/cache"');
    expect(content).toContain("\nmkdir -p /tmp/next-cache\ncd /app\nexec sh /app/opscrew-start.sh");
    const folder = dockerfile({ ...NEXT, appDir: "apps/web", monorepo: true });
    expect(folder).toContain("for next in /out/.next /out/apps/web/.next; do");
  });

  it("gives the folders volumes keep to the app's user", () => {
    const stage = runtimeStage(dockerfile(facts(), { sqliteFolder: "/app/data" }));
    expect(stage).toContain("\nRUN mkdir -p /app/data && chown -R 10001:10001 /app/data\n");
  });

  it("mounts the npm token only in the steps that install packages, never as an ARG or ENV", () => {
    const mount = "RUN --mount=type=secret,id=NPM_TOKEN,env=NPM_TOKEN ";
    for (const packageManager of ["npm", "pnpm", "yarn"] as const) {
      const content = dockerfile(facts({ packageManager }), { env: [TOKEN] });
      const lines = content.split("\n").filter((line) => line.includes("NPM_TOKEN"));
      // The install, then the install of the production packages alone.
      expect(lines, packageManager).toHaveLength(2);
      for (const line of lines) expect(line.startsWith(mount), line).toBe(true);
      expect(content).toContain("\nRUN npm run build\n");
    }
    expect(dockerfile(facts())).not.toContain("NPM_TOKEN");
    const plain = { ...TOKEN, buildSecret: false };
    expect(dockerfile(facts(), { env: [plain] })).not.toContain("NPM_TOKEN");
  });

  it("refuses a static site, a Python app and an app Bun installs", () => {
    expect(() => dockerfile(facts({ appKind: "static-spa", frameworks: [] }))).toThrow(
      /only for an app that runs a JavaScript server/,
    );
    expect(() =>
      dockerfile(facts({ languages: ["python"], frameworks: [{ name: "fastapi", path: "." }] })),
    ).toThrow(/reads this one as python-fastapi/);
    expect(() => dockerfile(facts({ packageManager: "bun" }))).toThrow(/this app uses Bun/);
  });
});
