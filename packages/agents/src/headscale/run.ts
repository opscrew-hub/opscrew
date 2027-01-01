import {
  applyHostPlan,
  HEADSCALE_HOST_PROJECT,
  hostPlanHash,
  normalizeControlUrl,
  planHeadscale,
} from "@opscrew/connector-ssh-host";
import type { PolicyResult } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import {
  defaultMeshOperatorTag,
  defaultMeshServerTag,
  edgeProxy,
  IMAGES,
  renderHeadscaleAddonCompose,
  renderHeadscaleAddonConfig,
  renderHeadscaleProxySite,
  renderMeshAclPolicy,
} from "@opscrew/iac-templates";
import {
  checkHeadscaleUpgrade,
  type DeployPlan,
  type HeadscaleSettings,
  headscaleOf,
  writeArtifact,
} from "@opscrew/plan-schema";
import { blockingPolicyFailures, evaluateHeadscalePolicies } from "@opscrew/secops";
import {
  addonServerShell,
  requireExclusiveServerAddon,
  type ServerAddonServices,
  saveAddonHostPlan,
} from "../addons/server-addon";
import { ADDON_PHASE } from "../addons/settings";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { requireNoMoveInProgress } from "../provision/guard";
import {
  HEADSCALE_VERSION,
  type HeadscaleEnableRequest,
  headscaleSettings,
  requireHeadscaleTarget,
  withHeadscale,
} from "./settings";

/** Injectable collaborators for self-hosted Headscale commands (fakes in tests). */
export type HeadscaleServices = ServerAddonServices;

export interface HeadscaleEnableOptions extends HeadscaleEnableRequest {
  planOnly?: boolean;
  /** `--skip-other-apps-check`: go on when OpsCrew can't check a cloud server for other apps. */
  skipOtherAppsCheck?: boolean;
  services?: HeadscaleServices;
}

export interface HeadscaleDisableOptions {
  /** Keep Headscale's Docker data volume (default `true`). `false` requires destroy confirmation. */
  keepData?: boolean;
  planOnly?: boolean;
  /** `--skip-other-apps-check`: go on when OpsCrew can't check a cloud server for other apps. */
  skipOtherAppsCheck?: boolean;
  services?: HeadscaleServices;
}

/** Secret-free status summary for the self-hosted Headscale coordinator (`opscrew addon status`). */
export interface HeadscaleStatus {
  enabled: boolean;
  version?: string;
  shippedVersion: string;
  hostname?: string;
  url?: string;
  baseDomain?: string;
  adminUsers?: string[];
  memoryMb?: number;
}

/** Result of enabling, upgrading, or disabling self-hosted Headscale (never contains secrets). */
export interface HeadscaleResult {
  hostPlanHash: string;
  hostApplied: boolean;
  policies: PolicyResult[];
  files: string[];
  status: HeadscaleStatus;
  approveCommand: string;
}

/** Read-only, secret-free status of self-hosted Headscale from `opscrew/plan.yaml`. */
export function headscaleStatusOf(plan: DeployPlan): HeadscaleStatus {
  const headscale = headscaleOf(plan);
  if (headscale === undefined) {
    return { enabled: false, shippedVersion: HEADSCALE_VERSION };
  }
  return {
    enabled: true,
    version: headscale.version,
    shippedVersion: HEADSCALE_VERSION,
    hostname: headscale.hostname,
    url: `https://${headscale.hostname}`,
    baseDomain: headscale.baseDomain,
    adminUsers: [...headscale.adminUsers],
    memoryMb: headscale.memoryMb,
  };
}

/** Plain-English status summary for CLI & MCP (never contains secrets). */
export function describeHeadscaleStatus(status: HeadscaleStatus, app?: string): string {
  if (!status.enabled || status.url === undefined) {
    return "Self-hosted Headscale: off.";
  }
  const serverTag = app !== undefined ? defaultMeshServerTag(app) : "tag:opscrew-app";
  const lines = [
    `Self-hosted Headscale: on (v${status.version}, ${status.url}, ${status.memoryMb} MB)`,
    `  MagicDNS base domain: ${status.baseDomain}`,
    `  Admin users (group:opscrew-admins): ${(status.adminUsers ?? []).join(", ")}`,
    `  Mint a reusable server pre-auth key on the server: docker compose -p ${HEADSCALE_HOST_PROJECT} exec headscale headscale preauthkeys create --user <user> --reusable --expiration 1h --tags ${serverTag}`,
    `  Join servers to this coordinator: npx opscrew vpn mesh headscale --control-url ${status.url} --apply-policy`,
  ];
  if (status.version !== undefined && status.version !== status.shippedVersion) {
    const check = checkHeadscaleUpgrade(status.version, status.shippedVersion);
    if (check.allowed && check.kind !== "same") {
      lines.push(
        `  Upgrade available: v${status.version} -> v${status.shippedVersion} (run \`npx opscrew addon enable headscale --headscale-version ${status.shippedVersion}\`; backs up SQLite first).`,
      );
    } else if (!check.allowed && check.nextMinor !== undefined) {
      lines.push(
        `  Upgrade note: v${status.version} cannot jump straight to v${status.shippedVersion}; upgrade sequentially to ${check.nextMinor} first.`,
      );
    }
  }
  return lines.join("\n");
}

function buildEnableCommand(flag: string, headscale: HeadscaleSettings): string {
  return [
    `opscrew addon enable headscale${flag}`,
    `--hostname ${headscale.hostname}`,
    `--headscale-version ${headscale.version}`,
    ...(headscale.baseDomain !== "mesh.internal" ? [`--base-domain ${headscale.baseDomain}`] : []),
    ...headscale.adminUsers.map((user) => `--admin-user ${user}`),
  ].join(" ");
}

/** Renders the initial least-privilege `policy.hujson` seeded on first start (never `autogroup:admin`). */
function initialHeadscalePolicy(plan: DeployPlan, settings: HeadscaleSettings): string {
  const meshPlan: DeployPlan = {
    ...plan,
    network: {
      ...(plan.network ?? { members: [], devices: [], grants: [], publicSsh: true }),
      mesh: {
        provider: "headscale",
        controlUrl: `https://${settings.hostname}`,
        tags: plan.network?.mesh?.tags ?? [defaultMeshServerTag(plan.app.name)],
        operatorTag: plan.network?.mesh?.operatorTag ?? defaultMeshOperatorTag(plan.app.name),
        acceptDns: plan.network?.mesh?.acceptDns ?? false,
        nodes: plan.network?.mesh?.nodes ?? [],
      },
    },
  };
  return renderMeshAclPolicy(meshPlan, {
    headscaleAdminUsers: settings.adminUsers,
  });
}

/**
 * Enables or sequentially upgrades the self-hosted Headscale coordinator under OpsCrew's safety
 * gate: validate settings & sequential minor upgrade -> render hardened Compose, config.yaml,
 * initial least-privilege policy, and edge proxy site -> run SecOps policies (block on
 * critical/high) -> build hash-bound HostPlan -> request human `host-apply` approval -> apply
 * (with automatic pre-upgrade SQLite backup on version bump) -> write `opscrew/plan.yaml`.
 */
export async function headscaleEnable(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: HeadscaleEnableOptions = {},
): Promise<HeadscaleResult> {
  const flag = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
  const command = `opscrew addon enable headscale${flag}`;
  requireHeadscaleTarget(plan, command);
  // The move would leave it on the old server, or delete it with that server (#791).
  requireNoMoveInProgress(plan);
  await requireExclusiveServerAddon(
    deps,
    plan,
    flag,
    command,
    {
      label: "self-hosted Headscale",
      noun: "coordinator",
      actionText: "running self-hosted Headscale on the server",
    },
    options,
  );

  const previousVersion = plan.headscale?.enabled === true ? plan.headscale.version : undefined;
  const settings = headscaleSettings(plan, options);
  const after = withHeadscale(plan, settings);
  const proxy = edgeProxy(after);
  const composeYaml = renderHeadscaleAddonCompose(after, settings);
  const configYaml = renderHeadscaleAddonConfig(settings);
  const proxyFiles = renderHeadscaleProxySite(after, settings);
  const initialPolicyJson = initialHeadscalePolicy(after, settings);

  // Run SecOps policy gate before building or approving the host plan.
  const policies = evaluateHeadscalePolicies(after, {
    composeYaml,
    configYaml,
    proxyFiles,
    policyJson: initialPolicyJson,
  });
  const blockers = blockingPolicyFailures(policies);
  if (blockers.length > 0) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Self-hosted Headscale failed ${blockers.length} security policy ${blockers.length === 1 ? "check" : "checks"}: ${blockers.map((b) => `${b.policyId} (${b.message})`).join("; ")}. Nothing was changed.`,
      {
        hint: "Use a pinned Headscale release image, keep ports behind the HTTPS reverse proxy, keep gRPC/metrics on loopback, and avoid autogroup:admin.",
      },
    );
  }

  const runAs: "root" | "login" = after.target.provider === "own" ? "root" : "login";
  const hostPlan = planHeadscale({
    app: after.app.name,
    runAs,
    enable: {
      composeYaml,
      configYaml,
      initialPolicyJson,
      proxy,
      proxyFiles,
      hostname: settings.hostname,
      version: settings.version,
    },
  });
  const hash = hostPlanHash(hostPlan);
  await saveAddonHostPlan(deps, hostPlan, hash);
  const approveCommand = buildEnableCommand(flag, settings);

  if (options.planOnly === true) {
    return {
      hostPlanHash: hash,
      hostApplied: false,
      policies,
      files: [],
      status: headscaleStatusOf(plan),
      approveCommand,
    };
  }

  const isUpgrade = previousVersion !== undefined && previousVersion !== settings.version;
  const approval = await deps.approvals.request({
    kind: "host-apply",
    planHash: hash,
    policy: policies,
    title: isUpgrade
      ? `Upgrade self-hosted Headscale v${previousVersion} -> v${settings.version} at https://${settings.hostname}`
      : `Deploy self-hosted Headscale v${settings.version} at https://${settings.hostname}`,
    details: [
      `Target: ${after.target.provider} (${proxy} reverse proxy)`,
      `Version: v${settings.version}${isUpgrade ? ` (sequential upgrade from v${previousVersion}; automatic 0600 SQLite backup taken before restart)` : " (pinned)"}`,
      `MagicDNS base domain: ${settings.baseDomain}`,
      `Admin users (group:opscrew-admins): ${settings.adminUsers.join(", ")}`,
      `Memory limit: ${settings.memoryMb} MB`,
      `Host plan SHA-256: ${hash}`,
    ].join("\n"),
  });
  if (!approval.approved) {
    throw new OpsCrewError(
      "APPROVAL_REFUSED",
      "Self-hosted Headscale host plan was not approved. Nothing was changed.",
      { hint: `Run \`${approveCommand} --approve ${hash}\` to approve this exact plan.` },
    );
  }

  const remote = await addonServerShell(deps, after, options.services);
  const result = await applyHostPlan(remote, hostPlan, {
    approvedHash: hash,
    command,
    rootImage: IMAGES.caddy.ref,
    verifyLogin: async () => true,
  });

  await writeArtifact("plan", deps.paths.files.plan, after);
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: isUpgrade ? "upgrade self-hosted Headscale" : "enable self-hosted Headscale",
    phase: ADDON_PHASE,
    target: `${ADDON_PHASE}:headscale`,
    decision: "approved",
    detail: `planHash=${hash} hostname=${settings.hostname} version=${settings.version}${isUpgrade ? ` from=${previousVersion}` : ""}`,
  });

  const status = headscaleStatusOf(after);
  deps.reporter.info(describeHeadscaleStatus(status, after.app.name));

  return {
    hostPlanHash: hash,
    hostApplied: result.applied.length > 0,
    policies,
    files: ["opscrew/plan.yaml"],
    status,
    approveCommand,
  };
}

/**
 * Disables the self-hosted Headscale coordinator under OpsCrew's safety gate. Refuses removal
 * while `plan.network.mesh` still points to this coordinator URL. Keeps the Docker data volume by
 * default (`keepData: true`); setting `keepData: false` triggers destroy-grade `allowDestroy`
 * approval requiring typed confirmation of Headscale's hostname.
 */
export async function headscaleDisable(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: HeadscaleDisableOptions = {},
): Promise<HeadscaleResult> {
  const flag = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
  const keepData = options.keepData !== false;
  const command = `opscrew addon disable headscale${flag}${keepData ? "" : " --delete-data"}`;
  requireHeadscaleTarget(plan, command);
  await requireExclusiveServerAddon(
    deps,
    plan,
    flag,
    command,
    {
      label: "self-hosted Headscale",
      noun: "coordinator",
      actionText: "removing self-hosted Headscale on the server",
    },
    options,
  );

  // Refuse tearing down the coordinator while the app's own mesh still points at it.
  const hs = headscaleOf(plan);
  if (
    hs !== undefined &&
    plan.network?.mesh?.provider === "headscale" &&
    normalizeControlUrl(plan.network.mesh.controlUrl) === `https://${hs.hostname}`
  ) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `This app's private mesh network (\`network.mesh\`) still points to https://${hs.hostname}. Stopping this Headscale coordinator now would disconnect your servers from their control plane. Nothing was changed.`,
      {
        hint: `Leave the mesh first with \`opscrew vpn mesh headscale --remove${flag}\`, then run \`${command}\` again.`,
      },
    );
  }

  const proxy = edgeProxy(plan);
  const runAs: "root" | "login" = plan.target.provider === "own" ? "root" : "login";
  const hostPlan = planHeadscale({
    app: plan.app.name,
    runAs,
    disable: { proxy, keepData },
  });
  const hash = hostPlanHash(hostPlan);
  await saveAddonHostPlan(deps, hostPlan, hash);

  if (options.planOnly === true) {
    return {
      hostPlanHash: hash,
      hostApplied: false,
      policies: [],
      files: [],
      status: headscaleStatusOf(plan),
      approveCommand: command,
    };
  }

  // Constitution I: destructive teardown confirms by resource name (hostname or opscrew-headscale).
  const confirmResource = plan.headscale?.hostname ?? HEADSCALE_HOST_PROJECT;
  const approval = await deps.approvals.request({
    kind: "host-apply",
    planHash: hash,
    title: keepData
      ? "Stop and remove self-hosted Headscale container and proxy route (keep data volume, backups, policy, and version marker)"
      : "Destroy self-hosted Headscale container, proxy route, AND SQLite database / Noise private key",
    details: [
      `App: ${plan.app.name}`,
      `Resource: ${confirmResource}`,
      `Data kept on server: ${keepData ? "Docker volume, pre-upgrade backups (backups/), ACL policy (config/policy.hujson), and version marker (.version)" : "NONE (PERMANENTLY DELETED)"}`,
      `Host plan SHA-256: ${hash}`,
    ].join("\n"),
    ...(!keepData ? { allowDestroy: true, confirmPhrase: confirmResource } : {}),
  });
  if (!approval.approved) {
    throw new OpsCrewError(
      "APPROVAL_REFUSED",
      "Self-hosted Headscale removal was not approved. Nothing was changed.",
      { hint: `Run \`${command} --approve ${hash}\` to approve this exact plan.` },
    );
  }

  const remote = await addonServerShell(deps, plan, options.services);
  const result = await applyHostPlan(remote, hostPlan, {
    approvedHash: hash,
    command,
    rootImage: IMAGES.caddy.ref,
    verifyLogin: async () => true,
  });

  const after = withHeadscale(plan, undefined);
  await writeArtifact("plan", deps.paths.files.plan, after);
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: keepData
      ? "disable self-hosted Headscale (keep data)"
      : "destroy self-hosted Headscale and data",
    phase: ADDON_PHASE,
    target: `${ADDON_PHASE}:headscale`,
    decision: "approved",
    detail: `planHash=${hash} keepData=${keepData}`,
  });

  return {
    hostPlanHash: hash,
    hostApplied: result.applied.length > 0,
    policies: [],
    files: ["opscrew/plan.yaml"],
    status: headscaleStatusOf(after),
    approveCommand: command,
  };
}
