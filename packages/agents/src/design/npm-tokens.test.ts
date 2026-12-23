// The settings files with a package registry's token.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fakeSecret } from "@opscrew/core/testing";
import { afterEach, describe, expect, it } from "vitest";
import { npmTokenFiles } from "./npm-tokens";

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
