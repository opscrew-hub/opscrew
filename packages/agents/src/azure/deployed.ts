/**
 * What a design or a plan does to an app that is deployed on Azure (issue #540, the review of #558):
 * whatever it deletes, makes anew or makes smaller is said before anyone approves it, whatever caused
 * it. `opscrew design` compares the infrastructure's state with its own choice, and the approval
 * takes it from the engine's plan.
 */
import path from "node:path";
import type { PlanSummary } from "@opscrew/contracts";
import { listText, readTextIfExists } from "@opscrew/core";
import type { AzureComputeKind, AzureTarget, DeployPlan } from "@opscrew/plan-schema";
import { z } from "zod";
import type { PhaseDeps } from "../context";
import type { LoadedAzurePlugin } from "./loader";

/** What an app on Azure is made of, as far as losing it means something. */
export type AzurePart =
  | "compute"
  | "database"
  | "cache"
  | "storage"
  | "edge"
  | "nat"
  | "vault"
  | "registry"
  | "logs";

type Setting = string | number | boolean;

export interface AzureParts {
  readonly has: ReadonlySet<AzurePart>;
  readonly compute?: AzureComputeKind;
  /** The design's service: `flexible-postgres` or `flexible-mysql`. */
  readonly database?: string;
  /** The network the app is in, as `<resource group>/<network>`; empty for OpsCrew's own. */
  readonly network?: string;
  /** What Azure has, by the path that `opscrew design --set` takes. */
  readonly settings: Readonly<Record<string, Setting>>;
  /** Those with a name OpsCrew no longer gives, so its next plan makes them anew. */
  readonly former: ReadonlySet<AzurePart>;
}

/** What a deployed app keeps of its sizes when nobody chose others, by the same paths. */
export const KEPT_SETTINGS = [
  "compute.minReplicas",
  "compute.maxReplicas",
  "compute.cpu",
  "compute.memoryGb",
  "compute.zoneRedundant",
  "compute.sku",
  "compute.vmSize",
  "database.sku",
  "database.zoneRedundant",
  "database.backupRetentionDays",
  "database.geoRedundantBackup",
  "cache.sku",
  "cache.highAvailability",
  "storage.replication",
  "observability.logsRetentionDays",
  "edge.service",
] as const;

interface Held {
  readonly type: string;
  readonly name: string;
  readonly values: unknown;
}

const COMPUTE_TYPES: Readonly<Record<string, AzureComputeKind>> = {
  azurerm_container_app: "container-apps",
  azurerm_container_app_environment: "container-apps",
  azurerm_linux_web_app: "app-service",
  azurerm_linux_virtual_machine: "vm-compose",
};

const PART_TYPES: Readonly<Record<string, AzurePart>> = {
  azurerm_postgresql_flexible_server: "database",
  azurerm_postgresql_flexible_server_database: "database",
  azurerm_mysql_flexible_server: "database",
  azurerm_mysql_flexible_database: "database",
  azurerm_managed_redis: "cache",
  azurerm_storage_account: "storage",
  azurerm_cdn_frontdoor_profile: "edge",
  azurerm_cdn_frontdoor_endpoint: "edge",
  azurerm_nat_gateway: "nat",
  azurerm_key_vault: "vault",
  azurerm_container_registry: "registry",
  azurerm_log_analytics_workspace: "logs",
};

function partOf({ type, name }: Pick<Held, "type" | "name">): AzurePart | undefined {
  if (COMPUTE_TYPES[type] !== undefined) return "compute";
  // The cache and its database.
  if (type === "azapi_resource") return name.startsWith("cache") ? "cache" : undefined;
  // The address the app goes out from, not a server's own.
  if (type === "azurerm_public_ip") return name === "nat" ? "nat" : undefined;
  return PART_TYPES[type];
}

/** How OpsCrew names what Azure's customers can't share: with a part for the app's subscription. */
const NAMES: Partial<Record<string, RegExp>> = {
  azurerm_linux_web_app: /-[0-9a-f]{8}$/,
  azurerm_postgresql_flexible_server: /-[0-9a-f]{8}-db$/,
  azurerm_mysql_flexible_server: /-[0-9a-f]{8}-db$/,
  azurerm_storage_account: /[0-9a-f]{8}$/,
  azurerm_key_vault: /-[0-9a-f]{8}$/,
};

type Values = Readonly<Record<string, unknown>>;

const valuesOf = (value: unknown): Values =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Values) : {};
/** The first of a block, which the engine keeps as a list. */
const first = (value: unknown): Values => valuesOf(Array.isArray(value) ? value[0] : undefined);

/** The body of a resource of the `azapi` provider: the state has it with its type beside it. */
function bodyOf(value: unknown): Values {
  if (typeof value === "string") {
    try {
      return valuesOf(JSON.parse(value));
    } catch {
      return {};
    }
  }
  const body = valuesOf(value);
  return "type" in body && "value" in body ? bodyOf(body.value) : body;
}

const gigabytes = (megabytes: unknown) =>
  typeof megabytes === "number" ? megabytes / 1024 : undefined;

const DATABASE = (values: Values) => ({
  "database.sku": values.sku_name,
  "database.zoneRedundant": first(values.high_availability).mode === "ZoneRedundant",
  "database.backupRetentionDays": values.backup_retention_days,
  "database.geoRedundantBackup": values.geo_redundant_backup_enabled,
});

const FRONT_DOOR = "azure-front-door";

/** What each kind of resource says of the design's settings. */
const SETTINGS: Readonly<Record<string, (values: Values) => Record<string, unknown>>> = {
  azurerm_container_app: (values) => {
    const template = first(values.template);
    const { cpu, memory } = first(template.container);
    const size = typeof memory === "string" ? /^([\d.]+)Gi$/.exec(memory)?.[1] : undefined;
    return {
      "compute.minReplicas": template.min_replicas,
      "compute.maxReplicas": template.max_replicas,
      "compute.cpu": cpu,
      "compute.memoryGb": size === undefined ? undefined : Number(size),
    };
  },
  azurerm_container_app_environment: (values) => ({
    "compute.zoneRedundant": values.zone_redundancy_enabled,
  }),
  azurerm_service_plan: (values) => ({ "compute.sku": values.sku_name }),
  azurerm_linux_virtual_machine: (values) => ({ "compute.vmSize": values.size }),
  azurerm_postgresql_flexible_server: (values) => ({
    ...DATABASE(values),
    "database.storageGb": gigabytes(values.storage_mb),
    "guardrails.privateDatabase":
      typeof values.public_network_access_enabled === "boolean"
        ? !values.public_network_access_enabled
        : undefined,
  }),
  azurerm_mysql_flexible_server: (values) => ({
    ...DATABASE(values),
    "database.storageGb": first(values.storage).size_gb,
    "guardrails.privateDatabase":
      typeof values.public_network_access === "string"
        ? values.public_network_access !== "Enabled"
        : undefined,
  }),
  azurerm_managed_redis: (values) => ({
    "cache.sku": values.sku_name,
    "cache.highAvailability": values.high_availability_enabled,
  }),
  azapi_resource: (values) => {
    const body = bodyOf(values.body);
    const { highAvailability } = valuesOf(body.properties);
    return {
      "cache.sku": valuesOf(body.sku).name,
      "cache.highAvailability":
        typeof highAvailability === "string" ? highAvailability === "Enabled" : undefined,
    };
  },
  azurerm_storage_account: (values) => ({
    "storage.replication": values.account_replication_type,
  }),
  azurerm_log_analytics_workspace: (values) => ({
    "observability.logsRetentionDays": values.retention_in_days,
  }),
  azurerm_cdn_frontdoor_profile: () => ({ "edge.service": FRONT_DOOR }),
};

/**
 * What `resources` are. While an app moves to another compute than `to`, Azure can have both: the
 * app still runs on the old one.
 */
function partsOf(resources: readonly Held[], to?: AzureComputeKind): AzureParts {
  const kinds = new Set(resources.flatMap(({ type }) => COMPUTE_TYPES[type] ?? []));
  const compute = [...kinds].find((kind) => kind !== to) ?? [...kinds][0];
  const has = new Set<AzurePart>();
  const former = new Set<AzurePart>();
  const settings: Record<string, Setting> = {};
  let database: string | undefined;
  let subnet: Values | undefined;
  let own = false;
  for (const { type, name, values } of resources) {
    const kind = COMPUTE_TYPES[type];
    if (type === "azurerm_virtual_network") own = true;
    if (type === "azurerm_subnet" && name === "app") subnet = valuesOf(values);
    const part = partOf({ type, name });
    if (kind !== undefined && kind !== compute) continue;
    if (type === "azurerm_service_plan" && compute !== "app-service") continue;
    if (type === "azurerm_postgresql_flexible_server") database = "flexible-postgres";
    if (type === "azurerm_mysql_flexible_server") database = "flexible-mysql";
    const known = valuesOf(values);
    if (part !== undefined) {
      has.add(part);
      const named = NAMES[type];
      const earlier =
        (typeof known.name === "string" && named?.test(known.name) === false) ||
        // OpsCrew 0.2.17 gave a server its Compose file this way, which Azure takes only for a new one.
        (type === "azurerm_linux_virtual_machine" && Boolean(known.custom_data));
      if (earlier || type === "azurerm_managed_redis") former.add(part);
    }
    if (type === "azapi_resource" && name !== "cache") continue;
    for (const [path, value] of Object.entries(SETTINGS[type]?.(known) ?? {})) {
      if (["string", "number", "boolean"].includes(typeof value)) settings[path] = value as Setting;
    }
  }
  const at = [subnet?.resource_group_name, subnet?.virtual_network_name];
  const network = own ? "" : at.every((one) => typeof one === "string") ? at.join("/") : undefined;
  return {
    has,
    settings,
    former,
    ...(compute === undefined ? {} : { compute }),
    ...(database === undefined ? {} : { database }),
    ...(network === undefined ? {} : { network: network.toLowerCase() }),
  };
}

/** What `target` makes at Azure, as `plugin` writes its infrastructure files. */
export function partsOfTarget(
  target: AzureTarget,
  plugin: Pick<LoadedAzurePlugin, "madeWith">,
): AzureParts {
  const { compute, components, pins, guardrails } = target;
  const { database, cache, storage, edge, registry, network: own } = components;
  const frontDoor = edge?.service === FRONT_DOOR;
  const settings: Record<string, Setting> = {
    ...plugin.madeWith({ target }),
    ...(database === undefined ? {} : { "guardrails.privateDatabase": guardrails.privateDatabase }),
    ...(frontDoor ? { "edge.service": FRONT_DOOR } : {}),
  };
  const [, , , , group = "", , , , name = ""] = (pins.existingVnetId ?? "").split("/");
  return {
    has: new Set<AzurePart>([
      "compute",
      "vault",
      "logs",
      ...(database === undefined ? [] : (["database"] as const)),
      ...(cache === undefined ? [] : (["cache"] as const)),
      ...(storage === undefined ? [] : (["storage"] as const)),
      ...(frontDoor ? (["edge"] as const) : []),
      ...(own?.config.natGateway === true ? (["nat"] as const) : []),
      ...(registry === undefined ? [] : (["registry"] as const)),
    ]),
    compute,
    ...(database === undefined ? {} : { database: database.service }),
    network: pins.existingVnetId === undefined ? "" : `${group}/${name}`.toLowerCase(),
    settings,
    former: new Set(),
  };
}

const StateSchema = z.looseObject({
  resources: z.array(
    z.looseObject({
      mode: z.string().optional(),
      type: z.string(),
      name: z.string(),
      instances: z.array(z.looseObject({ attributes: z.unknown() })).default(() => []),
    }),
  ),
});

/**
 * What the infrastructure's state says is deployed: `plan`'s own values may be of a later design.
 * `undefined` when it can't say (an encrypted state, or nothing of Azure's in it).
 */
export async function deployedParts(
  deps: Pick<PhaseDeps, "paths">,
  plan: Pick<DeployPlan, "infra">,
  to?: AzureComputeKind,
): Promise<AzureParts | undefined> {
  const file = path.join(deps.paths.root, plan.infra.dir, "terraform.tfstate");
  const text = await readTextIfExists(file);
  if (text === undefined) return undefined;
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return undefined;
  }
  const state = StateSchema.safeParse(json);
  if (!state.success) return undefined;
  const resources = state.data.resources
    .filter(({ mode }) => mode !== "data")
    .flatMap(({ type, name, instances }) =>
      instances.map(({ attributes }) => ({ type, name, values: attributes })),
    );
  const parts = partsOf(resources, to);
  return parts.has.size === 0 ? undefined : parts;
}

/** Whether `had` and `gets` both have the setting, with another value. */
const differs = (had: AzureParts, gets: AzureParts, path: string): boolean =>
  had.settings[path] !== undefined &&
  gets.settings[path] !== undefined &&
  had.settings[path] !== gets.settings[path];

/** What Azure takes only for a new one of each. */
const ONLY_NEW = {
  compute: ["compute.zoneRedundant"],
  database: ["database.geoRedundantBackup", "guardrails.privateDatabase"],
} as const;

/** Whether nobody on the internet reaches the database. */
const PRIVATE_DATABASE = "guardrails.privateDatabase";

/** Whether the app leaves the network it is in. */
const leavesNetwork = (had: AzureParts, gets: AzureParts) =>
  had.network !== undefined && gets.network !== undefined && had.network !== gets.network;

/** What Azure deletes of `had`, with or without a new one in its place, so that it is as `gets`. */
export function deletedParts(had: AzureParts, gets: AzureParts): ReadonlySet<AzurePart> {
  const deleted = new Set(
    [...had.has].filter((part) => !gets.has.has(part) || had.former.has(part)),
  );
  const moves = leavesNetwork(had, gets);
  if (
    had.compute !== undefined &&
    (had.compute !== gets.compute ||
      (had.compute === "container-apps" &&
        (moves || ONLY_NEW.compute.some((path) => differs(had, gets, path)))))
  ) {
    deleted.add("compute");
  }
  if (
    had.has.has("database") &&
    (had.database !== gets.database ||
      (moves && gets.settings["guardrails.privateDatabase"] !== false) ||
      ONLY_NEW.database.some((path) => differs(had, gets, path)))
  ) {
    deleted.add("database");
  }
  return deleted;
}

/**
 * What to say when `gets` has a standby in another zone for a MySQL server that has none and stays:
 * Azure gives it one only when it makes the server, though the engine plans it in place. PostgreSQL
 * takes one at any time.
 * https://learn.microsoft.com/en-us/azure/mysql/flexible-server/concepts-high-availability#limitations
 * https://learn.microsoft.com/en-us/azure/postgresql/high-availability/how-to-configure-high-availability
 */
export function refusedStandby(
  had: AzureParts,
  gets: AzureParts,
  deleted: ReadonlySet<AzurePart> = deletedParts(had, gets),
): { message: string; hint: string } | undefined {
  if (
    had.database !== "flexible-mysql" ||
    gets.database !== had.database ||
    deleted.has("database") ||
    had.settings["database.zoneRedundant"] !== false ||
    gets.settings["database.zoneRedundant"] !== true
  ) {
    return undefined;
  }
  const inside = had.settings["guardrails.privateDatabase"] === false;
  const other = had.settings["database.geoRedundantBackup"] !== true;
  return {
    message:
      "Azure gives a MySQL server a standby in another zone only when the server is made, and the app's database has none.",
    hint: `To keep the database as it is, run \`opscrew design --set database.zoneRedundant=false\`. A standby takes a new server, and the data doesn't come along: copy it out yourself first with \`mysqldump\`${inside ? "" : " from a machine in the app's network"}, then run \`opscrew design --set database.zoneRedundant=true --set database.geoRedundantBackup=${other}\`. Azure changes those backups only with a new server too, so the next \`opscrew provision\` deletes this database and makes an empty one without its data, for your copy.`,
  };
}

/**
 * What to say when `gets` has another disk for a database that stays: Azure never makes one smaller,
 * and it can have grown since OpsCrew last looked, so the files leave it alone.
 * https://learn.microsoft.com/azure/postgresql/compute-storage/how-to-scale-storage-size
 * https://learn.microsoft.com/azure/mysql/flexible-server/concepts-service-tiers-storage#storage
 */
export function refusedDisk(
  had: AzureParts,
  gets: AzureParts,
  deleted: ReadonlySet<AzurePart> = deletedParts(had, gets),
): { message: string; hint: string } | undefined {
  if (
    deleted.has("database") ||
    had.database !== gets.database ||
    !differs(had, gets, "database.storageGb")
  ) {
    return undefined;
  }
  return {
    message: `The app's database has a disk of ${had.settings["database.storageGb"]} GB, and OpsCrew doesn't change the disk of a database that is there: database.storageGb is for a new one.`,
    hint: "To enlarge it, open the server in the Azure portal, choose Compute + storage and give it a larger storage size. Azure never makes a disk smaller. OpsCrew leaves it at the size it has there: run `opscrew design` without database.storageGb.",
  };
}

const COMPUTE_NAMES: Readonly<Record<AzureComputeKind, string>> = {
  "container-apps": "Container App",
  "app-service": "web app",
  "vm-compose": "server",
};

/** What each part loses, a sentence or more for each: nothing when nothing is lost. */
export function changesText(
  had: AzureParts,
  gets: AzureParts,
  target: AzureTarget,
  deleted: ReadonlySet<AzurePart> = deletedParts(had, gets),
): string[] {
  const said: string[] = [];
  const now = (path: string) => gets.settings[path];
  const command = (flags: readonly string[], option = "") =>
    `\`opscrew design ${option}${flags.map((one) => `--set ${one}`).join(" ")}\` keeps it`;
  /**
   * The command that leaves the app with what it has of `paths`, where those are what changes it.
   * `flags` are what else it takes: Azure, or OpsCrew, refuses the command without them.
   */
  const keeps = (paths: readonly string[], flags: readonly string[] = []) => {
    const changed = paths.filter((path) => differs(had, gets, path));
    if (changed.length === 0) return "";
    const excepted = target.exceptions.some(({ guardrail }) => guardrail === "privateDatabase");
    const opens =
      changed.includes(PRIVATE_DATABASE) && had.settings[PRIVATE_DATABASE] === false && !excepted;
    const all = [...changed.map((one) => `${one}=${had.settings[one]}`), ...flags];
    return ` (${command(all)}${opens ? ", once `target.exceptions` in opscrew/plan.yaml has an entry for `privateDatabase` with your reason" : ""})`;
  };
  /** A small database server can't have the standby that this design gives it. */
  const single =
    had.settings["database.zoneRedundant"] === false && now("database.zoneRedundant") === true
      ? ["database.zoneRedundant=false"]
      : [];
  const stays = (part: AzurePart) => had.has.has(part) && gets.has.has(part) && !deleted.has(part);
  const smaller = (path: string) =>
    differs(had, gets, path) &&
    typeof had.settings[path] === "number" &&
    Number(now(path)) < Number(had.settings[path]);
  const lost = (path: string) => had.settings[path] === true && now(path) === false;
  const network = !leavesNetwork(had, gets)
    ? ""
    : ` It leaves the network it is in${
        had.network === ""
          ? ": without `existingVnetId` under target.pins in opscrew/plan.yaml, it stays in its own"
          : ` (${had.network}): with that one's ID, \`opscrew design --set pins.existingVnetId=<id>\` keeps it there`
      }.`;

  if (deleted.has("compute") && had.compute !== undefined) {
    const { compute } = had;
    const disk = compute === "vm-compose" ? ", with what the app wrote to its disk" : "";
    if (gets.compute !== undefined && compute !== gets.compute) {
      // A Container App in several zones would be made anew in one.
      const zones = had.settings["compute.zoneRedundant"] === true;
      const flags = [`compute=${compute}`, ...(zones ? ["compute.zoneRedundant=true"] : [])];
      said.push(
        `Its compute goes from ${compute} to ${gets.compute} (${command(flags)}): Azure deletes the ${COMPUTE_NAMES[compute]} that runs now${disk}, which gives the app another address at Azure and takes it down until its next deploy.`,
      );
    } else {
      const zone = differs(had, gets, "compute.zoneRedundant")
        ? " Azure turns zone redundancy on or off only for a new one."
        : "";
      said.push(
        `Its ${COMPUTE_NAMES[compute]} is deleted${disk === "" ? "" : `${disk},`} and made anew${keeps(ONLY_NEW.compute)}, which ${compute === "vm-compose" ? "takes the app" : "gives the app another address at Azure and takes it"} down until its next deploy.${zone}${compute === "container-apps" ? network : ""}`,
      );
    }
  } else if (had.compute === gets.compute) {
    const sizes = Object.keys(had.settings).filter(
      (path) =>
        path.startsWith("compute.") &&
        (smaller(path) || (typeof had.settings[path] === "string" && differs(had, gets, path))),
    );
    if (sizes.length > 0) {
      const values = sizes.map((path) => `${path} ${now(path)} instead of ${had.settings[path]}`);
      said.push(`The app runs with ${listText(values)}${keeps(sizes)}.`);
    }
  }

  if (deleted.has("database")) {
    const mysql = had.database === "flexible-mysql";
    const inside = had.settings["guardrails.privateDatabase"] === false;
    const why = [
      ...(differs(had, gets, "database.geoRedundantBackup")
        ? [" Azure turns geo-redundant backups on or off only for a new server."]
        : []),
      ...(differs(had, gets, "guardrails.privateDatabase")
        ? [" Azure opens a server to the internet, or closes it, only for a new one."]
        : []),
    ].join("");
    said.push(
      `${
        gets.has.has("database")
          ? `Its database is deleted and made anew without its data${keeps(ONLY_NEW.database, mysql ? single : [])}: an empty one takes its place.${why}${network}`
          : "Its database is deleted with all its data."
      } OpsCrew can't copy the data out on Azure yet. To keep it, copy it yourself first, with \`${mysql ? "mysqldump" : "pg_dump"}\`${inside ? "" : " from a machine in the app's network"}. The backups go with the server, also those of \`opscrew snapshot\`: Azure can often restore a deleted server for five days, and doesn't promise it.`,
    );
  } else if (stays("database")) {
    if (differs(had, gets, "database.sku")) {
      said.push(
        `Its database goes from ${had.settings["database.sku"]} to ${now("database.sku")} and restarts${keeps(["database.sku"], String(had.settings["database.sku"]).startsWith("B_") ? single : [])}.`,
      );
    }
    if (lost("database.zoneRedundant")) {
      said.push(
        `Its database loses its standby in another zone${keeps(["database.zoneRedundant"])}.${
          had.database === "flexible-mysql"
            ? " OpsCrew can't give it back to a MySQL server later."
            : ""
        }`,
      );
    }
    if (smaller("database.backupRetentionDays")) {
      said.push(
        `Its database's backups go back ${now("database.backupRetentionDays")} days instead of ${had.settings["database.backupRetentionDays"]}${keeps(["database.backupRetentionDays"])}.`,
      );
    }
  }

  if (deleted.has("cache")) {
    said.push(
      `Its cache is deleted with everything in it, such as queued jobs and sessions${gets.has.has("cache") ? ": an empty one takes its place" : ""}.`,
    );
  } else if (stays("cache")) {
    if (differs(had, gets, "cache.sku")) {
      said.push(
        `Its cache goes from ${had.settings["cache.sku"]} to ${now("cache.sku")}${keeps(["cache.sku"])}. What is in it stays, and Azure refuses a size that is too small for that.`,
      );
    }
    if (lost("cache.highAvailability")) {
      said.push(
        `Its cache loses its second copy, so a failure can empty it${keeps(["cache.highAvailability"])}.`,
      );
    }
  }

  if (deleted.has("storage")) {
    said.push(
      `Its storage account is deleted with all the files in it${gets.has.has("storage") ? ": an empty one takes its place" : ""}. OpsCrew can't copy them out on Azure yet: copy those you need yourself first, from a machine in the app's network.`,
    );
  } else if (
    stays("storage") &&
    had.settings["storage.replication"] === "GRS" &&
    now("storage.replication") === "LRS"
  ) {
    said.push(
      `The files in its storage lose their copy in another region${keeps(["storage.replication"])}.`,
    );
  }

  if (deleted.has("edge")) {
    const flags = [
      ...(target.pins.noFrontDoor === true ? ["pins.noFrontDoor=false"] : []),
      `edge.service=${FRONT_DOOR}`,
    ];
    // `azure-lean` has none, unless an exception says so.
    const another = target.preset === "lean" && target.guardrails.noFrontDoorOnLean;
    const kept = gets.has.has("edge")
      ? ""
      : ` (${another ? "`azure-lean` has none: " : ""}${command(flags, another ? "--option azure-balanced " : "")})`;
    said.push(`Its Azure Front Door is deleted, with its address${kept}.`);
  }
  if (deleted.has("nat")) {
    const flags = [
      ...(target.pins.noNat === true ? ["pins.noNat=false"] : []),
      "network.natGateway=true",
    ];
    const anew = gets.has.has("nat");
    said.push(
      `Its NAT gateway is deleted, with the address the app reaches others from${anew ? ": the new one has another" : ` (${command(flags)})`}. Whoever lets only that address in, such as a partner's API or a database elsewhere, no longer lets the app in.`,
    );
  }
  if (deleted.has("vault")) {
    said.push(
      "Its Key Vault is deleted and made anew: OpsCrew writes the app's values to the new one, and nothing else that you put in the old one. Azure keeps a deleted vault for some days, where you can still recover that.",
    );
  }
  if (deleted.has("registry")) {
    said.push(
      "Its container registry is deleted with the images of the versions so far, so nothing can go back to one of them.",
    );
  }
  if (deleted.has("logs")) {
    said.push("Its Log Analytics workspace is deleted with the app's logs so far.");
  } else if (smaller("observability.logsRetentionDays")) {
    said.push(
      `The app's logs are kept for ${now("observability.logsRetentionDays")} days instead of ${had.settings["observability.logsRetentionDays"]}${keeps(["observability.logsRetentionDays"])}, and Azure deletes the older ones.`,
    );
  }
  return said;
}

const ChangeSchema = z.looseObject({
  address: z.string().optional(),
  type: z.string(),
  name: z.string().optional(),
  change: z.looseObject({ before: z.unknown(), after: z.unknown() }),
});

/**
 * What `plan` of `target` deletes, makes anew or makes smaller, from the engine's own account of it,
 * and what can't be done of it: Azure would refuse it ({@link refusedStandby}), or the engine leaves it
 * out ({@link refusedDisk}).
 */
export function plannedChanges(
  plan: Pick<PlanSummary, "changes" | "planJson">,
  target: AzureTarget,
  plugin: Pick<LoadedAzurePlugin, "madeWith">,
): {
  deleted: ReadonlySet<AzurePart>;
  text: string[];
  refused: { message: string; hint: string } | undefined;
} {
  const listed = z
    .looseObject({ resource_changes: z.array(z.unknown()).default(() => []) })
    .safeParse(plan.planJson);
  const resources = (listed.data?.resource_changes ?? []).flatMap((one) => {
    const { data } = ChangeSchema.safeParse(one);
    if (data === undefined) return [];
    const { address = "", type, name = address.split(".").at(-1) ?? "", change } = data;
    const { before, after } = change;
    return [{ address: address || `${type}.${name}`, type, name, before, after }];
  });
  const at = (side: "before" | "after", actions: readonly string[]) => {
    const known = resources.filter((one) => one[side] !== undefined && one[side] !== null);
    return [
      ...known.map((one) => ({ type: one.type, name: one.name, values: one[side] })),
      // Also one whose values the plan's JSON doesn't have.
      ...plan.changes
        .filter(
          ({ address, action }) =>
            actions.includes(action) && !known.some((one) => one.address === address),
        )
        .map(({ type, name }) => ({ type, name, values: {} })),
    ];
  };
  const gets = partsOf(at("after", ["create", "replace", "update"]));
  const had = partsOf(at("before", ["delete", "replace", "update"]), gets.compute);
  const deleted = new Set(
    plan.changes.flatMap((one) =>
      one.action === "delete" || one.action === "replace" ? (partOf(one) ?? []) : [],
    ),
  );
  // The engine's plan has the disk that is there. One that is smaller in the design has grown since.
  const design = partsOfTarget(target, plugin);
  const [is, asked] = [had, design].map(({ settings }) => Number(settings["database.storageGb"]));
  const larger = is !== undefined && asked !== undefined && asked > is;
  return {
    deleted,
    text: changesText(had, gets, target, deleted),
    refused:
      refusedStandby(had, gets, deleted) ??
      (larger ? refusedDisk(had, design, deleted) : undefined),
  };
}

/** Whether `plan` makes the database's server, for the first time or anew. */
export const makesDatabase = ({ changes }: Pick<PlanSummary, "changes">): boolean =>
  changes.some(
    ({ type, action }) =>
      /^azurerm_(?:postgresql|mysql)_flexible_server$/.test(type) &&
      (action === "create" || action === "replace"),
  );
