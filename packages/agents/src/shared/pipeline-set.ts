/**
 * The files of a pipeline that stand together (issue #749): the pipeline and the repository
 * scripts it runs are of one OpsCrew version, or a deploy can fail half way. What a repository has
 * that isn't so, and the way out of it.
 */
import { readdir } from "node:fs/promises";
import { join, posix } from "node:path";
import { exists, listText, readTextIfExists } from "@opscrew/core";
import {
  classifyCopy,
  contentDigest,
  isPipelineFile,
  type Marker,
  type PipelineSet,
  parseMarker,
  pipelineScripts,
  sameVersion,
  stampMarker,
} from "@opscrew/iac-templates";

/** Reads a repository file at one state (the disk, a commit); undefined where it isn't there. */
export type ReadRepoFile = (path: string) => Promise<string | undefined>;

export const folderOf = (path: string) => path.slice(0, path.lastIndexOf("/"));
/** A file of a pipeline's set as a repository has it. */
export interface PipelineFile {
  path: string;
  text: string;
  /** OpsCrew replaces it only when asked: edited by hand, without its marker or of a newer version. */
  edited: boolean;
}

/** The pipeline `path`, the scripts it runs and their Git attributes, those `read` has. */
export async function pipelineFiles(
  path: string,
  read: ReadRepoFile,
  version: string,
): Promise<PipelineFile[]> {
  const scripts = pipelineScripts((await read(path)) ?? "");
  const attributes = scripts.map((script) => `${posix.dirname(script)}/.gitattributes`);
  const files: PipelineFile[] = [];
  for (const each of new Set([path, ...scripts, ...attributes])) {
    const text = await read(each);
    if (text === undefined) continue;
    const own = stampMarker(
      { path: each, content: "", template: { id: "none", revision: 0 } },
      version,
    );
    files.push({ path: each, text, edited: classifyCopy(text, own.content) !== "recognized" });
  }
  return files;
}

/** The paths of {@link pipelineFiles} that OpsCrew replaces only when asked, to name in a hint. */
export async function editedPipelineFiles(
  path: string,
  read: ReadRepoFile,
  version: string,
): Promise<string[]> {
  return (await pipelineFiles(path, read, version))
    .filter(({ edited }) => edited)
    .map((file) => file.path);
}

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
