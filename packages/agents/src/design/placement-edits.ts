import { isRecord, OpsCrewError, readTextIfExists, stripBom } from "@opscrew/core";
import {
  CloudProviderSchema,
  type DeployPlan,
  DeployPlanSchema,
  MonitoringSchema,
  type MonitoringSettings,
  type Move,
  MoveSchema,
  type Network,
  NetworkSchema,
  PoolSchema,
  PoolSizeSchema,
  parseArtifact,
  type Replica,
  ReplicaSchema,
  ScalingSchema,
  ServerNameSchema,
  type TuningEntry,
  TuningSchema,
} from "@opscrew/plan-schema";
import { parse } from "yaml";
import { z } from "zod";
import { EditedStorageServerSchema } from "./storage-server";

/**
 * `scaling.pool` as the user writes it (feature 100): where its servers are, and their types when
 * the user wants others than the cheapest that fit. Design adds the rest, and every price anew.
 */
const EditedPoolSchema = z.strictObject({
  provider: PoolSchema.shape.provider,
  location: PoolSchema.shape.location,
  sizes: z.array(PoolSizeSchema.partial({ hourlyPrice: true })).optional(),
  slots: PoolSchema.shape.slots.optional(),
});
export type EditedPool = z.output<typeof EditedPoolSchema>;

/** `scaling` as the user writes it: its pool may still miss what design adds. */
export const EditedScalingSchema = ScalingSchema.extend({ pool: EditedPoolSchema.optional() });
export type EditedScaling = z.output<typeof EditedScalingSchema>;

/**
 * An extra server as the user wrote it in `opscrew/plan.yaml`. Design fills in what its target
 * leaves out: a cloud server's provider and location (the app server's) and its size (from its
 * services), a server the user owns' architecture (from inspection).
 */
const EditedServerSchema = z.strictObject({
  name: ServerNameSchema,
  target: z
    .union([
      z.strictObject({
        provider: z.literal("own"),
        mode: z.literal("vps-compose").optional(),
        arch: z.enum(["amd64", "arm64"]).optional(),
      }),
      z.strictObject({
        provider: CloudProviderSchema.optional(),
        mode: z.literal("vps-compose").optional(),
        location: z.string().min(1).optional(),
        serverType: z.string().min(1).optional(),
        image: z.string().min(1).optional(),
        backups: z.boolean().optional(),
      }),
    ])
    .optional(),
  /** The app's storage server (feature 076): design fills its hostname. */
  storage: EditedStorageServerSchema.optional(),
});

/** An extra server as the user wrote it ({@link EditedServerSchema}). */
export type EditedServer = z.output<typeof EditedServerSchema>;

const EditsSchema = z.strictObject({
  servers: z.array(EditedServerSchema).optional(),
  network: NetworkSchema.optional(),
  move: MoveSchema.optional(),
  scaling: EditedScalingSchema.optional(),
  tuning: TuningSchema.optional(),
});

/** What `opscrew/plan.yaml` says about where the services and app copies run, read before its rules across them. */
export interface PlacementEdits {
  /** The extra servers, in plan order. */
  servers: EditedServer[];
  /** The server each service names (`services[].server`), by the service's name. */
  placed: Record<string, string>;
  /**
   * The standby each PostgreSQL names (`services[].replica`, 057), by the service's name: it names
   * an extra server and the network, so it is read with them and put back once they are designed.
   */
  replicas?: Record<string, Replica>;
  /** Extra servers running copies of the web process (`app.servers`, 033). */
  appServers?: string[];
  /** Extra servers running copies of each worker (`processes.workers[].servers`, 033), by worker name. */
  workerServers?: Record<string, string[]>;
  /** Multi-server scaling settings (`plan.scaling`, 033), the pool as the user wrote it (100). */
  scaling?: EditedScaling;
  network?: Network;
  move?: Move;
  /** `plan.tuning` (106), which names servers and containers: put back once they are designed. */
  tuning?: TuningEntry[];
  /**
   * The self-hosted monitoring (`observability.monitoring`): its rules name a server and the
   * network, so it is read with them and put back once they are designed.
   */
  monitoring?: MonitoringSettings;
  /**
   * A preview environment's add-ons plan.yaml turns on, which it never runs: read turned off, for
   * design to say so.
   */
  addonsOff?: PreviewAddon[];
}

/** The add-ons of `observability` a preview environment never runs (plan-schema's rules). */
const PREVIEW_ADDONS = ["beszel", "grafanaCloud", "check"] as const;
/** One of {@link PREVIEW_ADDONS}. */
export type PreviewAddon = (typeof PREVIEW_ADDONS)[number];

/** {@link readPlanWithEdits}'s result. */
export interface PlanWithEdits {
  /**
   * The plan without its placement (`servers`, `services[].server` and `replica`, `network`,
   * `move`) and its monitoring.
   */
  plan: DeployPlan;
  /** The plan as the file holds it, when the file is valid as a whole. */
  whole?: DeployPlan;
  edits: PlacementEdits;
}

/** True when the user placed something: an extra server, a service or app/worker copy on one, scaling, a network or a move. */
export function hasPlacement(edits: PlacementEdits): boolean {
  return (
    edits.servers.length > 0 ||
    Object.keys(edits.placed).length > 0 ||
    Object.keys(edits.replicas ?? {}).length > 0 ||
    (edits.appServers?.length ?? 0) > 0 ||
    Object.keys(edits.workerServers ?? {}).length > 0 ||
    edits.scaling !== undefined ||
    edits.network !== undefined ||
    edits.move !== undefined
  );
}

/**
 * Reads `opscrew/plan.yaml` for design: the plan without its placement, validated, and the
 * placement as the user wrote it. The user adds a server by hand, with or without its size, and
 * names it on a service; design then completes it and adds the network, which the plan's own rules
 * require, so those fields are read on their own before the rest is validated. `undefined` when
 * the file does not exist.
 * @throws ArtifactError `ARTIFACT_INVALID` when the rest of the plan is not valid (with every
 * problem of the file).
 * @throws OpsCrewError `INVALID_INPUT` when a placement field is not, naming it.
 */
export async function readPlanWithEdits(file: string): Promise<PlanWithEdits | undefined> {
  const text = await readTextIfExists(file);
  if (text === undefined) return undefined;
  let whole: DeployPlan | undefined;
  let failure: unknown;
  try {
    whole = parseArtifact("plan", text, file);
  } catch (error) {
    failure = error;
  }
  let raw: unknown = whole;
  if (raw === undefined) {
    try {
      raw = parse(stripBom(text).replace(/\r\n?/g, "\n"));
    } catch {
      throw failure;
    }
  }
  if (!isRecord(raw)) throw failure;
  const { servers, network, move, scaling, tuning, ...others } = raw;
  // Monitoring's rules name a server and the network, so it is read with them (a block that is
  // not valid in itself stays, and the plan's own error names it).
  const { monitoring: block, ...observability }: Record<string, unknown> = isRecord(
    others.observability,
  )
    ? others.observability
    : {};
  const monitoring = MonitoringSchema.safeParse(block).data;
  // A preview environment never runs these add-ons: one turned on by hand is read turned off.
  const previews = isRecord(others.environment) && others.environment.previews !== undefined;
  const addonsOff = previews
    ? PREVIEW_ADDONS.filter((name) => {
        const addon = observability[name];
        return isRecord(addon) && addon.enabled === true;
      })
    : [];
  for (const name of addonsOff) {
    observability[name] = { ...(observability[name] as Record<string, unknown>), enabled: false };
  }
  const read =
    monitoring === undefined && block !== undefined
      ? { ...observability, monitoring: block }
      : observability;
  const rest =
    monitoring === undefined && addonsOff.length === 0
      ? others
      : { ...others, observability: read };
  const placed: Record<string, string> = {};
  const issues: { path: string; message: string }[] = [];
  // Multi-server web and worker copies (`app.servers`, `processes.workers[].servers`, 033) name
  // extra servers in `servers[]`, so read them with the placement before validating the rest.
  let appServers: string[] | undefined;
  let app = rest.app;
  if (isRecord(rest.app) && rest.app.servers !== undefined) {
    const { servers: rawAppServers, ...appRest } = rest.app;
    const parsed = z.array(ServerNameSchema).safeParse(rawAppServers);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        const suffix = issue.path.length > 0 ? `.${issue.path.map(String).join(".")}` : "";
        issues.push({ path: `app.servers${suffix}`, message: issue.message });
      }
    } else if (parsed.data.length > 0) {
      appServers = parsed.data;
    }
    app = appRest;
  }
  const workerServers: Record<string, string[]> = {};
  let processes = rest.processes;
  if (isRecord(rest.processes) && Array.isArray(rest.processes.workers)) {
    const workers = rest.processes.workers.map((worker: unknown, i) => {
      if (!isRecord(worker) || worker.servers === undefined) return worker;
      const { servers: rawWorkerServers, ...workerRest } = worker;
      const parsed = z.array(ServerNameSchema).safeParse(rawWorkerServers);
      if (!parsed.success) {
        for (const issue of parsed.error.issues) {
          const suffix = issue.path.length > 0 ? `.${issue.path.map(String).join(".")}` : "";
          issues.push({ path: `processes.workers.${i}.servers${suffix}`, message: issue.message });
        }
      } else if (typeof workerRest.name === "string" && parsed.data.length > 0) {
        workerServers[workerRest.name] = parsed.data;
      }
      return workerRest;
    });
    processes = { ...rest.processes, workers };
  }
  const replicas: Record<string, Replica> = {};
  const services = Array.isArray(rest.services)
    ? rest.services.map((service: unknown, i) => {
        if (!isRecord(service)) return service;
        const { server, replica, ...others } = service;
        if (server !== undefined) {
          const name = ServerNameSchema.safeParse(server);
          if (!name.success) {
            issues.push({
              path: `services.${i}.server`,
              message: name.error.issues[0]?.message ?? "",
            });
          } else if (typeof others.name === "string") {
            placed[others.name] = name.data;
          }
        }
        if (replica !== undefined) {
          const parsed = ReplicaSchema.safeParse(replica);
          if (!parsed.success) {
            for (const issue of parsed.error.issues) {
              const suffix = issue.path.length > 0 ? `.${issue.path.map(String).join(".")}` : "";
              issues.push({ path: `services.${i}.replica${suffix}`, message: issue.message });
            }
          } else if (typeof others.name === "string") {
            replicas[others.name] = parsed.data;
          }
        }
        return others;
      })
    : rest.services;
  const plan = DeployPlanSchema.safeParse({ ...rest, app, processes, services });
  if (!plan.success) {
    const issue = plan.error.issues[0];
    // The file is valid as a whole, but not without its placement: design must not start over.
    throw (
      failure ??
      new OpsCrewError(
        "INVALID_INPUT",
        `OpsCrew cannot read opscrew/plan.yaml apart from where its services run: ${issue?.path.join(".") || "plan"} ${issue?.message ?? "is not valid"}. Nothing was written.`,
        {
          hint: "Fix the field shown above in opscrew/plan.yaml, then run `opscrew design` again.",
        },
      )
    );
  }
  const edits = EditsSchema.safeParse({ servers, network, move, scaling, tuning });
  for (const issue of edits.error?.issues ?? []) {
    issues.push({ path: issue.path.map(String).join("."), message: issue.message });
  }
  if (!edits.success || issues.length > 0) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `opscrew/plan.yaml places services in a way OpsCrew cannot read: ${issues.map((issue) => `${issue.path} ${issue.message}`).join("; ")}. Nothing was written.`,
      { hint: "Fix the field shown above in opscrew/plan.yaml, then run `opscrew design` again." },
    );
  }
  return {
    plan: plan.data,
    ...(whole === undefined ? {} : { whole }),
    edits: {
      servers: edits.data.servers ?? [],
      placed,
      ...(Object.keys(replicas).length === 0 ? {} : { replicas }),
      ...(appServers === undefined ? {} : { appServers }),
      ...(Object.keys(workerServers).length === 0 ? {} : { workerServers }),
      ...(edits.data.scaling === undefined ? {} : { scaling: edits.data.scaling }),
      ...(edits.data.network === undefined ? {} : { network: edits.data.network }),
      ...(edits.data.move === undefined ? {} : { move: edits.data.move }),
      ...(edits.data.tuning === undefined ? {} : { tuning: edits.data.tuning }),
      ...(monitoring === undefined ? {} : { monitoring }),
      ...(addonsOff.length === 0 ? {} : { addonsOff }),
    },
  };
}
