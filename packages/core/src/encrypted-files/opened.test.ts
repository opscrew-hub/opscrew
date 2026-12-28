import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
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
  });
  const opened = readOpenedFiles(join(root, "apps", "shop"));
  expect([...opened.files].sort()).toEqual(["conf/a.yaml", "x.keys"]);
  expect(opened.has("login.txt")).toBe(true);
  expect([...opened.ignorePatterns].sort()).toEqual(["conf/a.yaml", "login.txt", "x.keys"]);
});

it("finds nothing in a project without such files, or a folder that isn't there", async () => {
  const root = await project({ ".gitattributes": "* text=auto\n", "a.txt": "" });
  expect(readOpenedFiles(root)).toMatchObject({ files: [], ignorePatterns: [] });
  expect(readOpenedFiles(join(root, "none")).has("a.txt")).toBe(false);
});
