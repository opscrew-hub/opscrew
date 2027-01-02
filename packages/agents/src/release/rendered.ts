/**
 * Whether the deployment files of a commit are the ones this OpsCrew writes for the commit's own plan
 * (feature 123, D5). `release.sh` runs on the server from the commit, so a changed one is the first
 * thing somebody who got into the repository would try: what differs is shown, and needs the app's
 * name typed. Everything they are written from is the commit's as well, or this computer's records:
 * never the working folder, which may be of another time.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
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
  signedRunPath,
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

/** A file that is OpsCrew's own but for what is named here; it is never called harmless. */
export interface KnownDiff extends FileDiff {
  /** It leaves out the check of the client certificate that the server makes now. */
  noClientCheck: boolean;
  /** Its addresses of the proxy, against the proxy's list now. */
  addresses?: { added: string[]; removed: string[] };
}

/** What {@link checkRenderedFiles} found. */
export interface RenderedCheck {
  /** The SHA-256 of the commit's `release.sh`, which the server checks before it runs it. */
  scriptSha256: string;
  /** The files that aren't what this OpsCrew writes, each with the lines that differ. */
  differing: FileDiff[];
  /** The files that differ only in the proxy's addresses or in the check of its certificate. */
  known: KnownDiff[];
  /** The proxy in front of the app, as the texts about these files name it. */
  proxy: string;
  /** The command that writes the files anew. */
  provision: string;
  /**
   * The files that name the public addresses of the proxy, when those can't be read: nothing can be
   * said about them, for the reason `why`.
   */
  uncompared?: { files: FileDiff[]; why: string };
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
): Promise<{ proxy: string } & ({ ranges: readonly string[] } | { why: string })> {
  const edge = activeEdgeProvider(plan);
  let proxy = edge === undefined ? "" : edgeProvider(edge).displayName;
  try {
    const own =
      edge === undefined
        ? undefined
        : await edgeAddressRanges(edge, { fetch: deps.fetch, redactor: deps.redactor });
    if (own !== undefined) return { proxy, ranges: own };
    proxy = "Cloudflare";
    const client = new CloudflareClient({ fetch: deps.fetch, version: deps.version });
    const { ipv4, ipv6 } = await client.getIpRanges();
    return { proxy, ranges: [...ipv4, ...ipv6] };
  } catch (error) {
    const why = harmless(deps.redactor.redact(errorMessage(error)), 300).replace(/[.\s]+$/, "");
    return { proxy, why };
  }
}

/** The addresses and ranges `text` names, each once, in its order. */
function addressesIn(text: string): string[] {
  const words = text.split(/[^0-9A-Fa-f.:/]+/).filter((word) => {
    const [address = "", bits, more] = word.split("/");
    return more === undefined && /^\d{1,3}$/.test(bits ?? "0") && isIP(address) !== 0;
  });
  return [...new Set(words)];
}

/** One way to write the deployment files: with the client certificate's check or without, and for these addresses. */
type Render = (clientCheck: boolean, ranges: readonly string[] | undefined) => RenderedFile[];

/**
 * What `file` differs in, when it is exactly what OpsCrew writes without the check of the client
 * certificate, with other addresses of the proxy, or both; `undefined` for any other difference. Its
 * addresses are taken from the file itself, so what is found here is shown and never trusted.
 */
function knownDiff(
  file: FileDiff,
  copy: string | undefined,
  render: Render,
  ranges: readonly string[] | undefined,
  version: string,
): KnownDiff | undefined {
  if (copy === undefined) return undefined;
  const text = (clientCheck: boolean, from: readonly string[] | undefined) =>
    render(clientCheck, from).find(({ path }) => path === file.path);
  const same = (rendered: RenderedFile | undefined) =>
    rendered !== undefined && sameRenderedCopy(copy, prepareRenderedFile(rendered, copy, version));
  if (same(text(false, ranges))) return { ...file, noClientCheck: true };
  if (ranges === undefined) return undefined;
  for (const clientCheck of [true, false]) {
    const always = new Set(addressesIn(text(clientCheck, undefined)?.content ?? ""));
    const named = addressesIn(copy).filter((address) => !always.has(address));
    if (!same(text(clientCheck, named))) continue;
    return {
      ...file,
      noClientCheck: !clientCheck,
      addresses: {
        added: named.filter((address) => !ranges.includes(address)),
        removed: ranges.filter((address) => !named.includes(address)),
      },
    };
  }
  return undefined;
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
  /** The server starts the release by itself, from a signed tag, with a script of its own. */
  signed = false,
): Promise<RenderedCheck> {
  const path = releaseScriptPath(plan);
  const ran = signed ? signedRunPath(plan) : path;
  const scripts = await commitTexts(commits, commit, [path, ran]);
  const [script, runs] = [scripts.get(path), scripts.get(ran)];
  if (script === undefined || runs === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The commit has no ${script === undefined ? path : ran}, which releases the app on the server. ${NOTHING_CHANGED}`,
      { hint: `Run \`opscrew provision${flags}\`, merge the files it writes, then release.` },
    );
  }
  const context = await committedContext(deps, plan, commits, commit, script);
  // The context names no proxy's addresses: only what needs them asks for them.
  const render: Render = (clientCheck, ranges) => {
    const { originTls, ...rest } = context;
    return renderedFiles(plan, {
      ...rest,
      ...(clientCheck && originTls !== undefined ? { originTls } : {}),
      // These files name an edge provider's addresses and Cloudflare's the same way.
      ...(ranges === undefined ? {} : { cloudflareRanges: ranges }),
    });
  };
  const files = render(true, undefined);
  const copies = await commitTexts(
    commits,
    commit,
    files.map((file) => file.path),
  );
  const first = compare(files, copies, deps.version);
  const plain = new Map(files.map((file) => [file.path, file.content]));
  const naming = new Set(
    render(true, SOME_RANGES)
      .filter((file) => plain.get(file.path) !== file.content)
      .map((file) => file.path),
  );
  const edge = activeEdgeProvider(plan);
  const read = first.differing.some((file) => naming.has(file.path))
    ? await proxyRanges(deps, plan)
    : { proxy: edge === undefined ? "" : edgeProvider(edge).displayName };
  const ranges = "ranges" in read ? read.ranges : undefined;
  const { differing, ownPins } =
    ranges === undefined ? first : compare(render(true, ranges), copies, deps.version);
  const why = "why" in read ? read.why : undefined;
  const unread = (file: FileDiff) => why !== undefined && naming.has(file.path);
  const found = differing
    .filter((file) => !unread(file))
    .map((file) => ({
      file,
      known: knownDiff(file, copies.get(file.path), render, ranges, deps.version),
    }));
  return {
    scriptSha256: sha256Hex(runs),
    ownPins,
    proxy: read.proxy,
    provision: `opscrew provision${flags}`,
    differing: found.flatMap(({ file, known }) => (known === undefined ? [file] : [])),
    known: found.flatMap(({ known }) => known ?? []),
    ...(why === undefined ? {} : { uncompared: { files: differing.filter(unread), why } }),
  };
}
