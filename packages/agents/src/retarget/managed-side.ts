/**
 * The two sides of a move to AWS, Azure or Google Cloud (feature 104, plan.md decision 10). The old
 * side keeps every file where it is, so whatever reaches it works as before, and the new side has a
 * second set of local files (`moving/`) and an infrastructure folder of its own (`…-moving`) until
 * `--finish`. `opscrew/plan.yaml` is the new side's plan with the move in it, and the move holds the
 * old side's whole plan.
 */
import { mkdir, readFile, rm } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import type {
  ApprovalRequest,
  ManagedCloudConnector,
  ManagedCloudProviderDefinition,
  ManagedCloudProviderId,
} from "@opscrew/contracts";
import {
  exists,
  OpsCrewError,
  type ProjectFiles,
  type ProjectPaths,
  tfstateFile,
  toPosixRelative,
  writeFileAtomic,
} from "@opscrew/core";
import {
  type DeployPlan,
  DeployPlanSchema,
  type DesignOption,
  type Requirements,
  type Retarget,
  readArtifact,
} from "@opscrew/plan-schema";
import { z } from "zod";
import { runAwsDesign, runAwsDestroy, runAwsProvision } from "../aws";
import { loadAwsPlugin, resolveAwsConnector } from "../aws/loader";
import { runAzureDesign, runAzureDestroy, runAzureProvision } from "../azure";
import { loadAzurePlugin, resolveAzureConnector } from "../azure/loader";
import type { PhaseDeps } from "../context";
import { runGcpDesign, runGcpDestroy, runGcpProvision } from "../gcp";
import { loadGcpPlugin, resolveGcpConnector } from "../gcp/loader";
import { appliedProject } from "../gcp/project";
import { managedCloudflareZone } from "../provision/managed-dns";
import { databasePassword } from "../provision/managed-values";
import type { ManagedCloudVariable } from "../provision/publish";
import { chooseEngine, readValidJson, writePlan } from "../shared";
import type { MovedAway } from "../shared/cloud-bucket-life";
import { stateHoldsNothing } from "../shared/infra-state";
import { managedCloudName, managedDatabase, previousOutputs } from "../shared/managed-cloud";
import type { ManagedDnsRecord, ManagedDnsZone } from "../shared/managed-dns";
import { placedEngine } from "../shared/managed-place";
import { databaseAt } from "../snapshot/cloud";
import { movedDatabase } from "./managed-check";
import type { CloudDatabase } from "./managed-copy";
import { TurnSchema } from "./managed-turn";
import { type MoveBase, type MoveSession, moveOf } from "./session";
import { mysqlDumpVolume } from "./sides/mysql";
import { pendingStop } from "./steps";
import { ABORT_COMMAND, RUN_COMMAND } from "./texts";
import type { RetargetOptions, RetargetResult, RetargetServices } from "./types";

/** The folder, in OpsCrew's own ones, of what the new side has until the move is finished. */
const MOVING = "moving";

/** The new side as a step reaches it, with the old side's base: what a stopped app needs to start. */
export interface CloudSide {
  readonly base: MoveBase;
  /** The dependencies whose local files are the new side's. */
  readonly fresh: PhaseDeps;
  /** The new side's plan, without the move. */
  plan: DeployPlan;
  /** The cloud's name, for messages. */
  readonly cloud: string;
}

/** One run of `opscrew retarget` for such a move. */
export interface CloudMove extends CloudSide {
  readonly base: MoveSession;
}

/** The local files of the new side: OpsCrew's own ones of this app in a `moving` folder. */
export function movingPaths(paths: ProjectPaths): ProjectPaths {
  const roots = [paths.projectHomeDir, paths.stateDir];
  const moved = (file: string): string => {
    for (const root of roots) {
      const rel = relative(root, file);
      if (!rel.startsWith("..") && !isAbsolute(rel)) return join(root, MOVING, rel);
    }
    return file;
  };
  const { shared, ...own } = paths.files;
  const files = Object.fromEntries(Object.entries(own).map(([name, file]) => [name, moved(file)]));
  return {
    ...paths,
    stateDir: join(paths.stateDir, MOVING),
    projectHomeDir: join(paths.projectHomeDir, MOVING),
    files: {
      ...(files as unknown as Omit<ProjectFiles, "shared">),
      plan: join(paths.stateDir, MOVING, "plan.yaml"),
      // Every app and environment has the repository's one.
      scanReportJson: paths.files.scanReportJson,
      shared,
    },
  };
}

/** `deps` with the new side's local files. The approvals, the state and the costs stay the app's. */
export const movingDeps = (deps: PhaseDeps): PhaseDeps => ({
  ...deps,
  paths: movingPaths(deps.paths),
});

/** Where the new side's infrastructure files are until the move is finished. */
export const movingDir = (dir: string): string => `${dir}-moving`;

/** Where the new side's deploy workflow waits, outside the repository's files, until it is proposed. */
export function movingWorkflow(paths: ProjectPaths): string {
  return toPosixRelative(paths.root, join(paths.stateDir, MOVING, "deploy.yml"));
}

/** The old side's plan, whole, as the move keeps it. */
export function planOfOldSide(plan: Pick<DeployPlan, "retarget">): DeployPlan {
  const parsed = DeployPlanSchema.safeParse(moveOf({ plan: plan as DeployPlan }).from.plan);
  if (parsed.success && parsed.data.retarget === undefined) return parsed.data;
  throw new OpsCrewError(
    "ARTIFACT_INVALID",
    "The move in opscrew/plan.yaml has no whole plan of the side the app leaves (retarget.from.plan), so OpsCrew can't go on with it. Nothing was changed.",
    {
      hint: "Put opscrew/plan.yaml back as OpsCrew wrote it (from Git), then run the command again.",
    },
  );
}

const SavedRecord = z.strictObject({
  type: z.enum(["A", "AAAA", "CNAME"]),
  name: z.string().min(1),
  content: z.string().min(1),
  proxied: z.boolean(),
  comment: z.string().optional(),
});

const StoppedPart = z.record(z.string(), z.union([z.string(), z.number(), z.boolean()]));

const RecordSchema = z.strictObject({
  /** The move's own start, so that what another move left is never read as this one's. */
  startedAt: z.string(),
  /** The records that send visitors to the app at the cloud, for the switch. */
  held: z
    .array(
      z.strictObject({
        type: z.enum(["A", "AAAA", "CNAME", "TXT", "CAA"]),
        name: z.string().min(1),
        content: z.string().min(1),
        purpose: z.string(),
        hideContent: z.boolean().optional(),
      }),
    )
    .optional(),
  /** The copy made while the old app serves: in the database there, or taken out again. */
  trial: z.enum(["loaded", "cleared"]).optional(),
  /** The domain is bound to the app at Azure, with its certificate. */
  bound: z.boolean().optional(),
  /** The seconds it took. */
  seconds: z.number().nonnegative().optional(),
  /** Which side may run the app, and what the copy is. */
  turn: TurnSchema.optional(),
  /** When each container of the app on the server had started, at the last stop: its own words. */
  serverStarts: z.record(z.string(), z.string()).optional(),
  /** The same of the containers on a server at the cloud, in a move from there. */
  cloudStarts: z.record(z.string(), z.string()).optional(),
  /** The deploy workflow the branch had before, `null` without one. */
  workflow: z.string().nullable().optional(),
  /** The files that the last provision there wrote, as paths in the repository. */
  files: z.array(z.string()).optional(),
  /** The domain's records before the switch. */
  before: z.array(SavedRecord).optional(),
  /** A `--finish` that was declined later lifted the old server's delete protection. */
  unprotected: z.boolean().optional(),
  /** What OpsCrew stopped of the app there, as it was. */
  stopped: z
    .strictObject({
      web: StoppedPart.optional(),
      workers: z.record(z.string(), StoppedPart).optional(),
      jobs: z.record(z.string(), StoppedPart).optional(),
    })
    .optional(),
  /** In a move from a cloud: OpsCrew stopped the app on the new server and hasn't started it since. */
  halted: z.boolean().optional(),
  /** In a move from a cloud: the user typed that the app on the new server, which is silent, is off. */
  serverOff: z.boolean().optional(),
  /** In a move from a cloud: `--abort` may remove the new server: it stops and starts nothing there. */
  removing: z.boolean().optional(),
  /** In a move from a cloud: the workers and cron on the new server wait for the switch. */
  waiting: z.boolean().optional(),
  /** In a move from a cloud: the branch's deploy files that the server's replaced, `null` for none. */
  replaced: z.record(z.string(), z.string().nullable()).optional(),
  /** A deploy left the workers and jobs out while they were stopped: they need one of their own. */
  undeployed: z.boolean().optional(),
  /** On the way back: the domain's records that the old side's infrastructure state had. */
  inState: z.array(z.string()).optional(),
  /** `--finish` may remove the old side: from here on there is no way back. */
  finishing: z.boolean().optional(),
  /** It did, all of it. */
  removed: z.boolean().optional(),
  /** What stays at the cloud then, in sentences for the user. */
  left: z.array(z.string()).optional(),
});
export type CloudMoveRecord = z.infer<typeof RecordSchema>;
export type SavedDnsRecord = z.infer<typeof SavedRecord>;

const recordFile = (side: Pick<CloudSide, "fresh">) => join(side.fresh.paths.stateDir, "move.json");

/** What this computer keeps of the move beside `opscrew/plan.yaml`; no secret is in it. */
export async function readMoveRecord(
  side: Pick<CloudSide, "fresh" | "base">,
): Promise<CloudMoveRecord> {
  const { startedAt } = moveOf(side.base);
  const kept = await readValidJson(recordFile(side), RecordSchema);
  return kept?.startedAt === startedAt ? kept : { startedAt };
}

export async function noteMove(
  side: Pick<CloudSide, "fresh" | "base">,
  change: Partial<CloudMoveRecord>,
): Promise<void> {
  const next = { ...(await readMoveRecord(side)), ...change };
  await mkdir(side.fresh.paths.stateDir, { recursive: true });
  await writeFileAtomic(recordFile(side), `${JSON.stringify(next)}\n`);
}

/** Deletes what the new side keeps on this computer: its generated values and its records. */
export async function forgetMovingFiles(deps: Pick<PhaseDeps, "paths">): Promise<void> {
  for (const root of [deps.paths.stateDir, deps.paths.projectHomeDir]) {
    await rm(join(root, MOVING), { recursive: true, force: true });
  }
}

/** What is deployed from the infrastructure folder `dir`, from its state. */
export const stateIn = (root: string, dir: string): string => join(root, dir, "terraform.tfstate");

/**
 * Stops a new move while the new side of another one is still recorded beside a plan that names no
 * move: a move under way whose `opscrew/plan.yaml` was put back or lost.
 */
export async function requireNoMoveLeft(deps: PhaseDeps, dir: string): Promise<void> {
  const left = movingDir(dir);
  if (!(await exists(stateIn(deps.paths.root, left)))) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${left} still has the infrastructure of an earlier move to a cloud, which opscrew/plan.yaml doesn't name any more. Nothing was changed.`,
    {
      hint: `Put opscrew/plan.yaml back as it was during that move (from Git), then run \`${ABORT_COMMAND}\` to undo it or \`${RUN_COMMAND}\` to go on. If nothing of it is left at that cloud, delete the folder ${left} instead.`,
    },
  );
}

/** Stops a new move back to a server while this computer has the server of another one's. */
export async function requireNoServerLeft(deps: PhaseDeps): Promise<void> {
  const state = tfstateFile(movingPaths(deps.paths));
  if (await stateHoldsNothing(state)) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `This computer still has the new server of an earlier move, which opscrew/plan.yaml doesn't name any more (its state is ${toPosixRelative(deps.paths.root, state)}). Nothing was changed.`,
    {
      hint: `Put opscrew/plan.yaml back as it was during that move (from Git), then run \`${ABORT_COMMAND}\` to undo it or \`${RUN_COMMAND}\` to go on. If nothing of that server is left at its provider, delete that file instead.`,
    },
  );
}

/** Deletes what a move that ended left, when it was cut between its last files. */
export async function clearEndedMove(deps: PhaseDeps, dir: string): Promise<void> {
  await requireNoMoveLeft(deps, dir);
  await forgetMovingFiles(deps);
  await rm(join(deps.paths.root, movingDir(dir)), { recursive: true, force: true });
}

/** Writes `opscrew/plan.yaml`: the new side's plan with the move in it. */
export async function writeRepoPlan(
  deps: PhaseDeps,
  plan: DeployPlan,
  retarget: Retarget,
): Promise<void> {
  const updatedAt = deps.clock.now().toISOString();
  await writePlan(deps, deps.paths.files.plan, { ...plan, updatedAt, retarget });
}

/** The hook by which the old side's session records each step in the new side's plan. */
export const recordIn =
  (deps: PhaseDeps, side: () => Pick<CloudSide, "plan">) => (retarget: Retarget) =>
    writeRepoPlan(deps, side().plan, retarget);

/** Writes the new side's own plan, whose workflow waits outside the repository's files. */
async function writeMovingPlan(side: CloudSide): Promise<DeployPlan> {
  const { base, fresh, plan } = side;
  const workflowPath = movingWorkflow(base.deps.paths);
  const own = { ...plan, cicd: { ...plan.cicd, workflowPath } };
  await mkdir(fresh.paths.stateDir, { recursive: true });
  await mkdir(fresh.paths.projectHomeDir, { recursive: true, mode: 0o700 });
  await writePlan(fresh, fresh.paths.files.plan, own);
  return own;
}

/** Takes over what a provision recorded in the new side's own plan. */
async function readMovingPlan(side: CloudSide): Promise<void> {
  const { workflowPath } = side.plan.cicd;
  const plan = await readArtifact("plan", side.fresh.paths.files.plan);
  side.plan = { ...plan, cicd: { ...plan.cicd, workflowPath } };
}

/** The new side's deploy workflow as its last provision rendered it. */
export async function movingWorkflowText(side: Pick<CloudSide, "base">): Promise<string> {
  const { paths } = side.base.deps;
  try {
    return await readFile(join(paths.root, movingWorkflow(paths)), "utf8");
  } catch (cause) {
    throw notHere(side, cause);
  }
}

/** The stop on a computer that didn't start the move. */
export function notHere(side: Pick<CloudSide, "base">, cause?: unknown): OpsCrewError {
  const { paths } = side.base.deps;
  const folders = [paths.stateDir, paths.projectHomeDir].map((root) => join(root, MOVING));
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    "This computer doesn't have the move's own files (the new side's infrastructure state and its values), so OpsCrew can't go on with the move here. Nothing was changed.",
    {
      hint: `Run \`${side.base.command}\` on the computer that started the move, or copy ${folders.join(" and ")} and ${movingDir("opscrew/infra/<environment>")} from there.`,
      cause,
    },
  );
}

/** What each cloud's phases have in common here. */
interface CloudPhases {
  design(
    deps: PhaseDeps,
    input: {
      requirements: Requirements;
      branch: string;
      appName: string;
      choose: (options: readonly DesignOption[]) => Promise<string>;
    },
  ): Promise<{ plan: DeployPlan; chosen: DesignOption; warnings: readonly string[] }>;
  provision(
    deps: PhaseDeps,
    input: ProvisionInput,
  ): Promise<{
    applyResult?: { outputs: Record<string, unknown> };
    heldDnsRecords?: readonly ManagedDnsRecord[];
    renderedFiles: readonly string[];
    /** Azure's: whether the domain is bound to the app, or the plan that would and waits. */
    domainBound?: boolean;
    bindingPlanHash?: string;
  }>;
  destroy(
    deps: PhaseDeps,
    input: Pick<ProvisionInput, "plan" | "engine"> & {
      readonly backAt: string;
      readonly moved: MovedAway;
    },
  ): Promise<{ recordsLeft: readonly string[] }>;
  plugin(
    deps: PhaseDeps,
  ): Promise<{ plugin: ManagedCloudProviderDefinition; connector: ManagedCloudConnector }>;
  /** Where the app answers, whatever its domain says. */
  endpoint(outputs: Record<string, unknown>): string | undefined;
  /** What the deploy workflow signs in with, by the workflow's input. */
  signIn(outputs: Record<string, unknown>): Partial<Record<ManagedCloudVariable["input"], string>>;
}

const textOf = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;

const given = <K extends string>(values: Record<K, unknown>): Partial<Record<K, string>> =>
  Object.fromEntries(
    Object.entries(values).flatMap(([name, value]) => {
      const text = textOf(value);
      return text === undefined ? [] : [[name, text]];
    }),
  ) as Partial<Record<K, string>>;

interface ProvisionInput {
  readonly plan: DeployPlan;
  readonly engine: Parameters<typeof runAwsProvision>[1]["engine"];
  readonly githubRepo: string;
  readonly holdAddress: boolean;
  readonly cloudflare?: ManagedDnsZone;
  readonly approveHashes?: readonly string[];
  readonly valueServices: RetargetServices;
}

/** The clouds a move goes to, each by its own phases. */
const CLOUDS: Record<ManagedCloudProviderId, CloudPhases> = {
  aws: {
    design: (deps, input) => runAwsDesign(deps, { ...input, preview: true }),
    provision: runAwsProvision,
    destroy: runAwsDestroy,
    plugin: async (deps) => {
      const plugin = await loadAwsPlugin(deps);
      return { plugin, connector: resolveAwsConnector(plugin, deps) };
    },
    endpoint: ({ app_endpoint }) => textOf(app_endpoint),
    signIn: ({ deploy_role_arn }) => given({ roleArnVar: deploy_role_arn }),
  },
  azure: {
    design: (deps, input) => runAzureDesign(deps, { ...input, preview: true }),
    provision: runAzureProvision,
    destroy: runAzureDestroy,
    plugin: async (deps) => {
      const plugin = await loadAzurePlugin(deps);
      return { plugin, connector: resolveAzureConnector(plugin, deps) };
    },
    // The app's own name there, for which Azure has a certificate from the start.
    endpoint: ({ app_fqdn }) => {
      const name = textOf(app_fqdn);
      return name === undefined ? undefined : `https://${name}`;
    },
    signIn: ({ deploy_client_id }) => given({ clientIdVar: deploy_client_id }),
  },
  gcp: {
    design: (deps, input) => runGcpDesign(deps, { ...input, preview: true }),
    provision: runGcpProvision,
    destroy: runGcpDestroy,
    plugin: async (deps) => {
      const plugin = await loadGcpPlugin(deps);
      return { plugin, connector: resolveGcpConnector(plugin, deps) };
    },
    // With the load balancer the service takes no visitor at its own address.
    endpoint: ({ alb_ip, app_endpoint }) => textOf(alb_ip) ?? textOf(app_endpoint),
    signIn: (outputs) =>
      given({
        wifProviderVar: outputs.wif_provider,
        deployServiceAccountVar: outputs.deploy_service_account,
        projectIdVar: appliedProject(outputs),
      }),
  },
};

/** The phases of the cloud `provider`. */
export const cloudPhases = (provider: ManagedCloudProviderId): CloudPhases => CLOUDS[provider];

const providerOf = (plan: Pick<DeployPlan, "target">) =>
  plan.target.provider as ManagedCloudProviderId;

/** The phases of the cloud that `side` is at. */
export const phasesOf = ({ plan }: Pick<CloudSide, "plan">): CloudPhases =>
  cloudPhases(providerOf(plan));

/** The app's infrastructure folder at the new side, as an absolute path. */
const dirOf = ({ base, plan }: CloudSide) => join(base.deps.paths.root, plan.infra.dir);

async function engineOf(side: CloudSide) {
  const { base, fresh, plan } = side;
  const chosen = await chooseEngine(fresh, plan.infra.engine, base.services.engine);
  return placedEngine(fresh, plan, chosen);
}

/** The outputs of the new side's infrastructure; empty before its first apply. */
export async function cloudOutputs(side: CloudSide): Promise<Record<string, unknown>> {
  return previousOutputs(await engineOf(side), dirOf(side), side.fresh.env);
}

/** The app's Cloudflare zone; `undefined` with the DNS elsewhere. */
export const cloudZone = (side: Pick<CloudSide, "fresh" | "plan" | "base">) =>
  managedCloudflareZone(side.fresh, side.plan, side.base.services);

/** What a step gives, or the stop at a plan that a script approves by its hash. */
export type OrStop<T> = { readonly value: T } | { readonly stop: RetargetResult };

/**
 * Runs `phase`, one of a cloud's own, whose plans a script approves one by one: a refused one ends
 * the run with its hash and the command that goes on, as every step of a move does.
 */
export async function orStop<T>(
  session: MoveSession,
  deps: PhaseDeps,
  phase: (deps: PhaseDeps) => Promise<T>,
): Promise<OrStop<T>> {
  const { approvals } = deps;
  let refused: ApprovalRequest | undefined;
  const watched: PhaseDeps["approvals"] = Object.assign(Object.create(approvals), {
    request: async (request: ApprovalRequest) => {
      const record = await approvals.request(request);
      refused = record.approved ? undefined : request;
      if (record.approved && record.planHash === session.approve) session.approve = undefined;
      return record;
    },
  });
  try {
    return { value: await phase({ ...deps, approvals: watched }) };
  } catch (error) {
    const { planHash, confirmPhrase } = refused ?? {};
    if (deps.interactive || planHash === undefined) throw error;
    const flags = confirmPhrase === undefined ? [] : ["--confirm", confirmPhrase];
    return { stop: pendingStop(session, planHash, flags) };
  }
}

/**
 * Makes or updates the infrastructure there, by its own approved plan. The domain keeps leading to
 * the old side: only what proves it to the cloud is written. With `hold` false it already leads there.
 */
export async function provisionCloud(
  move: CloudMove,
  hold = true,
): Promise<OrStop<{ outputs: Record<string, unknown>; domainBound: boolean }>> {
  const { base, fresh } = move;
  const { owner, repo } = base.github;
  const plan = await writeMovingPlan(move);
  const zone = await cloudZone(move);
  const engine = await engineOf(move);
  const made = await orStop(base, fresh, (deps) =>
    phasesOf(move).provision(deps, {
      plan,
      engine,
      githubRepo: `${owner}/${repo}`,
      holdAddress: hold,
      valueServices: base.services,
      ...(zone === undefined ? {} : { cloudflare: zone }),
      ...(base.approve === undefined ? {} : { approveHashes: [base.approve] }),
    }),
  );
  // Also what one that stopped halfway recorded.
  await readMovingPlan(move);
  await writeRepoPlan(base.deps, move.plan, moveOf(base));
  if ("stop" in made) return made;
  const { applyResult, bindingPlanHash, domainBound, heldDnsRecords, renderedFiles } = made.value;
  await noteMove(move, {
    files: renderedFiles.filter((path) => path !== plan.cicd.workflowPath),
    ...(heldDnsRecords === undefined ? {} : { held: [...heldDnsRecords] }),
  });
  if (bindingPlanHash !== undefined) return { stop: pendingStop(base, bindingPlanHash, []) };
  const outputs = applyResult?.outputs ?? (await cloudOutputs(move));
  return { value: { outputs, domainBound: domainBound === true } };
}

/** Deletes the new side's infrastructure, by its own approved plan; the app is `backAt` the old one. */
export async function destroyCloud(
  move: CloudMove,
  backAt: string,
): Promise<OrStop<readonly string[]>> {
  const { base, fresh } = move;
  const plan = await writeMovingPlan(move);
  const engine = await engineOf(move);
  const gone = await orStop(base, fresh, (deps) =>
    phasesOf(move).destroy(deps, {
      plan,
      engine,
      backAt,
      moved: { command: ABORT_COMMAND, keepsBucket: false },
    }),
  );
  return "stop" in gone ? gone : { value: gone.value.recordsLeft };
}

/** The connector's calls a database's move needs, which an older package of the cloud's lacks. */
export function movesData(
  connector: ManagedCloudConnector,
): connector is CloudDatabase["connector"] {
  const { deleteDump, readDatabase, runDataTask, startDumpUpload } = connector;
  return [deleteDump, readDatabase, runDataTask, startDumpUpload].every(
    (call) => call !== undefined,
  );
}

/** The app's database at the cloud; `undefined` for an app without one. */
export async function cloudDatabaseOf(side: CloudSide): Promise<CloudDatabase | undefined> {
  const { base, fresh, plan, cloud } = side;
  const kind = managedDatabase(plan);
  if (kind === undefined) return undefined;
  const moved = movedDatabase(base.plan);
  const outputs = await cloudOutputs(side);
  const password = await databasePassword(fresh);
  if (Object.keys(outputs).length === 0 || password === undefined) throw notHere(side);
  fresh.redactor.addLiteral(password, "app-env");
  const { connector, region, service, instance } = await databaseAt(
    fresh,
    plan,
    await engineOf(side),
  );
  if (!movesData(connector)) throw new Error(`The ${cloud} package can't take a copy.`);
  const { storageGb } = (await connector.readDatabase?.({ region, service, instance })) ?? {};
  if (storageGb === undefined) {
    throw new OpsCrewError(
      "PROVIDER_ERROR",
      `${cloud} didn't say how large the disk of the app's new database is, so OpsCrew copies nothing there. Nothing was changed.`,
      {
        hint: `Check in ${cloud}'s console that the database runs, then run \`${base.command}\` again.`,
      },
    );
  }
  return {
    deps: fresh,
    connector,
    kind: kind.includes("mysql") ? "mysql" : "postgres",
    appName: plan.app.name,
    environment: fresh.paths.environment,
    region,
    outputs,
    password,
    diskGb: storageGb,
    cloud,
    ...(moved === undefined
      ? {}
      : { dumpVolume: mysqlDumpVolume({ app: plan.app.name, service: moved.name }) }),
    sleep: base.services.sleep,
  };
}

/** The name of the cloud `provider`, for messages. */
export const cloudNameOf = (provider: string): string => managedCloudName(provider) ?? provider;

/** The options of a run that continue a move. */
export type CloudRunOptions = Pick<
  RetargetOptions,
  "allowDowntime" | "approvePlanHash" | "dnsSwitched" | "engine" | "services"
>;
