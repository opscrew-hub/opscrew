/**
 * The start of a move from AWS, Azure or Google Cloud to a server (feature 104, US4, plan.md decision
 * 10): one that OpsCrew creates, or the user's own. It reads what the app has at the cloud, designs
 * the server for it, refuses what doesn't fit there and says what the move does. It changes nothing
 * but the new side's own local files (`moving/`), which go again when it stops.
 */
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { formatMoney, listText, OpsCrewError } from "@opscrew/core";
import { usesTunnel } from "@opscrew/iac-templates";
import {
  type DeployPlan,
  type DesignOption,
  hasLocalStorage,
  type ProjectFacts,
  type Requirements,
  type Retarget,
  readArtifact,
  targetArch,
  writeArtifact,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { type OwnServerDesignInput, runDesign } from "../design/run";
import { workflowBranch } from "../environments/branches";
import { commandFlags } from "../environments/choice";
import { requireKnownValues, requireNewestValues } from "../provision/known-values";
import { lackingVariables } from "../provision/managed-values";
import { carryRecords, ensureDeployKey, projectEngine } from "../shared";
import { partsFromBucket } from "../shared/cloud-bucket";
import { requireNoOtherPause } from "../shared/deploy-pause";
import {
  type ManagedDatabaseAt,
  managedDeployed,
  requireManagedAccess,
} from "../shared/managed-cloud";
import { planManagedDns } from "../shared/managed-dns";
import { earlierRecords, notedDomain } from "../shared/managed-dns-left";
import { requireOwnPlace } from "../shared/managed-place";
import { inspectOwnServerForDesign } from "../shared/own-server-design";
import { olderPackage, restoredDatabase } from "../snapshot/cloud";
import { otherDomain } from "./domain";
import { seedValues } from "./managed";
import { bucketVariables, type KeptBucket, keepsBucket, keptBucket } from "./managed-back-bucket";
import {
  type CloudFiles,
  requireFits,
  requireLeavable,
  requireServerTarget,
  serverCache,
  serverDatabase,
} from "./managed-back-check";
import { type BackMove, backDeps, oldDatabase } from "./managed-back-side";
import { requireStoppable } from "./managed-back-stop";
import { serverZone, visitorRecords } from "./managed-back-where";
import { fileOf, lookAtCloud, MOVE_RUNS } from "./managed-copy";
import { currentFiles, uncopyable } from "./managed-files";
import {
  cloudNameOf,
  forgetMovingFiles,
  movingDeps,
  movingDir,
  noteMove,
  requireNoServerLeft,
} from "./managed-side";
import { copyMinutes } from "./managed-switch";
import { endMoveServers, startMoveServers } from "./servers";
import { auditStep, type MoveSession, openSession, savePlan } from "./session";
import { cloudProviders, sideWords } from "./sides";
import {
  addressOnly,
  builderFor,
  type NewSide,
  nothingLive,
  ownServerSide,
  requireRequirements,
  requireRoomForCopy,
  requireTakenPlan,
  runningOf,
} from "./start";
import { ABORT_COMMAND, FINISH_COMMAND, managedDns, RUN_COMMAND, sizeText } from "./texts";
import type { MoveData, MoveTargetId, RetargetOptions, RetargetSummary } from "./types";

/** What a move back to a server starts from. */
export interface BackStart {
  /** The cloud's plan, as it was. */
  readonly old: DeployPlan;
  /** The server's plan, with its infrastructure in a folder of its own until `--finish`. */
  readonly plan: DeployPlan;
  /** The dependencies whose local files are the server's. */
  readonly fresh: PhaseDeps;
  /** The files in the app's bucket at the cloud; absent for an app without one. */
  readonly files?: CloudFiles;
  readonly summary: RetargetSummary;
}

const quiet = () => undefined;

/** `deps` for a design of the server from `requirements`, which says and records nothing itself. */
async function designDeps(fresh: PhaseDeps, requirements: Requirements): Promise<PhaseDeps> {
  const { paths, reporter, state } = fresh;
  const file = join(paths.stateDir, "requirements.yaml");
  await mkdir(paths.stateDir, { recursive: true });
  await mkdir(paths.projectHomeDir, { recursive: true, mode: 0o700 });
  await writeArtifact("requirements", file, requirements);
  return {
    ...fresh,
    reporter: { ...reporter, step: quiet, info: quiet, success: quiet, warn: quiet, error: quiet },
    // The app is still designed for its cloud, whatever becomes of this.
    state: Object.assign(Object.create(state), { markPhase: () => state.read() }),
    paths: {
      ...paths,
      files: {
        ...paths.files,
        requirements: file,
        shared: { ...paths.files.shared, requirementsBase: file },
      },
    },
  };
}

/** What the app keeps of its cloud's plan on the server that `design` describes. */
function serverPlan(old: DeployPlan, design: DeployPlan): DeployPlan {
  const { app } = design;
  // The bucket stays, so its variables are the user's own from here on.
  const bucket = new Map(bucketVariables(old).map((one) => [one.name, one]));
  const kept = new Map([
    ...old.app.env
      .filter(({ source }) => source !== "derived")
      .map((one) => [one.name, one] as const),
    ...bucket,
  ]);
  const env = app.env.map((one) =>
    one.source === "derived" && !bucket.has(one.name) ? one : (kept.get(one.name) ?? one),
  );
  const names = new Set(env.map(({ name }) => name));
  const { releaseCommand: _designed, migrations: _undo, ...designed } = app;
  const { releaseCommand, migrations } = old.app;
  const { domain, zone, registration } = old.dns;
  return {
    ...design,
    createdAt: old.createdAt,
    app: {
      ...designed,
      name: old.app.name,
      port: old.app.port,
      dockerfile: old.app.dockerfile,
      ...(old.app.healthPath === undefined ? {} : { healthPath: old.app.healthPath }),
      ...(old.app.build === undefined ? {} : { build: old.app.build }),
      ...(releaseCommand === undefined ? {} : { releaseCommand }),
      ...(migrations === undefined ? {} : { migrations }),
      env: [...env, ...[...kept.values()].filter(({ name }) => !names.has(name))],
    },
    cost: carryRecords(design.cost, old.cost),
    approvals: old.approvals,
    codeChanges: old.codeChanges,
    infra: { ...design.infra, engine: old.infra.engine, dir: movingDir(old.infra.dir) },
    dns: {
      ...design.dns,
      ...(domain === undefined ? {} : { domain }),
      ...(zone === undefined ? {} : { zone }),
      ...(registration === undefined ? {} : { registration }),
    },
    cicd: { ...design.cicd, branch: old.cicd.branch, workflowPath: old.cicd.workflowPath },
  };
}

/** Designs the server for the app, as `opscrew design` does for a new one. */
async function designServer(
  fresh: PhaseDeps,
  old: DeployPlan,
  to: Exclude<MoveTargetId, "portainer">,
  requirements: Requirements,
  options: RetargetOptions,
): Promise<{
  plan: DeployPlan;
  chosen: DesignOption;
  side: Pick<NewSide, "diskFreeGb">;
  notes: readonly string[];
}> {
  const { services = {}, option, choose, hostKey } = options;
  const { domain } = old.dns;
  const deps = await designDeps(fresh, {
    ...requirements,
    ...(keepsBucket(old)
      ? { keepExternalServices: { ...requirements.keepExternalServices, s3: true } }
      : {}),
    provider: to,
    ...(domain === undefined ? {} : { domain }),
    dnsProvider: managedDns(old) ? "cloudflare" : domain === undefined ? "none" : "other",
  });
  const facts: ProjectFacts = (await readArtifact("architecture", deps.paths.files.architecture))
    .facts;
  const arch = targetArch(old.target);
  let side: NewSide | undefined;
  let ownServer: OwnServerDesignInput | undefined;
  if (to === "own") {
    const loud = { ...deps, reporter: fresh.reporter };
    const place: DeployPlan = {
      ...old,
      target: { provider: "own", mode: "vps-compose", arch, access: "public", edge: "caddy" },
    };
    side = await ownServerSide(loud, { plan: place, facts }, options);
    ownServer = await inspectOwnServerForDesign(deps, {
      ...(hostKey === undefined ? {} : { hostKey }),
      ...(services.own === undefined ? {} : { services: services.own }),
    });
  }
  fresh.reporter.step(`Designing ${sideWords({ provider: to }, "new")} for ${old.app.name}`);
  const catalog = to === "own" ? undefined : services.catalogs?.[to];
  const design = await runDesign(deps, {
    branch: old.cicd.branch,
    // The user's own workers and jobs are only in the plan, and so are their counts and sizes.
    running: old,
    ...(option === undefined ? {} : { optionId: option }),
    ...(choose === undefined ? {} : { choose: (offered) => choose([...offered]) }),
    ...(catalog === undefined ? {} : { catalog }),
    ...(ownServer === undefined ? {} : { ownServer }),
  });
  if (usesTunnel(design.plan)) {
    throw addressOnly(
      "The new server",
      "would serve the app through a Cloudflare Tunnel",
      "Answer in `opscrew interview` that the server serves the app directly (server.serve dns-only or proxy), then run the move again.",
    );
  }
  // The image has to build for the server's processor, from the Dockerfile it builds from now.
  if (side === undefined) await builderFor(deps, facts, old, targetArch(design.plan.target));
  return {
    plan: serverPlan(old, design.plan),
    chosen: design.chosen,
    side: side ?? {},
    notes: [...design.warnings, ...(side?.notes ?? [])],
  };
}

/**
 * The current files of the app's bucket at the cloud; `undefined` for an app without one, or with one
 * that comes along or that it no longer uses.
 */
async function filesAt(
  deps: PhaseDeps,
  old: DeployPlan,
  { connector, region }: ManagedDatabaseAt,
  files: unknown,
): Promise<CloudFiles | undefined> {
  if (partsFromBucket(old) || keepsBucket(old)) return undefined;
  if (files === undefined || files === null) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "OpsCrew's last provision here was before it kept where the app's bucket is, so it can't look at the app's files. Nothing was changed.",
      { hint: "Run `opscrew provision`, then run the same command again." },
    );
  }
  deps.reporter.step("Counting the app's files, which can take minutes");
  if (connector.fileStore !== undefined) {
    const found = await currentFiles(connector.fileStore({ region, files }));
    const problem = uncopyable(found);
    if (problem !== undefined) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `The app's bucket has ${problem}. Nothing was changed.`,
        { hint: "Restore, move, rename or delete them there, then run the same command again." },
      );
    }
    return { count: found.length, bytes: found.reduce((sum, { bytes }) => sum + bytes, 0) };
  }
  if (connector.putFilesBack === undefined) throw olderPackage(old, "look at the app's files");
  // Azure's storage answers only inside the app's network, where OpsCrew's task counts.
  const moment = deps.clock.now().toISOString();
  const { found, same, unknown, bytes } = await connector.putFilesBack({
    region,
    files,
    moment,
    complete: false,
    write: false,
  });
  return { count: same + unknown + found.change + found.remove, bytes };
}

/** What the cloud says of the app's database: its version and how large its data is. */
async function databaseAtCloud(
  deps: PhaseDeps,
  old: DeployPlan,
  at: ManagedDatabaseAt,
  outputs: Readonly<Record<string, unknown>>,
  options: RetargetOptions,
): Promise<
  { version: string | undefined; bytes: number; extensions?: readonly string[] } | undefined
> {
  const there = await oldDatabase(deps, old, { at, outputs }, options.services ?? {});
  if (there === undefined) return undefined;
  const { db, version } = there;
  const { cloud, kind } = db;
  deps.reporter.step(`Measuring the app's data on ${cloud}`);
  const found = await lookAtCloud(db, fileOf(db, MOVE_RUNS.trial));
  if (found.app === "out" || found.bytes === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The app's database on ${cloud} is in the middle of something of OpsCrew's (a restore or an earlier copy), so OpsCrew doesn't move it now. Nothing was changed.`,
      {
        hint: "Run the command that was cut off again, so that it ends. Then run the same command again.",
      },
    );
  }
  if (kind === "postgres" && found.extensions === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The data task at ${cloud} is of an older OpsCrew than this one, and doesn't say which extensions the app's database uses. Nothing was changed.`,
      {
        hint: "Run `opscrew provision`: its plan changes the task. Then run the same command again.",
      },
    );
  }
  return {
    version,
    bytes: found.bytes,
    ...(found.extensions === undefined ? {} : { extensions: found.extensions }),
  };
}

/** Stops on a computer without the values that the app has at its cloud. */
async function requireValues(deps: PhaseDeps, old: DeployPlan): Promise<void> {
  const lacking = (await lackingVariables(deps, old))
    .filter(({ source, optional }) => source !== "derived" && optional !== true)
    .map(({ name }) => name);
  if (lacking.length === 0) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `This computer has no value for ${listText(lacking)}, which the app uses, so the app would start on the server without ${lacking.length === 1 ? "it" : "them"}. Nothing was changed.`,
    {
      hint: "Restore the recovery copy with `opscrew secrets restore`, run the command on the computer that provisioned the app, or set the values with `opscrew values set <NAME>`. Then run the same command again.",
    },
  );
}

/** Whether the server has the domain's certificate before visitors come: from Cloudflare's origin CA. */
const servesAtOnce = (plan: DeployPlan) => plan.dns.proxied && managedDns(plan);

function summaryOf(
  old: DeployPlan,
  next: DeployPlan,
  input: {
    cost: DesignOption["cost"];
    bytes: number | undefined;
    files: CloudFiles | undefined;
    kept: KeptBucket | undefined;
    notes: readonly string[];
  },
): RetargetSummary {
  const { cost, bytes, files, kept, notes } = input;
  const cloud = sideWords(old.target, "old");
  const words = sideWords(next.target, "new");
  const { domain } = next.dns;
  const database = serverDatabase(next);
  const copies = bytes !== undefined && database !== undefined;
  const bucket = files !== undefined && files.count > 0 ? files : undefined;
  const { releaseCommand } = next.app;
  const created = next.target.provider !== "own";
  const steps = [
    `${created ? "Create" : "Set up"} ${words}, with a plan you approve by its hash. ${domain ?? "The app"} stays on ${cloud}.`,
    `Propose the deploy workflow for ${words} in a pull request. Once you merge it, pushes to ${old.cicd.branch} deploy there and no longer to ${cloud}. Then deploy the app's image there; the app itself waits for its data.`,
    ...(copies
      ? [
          `Copy the app's database to ${database.name} on ${words} once as a trial, while your app serves, then take that copy out again.`,
        ]
      : []),
    ...(bucket === undefined
      ? []
      : [
          `Copy the app's ${bucket.count} file${bucket.count === 1 ? "" : "s"} (${sizeText(bucket.bytes)}) to its new bucket, and check their number and sizes there.`,
        ]),
    copies
      ? `Maintenance window: stop the app on ${cloud}, copy its database${bucket === undefined ? "" : " and the files that changed"} once more, ${releaseCommand === undefined ? "" : `run \`${releaseCommand}\` once, `}start the app on ${words} on that data and check it. If anything fails, the app on ${cloud} starts again.`
      : `Start the app on ${words} and check it there.`,
    domain === undefined
      ? `You give your users the app's new address, which OpsCrew shows.`
      : managedDns(next)
        ? `Point ${domain} at ${words} in Cloudflare, with a plan you approve by its hash.`
        : `You change ${domain}'s record at your DNS provider, which OpsCrew shows, then OpsCrew checks the app there.`,
    `Until \`${FINISH_COMMAND}\`, which deletes the app's infrastructure on ${cloud}, \`${ABORT_COMMAND}\` brings the app there back. After the switch that loses what the app wrote on ${words}.`,
  ];
  const cache = serverCache(next);
  const workers = next.processes.workers.map(({ name }) => name);
  const crons = next.processes.cron.filter(({ enabled }) => enabled).map(({ name }) => name);
  const beside = [...workers, ...crons];
  const changes = [
    ...(cache === undefined ? [] : [`${cache.name} starts empty on ${words}.`]),
    ...(kept === undefined
      ? []
      : [
          `The app keeps its bucket ${kept.name} on ${cloud}, with the same key: no file is copied, and neither \`${FINISH_COMMAND}\` nor \`${ABORT_COMMAND}\` deletes it or the key. OpsCrew reads the key from ${cloud}'s Secret Manager for that, and keeps it like the app's other secrets, on this computer and on ${words}. ${cloud} goes on billing the bucket.`,
        ]),
    ...(domain === undefined || servesAtOnce(next)
      ? []
      : [
          `HTTPS for ${domain} starts a short while after the switch: ${words} gets its certificate only once the domain leads there. Until then browsers show a warning or an error.`,
        ]),
    ...(domain !== undefined && next.dns.proxied !== old.dns.proxied
      ? [
          next.dns.proxied
            ? `Cloudflare's proxy goes in front of ${domain}, as the server's design has it.`
            : `Cloudflare's proxy no longer stands in front of ${domain}, as the server's design has it.`,
        ]
      : []),
    ...(domain !== undefined && next.dns.www !== old.dns.www
      ? [
          next.dns.www
            ? `www.${domain} is served too, as the server's design has it.`
            : `www.${domain} is no longer served, as the server's design has it.`,
        ]
      : []),
    ...(beside.length === 0
      ? []
      : [
          `OpsCrew starts ${listText(beside)} on ${words} only after the switch, once the app on ${cloud} is stopped.`,
        ]),
  ];
  const data: MoveData[] = [
    ...(copies ? [{ owner: database.name, key: "database", bytes, copy: true }] : []),
    ...(bucket === undefined
      ? []
      : [{ owner: "files", key: "bucket", bytes: bucket.bytes, copy: true }]),
  ];
  const minutes = copyMinutes(bytes ?? 0);
  return {
    from: old.target,
    to: next.target,
    steps,
    extraMonthly: cost.monthly,
    data,
    ...(copies ? { expectedDowntimeMinutes: minutes, preCopyMinutes: minutes } : {}),
    changes,
    ...(notes.length === 0 ? {} : { warnings: [...notes] }),
  };
}

/** The summary in words. */
function summaryLines(old: DeployPlan, next: DeployPlan, summary: RetargetSummary): string {
  const cloud = sideWords(old.target, "old");
  const words = sideWords(next.target, "new");
  const { data, expectedDowntimeMinutes: minutes } = summary;
  return [
    `Moving ${old.app.name} from ${cloud} to ${words}:`,
    ...summary.steps.map((step, i) => `  ${i + 1}. ${step}`),
    `Extra cost while both run: ${formatMoney(summary.extraMonthly)} per month for ${words}; ${cloud} bills the app there until the move is finished.`,
    ...summary.changes,
    ...(summary.warnings ?? []),
    ...(data.length === 0
      ? []
      : [
          `Data on ${cloud}: ${data.map(({ owner, bytes }) => `${owner}, ${sizeText(bytes)}`).join("; ")}.`,
        ]),
    minutes === undefined
      ? "The app has no database there, so it stays online."
      : `Expected downtime: about ${minutes} minutes${managedDns(next) ? "" : `, plus the time until ${next.dns.domain === undefined ? "your users use the new address" : "your DNS change reaches your users"}`}. The trial copy says more precisely.`,
  ].join("\n");
}

/**
 * Reads the app at its cloud, designs the server `to` for it and says what the move does, once
 * everything the app has fits there and the user confirms.
 * @throws OpsCrewError for each refusal; nothing changed.
 */
export async function planBack(
  deps: PhaseDeps,
  old: DeployPlan,
  to: string,
  options: RetargetOptions,
  /** What else has to be right before the user is asked. */
  ready?: (plan: DeployPlan, kept: KeptBucket | undefined) => Promise<void>,
): Promise<BackStart> {
  requireServerTarget(old, to, options);
  const where = sideWords({ provider: to }, "new");
  requireLeavable(old, where);
  if (!(await managedDeployed(deps.paths, old))) throw nothingLive(old);
  const requirements = await requireRequirements(deps);
  const flags = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
  const engine = await options.services?.engine?.(old.infra.engine);
  await requireOwnPlace(deps, old, {
    command: "retarget",
    ...(engine === undefined ? {} : { engine }),
  });
  await requireValues(deps, old);
  const cloud = restoredDatabase(deps, old, options.services?.engine);
  const at = await cloud.database();
  await requireManagedAccess(deps, at.plugin, at.connector);
  await requireStoppable(deps, old, options.services ?? {}, at.connector);
  const outputs = await cloud.outputs();
  const served = earlierRecords(old, outputs, await notedDomain(deps.paths))?.domain;
  if (served !== undefined) throw await otherDomain(deps, old, served);
  const database = await databaseAtCloud(deps, old, at, outputs, options);
  const files = await filesAt(deps, old, at, outputs.files);
  const kept = await keptBucket(deps, old, at, outputs);

  // What a start that was cut off left: no move is recorded, so nothing uses it.
  await requireNoServerLeft(deps);
  await forgetMovingFiles(deps);
  try {
    const fresh = movingDeps(deps);
    const { plan, chosen, side, notes } = await designServer(fresh, old, to, requirements, options);
    requireFits(old, plan, {
      where,
      empty: options.empty,
      version: database?.version,
      extensions: database?.extensions,
      files,
    });
    requireTakenPlan(plan, { lost: false, flags });
    const summary = summaryOf(old, plan, {
      cost: chosen.cost,
      bytes: database?.bytes,
      files,
      kept,
      notes,
    });
    requireRoomForCopy(plan, { ...side, target: plan.target }, summary.data);
    await ready?.(plan, kept);
    deps.reporter.info(deps.redactor.redact(summaryLines(old, plan, summary)));
    if (options.confirmStart !== undefined && !(await options.confirmStart(summary))) {
      throw new OpsCrewError("APPROVAL_REFUSED", "The move was not started. Nothing was changed.", {
        hint: `Run \`${RUN_COMMAND} --to ${to}${flags}\` again when you are ready.`,
      });
    }
    return { old, plan, fresh, ...(files === undefined ? {} : { files }), summary };
  } catch (error) {
    await forgetMovingFiles(deps);
    throw error;
  }
}

/** What starts empty on the server: everything but the app's database and its bucket. */
function startsEmpty(plan: DeployPlan): string[] {
  const database = serverDatabase(plan)?.name;
  return [
    ...plan.services
      .filter(({ enabled, name }) => enabled && name !== database)
      .map(({ name }) => name),
    ...(hasLocalStorage(plan) ? ["app"] : []),
    ...(plan.observability?.monitoring === undefined ? [] : ["monitoring"]),
  ];
}

/** Everything before the first change, then the move's record. */
export async function startBack(
  deps: PhaseDeps,
  old: DeployPlan,
  to: string,
  options: RetargetOptions,
): Promise<BackMove> {
  const { services = {} } = options;
  const cloud = cloudNameOf(old.target.provider);
  const flags = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
  const again = `${RUN_COMMAND} --to ${to}${flags}`;
  const fresh = backDeps(deps);
  let session: MoveSession | undefined;
  let bucket: KeptBucket | undefined;
  await planBack(deps, old, to, options, async (plan, kept) => {
    const sets = await requireKnownValues(deps, old, { again, there: () => true });
    const retarget: Retarget = {
      from: {
        target: old.target,
        deploy: old.deploy,
        ...(old.app.build === undefined ? {} : { build: old.app.build }),
        ...runningOf(old),
        ...(old.tuning === undefined ? {} : { tuning: old.tuning }),
        ...(old.snapshots === undefined ? {} : { snapshots: old.snapshots }),
        plan: old,
      },
      step: "started",
      empty: startsEmpty(plan),
      startedAt: deps.clock.now().toISOString(),
    };
    await ensureDeployKey(fresh.paths, deps.redactor);
    // The server's state has a passphrase of its own, made here.
    await projectEngine(fresh, plan, {
      services,
      ...(options.engine === undefined ? {} : { preference: options.engine }),
    });
    bucket = kept;
    await seedValues(deps, fresh, { plan, bucket: {} });
    session = await openSession(
      fresh,
      { ...plan, retarget },
      {
        command: RUN_COMMAND,
        services,
        servers: {},
        providers: cloudProviders({ plan: { ...plan, retarget } }),
        ...(options.engine === undefined ? {} : { engine: options.engine }),
        ...(options.approvePlanHash === undefined
          ? {}
          : { approvePlanHash: options.approvePlanHash }),
      },
    );
    const { github } = session;
    const base = session;
    const zone = await serverZone({ base, fresh });
    if (zone !== undefined) {
      // Its records are OpsCrew's own ones, or the switch couldn't take their place.
      await planManagedDns(zone.client, {
        app: old.app.name,
        zoneId: zone.zoneId,
        records: visitorRecords({ base }, { ipv4: "192.0.2.1" }),
        command: again,
        takesOver: true,
      });
    }
    await requireNewestValues(deps, old, github, { again, sets });
    await requireNoOtherPause(deps, github, old, {
      branch: workflowBranch(old, github.defaultBranch),
      what: "the move",
      workflow: true,
      next: `Then run \`${again}\` again.`,
    });
  });
  if (session === undefined) throw new Error("The move has no session.");
  const move: BackMove = { base: session, fresh, deps, old, cloud };
  try {
    // The key's secret: only the user's yes puts it on this computer.
    if (bucket !== undefined) {
      await seedValues(deps, fresh, { plan: session.plan, bucket: await bucket.values() });
    }
    await startMoveServers(fresh, {});
    await noteMove(move, {});
    await savePlan(session, session.plan);
  } catch (error) {
    await endMoveServers(fresh, undefined).catch(() => undefined);
    await forgetMovingFiles(deps);
    throw error;
  }
  deps.reporter.success(
    `Started the move of ${old.app.name} from ${cloud}; opscrew/plan.yaml records each step.`,
  );
  await auditStep(session, "started", `move from ${old.target.provider} to ${to}`);
  return move;
}
