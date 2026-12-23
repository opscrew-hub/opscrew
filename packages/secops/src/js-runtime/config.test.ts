// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell variables, not JavaScript.
import type { Finding } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { checkJsRuntimeConfig, type JsRuntimeConfigInput } from "./config";

const rules = (findings: Finding[]) => findings.map((f) => `${f.severity} ${f.ruleId}`);
const dockerfile = (lines: string[], input: Omit<JsRuntimeConfigInput, "files"> = {}) =>
  checkJsRuntimeConfig({
    files: [{ path: "Dockerfile", content: `${lines.join("\n")}\n` }],
    ...input,
  });
const command = (text: string, input: Omit<JsRuntimeConfigInput, "commands"> = {}) =>
  checkJsRuntimeConfig({ commands: [{ name: "The worker", command: text }], ...input });

const DENO = [
  "FROM denoland/deno:2.9.9 AS build",
  "COPY . .",
  "RUN deno install --frozen && deno cache --frozen main.ts",
  "FROM denoland/deno:2.9.9",
  "COPY --from=build /app /app",
];
const DENO_START =
  'CMD ["deno", "run", "--no-prompt", "--cached-only", "--frozen", "--allow-net=0.0.0.0:3000", "main.ts"]';
const BUN = [
  "FROM oven/bun:1.4.4-slim",
  "ENV NODE_ENV=production",
  "COPY . .",
  "RUN bun install --frozen-lockfile --production",
];
const BUN_START = 'CMD ["bun", "--no-install", "src/index.ts"]';

describe("checkJsRuntimeConfig", () => {
  it("passes a locked and cached image of each runtime", () => {
    expect(dockerfile([...DENO, DENO_START])).toEqual([]);
    expect(dockerfile([...BUN, BUN_START])).toEqual([]);
  });

  it("says nothing of an image that starts neither, nor of commands of other programs", () => {
    expect(dockerfile(["FROM node:24-slim", 'CMD ["node", "server.js", "-A"]'])).toEqual([]);
    expect(command("node worker.js --allow-all")).toEqual([]);
    expect(command("echo deno run -A main.ts")).toEqual([]);
  });

  describe("deno-allow-all", () => {
    it("refuses every way to give all permissions", () => {
      for (const text of [
        "deno run -A --cached-only main.ts",
        "deno run --allow-all --cached-only main.ts",
        "deno run -qA --cached-only main.ts",
        "deno -A --cached-only main.ts",
        "deno serve -A --cached-only main.ts",
        "deno --config deno.json run -A --cached-only main.ts",
        "exec deno run -A --cached-only main.ts",
        "env PORT=3000 deno run -A --cached-only main.ts",
        "sh -c 'cd /app && deno run -A --cached-only main.ts'",
        "/usr/bin/deno run -A --cached-only main.ts",
        "tini -- deno run -A --cached-only main.ts",
        "deno eval 'Deno.exit(0)'",
      ]) {
        expect(rules(command(text)), text).toEqual(["high js-runtime/deno-allow-all"]);
      }
    });

    it("reads the app's own arguments as the app's, not Deno's", () => {
      expect(command("deno run --cached-only main.ts -A --allow-all")).toEqual([]);
      expect(rules(command("deno run --cached-only -c deno.json -A main.ts"))).toEqual([
        "high js-runtime/deno-allow-all",
      ]);
    });

    it("finds it in a Dockerfile's start command, entrypoint and script, on its line", () => {
      const start = 'CMD ["deno", "run", "-A", "--cached-only", "main.ts"]';
      const [finding, ...others] = dockerfile([...DENO, start]);
      expect(others).toEqual([]);
      expect(finding).toMatchObject({
        ruleId: "js-runtime/deno-allow-all",
        severity: "high",
        category: "config",
        source: "opscrew-js-runtime",
        file: "Dockerfile",
        line: 6,
      });
      for (const lines of [
        ['ENTRYPOINT ["deno", "run", "-A"]', 'CMD ["--cached-only", "main.ts"]'],
        // The official image's own entrypoint puts `deno` before these.
        ['CMD ["run", "-A", "--cached-only", "main.ts"]'],
        [
          "COPY <<'EOF' /entrypoint.sh",
          "#!/bin/sh",
          "exec deno run -A --cached-only main.ts",
          "EOF",
          'ENTRYPOINT ["/entrypoint.sh"]',
        ],
      ]) {
        expect(rules(dockerfile([...DENO, ...lines])), lines[0]).toEqual([
          "high js-runtime/deno-allow-all",
        ]);
      }
    });

    it("leaves a build step's permissions alone: they are gone from the image that runs", () => {
      expect(
        dockerfile([...DENO.slice(0, 3), "RUN deno run -A build.ts", ...DENO.slice(3), DENO_START]),
      ).toEqual([]);
    });

    it("reads the task that deno task runs, also through another", () => {
      const tasks = { start: "deno task serve", serve: "deno run -A --cached-only main.ts" };
      expect(rules(command("deno task start", { tasks }))).toEqual([
        "high js-runtime/deno-allow-all",
      ]);
      expect(command("deno task start", { tasks: { start: "deno task start" } })).toEqual([]);
      expect(command("deno task start")).toEqual([]);
    });
  });

  it("warns of permissions that leave Deno's sandbox", () => {
    for (const flag of [
      "--allow-run",
      "--allow-run=git",
      "--allow-ffi=./x.so",
      "--allow-sys",
      "-S",
    ]) {
      expect(rules(command(`deno run --cached-only ${flag} main.ts`)), flag).toEqual([
        "medium js-runtime/deno-sandbox-escape",
      ]);
    }
    expect(command("deno run --cached-only --allow-net --allow-read=/app main.ts")).toEqual([]);
  });

  describe("uncached-imports", () => {
    it("warns when Deno or Bun may download code at the start", () => {
      for (const text of [
        "deno run --allow-net main.ts",
        "deno main.ts",
        "deno run --cached-only --reload main.ts",
        "deno run https://example.com/server.ts",
        "bun --install=fallback src/index.ts",
        "bun run -i src/index.ts",
      ]) {
        expect(rules(command(text)), text).toEqual(["medium js-runtime/uncached-imports"]);
      }
    });

    it("leaves other deno commands and Bun's default alone", () => {
      for (const text of ["deno --version", "deno fmt", "bun src/index.ts", "bun run start"]) {
        expect(command(text), text).toEqual([]);
      }
    });
  });

  describe("unfrozen-install", () => {
    const build = (base: string[], step: string, start: string) =>
      rules(dockerfile([base[0] as string, "ENV NODE_ENV=production", `RUN ${step}`, start]));

    it("warns of an install that may change the lockfile", () => {
      for (const step of [
        "bun install",
        "cd web && bun i --no-save",
        "--mount=type=cache,target=/root/.bun bun install",
        "if [ -f bun.lock ]; then bun install; fi",
        '["bun", "install"]',
      ]) {
        expect(build(BUN, step, BUN_START), step).toEqual(["medium js-runtime/unfrozen-install"]);
      }
      for (const step of ["deno install", "deno cache main.ts", "deno install --frozen=false"]) {
        expect(build(DENO, step, DENO_START), step).toEqual(["medium js-runtime/unfrozen-install"]);
      }
    });

    it("passes locked installs, bun ci, global tools and added packages", () => {
      for (const step of [
        "bun install --frozen-lockfile",
        "bun install --production",
        "bun ci",
        "bun install -g pm2",
        "bun run install-assets",
        "npm install -g bun",
      ]) {
        expect(build(BUN, step, BUN_START), step).toEqual([]);
      }
    });
  });

  describe("node-env", () => {
    it("tells an unset NODE_ENV from another value", () => {
      const unset = [...BUN.filter((line) => !line.startsWith("ENV")), BUN_START];
      expect(rules(dockerfile(unset))).toEqual(["low js-runtime/node-env"]);
      const [finding] = dockerfile([...BUN, "ENV NODE_ENV=development", BUN_START]);
      expect(finding).toMatchObject({ severity: "medium", ruleId: "js-runtime/node-env", line: 5 });
    });

    it("takes the final stage's value and the start command's", () => {
      const twoStages = [
        "FROM oven/bun:1 AS b",
        "ENV NODE_ENV=production",
        "FROM oven/bun:1",
        BUN_START,
      ];
      expect(rules(dockerfile(twoStages))).toEqual(["low js-runtime/node-env"]);
      const inScript = (value: string) => [
        ...BUN,
        "COPY <<'EOF' /start.sh",
        "#!/bin/sh",
        `export NODE_ENV=${value}`,
        "exec bun --no-install src/index.ts",
        "EOF",
        'ENTRYPOINT ["/start.sh"]',
      ];
      expect(dockerfile(inScript("production"))).toEqual([]);
      expect(rules(dockerfile(inScript("test")))).toEqual(["medium js-runtime/node-env"]);
    });

    it("asks it of a Node.js image only for a plan's runtime, and of Deno only when it is set", () => {
      const node = ["FROM node:24-slim", 'CMD ["node", "server.js"]'];
      expect(dockerfile(node)).toEqual([]);
      expect(rules(dockerfile(node, { runtime: "node" }))).toEqual(["low js-runtime/node-env"]);
      expect(rules(dockerfile([...DENO, "ENV NODE_ENV=development", DENO_START]))).toEqual([
        "medium js-runtime/node-env",
      ]);
    });
  });

  it("reads a *.sh start script, and names no text of the files", () => {
    const findings = checkJsRuntimeConfig({
      files: [{ path: "bin/start.sh", content: "#!/bin/sh\nexec deno run -A secret-name.ts\n" }],
    });
    expect(findings.map((f) => [f.ruleId, f.file, f.line])).toEqual([
      ["js-runtime/deno-allow-all", "bin/start.sh", 2],
      ["js-runtime/uncached-imports", "bin/start.sh", 2],
    ]);
    expect(JSON.stringify(findings)).not.toContain("secret-name");
  });
});
