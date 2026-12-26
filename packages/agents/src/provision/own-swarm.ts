import { isAbsolute, join } from "node:path";
import {
  applySwarmPlan,
  inspectSwarmHost,
  planSwarmDeploy,
  type SwarmHostPlan,
  swarmPlanHash,
  swarmServiceEnv,
} from "@opscrew/connector-ssh-host";
import { OpsCrewError, readTextIfExists, toPosixRelative, writeFileAtomic } from "@opscrew/core";
import {
  PORTAINER_STACK_VARIABLES,
  portainerSecretVariables,
  secretVariables,
} from "@opscrew/iac-templates";
import type { DeployPlan, Requirements } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import {
  ownSwarmStack,
  ownSwarmStackEnv,
  recordOwnSwarmPin,
  requireOwnSwarmStack,
  resolveOwnSwarmNode,
  runningStackValues,
} from "../own/swarm";
import { assembleAppEnv, type GeneratedValues, randomPassword, readValidJson } from "../shared";
import {
  changeGenerated,
  GeneratedValuesSchema,
  generatedValuesFile,
  registerAppSecrets,
  withLeftPasswords,
} from "../shared/app-secrets";
import { checkDockerFor32Bit, readDockerVersion } from "../shared/docker-32bit";
import { connectOwnServer } from "../shared/own-server";
import { readAppValues } from "../values/record";
import { type GeneratedValue, keptGeneratedValues, requireSameValues } from "./known-values";
import type { ProvisionOptions, ProvisionResult } from "./types";

function swarmPlanFile(deps: Pick<PhaseDeps, "paths">, hash: string): string {
  return join(deps.paths.stateDir, "plans", `swarm-${hash}.json`);
}

async function assembleOwnSwarmValues(
  deps: PhaseDeps,
  plan: DeployPlan,
  /** The generated values the app runs with that this computer keeps none of. */
  running: GeneratedValues,
): Promise<{
  app: Record<string, string>;
  appNames: string[];
  opscrew: Record<string, string | undefined>;
  /** What is kept on this computer for the next deploy. */
  generated: GeneratedValues;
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
    envFile !== undefined && envFile !== ""
      ? ((await readTextIfExists(isAbsolute(envFile) ? envFile : join(deps.paths.root, envFile))) ??
        "")
      : "";
  const generatedFile = generatedValuesFile(deps);
  const previous = await readValidJson(generatedFile, GeneratedValuesSchema);
  // The app's record has a generated value that a values file gave where the app ran before; the
  // user's own come from the values file alone here, and one that lacks some still stops.
  const recorded = await readAppValues(deps);
  const generatedOnes = new Set(
    plan.app.env.filter(({ source }) => source === "generated").map(({ name }) => name),
  );
  const kept = Object.fromEntries(
    Object.entries({ ...recorded?.app, ...recorded?.build }).filter(([name]) =>
      generatedOnes.has(name),
    ),
  );
  const environment = await assembleAppEnv({
    plan,
    dotenvText,
    password: () => randomPassword(32),
    kept,
    previous: {
      ...running,
      ...(previous?.dbPassword !== undefined ? { dbPassword: previous.dbPassword } : {}),
      env: { ...running.env, ...previous?.env },
      services: Object.fromEntries(
        [
          ...new Set([
            ...Object.keys(running.services ?? {}),
            ...Object.keys(previous?.services ?? {}),
          ]),
        ].map((name) => [name, { ...running.services?.[name], ...previous?.services?.[name] }]),
      ),
    },
  });
  await registerAppSecrets(deps, plan, environment);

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
  return {
    app: environment.values.app,
    appNames: plan.app.env.map((e) => e.name),
    opscrew,
    generated: environment.generated,
  };
}

/**
 * The generated values the running stack has and `generated_values.json` here doesn't: an earlier
 * OpsCrew kept none, and this may be another computer (#580). They win over the record of the app's
 * values, which is from where the app ran before. Stops, or asks in a terminal, when the stack
 * has another value than this computer, or when nothing says what it has.
 */
export async function valuesOfRunningStack(
  deps: PhaseDeps,
  plan: DeployPlan,
  input: {
    /** The values of the stack's variables that its services run with. */
    running: ReadonlyMap<string, string>;
    /** The environment of each service the stack runs, by its name in the plan. */
    services: ReadonlyMap<string, ReadonlyMap<string, string>>;
    again: string;
    planOnly: boolean;
  },
): Promise<GeneratedValues> {
  const { running, services } = input;
  const variables = portainerSecretVariables(plan);
  const nameOf = ({ variable, service, secret }: GeneratedValue) =>
    variable ??
    variables.find((one) => one.service === service && one.secret === secret)?.variable ??
    "";
  const keptOf = await keptGeneratedValues(deps, plan, { recorded: false });
  const adopted: GeneratedValues = {};
  for (const { name, source } of plan.app.env) {
    const value = running.get(name);
    if (source !== "generated" || value === undefined) continue;
    if (keptOf({ variable: name }) === undefined) adopted.env = { ...adopted.env, [name]: value };
  }
  for (const { service, secret, variable } of variables) {
    const value = running.get(variable);
    if (value === undefined || keptOf({ service, secret }) !== undefined) continue;
    if (variable === PORTAINER_STACK_VARIABLES.dbPassword) adopted.dbPassword = value;
    else {
      adopted.services = {
        ...adopted.services,
        [service]: { ...adopted.services?.[service], [secret]: value },
      };
    }
  }
  await requireSameValues(deps, plan, {
    again: input.again,
    planOnly: input.planOnly,
    where: "on your Docker Swarm",
    fileInTerminal: true,
    copied: false,
    seen: (one) => {
      const [value, kept] = [running.get(nameOf(one)), keptOf(one)];
      // Taken over from the stack, or compared with it.
      if (value !== undefined) return kept === undefined || value === kept ? "same" : "other";
      // Nothing says what runs.
      if (services.size === 0) return "there";
      const service = plan.services.find(({ name }) => name === one.service);
      const text = (service === undefined ? [] : secretVariables(plan, service))
        .filter(({ secret }) => secret === one.secret)
        .map(({ variable }) => services.get(one.service ?? "")?.get(variable))
        .find((has) => has);
      // New in the plan: its service, or the login it turns on.
      if (text === undefined) return "none";
      // In a form OpsCrew doesn't write.
      if (kept === undefined) return "there";
      return text.includes(kept) ? "same" : "other";
    },
  });
  return adopted;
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

  checkDockerFor32Bit(
    (text) => deps.reporter.warn(text),
    plan,
    await readDockerVersion(session.remote),
    { where: "Your Docker Swarm manager", command: rerun },
  );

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
    ...(plan.app.single === true ? { singleWeb: true } : {}),
  });

  if (swarmPlan.findings.length > 0) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew cannot deploy to your Docker Swarm yet: ${swarmPlan.findings.map((f) => f.message).join(" ")}`,
      { hint: swarmPlan.findings.map((f) => f.hint).join(" ") },
    );
  }

  // Required env keys (including CLOUDFLARE_TUNNEL_TOKEN) are validated BEFORE saving/approval, and
  // a stack that runs keeps its values.
  let running: GeneratedValues = {};
  if (swarmPlan.replacingExisting) {
    const { stackName } = swarmPlan;
    const services = await swarmServiceEnv(session.remote, stackName);
    running = await valuesOfRunningStack(deps, plan, {
      running: runningStackValues(rendered, stackName, services),
      services: new Map(
        [...services].map(([name, env]) => [name.slice(stackName.length + 1), env]),
      ),
      again: rerun,
      planOnly: options.planOnly === true,
    });
  }
  const values = await assembleOwnSwarmValues(deps, plan, running);
  const env = ownSwarmStackEnv(rendered, values);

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

  // The next deploy sends the same values, also after an apply that is cut (#580).
  await changeGenerated(deps, (kept) => ({
    ...kept,
    ...withLeftPasswords(values.generated, kept),
  }));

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
