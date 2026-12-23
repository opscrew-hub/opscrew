// The settings files with a package registry's token: which are found, and what each image's build
// does with them.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fakeSecret } from "@opscrew/core/testing";
import type { AppBuild, ProjectFacts } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { makeFacts, ScriptedRunner } from "../testing";
import {
  checkNpmTokens,
  emptiesNpmTokens,
  type ImageNpmTokens,
  imageNpmTokens,
  npmTokenFiles,
  untrackedFiles,
} from "./npm-tokens";

const TOKEN = fakeSecret("generic-password", "npm");
const NPMRC = `//npm.example.com/:_authToken=${TOKEN}\n`;

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function repo(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "opscrew-npm-tokens-"));
  roots.push(root);
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
  return root;
}

describe("npmTokenFiles", () => {
  it("finds a file .gitignore matches, and one in a folder named like a build's output", async () => {
    const root = await repo({
      ".gitignore": ".npmrc\n",
      ".npmrc": NPMRC,
      "packages/build/.npmrc": NPMRC,
      "dist/.yarnrc.yml": `npmAuthToken: "${TOKEN}"\n`,
      "vendor/ui/bunfig.toml": `[install.registry]\ntoken = "${TOKEN}"\n`,
      "web/.yarnrc": `"//npm.example.com/:_authToken" "${TOKEN}"\n`,
      "web/.npmrc": "legacy-peer-deps=true\n",
      "node_modules/x/.npmrc": NPMRC,
      "web/node_modules/x/.npmrc": NPMRC,
      ".git/.npmrc": NPMRC,
    });
    expect(await npmTokenFiles(root)).toEqual([
      ".npmrc",
      "dist/.yarnrc.yml",
      "packages/build/.npmrc",
      "vendor/ui/bunfig.toml",
      "web/.yarnrc",
    ]);
    expect(await npmTokenFiles(root, "packages")).toEqual(["packages/build/.npmrc"]);
    expect(await npmTokenFiles(root, "gone")).toEqual([]);
  });
});

const NODE = makeFacts({
  languages: ["typescript"],
  frameworks: [{ name: "express", path: "." }],
  appKind: "api",
  build: { startCommand: "node server.js" },
});
const PHP = makeFacts({
  languages: ["php"],
  frameworks: [{ name: "laravel", path: "." }],
  appDir: "web",
  build: {},
});
const PYTHON = makeFacts({
  languages: ["python"],
  frameworks: [{ name: "fastapi", path: "." }],
  build: {},
});

const build = (
  language: AppBuild["runtime"]["language"],
  o: Partial<AppBuild> = {},
): Parameters<typeof imageNpmTokens>[2] => ({
  builder: "generated-dockerfile",
  runtime: { language },
  ...o,
});

describe("imageNpmTokens", () => {
  it("knows what each image's build does with them, in the folder it copies", async () => {
    const root = await repo({ ".npmrc": NPMRC, "web/.npmrc": NPMRC });
    const withFrontEnd = { ...PHP, build: { buildCommand: "npm run build" } };
    const all = [".npmrc", "web/.npmrc"];
    const cases: [ProjectFacts, ReturnType<typeof build>, ImageNpmTokens | undefined][] = [
      [NODE, build("node"), { use: "emptied", files: all }],
      [NODE, undefined, { use: "emptied", files: all }],
      [NODE, build("node", { jsRuntime: "bun" }), { use: "ignored", files: all }],
      [PHP, build("php"), { use: "ignored", files: ["web/.npmrc"] }],
      [withFrontEnd, build("php"), { use: "emptied", files: ["web/.npmrc"] }],
      [PYTHON, build("python"), { use: "ignored", files: all }],
      [NODE, build("node", { builder: "railpack" }), { use: "copied", files: all }],
      [PHP, build("php", { builder: "buildpacks" }), { use: "copied", files: ["web/.npmrc"] }],
      [NODE, build("node", { builder: "own-dockerfile" }), undefined],
      [NODE, build("go"), undefined],
      [NODE, build("elixir"), undefined],
    ];
    for (const [facts, plan, expected] of cases) {
      expect(await imageNpmTokens(root, facts, plan), JSON.stringify(plan)).toEqual(expected);
    }
    expect(await imageNpmTokens(await repo({ "a.js": "" }), NODE, build("node"))).toBeUndefined();
  });

  it("looks in the folder Railpack and Buildpacks build from: a workspace member's is the root", async () => {
    const member = { ...NODE, monorepo: true, appDir: "apps/web" };
    const alone = { ...member, monorepo: false };
    const root = await repo({ ".npmrc": NPMRC, "apps/web/package.json": "{}" });
    const both = await repo({ ".npmrc": NPMRC, "apps/web/.npmrc": NPMRC });
    for (const builder of ["railpack", "buildpacks"] as const) {
      const at = (dir: string, facts: ProjectFacts) =>
        imageNpmTokens(dir, facts, build("node", { builder }));
      expect(await at(root, member), builder).toEqual({ use: "copied", files: [".npmrc"] });
      expect(await at(both, member), builder).toEqual({
        use: "copied",
        files: [".npmrc", "apps/web/.npmrc"],
      });
      expect(await at(root, alone), builder).toBeUndefined();
      expect(await at(both, alone), builder).toEqual({ use: "copied", files: ["apps/web/.npmrc"] });
    }
  });
});

describe("untrackedFiles", () => {
  const files = [".npmrc", "my app/.npmrc"];
  const asked = async (result: { exitCode?: number; stdout: string }) => {
    const runner = new ScriptedRunner(() => ({ exitCode: 0, stderr: "", ...result }));
    return { found: await untrackedFiles(runner, "/repo", files), calls: runner.calls };
  };

  it("names those git doesn't track, by their whole path", async () => {
    const { found, calls } = await asked({ stdout: "my app/.npmrc\0" });
    expect(found).toEqual(["my app/.npmrc"]);
    expect(calls.map(({ args }) => args)).toEqual([
      ["-C", "/repo", "--literal-pathspecs", "ls-files", "--others", "-z", "--", ...files],
    ]);
  });

  it("names none when git can't say, and doesn't ask it about no file", async () => {
    expect((await asked({ exitCode: 128, stdout: "my app/.npmrc\0" })).found).toEqual([]);
    const runner = new ScriptedRunner();
    expect(await untrackedFiles(runner, "/repo", [])).toEqual([]);
    expect(runner.calls).toEqual([]);
  });
});

describe("emptiesNpmTokens", () => {
  it("is false for a form the build can't empty, and when the credential is elsewhere too", () => {
    for (const [file, text] of [
      [".npmrc", NPMRC],
      [".yarnrc.yml", `npmAuthIdent: ci:a,#}${TOKEN}\nyarnPath: y.cjs\n`],
      [".yarnrc.yml", `npmScopes:\n  a: { npmAuthToken: ${TOKEN}, npmAlwaysAuth: true }\n`],
      [".yarnrc.yml", `npmAuthToken: "\${NPM_TOKEN:-${TOKEN}}"\n`],
    ] as const) {
      expect(emptiesNpmTokens(file, text), text).toBe(true);
    }
    for (const [file, text] of [
      [".npmrc", `${NPMRC}# before: ${TOKEN}\n`],
      [".yarnrc.yml", `npmAuthToken: >-\n  ${TOKEN}\n`],
      [".yarnrc.yml", `npmAuthToken:\n  ${TOKEN}\n`],
      [".yarnrc.yml", `x: &a ${TOKEN}\nnpmAuthToken: *a\n`],
      [".yarnrc.yml", `npmAuthToken: &a ${TOKEN}\nx: *a\n`],
      [".yarnrc.yml", `"npmAuth\\u0054oken": ${TOKEN}\n`],
      // Emptying it would drop the comma that ends the setting.
      [".yarnrc.yml", `a: {\n  npmAuthToken: ${TOKEN},\n  b: c }\n`],
      [".yarnrc.yml", `a: [\nnpmAuthToken: ${TOKEN}\n`],
    ] as const) {
      expect(emptiesNpmTokens(file, text), text).toBe(false);
    }
  });
});

describe("checkNpmTokens", () => {
  const check = async (
    files: Record<string, string>,
    use: ImageNpmTokens["use"],
    o: { existing?: string; folder?: string; untracked?: string[] } = {},
  ) =>
    checkNpmTokens(
      await repo(files),
      { files: Object.keys(files), use },
      {
        path: "Dockerfile",
        existing: o.existing,
        folder: o.folder ?? ".",
        untracked: o.untracked ?? [],
        command: "opscrew design",
      },
    );

  it("says what to do for each image, without the token", async () => {
    const ignored = await check({ ".npmrc": NPMRC }, "ignored");
    expect(ignored.warnings[0]).toContain("OpsCrew's .dockerignore keeps it out of the image");
    const copied = await check({ ".npmrc": NPMRC }, "copied");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: npm's own syntax, not a template.
    expect(copied.warnings[0]).toContain("Revoke the token. On Railpack, write ${NPM_TOKEN} in");
    expect(copied.warnings[0]).toContain("buildSecret: true");
    expect(copied.warnings[0]).toContain("Buildpacks can't give its build a secret");
    const emptied = await check({ ".npmrc": NPMRC }, "emptied");
    expect(emptied).toMatchObject({
      refused: [],
      warnings: [expect.stringContaining("takes the")],
    });
    expect(JSON.stringify([ignored, copied, emptied])).not.toContain(TOKEN);
  });

  it("refuses a form the build can't empty, unless the Dockerfile there is an older one", async () => {
    const files = { "web/.yarnrc.yml": `npmAuthToken: >-\n  ${TOKEN}\n` };
    expect((await check(files, "emptied")).refused).toEqual(["web/.yarnrc.yml"]);
    const ours = { existing: "RUN node - '/app/.yarnrc.yml' <<'EOF'\n", folder: "web" };
    expect((await check(files, "emptied", ours)).refused).toEqual(["web/.yarnrc.yml"]);
    const old = await check(files, "emptied", { existing: "FROM node:24\nCOPY . .\n" });
    expect(old.refused).toEqual([]);
    expect(old.warnings[0]).toContain("Dockerfile doesn't keep it out of the image");
  });

  it("takes a Dockerfile at its word only for the files it names, by their whole path", async () => {
    const files = { ".npmrc": NPMRC, "apps/web/.npmrc": NPMRC, "it's/bunfig.toml": "" };
    const step = (...paths: string[]) => `RUN node - ${paths.join(" ")} <<'EOF'\n`;
    const bun = "RUN rm -f '/out/it'\\''s/bunfig.toml'\n";
    const says = async (existing: string) =>
      (await check(files, "emptied", { existing })).warnings[0];
    const old = "Dockerfile doesn't keep them out of the image";
    expect(await says(step("'/out/apps/web/.npmrc'") + bun)).toContain(old);
    expect(await says(step("'/out/.npmrc'") + bun)).toContain(old);
    expect(await says(step("'/out/.npmrc'", "'/out/apps/web/.npmrc'"))).toContain(old);
    expect(await says(step("'/out/.npmrc'", "'/out/apps/web/.npmrc'") + bun)).toContain(
      "takes the token out",
    );
  });

  it("says that a file git doesn't track is only on this computer, and never refuses it", async () => {
    const files = { ".npmrc": NPMRC, "web/.yarnrc.yml": `npmAuthToken: >-\n  ${TOKEN}\n` };
    const mine = "only on this computer";
    for (const use of ["emptied", "ignored", "copied"] as const) {
      const all = await check(files, use, { untracked: Object.keys(files) });
      expect(all.refused, use).toEqual([]);
      expect(all.warnings, use).toEqual([expect.stringContaining(mine)]);
      expect(all.warnings[0], use).toMatch(/^Git doesn't track \.npmrc and web\/\.yarnrc\.yml/);
      expect(all.warnings[0], use).not.toMatch(/anyone|Revoke/);
    }
    const one = await check(files, "emptied", { untracked: ["web/.yarnrc.yml"] });
    expect(one.refused).toEqual([]);
    expect(one.warnings).toEqual([
      expect.stringMatching(/^\.npmrc holds .*anyone with a copy of the repository/),
      expect.stringMatching(/^Git doesn't track web\/\.yarnrc\.yml/),
    ]);
    const other = await check(files, "emptied", { untracked: [".npmrc"] });
    expect(other.refused).toEqual(["web/.yarnrc.yml"]);
  });

  it("warns about a password in an address, which stays", async () => {
    const address = `registry=https://ci:${TOKEN}@npm.example.com/\n`;
    const only = await check({ ".npmrc": address }, "emptied");
    expect(only.refused).toEqual([]);
    expect(only.warnings).toEqual([
      expect.stringMatching(/^\.npmrc has a password in a registry's address, which stays/),
    ]);
    const both = await check({ ".npmrc": NPMRC.replace(TOKEN, `${TOKEN}2`) + address }, "emptied");
    expect(both.warnings).toHaveLength(2);
  });
});
