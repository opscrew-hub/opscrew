/**
 * The files of a pipeline that stand together (issue #749): the pipeline and the repository
 * scripts it runs are of one OpsCrew version, or a deploy can fail half way. What a repository has
 * that isn't so, and the way out of it.
 */
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { exists, listText, readTextIfExists } from "@opscrew/core";
import {
  contentDigest,
  isPipelineFile,
  type Marker,
  type PipelineSet,
  parseMarker,
  pipelineScripts,
  sameVersion,
} from "@opscrew/iac-templates";

/** Reads a repository file at one state (the disk, a commit); undefined where it isn't there. */
export type ReadRepoFile = (path: string) => Promise<string | undefined>;

const folderOf = (path: string) => path.slice(0, path.lastIndexOf("/"));
const versionText = ({ template, revision, generator }: Marker) =>
  `${template}@${revision}, OpsCrew ${generator}`;

/**
 * Why the pipeline `path` and its scripts, as `read` has them, can't run together, in words for
 * after "Nothing was changed": a script it runs isn't there, or they are of different OpsCrew
 * versions ({@link sameVersion}). Undefined when they can, or without the pipeline.
 */
export async function pipelineProblem(
  path: string,
  read: ReadRepoFile,
  version: string,
): Promise<string | undefined> {
  const pipeline = await read(path);
  if (pipeline === undefined) return undefined;
  const missing: string[] = [];
  const marked: { path: string; marker: Marker }[] = [];
  const own = parseMarker(pipeline);
  for (const script of pipelineScripts(pipeline)) {
    const text = await read(script);
    if (text === undefined) {
      missing.push(script);
      continue;
    }
    const marker = parseMarker(text);
    if (marker !== undefined) marked.push({ path: script, marker });
  }
  if (missing.length > 0) {
    return `${path} runs ${listText(missing)}, which ${missing.length === 1 ? "isn't" : "aren't"} in the repository`;
  }
  const [first] = marked;
  if (first === undefined) return undefined;
  const mixed =
    marked.some(({ marker }) => !sameVersion(first.marker, marker, version)) ||
    (own !== undefined && marked.some(({ marker }) => !sameVersion(own, marker, version)));
  if (!mixed) return undefined;
  const scripts = marked.map((script) => `${script.path} (${versionText(script.marker)})`);
  return `${path}${own === undefined ? "" : ` (${versionText(own)})`} runs scripts of another OpsCrew version than its own: ${listText(scripts)}`;
}

/**
 * The scripts no pipeline of the repository runs any more, in the folders of `sets`' scripts, those
 * their new version runs and those the copies in `root` still run: files with the marker of the
 * scripts beside them that no set has. `edited` ones no longer match their marker.
 */
export async function leftoverScripts(
  root: string,
  sets: readonly PipelineSet[],
): Promise<{ pipeline: string; path: string; edited: boolean }[]> {
  const rendered = new Set(sets.flatMap(({ files }) => files.map(({ path }) => path)));
  const found: { pipeline: string; path: string; edited: boolean }[] = [];
  for (const { pipeline, files } of sets) {
    const current = (await readTextIfExists(join(root, pipeline))) ?? "";
    const runs = pipelineScripts(files.find(({ path }) => path === pipeline)?.content ?? "");
    // Written without its scripts, a pipeline doesn't tell which of them are left over.
    if (runs.some((script) => !rendered.has(script))) continue;
    const folders = new Set([...runs, ...pipelineScripts(current)].map(folderOf));
    const candidates: string[] = [];
    for (const folder of folders) {
      if (!(await exists(join(root, folder)))) continue;
      for (const entry of await readdir(join(root, folder), { withFileTypes: true })) {
        const path = `${folder}/${entry.name}`;
        if (entry.isFile() && !rendered.has(path)) candidates.push(path);
      }
    }
    if (candidates.length === 0) continue;
    const others = await scriptsOfOthers(root, pipeline);
    for (const path of candidates.sort()) {
      const text = await readTextIfExists(join(root, path));
      const marker = text === undefined ? undefined : parseMarker(text);
      if (text === undefined || marker === undefined) continue;
      if (others.some((script) => folderOf(script) === folderOf(path))) continue;
      if (found.some((leftover) => leftover.path === path)) continue;
      found.push({ pipeline, path, edited: marker.digest !== contentDigest(text) });
    }
  }
  return found;
}

/** The scripts the pipelines beside `pipeline` run. */
async function scriptsOfOthers(root: string, pipeline: string): Promise<string[]> {
  const folder = pipeline.includes("/") ? folderOf(pipeline) : ".";
  if (!(await exists(join(root, folder)))) return [];
  const names = (await readdir(join(root, folder), { withFileTypes: true }))
    .filter((entry) => entry.isFile() && isPipelineFile(entry.name))
    .map((entry) => (folder === "." ? entry.name : `${folder}/${entry.name}`))
    .filter((path) => path !== pipeline);
  const texts = await Promise.all(names.map((path) => readTextIfExists(join(root, path))));
  return texts.flatMap((text) => (text === undefined ? [] : pipelineScripts(text)));
}
