/**
 * `opscrew drift --env <preview>` for previews on a Docker Swarm in the user's Portainer (feature
 * 113, plan.md D7), read-only: the generated files and the recipe against what OpsCrew renders, the
 * Cloudflare Tunnel's root, OpsCrew's shared rules in the zone, the workflow GitHub runs, and the
 * preview gate in Portainer against the one the plan makes, with what else the Swarm runs now. It
 * makes no key, token or value; the gate's values compare by their keyed fingerprints.
 */
import {
  inspectPreviewGate,
  type PreviewGateFacts,
  planPreviewGate,
  previewGateDifferences,
  valueFingerprint,
} from "@opscrew/connector-portainer";
import {
  errorText,
  exists,
  isUserFacingError,
  listText,
  sha256Hex,
  tfstateFile,
} from "@opscrew/core";
import {
  PREVIEW_GATE_VARIABLES,
  type PreviewGatePlan,
  type RenderedPreviewGate,
} from "@opscrew/iac-templates";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { swarmDataNode } from "../portainer/swarm";
import { gateFiles, recordedGate, renderRecordedGate } from "../previews/gate-files";
import { requirePreviewSwarm } from "../previews/gate-neighbours";
import { gateAppValues, requireAdminToken, requireGatePlan } from "../previews/gate-stack";
import { previewEnvironment, valuesFile } from "../previews/setup";
import { setupCloudflare, setupGitHub } from "../provision/credentials";
import {
  ensurePortainerValueKey,
  portainerValueKeyFile,
  REGISTRY_TOKEN_VAR,
  requirePortainerConnection,
  requirePortainerToken,
} from "../provision/portainer";
import { withCloudflareZone } from "../provision/render";
import {
  adapterBlocked,
  diffRenderedFiles,
  gitClient,
  inspectRecordedPortainer,
  stringOutput,
} from "../shared";
import { cloudflareRulesDrift } from "./cloudflare-rules";
import { compareInfrastructure, driftEngine, finishDriftReport, inspectState } from "./infra";
import { appZoneDrift } from "./previews";
import type { DriftOptions, DriftReport, PortainerDifference } from "./types";
import { workflowDrift } from "./workflow";

export async function gatePreviewsDrift(
  deps: PhaseDeps,
  plan: PreviewGatePlan,
  options: DriftOptions,
): Promise<DriftReport> {
  const services = options.services ?? {};
  const statePath = tfstateFile(deps.paths);
  const stateKind = await inspectState(deps, statePath);
  const flags = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
  const provision = `opscrew provision${flags}`;
  const again = `opscrew drift${flags}`;
  const notes: string[] = [];

  deps.reporter.step("Checking your Portainer, Cloudflare and GitHub access");
  const connection = await requirePortainerConnection(deps, plan);
  const token = requirePortainerToken(deps);
  const github = await setupGitHub(deps, gitClient(deps), services);
  const cloudflare = await setupCloudflare(deps, plan, services, { foreignRecords: "report" });
  const rules = await cloudflareRulesDrift(deps, services);
  const zone = await appZoneDrift(deps, plan, services);
  const current = requireGatePlan(withCloudflareZone(plan, cloudflare));

  // Portainer first, through the pinned client: the recipe names the Swarm and its node.
  const valueKey = (await exists(portainerValueKeyFile(deps.paths)))
    ? await ensurePortainerValueKey(deps)
    : undefined;
  const { client, facts } = await inspectRecordedPortainer(deps, {
    plan: current,
    target: current.target,
    connection,
    token,
    client: services.portainer?.client,
    ...(valueKey === undefined ? {} : { valueKey }),
    step: "Inspecting your Portainer (read-only)",
    detail: "drift",
  });
  if (facts.findings.length > 0) {
    throw adapterBlocked({
      cannot: "OpsCrew cannot check your Portainer",
      nothing: "compared nothing there",
      findings: facts.findings.map((finding) => ({
        ...finding,
        message: deps.redactor.redact(finding.message),
      })),
      blocked: [],
      extraHint: `Then run \`${again}\` again.`,
      fallbackHint: `Then run \`${again}\` again.`,
    });
  }
  requireAdminToken(facts, again);
  const dataNodeId = await swarmDataNode(deps.paths, current, facts, provision);
  const swarm = await inspectPreviewGate(client, connection.environmentId, current.app.name);

  deps.reporter.step("Comparing the generated files with what OpsCrew renders from the plan");
  const recorded = await recordedGate(deps, current);
  const rendered = await renderRecordedGate(
    deps,
    { plan: current, repository: `${github.owner}/${github.repo}` },
    { ...recorded, clusterId: swarm.swarmId, dataNodeId },
  );
  const files = await gateFiles(deps, current, {
    github,
    cloudflare,
    recipe: rendered?.repoFiles ?? [],
  });
  const diff = await diffRenderedFiles(deps.paths.root, files, { version: deps.version });
  const changedFiles = diff.changed.map(({ path }) => path);
  const edited = changedFiles.filter((path) => diff.states?.[path] === "edited");

  const { engine, env } = await driftEngine(deps, current, options, stateKind);
  delete env.TF_VAR_portainer_origin;
  const compared = await compareInfrastructure(deps, {
    plan: current,
    engine,
    engineEnv: env,
    statePath,
    mirrored: {},
    changedFiles,
  });
  notes.push(...compared.notes);

  const differences: PortainerDifference[] = await neighbourDifferences(deps, current, {
    facts: swarm,
    connection,
    again: provision,
  });
  if (rendered === undefined) {
    notes.push(
      `OpsCrew did not compare the preview gate or its recipe: the gate's token is on the computer that ran \`${provision}\`, and the gate's stack file is not in the repository.`,
    );
  } else {
    differences.push(
      ...(await gateDifferences(
        deps,
        current,
        {
          facts: swarm,
          rendered,
          valueKey,
          environmentId: connection.environmentId,
          tunnelToken: stringOutput((await compared.outputs()) ?? {}, "tunnel_token"),
          provision,
          again,
        },
        notes,
      )),
    );
  }

  const workflows = await workflowDrift(deps, current, { github: github.api }, flags, {
    owner: github.owner,
    repo: github.repo,
  });
  const cloudflareRules =
    rules === undefined && zone.length === 0 ? undefined : [...(rules ?? []), ...zone];
  return finishDriftReport(deps, plan, {
    drift: compared.drift,
    pending: compared.pending,
    files: {
      changed: changedFiles,
      created: diff.created.map(({ path }) => path),
      ...(edited.length > 0 ? { edited } : {}),
    },
    foreignDnsRecords: cloudflare?.foreignRecords ?? [],
    portainer: {
      environment: facts.environment?.name ?? connection.environmentName,
      differences: differences.map(({ area, title, detail }) => ({
        area,
        title: deps.redactor.redact(title),
        ...(detail === undefined ? {} : { detail: deps.redactor.redact(detail) }),
      })),
    },
    ...(cloudflareRules === undefined ? {} : { cloudflareRules }),
    ...(workflows === undefined ? {} : { workflows }),
    engine: engine.info,
    provider: "portainer",
    notes,
  });
}

/** What runs on the Swarm now that may not be beside the previews (ADR 0026, term 6). */
async function neighbourDifferences(
  deps: Pick<PhaseDeps, "paths">,
  plan: PreviewGatePlan,
  input: Parameters<typeof requirePreviewSwarm>[2],
): Promise<PortainerDifference[]> {
  try {
    await requirePreviewSwarm(deps.paths, plan, input);
    return [];
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    return [
      {
        area: "portainer",
        title: errorText(error).replace(/ Nothing was changed\.$/, ""),
        ...(error.hint === undefined ? {} : { detail: error.hint }),
      },
    ];
  }
}

/**
 * How the gate in Portainer differs from the one the plan makes. A value this computer can't tell
 * compares as Portainer has it, and a note says which.
 */
async function gateDifferences(
  deps: Pick<PhaseDeps, "paths" | "redactor" | "env">,
  plan: PreviewGatePlan,
  input: {
    facts: PreviewGateFacts;
    rendered: RenderedPreviewGate;
    valueKey: Uint8Array | undefined;
    environmentId: number;
    tunnelToken: string | undefined;
    provision: string;
    again: string;
  },
  notes: string[],
): Promise<PortainerDifference[]> {
  const { rendered, valueKey, provision, again } = input;
  const env = await previewEnvironment(deps, plan);
  const packageToken = deps.env[REGISTRY_TOKEN_VAR]?.trim() || undefined;
  if (packageToken !== undefined) deps.redactor.addLiteral(packageToken, REGISTRY_TOKEN_VAR);
  const known: Record<string, string | undefined> = {
    [PREVIEW_GATE_VARIABLES.tunnelToken]: input.tunnelToken,
    [PREVIEW_GATE_VARIABLES.values]:
      env.encrypted === undefined && env.missing.length === 0 ? gateAppValues(env) : undefined,
    [PREVIEW_GATE_VARIABLES.packageToken]: packageToken,
  };
  const { stack } = input.facts;
  // Without the value key Portainer's values have no fingerprints: only their names compare.
  const held =
    stack?.envFingerprints ??
    Object.fromEntries((stack?.envKeys ?? []).map((name) => [name, sha256Hex(name)]));
  const facts: PreviewGateFacts =
    stack === undefined
      ? input.facts
      : { ...input.facts, stack: { ...stack, envFingerprints: held } };
  const unknown = rendered.variables.filter((name) => known[name] === undefined);
  const fingerprints = Object.fromEntries(
    rendered.variables.map((name) => {
      const value = known[name];
      return [
        name,
        valueKey !== undefined && value !== undefined
          ? valueFingerprint(valueKey, name, value)
          : (held[name] ?? sha256Hex(`no ${name}`)),
      ];
    }),
  );
  if (valueKey === undefined) {
    notes.push(
      `OpsCrew compared the names of the gate's values, not the values: its value key for your Portainer is on the computer that ran \`${provision}\`. Run \`${again}\` there to compare them too.`,
    );
  } else if (unknown.length > 0) {
    notes.push(
      `OpsCrew did not compare the gate's ${listText(unknown)}: this computer doesn't have ${unknown.length === 1 ? "that value" : "those values"} (the previews' values are in ${valuesFile(deps)}, the package token in ${REGISTRY_TOKEN_VAR}, the tunnel's in the infrastructure state).`,
    );
  }
  const desired = {
    compose: rendered.stackYaml,
    configs: rendered.configs.map(({ name, sha256 }) => ({ name, sha256 })),
    fingerprints,
  };
  const [change] = planPreviewGate(facts, {
    app: plan.app.name,
    environmentId: input.environmentId,
    others: [],
    ...desired,
  }).changes;
  if (change?.state === "blocked") {
    return [{ area: "stack", title: change.reason ?? change.title }];
  }
  return previewGateDifferences(facts, desired).map((title) => ({
    area: "stack",
    title,
    detail: `\`${provision}\` puts it back as the plan has it, once you approve it with the typed ${plan.app.name}.`,
  }));
}
