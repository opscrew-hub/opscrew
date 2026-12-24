/**
 * Feature 107: the page visitors get while an app is closed. The user's own is
 * `opscrew/maintenance.html` in the repository (a further app's in that app's `opscrew` folder);
 * without it, OpsCrew's. OpsCrew writes that file once, when asked for it, and never again.
 */
import { lstat, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { OpsCrewError, sha256Hex, toPosixRelative } from "@opscrew/core";
import { CLOSED_PAGE_HTML, CLOSED_PAGE_SOURCE, siteHosts } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import { findSecrets } from "@opscrew/secops";
import type { PhaseDeps } from "../context";
import { NOTHING_CHANGED } from "../promote/shared";

/** The largest page of the user's own that OpsCrew sends to a server. */
export const MAX_PAGE_BYTES = 512 * 1024;

/** The page a server gets. */
export interface MaintenancePage {
  html: string;
  /** SHA-256 of its bytes, part of the approval. */
  sha256: string;
  /** The file it comes from, from the repository's root; absent for OpsCrew's own page. */
  file?: string;
  /** What it loads from the app's own address, which only answers with this page while closed. */
  ownFiles: string[];
}

type Paths = Pick<PhaseDeps["paths"], "root" | "files">;

/** The absolute path of the user's own page. */
export function maintenancePagePath(paths: Paths): string {
  return join(dirname(paths.files.shared.proxyDir), "maintenance.html");
}

const code = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;

/**
 * Whether the page's file is there, as a file of this repository.
 * @throws OpsCrewError `INVALID_INPUT` for a link, a folder, or one outside the repository.
 */
async function pageIsThere(paths: Paths, path: string, file: string): Promise<boolean> {
  const stat = await lstat(path).catch((error: unknown) => {
    if (code(error) === "ENOENT") return undefined;
    throw error;
  });
  if (stat === undefined) return false;
  if (!stat.isFile()) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${file} is ${stat.isSymbolicLink() ? "a link" : "not a file"}, and the maintenance page must be a file in this repository. ${NOTHING_CHANGED}`,
      { hint: "Put the page itself there, or remove it to use OpsCrew's page." },
    );
  }
  // One of its folders may be a link that leads out of the repository.
  const [root, real] = await Promise.all([realpath(paths.root), realpath(path)]);
  const inside = relative(root, real);
  if (isAbsolute(inside) || inside.split(sep)[0] === "..") {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${file} leads outside this repository through a link, so OpsCrew doesn't send it to a server. ${NOTHING_CHANGED}`,
      { hint: "Keep the page in the repository itself." },
    );
  }
  return true;
}

/** The page `opscrew maintenance on` sends: the user's own when it exists, else OpsCrew's. */
export async function readMaintenancePage(
  paths: Paths,
  plan: DeployPlan,
): Promise<MaintenancePage> {
  const path = maintenancePagePath(paths);
  const file = toPosixRelative(paths.root, path);
  if (!(await pageIsThere(paths, path, file))) {
    return { html: CLOSED_PAGE_HTML, sha256: sha256Hex(CLOSED_PAGE_HTML), ownFiles: [] };
  }
  const refuse = (what: string, hint: string) =>
    new OpsCrewError("INVALID_INPUT", `${file} ${what}. ${NOTHING_CHANGED}`, { hint });
  const bytes = await readFile(path);
  if (bytes.length > MAX_PAGE_BYTES) {
    throw refuse(
      `has ${Math.ceil(bytes.length / 1024)} KiB, and the maintenance page can have ${MAX_PAGE_BYTES / 1024} KiB at most`,
      "Make the images in it smaller, or load them from another address than the app's.",
    );
  }
  let html: string;
  try {
    // The byte order mark stays: the server gets the same bytes, with the same hash.
    html = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw refuse("is not UTF-8 text", "Save it as UTF-8 in your editor.");
  }
  if (html.replace(/^\uFEFF/, "").trim() === "") {
    throw refuse(
      "is empty",
      `Write the page, or remove the file and run \`opscrew maintenance page\` for OpsCrew's to start from.`,
    );
  }
  const [secret] = findSecrets(file, html);
  if (secret !== undefined) {
    throw refuse(
      `has what looks like a secret${secret.line === undefined ? "" : ` on line ${secret.line}`}, and every visitor would see it`,
      `Take it out of the page. \`opscrew scan\` shows what it found.`,
    );
  }
  return { html, sha256: sha256Hex(html), file, ownFiles: ownFiles(html, siteHosts(plan)) };
}

/** Attributes whose address the browser loads with the page; `href` only on these elements. */
const LOADED = /^(?:src|poster|data|background)$/;
const LOADED_HREF = /^(?:link|image|use)$/;

/**
 * The addresses `html` loads by itself from the app's own address, which is closed too: relative
 * ones, and those on one of `hosts`. A link a visitor may follow isn't one of them.
 */
export function ownFiles(html: string, hosts: readonly string[]): string[] {
  const text = withoutComments(html);
  const found = new Set<string>();
  const add = (raw: string) => {
    const address = raw.trim();
    if (address === "" || address.startsWith("#")) return;
    const host = /^(?:https?:)?\/\/([^/?#:]+)/i.exec(address)?.[1]?.toLowerCase();
    // Without a host it is relative, unless it holds the data itself (`data:`).
    const own = host === undefined ? !/^[a-z][a-z0-9+.-]*:/i.test(address) : hosts.includes(host);
    if (own) found.add(address);
  };
  for (const { tag, attributes } of startTags(text)) {
    const canonical = attributes.some(
      ([name, value]) => name === "rel" && /^canonical/i.test(value),
    );
    for (const [name, value] of attributes) {
      if (name === "srcset") {
        for (const each of value.split(",")) add(each.trim().split(/\s+/)[0] ?? "");
      } else if (
        LOADED.test(name) ||
        (/^(?:xlink:)?href$/.test(name) && LOADED_HREF.test(tag) && !canonical)
      ) {
        add(value);
      }
    }
  }
  for (const [, double, single, bare] of text.matchAll(
    /(?:url\(\s*|@import\s+)(?:"([^"]*)"|'([^']*)'|([^\s"')]+))/gi,
  )) {
    add(double ?? single ?? bare ?? "");
  }
  return [...found];
}

/** `html` without its comments; one that never ends takes the rest, as in a browser. */
function withoutComments(html: string): string {
  let text = "";
  let at = 0;
  for (;;) {
    const start = html.indexOf("<!--", at);
    if (start === -1) return text + html.slice(at);
    text += html.slice(at, start);
    const end = html.indexOf("-->", start + 4);
    if (end === -1) return text;
    at = end + 3;
  }
}

/** The elements whose content a browser reads as text, not as tags. */
const TEXT_ONLY = /^(?:script|style|textarea|title)$/;

/**
 * The start tags in `html`, names in lower case, read once from its start to its end: a page may be
 * 512 KiB of anything, so nothing is read again. A tag that never ends is none, as in a browser.
 */
function* startTags(html: string): Generator<{ tag: string; attributes: [string, string][] }> {
  let at = 0;
  /** What `sticky` matches right at `at`, moving past it. */
  const take = (sticky: RegExp): string => {
    sticky.lastIndex = at;
    const taken = sticky.exec(html)?.[0] ?? "";
    at += taken.length;
    return taken;
  };
  for (;;) {
    const opens = /<[a-z][a-z0-9-]*/gi;
    opens.lastIndex = at;
    const open = opens.exec(html);
    if (open === null) return;
    at = opens.lastIndex;
    const tag = open[0].slice(1).toLowerCase();
    const attributes: [string, string][] = [];
    for (;;) {
      take(/[\s/]*/y);
      if (at >= html.length) return;
      if (html[at] === ">") break;
      const name = take(/=?[^\s=>/]*/y).toLowerCase();
      if (take(/\s*=\s*/y) === "") continue;
      const quote = html[at];
      if (quote !== '"' && quote !== "'") {
        attributes.push([name, take(/[^\s>]*/y)]);
        continue;
      }
      const end = html.indexOf(quote, at + 1);
      if (end === -1) return;
      attributes.push([name, html.slice(at + 1, end)]);
      at = end + 1;
    }
    at += 1;
    yield { tag, attributes };
    if (!TEXT_ONLY.test(tag)) continue;
    const closes = new RegExp(`</${tag}`, "gi");
    closes.lastIndex = at;
    if (closes.exec(html) === null) return;
    at = closes.lastIndex;
  }
}

/** What `opscrew maintenance page` did. */
export interface MaintenancePageResult {
  /** The page's file, from the repository's root. */
  file: string;
  /** False when the file was there already: it stays as it is. */
  written: boolean;
}

/** Writes OpsCrew's page to the user's own page's file, unless there is one: it asks no server. */
export async function writeMaintenancePage(paths: Paths): Promise<MaintenancePageResult> {
  const path = maintenancePagePath(paths);
  const file = toPosixRelative(paths.root, path);
  if (await pageIsThere(paths, path, file)) return { file, written: false };
  await mkdir(dirname(path), { recursive: true });
  try {
    await writeFile(path, CLOSED_PAGE_SOURCE, { flag: "wx" });
  } catch (error) {
    if (code(error) === "EEXIST") return { file, written: false };
    throw error;
  }
  return { file, written: true };
}
