/**
 * The build files a server workflow is rendered with. A module of its own, with no import of the
 * phases, because the local stack (`localhost/stack.ts`) and provision's render
 * (`provision/render.ts`) import each other's modules.
 */
import { readFile } from "node:fs/promises";
import { join, posix } from "node:path";
import { sha256Hex } from "@opscrew/core";
import type { RuntimeContext } from "@opscrew/iac-templates";
import {
  cleanRepoPath,
  type DeployPlan,
  isHostingProvider,
  isServerlessProvider,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";

/** The file's bytes, or `undefined` when it does not exist; any other read error is thrown. */
async function readBytesIfExists(file: string): Promise<Buffer | undefined> {
  try {
    return await readFile(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * The SHA-256 of a build file's bytes without carriage returns, as the workflow's `changes` job
 * hashes the checkout's: a checkout with CRLF line ends (`core.autocrlf`) and one with LF agree.
 */
const fingerprint = (bytes: Buffer) => sha256Hex(bytes.filter((byte) => byte !== 0x0d));

/**
 * The build files the server workflow is rendered with (FR-7710, FR-7711), read once from the
 * repository: the ignore file of a Dockerfile build (`<Dockerfile>.dockerignore`, else
 * `<context>/.dockerignore`) or of a Railpack build (`<context>/.dockerignore`), and Railpack's
 * `<context>/railpack.json`, each with its {@link fingerprint}, or as absent. Nothing for
 * Buildpacks, a server-less site or a hosting account. Every render of a server workflow
 * (provision, drift, retarget, rollback, the local stack) takes them from here, so they agree.
 */
export async function buildFilesContext(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
): Promise<Pick<RuntimeContext, "buildIgnore" | "railpackConfig">> {
  const { provider } = plan.target;
  const builder = plan.app.build?.builder;
  if (isServerlessProvider(provider) || isHostingProvider(provider) || builder === "buildpacks") {
    return {};
  }
  const read = (path: string) => readBytesIfExists(join(deps.paths.root, path));
  const context = cleanRepoPath(plan.app.buildContext);
  const fallback = posix.join(context, ".dockerignore");
  const candidates =
    builder === "railpack"
      ? [fallback]
      : [`${cleanRepoPath(plan.app.dockerfile)}.dockerignore`, fallback];
  let buildIgnore: RuntimeContext["buildIgnore"] = { path: fallback, absent: true };
  for (const path of candidates) {
    const bytes = await read(path);
    if (bytes === undefined) continue;
    buildIgnore = { path, sha256: fingerprint(bytes), text: bytes.toString("utf8") };
    break;
  }
  if (builder !== "railpack") return { buildIgnore };
  const config = await read(posix.join(context, "railpack.json"));
  return {
    buildIgnore,
    railpackConfig: config === undefined ? { absent: true } : { sha256: fingerprint(config) },
  };
}
