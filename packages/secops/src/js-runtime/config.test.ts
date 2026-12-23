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
/** A start script of the user's, where only the known ways are looked for. */
const script = (text: string, input: Omit<JsRuntimeConfigInput, "files"> = {}) =>
  checkJsRuntimeConfig({
    files: [{ path: "start.sh", content: `#!/bin/sh\n${text}\n` }],
    ...input,
  });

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
    expect(script("echo deno run -A main.ts")).toEqual([]);
    expect(script("command -v deno && x=$(deno eval 'console.log(1)')")).toEqual([]);
  });

  describe("deno-allow-all", () => {
    it("finds every way to give all permissions", () => {
      for (const text of [
        "deno run --allow-all=true --cached-only main.ts",
        "deno run -A=true --cached-only main.ts",
        "deno -A --cached-only ./worker",
        "deno watch -A --cached-only main.ts",
        "deno repl -A",
        "deno x --cached-only npm:prisma migrate deploy",
        "dx --cached-only prisma migrate deploy",
        "deno x --allow-net -A --cached-only prisma",
        "timeout 300 deno run -A --cached-only main.ts",
        "nice -n 10 deno run -A --cached-only main.ts",
        "env -u FOO deno run -A --cached-only main.ts",
        "xargs deno run -A --cached-only main.ts",
        "exec -a x deno run -A --cached-only main.ts",
        "cd jobs&&deno run -A --cached-only main.ts",
        "true;deno run -A --cached-only main.ts",
        "(deno run -A --cached-only main.ts)",
        "if true; then deno run -A --cached-only main.ts; fi",
        "while true; do deno run -A --cached-only main.ts; done",
        "! deno run -A --cached-only main.ts",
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
        expect(rules(script(text)), text).toEqual(["high js-runtime/deno-allow-all"]);
        expect(rules(command(text)), text).toEqual(["high js-runtime/deno-allow-all"]);
      }
    });

    it("leaves a package that deno x gives permissions of its own, and a denied one, alone", () => {
      for (const text of [
        "deno x --cached-only --allow-read npm:serve .",
        "deno x --cached-only -RN npm:serve .",
        "deno x --install-alias",
        "deno run --cached-only --allow-all=false main.ts",
        "deno test -A",
      ]) {
        expect(script(text), text).toEqual([]);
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
      expect(script("deno task start", { tasks: { start: "deno task start" } })).toEqual([]);
      expect(script("deno task start")).toEqual([]);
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
        "bunx prisma migrate deploy",
        "bun x prisma migrate deploy",
        "bunx --bun -y prisma migrate deploy --no-install",
        "deno x --allow-read npm:serve .",
      ]) {
        expect(rules(script(text)), text).toEqual(["medium js-runtime/uncached-imports"]);
      }
      expect(rules(command("bunx prisma migrate deploy", { runtime: "bun" }))).toEqual([
        "medium js-runtime/uncached-imports",
      ]);
    });

    it("leaves other deno commands and Bun's default alone", () => {
      for (const text of [
        "deno --version",
        "deno fmt",
        "bun src/index.ts",
        "bun run start",
        "bunx --no-install prisma migrate deploy",
        "bun x --bun --no-install prisma migrate deploy",
        "bunx --version",
      ]) {
        expect(script(text), text).toEqual([]);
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
        "bun i -gf pm2",
        "bun run install-assets",
        "npm install -g bun",
      ]) {
        expect(build(BUN, step, BUN_START), step).toEqual([]);
      }
      expect(build(DENO, "deno install -gArf jsr:@deno/deployctl", DENO_START)).toEqual([]);
    });

    it("reads only the stages the final one builds on or copies from, however far back", () => {
      const stages = (copy: string) =>
        rules(
          dockerfile([
            "FROM oven/bun:1 AS deps",
            "RUN bun install",
            "FROM oven/bun:1 AS Build",
            copy,
            "FROM oven/bun:1",
            "ENV NODE_ENV=production",
            "COPY --chown=bun:bun --from=build /app /app",
            BUN_START,
          ]),
        );
      expect(stages("RUN bun test")).toEqual([]);
      for (const copy of [
        "COPY --from=deps /app/node_modules ./node_modules",
        "COPY --from=0 /app/node_modules ./node_modules",
        "RUN --mount=type=bind,from=deps,target=/deps cp -r /deps/app .",
      ]) {
        expect(stages(copy), copy).toEqual(["medium js-runtime/unfrozen-install"]);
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

    it("fills in a build argument's default and a fallback, and is silent when it can't", () => {
      const env = (...lines: string[]) =>
        rules(dockerfile(["ARG MODE=production", BUN[0] as string, ...lines, BUN_START]));
      for (const lines of [
        ["ARG NODE_ENV=production", "ENV NODE_ENV=$NODE_ENV"],
        ["ARG NODE_ENV=production", "ENV NODE_ENV ${NODE_ENV}"],
        ["ARG NODE_ENV", "ENV NODE_ENV=${NODE_ENV:-production}"],
        ["ARG MODE", "ENV NODE_ENV=$MODE"],
        ["ENV A=production", 'ENV NODE_ENV="$A"'],
        // No default, or none that can be read: it says nothing.
        ["ARG NODE_ENV", "ENV NODE_ENV=$NODE_ENV"],
        ["ENV NODE_ENV=$OTHER"],
        ["ARG A", "ENV NODE_ENV=${A:?set it}"],
        ["ARG A", "ENV NODE_ENV=${A:-${B}}"],
      ]) {
        expect(env(...lines), lines.join("; ")).toEqual([]);
      }
      for (const lines of [
        ["ARG NODE_ENV=development", "ENV NODE_ENV=$NODE_ENV"],
        ["ENV NODE_ENV=${NODE_ENV:-development}"],
      ]) {
        expect(env(...lines), lines.join("; ")).toEqual(["medium js-runtime/node-env"]);
      }
      const start = (value: string) =>
        rules(
          dockerfile([
            BUN[0] as string,
            "COPY <<'EOF' /start.sh",
            "#!/bin/sh",
            `export NODE_ENV=${value}`,
            "exec bun --no-install src/index.ts",
            "EOF",
            'ENTRYPOINT ["/start.sh"]',
          ]),
        );
      expect(start("${NODE_ENV:-production}")).toEqual([]);
      expect(start('"$1"')).toEqual([]);
      expect(start("${NODE_ENV:-test}")).toEqual(["medium js-runtime/node-env"]);
    });

    it("isn't asked of an image for development or tests", () => {
      const content = `${[BUN[0], "ENV NODE_ENV=development", BUN_START].join("\n")}\n`;
      const of = (path: string) => rules(checkJsRuntimeConfig({ files: [{ path, content }] }));
      for (const path of [
        "Dockerfile.dev",
        "docker/dev.Dockerfile",
        "Dockerfile.development",
        "Dockerfile.test",
        ".devcontainer/Dockerfile",
      ]) {
        expect(of(path), path).toEqual([]);
      }
      for (const path of ["Dockerfile", "Dockerfile.prod", "Dockerfile.device"]) {
        expect(of(path), path).toEqual(["medium js-runtime/node-env"]);
      }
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
