/**
 * The two sides of a move from AWS, Azure or Google Cloud to a server (feature 104, plan.md decision
 * 10), the other way round of `managed-side.ts`. The cloud keeps every file where it is until
 * `--finish`, its infrastructure state included, and the new server has a second set of local files
 * (`moving/`) and an infrastructure folder of its own (`…-moving`). `opscrew/plan.yaml` is the
 * server's plan with the move in it, which holds the cloud's whole plan: so every step of an
 * ordinary move that makes, deploys to or checks the new server works on it as it is.
 */
import { join } from "node:path";
import type { ManagedCloudConnector } from "@opscrew/contracts";
import { exists, OpsCrewError } from "@opscrew/core";
import {
  type DeployPlan,
  isManagedCloudProvider,
  isManagedCloudTarget,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { databasePassword } from "../provision/managed-values";
import { infrastructureOutputs } from "../shared";
import type { ManagedDatabaseAt } from "../shared/managed-cloud";
import { olderPackage, restoredDatabase } from "../snapshot/cloud";
import { cloudKind } from "./managed-back-check";
import type { CloudDatabase } from "./managed-copy";
import {
  cloudNameOf,
  movesData,
  movingDeps,
  notHere,
  planOfOldSide,
  readMoveRecord,
} from "./managed-side";
import { loadMoveServers } from "./servers";
import { type MoveBase, type MoveSession, openSession, readDeployKey } from "./session";
import { cloudProviders, sideWords } from "./sides";
import type { RetargetOptions, RetargetServices } from "./types";

/** The two sides of such a move as a step reaches them. */
export interface BackSide {
  /** The new server's: its plan, its local files and its address. */
  readonly base: MoveBase;
  /** {@link base}'s own dependencies, whose local files are the new server's. */
  readonly fresh: PhaseDeps;
  /** The dependencies whose local files are the cloud's. */
  readonly deps: PhaseDeps;
  /** The cloud's plan, whole. */
  readonly old: DeployPlan;
  /** The cloud's name, for messages. */
  readonly cloud: string;
}

/** One run of `opscrew retarget` for such a move. */
export interface BackMove extends BackSide {
  readonly base: MoveSession;
}

/** The new server, in words. */
export const newWords = ({ base }: Pick<BackSide, "base">) => sideWords(base.plan.target, "new");

/** True for a plan in the middle of a move from a managed cloud to a server. */
export const inBackMove = (plan: Pick<DeployPlan, "retarget" | "target">): boolean =>
  plan.retarget?.from.plan !== undefined &&
  isManagedCloudProvider(plan.retarget.from.target.provider) &&
  !isManagedCloudTarget(plan.target);

/** `deps` with the new server's local files, whose plan is the repository's own. */
export function backDeps(deps: PhaseDeps): PhaseDeps {
  const moving = movingDeps(deps);
  const { paths } = moving;
  const files = { ...paths.files, plan: deps.paths.files.plan };
  return { ...moving, paths: { ...paths, files } };
}

/** For `opscrew status`: what a server that the user gave up during such a move may still do. */
export async function givenUpServer(
  deps: PhaseDeps,
  plan: DeployPlan,
): Promise<string | undefined> {
  if (!inBackMove(plan)) return undefined;
  const base = { plan } as MoveBase;
  const { serverOff } = await readMoveRecord({ base, fresh: backDeps(deps) });
  if (serverOff !== true) return undefined;
  return `You confirmed that the app on ${newWords({ base })} is off. If that server comes back, stop the app there at once, or delete the server.`;
}

/** The recorded move's two sides, before any sign-in but the server's own key is looked at. */
export async function recordedBack(
  deps: PhaseDeps,
  plan: DeployPlan,
  input: { command: string } & Pick<RetargetOptions, "services" | "engine">,
): Promise<BackSide> {
  const { command, services = {}, engine } = input;
  const old = planOfOldSide(plan);
  const fresh = backDeps(deps);
  // Another computer has no record of the move.
  if (!(await exists(join(fresh.paths.stateDir, "move.json")))) {
    throw notHere({ base: { deps, plan, services, command } as MoveBase });
  }
  const outputs = () =>
    infrastructureOutputs(fresh, plan, {
      ...(services.engine === undefined ? {} : { engine: services.engine }),
      ...(engine === undefined ? {} : { preference: engine }),
    });
  const base: MoveBase = {
    deps: fresh,
    plan,
    services,
    command,
    deployKey: await readDeployKey(fresh, command),
    servers: await loadMoveServers(fresh, plan, command, outputs, { oldServerOptional: true }),
  };
  return { base, fresh, deps, old, cloud: cloudNameOf(old.target.provider) };
}

/** Opens the session of a recorded move: the new server's sign-ins checked and its engine ready. */
export async function openBack(
  side: BackSide,
  options: Pick<RetargetOptions, "engine" | "approvePlanHash">,
): Promise<BackMove> {
  const { base, fresh } = side;
  const { plan, services, servers, command } = base;
  const session = await openSession(fresh, plan, {
    command,
    services,
    servers,
    providers: cloudProviders({ plan }),
    ...(options.engine === undefined ? {} : { engine: options.engine }),
    ...(options.approvePlanHash === undefined ? {} : { approvePlanHash: options.approvePlanHash }),
  });
  return { ...side, base: session };
}

/** The app at its cloud: the connector, where it runs and what its infrastructure put out. */
export async function atCloud({ deps, old, base }: BackSide): Promise<{
  connector: ManagedCloudConnector;
  region: string;
  at: ManagedDatabaseAt;
  outputs: Readonly<Record<string, unknown>>;
}> {
  const cloud = restoredDatabase(deps, old, base.services.engine);
  const at = await cloud.database();
  const outputs = await cloud.outputs();
  return { connector: at.connector, region: at.region, at, outputs };
}

/** The app's database at its cloud, as a move from there reads it. */
export interface OldDatabase extends CloudDatabase {
  readonly connector: CloudDatabase["connector"] &
    Required<Pick<ManagedCloudConnector, "openDump" | "readDatabase">>;
}

const givesData = (connector: ManagedCloudConnector): connector is OldDatabase["connector"] =>
  movesData(connector) && connector.openDump !== undefined && connector.readDatabase !== undefined;

/** The app's database at the cloud `old` runs on; `undefined` for an app without one. */
export async function oldDatabase(
  deps: PhaseDeps,
  old: DeployPlan,
  found: { at: ManagedDatabaseAt; outputs: Readonly<Record<string, unknown>> },
  services: Pick<RetargetServices, "sleep">,
): Promise<{ db: OldDatabase; version: string | undefined } | undefined> {
  const kind = cloudKind(old);
  if (kind === undefined) return undefined;
  const cloud = cloudNameOf(old.target.provider);
  const { region, service, instance, connector } = found.at;
  if (!givesData(connector)) throw olderPackage(old, "copy the app's database to a server");
  const password = await databasePassword(deps);
  if (password === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `This computer doesn't have the password of the app's database on ${cloud}. Nothing was changed.`,
      {
        hint: "Restore the recovery copy with `opscrew secrets restore`, or give the database a new password with `opscrew rotate database`, then run the same command again.",
      },
    );
  }
  deps.redactor.addLiteral(password, "app-env");
  const { version, storageGb = 0 } = await connector.readDatabase({ region, service, instance });
  const db: OldDatabase = {
    deps,
    connector,
    kind,
    appName: old.app.name,
    environment: deps.paths.environment,
    region,
    outputs: found.outputs,
    password,
    diskGb: storageGb,
    cloud,
    sleep: services.sleep,
  };
  return { db, version };
}
