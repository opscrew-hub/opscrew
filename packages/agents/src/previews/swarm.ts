/**
 * Own Docker Swarm pull-request previews (`environment.previews`, Feature 113 T11312, FR-11314,
 * ADR 0026 & ADR 0045 addendum):
 * - End-to-end `provisionOwnSwarmPreviews` wired into `provision/run.ts`: inspects the Own Swarm
 *   manager read-only, pins cluster + `dataNodeId`, refuses production/foreign stacks unless
 *   explicitly opted in to a non-prod host per ADR 0026, renders the SHA-256 verified recipe and
 *   preview workflow, obtains destroy-grade hash-bound approval (`SwarmPreviewsHostPlan`), installs
 *   `/usr/local/libexec/opscrew-swarm-preview` + `/etc/opscrew/swarm-previews/<app>.sha256` +
 *   forced-command SSH key + hourly GC timer (streaming `values.env` strictly on stdin), stores the
 *   restricted preview SSH key and the build's values in GitHub Actions, and opens the pull request
 *   with the workflow.
 * - End-to-end `destroyOwnSwarmPreviews` wired into `destroy/run.ts`: revokes the forced-command key
 *   first, removes the `opscrew-<app>-pr-<N>` stacks the helper started, disables the GC timer, and
 *   deletes the recipe & manifest without touching any other stack, also one with such a name.
 * Those on a Swarm in the user's Portainer go through a preview gate (`portainer-swarm.ts`).
 */
import { mkdir, rm, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { dirname, join } from "node:path";
import type { GitClient } from "@opscrew/connector-github";
import {
  applySwarmPreviewsPlan,
  inspectSwarmHost,
  inspectSwarmPreviewsHost,
  planSwarmPreviewsInstall,
  planSwarmPreviewsRemove,
  SWARM_PREVIEW_HELPER_PATH,
  type SwarmPreviewsHostFacts,
  type SwarmPreviewsHostPlan,
  swarmPreviewCommand,
  swarmPreviewsPlanHash,
  swarmStackName,
} from "@opscrew/connector-ssh-host";
import type { ResourceChange } from "@opscrew/contracts";
import {
  exists,
  listText,
  OpsCrewError,
  plural,
  readTextIfExists,
  sha256Hex,
  toPosixRelative,
  writeFileAtomic,
} from "@opscrew/core";
import {
  IMAGES,
  isOwnSwarmPlan,
  renderInfra,
  renderSwarmPreviewRecipe,
  renderSwarmPreviewWorkflow,
  swarmAppVariable,
  swarmPreviewAppEnv,
  swarmPreviewEdgeStackName,
  swarmPreviewStackPrefix,
} from "@opscrew/iac-templates";
import {
  type DeployPlan,
  ghcrImageFor,
  type PlanApproval,
  type Previews,
  readOptionalArtifact,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { recordTeardown } from "../destroy/common";
import type { DestroyOptions, DestroyResult } from "../destroy/types";
import { commandFlags } from "../environments/choice";
import { environmentPaths } from "../environments/paths";
import {
  recordOwnSwarmPin,
  removeOwnSwarmPin,
  requireOwnSwarmDeploys,
  resolveOwnSwarmNode,
} from "../own/swarm";
import { setupCloudflare, setupGitHub } from "../provision/credentials";
import { clearDestroyedAt } from "../provision/plan-apply";
import { setDeploySecrets } from "../provision/secrets";
import {
  deployBranchFor,
  deploymentRecord,
  deploySecretsStep,
  type ProvisionPhase,
  previewsMergeNote,
  provisionEngine,
  publishDeployment,
} from "../provision/steps";
import type { ProvisionOptions, ProvisionResult } from "../provision/types";
import {
  approvalEntry,
  approveAndWriteRenderedFiles,
  diffRenderedFiles,
  existingStateEngine,
  hasDeployment,
  hasState,
  type ServerAddress,
  serverAddress,
  setAddressVariables,
  writePlanIfChanged,
} from "../shared";
import { connectOwnServer, requireOwnServerRecord } from "../shared/own-server";
import type { OwnServerConnection } from "../shared/server-record";
import { keysFor, knownHostsName } from "../shared/wait";
import { ensurePreviewKey } from "./keys";
import {
  previewDeploySecrets,
  previewEnvironment,
  requireIgnoredValues,
  requirePreviewValues,
} from "./setup";

/**
 * The previews of `plan`, once they run on the user's own Swarm, reached over SSH (FR-11314). In
 * Portainer, a Swarm's previews go through the preview gate (`provisionPortainerSwarmPreviews`).
 * @throws OpsCrewError `INVALID_INPUT` otherwise.
 */
export function requireOwnSwarmPreviewsTarget(plan: DeployPlan): Previews {
  if (!isOwnSwarmPlan(plan)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "Own Swarm previews require target.provider: own with target.swarm: true. Nothing was changed.",
      {
        hint: "Use `opscrew env add` on an own Docker Swarm or a standalone Docker Compose server.",
      },
    );
  }
  const previews = plan.environment?.previews;
  if (previews === undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "This plan does not enable environment.previews. Nothing was changed.",
      { hint: "Add `environment.previews` to the environment's plan first." },
    );
  }
  return previews;
}

/**
 * Enforces ADR 0026 production isolation on a preview Swarm: refuses if the Swarm currently runs
 * `prod`'s stack (`opscrew-<prodApp>`) or any other non-preview stack outside an explicitly
 * opted-in non-prod shared environment (`previews.server.environment`, never `prod`).
 */
export function requireNoProdStackOnPreviewSwarm(
  plan: DeployPlan,
  otherStacks: readonly string[],
  input: { prodApp?: string | undefined; sharedApp?: string | undefined; rerun: string },
): void {
  const sharedEnv = plan.environment?.previews?.server?.environment;
  if (sharedEnv === "prod") {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "Pull-request previews are never allowed on prod's Docker Swarm: anyone who can push a branch would run code beside prod's data. Nothing was changed.",
      {
        hint: `Give previews their own Swarm (or a non-prod Swarm such as dev), then run \`${input.rerun}\` again.`,
      },
    );
  }
  const prodStack = input.prodApp === undefined ? undefined : swarmStackName(input.prodApp);
  if (prodStack !== undefined && otherStacks.includes(prodStack)) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `This Docker Swarm runs production stack "${prodStack}", and pull-request previews never run on a production environment's Swarm. Nothing was changed.`,
      {
        hint: `Point the preview environment at a dedicated preview Swarm (or a non-prod Swarm explicitly opted in via environment.previews.server), then run \`${input.rerun}\` again.`,
      },
    );
  }
  const allowed = new Set<string>(
    input.sharedApp === undefined ? [] : [swarmStackName(input.sharedApp)],
  );
  const foreign = otherStacks.filter((s) => !allowed.has(s)).sort();
  if (foreign.length > 0) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `This Docker Swarm already runs ${listText(foreign.map((s) => `"${s}"`))}, and pull-request previews run pull requests' code so they need a Swarm with nothing else on it (unless explicitly opted in to a non-prod environment via environment.previews.server). Nothing was changed.`,
      {
        hint: `Give the preview environment its own Docker Swarm, or remove ${listText(foreign)} first, then run \`${input.rerun}\` again.`,
      },
    );
  }
}

function swarmPreviewsPlanFile(deps: Pick<PhaseDeps, "paths">, hash: string): string {
  return join(deps.paths.stateDir, "plans", `swarm-previews-${hash}.json`);
}

/**
 * True when the Own Swarm manager already has the exact helper, manifest, GC units, preview edge
 * stack + overlay network, forced-command key line, and `values.env` digest installed (L1, L2).
 */
function swarmPreviewsHostInPlace(
  facts: SwarmPreviewsHostFacts,
  plan: Extract<SwarmPreviewsHostPlan, { action: "install" }>,
  expectedValuesSha256: string,
): boolean {
  return (
    facts.hasHelper &&
    facts.helperSha256 === plan.helperSha256 &&
    facts.hasManifest &&
    facts.manifestSha256 === plan.manifestSha256 &&
    facts.hasGcTimer &&
    facts.gcServiceSha256 === plan.gcServiceSha256 &&
    facts.gcTimerSha256 === plan.gcTimerSha256 &&
    facts.hasEdgeStack &&
    facts.hasEdgeNetwork &&
    facts.edgeStackSha256 === plan.edgeStackSha256 &&
    facts.edgeCaddyfileSha256 === plan.edgeCaddyfileSha256 &&
    facts.hasKeyLine &&
    facts.valuesSha256 === expectedValuesSha256
  );
}

/**
 * Resolves the Own Swarm manager's public IPv4/IPv6 address for wildcard preview DNS (`L5`):
 * prefers recorded `ServerAddress` via {@link serverAddress}, falling back to `ownHost` only when
 * it is already an IPv4 literal (never passing a raw hostname as `TF_VAR_server_ipv4`).
 */
async function resolveOwnSwarmPreviewAddress(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: ProvisionOptions,
  ownHost: string | undefined,
  rerun: string,
): Promise<ServerAddress> {
  const recorded = await serverAddress(
    deps,
    plan,
    options.services?.engine === undefined ? {} : { engine: options.services.engine },
  );
  if (recorded !== undefined) return recorded;
  if (ownHost !== undefined && isIP(ownHost) === 4) {
    return { ipv4: ownHost };
  }
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `Wildcard Cloudflare DNS for Own Swarm previews needs the Swarm manager's public IPv4 address, but "${ownHost ?? "(unset)"}" is not an IPv4 address and none is recorded in .opscrew/server.json. Nothing was changed.`,
    {
      hint: `Record the manager's public IPv4 address in .opscrew/server.json (or use an IPv4 address for the Own Swarm host), then run \`${rerun}\` again.`,
    },
  );
}

/**
 * Provisions wildcard DNS (`*.<preview-domain>`) for Own Swarm pull-request previews when
 * `dns.provider === "cloudflare"` and Cloudflare credentials or services are configured (B1, L5);
 * else it says that the record is the user's. `files`: the infrastructure code it wrote.
 */
async function applyOwnSwarmPreviewCloudflare(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: ProvisionOptions,
  input: { ownHost?: string; rerun: string },
): Promise<{ planHash?: string; applied: boolean; changed: boolean; files: string[] }> {
  const none = { applied: false, changed: false, files: [] };
  const onCloudflare = plan.dns.provider === "cloudflare";
  const hasCf =
    options.services?.cloudflare !== undefined || Boolean(deps.env.CLOUDFLARE_API_TOKEN?.trim());
  if (!onCloudflare || !hasCf) {
    deps.reporter.warn(
      `${onCloudflare ? "CLOUDFLARE_API_TOKEN is not set: point" : "Point"} wildcard DNS *.${plan.environment?.previews?.domain} at your Swarm manager (${input.ownHost ?? "your server IP"}) yourself${onCloudflare ? ", or export CLOUDFLARE_API_TOKEN so OpsCrew manages it automatically" : ""}.`,
    );
    return none;
  }
  const resolvedAddress = await resolveOwnSwarmPreviewAddress(
    deps,
    plan,
    options,
    input.ownHost,
    input.rerun,
  );
  const services = options.services ?? {};
  const cloudflare = await setupCloudflare(deps, plan, services);
  if (cloudflare === undefined) return none;
  const infraFiles = renderInfra(plan, {
    opscrewVersion: deps.version,
    github: { owner: "", repo: "" },
    deploySshPublicKey: "",
    cloudflare: {
      zoneId: cloudflare.zoneId,
      accountId: cloudflare.accountId,
    },
  });
  const files = infraFiles.map(({ path }) => path);
  const infraDir = join(deps.paths.root, plan.infra.dir);
  let planDir = infraDir;
  let previewDir: string | undefined;
  if (options.planOnly !== true) {
    await approveAndWriteRenderedFiles(deps, deps.paths.root, infraFiles);
  } else if (!(await exists(infraDir))) {
    previewDir = join(deps.paths.stateDir, "plans", "own-swarm-previews-cf");
    await rm(previewDir, { recursive: true, force: true });
    for (const file of infraFiles) {
      const dest = join(previewDir, file.path);
      await mkdir(dirname(dest), { recursive: true });
      await writeFile(dest, file.content);
    }
    planDir = join(previewDir, plan.infra.dir);
  }
  try {
    const { engine, env: baseEnv } = await provisionEngine(deps, plan, options);
    const env: Record<string, string | undefined> = { ...baseEnv };
    setAddressVariables(env, resolvedAddress);
    const engineEnv = Object.fromEntries(
      Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined),
    );
    await engine.init(planDir, { env: engineEnv });
    const planFile = join(deps.paths.stateDir, "plans", "own-swarm-previews-cf.tfplan");
    const summary = await engine.plan(planDir, planFile, { env: engineEnv });
    if (summary.changes.length === 0) return { applied: true, changed: false, files };
    if (options.planOnly === true) {
      return { planHash: summary.planHash, applied: false, changed: true, files };
    }
    const decision = await deps.approvals.request({
      kind: "iac-apply",
      planHash: summary.planHash,
      title: `Apply Cloudflare wildcard DNS for Own Swarm previews of "${plan.app.name}"`,
      details: summary.changes.map((c) => `${c.action}: ${c.address}`).join("\n"),
      ...(summary.hasDestroy ? { allowDestroy: true, confirmPhrase: plan.app.name } : {}),
    });
    if (!decision.approved) {
      throw new OpsCrewError(
        "APPROVAL_REFUSED",
        "The Cloudflare wildcard DNS plan for Own Swarm previews was not approved. Nothing was changed.",
        { hint: `Run \`${input.rerun} --approve ${summary.planHash}\` when ready.` },
      );
    }
    await engine.apply(
      planDir,
      planFile,
      { approvedPlanHash: summary.planHash, allowDestroy: summary.hasDestroy },
      { env: engineEnv },
    );
    await deps.audit.append({
      kind: "iac",
      actor: "opscrew",
      action: `apply Cloudflare wildcard DNS for Own Swarm previews "${plan.app.name}" (${summary.planHash.slice(0, 12)})`,
      target: "cloudflare",
      decision: "allow",
    });
    return { planHash: summary.planHash, applied: true, changed: true, files };
  } finally {
    if (previewDir !== undefined) await rm(previewDir, { recursive: true, force: true });
  }
}

export interface ProvisionOwnSwarmPreviewsInput {
  git: GitClient;
  phase: ProvisionPhase;
}

/**
 * Provisions pull-request previews (`environment.previews`) onto the user's own Docker Swarm
 * manager over SSH (FR-11314, ADR 0026 & ADR 0045), then stores the preview key in GitHub Actions
 * and opens the pull request with the workflow: without both, no preview ever starts.
 */
export async function provisionOwnSwarmPreviews(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: ProvisionOptions,
  input: ProvisionOwnSwarmPreviewsInput,
): Promise<ProvisionResult> {
  const { git, phase } = input;
  const previews = requireOwnSwarmPreviewsTarget(plan);
  requireOwnSwarmDeploys(plan);
  const flags = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
  const rerun = `opscrew ${phase}${flags}`;

  await requireIgnoredValues(deps, rerun);
  const previewEnv = await previewEnvironment(deps, plan);
  requirePreviewValues(deps, previewEnv, rerun);

  const github = await setupGitHub(deps, git, options.services ?? {});
  const repository = `${github.owner}/${github.repo}`;
  const imageName = ghcrImageFor(repository, plan.app.key);

  deps.reporter.step("Connecting to your Docker Swarm manager over SSH");
  const session = await connectOwnServer(deps, {
    hostKey: options.hostKey,
    services: options.services?.own,
  });

  deps.reporter.step("Inspecting Docker Swarm manager for previews (read-only)");
  const login = await requireOwnServerRecord(deps.paths);
  const { port: sshPort, user: sshUser } = login;
  const swarmFacts = await inspectSwarmHost(session.remote);
  const previewFacts = await inspectSwarmPreviewsHost(session.remote, plan.app.name, { sshUser });
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: "inspect Docker Swarm manager for pull-request previews (read-only)",
    target: "own server",
    decision: "allow",
  });
  const knownHosts = await managerKnownHosts(deps, login, rerun);

  const resolved = await resolveOwnSwarmNode(deps.paths, plan, swarmFacts, rerun);
  const prodPlan = await readOptionalArtifact(
    "plan",
    environmentPaths(deps.paths, "prod").files.plan,
  );
  const sharedEnv = previews.server?.environment;
  const sharedPlan =
    sharedEnv === undefined
      ? undefined
      : await readOptionalArtifact("plan", environmentPaths(deps.paths, sharedEnv).files.plan);
  requireNoProdStackOnPreviewSwarm(plan, previewFacts.otherStacks, {
    prodApp: prodPlan?.app.name,
    sharedApp: sharedPlan?.app.name,
    rerun,
  });

  const key = await ensurePreviewKey(deps.paths, deps.redactor);
  // The stack holds the app's variables under names of its own, so its values come under those.
  const valuesEnv = swarmPreviewAppEnv(previewEnv.values);
  const renderedRecipe = renderSwarmPreviewRecipe(plan, {
    repository,
    imageName,
    clusterId: resolved.clusterId,
    dataNodeId: resolved.dataNodeId,
    env: previewEnv.templates,
    sshUser,
  });
  const { memoryCapMb } = renderedRecipe;
  const workflowFile = renderSwarmPreviewWorkflow(
    plan,
    {
      opscrewVersion: deps.version,
      github: { owner: github.owner, repo: github.repo },
      deploySshPublicKey: "",
      sshPort,
    },
    { sshUser },
  );

  const installPlan = planSwarmPreviewsInstall({
    app: plan.app.name,
    sshUser,
    clusterId: resolved.clusterId,
    dataNodeId: resolved.dataNodeId,
    repository,
    cap: previews.cap,
    lifetimeDays: previews.lifetimeDays,
    memoryCapMb,
    domain: previews.domain,
    publicKey: key.publicKeyOpenSsh,
    helperScript: renderedRecipe.helperScript,
    manifest: renderedRecipe.manifest,
    recipeFiles: renderedRecipe.recipeFiles,
    valueNames: previewEnv.valueNames.map(swarmAppVariable),
    gcServiceName: renderedRecipe.gcServiceName,
    gcServiceUnit: renderedRecipe.gcServiceUnit,
    gcTimerName: renderedRecipe.gcTimerName,
    gcTimerUnit: renderedRecipe.gcTimerUnit,
    edgeStack: {
      stackYaml: renderedRecipe.edgeStack.stackYaml,
      caddyfile: renderedRecipe.edgeStack.caddyfile,
    },
  });
  const hash = swarmPreviewsPlanHash(installPlan);
  const savedFile = swarmPreviewsPlanFile(deps, hash);
  await writeFileAtomic(savedFile, `${JSON.stringify(installPlan, null, 2)}\n`);
  const push = options.push !== false;
  const branch = await deployBranchFor(deps, {
    git,
    github,
    plan,
    phase,
    commits: options.planOnly !== true,
    push,
  });

  // B1 & L5: provision wildcard DNS (*.<preview-domain>) when configured.
  const cfResult = await applyOwnSwarmPreviewCloudflare(deps, plan, options, {
    ownHost: login.host,
    rerun,
  });

  const details = [
    `Standing approval (ADR 0026): GitHub Actions will create, update, and delete isolated Swarm preview stacks (${swarmPreviewStackPrefix(plan.app.name)}<N>) for same-repository pull requests without asking again; each preview's data is deleted when its PR closes or expires.`,
    `Swarm cluster ID: ${resolved.clusterId}`,
    `Data node ID: ${resolved.dataNodeId}`,
    `SSH login user: ${sshUser}`,
    `Preview edge stack: ${swarmPreviewEdgeStackName(plan.app.name)} (Caddy pinned to ${resolved.dataNodeId}, reloading on up/down)`,
    `Forced command: ${swarmPreviewCommand(plan.app.name)} (accepts only a PR number and a sha256 image digest; verifies SHA-256 recipe manifest before every run)`,
    `Bounds: at most ${plural(previews.cap, "preview")} at once; idle previews removed after ${plural(previews.lifetimeDays, "day")}; memory cap ${memoryCapMb} MB per preview; replicas: 1; stateful services pinned to ${resolved.dataNodeId}.`,
    `Allowed image repository: ${imageName} (pinned by sha256 digest only)`,
    `Preview domain: pr-<number>-<random>.${previews.domain}`,
    `Preview value names (streamed on stdin only): ${previewEnv.valueNames.length === 0 ? "none" : listText(previewEnv.valueNames)}`,
  ].join("\n");

  const outputs = {
    clusterId: resolved.clusterId,
    dataNodeId: resolved.dataNodeId,
    stackPrefix: swarmPreviewStackPrefix(plan.app.name),
    edgeStack: swarmPreviewEdgeStackName(plan.app.name),
  };

  if (options.planOnly === true) {
    deps.reporter.info(
      [
        details,
        `Saved Own Swarm previews plan (${toPosixRelative(deps.paths.root, savedFile)}). Approve it with \`${rerun} --approve ${hash}\`.`,
      ].join("\n"),
    );
    return {
      swarmPlanHash: hash,
      ...(cfResult.planHash === undefined ? {} : { planHash: cfResult.planHash }),
      applied: false,
      stackApplied: false,
      outputs,
    };
  }

  // L1 & L2: settle to in-place with zero approval prompts when host digests (including values.env) and repo files already match.
  const allRepoFiles = [workflowFile, ...renderedRecipe.repoFiles];
  const repoDiff = await diffRenderedFiles(deps.paths.root, allRepoFiles, {
    version: deps.version,
  });
  const repoFilesMatch = repoDiff.created.length === 0 && repoDiff.changed.length === 0;
  const inPlace =
    installPlan.action === "install" &&
    swarmPreviewsHostInPlace(previewFacts, installPlan, sha256Hex(valuesEnv)) &&
    repoFilesMatch &&
    !cfResult.changed;
  let approvals: PlanApproval[] = [];
  if (inPlace) {
    deps.reporter.info(
      `Own Swarm PR previews for "${plan.app.name}" are already in place (0 changes).`,
    );
  } else {
    await approveAndWriteRenderedFiles(deps, deps.paths.root, allRepoFiles);

    const decision = await deps.approvals.request({
      kind: "host-apply",
      planHash: hash,
      title: `Install Own Swarm PR preview recipe and forced-command key for "${plan.app.name}"`,
      details,
      allowDestroy: true,
      confirmPhrase: plan.app.name,
    });
    if (!decision.approved) {
      throw new OpsCrewError(
        "APPROVAL_REFUSED",
        `Own Swarm previews plan for "${plan.app.name}" was not approved. Nothing on your Docker Swarm was changed.`,
        { hint: `Run \`${rerun} --approve ${hash} --confirm ${plan.app.name}\` when ready.` },
      );
    }
    approvals = [approvalEntry(decision)];

    await clearDestroyedAt(deps);
    await recordOwnSwarmPin(deps.paths, {
      clusterId: resolved.clusterId,
      dataNodeId: resolved.dataNodeId,
    });

    deps.reporter.step(`Installing Own Swarm preview recipe and ${SWARM_PREVIEW_HELPER_PATH}`);
    await applySwarmPreviewsPlan(session.remote, installPlan, {
      approvedHash: hash,
      allowDestroy: true,
      confirmApp: plan.app.name,
      files: {
        helperScript: renderedRecipe.helperScript,
        manifest: renderedRecipe.manifest,
        recipeFiles: renderedRecipe.recipeFiles,
        gcServiceUnit: renderedRecipe.gcServiceUnit,
        gcTimerUnit: renderedRecipe.gcTimerUnit,
        edgeStack: {
          stackYaml: renderedRecipe.edgeStack.stackYaml,
          caddyfile: renderedRecipe.edgeStack.caddyfile,
        },
      },
      valuesEnv,
      rootImage: IMAGES.caddy.ref,
    });
    await deps.audit.append({
      kind: "remote-exec",
      actor: "opscrew",
      action: `install Own Swarm PR previews recipe and forced-command key for "${plan.app.name}" (${hash.slice(0, 12)})`,
      target: "own server",
      decision: "allow",
    });
  }
  // Also what an earlier run installed and was stopped before it recorded it.
  const recorded =
    inPlace && hasDeployment(plan)
      ? plan
      : deploymentRecord(deps, {
          plan,
          url: `https://*.${previews.domain}`,
          iac: { planHash: hash, applied: true },
          approvals,
        })(true);
  await writePlanIfChanged(deps, recorded);
  if (!inPlace) {
    deps.reporter.success(
      `Installed Own Swarm PR previews for "${plan.app.name}" (prefix ${swarmPreviewStackPrefix(plan.app.name)}<N>, max ${previews.cap}, data pinned to ${resolved.dataNodeId}).`,
    );
  }

  // What GitHub needs to ask for a preview: the key it asks with, then the workflow that asks.
  const secretsStored = await deploySecretsStep(deps, {
    store: options.secrets !== false,
    plan,
    save: () =>
      setDeploySecrets(
        deps,
        github,
        plan,
        previewDeploySecrets({ host: login.host, knownHosts, key, env: previewEnv }),
        previewEnv.build.names,
        phase,
        {
          record: login.host,
          refusedState:
            "The previews' recipe is on your Docker Swarm, but GitHub Actions has no key to ask for a preview with, and OpsCrew opened no pull request.",
          about: `The SSH key is the restricted preview key (${swarmPreviewCommand(plan.app.name)}); the deploy key stays on this computer.`,
        },
      ),
    where: { host: login.host, owner: github.owner, repo: github.repo },
    noun: "server",
  });
  const { published } = await publishDeployment(deps, {
    git,
    github,
    plan: recorded,
    files: [...cfResult.files, ...allRepoFiles.map(({ path }) => path)],
    push,
    secretsStored,
    phase,
    branch,
    dependabot: undefined,
    ...(options.recovery === undefined ? {} : { recovery: options.recovery }),
  });
  if (secretsStored) deps.reporter.info(previewsMergeNote(recorded, published));

  return {
    swarmPlanHash: hash,
    applied: !inPlace,
    stackApplied: !inPlace,
    outputs,
    branch: published.branch,
    base: published.base,
    ...(published.prUrl === undefined ? {} : { prUrl: published.prUrl }),
    published: published.published,
    pushed: published.pushed,
  };
}

/**
 * The manager's host key as GitHub's runner checks it: the one the user confirmed for `login`.
 * @throws OpsCrewError `PHASE_PRECONDITION` when this computer has none, before anything changes:
 * the workflow connects to nothing else, so no preview would start.
 */
async function managerKnownHosts(
  deps: Pick<PhaseDeps, "paths">,
  login: Pick<OwnServerConnection, "host" | "port">,
  rerun: string,
): Promise<string> {
  const pinned = (await readTextIfExists(deps.paths.files.knownHosts)) ?? "";
  const name = knownHostsName(login.host, login.port);
  const lines = keysFor(pinned, name).map((key) => `${name} ${key}\n`);
  if (lines.length > 0) return lines.join("");
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    "This computer has no confirmed SSH host key of your Swarm manager, and GitHub's runner needs it to connect only to that server. Nothing was changed.",
    { hint: `Run \`${rerun}\` again and confirm the manager's host key when it asks.` },
  );
}

/**
 * Tears down pull-request previews on the user's own Docker Swarm manager over SSH (FR-11314,
 * ADR 0026 & ADR 0045): revokes the forced-command key first, disables the GC timer, removes the
 * `opscrew-<app>-pr-<N>` stacks the helper started, and deletes the recipe & manifest without
 * touching production or other stacks. One that only has a preview's name stays and is named.
 */
export async function destroyOwnSwarmPreviews(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: DestroyOptions = {},
): Promise<DestroyResult> {
  requireOwnSwarmPreviewsTarget(plan);
  const prefix = swarmPreviewStackPrefix(plan.app.name);

  deps.reporter.step("Connecting to your Docker Swarm manager over SSH");
  const session = await connectOwnServer(deps, {
    hostKey: options.hostKey,
    services: options.services?.own,
  });

  deps.reporter.step("Inspecting Docker Swarm previews before destroy (read-only)");
  const { user: sshUser } = await requireOwnServerRecord(deps.paths);
  const swarmFacts = await inspectSwarmHost(session.remote);
  const previewFacts = await inspectSwarmPreviewsHost(session.remote, plan.app.name, { sshUser });
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: "inspect Docker Swarm previews before destroy (read-only)",
    target: "own server",
    decision: "allow",
  });

  const resolved = await resolveOwnSwarmNode(deps.paths, plan, swarmFacts, "opscrew destroy");
  const removePlan = planSwarmPreviewsRemove({
    app: plan.app.name,
    sshUser,
    clusterId: resolved.clusterId,
    dataNodeId: resolved.dataNodeId,
    activePreviewStacks: previewFacts.previewStacks,
  });
  const hash = swarmPreviewsPlanHash(removePlan);
  const namesakes = previewFacts.otherStacks.filter((stack) => stack.startsWith(prefix));

  const decision = await deps.approvals.request({
    kind: "host-apply",
    planHash: hash,
    title: `Remove Own Swarm PR previews for "${plan.app.name}" and their data`,
    details: [
      `Swarm cluster ID: ${resolved.clusterId} (data node ${resolved.dataNodeId})`,
      `Active preview stacks to remove: ${previewFacts.previewStacks.length === 0 ? "none" : listText(previewFacts.previewStacks)}`,
      `Revokes forced-command SSH key (${swarmPreviewCommand(plan.app.name)}), disables hourly GC timer, and removes recipe & SHA-256 manifest.`,
      ...(namesakes.length === 0
        ? []
        : [
            `Not this app's previews in spite of their names, so they stay: ${listText(namesakes)}`,
          ]),
      `Other stacks on the Swarm (including production) stay untouched.`,
    ].join("\n"),
    allowDestroy: true,
    confirmPhrase: plan.app.name,
  });
  if (!decision.approved) {
    throw new OpsCrewError(
      "DESTROY_NOT_APPROVED",
      `Removing Own Swarm previews for "${plan.app.name}" was not approved with typed confirmation "${plan.app.name}". Nothing was changed.`,
    );
  }

  deps.reporter.step(`Removing Own Swarm PR previews (${prefix}*)`);
  const { kept } = await applySwarmPreviewsPlan(session.remote, removePlan, {
    approvedHash: hash,
    allowDestroy: true,
    confirmApp: plan.app.name,
    rootImage: IMAGES.caddy.ref,
  });
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: `remove Own Swarm PR previews for "${plan.app.name}" (${hash.slice(0, 12)})`,
    target: "own server",
    decision: "allow",
  });

  const cfDestroyed: ResourceChange[] = [];
  if (plan.dns.provider === "cloudflare" && (await hasState(deps.paths))) {
    const infraDir = join(deps.paths.root, plan.infra.dir);
    if (await exists(infraDir)) {
      const { engine, env } = await existingStateEngine(deps, plan, {
        command: "opscrew destroy",
        ...(options.services === undefined ? {} : { services: options.services }),
      });
      await engine.init(infraDir, { env });
      const planFile = join(deps.paths.stateDir, "plans", "own-swarm-previews-cf-destroy.tfplan");
      const summary = await engine.plan(infraDir, planFile, { destroy: true, env });
      if (summary.changes.length > 0) {
        const cfDecision = await deps.approvals.request({
          kind: "iac-apply",
          planHash: summary.planHash,
          title: `Destroy Cloudflare wildcard DNS for Own Swarm previews of "${plan.app.name}"`,
          details: summary.changes.map((c) => `${c.action}: ${c.address}`).join("\n"),
          allowDestroy: true,
          confirmPhrase: plan.app.name,
        });
        if (!cfDecision.approved) {
          throw new OpsCrewError(
            "DESTROY_NOT_APPROVED",
            `Destroying the Cloudflare DNS record for "${plan.app.name}" previews was not approved.`,
          );
        }
        await engine.apply(
          infraDir,
          planFile,
          { approvedPlanHash: summary.planHash, allowDestroy: true },
          { env },
        );
        cfDestroyed.push(...summary.changes);
      }
    }
  }

  if (plan.environment?.previews?.server === undefined) {
    await removeOwnSwarmPin(deps.paths);
  }

  if (kept.length > 0) {
    deps.reporter.warn(
      `OpsCrew left ${listText(kept)} on the Swarm: the name is a preview's, but it holds something that OpsCrew's preview command did not start.`,
    );
  }
  const removed = previewFacts.previewStacks.filter((stack) => !kept.includes(stack));
  const destroyed: ResourceChange[] = [
    ...removed.map((stack) => ({
      address: `swarm_stack.${stack}`,
      action: "delete" as const,
      type: "swarm_stack",
      name: stack,
      provider: "own",
    })),
    {
      address: `swarm_stack.${swarmPreviewEdgeStackName(plan.app.name)}`,
      action: "delete",
      type: "swarm_stack",
      name: swarmPreviewEdgeStackName(plan.app.name),
      provider: "own",
    },
    {
      address: `swarm_preview_recipe.${plan.app.name}`,
      action: "delete",
      type: "swarm_preview_recipe",
      name: plan.app.name,
      provider: "own",
    },
    ...cfDestroyed,
  ];

  await recordTeardown(deps, plan, [decision], {
    summary: `Own Swarm PR previews removed (${plural(removed.length, "stack")})`,
    forgetAddress: false,
  });

  deps.reporter.success(
    `Removed Own Swarm PR previews for "${plan.app.name}" (${plural(removed.length, "active preview stack")} removed).`,
  );

  return {
    destroyed,
    secretsRemoved: [],
    remaining: [
      "Your Docker Swarm cluster and any non-preview stacks stay intact.",
      "Delete the preview workflow file and its GitHub Actions secrets if you no longer need the preview environment.",
    ],
  };
}
