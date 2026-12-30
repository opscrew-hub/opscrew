/**
 * The version of the database that an app on AWS, Azure or Google Cloud has already (feature 104,
 * FR-10413), looked for before its infrastructure files are rendered: a new database gets OpsCrew's
 * version, and one that is there keeps its own.
 */
import type {
  IacEngine,
  ManagedCloudConnector,
  ManagedCloudDeployedDatabase,
} from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { managedCloudName, stateAddresses } from "./managed-cloud";
import { type DeployedResource, deployedResources } from "./managed-place";

type Attributes = DeployedResource["attributes"];

interface Kind {
  /** Its engine, by the address's type or what the state says of it. */
  readonly engine: (text: string) => ManagedCloudDeployedDatabase["engine"];
  /** The state's attributes with its version, the one it runs first. */
  readonly version: readonly string[];
}

const KINDS: Readonly<Record<string, Kind>> = {
  aws_db_instance: {
    engine: (text) => (text.startsWith("mysql") ? "mysql" : "postgres"),
    version: ["engine_version_actual", "engine_version"],
  },
  aws_rds_cluster: {
    engine: (text) => (text.includes("mysql") ? "mysql" : "postgres"),
    version: ["engine_version_actual", "engine_version"],
  },
  mongodbatlas_advanced_cluster: {
    engine: () => "mongodb",
    version: ["mongo_db_major_version"],
  },
  azurerm_postgresql_flexible_server: { engine: () => "postgres", version: ["version"] },
  azurerm_mysql_flexible_server: { engine: () => "mysql", version: ["version"] },
  google_sql_database_instance: {
    engine: (text) => (/^mysql/i.test(text) ? "mysql" : "postgres"),
    version: ["database_version"],
  },
};

const text = (value: unknown) => (typeof value === "string" && value !== "" ? value : undefined);

/** What the state says of the database `type`. */
function inState(type: string, attributes: Attributes): ManagedCloudDeployedDatabase | undefined {
  const kind = KINDS[type];
  const version = kind?.version.map((name) => text(attributes[name])).find(Boolean);
  if (kind === undefined || version === undefined) return undefined;
  // RDS / Aurora names the engine beside its version, Google Cloud in it.
  const named =
    type === "aws_db_instance" || type === "aws_rds_cluster" ? text(attributes.engine) : version;
  return named === undefined ? undefined : { engine: kind.engine(named), version };
}

/**
 * What `renderHcl` gets of the app's database: nothing while the state or the plan has none. The cloud says
 * its version, else the state, as the last run left it.
 * @throws OpsCrewError `PHASE_PRECONDITION` when neither does. Nothing is rendered then.
 */
export async function deployedDatabaseInput(
  deps: Pick<PhaseDeps, "paths" | "env">,
  input: {
    readonly plan: DeployPlan;
    readonly connector: Pick<ManagedCloudConnector, "readDatabase">;
    readonly engine: Pick<IacEngine, "stateResources">;
    readonly infraDir: string;
    /** The infrastructure's outputs, from before this run. */
    readonly outputs: Readonly<Record<string, unknown>>;
  },
): Promise<{ deployedDatabase?: ManagedCloudDeployedDatabase }> {
  const { plan, connector, outputs } = input;
  const { target } = plan;
  // No database is rendered then, so nothing could change its version.
  if (!("components" in target) || target.components.database === undefined) return {};
  const held = (await stateAddresses(input.engine, input.infraDir, deps.env)) ?? [];
  const type = Object.keys(KINDS).find((one) => held.includes(`${one}.app`));
  if (type === undefined) return {};
  const known = (await deployedResources(deps.paths, plan))
    .filter((one) => one.type === type && one.name === "app")
    .map(({ attributes }) => inState(type, attributes))
    .find((one) => one !== undefined);
  const now = await fromCloud(type, known, { plan, connector, outputs });
  const deployedDatabase = now ?? known;
  if (deployedDatabase !== undefined) return { deployedDatabase };
  const cloud = managedCloudName(target.provider) ?? target.provider;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `The app has a database at ${cloud}, and OpsCrew can't read which version it runs, neither there nor in the state on this computer. It stopped, because its plan could change that version. Nothing was changed.`,
    {
      hint: `Check that your ${cloud} credentials may read the database, then run the command again.`,
    },
  );
}

/** What the cloud says of it now: someone may have upgraded it there since the last apply. */
async function fromCloud(
  type: string,
  known: ManagedCloudDeployedDatabase | undefined,
  at: {
    readonly plan: DeployPlan;
    readonly connector: Pick<ManagedCloudConnector, "readDatabase">;
    readonly outputs: Readonly<Record<string, unknown>>;
  },
): Promise<ManagedCloudDeployedDatabase | undefined> {
  const { target } = at.plan;
  const instance = text(at.outputs.database_instance);
  if (!("components" in target) || !("region" in target) || instance === undefined) {
    return undefined;
  }
  const planned = target.components.database?.service ?? "";
  const engine =
    known?.engine ??
    (type.startsWith("azurerm_")
      ? KINDS[type]?.engine("")
      : /mongo/.test(planned)
        ? "mongodb"
        : /mysql/.test(planned)
          ? "mysql"
          : "postgres");
  // Azure has a namespace per engine, so the service is the deployed one's, not the design's.
  const service = type.startsWith("azurerm_") ? `flexible-${engine}` : planned;
  const facts = await at.connector
    .readDatabase?.({ region: target.region, service, instance })
    .catch(() => undefined);
  const version = text(facts?.version);
  if (version === undefined || engine === undefined) return undefined;
  // Google Cloud's version names the engine.
  const named = type === "google_sql_database_instance" ? KINDS[type]?.engine(version) : engine;
  return { engine: named ?? engine, version };
}
