/**
 * Whether the deployment files of a commit are the ones this OpsCrew writes for the commit's own plan
 * (feature 123, D5). `release.sh` runs on the server from the commit, so a changed one is the first
 * thing somebody who got into the repository would try: what differs is shown, and needs the app's
 * name typed.
 */
import { CloudflareClient } from "@opscrew/connector-cloudflare";
import { OpsCrewError, sha256Hex } from "@opscrew/core";
import {
  type RenderedFile,
  releaseScriptPath,
  renderCompose,
  renderEdgeSite,
  renderRuntimeFiles,
  renderTunnelConnectorCompose,
  renderWorkflowFiles,
  usesTunnel,
} from "@opscrew/iac-templates";
import { type DeployPlan, webProcessOf } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { NOTHING_CHANGED } from "../promote/shared";
import { recordedRenderContext } from "../provision/render";
import { prepareRenderedFile, repositoryOf, sameRenderedCopy, unifiedDiff } from "../shared";
import type { Commits } from "./commit";

/** What {@link checkRenderedFiles} found. */
export interface RenderedCheck {
  /** The SHA-256 of the commit's `release.sh`, which the server checks before it runs it. */
  scriptSha256: string;
  /** The files that aren't what this OpsCrew writes, each with the lines that differ. */
  differing: { path: string; diff: string }[];
  /** The commit's image pins that are kept although this OpsCrew has others, as `path: line`. */
  ownPins: string[];
}

/** What a deploy takes from the commit beside the image; the infrastructure is provision's. */
async function renderedFiles(deps: PhaseDeps, plan: DeployPlan, ranges?: readonly string[]) {
  const { context: recorded } = await recordedRenderContext(deps, plan, {
    github: await repositoryOf(deps, plan),
    createDeployKey: false,
    cannot: "cannot check the release's files",
  });
  const context = ranges === undefined ? recorded : { ...recorded, cloudflareRanges: ranges };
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

/** Cloudflare's public addresses, which some proxy settings name; `undefined` when unreadable. */
async function cloudflareRanges(deps: PhaseDeps, plan: DeployPlan): Promise<string[] | undefined> {
  if (plan.dns.provider !== "cloudflare" || !plan.dns.proxied) return undefined;
  const client = new CloudflareClient({ fetch: deps.fetch, version: deps.version });
  const ranges = await client.getIpRanges().catch(() => undefined);
  return ranges === undefined ? undefined : [...ranges.ipv4, ...ranges.ipv6];
}

/** Compares `files` with the commit's copies, whose newer pins stay as in every other render. */
function compare(
  files: readonly RenderedFile[],
  copies: ReadonlyMap<string, string>,
  version: string,
): Pick<RenderedCheck, "differing" | "ownPins"> {
  const differing: RenderedCheck["differing"] = [];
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
  const files = await renderedFiles(deps, plan);
  const wanted = new Set(files.map(({ path }) => path));
  // A link is no copy: what it leads to isn't what is shown here.
  const copies = await commits.texts(
    (await commits.files(commit)).filter(
      ({ path, mode }) => wanted.has(path) && mode.startsWith("100"),
    ),
  );
  const path = releaseScriptPath(plan);
  const script = copies.get(path);
  if (script === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The commit has no ${path}, which releases the app on the server. ${NOTHING_CHANGED}`,
      { hint: `Run \`opscrew provision${flags}\`, merge the files it writes, then release.` },
    );
  }
  const scriptSha256 = sha256Hex(script);
  const first = compare(files, copies, deps.version);
  if (first.differing.length === 0) return { scriptSha256, ...first };
  const ranges = await cloudflareRanges(deps, plan);
  if (ranges === undefined) return { scriptSha256, ...first };
  return {
    scriptSha256,
    ...compare(await renderedFiles(deps, plan, ranges), copies, deps.version),
  };
}
