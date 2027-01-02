/**
 * Whether the deployment files of a commit are the ones this OpsCrew writes for the commit's own plan
 * (feature 123, D5). `release.sh` runs on the server from the commit, so a changed one is the first
 * thing somebody who got into the repository would try: what differs is shown, and needs the app's
 * name typed. Everything they are written from is the commit's as well, or this computer's records:
 * never the working folder, which may be of another time.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { CloudflareClient } from "@opscrew/connector-cloudflare";
import { errorMessage, OpsCrewError, sha256Hex, toPosixRelative } from "@opscrew/core";
import { edgeProvider } from "@opscrew/edge-providers";
import {
  AGENT_PROXY_SERVICE,
  additionsPath,
  agentUnavailable,
  GAME_AGENT_SERVICE,
  type RenderedFile,
  type RuntimeContext,
  releaseScriptPath,
  renderCompose,
  renderEdgeSite,
  renderRuntimeFiles,
  renderTunnelConnectorCompose,
  renderWorkflowFiles,
  runtimeDir,
  usesTunnel,
} from "@opscrew/iac-templates";
import { activeEdgeProvider, type DeployPlan, webProcessOf } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { NOTHING_CHANGED } from "../promote/shared";
import { additionsOf } from "../provision/additions";
import { edgeAddressRanges } from "../provision/edge-origin-token";
import { readRequirements, recordedRenderContext } from "../provision/render";
import { composeTextHasAgent } from "../provision/shared-secrets";
import { prepareRenderedFile, repositoryOf, sameRenderedCopy, unifiedDiff } from "../shared";
import type { Commits } from "./commit";
import { harmless } from "./show";

/** A file of the commit, and the lines in which it differs from OpsCrew's. */
export interface FileDiff {
  path: string;
  diff: string;
}

/** What {@link checkRenderedFiles} found. */
export interface RenderedCheck {
  /** The SHA-256 of the commit's `release.sh`, which the server checks before it runs it. */
  scriptSha256: string;
  /** The files that aren't what this OpsCrew writes, each with the lines that differ. */
  differing: FileDiff[];
  /**
   * The files that name the public addresses of the proxy in front of the app (`whose`), when those
   * can't be read: nothing can be said about them, for the reason `why`.
   */
  uncompared?: { files: FileDiff[]; whose: string; why: string };
  /** The commit's image pins that are kept although this OpsCrew has others, as `path: line`. */
  ownPins: string[];
}

/** Addresses no proxy has, to see which files name a proxy's. */
const SOME_RANGES = ["192.0.2.0/24", "2001:db8::/32"];

/** What a deploy takes from the commit beside the image; the infrastructure is provision's. */
function renderedFiles(plan: DeployPlan, context: RuntimeContext): RenderedFile[] {
  return [
    renderCompose(plan, {
      serverAgent: context.serverAgent,
      opscrewVersion: context.opscrewVersion,
      loadBalancerStage: context.loadBalancerStage,
    }),
    ...renderRuntimeFiles(plan, context),
    ...(webProcessOf(plan) === undefined ? [] : renderEdgeSite(plan, context)),
    ...(usesTunnel(plan) ? [renderTunnelConnectorCompose(plan)] : []),
    ...renderWorkflowFiles(plan, context),
  ];
}

/** The texts of the commit's own files at `paths`; a link is none: what it leads to isn't shown. */
async function commitTexts(
  commits: Commits,
  commit: string,
  paths: readonly string[],
): Promise<Map<string, string>> {
  const wanted = new Set(paths);
  return commits.texts(
    (await commits.files(commit)).filter(
      ({ path, mode }) => wanted.has(path) && mode.startsWith("100"),
    ),
  );
}

/** The contact address for certificates, from the requirements the commit has. */
async function committedEmail(
  deps: PhaseDeps,
  commits: Commits,
  commit: string,
): Promise<string | undefined> {
  const { paths } = deps;
  const { requirements, shared } = paths.files;
  const inRepo = (file: string) => toPosixRelative(paths.root, file);
  const root = join(commits.temp, "requirements");
  const found = await commitTexts(commits, commit, [
    inRepo(requirements),
    inRepo(shared.requirementsBase),
  ]);
  for (const [path, text] of found) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
  const files = {
    ...paths.files,
    requirements: join(root, inRepo(requirements)),
    shared: { ...shared, requirementsBase: join(root, inRepo(shared.requirementsBase)) },
  };
  const read = await readRequirements({ ...deps, paths: { ...paths, root, files } });
  return read?.contactEmail;
}

/** What the commit's files were written with: this computer's records and the commit's own files. */
async function committedContext(
  deps: PhaseDeps,
  plan: DeployPlan,
  commits: Commits,
  commit: string,
  script: string,
): Promise<RuntimeContext> {
  const { context } = await recordedRenderContext(deps, plan, {
    github: await repositoryOf(deps, plan),
    createDeployKey: false,
    cannot: "cannot check the release's files",
  });
  const {
    acmeEmail: _email,
    additions: _additions,
    additionsRealIp: _realIp,
    serverAgent: _agent,
    gameAgent: _gameAgent,
    ...records
  } = context;
  const compose = `${runtimeDir(plan)}/compose.yaml`;
  const texts = await commitTexts(commits, commit, [compose, additionsPath(plan)]);
  const acmeEmail = await committedEmail(deps, commits, commit);
  // An agent that is off leaves its removal in the script until the next render.
  const serverAgent =
    agentUnavailable(plan) !== undefined
      ? undefined
      : composeTextHasAgent(texts.get(compose))
        ? "on"
        : script.includes(AGENT_PROXY_SERVICE)
          ? "removed"
          : undefined;
  return {
    ...records,
    ...additionsOf(plan, texts.get(additionsPath(plan))),
    ...(acmeEmail === undefined ? {} : { acmeEmail }),
    ...(serverAgent === undefined ? {} : { serverAgent }),
    ...(script.includes(GAME_AGENT_SERVICE) ? { gameAgent: "removed" as const } : {}),
  };
}

/**
 * The public addresses of the proxy in front of the app, as provision reads them: through the
 * connector of the edge provider that has one, else Cloudflare's.
 */
async function proxyRanges(
  deps: PhaseDeps,
  plan: DeployPlan,
): Promise<{ ranges: readonly string[] } | { whose: string; why: string }> {
  const edge = activeEdgeProvider(plan);
  let whose = edge === undefined ? "" : edgeProvider(edge).displayName;
  try {
    const own =
      edge === undefined
        ? undefined
        : await edgeAddressRanges(edge, { fetch: deps.fetch, redactor: deps.redactor });
    if (own !== undefined) return { ranges: own };
    whose = "Cloudflare";
    const client = new CloudflareClient({ fetch: deps.fetch, version: deps.version });
    const { ipv4, ipv6 } = await client.getIpRanges();
    return { ranges: [...ipv4, ...ipv6] };
  } catch (error) {
    const why = harmless(deps.redactor.redact(errorMessage(error)), 300).replace(/[.\s]+$/, "");
    return { whose, why };
  }
}

/** Compares `files` with the commit's copies, whose newer pins stay as in every other render. */
function compare(
  files: readonly RenderedFile[],
  copies: ReadonlyMap<string, string>,
  version: string,
): Pick<RenderedCheck, "differing" | "ownPins"> {
  const differing: FileDiff[] = [];
  const ownPins: string[] = [];
  for (const file of files) {
    const copy = copies.get(file.path);
    const kept = prepareRenderedFile(file, copy, version);
    const own = new Set(prepareRenderedFile(file, undefined, version).content.split("\n"));
    for (const line of kept.content.split("\n")) {
      if (!own.has(line)) ownPins.push(`${file.path}: ${line.trim()}`);
    }
    if (copy !== undefined && sameRenderedCopy(copy, kept)) continue;
    differing.push({ path: file.path, diff: unifiedDiff(file.path, kept.content, copy ?? "") });
  }
  return { differing, ownPins };
}

/**
 * Compares the deployment files of `commit`, whose plan is `plan`, with what this OpsCrew writes.
 * @throws OpsCrewError `PHASE_PRECONDITION` when the commit has no release script.
 */
export async function checkRenderedFiles(
  deps: PhaseDeps,
  plan: DeployPlan,
  commits: Commits,
  commit: string,
  flags: string,
): Promise<RenderedCheck> {
  const path = releaseScriptPath(plan);
  const script = (await commitTexts(commits, commit, [path])).get(path);
  if (script === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The commit has no ${path}, which releases the app on the server. ${NOTHING_CHANGED}`,
      { hint: `Run \`opscrew provision${flags}\`, merge the files it writes, then release.` },
    );
  }
  const context = await committedContext(deps, plan, commits, commit, script);
  // The context names no proxy's addresses: only what needs them asks for them.
  const files = renderedFiles(plan, context);
  const copies = await commitTexts(
    commits,
    commit,
    files.map((file) => file.path),
  );
  const check = { scriptSha256: sha256Hex(script) };
  const first = compare(files, copies, deps.version);
  // These files name an edge provider's addresses and Cloudflare's the same way.
  const withRanges = (ranges: readonly string[]) =>
    renderedFiles(plan, { ...context, cloudflareRanges: ranges });
  const plain = new Map(files.map((file) => [file.path, file.content]));
  const naming = new Set(
    withRanges(SOME_RANGES)
      .filter((file) => plain.get(file.path) !== file.content)
      .map((file) => file.path),
  );
  if (!first.differing.some((file) => naming.has(file.path))) return { ...check, ...first };
  const read = await proxyRanges(deps, plan);
  if ("ranges" in read) {
    return { ...check, ...compare(withRanges(read.ranges), copies, deps.version) };
  }
  return {
    ...check,
    ownPins: first.ownPins,
    differing: first.differing.filter((file) => !naming.has(file.path)),
    uncompared: { ...read, files: first.differing.filter((file) => naming.has(file.path)) },
  };
}
