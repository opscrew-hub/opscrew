/**
 * The build files a server workflow is rendered with. A module of its own, with no import of the
 * phases, because the local stack (`localhost/stack.ts`) and provision's render
 * (`provision/render.ts`) import each other's modules.
 */
import { join, posix } from "node:path";
import { readTextIfExists, sha256Hex } from "@opscrew/core";
import {
  dockerfileIgnorePath,
  type RuntimeContext,
  railpackConfigPath,
} from "@opscrew/iac-templates";
import {
  cleanRepoPath,
  type DeployPlan,
  isHostingProvider,
  isServerlessProvider,
  linuxGsmOf,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";

/**
 * The SHA-256 of a build file's text without carriage returns, as the workflow's `changes` job
 * hashes the checkout's: a checkout with CRLF line ends (`core.autocrlf`) and one with LF agree.
 */
const fingerprint = (text: string) => sha256Hex(text.replaceAll("\r", ""));

/**
 * The build files the server workflow is rendered with (FR-7710, FR-7711), read once from the
 * repository: the ignore file of a Dockerfile build (`<Dockerfile>.dockerignore` first, else
 * `<context>/.dockerignore`; the workflow then counts a missing `<Dockerfile>.dockerignore` as
 * absent) or of a Railpack build (`<context>/.dockerignore`), and Railpack's
 * `<context>/railpack.json`, each with its {@link fingerprint}, or as absent. Nothing for
 * Buildpacks, a server-less site, a hosting account or a mail server. Every render of a server workflow
 * (provision, drift, retarget, rollback, the local stack) takes them from here, so they agree.
 */
export async function buildFilesContext(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
): Promise<Pick<RuntimeContext, "buildIgnore" | "railpackConfig">> {
  const { provider } = plan.target;
  const builder = plan.app.build?.builder;
  if (
    linuxGsmOf(plan) !== undefined ||
    plan.mailServer !== undefined ||
    isServerlessProvider(provider) ||
    isHostingProvider(provider) ||
    builder === "buildpacks"
  ) {
    return {};
  }
  const read = (path: string) => readTextIfExists(join(deps.paths.root, path));
  const context = cleanRepoPath(plan.app.buildContext);
  const fallback = posix.join(context, ".dockerignore");
  const candidates = builder === "railpack" ? [fallback] : [dockerfileIgnorePath(plan), fallback];
  let buildIgnore: RuntimeContext["buildIgnore"] = { path: fallback, absent: true };
  for (const path of candidates) {
    const text = await read(path);
    if (text === undefined) continue;
    buildIgnore = { path, sha256: fingerprint(text), text };
    break;
  }
  if (builder !== "railpack") return { buildIgnore };
  const config = await read(railpackConfigPath(plan));
  return {
    buildIgnore,
    railpackConfig: config === undefined ? { absent: true } : { sha256: fingerprint(config) },
  };
}
