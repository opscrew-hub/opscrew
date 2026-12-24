/** The user's own maintenance page, `opscrew/maintenance.html` (feature 107, FR-10713). */
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { resolveProjectPaths, sha256Hex } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { CLOSED_PAGE_HTML, CLOSED_PAGE_SOURCE } from "@opscrew/iac-templates";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testPlan } from "../testing";
import {
  MAX_PAGE_BYTES,
  maintenancePagePath,
  ownFiles,
  readMaintenancePage,
  writeMaintenancePage,
} from "./maintenance-page";

let root: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "opscrew-page-")));
});
afterEach(() => rm(root, { recursive: true, force: true }));

const pathsOf = () => resolveProjectPaths(root, { env: { OPSCREW_HOME: join(root, "home") } });
const plan = testPlan({});

async function write(content: string | Uint8Array): Promise<void> {
  const path = maintenancePagePath(pathsOf());
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

const refusal = () =>
  readMaintenancePage(pathsOf(), plan).then(
    () => {
      throw new Error("It took the page.");
    },
    (error: unknown) => error as { code: string; message: string },
  );

describe("opscrew maintenance page (107)", () => {
  it("writes OpsCrew's page once and never over the user's", async () => {
    expect(await writeMaintenancePage(pathsOf())).toEqual({
      file: "opscrew/maintenance.html",
      written: true,
    });
    const path = join(root, "opscrew", "maintenance.html");
    expect(await readFile(path, "utf8")).toBe(CLOSED_PAGE_SOURCE);
    // What it writes is a page `on` takes, and it loads nothing.
    expect(await readMaintenancePage(pathsOf(), plan)).toMatchObject({
      file: "opscrew/maintenance.html",
      ownFiles: [],
    });

    await writeFile(path, "mine");
    expect(await writeMaintenancePage(pathsOf())).toMatchObject({ written: false });
    expect(await readFile(path, "utf8")).toBe("mine");
  });
});

describe("the page visitors get (107)", () => {
  it("is OpsCrew's without the file, and the file's own bytes with it", async () => {
    expect(await readMaintenancePage(pathsOf(), plan)).toEqual({
      html: CLOSED_PAGE_HTML,
      sha256: sha256Hex(CLOSED_PAGE_HTML),
      ownFiles: [],
    });
    const html = "\uFEFF<p>Vraćamo se uskoro</p>\r\n";
    await write(html);
    expect(await readMaintenancePage(pathsOf(), plan)).toEqual({
      html,
      sha256: sha256Hex(html),
      file: "opscrew/maintenance.html",
      ownFiles: [],
    });
  });

  it.each([
    ["an empty one", " \n", "is empty"],
    ["one over 512 KiB", "x".repeat(MAX_PAGE_BYTES + 1), "at most"],
    ["one that isn't UTF-8", new Uint8Array([0x3c, 0xff, 0xfe]), "not UTF-8"],
  ])("refuses %s", async (_what, content, text) => {
    await write(content);
    expect(await refusal()).toMatchObject({
      code: "INVALID_INPUT",
      message: expect.stringContaining(text),
    });
  });

  it("refuses a page with a secret, without showing it", async () => {
    const secret = fakeSecret("github-pat");
    await write(`<p>Hi</p>\n<script>const token = "${secret}";</script>`);
    const { message } = await refusal();
    expect(message).toContain("looks like a secret on line 2");
    expect(message).not.toContain(secret);
  });

  it("refuses a folder, a link, and one reached through a link out of the repository", async () => {
    const path = maintenancePagePath(pathsOf());
    await mkdir(path, { recursive: true });
    expect((await refusal()).message).toContain("not a file");
    await rm(path, { recursive: true });

    if (process.platform === "win32") return;
    await writeFile(join(root, "page.html"), "<p>Hi</p>");
    await symlink(join(root, "page.html"), path);
    expect((await refusal()).message).toContain("a link");

    const outside = await mkdtemp(join(tmpdir(), "opscrew-page-outside-"));
    try {
      await writeFile(join(outside, "maintenance.html"), "<p>Hi</p>");
      await rm(join(root, "opscrew"), { recursive: true });
      await symlink(outside, join(root, "opscrew"));
      expect((await refusal()).message).toContain("outside this repository");
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });
});

describe("what a page loads from the app's own address (107)", () => {
  it("is what a browser fetches with it, not links, other hosts or data in the page", () => {
    const hosts = ["shop.example.com"];
    const own = (html: string) => ownFiles(html, hosts);
    expect(own('<img src="/logo.png"><link rel="stylesheet" href=style.css>')).toEqual([
      "/logo.png",
      "style.css",
    ]);
    expect(own('<img srcset="a.png 1x, https://cdn.example.net/b.png 2x">')).toEqual(["a.png"]);
    expect(own("<style>body{background:url('bg.jpg')} @import \"x.css\";</style>")).toEqual([
      "bg.jpg",
      "x.css",
    ]);
    expect(own('<script src="https://shop.example.com/a.js"></script>')).toEqual([
      "https://shop.example.com/a.js",
    ]);
    expect(
      own(
        '<a href="/status">Status</a><img src="data:image/png;base64,AAAA"><!-- <img src="/x"> --><script src="//cdn.example.net/a.js"></script><svg><use href="#logo"/></svg>',
      ),
    ).toEqual([]);
  });
});
