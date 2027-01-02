import { join } from "node:path";
import { CloudflareClient } from "@opscrew/connector-cloudflare";
import { listText, OpsCrewError, projectHomeFolderId, toPosixRelative } from "@opscrew/core";
import {
  hasPreviewGate,
  homeMode,
  isOwnSwarmPlan,
  onForge,
  type PreviewEnvTemplates,
  type PreviewGatePlan,
  previewRecipeDir,
  type RenderedFile,
  type RenderedFileKind,
  type RuntimeContext,
  renderBackups,
  renderDeployment,
  renderInfra,
  renderOutsideCheckWorkflow,
  renderPreviewRecipe,
  renderPreviewWorkflow,
  renderServerCompose,
  renderStorage,
  renderTunnelConnectorCompose,
  sharesWebFromCloudflare,
  tunnelMode,
  usesTunnel,
  webPortsOpenTo,
} from "@opscrew/iac-templates";
import {
  type DeployPlan,
  gameServerAgentOf,
  ghcrImageFor,
  isCloudTarget,
  isKubernetesTarget,
  isServerlessProvider,
  onGitHub,
  otherAppDirs,
  type Requirements,
  readArtifact,
} from "@opscrew/plan-schema";
import { z } from "zod";
import { renderedCheckKeyLine } from "../check/provision";
import type { PhaseDeps } from "../context";
import { builderBranch } from "../environments/branches";
import { commandFlags } from "../environments/choice";
import { readEnvironmentRequirements } from "../environments/requirements";
import { requireNoUnmigratedRuntimeSwitch } from "../game-migrate/guard";
import { previewLocalStack } from "../localhost/stack";
import { readOwnSwarmPin } from "../own/swarm";
import { gateFiles, recordedGate, renderRecordedGate } from "../previews/gate-files";
import { requireGatePlan } from "../previews/gate-stack";
import { previewServer } from "../previews/host";
import { previewEnvironment } from "../previews/setup";
import {
  ownSwarmPreviewInfra,
  ownSwarmPreviewWorkflow,
  renderOwnSwarmPreviews,
  setsPreviewRecord,
} from "../previews/swarm-setup";
import { planFile } from "../runners/words";
import {
  diffRenderedFiles,
  ensureDeployKey,
  githubCoordinates,
  hidesServerAddress,
  privateReach,
  readDeployPublicKey,
  readServerAddresses,
  readValidJson,
  requireGitRepo,
  type ServerAddress,
  serverlessName,
} from "../shared";
import { firstBootPackages } from "../shared/encrypted-files";
import { requireGitPlatformRemote, requirePlanRemote } from "../shared/git-platform";
import { githubClientFromToken } from "../shared/github";
import { withoutUsersRootFile } from "../shared/own-pipeline";
import { readOwnServerRecord, requireOwnServerRecord } from "../shared/own-server";
import { siteForProbeRule } from "../shared/wordpress-site";
import { letsIn } from "../shares/web-ports";
import { additionsContext } from "./additions";
import { type AgentSource, previewServerAgent } from "./agent";
import { platformAgentSource } from "./agent-source";
import { buildFilesContext } from "./build-files";
import { type CloudflareSetup, setupCloudflare } from "./credentials";
import { committedHasGameAgent } from "./game-agent";
import {
  deployLogin,
  type OriginTlsValues,
  originTlsFor,
  pullPemFile,
  readOriginTlsValues,
} from "./origin-tls";
import { readCloudflareRecord } from "./shared-cloudflare";
import type { ProvisionServices, SavedPlan } from "./types";

/** The environment's requirements (`readEnvironmentRequirements`); `undefined` without prod's. */
export async function readRequirements(deps: PhaseDeps): Promise<Requirements | undefined> {
  try {
    return await readEnvironmentRequirements(deps.paths);
  } catch (error) {
    if ((error as { code?: string }).code === "ARTIFACT_MISSING") return undefined;
    throw error;
  }
}

/**
 * What the render needs besides the plan: on a server the user owns the SSH port (`sshPort`) and,
 * with Portainer on a subdomain (any target), the id of the account's one-time PIN login, which
 * the Cloudflare plan sets up first.
 */
export interface OwnRenderInput {
  /**
   * The login port in public mode (which differs from sshd's when a router forwards it), sshd's
   * own port in tunnel mode (inspection, `sshd -T`; the tunnel routes the SSH hostname there).
   */
  sshPort?: number;
  oneTimePinIdentityProviderId?: string;
}

/**
 * What the app's site is rendered with besides the plan, in provision and in drift's comparison
 * alike: its origin TLS and additions (`edge`, see {@link recordedEdge}), and Cloudflare's IP
 * ranges, which every app on a server passes so the shared edge is the same for all.
 */
export function siteContext(
  edge: Pick<RuntimeContext, "originTls" | "additions" | "additionsRealIp"> | undefined,
  ipRanges: { ipv4: readonly string[]; ipv6: readonly string[] } | undefined,
): Pick<RuntimeContext, "originTls" | "additions" | "additionsRealIp" | "cloudflareRanges"> {
  return {
    ...(edge?.originTls !== undefined ? { originTls: edge.originTls } : {}),
    ...(edge?.additions === true ? { additions: true } : {}),
    ...(edge?.additionsRealIp === true ? { additionsRealIp: true } : {}),
    ...(ipRanges !== undefined ? { cloudflareRanges: [...ipRanges.ipv4, ...ipRanges.ipv6] } : {}),
  };
}

/** Cloudflare's IP ranges, as its API answers them. */
type WebRanges = NonNullable<CloudflareSetup["ipRanges"]>;

/**
 * Cloudflare's current IP ranges for a server whose first app has no website while the other apps'
 * are behind Cloudflare's proxy (`target.sharedWeb`, spec 108); `undefined` for any other plan. An
 * app without a website has no zone, so they are read from Cloudflare's public endpoint (no token).
 * @throws OpsCrewError `PROVIDER_ERROR` when they can't be read: the web ports never open to every
 * address instead.
 */
async function sharedWebRanges(
  deps: Pick<PhaseDeps, "fetch" | "version">,
  plan: DeployPlan,
): Promise<WebRanges | undefined> {
  if (!sharesWebFromCloudflare(plan)) return undefined;
  const unreadable = (cause?: unknown) =>
    new OpsCrewError(
      "PROVIDER_ERROR",
      "OpsCrew could not read Cloudflare's IP ranges, which the server's firewall needs so that only Cloudflare can reach the other apps' websites there (target.sharedWeb). Nothing was changed.",
      {
        hint: "Check this computer's internet connection (OpsCrew reads https://api.cloudflare.com/client/v4/ips, which needs no token), then run the command again. OpsCrew never opens the web ports to every address instead.",
        ...(cause !== undefined ? { cause } : {}),
      },
    );
  let ranges: WebRanges;
  try {
    ranges = await new CloudflareClient({
      fetch: deps.fetch,
      version: deps.version,
    }).getIpRanges();
  } catch (error) {
    throw unreadable(error);
  }
  if (ranges.ipv4.length === 0 || ranges.ipv6.length === 0) throw unreadable();
  return ranges;
}

/** The web ports' sources in a saved plan's JSON: the root's variable, as both engines show it. */
const SavedWebSourcesSchema = z.object({
  variables: z.object({ http_allowed_cidrs: z.object({ value: z.array(z.string()) }) }),
});

/**
 * Stops before the approved saved plan `saved` opens the web ports of the server OpsCrew created to
 * others than `plan` asks now, as it was made before the plan was edited: the apply is recorded as
 * `plan` asks (`withAppliedWebPorts`), and the look at the other apps' websites judged that too. An
 * edge provider's ranges may have changed since, which makes no other plan: the saved ones only
 * have to share one with those the provider has now (`edgeRanges`, or Cloudflare's).
 * @throws OpsCrewError `PLAN_HASH_MISMATCH`, naming `--plan-only`.
 */
export async function requireSavedWebPorts(
  deps: Pick<PhaseDeps, "fetch" | "version">,
  input: {
    saved: Pick<SavedPlan, "planHash" | "planJson">;
    plan: DeployPlan;
    cloudflare: CloudflareSetup | undefined;
    edgeRanges?: readonly string[] | undefined;
    command: string;
  },
): Promise<void> {
  const { saved, plan, command } = input;
  const sources = SavedWebSourcesSchema.safeParse(saved.planJson);
  if (!isCloudTarget(plan.target) || !sources.success) return;
  const { value } = sources.data.variables.http_allowed_cidrs;
  const open = value.includes("0.0.0.0/0");
  const openTo = webPortsOpenTo(plan);
  if (open && openTo === "any") return;
  if (!open && openTo !== "any") {
    const cloudflare = input.cloudflare?.ipRanges ?? (await sharedWebRanges(deps, plan));
    const now =
      (openTo === "cloudflare" ? undefined : input.edgeRanges) ??
      (cloudflare === undefined ? [] : [...cloudflare.ipv4, ...cloudflare.ipv6]);
    if (value.some((range) => now.includes(range))) return;
  }
  throw new OpsCrewError(
    "PLAN_HASH_MISMATCH",
    `The saved plan with the hash ${saved.planHash} opens ports 80 and 443 of the server to others than ${planFile(plan)} asks now, which is ${letsIn(openTo)}. Nothing was changed.`,
    { hint: `Run \`${command} --plan-only\` again, review the plan and approve the new hash.` },
  );
}

/**
 * The secret-free render context provision uses (shared with the read-only preview). The rendered
 * files are committed, so it carries the server's address (`input.server`, from
 * `serverAddress`) only when the plan does not hide it behind Cloudflare's proxy: then the
 * runbook shows the same address `opscrew verify` writes into it, and never one behind the proxy.
 * A server the user owns never gets its address into a rendered file (FR-902): the engine reads it
 * from `TF_VAR_server_ipv4`/`TF_VAR_server_ipv6`. It names the folders of the repository's other
 * apps (`otherAppDirs`), which the deploy workflow of an app built from the repository root leaves
 * out of its push filter, and says when the analysis found a WordPress site (`wordpress`, T8313).
 */
export async function deploymentRenderContext(
  deps: PhaseDeps,
  input: {
    plan: DeployPlan;
    requirements: Requirements | undefined;
    github: { owner: string; repo: string };
    deployPublicKey: string;
    cloudflare: CloudflareSetup | undefined;
    /** Non-Cloudflare edge/DNS zone metadata (for example Bunny DNS zone id, zone name, and Fastly CIDRs). */
    thirdPartyEdge?:
      | { dnsZoneId?: number; dnsZoneName?: string; edgeRanges?: readonly string[] }
      | undefined;
    /** The server's address when known on this computer. */
    server?: ServerAddress | undefined;
    /** A server the user owns: see {@link OwnRenderInput}. */
    own?: OwnRenderInput;
    /** The app's site: its origin TLS and its own additions (see {@link recordedEdge}). */
    edge?: Pick<RuntimeContext, "originTls" | "additions" | "additionsRealIp">;
    /**
     * A promoted plan's builder's branch (`builderBranch`), which its workflow checks; `undefined`
     * for a plan that follows a branch.
     */
    builderBranch?: string | undefined;
    /** The scheduled check's authorized_keys line, which a new cloud server gets at first boot. */
    checkKeyLine?: string;
    /**
     * The dashboards are also published on the app's server's private address
     * (`RenderContext.dashboardsOnNetwork`): the server hosts this app alone and the network has
     * devices.
     */
    dashboardsOnNetwork?: boolean;
    /** OpsCrew's agent for the dashboard (`serverAgentOf`); absent: off. */
    serverAgent?: RuntimeContext["serverAgent"];
    /** Pre-computed before file writes when the previous committed compose ran `opscrew-game-agent`. */
    hadGameAgent?: boolean;
    /** Ordered cutover stage for managed provider load balancers (058 Wave A). */
    loadBalancerStage?: RuntimeContext["loadBalancerStage"];
    /** The servers this run puts in the private network, where that is a run of its own (126). */
    privateNetworkJoin?: readonly string[] | undefined;
    /** Health-check gate cutover stage when adding autoscaling to an active provider LB (Feature 112). */
    loadBalancerHealthGate?: RuntimeContext["loadBalancerHealthGate"];
    /** This computer's records alone: Cloudflare isn't asked, and no infrastructure is rendered. */
    recordsOnly?: boolean;
  },
): Promise<RuntimeContext> {
  const { requirements, cloudflare, own, edge } = input;
  // Every render of a Forgejo or Gitea workflow comes through here: never for another platform or
  // instance.
  if (onForge(input.plan)) await requirePlanRemote(deps, input.plan);
  const ownServer = input.plan.target.provider === "own";
  const server = hidesServerAddress(input.plan) || ownServer ? undefined : input.server;
  const others = await otherAppDirs(deps.paths);
  const buildFiles = await buildFilesContext(deps, input.plan);
  const serverSshPorts = await ownServerSshPorts(deps, input.plan);
  const packages = await firstBootPackages(deps, input.plan);
  // The probe rule of an edge in front of a WordPress site leaves its sign-in open (T8313).
  const wordpress = await siteForProbeRule(deps.paths, input.plan);
  const gameAgentRemoved =
    gameServerAgentOf(input.plan) === undefined &&
    (input.plan.gameServer?.agent?.enabled === false ||
      (input.hadGameAgent ??
        (await committedHasGameAgent(deps.paths.root, input.plan, deps.runner))));
  const ranges =
    cloudflare?.ipRanges ??
    (input.recordsOnly === true ? undefined : await sharedWebRanges(deps, input.plan));
  return {
    ...siteContext(edge, ranges),
    opscrewVersion: deps.version,
    github: { owner: input.github.owner, repo: input.github.repo },
    deploySshPublicKey: input.deployPublicKey,
    projectId: projectHomeFolderId(deps.paths) ?? deps.paths.projectId,
    ...(server !== undefined ? { serverIpv4: server.ipv4 } : {}),
    ...(server?.ipv6 !== undefined ? { serverIpv6: server.ipv6 } : {}),
    ...(requirements?.contactEmail ? { acmeEmail: requirements.contactEmail } : {}),
    ...(own?.sshPort !== undefined ? { sshPort: own.sshPort } : {}),
    ...(input.builderBranch !== undefined ? { builderBranch: input.builderBranch } : {}),
    ...(input.checkKeyLine !== undefined ? { checkKeyLine: input.checkKeyLine } : {}),
    ...(packages !== undefined ? { firstBootPackages: packages } : {}),
    ...(others.length > 0 ? { otherAppDirs: others } : {}),
    ...buildFiles,
    ...(Object.keys(serverSshPorts).length > 0 ? { serverSshPorts } : {}),
    ...(input.dashboardsOnNetwork === true ? { dashboardsOnNetwork: true } : {}),
    ...(input.serverAgent !== undefined ? { serverAgent: input.serverAgent } : {}),
    ...(gameAgentRemoved ? { gameAgent: "removed" as const } : {}),
    ...(wordpress ? { wordpress: true } : {}),
    ...(input.loadBalancerStage !== undefined
      ? { loadBalancerStage: input.loadBalancerStage }
      : {}),
    ...(input.privateNetworkJoin !== undefined
      ? { privateNetworkJoin: input.privateNetworkJoin }
      : {}),
    ...(input.loadBalancerHealthGate !== undefined
      ? { loadBalancerHealthGate: input.loadBalancerHealthGate }
      : {}),
    ...(input.thirdPartyEdge?.dnsZoneId !== undefined ||
    input.thirdPartyEdge?.dnsZoneName !== undefined
      ? {
          edge: {
            ...(input.thirdPartyEdge.dnsZoneId === undefined
              ? {}
              : { dnsZoneId: input.thirdPartyEdge.dnsZoneId }),
            ...(input.thirdPartyEdge.dnsZoneName === undefined
              ? {}
              : { dnsZoneName: input.thirdPartyEdge.dnsZoneName }),
          },
        }
      : {}),
    ...(input.thirdPartyEdge?.edgeRanges !== undefined
      ? { edgeRanges: input.thirdPartyEdge.edgeRanges }
      : {}),
    ...(cloudflare
      ? {
          cloudflare: {
            zoneId: cloudflare.zoneId,
            accountId: cloudflare.accountId,
            ...(own?.oneTimePinIdentityProviderId !== undefined
              ? { oneTimePinIdentityProviderId: own.oneTimePinIdentityProviderId }
              : {}),
          },
        }
      : {}),
  };
}

/**
 * The SSH port the deploy reaches each extra server the user owns on, by its name, from the
 * logins this computer keeps (`.opscrew/server.json` → `ownServers`): the login's, or once public
 * SSH is closed the port sshd listens on at its private address (`privateReach`); none without
 * such a server.
 */
async function ownServerSshPorts(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
): Promise<Record<string, number>> {
  const own = (plan.servers ?? []).filter((server) => server.target.provider === "own");
  if (own.length === 0) return {};
  const logins = (await readServerAddresses(deps.paths)).ownServers ?? {};
  const ports: [string, number][] = [];
  for (const { name } of own) {
    const login = logins[name];
    if (login === undefined) continue;
    const reach = await privateReach(deps, plan, name, { port: login.port, own: true });
    ports.push([name, (reach ?? login).port]);
  }
  return Object.fromEntries(ports);
}

/**
 * Every file provision writes for the plan: the deployment (`renderDeployment`), each extra
 * server's Compose file (`renderServerCompose`), the `storage` root of the app's bucket at a
 * provider (`renderStorage`), the `backups` root of the off-server copies' bucket
 * (`renderBackups`), whenever the plan has a Cloudflare Tunnel (an own server in tunnel
 * mode, or a Portainer subdomain), the tunnel connector's Compose file
 * (`opscrew/runtime/cloudflared/compose.yaml`, which runs on the server), with origin TLS on a
 * server `pull.pem`, the client certificate (`values`) the site trusts, and on a server at home
 * the outside check's workflow (`renderOutsideCheckWorkflow`, on GitHub), one file every app of the
 * repository at home shares.
 *
 * A preview environment (ADR 0026), rendered with its env templates `previews.templates` (without
 * values), has no app of its own and no deploy workflow: its root (the server and the wildcard
 * record), the preview workflow and the recipe (`renderPreviewRecipe`). On another environment's
 * server, the recipe's edge files are those of that environment's plan, `previews.host`, with the
 * same Cloudflare ranges its deploys trust.
 */
export function deploymentFiles(
  plan: DeployPlan,
  ctx: RuntimeContext,
  values: OriginTlsValues = {},
  previews?: { templates: PreviewEnvTemplates; host?: DeployPlan | undefined },
): RenderedFile[] {
  if (previews !== undefined) {
    const repository = `${ctx.github.owner}/${ctx.github.repo}`;
    const { host } = previews;
    return [
      ...renderInfra(plan, ctx),
      renderPreviewWorkflow(plan, ctx),
      ...renderPreviewRecipe(plan, {
        repository,
        imageName: ghcrImageFor(repository, plan.app.key),
        env: previews.templates,
        ...(host === undefined
          ? {}
          : {
              host: {
                plan: host,
                ...(ctx.cloudflareRanges !== undefined
                  ? { cloudflareRanges: ctx.cloudflareRanges }
                  : {}),
              },
            }),
      }),
    ];
  }
  // Provision sends the Swarm stack to the manager itself (ADR 0045): only the workflow is a file.
  if (isOwnSwarmPlan(plan)) return renderDeployment(plan, ctx);
  // mailcow brings its own containers, proxy and certificates: no workflow or runtime files.
  if (plan.mailServer !== undefined)
    return [...renderInfra(plan, ctx), ...renderBackups(plan, ctx)];
  const files = [
    ...renderDeployment(plan, ctx),
    ...(plan.servers ?? []).map((server) =>
      renderServerCompose(plan, server.name, { loadBalancerStage: ctx.loadBalancerStage }),
    ),
    ...renderStorage(plan, ctx),
    ...renderBackups(plan, ctx),
  ];
  if (usesTunnel(plan)) files.push(renderTunnelConnectorCompose(plan));
  if (ctx.originTls !== undefined && plan.target.provider !== "portainer") {
    files.push(pullPemFile(plan, values));
  }
  if (homeMode(plan) && onGitHub(plan.cicd)) {
    files.push(renderOutsideCheckWorkflow());
  }
  return files;
}

/**
 * The app's site as this computer's records describe it, for a render without provision's
 * Cloudflare step (retarget, the preview): the origin TLS the record and the generated values
 * hold ({@link originTlsFor}), and whether the app has additions for the plan's proxy on a server.
 */
export async function recordedEdge(
  deps: Pick<PhaseDeps, "paths" | "redactor">,
  plan: DeployPlan,
): Promise<{
  edge: Pick<RuntimeContext, "originTls" | "additions" | "additionsRealIp">;
  values: OriginTlsValues;
}> {
  const values = await readOriginTlsValues(deps);
  const originTls = originTlsFor(plan, await readCloudflareRecord(deps.paths), values);
  const additions =
    plan.target.provider === "portainer" ? {} : await additionsContext(deps.paths.root, plan);
  return {
    edge: {
      ...(originTls !== undefined ? { originTls } : {}),
      ...additions,
    },
    values,
  };
}

/**
 * The values of the committed `terraform.tfvars.json` (the files of the last run), or `undefined`
 * when the file is missing or not a JSON object. Never holds secrets or a server address.
 */
export function committedTfvars(
  root: string,
  plan: Pick<DeployPlan, "infra">,
): Promise<Record<string, unknown> | undefined> {
  return readValidJson(
    join(root, plan.infra.dir, "terraform.tfvars.json"),
    z.record(z.string(), z.unknown()),
  );
}

/**
 * The render inputs the last run used, read from the committed `terraform.tfvars.json`
 * (`ssh_port`, `one_time_pin_identity_provider_id`), for a preview that must not connect to the
 * server.
 */
export function ownRenderFromTfvars(values: Record<string, unknown> | undefined): OwnRenderInput {
  if (values === undefined) return {};
  const port = values.ssh_port;
  const pin = values.one_time_pin_identity_provider_id;
  return {
    ...(typeof port === "number" && Number.isInteger(port) ? { sshPort: port } : {}),
    ...(typeof pin === "string" && pin !== "" ? { oneTimePinIdentityProviderId: pin } : {}),
  };
}

/**
 * The render inputs for a preview that connects to no server: those of the committed
 * `terraform.tfvars.json` ({@link ownRenderFromTfvars}) and, on a server the user owns, the SSH
 * port provision used. In public mode that is the recorded login port (`.opscrew/server.json`,
 * which differs from sshd's when a router forwards it); the committed `ssh_port` (written only in
 * tunnel mode) stands in when no login is recorded on this computer. Previews on another
 * environment's server connect on that environment's deploy login port, as provision renders it.
 */
async function previewRender(deps: PhaseDeps, plan: DeployPlan): Promise<OwnRenderInput> {
  const committed = ownRenderFromTfvars(await committedTfvars(deps.paths.root, plan));
  if (plan.environment?.previews?.server !== undefined) {
    const server = await previewServer(deps, plan);
    const login = await deployLogin(server.deps, server.plan);
    return login === undefined ? committed : { ...committed, sshPort: login.port };
  }
  if (plan.target.provider !== "own" || tunnelMode(plan)) return committed;
  const login = await readOwnServerRecord(deps.paths).catch(() => undefined);
  return login?.port !== undefined ? { ...committed, sshPort: login.port } : committed;
}

/**
 * The deploy key's public half: created once when allowed, otherwise read (never invented), saying
 * what OpsCrew `cannot` do without it.
 */
async function deployPublicKeyFor(
  deps: PhaseDeps,
  create: boolean,
  cannot = "cannot render the files it would compare",
): Promise<string> {
  if (create) return (await ensureDeployKey(deps.paths, deps.redactor)).publicKeyOpenSsh;
  return readDeployPublicKey(deps, cannot);
}

export interface DeploymentPreview {
  plan: DeployPlan;
  /** DNS records at the app's hostnames OpsCrew did not create (only with `foreignRecords: "report"`). */
  foreignDnsRecords?: { type: string; name: string; content: string }[];
  files: { path: string; kind: RenderedFileKind }[];
  created: string[];
  changed: string[];
  /** Generated pipeline files whose marker digest no longer matches their content (edited by hand). */
  edited?: string[];
  unchanged: string[];
  /** OpsCrew's agent as the files were rendered with it (`previewServerAgent`); absent: off. */
  serverAgent?: RuntimeContext["serverAgent"];
}

/**
 * `plan` with the zone Cloudflare reported (`dns.zone`), which every render of the deployment
 * needs (the DNS module's CAA issuers, for one), so provision and retarget render the same files.
 */
export function withCloudflareZone(
  plan: DeployPlan,
  cloudflare: CloudflareSetup | undefined,
): DeployPlan {
  return cloudflare ? { ...plan, dns: { ...plan.dns, zone: cloudflare.zoneName } } : plan;
}

/**
 * The render context of `plan`'s files from this computer's records and the committed files
 * alone, with no Cloudflare, GitHub or server call: the plan's own zone unless the caller asked
 * Cloudflare (`cloudflare`), and OpsCrew's agent as the committed files have it unless
 * `agentSource` lets the Git host say. The deploy key is read, or with `createDeployKey` (default true)
 * created once. {@link deploymentPreviewContext} builds on it; `opscrew workflows update` uses it
 * as it is.
 */
export async function recordedRenderContext(
  deps: PhaseDeps,
  plan: DeployPlan,
  input: {
    github: { owner: string; repo: string };
    cloudflare?: CloudflareSetup | undefined;
    agentSource?: () => Promise<AgentSource | undefined>;
    createDeployKey?: boolean;
    /** What OpsCrew can't do when the deploy key it only reads is missing (`cannot render …`). */
    cannot?: string;
    /** Also render the infrastructure, whose firewall may need Cloudflare's public ranges. */
    infrastructure?: boolean;
  },
): Promise<{
  context: RuntimeContext;
  values: OriginTlsValues;
  serverAgent: RuntimeContext["serverAgent"];
}> {
  const { github, cloudflare } = input;
  const create = input.createDeployKey !== false;
  const requirements = await readRequirements(deps);
  // The pipeline reaches a cluster's API, no server over SSH.
  const deployPublicKey = isKubernetesTarget(plan.target)
    ? ""
    : await deployPublicKeyFor(deps, create, input.cannot);
  // The local record only (a preview runs no engine), and never a reason for it to fail.
  const server = hidesServerAddress(plan)
    ? undefined
    : await readServerAddresses(deps.paths).then(
        (record) => record.deployment,
        () => undefined,
      );
  const own = await previewRender(deps, plan);
  const { edge, values } = await recordedEdge(deps, plan);
  const checkKeyLine = await renderedCheckKeyLine(
    deps,
    plan,
    `${github.owner}/${github.repo}`,
    create,
  );
  // OpsCrew's agent as provision decides it: the Git host's answer when asked, else the committed files.
  const serverAgent = await previewServerAgent(
    deps,
    plan,
    input.agentSource ?? (async () => undefined),
  );
  const context = await deploymentRenderContext(deps, {
    plan,
    builderBranch: await builderBranch(deps.paths, plan),
    requirements,
    github,
    deployPublicKey,
    cloudflare,
    server,
    own,
    edge,
    ...(checkKeyLine !== undefined ? { checkKeyLine } : {}),
    ...(serverAgent !== undefined ? { serverAgent } : {}),
    recordsOnly: input.infrastructure !== true,
  });
  return { context, values, serverAgent };
}

/** Render inputs from the environment's saved configuration for a read-only release preview. */
export async function deploymentPreviewContext(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: {
    services?: ProvisionServices;
    foreignRecords?: "stop" | "report";
    createDeployKey?: boolean;
  } = {},
) {
  const git = await requireGitRepo(deps);
  const github = onGitHub(plan.cicd)
    ? await githubCoordinates(git, deps.env)
    : (await requireGitPlatformRemote(deps)).remote;
  const cloudflare = await setupCloudflare(deps, plan, options.services ?? {}, {
    foreignRecords: options.foreignRecords ?? "stop",
  });
  plan = withCloudflareZone(plan, cloudflare);
  const { context, values, serverAgent } = await recordedRenderContext(deps, plan, {
    github,
    cloudflare,
    infrastructure: true,
    ...(options.createDeployKey !== undefined ? { createDeployKey: options.createDeployKey } : {}),
    agentSource: async () => {
      if (!onGitHub(plan.cicd))
        return platformAgentSource(deps, plan, options.services?.gitPlatform);
      const api = options.services?.github;
      if (api === null) return undefined;
      const client = api ?? (await githubClientFromToken(deps));
      return client === undefined ? undefined : { api: client, ...github };
    },
  });
  return { plan, context, values, serverAgent, cloudflare };
}

/**
 * The files `opscrew provision` would write, compared with the repository, without writing
 * anything to it or recording a phase. Needs the Cloudflare token when the plan uses Cloudflare
 * (the zone id is part of the rendered code). Creates the project's deploy key in the user's
 * OpsCrew home when it does not exist yet, so the preview matches the later provision exactly.
 * No server is contacted and no Cloudflare plan is made: the one-time PIN login's id comes from the
 * committed `terraform.tfvars.json` of the last run, and a server the user owns gets the SSH port
 * provision used (the recorded login port in public mode, sshd's committed port in tunnel mode).
 * On this computer (the localhost target), the local stack's files (`previewLocalStack`). A site
 * (a server-less target) is refused (`PHASE_PRECONDITION`), naming its workflow and Wrangler
 * config to read instead.
 */
export async function previewDeploymentFiles(
  deps: PhaseDeps,
  options: {
    services?: ProvisionServices;
    foreignRecords?: "stop" | "report";
    /** Create the project's deploy key when it is missing (default true; drift passes false). */
    createDeployKey?: boolean;
    /** Allow an active or unmigrated game runtime switch in read-only drift comparisons (default false). */
    allowGameRuntimeSwitch?: boolean;
  } = {},
): Promise<DeploymentPreview> {
  let plan = await readArtifact("plan", deps.paths.files.plan);
  if (options.allowGameRuntimeSwitch !== true) {
    const flags = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
    await requireNoUnmigratedRuntimeSwitch(deps, plan, `opscrew render${flags}`, { flags });
  }
  if (plan.target.provider === "localhost") return previewLocalStack(deps, plan);
  if (plan.target.provider === "kubernetes") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "OpsCrew previews the deployment files of an app on a server; those of an app in your Kubernetes cluster are written with its plan.",
      {
        hint: `Run \`opscrew provision${await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app)} --plan-only\`: it writes opscrew/k8s/ and changes nothing in the cluster.`,
      },
    );
  }
  if (isServerlessProvider(plan.target.provider)) {
    const files = [plan.cicd.workflowPath];
    if (plan.target.provider === "cloudflare-workers") {
      const wrangler = join(deps.paths.artefactsDir, "cloudflare", "wrangler.jsonc");
      files.push(toPosixRelative(deps.paths.root, wrangler));
    }
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew previews the deployment files of an app on a server; a site on ${serverlessName(plan.target.provider)} has none to preview.`,
      { hint: `To see how the site deploys, read ${listText(files)} in the repository.` },
    );
  }
  if (hasPreviewGate(plan)) return previewGateFiles(deps, plan, options);
  if (isOwnSwarmPlan(plan) && plan.environment?.previews !== undefined) {
    return previewOwnSwarmFiles(deps, plan, options);
  }
  const preview = await deploymentPreviewContext(deps, plan, options);
  plan = preview.plan;
  const { cloudflare, values, serverAgent, context } = preview;
  // On another environment's server, the recipe's edge is that environment's (`previewServer`).
  const shared =
    plan.environment?.previews?.server === undefined ? undefined : await previewServer(deps, plan);
  const files = await withoutUsersRootFile(
    deps.paths.root,
    plan,
    deploymentFiles(
      plan,
      context,
      values,
      plan.environment?.previews === undefined
        ? undefined
        : {
            templates: (await previewEnvironment(deps, plan)).templates,
            host: shared?.plan,
          },
    ),
  );
  return {
    ...(await comparedFiles(deps, plan, files, cloudflare)),
    ...(serverAgent !== undefined ? { serverAgent } : {}),
  };
}

/** `files` of `plan` beside the repository's, as {@link previewDeploymentFiles} returns them. */
async function comparedFiles(
  deps: Pick<PhaseDeps, "paths" | "version">,
  plan: DeployPlan,
  files: readonly RenderedFile[],
  cloudflare: CloudflareSetup | undefined,
): Promise<DeploymentPreview> {
  const diff = await diffRenderedFiles(deps.paths.root, files, { version: deps.version });
  const edited = diff.changed.filter((f) => diff.states?.[f.path] === "edited").map((f) => f.path);
  return {
    plan,
    ...(cloudflare?.foreignRecords ? { foreignDnsRecords: cloudflare.foreignRecords } : {}),
    files: files.map((f) => ({ path: f.path, kind: f.kind })),
    created: diff.created.map((f) => f.path),
    changed: diff.changed.map((f) => f.path),
    ...(edited.length > 0 ? { edited } : {}),
    unchanged: diff.unchanged.map((f) => f.path),
  };
}

/**
 * {@link previewDeploymentFiles} of previews on the user's own Docker Swarm, whose recipe names the
 * Swarm and its data node: both as this computer recorded them.
 */
async function previewOwnSwarmFiles(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: { services?: ProvisionServices; foreignRecords?: "stop" | "report" },
): Promise<DeploymentPreview> {
  const github = await githubCoordinates(await requireGitRepo(deps), deps.env);
  const services = options.services ?? {};
  const flags = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
  const cloudflare = setsPreviewRecord(deps, plan, services)
    ? await setupCloudflare(deps, plan, services, {
        foreignRecords: options.foreignRecords ?? "stop",
      })
    : undefined;
  if (cloudflare === undefined && plan.dns.provider === "cloudflare") {
    deps.reporter.info(
      `The code of the previews' wildcard record (${plan.infra.dir}/) is left out: OpsCrew writes it only with CLOUDFLARE_API_TOKEN set.`,
    );
  }
  const place = { github, login: await requireOwnServerRecord(deps.paths) };
  const pin = await readOwnSwarmPin(deps.paths);
  if (pin === undefined) {
    deps.reporter.info(
      `The previews' recipe (${previewRecipeDir(plan)}/) is left out: it names your Docker Swarm, which \`opscrew provision${flags}\` reads first.`,
    );
  }
  const files = [
    ...(cloudflare === undefined ? [] : ownSwarmPreviewInfra(deps, plan, cloudflare)),
    ...(pin === undefined
      ? [ownSwarmPreviewWorkflow(deps, plan, place)]
      : renderOwnSwarmPreviews(deps, plan, {
          ...place,
          pin,
          env: await previewEnvironment(deps, plan),
        }).files),
  ];
  return comparedFiles(deps, plan, files, cloudflare);
}

/** {@link previewDeploymentFiles} of the previews a gate in the user's Portainer starts. */
async function previewGateFiles(
  deps: PhaseDeps,
  plan: PreviewGatePlan,
  options: { services?: ProvisionServices; foreignRecords?: "stop" | "report" },
): Promise<DeploymentPreview> {
  const github = await githubCoordinates(await requireGitRepo(deps), deps.env);
  const cloudflare = await setupCloudflare(deps, plan, options.services ?? {}, {
    foreignRecords: options.foreignRecords ?? "stop",
  });
  const current = requireGatePlan(withCloudflareZone(plan, cloudflare));
  const repository = `${github.owner}/${github.repo}`;
  const gate = await renderRecordedGate(
    deps,
    { plan: current, repository },
    await recordedGate(deps, current),
  );
  if (gate === undefined) {
    const flags = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
    deps.reporter.info(
      `The previews' recipe (${previewRecipeDir(current)}/) is left out: it names your Docker Swarm, which \`opscrew provision${flags}\` reads first.`,
    );
  }
  const files = await gateFiles(deps, current, {
    github,
    cloudflare,
    recipe: gate?.repoFiles ?? [],
  });
  return comparedFiles(deps, current, files, cloudflare);
}
