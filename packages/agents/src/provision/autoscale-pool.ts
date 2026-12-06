/**
 * Provisioning, token isolation probing, rotation, and teardown for on-demand autoscaling cloud
 * pools (Feature 058 Wave B, ADR 0042 Amendment — Version 2 on-demand cloud pool, #194).
 *
 * Security invariants (Constitution I, III & IV):
 * - Runs `connector.probeControllerToken(...)` read-only BEFORE any host plan is approved,
 *   refusing if the token matches OpsCrew's provisioning token or sees ANY resource outside this
 *   app's pool (`managed-by=opscrew, opscrew-pool=<app>`).
 * - Generates a dedicated pool-only OpenTofu state passphrase (`pool-state.passphrase`) stored in
 *   local `0600` `.opscrew/pool-secrets.json` (never shared with the main root passphrase) and
 *   pre-assigned static WireGuard X25519 keypairs for every slot in `statelessCopies`.
 * - Delivers controller token, passphrase, and WireGuard keys strictly on stdin via `applyHostPlan`.
 * - Supports `rotateAutoscaleControllerToken` (`opscrew rotate controller-token`, ADR 0042 D5)
 *   and `destroyCloudAutoscalePool` (destroys the pool root on `app` before `app` is torn down).
 */
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { join } from "node:path";
import {
  AUTOSCALE_V2_CREDENTIAL_DISCLOSURE,
  applyHostPlan,
  planAutoscalePool,
} from "@opscrew/connector-ssh-host";
import {
  CLOUD_PROVIDER_DECLARATIONS,
  type CloudProviderId,
  type ControllerTokenProbeResult,
  type PhaseName,
  type RemoteExec,
  type VpsConnector,
} from "@opscrew/contracts";
import {
  errorText,
  isUserFacingError,
  OpsCrewError,
  sha256Hex,
  writeFileAtomic,
} from "@opscrew/core";
import {
  type PoolStaticMeshPeer,
  poolStaticMeshPeers,
  renderPoolInfraRoot,
} from "@opscrew/iac-templates";
import { type DeployPlan, isCloudProvider } from "@opscrew/plan-schema";
import { cloudProvider } from "@opscrew/providers";
import { z } from "zod";
import type { PhaseDeps } from "../context";
import { approveAndApplyHostPlan, type HostAdapterApi, type HostPlanOutcome } from "../shared";
import { readValidJson } from "../shared/files";
import { deployShell } from "../status/certificates";
import { autoscaleConfirmPhrase } from "./autoscale";

const PoolSecretsFileSchema = z.strictObject({
  passphrase: z.string().min(32),
  wgKeys: z.record(
    z.string().min(1),
    z.strictObject({
      ip: z.string().min(1),
      publicKey: z.string().min(1),
      privateKey: z.string().min(1),
    }),
  ),
});
type PoolSecretsFile = z.infer<typeof PoolSecretsFileSchema>;

function poolSecretsPath(deps: Pick<PhaseDeps, "paths">): string {
  return join(deps.paths.projectHomeDir, "pool_secrets.json");
}

function generateWireguardKeypair(): { publicKey: string; privateKey: string } {
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  // Raw 32-byte X25519 keys are the trailing 32 bytes of SPKI / PKCS8 DER encodings.
  const pubDer = publicKey.export({ type: "spki", format: "der" });
  const privDer = privateKey.export({ type: "pkcs8", format: "der" });
  return {
    publicKey: pubDer.subarray(pubDer.length - 32).toString("base64"),
    privateKey: privDer.subarray(privDer.length - 32).toString("base64"),
  };
}

async function ensurePoolSecrets(
  deps: Pick<PhaseDeps, "paths" | "redactor">,
  peers: readonly PoolStaticMeshPeer[],
): Promise<{
  passphrase: string;
  wgKeysJson: string;
  publicPeers: Array<{ copy: string; wgIp: string; publicKey: string }>;
}> {
  const file = poolSecretsPath(deps);
  const existing = await readValidJson(file, PoolSecretsFileSchema);
  const passphrase = existing?.passphrase ?? randomBytes(32).toString("hex");
  deps.redactor.addLiteral(passphrase, "pool-state-passphrase");

  const wgKeys: PoolSecretsFile["wgKeys"] = { ...(existing?.wgKeys ?? {}) };
  let changed = existing === undefined;
  for (const peer of peers) {
    const kept = wgKeys[peer.copy];
    if (kept === undefined || kept.ip !== peer.wgIp) {
      const pair = generateWireguardKeypair();
      wgKeys[peer.copy] = {
        ip: peer.wgIp,
        publicKey: pair.publicKey,
        privateKey: pair.privateKey,
      };
      changed = true;
    }
    const entry = wgKeys[peer.copy];
    if (entry !== undefined) {
      deps.redactor.addLiteral(entry.privateKey, `pool-wg-key-${peer.copy}`);
    }
  }

  if (changed) {
    await writeFileAtomic(file, `${JSON.stringify({ passphrase, wgKeys }, null, 2)}\n`, {
      mode: 0o600,
    });
  }

  const tfKeys = Object.fromEntries(
    peers.map((p) => {
      const entry = wgKeys[p.copy];
      if (entry === undefined) throw new OpsCrewError("INTERNAL", `Missing WG key for ${p.copy}.`);
      return [p.copy, { ip: entry.ip, private_key: entry.privateKey }];
    }),
  );
  const publicPeers = peers.map((p) => {
    const entry = wgKeys[p.copy];
    if (entry === undefined) throw new OpsCrewError("INTERNAL", `Missing WG key for ${p.copy}.`);
    return { copy: p.copy, wgIp: entry.ip, publicKey: entry.publicKey };
  });
  return { passphrase, wgKeysJson: JSON.stringify(tfKeys), publicPeers };
}

function resolvePoolCapability(plan: DeployPlan) {
  const policy = plan.scaling?.autoscale;
  if (policy === undefined || policy.poolMode !== "on-demand") {
    throw new OpsCrewError(
      "INVALID_INPUT",
      'Plan does not configure an on-demand cloud pool (scaling.autoscale.poolMode: "on-demand").',
    );
  }
  if (!isCloudProvider(plan.target.provider)) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `On-demand cloud pools require a cloud server provider (not ${plan.target.provider}).`,
    );
  }
  const providerId: CloudProviderId = plan.target.provider;
  const decl = CLOUD_PROVIDER_DECLARATIONS.find((p) => p.id === providerId);
  if (decl?.controllerToken === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Provider "${providerId}" does not declare a scoped controllerToken capability for on-demand cloud pools (ADR 0042 D5).`,
      { hint: 'Use poolMode: "kept" on this provider instead.' },
    );
  }
  const def = cloudProvider(providerId);
  const providerTokenEnv = def.credentials.envVars[0];
  if (providerTokenEnv === undefined) {
    throw new OpsCrewError(
      "INTERNAL",
      `Provider "${providerId}" declares no credential environment variable.`,
    );
  }
  return { policy, providerId, decl: decl.controllerToken, def, providerTokenEnv };
}

export interface AutoscalePoolProvisionOptions {
  remote: RemoteExec;
  command: string;
  phase: PhaseName;
  primaryWgIp?: string | undefined;
  /** Optional connector override for unit tests. */
  connector?: VpsConnector | undefined;
  /** Optional host-plan apply override for unit tests. */
  apply?: HostAdapterApi["apply"] | undefined;
  verifyLogin?: (() => Promise<boolean>) | undefined;
}

/**
 * Probes the candidate pool controller token (read-only), generates dedicated pool state passphrase
 * and static WireGuard keys, renders the vendored OpenTofu pool root, and installs everything on
 * `app` through a SHA-256 hash-approved `autoscale-pool` host plan (ADR 0042 v2).
 */
export async function applyCloudAutoscalePool(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: AutoscalePoolProvisionOptions,
): Promise<{
  outcome: HostPlanOutcome;
  probe: ControllerTokenProbeResult;
  publicPeers: Array<{ copy: string; wgIp: string; publicKey: string }>;
}> {
  const { policy, providerId, decl, def, providerTokenEnv } = resolvePoolCapability(plan);
  const token = deps.env[decl.envVar]?.trim();
  if (!token) {
    throw new OpsCrewError(
      "CREDENTIALS_MISSING",
      `${decl.envVar} is missing: on-demand cloud pool autoscaling needs a dedicated project-scoped controller token holding only "${plan.app.name}"'s pool.`,
      {
        hint: `Create a dedicated project at ${def.consoleUrl} holding only this app's pool, issue a Read & Write token for that project, export ${decl.envVar}=..., and run \`${options.command}\` again.`,
      },
    );
  }
  deps.redactor.addLiteral(token, decl.envVar);

  const peers = poolStaticMeshPeers(plan.app.name, policy.statelessCopies);
  const connector =
    options.connector ??
    def.connector({
      env: deps.env,
      fetch: deps.fetch,
      redactor: deps.redactor,
    });
  if (typeof connector.probeControllerToken !== "function") {
    throw new OpsCrewError(
      "INTERNAL",
      `Provider "${providerId}" connector does not implement probeControllerToken.`,
    );
  }

  const provisioningToken = deps.env[providerTokenEnv]?.trim();
  if (provisioningToken !== undefined && provisioningToken !== "") {
    deps.redactor.addLiteral(provisioningToken, providerTokenEnv);
  }
  const probe = await connector.probeControllerToken({
    token,
    provisioningToken,
    app: plan.app.name,
    poolServerNames: peers.map((p) => p.serverName),
  });
  if (!probe.ok) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      deps.redactor.redact(
        probe.reason ??
          `Controller token isolation probe failed for "${plan.app.name}" on ${def.displayName}.`,
      ),
      {
        hint: `Create a dedicated empty project at ${def.consoleUrl} for "${plan.app.name}"'s autoscaling pool, export its token in ${decl.envVar}, and run \`${options.command}\` again.`,
      },
    );
  }

  const { passphrase, wgKeysJson, publicPeers } = await ensurePoolSecrets(deps, peers);
  const target = plan.target;
  const location =
    "location" in target && typeof target.location === "string" ? target.location : "";
  const serverType =
    "serverType" in target && typeof target.serverType === "string" ? target.serverType : "";
  const renderedFiles = renderPoolInfraRoot({
    app: plan.app.name,
    environment: plan.environment?.name ?? "prod",
    provider: providerId,
    location,
    serverType,
    statelessCopies: policy.statelessCopies,
    primaryWgIp: options.primaryWgIp ?? "10.88.0.1",
  });
  const poolFiles = Object.fromEntries(renderedFiles.map((f) => [f.path, f.content]));

  const hostPlan = planAutoscalePool({
    app: plan.app.name,
    providerTokenEnv,
    allowedCopies: policy.statelessCopies,
    controllerTokenSha256: sha256Hex(token),
    poolPassphraseSha256: sha256Hex(passphrase),
    poolWgKeysSha256: sha256Hex(wgKeysJson),
    poolFiles,
    allowDestroy: policy.allowScaleInRemoval === true,
  });

  const confirmPhrase = autoscaleConfirmPhrase(plan);
  const outcome = await approveAndApplyHostPlan(deps, {
    plan: hostPlan,
    remote: options.remote,
    apply: options.apply ?? applyHostPlan,
    verifyLogin: options.verifyLogin ?? (async () => true),
    title: `Install on-demand cloud pool OpenTofu root and scoped token for "${plan.app.name}"`,
    server: "app",
    planOf: "app",
    upToDate: `On-demand cloud pool for "${plan.app.name}" on app is already up to date.`,
    command: options.command,
    phase: options.phase,
    allowDestroy: policy.allowScaleInRemoval === true,
    confirmPhrase,
    intro: [
      AUTOSCALE_V2_CREDENTIAL_DISCLOSURE,
      `Pool copy slots (static WireGuard peers): ${publicPeers.map((p) => `${p.copy} (${p.wgIp})`).join(", ")}.`,
      `Controller token verified read-only by probeControllerToken against ${def.displayName} (0 foreign resources).`,
    ],
    secrets: async () => ({
      controllerToken: token,
      poolStatePassphrase: passphrase,
      poolWireguardKeys: wgKeysJson,
    }),
    applying: `Installing on-demand cloud pool for "${plan.app.name}" on app`,
  });

  return { outcome, probe, publicPeers };
}

/**
 * Implements `opscrew rotate controller-token` (ADR 0042 D5): runs `probeControllerToken` on the
 * replacement token before replacing root-owned `/etc/opscrew/controllers/<app>/controller-token`
 * via a hash-approved host plan.
 */
export async function rotateAutoscaleControllerToken(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: Omit<AutoscalePoolProvisionOptions, "remote"> & {
    remote?: RemoteExec | undefined;
    newToken?: string | undefined;
  },
): Promise<{ outcome: HostPlanOutcome; probe: ControllerTokenProbeResult }> {
  const { policy, providerId, decl, def, providerTokenEnv } = resolvePoolCapability(plan);
  const token = (options.newToken ?? deps.env[decl.envVar])?.trim();
  if (!token) {
    throw new OpsCrewError(
      "CREDENTIALS_MISSING",
      `${decl.envVar} is missing: set the replacement project-scoped controller token before rotating.`,
      { hint: `Export ${decl.envVar}=... and run \`${options.command}\` again.` },
    );
  }
  deps.redactor.addLiteral(token, decl.envVar);

  const peers = poolStaticMeshPeers(plan.app.name, policy.statelessCopies);
  const connector =
    options.connector ??
    def.connector({
      env: deps.env,
      fetch: deps.fetch,
      redactor: deps.redactor,
    });
  if (typeof connector.probeControllerToken !== "function") {
    throw new OpsCrewError(
      "INTERNAL",
      `Provider "${providerId}" connector does not implement probeControllerToken.`,
    );
  }
  const provisioningToken = deps.env[providerTokenEnv]?.trim();
  const probe = await connector.probeControllerToken({
    token,
    provisioningToken,
    app: plan.app.name,
    poolServerNames: peers.map((p) => p.serverName),
  });
  if (!probe.ok) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      deps.redactor.redact(
        probe.reason ??
          `Replacement controller token failed isolation probe for "${plan.app.name}".`,
      ),
      {
        hint: `Issue a token strictly for "${plan.app.name}"'s dedicated pool project, then run \`${options.command}\` again.`,
      },
    );
  }

  const remote = options.remote ?? (await deployShell(deps, plan));
  if (remote === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew has no recorded SSH connection to "app" for "${plan.app.name}". Run \`opscrew provision\` from this computer first.`,
    );
  }

  const hostPlan = planAutoscalePool({
    app: plan.app.name,
    rotateTokenOnly: true,
    controllerTokenSha256: sha256Hex(token),
  });
  const outcome = await approveAndApplyHostPlan(deps, {
    plan: hostPlan,
    remote,
    apply: options.apply ?? applyHostPlan,
    verifyLogin: options.verifyLogin ?? (async () => true),
    title: `Rotate on-demand cloud pool controller token for "${plan.app.name}"`,
    server: "app",
    planOf: "app",
    upToDate: `Controller token for "${plan.app.name}" on app is already installed.`,
    command: options.command,
    phase: options.phase,
    confirmPhrase: autoscaleConfirmPhrase(plan),
    intro: [
      `Replacement token verified read-only by probeControllerToken against ${def.displayName} (0 foreign resources).`,
      AUTOSCALE_V2_CREDENTIAL_DISCLOSURE,
    ],
    secrets: async () => ({ controllerToken: token }),
    applying: `Rotating pool controller token for "${plan.app.name}" on app`,
  });
  return { outcome, probe };
}

/**
 * Destroys any active on-demand cloud pool servers on `app` and removes the root-only pool secrets
 * and OpenTofu root before `opscrew destroy` tears down `app` (ADR 0042 D3 v2).
 */
export async function destroyCloudAutoscalePool(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: Pick<
    AutoscalePoolProvisionOptions,
    "remote" | "command" | "phase" | "apply" | "verifyLogin"
  >,
): Promise<HostPlanOutcome> {
  const { providerTokenEnv } = resolvePoolCapability(plan);
  const hostPlan = planAutoscalePool({
    app: plan.app.name,
    providerTokenEnv,
    remove: true,
  });
  return approveAndApplyHostPlan(deps, {
    plan: hostPlan,
    remote: options.remote,
    apply: options.apply ?? applyHostPlan,
    verifyLogin: options.verifyLogin ?? (async () => true),
    title: `Destroy on-demand cloud pool and remove controller pool secrets for "${plan.app.name}"`,
    server: "app",
    planOf: "app",
    upToDate: `On-demand cloud pool for "${plan.app.name}" is already removed.`,
    command: options.command,
    phase: options.phase,
    allowDestroy: true,
    confirmPhrase: autoscaleConfirmPhrase(plan),
    intro: [
      `Destroys all active on-demand pool servers managed by "${plan.app.name}"'s OpenTofu pool root before tearing down app, then removes root-only pool secrets.`,
    ],
    secrets: async () => ({}),
    applying: `Destroying on-demand cloud pool for "${plan.app.name}"`,
  });
}

/** Read-only outcome of re-probing an on-demand pool's controller token in `status` or `drift`. */
export type PoolTokenReprobeResult =
  | { status: "ok"; envVar: string; probe: ControllerTokenProbeResult }
  | { status: "failed"; envVar: string; probe: ControllerTokenProbeResult; detail: string }
  | { status: "skipped"; envVar: string; reason: string }
  | { status: "error"; envVar: string; detail: string };

/**
 * Re-runs the provider's read-only `probeControllerToken` check for an on-demand autoscaling pool
 * (ADR 0042 D5), used by `opscrew status` and `opscrew drift` so resources added to the pool's
 * project after provisioning are detected and surfaced as alerts/findings.
 *
 * Returns `undefined` when the plan does not configure an on-demand pool on a cloud provider that
 * declares `controllerToken`. Never throws on user-facing provider/credential errors.
 */
export async function reprobeAutoscalePoolToken(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: { connector?: VpsConnector | undefined } = {},
): Promise<PoolTokenReprobeResult | undefined> {
  const policy = plan.scaling?.autoscale;
  if (policy === undefined || policy.poolMode !== "on-demand") return undefined;
  if (!isCloudProvider(plan.target.provider)) return undefined;
  const providerId: CloudProviderId = plan.target.provider;
  const decl = CLOUD_PROVIDER_DECLARATIONS.find((p) => p.id === providerId)?.controllerToken;
  if (decl === undefined) return undefined;
  const def = cloudProvider(providerId);
  const providerTokenEnv = def.credentials.envVars[0];

  const token = deps.env[decl.envVar]?.trim();
  if (!token) {
    return {
      status: "skipped",
      envVar: decl.envVar,
      reason: `${decl.envVar} is not set on this computer; skipped read-only pool controller token isolation check.`,
    };
  }
  deps.redactor.addLiteral(token, decl.envVar);
  const provisioningToken =
    providerTokenEnv !== undefined ? deps.env[providerTokenEnv]?.trim() : undefined;
  if (provisioningToken !== undefined && provisioningToken !== "") {
    deps.redactor.addLiteral(provisioningToken, providerTokenEnv as string);
  }

  const peers = poolStaticMeshPeers(plan.app.name, policy.statelessCopies);
  const connector =
    options.connector ??
    def.connector({
      env: deps.env,
      fetch: deps.fetch,
      redactor: deps.redactor,
    });
  if (typeof connector.probeControllerToken !== "function") {
    return {
      status: "skipped",
      envVar: decl.envVar,
      reason: `Provider "${providerId}" connector does not implement probeControllerToken.`,
    };
  }

  try {
    const probe = await connector.probeControllerToken({
      token,
      provisioningToken,
      app: plan.app.name,
      poolServerNames: peers.map((p) => p.serverName),
    });
    await deps.audit.append({
      kind: "provider-call",
      actor: "opscrew",
      action: "re-probe on-demand pool controller token isolation (read-only)",
      target: providerId,
      decision: probe.ok ? "allow" : "deny",
    });
    if (!probe.ok) {
      return {
        status: "failed",
        envVar: decl.envVar,
        probe,
        detail: deps.redactor.redact(
          probe.reason ??
            `Controller token isolation probe failed for "${plan.app.name}" on ${def.displayName}.`,
        ),
      };
    }
    return { status: "ok", envVar: decl.envVar, probe };
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    return {
      status: "error",
      envVar: decl.envVar,
      detail: deps.redactor.redact(
        `Could not re-probe ${decl.envVar} on ${def.displayName}: ${errorText(error)}`,
      ),
    };
  }
}
