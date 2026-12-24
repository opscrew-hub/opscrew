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
const LOADED = /^(?:src|srcset|poster|data|background)$/i;
const LOADED_HREF = /^(?:link|image|use)$/i;

/**
 * The addresses `html` loads by itself from the app's own address, which is closed too: relative
 * ones, and those on one of `hosts`. A link a visitor may follow isn't one of them.
 */
export function ownFiles(html: string, hosts: readonly string[]): string[] {
  const text = html.replace(/<!--[\s\S]*?-->/g, "");
  const found: string[] = [];
  const add = (raw: string) => {
    const address = raw.trim();
    if (address === "" || address.startsWith("#")) return;
    const host = /^(?:https?:)?\/\/([^/?#:]+)/i.exec(address)?.[1]?.toLowerCase();
    // Without a host it is relative, unless it holds the data itself (`data:`).
    const own = host === undefined ? !/^[a-z][a-z0-9+.-]*:/i.test(address) : hosts.includes(host);
    if (own && !found.includes(address)) found.push(address);
  };
  for (const [, tag = "", attributes = ""] of text.matchAll(
    /<([a-z][a-z0-9-]*)((?:\s+[^\s=>/]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?|\s*\/)*)\s*>/gi,
  )) {
    for (const [, name = "", double, single, bare] of attributes.matchAll(
      /([^\s=/]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g,
    )) {
      const value = double ?? single ?? bare ?? "";
      const loads =
        LOADED.test(name) ||
        (/^(?:xlink:)?href$/i.test(name) &&
          LOADED_HREF.test(tag) &&
          !/\srel\s*=\s*["']?canonical/i.test(attributes));
      if (!loads) continue;
      if (/^srcset$/i.test(name)) {
        for (const each of value.split(",")) add(each.trim().split(/\s+/)[0] ?? "");
      } else add(value);
    }
  }
  for (const [, double, single, bare] of text.matchAll(
    /(?:url\(\s*|@import\s+)(?:"([^"]*)"|'([^']*)'|([^\s"')]+))/gi,
  )) {
    add(double ?? single ?? bare ?? "");
  }
  return found;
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
