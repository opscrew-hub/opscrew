/**
 * `opscrew drift --env <preview>` for previews on the user's own Docker Swarm (feature 113,
 * FR-11314), read-only: the generated files and the recipe against what OpsCrew renders, the
 * wildcard record it set at Cloudflare, the workflow GitHub runs, and what `opscrew provision`
 * installed on the manager against what the plan makes, with what else the Swarm runs now. It makes
 * no key and no value.
 */
import { inspectSwarmHost, inspectSwarmPreviewsHost } from "@opscrew/connector-ssh-host";
import { isUserFacingError, sha256Hex, tfstateFile } from "@opscrew/core";
import { swarmPreviewAppEnv } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { readOwnSwarmPin } from "../own/swarm";
import { previewEnvironment, valuesFile } from "../previews/setup";
import { requirePreviewsOwnSwarm, resolveOwnSwarmPreviewAddress } from "../previews/swarm";
import {
  ownSwarmPreviewDifferences,
  renderOwnSwarmPreviews,
  setsPreviewRecord,
} from "../previews/swarm-setup";
import { previewDeploymentFiles } from "../provision/render";
import { githubCoordinates, hasState, requireGitRepo, setAddressVariables } from "../shared";
import { connectOwnServer, requireOwnServerRecord } from "../shared/own-server";
import { AREA_TITLES, type HostDifference } from "./host";
import {
  compareInfrastructure,
  driftEngine,
  finishDriftReport,
  type InfrastructureComparison,
  inspectState,
} from "./infra";
import { swarmPlaceDifferences } from "./own-swarm";
import type { DriftOptions, DriftReport } from "./types";
import { workflowDrift } from "./workflow";

export async function ownSwarmPreviewsDrift(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: DriftOptions,
): Promise<DriftReport> {
  const services = options.services ?? {};
  const flags = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
  const provision = `opscrew provision${flags}`;
  const notes: string[] = [];

  deps.reporter.step("Connecting to your Docker Swarm manager over SSH");
  const { remote } = await connectOwnServer(deps, {
    hostKey: options.hostKey,
    services: services.own,
  });
  const login = await requireOwnServerRecord(deps.paths);
  const swarm = await inspectSwarmHost(remote);
  const manages = swarm.active && swarm.controlAvailable;
  const facts = manages
    ? await inspectSwarmPreviewsHost(remote, plan.app.name, { sshUser: login.user })
    : undefined;
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: "inspect Docker Swarm previews for drift (read-only)",
    target: "own server",
    decision: "allow",
  });

  deps.reporter.step("Comparing the generated files with what OpsCrew renders from the plan");
  const github = await githubCoordinates(await requireGitRepo(deps), deps.env);
  const files = await previewDeploymentFiles(deps, { services, foreignRecords: "report" });

  const pin = await readOwnSwarmPin(deps.paths);
  const differences = swarmPlaceDifferences(swarm, pin);
  if (pin === undefined) {
    notes.push(
      `OpsCrew's record of your Docker Swarm (.opscrew/own-swarm.json) is not on this computer, so it did not compare the previews' recipe or what is installed on the manager. Run \`opscrew drift${flags}\` on the computer that ran \`${provision}\`.`,
    );
  } else if (facts !== undefined) {
    const env = await previewEnvironment(deps, plan);
    const known = env.encrypted === undefined && env.missing.length === 0;
    if (!known) {
      notes.push(
        `OpsCrew did not compare the previews' values on the manager: this computer doesn't have all of them (${valuesFile(deps)}).`,
      );
    }
    const { recipe } = renderOwnSwarmPreviews(deps, plan, { github, login, pin, env });
    const values = known ? sha256Hex(swarmPreviewAppEnv(env.values)) : undefined;
    for (const detail of ownSwarmPreviewDifferences(facts, recipe, values)) {
      differences.push({
        area: "previews",
        title: AREA_TITLES.previews,
        detail: `${detail} \`${provision}\` puts it back.`,
        restoredByProvision: true,
      });
    }
  }
  if (facts !== undefined) {
    differences.push(...(await neighbours(deps, plan, facts.otherStacks, provision)));
  }

  const record = await wildcardRecord(deps, plan, options, {
    host: login.host,
    provision,
    changedFiles: files.changed,
    notes,
  });
  const workflows = await workflowDrift(deps, plan, services, flags, github);
  return finishDriftReport(deps, plan, {
    drift: record?.compared.drift ?? [],
    pending: record?.compared.pending ?? [],
    files: {
      changed: files.changed,
      created: files.created,
      ...(files.edited === undefined ? {} : { edited: files.edited }),
    },
    foreignDnsRecords: files.foreignDnsRecords ?? [],
    host: { differences },
    ...(workflows === undefined ? {} : { workflows }),
    ...(record === undefined ? {} : { engine: record.engine }),
    provider: "own",
    notes,
  });
}

/** What runs on the Swarm now that may not be beside the previews (ADR 0026). */
async function neighbours(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
  otherStacks: readonly string[],
  provision: string,
): Promise<HostDifference[]> {
  try {
    await requirePreviewsOwnSwarm(deps, plan, otherStacks, provision);
    return [];
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    return [
      {
        area: "server",
        title: "What else runs on the previews' Docker Swarm",
        detail: [error.message.replace(/ Nothing was changed\.$/, ""), error.hint ?? ""]
          .join(" ")
          .trim(),
        restoredByProvision: false,
      },
    ];
  }
}

/**
 * The wildcard record against its code and the plan, when OpsCrew set it: `undefined`, with a note,
 * without a Cloudflare token or this computer's state of it.
 */
async function wildcardRecord(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: DriftOptions,
  input: { host: string; provision: string; changedFiles: readonly string[]; notes: string[] },
): Promise<
  { compared: InfrastructureComparison; engine: NonNullable<DriftReport["engine"]> } | undefined
> {
  const services = options.services ?? {};
  const name = `*.${plan.environment?.previews?.domain}`;
  if (!(await hasState(deps.paths))) {
    input.notes.push(
      `OpsCrew has no record on this computer that it set the DNS record ${name}, so it did not check it: make sure that it points at your Swarm's manager.`,
    );
    return undefined;
  }
  if (!setsPreviewRecord(deps, plan, services)) {
    input.notes.push(
      `OpsCrew did not check the DNS record ${name}: that needs CLOUDFLARE_API_TOKEN.`,
    );
    return undefined;
  }
  const statePath = tfstateFile(deps.paths);
  const stateKind = await inspectState(deps, statePath);
  const { engine, env } = await driftEngine(deps, plan, options, stateKind);
  const compared = await compareInfrastructure(deps, {
    plan,
    engine,
    engineEnv: env,
    statePath,
    mirrored: {},
    changedFiles: input.changedFiles,
    // The manager's address reaches the engine only as TF_VAR_*, as in provision.
    prepare: async () => {
      const { host, provision } = input;
      setAddressVariables(
        env,
        await resolveOwnSwarmPreviewAddress(deps, plan, { services }, host, provision),
      );
    },
  });
  input.notes.push(...compared.notes);
  return { compared, engine: engine.info };
}
