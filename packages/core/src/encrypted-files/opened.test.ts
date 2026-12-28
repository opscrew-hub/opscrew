import { execFileSync } from "node:child_process";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { tempDir } from "../testing/temp-dir";
import { readOpenedFiles } from "./opened";

async function project(files: Record<string, string>): Promise<string> {
  const root = await tempDir("opscrew-opened-");
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
  return root;
}

it("finds the files git-crypt is set for, as its guide sets it", async () => {
  const root = await project({
    ".git/HEAD": "",
    ".gitattributes": [
      "# secrets",
      "secretfile filter=git-crypt diff=git-crypt",
      "*.keys filter=git-crypt-ops diff=git-crypt-ops",
      "secretdir/** filter=git-crypt diff=git-crypt",
      '"with space.txt" filter=git-crypt',
      "*.psd filter=lfs diff=lfs",
      "",
    ].join("\n"),
    "conf/.gitattributes": "* filter=git-crypt diff=git-crypt\n.gitattributes !filter !diff\n",
    "conf/prod.yaml": "a: b\n",
    "secretdir/deep/a.json": "{}",
    "app/secretfile": "x",
    "app/index.ts": "x",
    "art.psd": "x",
    "with space.txt": "x",
  });
  const opened = readOpenedFiles(root);
  expect([...opened.files].sort()).toEqual([
    "app/secretfile",
    "conf/prod.yaml",
    "secretdir/deep/a.json",
    "with space.txt",
  ]);
  expect(opened.has("conf/new/later.yaml")).toBe(true);
  expect(opened.has("CONF/Prod.yaml")).toBe(true);
  expect(opened.has("x/team.keys")).toBe(true);
  expect(opened.has("app/index.ts")).toBe(false);
  expect(opened.has("conf/.gitattributes")).toBe(false);
  expect(opened.has("art.psd")).toBe(false);
  expect(opened.ignorePatterns).toEqual([
    "**/secretfile",
    "**/*.keys",
    "secretdir/**",
    "**/with space.txt",
    "conf/**/*",
  ]);
});

it("names files by their path where the pattern would take others out of an image", async () => {
  const root = await project({
    ".gitattributes":
      "conf/*.yaml filter=git-crypt\nconf/open.yaml -filter\nconfig* filter=git-crypt\n",
    "conf/a.yaml": "",
    "conf/open.yaml": "",
    "config.json": "",
    "config/app.ts": "",
  });
  const opened = readOpenedFiles(root);
  expect(opened.has("conf/open.yaml")).toBe(false);
  expect(opened.has("config/app.ts")).toBe(false);
  expect(opened.ignorePatterns).toEqual(["conf/a.yaml", "config.json"]);
});

it("counts files, not folders, for a pattern that has every name", async () => {
  const root = await project({ ".gitattributes": "* filter=git-crypt\n", "conf/a.yaml": "" });
  const opened = readOpenedFiles(root);
  expect(opened.has("conf/a.yaml")).toBe(true);
  expect(opened.has("Conf")).toBe(false);
  expect(opened.has("")).toBe(false);
});

it("reads macros and the repository's own attributes, the last line first", async () => {
  const root = await project({
    ".git/info/attributes": "b.txt -filter\nc.txt filter=git-crypt\n",
    ".gitattributes": "[attr]secret filter=git-crypt diff=git-crypt\n*.txt secret\nd.txt text\n",
    "a.txt": "",
    "b.txt": "",
    "c.txt": "",
    "d.txt": "",
  });
  expect(readOpenedFiles(root).files).toEqual(["a.txt", "c.txt", "d.txt"]);
});

it("reads git-secret's list, also for files that aren't opened now", async () => {
  const root = await project({
    ".git/HEAD": "",
    ".gitsecret/paths/mapping.cfg": `conf/keys.json:${"a1".repeat(32)}\nlogin.txt\n`,
    "conf/keys.json": "{}",
    "conf/keys.json.secret": "",
    "login.txt.secret": "",
  });
  const opened = readOpenedFiles(root);
  expect(opened.files).toEqual(["conf/keys.json"]);
  expect(opened.has("login.txt")).toBe(true);
  expect(opened.has("conf/keys.json.secret")).toBe(false);
  expect(opened.ignorePatterns).toEqual(["conf/keys.json", "login.txt"]);
});

it("counts what the folders above a project's own say", async () => {
  const root = await project({
    ".git/HEAD": "",
    ".gitattributes": "apps/shop/conf/** filter=git-crypt\n*.keys filter=git-crypt\n",
    ".gitsecret/paths/mapping.cfg": "apps/shop/login.txt\napps/other/login.txt\n",
    "apps/shop/conf/a.yaml": "",
    "apps/shop/x.keys": "",
    "apps/shop/login.txt.secret": "",
  });
  const opened = readOpenedFiles(join(root, "apps", "shop"));
  expect([...opened.files].sort()).toEqual(["conf/a.yaml", "x.keys"]);
  expect(opened.has("login.txt")).toBe(true);
  expect([...opened.ignorePatterns].sort()).toEqual(["conf/a.yaml", "login.txt", "x.keys"]);
});

describe("a hostile project", () => {
  const none = { files: [], ignorePatterns: [] };
  const posix = process.platform !== "win32";

  it.runIf(posix)("reads no list through a link out of it", async () => {
    const outside = await project({
      "keys.txt": "a.txt\n",
      "paths/mapping.cfg": "a.txt\n",
      attributes: "a.txt filter=git-crypt\n",
    });
    const file = await project({ "a.txt": "", ".gitsecret/paths/x": "", ".git/info/x": "" });
    await symlink(join(outside, "keys.txt"), join(file, ".gitsecret/paths/mapping.cfg"));
    await symlink(join(outside, "attributes"), join(file, ".gitattributes"));
    await symlink(join(outside, "attributes"), join(file, ".git/info/attributes"));
    expect(readOpenedFiles(file)).toMatchObject(none);

    const folder = await project({ "a.txt": "", ".git/HEAD": "" });
    await symlink(outside, join(folder, ".gitsecret"));
    await symlink(outside, join(folder, ".git/info"));
    expect(readOpenedFiles(folder)).toMatchObject(none);
  });

  it.runIf(posix)(
    "keeps the files of a git-secret list it can't read, by their `.secret`",
    async () => {
      const root = await project({
        ".git/HEAD": "",
        ".gitsecret/paths/x": "",
        "a.txt": "",
        "conf/keys.json": "",
        "conf/keys.json.secret": "",
        "login.txt.secret": "",
      });
      expect(readOpenedFiles(root)).toMatchObject(none);
      await symlink(join(root, "a.txt"), join(root, ".gitsecret/paths/mapping.cfg"));
      const opened = readOpenedFiles(root);
      expect(opened.files).toEqual(["conf/keys.json"]);
      expect(opened.has("login.txt")).toBe(true);
      expect(opened.ignorePatterns).toEqual(["conf/keys.json", "login.txt"]);
    },
  );

  it.runIf(posix)("waits for no pipe", async () => {
    const root = await project({ "a.txt": "", ".gitsecret/paths/x": "", "conf/x": "" });
    for (const file of [".gitsecret/paths/mapping.cfg", ".gitattributes", ".git"]) {
      execFileSync("mkfifo", [join(root, file)]);
    }
    expect(readOpenedFiles(root)).toMatchObject(none);
    expect(readOpenedFiles(join(root, "conf"))).toMatchObject(none);
  });

  it("reads no list of an unusual size", async () => {
    const list = (lines: number) =>
      project({
        "a.txt": "",
        ".gitsecret/paths/mapping.cfg": `a.txt\n${"another/name.txt\n".repeat(lines)}`,
      });
    expect(readOpenedFiles(await list(1000)).files).toEqual(["a.txt"]);
    expect(readOpenedFiles(await list(20_000))).toMatchObject(none);
  });

  it("takes from git-secret's list only files that are there", async () => {
    const root = await project({
      ".gitsecret/paths/mapping.cfg": [
        "!.env",
        "#src",
        "*",
        "/etc/passwd",
        "../other/a.txt",
        "conf/../a.txt",
        "token = not-a-file",
        "b\u001b[2K.txt",
        "A.TXT",
        "!b.txt",
      ].join("\n"),
      ".env": "",
      "a.txt.secret": "",
      "!b.txt": "",
    });
    const opened = readOpenedFiles(root);
    expect(opened.files).toEqual(["!b.txt"]);
    expect(opened.ignorePatterns).toEqual(["?b.txt", "a.txt"]);
    expect(opened.has(".env")).toBe(false);
  });

  it("writes no pattern that brings files back, is a comment or can't be read", async () => {
    const root = await project({
      ".gitattributes": [
        "!conf/* filter=git-crypt",
        '"#conf/*" filter=git-crypt',
        '" conf/*" filter=git-crypt',
        "conf/[ab filter=git-crypt",
        "conf/[z-a].txt filter=git-crypt",
        "conf\\a.txt filter=git-crypt",
        "../conf/* filter=git-crypt",
        `${"*a".repeat(60)}*b filter=git-crypt`,
        "conf/a.txt filter=git-crypt",
      ].join("\n"),
      "conf/a.txt": "",
      "!x/.gitattributes": "*.key filter=git-crypt\n",
      "!x/a.key": "",
      ["a".repeat(200)]: "",
    });
    const opened = readOpenedFiles(root);
    expect([...opened.files].sort()).toEqual(["!x/a.key", "conf/a.txt"]);
    expect([...opened.ignorePatterns].sort()).toEqual(["?x/a.key", "conf/a.txt"]);
  });

  it.runIf(posix)("writes a name with a line end as one pattern", async () => {
    const name = "conf/a\n!.env ";
    const root = await project({
      ".gitattributes": "conf/* filter=git-crypt\nconf/b -filter\n",
      [name]: "",
      "conf/b": "",
    });
    const opened = readOpenedFiles(root);
    expect(opened.files).toEqual([name]);
    expect(opened.ignorePatterns).toEqual(["conf/a?!.env?"]);
  });
});

it("reads the settings of the repository that a linked worktree belongs to", async () => {
  const main = await project({ "a.txt": "" });
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", main, "-c", "user.name=t", "-c", "user.email=t@t.invalid", ...args]);
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "first");
  const linked = join(await tempDir("opscrew-linked-"), "tree");
  git("worktree", "add", "-q", linked);
  await mkdir(join(main, ".git", "info"), { recursive: true });
  await writeFile(join(main, ".git", "info", "attributes"), "a.txt filter=git-crypt\n");
  expect(readOpenedFiles(linked).files).toEqual(["a.txt"]);
});

it("finds nothing in a project without such files, or a folder that isn't there", async () => {
  const root = await project({ ".gitattributes": "* text=auto\n", "a.txt": "" });
  expect(readOpenedFiles(root)).toMatchObject({ files: [], ignorePatterns: [] });
  expect(readOpenedFiles(join(root, "none")).has("a.txt")).toBe(false);
});
