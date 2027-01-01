/**
 * The credential of an app's on-demand pool (feature 100; ADR 0042, amendment of 2026-12-23,
 * points 5 and 13): checking that it reaches the pool and nothing else, putting it on `app`, and
 * checking it again in `opscrew status` and `opscrew drift`.
 *
 * The pool's provider is the one `scaling.pool` names, which need not be the app's. What it needs
 * and how it is checked is its package's (`controllerToken` and `serverPool`).
 */
import { posix } from "node:path";
import {
  applyHostPlan,
  POOL_SLOTS_FILE,
  planPoolCredential,
  poolCredentialDisclosure,
  poolCredentialText,
  poolDropInPath,
  poolRecipePath,
} from "@opscrew/connector-ssh-host";
import {
  CLOUD_PROVIDER_DECLARATIONS,
  type PhaseName,
  type PoolProbeResult,
  type RemoteExec,
  type ServerPoolApi,
} from "@opscrew/contracts";
import {
  PoolIdSchema,
  type PoolSlotRecord,
  type PoolSlotState,
  parsePoolSlots,
} from "@opscrew/controllers";
import { errorText, isUserFacingError, listText, OpsCrewError } from "@opscrew/core";
import { IMAGES } from "@opscrew/iac-templates";
import type { DeployPlan, Pool } from "@opscrew/plan-schema";
import { cloudProvider } from "@opscrew/providers";
import { z } from "zod";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { approveAndApplyHostPlan, type HostAdapterApi, type HostPlanOutcome } from "../shared";
import { poolIdOf, requireSamePoolId } from "../shared/pool-id";
import { aPoolPlace, poolPlace } from "../shared/pool-place";
import { type PoolPlace, readPoolRecord, requireSamePoolApp } from "../shared/pool-record";
import { sections } from "../shared/server-output";
import { deployShell } from "../status/certificates";
import { autoscaleConfirmPhrase } from "./autoscale";
import type { ProvisionServices } from "./types";

/** An app's pool, the provider it is at, and the variables that hold its credential. */
export interface PoolAccess {
  provider: ReturnType<typeof cloudProvider>;
  envVars: readonly string[];
  /** The credential from the environment, by variable name; undefined unless all of it is set. */
  credential: Record<string, string> | undefined;
  /** What a controller may do with it, for the pool with this id. */
  open(credential: Record<string, string>, poolId: string): ServerPoolApi;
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
    open: (credentials, poolId) =>
      serverPool({
        credentials,
        app: plan.app.name,
        environment: plan.environment?.name ?? "prod",
        poolId,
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
  /** Opens the pool (tests; default the provider's calls). */
  pool?: ProvisionServices["serverPool"] | undefined;
  /** The host adapter (tests; default the real one). */
  apply?: HostAdapterApi["apply"] | undefined;
  verifyLogin?: (() => Promise<boolean>) | undefined;
}

const MARK = "==opscrew-pool:";

/** The program for servers on demand, as `app` has it. */
export interface PoolProgram {
  /** The pool's own id in its recipe. */
  poolId: string;
  /** Where it makes its servers, and their names. */
  place: PoolPlace;
  /** Its record of them; undefined while there is no whole one. */
  slots: readonly PoolSlotRecord[] | undefined;
}

/** What {@link askPoolProgram} needs of the recipe on `app` (`pool.json`). */
const PlaceSchema = z.object({
  poolId: PoolIdSchema,
  provider: z.string(),
  location: z.string(),
  slots: z.array(z.object({ name: z.string() })),
});

/** The program's record on `app`. */
function poolSlotsFile(app: string): string {
  return `${posix.dirname(poolRecipePath(app))}/${POOL_SLOTS_FILE}`;
}

/**
 * Asks `app` for its program, without changing anything; undefined without one.
 * @throws OpsCrewError `COMMAND_FAILED` with nothing but the reason, for the caller's own message.
 */
export async function askPoolProgram(
  remote: RemoteExec,
  app: string,
): Promise<PoolProgram | undefined> {
  const command = [
    `echo '${MARK}program'`,
    `if [ -e '${poolDropInPath(app)}' ]; then echo yes; fi`,
    `echo '${MARK}recipe'`,
    `cat '${poolRecipePath(app)}' 2>/dev/null`,
    "echo",
    `echo '${MARK}slots'`,
    `cat '${poolSlotsFile(app)}' 2>/dev/null`,
    "echo",
    `echo '${MARK}end'`,
  ].join("; ");
  const result = await remote.run(command, { timeoutMs: 30_000 });
  const read = sections(result.stdout, MARK);
  if (result.exitCode !== 0 || !read.has("end")) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      result.stderr.trim().split(/\r?\n/).at(-1)?.slice(0, 300) || "its answer was cut off",
    );
  }
  if (read.get("program")?.[0] !== "yes") return undefined;
  let recipe: unknown;
  try {
    recipe = JSON.parse((read.get("recipe") ?? []).join("\n"));
  } catch {
    return undefined;
  }
  const at = PlaceSchema.safeParse(recipe).data;
  if (at === undefined) return undefined;
  const { poolId, provider, location, slots } = at;
  return {
    poolId,
    place: { provider, location, names: slots.map((slot) => slot.name) },
    slots: parsePoolSlots(`${(read.get("slots") ?? []).join("\n")}\n`)?.slots,
  };
}

/** {@link askPoolProgram} before a new credential goes to `app`. */
export async function askBeforeToken(
  deps: Pick<PhaseDeps, "redactor">,
  plan: DeployPlan,
  { provider }: Pick<PoolAccess, "provider">,
  remote: RemoteExec,
  command: string,
): Promise<PoolProgram | undefined> {
  try {
    return await askPoolProgram(remote, plan.app.name);
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    const why = deps.redactor.redact(error.message).replace(/\.$/, "");
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `OpsCrew couldn't ask app which servers on demand it has, and without that it can't tell whether the new token is one for their ${poolPlace(provider.id)}: ${why}. The token on app wasn't changed.`,
      { hint: `Run \`${command}\` again once app answers over SSH.`, cause: error },
    );
  }
}

/** The states of a slot whose server the program saw in the provider's list. */
const LISTED: readonly PoolSlotState[] = [
  "making",
  "ready",
  "spare",
  "down",
  "leaving",
  "deleting",
];

/**
 * Stops when the new credential lists none of the servers that `program` on `app` has: it is another
 * project's, and with it the program would take them for gone while they exist and cost money.
 * @throws OpsCrewError `PHASE_PRECONDITION`.
 */
export async function requireListsServers(
  plan: DeployPlan,
  { provider, envVars }: PoolAccess,
  pool: ServerPoolApi,
  program: PoolProgram | undefined,
  command: string,
): Promise<void> {
  // Without a whole record there is nothing to compare: the program starts again from the list.
  const known = (program?.slots ?? []).filter(
    ({ state, id }) => id !== undefined && LISTED.includes(state),
  );
  if (known.length === 0) return;
  const { resources } = await pool.list();
  const listed = new Set(resources.map((resource) => encodeURIComponent(resource.id)));
  if (known.some(({ id }) => id !== undefined && listed.has(id))) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `The new token lists none of ${plan.app.name}'s servers on demand (${listText(known.map((slot) => slot.name))}), so it isn't one for their ${poolPlace(provider.id)} at ${provider.displayName}. With it OpsCrew would take them for deleted while they cost money. The token on app wasn't changed.`,
    {
      hint: `Create the token in the ${poolPlace(provider.id)} that has these servers, set ${listText(envVars)} to it, and run \`${command}\` again. If you deleted them at ${provider.displayName} yourself, first remove ${poolSlotsFile(plan.app.name)} on app: the program there makes it again from the provider's list.`,
    },
  );
}

/** What to do when the project of a pool's credential has more than the pool. */
export function outsidePoolHint(
  plan: DeployPlan,
  { provider, envVars }: PoolAccess,
  command: string,
): string {
  const app = plan.app.name;
  return `Set ${listText(envVars)} to a token that reaches the servers on demand of ${app} alone, then run \`${command}\` again. Servers of an earlier setup of ${app} whose id is lost cost money: delete them yourself, with their addresses, at ${provider.displayName} (${provider.consoleUrl}). Another app with the same name and environment needs ${aPoolPlace(provider.id)} of its own there.`;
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
  const remote = options.remote ?? (await deployShell(deps, plan));
  if (remote === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew has no recorded SSH connection to "app" for "${plan.app.name}". Run \`opscrew provision\` from this computer first.`,
    );
  }
  const { command } = options;
  const program = await askBeforeToken(deps, plan, access, remote, command);
  const poolId = await poolIdOf(deps, { plan, onApp: program?.poolId, command });
  const pool = options.pool?.(poolId) ?? access.open(credential, poolId);
  const result = await probePool(deps, access, pool);
  if (!result.ok) {
    throw new OpsCrewError("PHASE_PRECONDITION", deps.redactor.redact(result.reason), {
      hint: outsidePoolHint(plan, access, command),
    });
  }
  await requireListsServers(plan, access, pool, program, command);
  const text = poolCredentialText(credential);
  return approveAndApplyHostPlan(deps, {
    plan: planPoolCredential({ app: plan.app.name, credential: text }),
    remote,
    // Root owns the file, and the deploy login becomes root only through Docker.
    apply: (shell, hostPlan, opts) =>
      (options.apply ?? applyHostPlan)(shell, hostPlan, {
        ...opts,
        rootImage: IMAGES.caddy.ref,
      }),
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
      poolCredentialDisclosure(poolPlace(provider.id)),
    ],
    secrets: async () => ({ controllerToken: text }),
    applying: `Replacing the pool's controller token for "${plan.app.name}" on app`,
  });
}

/** What checking a pool's credential again found. `place`: what holds the pool alone there. */
export type PoolTokenReprobeResult =
  | { status: "ok"; place: string }
  | { status: "failed"; detail: string; place: string }
  | { status: "error"; detail: string }
  | { status: "skipped"; reason: string };

/**
 * Checks the pool's credential again, for `opscrew status` and `opscrew drift`: something may have
 * been added to its project since. Undefined without a pool. A provider that can't be asked is a
 * result, not an error. `poolId`: the pool's own id in the recipe on `app`, where the caller read it.
 */
export async function reprobeAutoscalePoolToken(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: Pick<PoolCredentialOptions, "pool"> & { poolId?: string | undefined } = {},
): Promise<PoolTokenReprobeResult | undefined> {
  let access: PoolAccess | undefined;
  let poolId: string | undefined;
  let provision = "opscrew provision";
  try {
    access = poolAccess(deps, plan, await installedPool(deps, plan));
    if (access === undefined) return undefined;
    const { root, environment, app } = deps.paths;
    provision += await commandFlags(root, environment, app);
    const record = await readPoolRecord(deps.paths);
    requireSamePoolId(deps, record, { plan, onApp: options.poolId, command: provision });
    poolId = record?.poolId ?? options.poolId;
  } catch (error) {
    // A damaged record, or one of another pool: said, not thrown, like a provider that can't be asked.
    if (!isUserFacingError(error)) throw error;
    return { status: "error", detail: deps.redactor.redact(errorText(error)) };
  }
  const { provider, envVars, credential } = access;
  if (credential === undefined) {
    return {
      status: "skipped",
      reason: `OpsCrew did not check that the on-demand pool's token reaches the pool alone: set ${listText(envVars)} on this computer for that.`,
    };
  }
  if (poolId === undefined) {
    return {
      status: "skipped",
      reason: `OpsCrew did not check that the on-demand pool's token reaches the pool alone: this computer doesn't know the pool's id. \`${provision}\` here takes it from app, or makes it with the pool.`,
    };
  }
  try {
    const pool = options.pool?.(poolId) ?? access.open(credential, poolId);
    const result = await probePool(deps, access, pool);
    const place = poolPlace(provider.id);
    return result.ok
      ? { status: "ok", place }
      : { status: "failed", detail: deps.redactor.redact(result.reason), place };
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
