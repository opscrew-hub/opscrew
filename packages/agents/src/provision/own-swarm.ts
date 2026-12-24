import { join } from "node:path";
import {
  applySwarmPlan,
  inspectSwarmHost,
  planSwarmDeploy,
  type SwarmHostPlan,
  swarmPlanHash,
} from "@opscrew/connector-ssh-host";
import { OpsCrewError, readTextIfExists, toPosixRelative, writeFileAtomic } from "@opscrew/core";
import { PORTAINER_STACK_VARIABLES, portainerSecretVariables } from "@opscrew/iac-templates";
import type { DeployPlan, Requirements } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import {
  ownSwarmStack,
  ownSwarmStackEnv,
  recordOwnSwarmPin,
  requireOwnSwarmStack,
  resolveOwnSwarmNode,
} from "../own/swarm";
import { assembleAppEnv, randomPassword, readValidJson } from "../shared";
import {
  GeneratedValuesSchema,
  generatedValuesFile,
  registerAppSecrets,
} from "../shared/app-secrets";
import { connectOwnServer } from "../shared/own-server";
import type { ProvisionOptions, ProvisionResult } from "./types";

function swarmPlanFile(deps: Pick<PhaseDeps, "paths">, hash: string): string {
  return join(deps.paths.stateDir, "plans", `swarm-${hash}.json`);
}

async function assembleOwnSwarmValues(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: { registerSecrets: boolean },
): Promise<{
  app: Record<string, string>;
  appNames: string[];
  opscrew: Record<string, string | undefined>;
}> {
  if (plan.target.provider === "own" && plan.target.access === "tunnel") {
    const token = deps.env.CLOUDFLARE_TUNNEL_TOKEN?.trim();
    if (!token) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        "Deploying an own Docker Swarm stack in tunnel mode requires CLOUDFLARE_TUNNEL_TOKEN, because OpsCrew deploys the Swarm stack directly over SSH without provisioning a separate Cloudflare Terraform root.",
        {
          hint: "Export CLOUDFLARE_TUNNEL_TOKEN for your Cloudflare Tunnel and run `opscrew provision` again, or switch to public access in `opscrew interview`.",
        },
      );
    }
  }

  const envFile = deps.env.OPSCREW_APP_ENV_FILE?.trim();
  const dotenvText =
    envFile !== undefined && envFile !== "" ? ((await readTextIfExists(envFile)) ?? "") : "";
  const generatedFile = generatedValuesFile(deps);
  const previous = await readValidJson(generatedFile, GeneratedValuesSchema);
  const environment = await assembleAppEnv({
    plan,
    dotenvText,
    password: () => randomPassword(32),
    ...(previous !== undefined
      ? {
          previous: {
            ...(previous.dbPassword !== undefined ? { dbPassword: previous.dbPassword } : {}),
            ...(previous.env !== undefined ? { env: previous.env } : {}),
            ...(previous.services !== undefined ? { services: previous.services } : {}),
          },
        }
      : {}),
  });
  if (options.registerSecrets) {
    await registerAppSecrets(deps, plan, environment);
  } else {
    for (const [key, value] of Object.entries(environment.values.app)) {
      if (value) deps.redactor.addLiteral(value, key);
    }
  }

  const opscrew: Record<string, string | undefined> = {};
  const { db, services } = environment.values;
  if (db !== undefined) {
    opscrew[PORTAINER_STACK_VARIABLES.dbUser] = db.user;
    opscrew[PORTAINER_STACK_VARIABLES.dbName] = db.name;
  }
  for (const { service, secret, variable } of portainerSecretVariables(plan)) {
    opscrew[variable] = services[service]?.[secret];
  }
  if (plan.target.provider === "own" && plan.target.access === "tunnel") {
    const token = deps.env.CLOUDFLARE_TUNNEL_TOKEN?.trim();
    if (token) deps.redactor.addLiteral(token, "CLOUDFLARE_TUNNEL_TOKEN");
    opscrew[PORTAINER_STACK_VARIABLES.tunnelToken] = token;
  }
  if (!options.registerSecrets) {
    for (const [key, value] of Object.entries(opscrew)) {
      if (value) deps.redactor.addLiteral(value, key);
    }
  }

  return {
    app: environment.values.app,
    appNames: plan.app.env.map((e) => e.name),
    opscrew,
  };
}

function formatSwarmPlanDetails(plan: SwarmHostPlan, multiManagerNote?: string): string {
  const lines = [
    `Swarm stack: ${plan.stackName} (${plan.replacingExisting ? "update existing" : "create"})`,
    `Cluster ID: ${plan.clusterId}`,
    ...(plan.nodeId !== undefined ? [`Data node ID: ${plan.nodeId}`] : []),
    `Stack file: ${plan.stackFilePath}`,
    ...(plan.configFiles.length > 0
      ? [`Config files: ${plan.configFiles.map((c) => c.path).join(", ")}`]
      : []),
    ...(plan.envKeys.length > 0
      ? [`Environment keys (streamed on stdin only): ${plan.envKeys.join(", ")}`]
      : []),
    ...(multiManagerNote !== undefined ? ["", multiManagerNote] : []),
    ...(plan.replacingExisting
      ? [
          "",
          "The stack already runs. Applying this plan deploys it again, also when nothing changed since the last deploy.",
        ]
      : []),
  ];
  return lines.join("\n");
}

/**
 * Provisions an app onto the user's own Docker Swarm manager over SSH (ADR 0045, T7507):
 * - Read-only `inspectSwarmHost` (audited), enforcing active manager + `.opscrew/own-swarm.json`
 *   cluster/node pin (L1: data never moves silently).
 * - Multi-manager Swarms (`managers > 1`) are supported with stateful services pinned by
 *   `node.id == <dataNodeId>` and an explicit advisory.
 * - Validates required environment values (including `CLOUDFLARE_TUNNEL_TOKEN` for tunnel mode)
 *   BEFORE asking for approval, without persisting secrets on `--plan-only`.
 * - `--plan-only` never mutates (even if `--approve` is also passed).
 * - Records `.opscrew/own-swarm.json` once approved and before `applySwarmPlan`, so a partial
 *   apply failure never loses the L1 cluster/node binding.
 * - DNS records and external Cloudflare Tunnels are managed by the user on an own Swarm target.
 */
export async function provisionOwnSwarm(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: ProvisionOptions = {},
  requirements?: Pick<Requirements, "contactEmail">,
): Promise<ProvisionResult> {
  requireOwnSwarmStack(plan);
  const flags = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
  const rerun = `opscrew provision${flags}`;

  deps.reporter.step("Connecting to your Docker Swarm manager over SSH");
  const session = await connectOwnServer(deps, {
    hostKey: options.hostKey,
    services: options.services?.own,
  });

  deps.reporter.step("Inspecting Docker Swarm state (read-only)");
  const facts = await inspectSwarmHost(session.remote);
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: "inspect Docker Swarm manager (read-only)",
    target: "own server",
    decision: "allow",
  });

  const resolved = await resolveOwnSwarmNode(deps.paths, plan, facts, rerun);
  if (resolved.multiManagerNote !== undefined) {
    deps.reporter.info(resolved.multiManagerNote);
  }

  const runtimeCtx = requirements?.contactEmail ? { acmeEmail: requirements.contactEmail } : {};
  const { rendered, configFiles, ports } = ownSwarmStack(plan, runtimeCtx, resolved.dataNodeId);
  const swarmPlan = planSwarmDeploy(facts, {
    app: plan.app.name,
    stackContent: rendered.stack.content,
    configFiles,
    ports,
    ownedByOpsCrew: resolved.pinned,
  });

  if (swarmPlan.findings.length > 0) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew cannot deploy to your Docker Swarm yet: ${swarmPlan.findings.map((f) => f.message).join(" ")}`,
      { hint: swarmPlan.findings.map((f) => f.hint).join(" ") },
    );
  }

  // Validate required env keys (including CLOUDFLARE_TUNNEL_TOKEN) BEFORE saving/approval.
  const dryValues = await assembleOwnSwarmValues(deps, plan, { registerSecrets: false });
  ownSwarmStackEnv(rendered, dryValues);

  const hash = swarmPlanHash(swarmPlan);
  const savedFile = swarmPlanFile(deps, hash);
  await writeFileAtomic(savedFile, `${JSON.stringify(swarmPlan, null, 2)}\n`);

  const details = formatSwarmPlanDetails(swarmPlan, resolved.multiManagerNote);

  // Constitution Principle I: --plan-only NEVER mutates, even if approveHashes is also passed.
  if (options.planOnly === true) {
    deps.reporter.info(
      `${details}\nSaved Swarm host plan (${toPosixRelative(deps.paths.root, savedFile)}). Approve it with \`${rerun} --approve ${hash}\`.`,
    );
    return {
      swarmPlanHash: hash,
      applied: false,
      stackApplied: false,
      outputs: {
        clusterId: resolved.clusterId,
        dataNodeId: resolved.dataNodeId,
        stackName: swarmPlan.stackName,
      },
    };
  }

  // Asked for whatever `--approve` names: the approval handler grants a hash the user gave in a
  // terminal, and an MCP client's user answers a dialog.
  const decision = await deps.approvals.request({
    kind: "host-apply",
    planHash: hash,
    title: `Deploy Docker Swarm stack "${swarmPlan.stackName}" on your own Swarm manager`,
    details,
  });
  if (!decision.approved) {
    throw new OpsCrewError(
      "APPROVAL_REFUSED",
      "Swarm host plan was not approved. Nothing on your Docker Swarm was changed.",
      { hint: `Review the plan and run \`${rerun} --approve ${hash}\` when ready.` },
    );
  }

  const values = await assembleOwnSwarmValues(deps, plan, { registerSecrets: true });
  const env = ownSwarmStackEnv(rendered, values);

  // Record the L1 cluster+node pin immediately after approval and before apply, so even a partial
  // failure preserves ownership and prevents silent data-node drift on retry.
  await recordOwnSwarmPin(deps.paths, {
    clusterId: resolved.clusterId,
    dataNodeId: resolved.dataNodeId,
  });

  deps.reporter.step(`Deploying Swarm stack "${swarmPlan.stackName}"`);
  await applySwarmPlan(session.remote, swarmPlan, {
    approvedHash: hash,
    stackContent: rendered.stack.content,
    configFiles,
    env,
  });
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: `deploy Swarm stack "${swarmPlan.stackName}" (${hash.slice(0, 12)})`,
    target: "own server",
    decision: "allow",
  });

  if (
    plan.dns.domain !== undefined &&
    plan.target.provider === "own" &&
    plan.target.access === "public"
  ) {
    deps.reporter.info(
      `Point DNS for ${plan.dns.domain} to your Swarm manager's public address; OpsCrew deploys the Swarm stack over SSH without modifying external DNS records.`,
    );
  }
  deps.reporter.success(
    `Deployed Swarm stack "${swarmPlan.stackName}" on cluster ${resolved.clusterId} (data pinned to node ${resolved.dataNodeId}).`,
  );

  return {
    swarmPlanHash: hash,
    applied: true,
    stackApplied: true,
    outputs: {
      clusterId: resolved.clusterId,
      dataNodeId: resolved.dataNodeId,
      stackName: swarmPlan.stackName,
    },
  };
}
