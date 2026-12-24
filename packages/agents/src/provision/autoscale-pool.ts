/**
 * The credential of an app's on-demand pool (feature 100; ADR 0042, amendment of 2026-12-23,
 * points 5 and 13): checking that it reaches the pool and nothing else, putting it on `app`, and
 * checking it again in `opscrew status` and `opscrew drift`.
 *
 * The pool's provider is the one `scaling.pool` names, which need not be the app's. What it needs
 * and how it is checked is its package's (`controllerToken` and `serverPool`).
 */
import {
  AUTOSCALE_V2_CREDENTIAL_DISCLOSURE,
  applyHostPlan,
  planPoolCredential,
  poolCredentialText,
} from "@opscrew/connector-ssh-host";
import {
  CLOUD_PROVIDER_DECLARATIONS,
  type PhaseName,
  type PoolProbeResult,
  type RemoteExec,
  type ServerPoolApi,
} from "@opscrew/contracts";
import { errorText, isUserFacingError, listText, OpsCrewError } from "@opscrew/core";
import type { DeployPlan, Pool } from "@opscrew/plan-schema";
import { cloudProvider } from "@opscrew/providers";
import type { PhaseDeps } from "../context";
import { approveAndApplyHostPlan, type HostAdapterApi, type HostPlanOutcome } from "../shared";
import { readPoolRecord, requireSamePoolApp } from "../shared/pool-record";
import { deployShell } from "../status/certificates";
import { autoscaleConfirmPhrase } from "./autoscale";
import {
  askPoolProgram,
  listedSlots,
  poolSlotsFile,
  strangers,
  strangersError,
} from "./pool-owner";

/** An app's pool, the provider it is at, and the variables that hold its credential. */
export interface PoolAccess {
  provider: ReturnType<typeof cloudProvider>;
  envVars: readonly string[];
  /** The credential from the environment, by variable name; undefined unless all of it is set. */
  credential: Record<string, string> | undefined;
  /** What a controller may do with it. */
  open(credential: Record<string, string>): ServerPoolApi;
}

/** Where a pool is: the plan's, or the one on this computer's record. */
type PoolAt = Pick<Pool, "provider" | "location">;

/**
 * The pool whose credential is on `app`: the one on record until its servers are gone, also when the
 * plan has another or none by now; else the plan's.
 */
async function installedPool(deps: PhaseDeps, plan: DeployPlan): Promise<PoolAt | undefined> {
  const record = await readPoolRecord(deps.paths);
  if (record !== undefined) requireSamePoolApp(record, plan);
  return record ?? plan.scaling?.pool;
}

/** The variables that hold the credential of a pool at `pool`'s provider; none where it has none. */
export function poolTokenVariables(pool: Pick<PoolAt, "provider">): readonly string[] {
  return (
    CLOUD_PROVIDER_DECLARATIONS.find((d) => d.id === pool.provider)?.controllerToken?.envVars ?? []
  );
}

/** Reads the credential of `plan`'s app for `pool`; undefined without a pool OpsCrew can create for. */
export function poolAccess(
  deps: PhaseDeps,
  plan: DeployPlan,
  pool: PoolAt | undefined,
): PoolAccess | undefined {
  if (pool === undefined) return undefined;
  const envVars = poolTokenVariables(pool);
  const provider = cloudProvider(pool.provider);
  const { serverPool } = provider;
  if (envVars.length === 0 || serverPool === undefined) return undefined;
  const values = envVars.map((name) => [name, deps.env[name]?.trim() ?? ""] as const);
  for (const [name, value] of values) if (value !== "") deps.redactor.addLiteral(value, name);
  return {
    provider,
    envVars,
    credential: values.every(([, value]) => value !== "") ? Object.fromEntries(values) : undefined,
    open: (credentials) =>
      serverPool({
        credentials,
        app: plan.app.name,
        environment: plan.environment?.name ?? "prod",
        location: pool.location,
        fetch: deps.fetch,
        redactor: deps.redactor,
      }),
  };
}

/** Asks the provider whether the credential reaches the pool alone, and records the answer. */
export async function probePool(
  deps: PhaseDeps,
  { provider }: PoolAccess,
  pool: ServerPoolApi,
): Promise<PoolProbeResult> {
  const own = provider.credentials.envVars.map((name) => [name, deps.env[name]] as const);
  const result = await pool.probe(Object.fromEntries(own));
  await deps.audit.append({
    kind: "provider-call",
    actor: "opscrew",
    action: "check that the on-demand pool's credential reaches the pool alone (read-only)",
    target: provider.id,
    decision: result.ok ? "allow" : "deny",
  });
  return result;
}

export interface PoolCredentialOptions {
  command: string;
  phase: PhaseName;
  /** The shell of `app` (default: the recorded deploy login's). */
  remote?: RemoteExec | undefined;
  /** The pool's calls (tests; default the provider's). */
  pool?: ServerPoolApi | undefined;
  /** The host adapter (tests; default the real one). */
  apply?: HostAdapterApi["apply"] | undefined;
  verifyLogin?: (() => Promise<boolean>) | undefined;
}

/**
 * Stops when the new credential is another project's: it lists none of the servers the program on `app`
 * has, which it would take for gone while they exist and cost money, or it lists servers that the
 * program never made, which it would take for its own and delete.
 * @throws OpsCrewError `PHASE_PRECONDITION`.
 */
export async function requireListsServers(
  deps: Pick<PhaseDeps, "paths" | "redactor">,
  plan: DeployPlan,
  access: PoolAccess,
  pool: ServerPoolApi,
  remote: RemoteExec,
  command: string,
): Promise<void> {
  const { provider, envVars } = access;
  const unchanged = "The token on app wasn't changed.";
  // The list first: what the program makes meanwhile is in its record by then.
  const { resources } = await pool.list();
  const program = await askPoolProgram(remote, plan.app.name).catch((error: unknown) => {
    if (!isUserFacingError(error)) throw error;
    const why = deps.redactor.redact(error.message).replace(/\.$/, "");
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `OpsCrew couldn't ask app which servers on demand it has, and without that it can't tell whether the new token is one for their project: ${why}. ${unchanged}`,
      { hint: `Run \`${command}\` again once app answers over SSH.`, cause: error },
    );
  });
  const known = listedSlots(program);
  const listed = new Set(resources.map((resource) => encodeURIComponent(resource.id)));
  if (known.length > 0 && !known.some(({ id }) => id !== undefined && listed.has(id))) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The new token lists none of ${plan.app.name}'s servers on demand (${listText(known.map((slot) => slot.name))}), so it isn't one for their project at ${provider.displayName}. With it OpsCrew would take them for deleted while they cost money. ${unchanged}`,
      {
        hint: `Create the token in the project that has these servers, set ${listText(envVars)} to it, and run \`${command}\` again. If you deleted them at ${provider.displayName} yourself, first remove ${poolSlotsFile(plan.app.name)} on app: the program there makes it again from the provider's list.`,
      },
    );
  }
  const record = await readPoolRecord(deps.paths);
  const others = strangers(resources, { program, record, provider: provider.id });
  if (others.length > 0) throw strangersError({ plan, access, others, command, unchanged });
}

/**
 * `opscrew rotate controller-token`: checks the new credential in the environment, then replaces
 * the one on `app` through a host plan approved by hash.
 */
export async function rotateAutoscaleControllerToken(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: PoolCredentialOptions,
): Promise<HostPlanOutcome> {
  const access = poolAccess(deps, plan, await installedPool(deps, plan));
  if (access === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${plan.app.name} has no pool of servers on demand, so it has no controller token.`,
    );
  }
  const { provider, envVars, credential } = access;
  if (credential === undefined) {
    throw new OpsCrewError(
      "CREDENTIALS_MISSING",
      `The new token of ${plan.app.name}'s on-demand pool is missing.`,
      {
        hint: `Create one at ${provider.consoleUrl} that reaches this app's pool alone, set ${listText(envVars)}, and run \`${options.command}\` again.`,
      },
    );
  }
  const pool = options.pool ?? access.open(credential);
  const result = await probePool(deps, access, pool);
  if (!result.ok) {
    throw new OpsCrewError("PHASE_PRECONDITION", deps.redactor.redact(result.reason), {
      hint: `Set ${listText(envVars)} to a token that reaches this app's pool alone, then run \`${options.command}\` again.`,
    });
  }

  const remote = options.remote ?? (await deployShell(deps, plan));
  if (remote === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew has no recorded SSH connection to "app" for "${plan.app.name}". Run \`opscrew provision\` from this computer first.`,
    );
  }
  await requireListsServers(deps, plan, access, pool, remote, options.command);
  const text = poolCredentialText(credential);
  return approveAndApplyHostPlan(deps, {
    plan: planPoolCredential({ app: plan.app.name, credential: text }),
    remote,
    apply: options.apply ?? applyHostPlan,
    verifyLogin: options.verifyLogin ?? (async () => true),
    title: `Replace the controller token of "${plan.app.name}"'s on-demand pool`,
    server: "app",
    planOf: "app",
    upToDate: `The controller token of "${plan.app.name}" on app is this one already.`,
    command: options.command,
    phase: options.phase,
    confirmPhrase: autoscaleConfirmPhrase(plan),
    intro: [
      `${provider.displayName} was asked, without changing anything: the new token reaches this app's pool alone.`,
      AUTOSCALE_V2_CREDENTIAL_DISCLOSURE,
    ],
    secrets: async () => ({ controllerToken: text }),
    applying: `Replacing the pool's controller token for "${plan.app.name}" on app`,
  });
}

/** What checking a pool's credential again found. */
export type PoolTokenReprobeResult =
  | { status: "ok" }
  | { status: "failed" | "error"; detail: string }
  | { status: "skipped"; reason: string };

/**
 * Checks the pool's credential again, for `opscrew status` and `opscrew drift`: something may have
 * been added to its project since. Undefined without a pool. A provider that can't be asked is a
 * result, not an error.
 */
export async function reprobeAutoscalePoolToken(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: Pick<PoolCredentialOptions, "pool"> = {},
): Promise<PoolTokenReprobeResult | undefined> {
  let access: PoolAccess | undefined;
  try {
    access = poolAccess(deps, plan, await installedPool(deps, plan));
  } catch (error) {
    // A damaged record: said, not thrown, like a provider that can't be asked.
    if (!isUserFacingError(error)) throw error;
    return { status: "error", detail: deps.redactor.redact(errorText(error)) };
  }
  if (access === undefined) return undefined;
  const { provider, envVars, credential } = access;
  if (credential === undefined) {
    return {
      status: "skipped",
      reason: `OpsCrew did not check that the on-demand pool's token reaches the pool alone: set ${listText(envVars)} on this computer for that.`,
    };
  }
  try {
    const result = await probePool(deps, access, options.pool ?? access.open(credential));
    return result.ok
      ? { status: "ok" }
      : { status: "failed", detail: deps.redactor.redact(result.reason) };
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    return {
      status: "error",
      detail: deps.redactor.redact(
        `OpsCrew could not check the on-demand pool's token at ${provider.displayName}: ${errorText(error)}`,
      ),
    };
  }
}
