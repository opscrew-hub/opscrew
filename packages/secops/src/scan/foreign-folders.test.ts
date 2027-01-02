/** What the scan reads of nested checkouts and of editors' and coding agents' folders (#804). */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { CommandRunner } from "@opscrew/contracts";
import { fakeSecret } from "@opscrew/core/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defaultScanners } from "../scanners";
import { runScan } from "./run";
import { failingRunner, gitIn, isolatedGit, noFetch } from "./test-utils";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "opscrew-foreign-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const dsn = () => `<?php $dsn = "postgres://shop:${fakeSecret("generic-password")}@db.internal/shop";\n`;
const settings = () => JSON.stringify({ env: { GITHUB_TOKEN: fakeSecret("github-pat") } });

async function write(files: Record<string, string>): Promise<void> {
  for (const [file, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), text);
  }
}

async function scan(runner: CommandRunner) {
  const warnings: string[] = [];
  const report = await runScan(root, {
    offline: true,
    fetch: noFetch,
    runner,
    version: "0.0.0",
    scanners: defaultScanners({ includeExternal: false }),
    onProgress: (event) => {
      if (event.type === "warning") warnings.push(event.message);
    },
  });
  const secrets = report.findings.filter((finding) => finding.category === "secret");
  return {
    warnings,
    files: [...new Set(report.findings.map((finding) => finding.file))].sort(),
    secrets: secrets.map(({ file, severity }) => [file, severity]),
  };
}

describe("with a real repository", () => {
  it("leaves out its other worktree, and reads what it tracks in an agent's folder", async () => {
    await write({
      Dockerfile: "FROM node:24\n",
      ".env.example": "API_URL=\n",
      ".claude/settings.local.json": settings(),
      ".claude/Dockerfile": "FROM node:24\n",
      "src/pay.php": dsn(),
    });
    await gitIn(
      root,
      root,
      ["init", "-q"],
      ["add", "-A"],
      ["commit", "-q", "-m", "initial"],
      ["worktree", "add", "-q", ".claude/worktrees/other", "-b", "other"],
      ["worktree", "add", "-q", "copies/other", "-b", "copy"],
      // Put into a folder whose files are tracked, it must not hide them.
      ["init", "-q", "src"],
    );
    await write({
      ".claude/worktrees/other/extra.php": dsn(),
      "copies/other/extra.php": dsn(),
      ".claude/mine.json": settings(),
    });
    const found = await scan(isolatedGit(root));
    expect(found.files).toEqual([
      ".claude/settings.local.json",
      "Dockerfile",
      "src/pay.php",
    ]);
    expect(found.secrets).toEqual(
      expect.arrayContaining([
        [".claude/settings.local.json", expect.any(String)],
        ["src/pay.php", expect.any(String)],
      ]),
    );
    expect(found.warnings).toEqual([expect.stringContaining("copies/other is a Git checkout")]);

    // Git can't be asked: every file of the agent's folder is read, and nothing is left out unsaid.
    const without = await scan(failingRunner);
    expect(without.files).toContain(".claude/settings.local.json");
    expect(without.files).toContain(".claude/mine.json");
    expect(without.files).not.toContain("copies/other/extra.php");
    expect(without.warnings).toEqual([
      expect.stringContaining(".claude/worktrees/other, copies/other"),
      expect.stringContaining("Git couldn't list the files it tracks"),
    ]);
  }, 120_000);
});

it("reads an agent's folder and every clone in a folder without a repository", async () => {
  await write({
    ".claude/settings.local.json": settings(),
    "one/.git/HEAD": "ref: refs/heads/main\n",
    "one/.git/refs/heads/main": "",
    "one/pay.php": dsn(),
  });
  const found = await scan(failingRunner);
  expect(found.files).toEqual(expect.arrayContaining([".claude/settings.local.json", "one/pay.php"]));
  expect(found.warnings).toEqual([]);
});

it("finds a Supabase key in a tracked file of an agent's folder in a Supabase project", async () => {
  const key = ".claude/notes.md";
  await write({
    ".git/HEAD": "ref: refs/heads/main\n",
    "package.json": '{"dependencies":{"@supabase/supabase-js":"2.0.0"}}',
    [key]: `${fakeSecret("supabase-service-role-jwt")}\n`,
  });
  const runner: CommandRunner = {
    run: async (_command, args) =>
      args[0] === "ls-files"
        ? { exitCode: 0, stdout: `package.json\0${key}\0`, stderr: "" }
        : { exitCode: 1, stdout: "", stderr: "" },
  };
  expect((await scan(runner)).files).toContain(key);
});
