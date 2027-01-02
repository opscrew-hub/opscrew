// Feature 123: the commit a release takes its files from (T12303, FR-12303, FR-12304).
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { releaseWorld } from "../testing";
import { sweepReleases, withCommits } from "./commit";

const made: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const remove of made.splice(0)) await remove();
});

async function world(files?: Record<string, string>) {
  const w = await releaseWorld(files === undefined ? {} : { files });
  made.push(w.remove);
  const tempDir = join(w.folder.outside, "temp");
  await mkdir(tempDir, { recursive: true });
  return { ...w, tempDir };
}

describe("the files of a released commit (123)", () => {
  it("writes the deployment files as the commit has them, whatever .gitattributes says", async () => {
    const w = await world();
    const attributes = "* text eol=crlf\n";
    const commit = await w.folder.commit("Windows line ends", {
      ".gitattributes": attributes,
      "src/a.txt": "one\n",
    });
    await withCommits(w.deps, async (commits) => {
      const script = (await commits.files(commit)).filter(({ path }) =>
        path.endsWith("release.sh"),
      );
      const [[path, text] = ["", ""]] = [...(await commits.texts(script))];
      expect(text).toContain("set -eu\n");
      const folder = join(commits.temp, "files");
      await commits.writeFiles(commit, folder);
      expect(await readFile(join(folder, path), "utf8")).toBe(text);
      // The app's own files are as a checkout has them.
      expect(await readFile(join(folder, "src/a.txt"), "utf8")).toBe("one\r\n");
    });
  });

  it("finds the submodules and the files that are only in Git LFS", async () => {
    const oid = "a".repeat(64);
    const w = await world({
      "assets/film.mp4": `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize 9\n`,
      "README.md": "See https://git-lfs.github.com/spec/v1 for the format.\n",
    });
    const sub = "b".repeat(40);
    await w.folder.git(["update-index", "--add", "--cacheinfo", `160000,${sub},vendor/lib`]);
    await w.folder.git(["commit", "-q", "-m", "A submodule"]);
    const commit = await w.folder.git(["rev-parse", "HEAD"]);
    await withCommits(w.deps, async (commits) => {
      expect(await commits.missing(w.first)).toEqual({ submodules: [], lfs: ["assets/film.mp4"] });
      expect(await commits.missing(commit)).toEqual({
        submodules: ["vendor/lib"],
        lfs: ["assets/film.mp4"],
      });
    });
  });
});

describe("a release's temporary folder (123)", () => {
  it("goes when a signal stops the release", async () => {
    const w = await world();
    const others: string[] = [];
    // Another listener ends the process, here by doing nothing.
    const other = (signal: string) => others.push(signal);
    process.on("SIGTERM", other);
    try {
      await withCommits(
        w.deps,
        async ({ temp }) => {
          expect(existsSync(temp)).toBe(true);
          process.emit("SIGTERM", "SIGTERM");
          expect(existsSync(temp)).toBe(false);
        },
        { tempDir: w.tempDir },
      );
      expect(others.length).toBeGreaterThan(0);
      const listeners = process.listenerCount("SIGTERM");
      await withCommits(w.deps, async () => {}, { tempDir: w.tempDir });
      expect(process.listenerCount("SIGTERM")).toBe(listeners);
    } finally {
      process.off("SIGTERM", other);
    }
  });

  it("goes with the next release when the process was killed, and never while it runs", async () => {
    const w = await world();
    for (const name of ["opscrew-release-11-a", "opscrew-release-22-b", "opscrew-release-x", "x"]) {
      await mkdir(join(w.tempDir, name, "files"), { recursive: true });
    }
    await sweepReleases(w.tempDir, (pid) => pid === 22);
    expect((await readdir(w.tempDir)).sort()).toEqual([
      "opscrew-release-22-b",
      "opscrew-release-x",
      "x",
    ]);
    await sweepReleases(join(w.tempDir, "missing"));
    await withCommits(
      w.deps,
      async ({ temp }) => {
        expect(basename(temp)).toMatch(new RegExp(`^opscrew-release-${process.pid}-`));
        await sweepReleases(w.tempDir);
        expect(existsSync(temp)).toBe(true);
      },
      { tempDir: w.tempDir },
    );
  });
});
