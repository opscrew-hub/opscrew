import { execFileSync } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { inToolFolder, nestedCheckouts } from "./foreign-folders";
import { executeBuiltinTool, readOpenedFiles } from "./index";
import { tempDir } from "./testing/temp-dir";

async function write(root: string, files: Record<string, string>): Promise<void> {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
}

async function project(files: Record<string, string>): Promise<string> {
  const root = await tempDir("opscrew-foreign-");
  await write(root, files);
  return root;
}

/** The files that make `folder` a repository for Git, as far as one looks from outside. */
const repository = (folder: string) => ({
  [`${folder}/.git/HEAD`]: "ref: refs/heads/main\n",
  [`${folder}/.git/refs/heads/main`]: "",
});

function git(cwd: string, ...args: string[]): void {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)),
  );
  const as = ["-c", "user.name=OpsCrew Test", "-c", "user.email=test@opscrew.invalid"];
  const allow = ["-c", "protocol.file.allow=always", "-c", "init.defaultBranch=main"];
  execFileSync("git", [...as, ...allow, ...args], { cwd, env, stdio: "pipe" });
}

describe("nestedCheckouts, with real repositories", () => {
  it("knows a worktree and a clone from a submodule and a tracked folder", async () => {
    const base = await project({
      "library/index.js": "1;\n",
      "app/src/index.js": "1;\n",
      "app/tools/run.js": "1;\n",
    });
    const library = join(base, "library");
    const app = join(base, "app");
    git(library, "init", "-q");
    git(library, "add", "-A");
    git(library, "commit", "-q", "-m", "initial");
    git(app, "init", "-q");
    git(app, "submodule", "add", "-q", library, "libs/shared");
    git(app, "add", "-A");
    git(app, "commit", "-q", "-m", "initial");
    git(app, "worktree", "add", "-q", ".claude/worktrees/other", "-b", "other");
    git(app, "clone", "-q", library, "reference");
    // A `.git` put into a folder that the project tracks.
    await rm(join(app, "src", ".git"), { recursive: true, force: true });
    git(join(app, "src"), "init", "-q");
    await writeFile(join(app, "tools", ".git"), "gitdir: ../nowhere\n");

    const isNested = nestedCheckouts(app);
    expect(isNested(".claude/worktrees/other")).toBe(true);
    expect(isNested("reference")).toBe(true);
    expect(isNested("libs/shared")).toBe(false);
    expect(isNested("src")).toBe(false);
    expect(isNested("tools")).toBe(false);

    // The project itself can be a linked worktree: its submodules are in its own `modules` folder.
    const other = join(app, ".claude", "worktrees", "other");
    git(other, "submodule", "update", "-q", "--init");
    git(other, "clone", "-q", library, "reference");
    const inWorktree = nestedCheckouts(other);
    expect(inWorktree("libs/shared")).toBe(false);
    expect(inWorktree("reference")).toBe(true);
    // Or a submodule, or a folder below the repository's top.
    await write(app, repository("libs/shared/copy"));
    expect(nestedCheckouts(join(app, "libs", "shared"))("copy")).toBe(true);
    expect(nestedCheckouts(join(app, "libs"))("shared")).toBe(false);
  }, 120_000);
});

describe("nestedCheckouts", () => {
  const none: ReadonlySet<string> = new Set();

  it("takes a worktree that was moved for one, and no other `.git` that isn't a repository", async () => {
    const root = await project({
      ...repository("."),
      "moved/.git": "gitdir: /gone/.git/worktrees/moved\n",
      "text/.git": "hello\n",
      "blank/.git": "",
      "empty/.git/readme": "",
    });
    const isNested = nestedCheckouts(root, none);
    expect(["moved", "text", "blank", "empty", "missing"].map(isNested)).toEqual([
      true,
      false,
      false,
      false,
      false,
    ]);
  });

  it("goes on with a folder that holds tracked files, whatever its case", async () => {
    const root = await project({
      ...repository("."),
      ...repository("src/app"),
      ...repository("x"),
    });
    const isNested = nestedCheckouts(root, new Set(["Src/App/deep/index.js", "xy/index.js"]));
    expect(isNested("src/app")).toBe(false);
    expect(isNested("x")).toBe(true);
  });

  it("knows the submodules of a submodule, and one with its repository inside", async () => {
    const root = await project({
      ...repository("."),
      ".gitmodules":
        '[submodule "a"]\n\tpath = libs/a\n\turl = ../a\n[submodule "old"]\n\tpath = "old one" ; kept\n',
      "libs/a/.git": "gitdir: ../../.git/modules/a\n",
      "libs/a/.gitmodules": '[submodule "b"]\n\tpath = b\n',
      "libs/a/b/.git": "gitdir: ../../../.git/modules/a/modules/b\n",
      ...repository("libs/a/clone"),
      ...repository("old one"),
      ".git/modules/a/modules/b/HEAD": "",
    });
    const isNested = nestedCheckouts(root, none);
    expect(["libs/a", "libs/a/b", "libs/a/clone", "old one"].map(isNested)).toEqual([
      false,
      false,
      true,
      false,
    ]);
    // Listed, but another worktree stands there.
    await writeFile(join(root, "libs/a/.git"), "gitdir: ../../.git/worktrees/a\n");
    expect(nestedCheckouts(root, none)("libs/a")).toBe(true);
  });

  it("finds nothing nested in a folder that is in no repository", async () => {
    const root = await project(repository("one"));
    expect(nestedCheckouts(root)("one")).toBe(false);
  });
});

it("knows the files in an editor's or an agent's folder, at any depth", () => {
  expect(inToolFolder(".claude/settings.json")).toBe(true);
  expect(inToolFolder("apps/web/.vscode/launch.json")).toBe(true);
  expect(inToolFolder(".claude")).toBe(false);
  expect(inToolFolder(".github/workflows/ci.yml")).toBe(false);
});

describe("what reads the project's files", () => {
  const files = {
    ...repository("."),
    ".gitattributes": "*.secret filter=git-crypt diff=git-crypt\n",
    "src/app.secret": "token",
    ".claude/worktrees/other/.git": "gitdir: /gone/.git/worktrees/other\n",
    ".claude/worktrees/other/.gitattributes": "*.js filter=git-crypt diff=git-crypt\n",
    ".claude/worktrees/other/app.js": "token",
    "copy/.git": "gitdir: /gone/.git/worktrees/copy\n",
    "copy/app.js": "token",
  };

  it("finds the files git-crypt opened in the project, and everywhere for the agents' rules", async () => {
    const root = await project(files);
    expect(readOpenedFiles(root)).toMatchObject({
      files: ["src/app.secret"],
      ignorePatterns: ["**/*.secret"],
    });
    expect(readOpenedFiles(root, { nested: true }).files).toContain(
      ".claude/worktrees/other/app.js",
    );
  });

  it("leaves them out of an agent's search, unless it searches one of them", async () => {
    const root = await project(files);
    const runner = { run: async () => ({ exitCode: 1, stdout: "", stderr: "" }) };
    const search = (input: Record<string, unknown>) =>
      executeBuiltinTool("Glob", input, { projectRoot: root, env: {}, runner });
    expect((await search({ pattern: "**/app.*" })).output).toBe("src/app.secret");
    expect((await search({ pattern: "*.js", path: "copy" })).output).toBe("copy/app.js");
  });
});
