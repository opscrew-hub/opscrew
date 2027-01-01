/**
 * `opscrew vpn mesh` (feature 056): configure a Tailscale or self-hosted Headscale private mesh
 * network in `opscrew/plan.yaml` (standalone mesh-only mode without WireGuard, or alongside an
 * existing WireGuard network), merge/validate/apply least-privilege ACLs through Tailscale's
 * Policy API v2 or Headscale's CLI under a hash-approved plan, and join or leave each app server
 * via a hash-approved `tailscale-mesh` host plan.
 *
 * Pre-auth keys are read only at apply time from `OPSCREW_MESH_AUTHKEY`, `TS_AUTHKEY`, or a masked
 * prompt — never from CLI flags, never written into `plan.yaml`, host plans, or logs.
 */
import { readHeadscalePolicy, readTailscaleStatus } from "@opscrew/connector-ssh-host";
import { canonicalJson, OpsCrewError, sha256Hex } from "@opscrew/core";
import {
  buildMeshAclPolicy,
  defaultMeshOperatorTag,
  defaultMeshServerTag,
  HEADSCALE_PINNED_VERSION,
  IMAGES,
  type MeshAclPolicy,
  mergeMeshAclPolicy,
  removeMeshAclPolicy,
  renderHeadscaleCompose,
  renderHeadscaleConfig,
  renderMeshAclPolicy,
  renderMeshJoinGuidance,
  TAILSCALE_PERSONAL_NOTICE,
} from "@opscrew/iac-templates";
import {
  type DeployPlan,
  isMeshOnlyNetwork,
  type MeshAppliedPolicy,
  type MeshConfig,
  MeshConfigSchema,
  type MeshNode,
  readArtifact,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import {
  serverNetworkInputs,
  TailscalePolicyClient,
  tailscaleMeshHostPlan,
  tailscaleOAuthFromEnv,
} from "../network";
import type { NetworkServer } from "../provision/network";
import {
  type HostPlanOutcome,
  outcomeSummary,
  refusalReason,
  withApprovals,
  writePlanIfChanged,
} from "../shared";
import { approveAndApplyHostPlan } from "../shared/host-plan";
import { appServers } from "../shared/servers";
import { networkServer, requireServers, VPN_PHASE, type VpnServices } from "./servers";

/** Options for {@link vpnMesh}. Never accepts a plaintext auth key flag. */
export interface VpnMeshOptions {
  provider: "tailscale" | "headscale";
  /** Required for Headscale (HTTPS control plane URL without embedded credentials). Refused for Tailscale. */
  controlUrl?: string;
  /** Server ACL tags (`tag:...`). Defaults to `tag:opscrew-<app>`. */
  tags?: string[];
  /** Operator ACL tags (`tag:...`). Defaults to `tag:opscrew-<app>-operator`. */
  operatorTags?: string[];
  /** Headscale admin users placed in `group:opscrew-admins` (default `["admin@"]`). */
  headscaleAdminUsers?: string[];
  /** Whether servers accept MagicDNS/mesh DNS (default `false`). */
  acceptDns?: boolean;
  /**
   * Apply the merged ACL policy (Tailscale Policy API v2 with an OAuth client scoped only to
   * `policy_file`, or Headscale CLI on the server). When omitted, applies automatically whenever
   * Tailscale OAuth credentials are configured or Headscale CLI is installed on the target server.
   */
  applyPolicy?: boolean;
  /** Path to Headscale's policy file when Headscale runs in `policy.mode: file`. */
  headscalePolicyPath?: string;
  /** Render and show plans/diff only; do not save `plan.yaml` or apply changes. */
  planOnly?: boolean;
  /** Leave the mesh on every server and remove `network.mesh` from `plan.yaml`. */
  remove?: boolean;
  /** Lazy secret reader invoked only after host-plan approval (masked interactive prompt or env). */
  readAuthKey?: () => Promise<string | undefined>;
  services?: VpnServices;
}

/** Result returned by {@link vpnMesh}. Contains zero secrets. */
export interface VpnMeshResult {
  provider: "tailscale" | "headscale";
  controlUrl?: string;
  tags: string[];
  operatorTags: string[];
  notice: string;
  aclPolicy: string;
  headscaleConfig?: string;
  headscaleCompose?: string;
  joinGuidance: readonly string[];
  hostPlanHashes: string[];
  policyPlanHash?: string;
  policyApplied?: boolean;
  applied: boolean;
  removed?: boolean;
}

/** How Headscale's policy is read as root on `server`; the login reads it when it can't be root. */
function rootAccess({ facts }: NetworkServer) {
  const { privilege } = facts;
  return privilege === "sudo-password" || privilege === "none"
    ? undefined
    : { privilege, rootImage: IMAGES.caddy.ref };
}

function validateMeshConfig(
  plan: DeployPlan,
  options: VpnMeshOptions,
  existingNodes: readonly MeshNode[] = [],
  existingAppliedPolicy?: MeshAppliedPolicy,
): { mesh: MeshConfig; tags: string[]; operatorTags: string[] } {
  const tags =
    options.tags !== undefined && options.tags.length > 0
      ? options.tags
      : [defaultMeshServerTag(plan.app.name)];
  const operatorTags =
    options.operatorTags !== undefined && options.operatorTags.length > 0
      ? options.operatorTags
      : [defaultMeshOperatorTag(plan.app.name)];
  const candidate = {
    provider: options.provider,
    ...(options.controlUrl !== undefined ? { controlUrl: options.controlUrl } : {}),
    tags,
    ...(operatorTags[0] !== undefined ? { operatorTag: operatorTags[0] } : {}),
    acceptDns: options.acceptDns === true,
    nodes: [...existingNodes],
    ...(existingAppliedPolicy !== undefined ? { appliedPolicy: existingAppliedPolicy } : {}),
  };
  const parsed = MeshConfigSchema.safeParse(candidate);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The mesh network settings are not valid (${issue?.path.join(".") || "mesh"}: ${issue?.message ?? "invalid"}). Nothing was changed.`,
      {
        hint:
          options.provider === "headscale"
            ? "Pass an HTTPS --control-url without embedded credentials (such as https://headscale.example.com) and valid tag:<name> tags."
            : "Use valid tag:<name> tags and omit --control-url for Tailscale.",
      },
    );
  }
  return { mesh: parsed.data, tags, operatorTags };
}

/** Picks the first private/CGNAT IPv4 address from `tailscaleIps`. */
function pickTailnetIpv4(ips: readonly string[]): string | undefined {
  return ips.find((ip) => /^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip));
}

/**
 * Merges or removes OpsCrew's tagged ACL section in Tailscale's existing policy through Policy
 * API v2, validates it before asking for approval, shows the exact diff against the raw existing
 * policy under a SHA-256 hash-bound approval, and writes it with `If-Match: <ETag>`.
 */
async function syncTailscaleAclPolicy(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: {
    mode: "merge" | "remove";
    sshPort: number;
    planOnly: boolean;
    command: string;
    requireCredentials: boolean;
    services: VpnServices;
  },
): Promise<{ hash?: string; applied: boolean; appliedPolicy?: MeshAclPolicy }> {
  const api =
    options.services.tailscalePolicy ??
    (() => {
      const creds = tailscaleOAuthFromEnv(deps.env, deps.redactor);
      return creds === undefined
        ? undefined
        : new TailscalePolicyClient({
            credentials: creds,
            fetch: deps.fetch,
            redactor: deps.redactor,
          });
    })();
  if (api === undefined) {
    if (options.requireCredentials) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        "Updating Tailscale ACLs requires OAuth client credentials (OPSCREW_TAILSCALE_OAUTH_CLIENT_ID and OPSCREW_TAILSCALE_OAUTH_CLIENT_SECRET), and none were set. Nothing was changed.",
        {
          hint: "Create a Tailscale OAuth client with ONLY the `policy_file` scope, export OPSCREW_TAILSCALE_OAUTH_CLIENT_ID and OPSCREW_TAILSCALE_OAUTH_CLIENT_SECRET, and re-run.",
        },
      );
    }
    return { applied: false };
  }

  const desired = buildMeshAclPolicy(plan, { sshPort: options.sshPort });
  const mesh = plan.network?.mesh;
  const previous = mesh?.appliedPolicy;
  if (options.mode === "remove" && previous === undefined) {
    deps.reporter.info(
      "OpsCrew has no recorded Tailscale ACL rules in opscrew/plan.yaml to remove; keeping your tailnet policy untouched.",
    );
    return { applied: false };
  }
  const serverTags = mesh?.tags ?? [defaultMeshServerTag(plan.app.name)];
  const operatorSources = [
    ...(mesh?.operatorTag !== undefined ? [mesh.operatorTag] : []),
    "autogroup:admin",
  ];

  deps.reporter.step("Reading current Tailscale tailnet ACL policy (read-only)");
  const snapshot = await api.getPolicy();
  let merged: ReturnType<typeof mergeMeshAclPolicy>;
  try {
    merged =
      options.mode === "remove"
        ? removeMeshAclPolicy(snapshot.policyText, previous as MeshAclPolicy, { previous })
        : mergeMeshAclPolicy(snapshot.policyText, desired, {
            serverTags,
            operatorSources,
            ...(previous !== undefined ? { previous } : {}),
          });
  } catch (err) {
    throw new OpsCrewError("PHASE_PRECONDITION", err instanceof Error ? err.message : String(err), {
      hint: "Resolve the conflict in your Tailscale ACL policy, then re-run the command.",
    });
  }
  if (!merged.changed) {
    deps.reporter.info(
      options.mode === "remove"
        ? "Tailscale ACL policy has no OpsCrew rules left to remove; nothing to change."
        : "Tailscale ACL policy already includes OpsCrew's rules; nothing to change.",
    );
    // Never claim pre-existing identical user rules in `appliedPolicy` when OpsCrew wrote nothing.
    return { applied: false };
  }

  deps.reporter.step("Validating Tailscale ACL policy via API (read-only)");
  await api.validatePolicy(merged.afterJson);

  const hash = sha256Hex(
    canonicalJson({
      provider: "tailscale",
      mode: options.mode,
      etag: snapshot.etag,
      policy: merged.afterJson,
    }),
  );
  const diffHeader =
    options.mode === "remove"
      ? "Tailscale tailnet ACL policy update (removes OpsCrew's tagged section; keeps all other rules):"
      : "Tailscale tailnet ACL policy update (merges OpsCrew's tagged section; keeps all other rules):";
  const diffText = [
    diffHeader,
    ...(merged.hadComments
      ? [
          "Note: the existing policy contains HuJSON comments; the diff below shows the exact JSON text that will be written.",
        ]
      : []),
    ...merged.diffLines,
    "",
    `Plan hash: ${hash}`,
  ].join("\n");

  if (options.planOnly) {
    deps.reporter.info(diffText);
    return { hash, applied: false };
  }

  const record = await deps.approvals.request({
    kind: "remote-exec",
    title:
      options.mode === "remove"
        ? `Update Tailscale ACL policy for ${plan.app.name} (remove OpsCrew tags)`
        : `Update Tailscale ACL policy for ${plan.app.name} (merge OpsCrew tags)`,
    details: diffText,
    planHash: hash,
  });
  if (!record.approved) {
    throw new OpsCrewError(
      "APPROVAL_REFUSED",
      `The Tailscale ACL policy update was not approved${refusalReason(record)}, so Tailscale's policy was not changed.`,
      {
        hint: `Review the diff, then run \`${options.command} --approve ${hash}\` to apply it.`,
      },
    );
  }
  await deps.approvals.assertApprovedRemoteExec(hash);
  deps.reporter.step("Writing Tailscale ACL policy with If-Match");
  await api.setPolicy(merged.afterJson, snapshot.etag);
  await deps.audit.append({
    kind: "provider-call",
    actor: "opscrew",
    action:
      options.mode === "remove"
        ? "remove opscrew section from tailscale acl policy"
        : "update tailscale acl policy",
    phase: VPN_PHASE,
    target: `tailscale-acl:${hash}`,
    decision: "allow",
    detail:
      options.mode === "remove"
        ? `Removed OpsCrew tags (${serverTags.join(", ")}) from Tailscale policy.`
        : `Merged OpsCrew tags (${serverTags.join(", ")}) into Tailscale policy.`,
  });
  deps.reporter.success(
    options.mode === "remove"
      ? "Tailscale ACL policy updated (OpsCrew tags removed)."
      : "Tailscale ACL policy updated (OpsCrew tags merged).",
  );
  return {
    hash,
    applied: true,
    ...(options.mode === "merge" && merged.written !== undefined
      ? { appliedPolicy: merged.written }
      : {}),
  };
}

/**
 * Configures Tailscale or Headscale in `opscrew/plan.yaml` (standalone mesh-only mode with zero
 * WireGuard members when no network exists, or keeping an existing WireGuard network untouched)
 * and joins (or removes) every app server through a hash-approved `tailscale-mesh` host plan.
 */
export async function vpnMesh(deps: PhaseDeps, options: VpnMeshOptions): Promise<VpnMeshResult> {
  let plan = await readArtifact("plan", deps.paths.files.plan);
  requireServers(plan);
  const services = options.services ?? {};
  const flag = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
  const baseCommand =
    options.provider === "headscale" && options.controlUrl !== undefined
      ? `opscrew vpn mesh headscale --control-url ${options.controlUrl}${flag}`
      : `opscrew vpn mesh ${options.provider}${flag}`;
  const command = options.remove === true ? `${baseCommand} --remove` : baseCommand;

  const notice =
    options.provider === "tailscale"
      ? TAILSCALE_PERSONAL_NOTICE
      : `Headscale ${HEADSCALE_PINNED_VERSION} (BSD-3-Clause) is self-hosted with no third-party SaaS account and works with the official Tailscale mobile and desktop apps via a custom login server.`;
  deps.reporter.info(notice);

  if (options.remove === true) {
    const existing = plan.network?.mesh;
    if (existing === undefined) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        "This app has no Tailscale or Headscale mesh network configured in opscrew/plan.yaml. Nothing was changed.",
        { hint: `Configure one first with \`opscrew vpn mesh ${options.provider}${flag}\`.` },
      );
    }
    // Never remove the mesh while public SSH is closed and the mesh is the only private path.
    if (plan.network?.publicSsh === false && isMeshOnlyNetwork(plan.network)) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        "Public SSH is closed and this mesh network is the only private path to your servers, so leaving the mesh would lock you out. Nothing was changed.",
        {
          hint: `Open public SSH first with \`opscrew secure --open-public-ssh${flag}\`, then run \`${command}\` again.`,
        },
      );
    }
    // Never remove the mesh when it is the app's ONLY private network and extra servers or
    // privately published services depend on it (leaving would cut the app off from them).
    if (isMeshOnlyNetwork(plan.network)) {
      const extraServers = (plan.servers ?? []).map((s) => s.name);
      const privatePublished = appServers(plan).flatMap((srv) =>
        serverNetworkInputs(plan, srv, true, { includeUnfilteredMesh: true }).published.map(
          (p) => p.service,
        ),
      );
      if (extraServers.length > 0 || privatePublished.length > 0) {
        const depsSummary = [
          ...(extraServers.length > 0 ? [`extra servers (${extraServers.join(", ")})`] : []),
          ...(privatePublished.length > 0
            ? [`privately published services (${[...new Set(privatePublished)].join(", ")})`]
            : []),
        ].join(" and ");
        throw new OpsCrewError(
          "PHASE_PRECONDITION",
          `This mesh network is the app's only private network and is still needed by ${depsSummary}. Removing it would cut the app off from them. Nothing was changed.`,
          {
            hint:
              extraServers.length > 0
                ? "Move services off the extra servers and remove those servers (or configure a WireGuard network first), then run `--remove` again."
                : "Remove private publishing for those services (or configure a WireGuard network first), then run `--remove` again.",
          },
        );
      }
    }

    const removalServers = [];
    for (const name of appServers(plan)) {
      removalServers.push(await networkServer(deps, plan, name, services));
    }
    const removeSshPort = removalServers[0]?.sshPort ?? 22;

    // Take OpsCrew's managed section back out of the tailnet policy through the same approved write.
    let policyPlanHash: string | undefined;
    let policyApplied = false;
    if (existing.provider === "tailscale") {
      const policyOutcome = await syncTailscaleAclPolicy(deps, plan, {
        mode: "remove",
        sshPort: removeSshPort,
        planOnly: options.planOnly === true,
        command,
        requireCredentials: options.applyPolicy === true,
        services,
      });
      policyPlanHash = policyOutcome.hash;
      policyApplied = policyOutcome.applied;
    }

    let headscaleRemovedPolicy: string | undefined;
    let headscaleRemovedDiff: string[] = [];
    if (existing.provider === "headscale" && existing.appliedPolicy !== undefined) {
      const headscaleHost = removalServers.find(
        (s) => s.facts.tailscale?.headscaleInstalled === true,
      );
      const targetServer =
        headscaleHost ?? (options.applyPolicy === true ? removalServers[0] : undefined);
      if (targetServer !== undefined) {
        const readPolicy = services.readHeadscalePolicy ?? readHeadscalePolicy;
        const existingPolicy = await readPolicy(
          targetServer.remote,
          options.headscalePolicyPath,
          rootAccess(targetServer),
        );
        const removed = removeMeshAclPolicy(existingPolicy, existing.appliedPolicy, {
          previous: existing.appliedPolicy,
        });
        if (removed.changed) {
          headscaleRemovedPolicy = removed.afterJson;
          headscaleRemovedDiff = removed.diffLines;
        }
      }
    }

    const outcomes: HostPlanOutcome[] = [];
    let attachedHeadscaleRemoval = false;
    for (const server of removalServers) {
      const includePolicy =
        headscaleRemovedPolicy !== undefined &&
        !attachedHeadscaleRemoval &&
        (server.facts.tailscale?.headscaleInstalled === true || options.applyPolicy === true);
      if (includePolicy) attachedHeadscaleRemoval = true;
      const hostPlan = tailscaleMeshHostPlan(
        plan,
        server.name,
        server.facts,
        {
          sshPort: server.sshPort,
          remove: true,
          ...(includePolicy ? { headscalePolicy: headscaleRemovedPolicy } : {}),
          ...(includePolicy && options.headscalePolicyPath !== undefined
            ? { headscalePolicyPath: options.headscalePolicyPath }
            : {}),
        },
        command,
      );
      const outcome = await approveAndApplyHostPlan(deps, {
        plan: hostPlan,
        remote: server.remote,
        apply: server.apply,
        verifyLogin: server.verifyLogin,
        title: `Leave ${existing.provider === "headscale" ? "Headscale" : "Tailscale"} mesh on server ${server.name}`,
        ...(includePolicy && headscaleRemovedDiff.length > 0
          ? {
              intro: [
                "Headscale ACL policy diff (removing OpsCrew's managed section; validated with `headscale policy check --file` before applying):",
                ...headscaleRemovedDiff,
              ],
            }
          : {}),
        server: `server ${server.name}`,
        planOf: `server ${server.name}`,
        upToDate: `Server ${server.name} is not connected to the mesh.`,
        command,
        phase: VPN_PHASE,
        ...(options.planOnly === true ? { planOnly: true } : {}),
        secrets: async () => ({}),
      });
      outcomes.push(outcome);
      if (includePolicy && outcome.applied) {
        policyApplied = true;
        policyPlanHash = outcome.hash;
      }
    }
    const { hostPlanHashes, applied } = outcomeSummary(outcomes);
    if (options.planOnly !== true && plan.network !== undefined) {
      if (isMeshOnlyNetwork(plan.network)) {
        const { network: _removedNetwork, ...restPlan } = plan;
        plan = withApprovals(restPlan, outcomes);
      } else {
        const { mesh: _removed, ...restNetwork } = plan.network;
        plan = withApprovals({ ...plan, network: restNetwork }, outcomes);
      }
      await writePlanIfChanged(deps, plan);
    }
    return {
      provider: existing.provider,
      ...(existing.provider === "headscale" ? { controlUrl: existing.controlUrl } : {}),
      tags: existing.tags ?? [defaultMeshServerTag(plan.app.name)],
      operatorTags:
        existing.operatorTag !== undefined
          ? [existing.operatorTag]
          : [defaultMeshOperatorTag(plan.app.name)],
      notice,
      aclPolicy: "",
      joinGuidance: [],
      hostPlanHashes,
      ...(policyPlanHash !== undefined ? { policyPlanHash } : {}),
      ...(policyApplied ? { policyApplied: true } : {}),
      applied,
      removed: true,
    };
  }

  const existingNodes = plan.network?.mesh?.nodes ?? [];
  const existingAppliedPolicy = plan.network?.mesh?.appliedPolicy;
  const { mesh, tags, operatorTags } = validateMeshConfig(
    plan,
    options,
    existingNodes,
    existingAppliedPolicy,
  );
  const serverNames = appServers(plan);
  const inspected = [];
  for (const name of serverNames) {
    inspected.push(await networkServer(deps, plan, name, services));
  }

  // Real alternative beside 018 WireGuard: a fresh app gets mesh-only `plan.network` with ZERO
  // WireGuard range, members, or keys. An app that already has WireGuard keeps its WireGuard
  // network intact and adds `mesh` beside it.
  if (plan.network === undefined) {
    plan = {
      ...plan,
      network: {
        members: [],
        devices: [],
        grants: [],
        publicSsh: true,
        mesh,
      },
    };
  } else {
    plan = { ...plan, network: { ...plan.network, mesh } };
  }

  const sshPort = inspected[0]?.sshPort ?? 22;
  const aclOptions = {
    sshPort,
    ...(options.headscaleAdminUsers !== undefined
      ? { headscaleAdminUsers: options.headscaleAdminUsers }
      : {}),
  };
  const aclPolicy = renderMeshAclPolicy(plan, aclOptions);
  const headscaleConfig =
    mesh.provider === "headscale"
      ? renderHeadscaleConfig({ serverUrl: mesh.controlUrl })
      : undefined;
  const headscaleCompose =
    mesh.provider === "headscale"
      ? renderHeadscaleCompose({ version: HEADSCALE_PINNED_VERSION })
      : undefined;
  const guidanceLines = renderMeshJoinGuidance(mesh).split("\n");

  // Tailscale ACL policy merge/validate/write through Policy API v2 (hash-approved) BEFORE joining
  // servers so the server tags exist in `tagOwners` when `tailscale up --advertise-tags=...` runs.
  let policyPlanHash: string | undefined;
  let policyApplied = false;
  let nextAppliedPolicy: MeshAppliedPolicy | undefined = existingAppliedPolicy;
  if (mesh.provider === "tailscale") {
    const policyOutcome = await syncTailscaleAclPolicy(deps, plan, {
      mode: "merge",
      sshPort,
      planOnly: options.planOnly === true,
      command,
      requireCredentials: options.applyPolicy === true,
      services,
    });
    policyPlanHash = policyOutcome.hash;
    policyApplied = policyOutcome.applied;
    if (policyOutcome.appliedPolicy !== undefined) {
      nextAppliedPolicy = policyOutcome.appliedPolicy;
    }
  }

  // Resolve the reusable, pre-authorised, non-ephemeral tagged auth key at most once, lazily after
  // the user approves the first host plan.
  let cachedAuthKey: string | undefined;
  const resolveAuthKey = async (): Promise<string> => {
    if (cachedAuthKey !== undefined) return cachedAuthKey;
    const raw =
      (await options.readAuthKey?.()) ?? deps.env.OPSCREW_MESH_AUTHKEY ?? deps.env.TS_AUTHKEY;
    const key = raw?.trim();
    if (key === undefined || key === "") {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `Joining ${mesh.provider === "headscale" ? "Headscale" : "Tailscale"} requires a reusable, pre-authorised, non-ephemeral tagged pre-auth key, and none was supplied. Nothing on the server was changed.`,
        {
          hint:
            mesh.provider === "headscale"
              ? `Create one on your Headscale server (\`headscale preauthkeys create --user <user> --reusable --expiration 1h --tags ${tags.join(",")}\`), export OPSCREW_MESH_AUTHKEY, and re-run. Reusable keys work across multiple servers and non-ephemeral keys keep servers online across restarts.`
              : `Create a short-lived reusable, pre-authorised, non-ephemeral tagged auth key (${tags.join(",")}) in Tailscale Admin Console, export OPSCREW_MESH_AUTHKEY (or TS_AUTHKEY), and re-run. Never pass an auth key as a command-line argument.`,
        },
      );
    }
    deps.redactor.addLiteral(key, "tailscale-auth-key");
    cachedAuthKey = key;
    return key;
  };

  // For Headscale, if the server has `headscale` CLI installed (or `--apply-policy` was passed),
  // read the existing policy on the first server, merge OpsCrew's tagged section (preserving all
  // existing user rules, never emitting `autogroup:admin`), and bind it into the host plan.
  let headscaleMergedPolicy: string | undefined;
  let headscaleDesiredPolicy: MeshAclPolicy | undefined;
  let headscalePolicyDiff: string[] = [];
  let headscaleWasEmpty = false;
  let headscaleHadComments = false;
  if (mesh.provider === "headscale") {
    const headscaleHost = inspected.find((s) => s.facts.tailscale?.headscaleInstalled === true);
    const targetServer = headscaleHost ?? (options.applyPolicy === true ? inspected[0] : undefined);
    if (targetServer !== undefined) {
      const readPolicy = services.readHeadscalePolicy ?? readHeadscalePolicy;
      const existingPolicy = await readPolicy(
        targetServer.remote,
        options.headscalePolicyPath,
        rootAccess(targetServer),
      );
      const desired = buildMeshAclPolicy(plan, aclOptions);
      let merged: ReturnType<typeof mergeMeshAclPolicy>;
      try {
        merged = mergeMeshAclPolicy(existingPolicy, desired, {
          serverTags: tags,
          operatorSources: [
            ...(mesh.operatorTag !== undefined ? [mesh.operatorTag] : []),
            "group:opscrew-admins",
          ],
          ...(existingAppliedPolicy !== undefined ? { previous: existingAppliedPolicy } : {}),
        });
      } catch (err) {
        throw new OpsCrewError(
          "PHASE_PRECONDITION",
          err instanceof Error ? err.message : String(err),
          {
            hint: "Resolve the conflict in your Headscale ACL policy, then re-run the command.",
          },
        );
      }
      if (merged.changed) {
        headscaleMergedPolicy = merged.afterJson;
        headscaleDesiredPolicy = merged.written;
        headscalePolicyDiff = merged.diffLines;
        headscaleWasEmpty = merged.wasEmpty;
        headscaleHadComments = merged.hadComments;
      }
    }
  }

  const outcomes: HostPlanOutcome[] = [];
  let attachedHeadscalePolicy = false;
  for (const server of inspected) {
    const includePolicy =
      headscaleMergedPolicy !== undefined &&
      !attachedHeadscalePolicy &&
      (server.facts.tailscale?.headscaleInstalled === true || options.applyPolicy === true);
    if (includePolicy) attachedHeadscalePolicy = true;
    const hostPlan = tailscaleMeshHostPlan(
      plan,
      server.name,
      server.facts,
      {
        sshPort: server.sshPort,
        ...(includePolicy ? { headscalePolicy: headscaleMergedPolicy } : {}),
        ...(includePolicy && options.headscalePolicyPath !== undefined
          ? { headscalePolicyPath: options.headscalePolicyPath }
          : {}),
      },
      command,
    );
    const outcome = await approveAndApplyHostPlan(deps, {
      plan: hostPlan,
      remote: server.remote,
      apply: server.apply,
      verifyLogin: server.verifyLogin,
      title: `Join ${mesh.provider === "headscale" ? "Headscale" : "Tailscale"} mesh on server ${server.name}`,
      ...(includePolicy && headscalePolicyDiff.length > 0
        ? {
            intro: [
              ...(headscaleWasEmpty
                ? [
                    "WARNING: Headscale currently has no ACL policy (allow-all by default). Applying this first policy switches the entire tailnet from allow-all to ONLY the rules shown below.",
                  ]
                : []),
              ...(headscaleHadComments
                ? [
                    "Note: the existing Headscale policy contains HuJSON comments; the diff below shows the exact JSON text that will be written.",
                  ]
                : []),
              "Headscale ACL policy diff (validated with `headscale policy check --file` before applying):",
              ...headscalePolicyDiff,
            ],
          }
        : {}),
      server: `server ${server.name}`,
      planOf: `server ${server.name}`,
      upToDate: `Server ${server.name} is already joined to the mesh.`,
      command,
      phase: VPN_PHASE,
      ...(options.planOnly === true ? { planOnly: true } : {}),
      secrets: async () => {
        const ts = server.facts.tailscale;
        const liveCtrl = (ts?.controlUrl ?? "").trim().replace(/\/+$/, "");
        const expectedCtrl =
          mesh.provider === "headscale" ? mesh.controlUrl.trim().replace(/\/+$/, "") : "";
        const controlMatches =
          mesh.provider === "headscale"
            ? liveCtrl === expectedCtrl
            : liveCtrl === "" || liveCtrl === "https://controlplane.tailscale.com";
        const alreadyJoined =
          ts?.installed &&
          ts.running &&
          ts.backendState === "Running" &&
          ts.hostname === `${plan.app.name}-${server.name}` &&
          tags.every((tag) => ts.tags.includes(tag)) &&
          controlMatches;
        // Switching an already-joined node to --netfilter-mode=off (or refreshing drop-in/ufw)
        // uses `tailscale set` and needs no fresh pre-auth key.
        if (alreadyJoined) return {};
        return { tailscaleAuthKey: await resolveAuthKey() };
      },
    });
    outcomes.push(outcome);
    if (includePolicy && outcome.applied) {
      policyApplied = true;
      policyPlanHash = outcome.hash;
      if (headscaleDesiredPolicy !== undefined) {
        nextAppliedPolicy = headscaleDesiredPolicy;
      }
    }
  }

  const { hostPlanHashes, applied } = outcomeSummary(outcomes);
  if (options.planOnly !== true) {
    // Read each server's tailnet IPv4 (and MagicDNS name) so OpsCrew reaches servers and publishes
    // private services (Portainer, extra-server DBs, monitoring) on their tailnet addresses.
    const readStatus = services.readTailscaleStatus ?? readTailscaleStatus;
    const nodesByName = new Map<string, MeshNode>(existingNodes.map((n) => [n.name, n]));
    for (const server of inspected) {
      const status = await readStatus(server.remote).catch(() => undefined);
      const expectedHostname = `${plan.app.name}-${server.name}`;
      const self = status?.self;
      const matchesIdentity =
        status?.backendState === "Running" &&
        self !== undefined &&
        self.hostname === expectedHostname &&
        tags.every((tag) => self.tags.includes(tag));
      const ipv4 = matchesIdentity ? pickTailnetIpv4(self.tailscaleIps) : undefined;
      if (ipv4 !== undefined) {
        const previousNode = nodesByName.get(server.name);
        // Keep `filtered: true` ONLY if the server already had the tailscale0 filter applied for
        // this exact tailnet IPv4; new joins or IP changes stay unfiltered until provision applies
        // the `network-filter` host plan.
        const stillFiltered = previousNode?.filtered === true && previousNode.address === ipv4;
        nodesByName.set(server.name, {
          name: server.name,
          address: ipv4,
          ...(self?.dnsName !== undefined ? { dnsName: self.dnsName } : {}),
          ...(stillFiltered ? { filtered: true } : {}),
        });
      }
    }
    const nodes = serverNames
      .map((name) => nodesByName.get(name))
      .filter((node): node is MeshNode => node !== undefined);
    const nextMesh: MeshConfig = {
      ...mesh,
      nodes,
      ...(nextAppliedPolicy !== undefined ? { appliedPolicy: nextAppliedPolicy } : {}),
    };
    plan = withApprovals(
      {
        ...plan,
        network: {
          ...(plan.network as NonNullable<DeployPlan["network"]>),
          mesh: nextMesh,
        },
      },
      outcomes,
    );
    await writePlanIfChanged(deps, plan);
  }
  deps.reporter.info(["Operator device setup:", ...guidanceLines.map((l) => `  ${l}`)].join("\n"));

  return {
    provider: mesh.provider,
    ...(mesh.provider === "headscale" ? { controlUrl: mesh.controlUrl } : {}),
    tags,
    operatorTags,
    notice,
    aclPolicy,
    ...(headscaleConfig !== undefined ? { headscaleConfig } : {}),
    ...(headscaleCompose !== undefined ? { headscaleCompose } : {}),
    joinGuidance: guidanceLines,
    hostPlanHashes,
    ...(policyPlanHash !== undefined ? { policyPlanHash } : {}),
    ...(policyApplied ? { policyApplied: true } : {}),
    applied,
  };
}
