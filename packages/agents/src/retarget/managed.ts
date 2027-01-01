/**
 * `opscrew retarget --to aws` (feature 104, plan.md decision 10): moves an app from a server or the
 * user's Portainer to a cloud's managed services, beside the old side, which serves until the
 * switch. Every refusal and the summary come before anything is made; then the infrastructure there,
 * the domain's certificate proved, a trial copy of the database and the first deploy, the maintenance
 * window with the last copy, and the switch. Each step is in `opscrew/plan.yaml`, so a run that
 * stopped anywhere goes on. `managed-end.ts` finishes and undoes such a move.
 */
import { mkdir } from "node:fs/promises";
import { formatMoney, listText, OpsCrewError, writeFileAtomic } from "@opscrew/core";
import { providerBucket } from "@opscrew/iac-templates";
import {
  type DeployPlan,
  type DesignOption,
  isCloudProvider,
  isManagedCloudProvider,
  isManagedCloudTarget,
  type ManagedCloudProvider,
  type Retarget,
  readArtifact,
} from "@opscrew/plan-schema";
import { cloudOf } from "../clouds";
import type { PhaseDeps } from "../context";
import { offsiteCopiesStay } from "../destroy/own";
import { snapshotsOutlive } from "../destroy/texts";
import { workflowBranch } from "../environments/branches";
import { commandFlags } from "../environments/choice";
import { readRequirements, requireStorageKey } from "../provision";
import { requireNoCloudflareMove } from "../provision/guard";
import { requireKnownValues, requireNewestValues } from "../provision/known-values";
import {
  carryRecords,
  readServerAddresses,
  restoreOldConnection,
  setAsideOldConnection,
} from "../shared";
import { type StorageLogin, storageValue, storageVariableKind } from "../shared/app-env";
import { GeneratedValuesSchema, generatedValuesFile } from "../shared/app-secrets";
import { requireNoOtherPause } from "../shared/deploy-pause";
import { readValidJson } from "../shared/files";
import { managedDatabase, requireManagedAccess } from "../shared/managed-cloud";
import { appRecord, planManagedDns } from "../shared/managed-dns";
import { readAppValues, writeAppValues } from "../values/record";
import { requireOldSideOpen } from "./closed";
import {
  isMoveCompute,
  MOVE_COMPUTES,
  movedCache,
  movedDatabase,
  requireMovable,
  requireOlderDatabase,
} from "./managed-check";
import { enabledBeside } from "./managed-rest";
import {
  type CloudMove,
  type CloudRunOptions,
  type CloudSide,
  clearEndedMove,
  cloudNameOf,
  cloudZone,
  connectHere,
  movesData,
  movingDeps,
  movingDir,
  planOfOldSide,
  recordIn,
  requireNoMoveLeft,
  writeRepoPlan,
} from "./managed-side";
import {
  clearInterrupted,
  copyMinutes,
  deployStep,
  deploysTwice,
  httpsGap,
  makeStep,
  requireNobodyThere,
  settle,
  switchStep,
  windowStep,
  withHttps,
} from "./managed-switch";
import { promotionToEnd } from "./promotion";
import { endMoveServers, startMoveServers, unknownOldServer } from "./servers";
import {
  auditStep,
  type MoveBase,
  moveOf,
  openSession,
  readDeployKey,
  userRecords,
  warnUnusedApproval,
} from "./session";
import { moveSide, sideWords } from "./sides";
import {
  homeNoMove,
  liveOldSide,
  requireAddressedOldSide,
  requireNoSharedFirewall,
  requireOpenApp,
  requireRequirements,
  runningOf,
  swarmNoMove,
  thisComputerNoMove,
} from "./start";
import {
  ABORT_COMMAND,
  DEPLOY_RUN_MINUTES,
  FINISH_ABORT_HINT,
  FINISH_COMMAND,
  managedDns,
  RUN_COMMAND,
  sizeText,
} from "./texts";
import type { MoveData, RetargetOptions, RetargetResult, RetargetSummary } from "./types";
import { requireWholeData } from "./whole-data";
import { stepBefore } from "./window";

/** True for a plan in the middle of a move to a managed cloud. */
export const inCloudMove = (plan: Pick<DeployPlan, "retarget" | "target">): boolean =>
  plan.retarget?.from.plan !== undefined && isManagedCloudTarget(plan.target);

/** The new side of the recorded move, with what a stopped app needs to start again. */
export async function recordedSide(
  deps: PhaseDeps,
  plan: DeployPlan,
  input: { command: string } & Pick<RetargetOptions, "services">,
): Promise<{ side: CloudSide; old: DeployPlan }> {
  const { command, services = {} } = input;
  const old = planOfOldSide(plan);
  const { retarget, ...fresh } = plan;
  if (retarget === undefined) throw new Error("The plan has no move.");
  const { from, fromId } = (await readServerAddresses(deps.paths)).retarget ?? {};
  if (from === undefined && old.target.provider !== "portainer") throw unknownOldServer(command);
  const base: MoveBase = {
    deps,
    services,
    command,
    plan: { ...old, target: plan.target, retarget },
    deployKey: await readDeployKey(deps, command),
    servers: {
      ...(from === undefined ? {} : { from }),
      ...(fromId === undefined ? {} : { fromId }),
    },
  };
  const side: CloudSide = {
    base,
    fresh: movingDeps(deps),
    plan: fresh,
    cloud: cloudNameOf(plan.target.provider),
  };
  base.record = recordIn(deps, () => side);
  return { side, old };
}

/** Opens the session of a move whose new side is `side`: the old side's, recorded in the new plan. */
export async function openCloudMove(
  side: CloudSide,
  old: DeployPlan,
  options: Pick<RetargetOptions, "engine" | "approvePlanHash">,
  /** Whether visitors may be at the cloud: after the switch, or a switch that was cut. */
  sent = moveOf(side.base).step === "switched",
): Promise<CloudMove> {
  const { base, fresh, plan, cloud } = side;
  const { deps, services, command, servers } = base;
  const retarget = moveOf(base);
  // Then the domain may lead to the cloud, which the old side's own check would refuse.
  const dns: DeployPlan["dns"] = sent ? { provider: "none", proxied: false, www: false } : old.dns;
  const session = await openSession(
    deps,
    { ...old, dns, retarget },
    {
      command,
      services,
      servers,
      providers: isCloudProvider(old.target.provider) ? [old.target.provider] : [],
      ...(options.engine === undefined ? {} : { engine: options.engine }),
      ...(options.approvePlanHash === undefined
        ? {}
        : { approvePlanHash: options.approvePlanHash }),
    },
  );
  session.plan = base.plan;
  const move: CloudMove = { base: session, fresh, plan, cloud };
  session.record = recordIn(deps, () => move);
  return move;
}

/** The option the user names or picks, among those a move can go to. */
function chooser(
  provider: ManagedCloudProvider,
  cloud: string,
  domain: string | undefined,
  options: Pick<RetargetOptions, "option" | "choose">,
) {
  // Without its load balancer, Google Cloud serves the app at an address of Google's alone.
  const bare = ({ id }: DesignOption) => domain !== undefined && id === "gcp-lean";
  return async (all: readonly DesignOption[]): Promise<string> => {
    const fits = all.filter(
      (option) => isMoveCompute(provider, option.target.serverType) && !bare(option),
    );
    const [first] = fits;
    if (first === undefined) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `None of ${cloud}'s options for this app runs it on ${listText([...MOVE_COMPUTES[provider]])}, which a move needs. Nothing was changed.`,
        { hint: "Check the answers with `opscrew interview`, then run the command again." },
      );
    }
    if (options.option !== undefined) {
      const named = all.find(({ id }) =>
        [id, id.replace(`${provider}-`, "")].includes(options.option ?? ""),
      );
      if (named !== undefined && fits.includes(named)) return named.id;
      throw new OpsCrewError(
        "INVALID_INPUT",
        `${named === undefined ? `There is no option "${options.option}" on ${cloud}` : bare(named) ? `${named.title} has no load balancer that serves ${domain}, so the domain can't move there` : `A move doesn't go to ${named.title}: it needs the app on ${listText([...MOVE_COMPUTES[provider]])}`}. Nothing was changed.`,
        { hint: `Choose one of: ${fits.map(({ id }) => id).join(", ")}.` },
      );
    }
    if (options.choose !== undefined) return options.choose([...fits]);
    return (fits.find(({ recommended }) => recommended) ?? first).id;
  };
}

/** What the app keeps of its old plan: the image it is, the bucket it uses, and its records. */
function newPlan(old: DeployPlan, design: DeployPlan): DeployPlan {
  const { app } = design;
  const bucket = providerBucket(old) !== undefined;
  // The bucket stays, so its variables are the user's own from here on.
  const kept = bucket
    ? old.app.env
        .filter(({ name }) => storageVariableKind(name) !== undefined)
        .map((variable) => ({ ...variable, source: "user" as const }))
    : [];
  const names = new Set(kept.map(({ name }) => name));
  // The old plan says what runs before a new version, also that nothing does.
  const { build: _build, releaseCommand: _release, migrations: _undo, ...designed } = app;
  const { releaseCommand, migrations } = old.app;
  return {
    ...design,
    createdAt: old.createdAt,
    app: {
      ...designed,
      port: old.app.port,
      dockerfile: old.app.dockerfile,
      ...(old.app.healthPath === undefined ? {} : { healthPath: old.app.healthPath }),
      ...(old.app.build === undefined ? {} : { build: old.app.build }),
      ...(releaseCommand === undefined ? {} : { releaseCommand }),
      ...(migrations === undefined ? {} : { migrations }),
      env: [...app.env.filter(({ name }) => !names.has(name)), ...kept],
    },
    cost: carryRecords(design.cost, old.cost),
    approvals: old.approvals,
    codeChanges: old.codeChanges,
    infra: { ...design.infra, engine: old.infra.engine, dir: movingDir(old.infra.dir) },
    ...(old.security.probeRule === undefined
      ? {}
      : { security: { ...design.security, probeRule: old.security.probeRule } }),
    dns: {
      provider: managedDns(old) ? "cloudflare" : "none",
      ...(old.dns.domain === undefined ? {} : { domain: old.dns.domain }),
      ...(old.dns.zone === undefined ? {} : { zone: old.dns.zone }),
      proxied: false,
      www: false,
      ...(old.dns.registration === undefined ? {} : { registration: old.dns.registration }),
    },
    cicd: { ...design.cicd, branch: old.cicd.branch, workflowPath: old.cicd.workflowPath },
  };
}

/** Stops when the design has no place for what the app has, or has one that it doesn't need. */
function requireSamePlaces(old: DeployPlan, next: DeployPlan, cloud: string, option: string) {
  const mine = movedDatabase(old)?.kind;
  const theirs = managedDatabase(next);
  const kind = theirs === undefined ? undefined : theirs.includes("mysql") ? "mysql" : "postgres";
  const components = isManagedCloudTarget(next.target) ? next.target.components : {};
  const cache = "cache" in components && components.cache !== undefined;
  // A design plans the workers and jobs that its compute runs, and no others.
  const runs = enabledBeside(next);
  const dropped = enabledBeside(old).filter((name) => !runs.includes(name));
  const problem =
    mine !== kind
      ? mine === undefined
        ? `${option} adds a database, and the app has none on its server`
        : `${option} has ${kind === undefined ? "no database" : `a ${kind} database`} for the app's ${mine} database`
      : movedCache(old) !== undefined && !cache
        ? `${option} has no cache, and the app uses one`
        : dropped.length > 0
          ? `${listText(dropped)}, which the app has beside its web process, wouldn't run there`
          : undefined;
  if (problem === undefined) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `OpsCrew can't move ${old.app.name} to ${cloud} with that option: ${problem}. Nothing was changed.`,
    {
      hint:
        dropped.length > 0
          ? "Move the app to a target that runs its workers and scheduled commands, such as another server (`opscrew retarget --to <target>`). If the app no longer needs them, set enabled: false on them under processes in opscrew/plan.yaml, run `opscrew provision` and then the same command again."
          : "Run `opscrew analyze`, so that OpsCrew knows what the app uses now, or pick another option with --option. Then run the same command again.",
    },
  );
}

/** The values by which the app reaches the bucket of its server's plan, which stays. */
function bucketValues(old: DeployPlan, key: StorageLogin | undefined): Record<string, string> {
  if (key === undefined) return {};
  return Object.fromEntries(
    old.app.env.flatMap(({ name, source }) => {
      const value = source === "derived" ? storageValue(name, old, key) : undefined;
      return value === undefined ? [] : [[name, value]];
    }),
  );
}

/**
 * Puts the app's own values where the new side's provision reads them; the old side keeps its own.
 * `bucket` has the ones of a bucket that stays: the new side's plan has none to take them from.
 */
export async function seedValues(
  deps: PhaseDeps,
  fresh: PhaseDeps,
  { plan, bucket }: { plan: DeployPlan; bucket: Readonly<Record<string, string>> },
): Promise<void> {
  await mkdir(fresh.paths.projectHomeDir, { recursive: true, mode: 0o700 });
  // Not the database's password: the new database gets one of its own.
  const { env } = (await readValidJson(generatedValuesFile(deps), GeneratedValuesSchema)) ?? {};
  if (env !== undefined) {
    await writeFileAtomic(generatedValuesFile(fresh), `${JSON.stringify({ env })}\n`);
  }
  const values = await readAppValues(deps);
  if (values === undefined && Object.keys(bucket).length === 0) return;
  const derived = new Set(
    plan.app.env.filter(({ source }) => source === "derived").map(({ name }) => name),
  );
  const own = Object.entries(values?.app ?? {}).filter(([name]) => !derived.has(name));
  const app = { ...Object.fromEntries(own), ...bucket };
  await writeAppValues(fresh, plan, { app, build: values?.build ?? {} });
}

/** Whether the app's code keeps files in object storage. */
async function usesObjectStorage(deps: PhaseDeps): Promise<boolean> {
  const { facts } = await readArtifact("architecture", deps.paths.files.architecture);
  const { objectStorage, googleStorage, services } = facts;
  return (
    objectStorage !== undefined ||
    googleStorage !== undefined ||
    services.some(({ kind }) => kind === "s3")
  );
}

function summaryOf(
  old: DeployPlan,
  next: DeployPlan,
  input: {
    cloud: string;
    cost: DesignOption["cost"];
    data: MoveData[];
    /** The app keeps files in object storage. */
    files: boolean;
    /** The cloud package's limit for a dump, when it has one. */
    mostDumpBytes: number | undefined;
    warnings: readonly string[];
  },
): RetargetSummary {
  const { cloud, cost, data, files, warnings } = input;
  const { domain } = next.dns;
  const words = sideWords(old.target, "old");
  const database = movedDatabase(old);
  const bytes = data.find(({ copy }) => copy)?.bytes ?? 0;
  const minutes = copyMinutes(bytes);
  const late = httpsGap(next, cloud);
  const steps = [
    `Create the app's infrastructure on ${cloud}, with a plan you approve by its hash. ${domain === undefined ? "The app" : domain} stays on ${words}.`,
    ...(domain === undefined || late !== undefined
      ? []
      : [`Prove that ${cloud} serves ${domain} over HTTPS, before anything is switched.`]),
    ...(database === undefined
      ? []
      : [
          `Copy ${database.name} there once as a trial, while your app serves, then take that copy out again.`,
        ]),
    `Propose the deploy workflow for ${cloud} in a pull request. Once you merge it, pushes to ${old.cicd.branch} deploy to ${cloud} and no longer to ${words}. Then deploy the app there and check it at its own address.`,
    ...(database === undefined
      ? []
      : [
          `Maintenance window: stop the app on ${words}, copy ${database.name} to ${cloud}, deploy the app there on that data${old.app.releaseCommand === undefined ? "" : ", which runs its release command first,"} and check it. If anything fails, the old app starts again.`,
        ]),
    domain === undefined
      ? `You give your users the app's new address, which OpsCrew shows.`
      : managedDns(old)
        ? `Point ${domain} at ${cloud} in Cloudflare, with a plan you approve by its hash.`
        : `You change ${domain}'s record at your DNS provider, which OpsCrew shows, then OpsCrew checks the app there.`,
    ...(late === undefined ? [] : [`Bind ${domain} to the app on ${cloud}. ${late}`]),
    `Until \`${FINISH_COMMAND}\`, \`${ABORT_COMMAND}\` brings the app on ${words} back.`,
  ];
  const cache = movedCache(old);
  const bucket = providerBucket(old);
  const beside = enabledBeside(next);
  const one = beside.length === 1;
  const elsewhere = offsiteCopiesStay(old).trim();
  const notes = [
    ...(input.mostDumpBytes !== undefined && bytes > input.mostDumpBytes
      ? [
          `${database?.name} takes ${sizeText(bytes)} on disk, and ${cloud}'s data task takes a dump of at most ${sizeText(input.mostDumpBytes)}. A dump is often much smaller than its database; the trial copy tells, before your app stops.`,
        ]
      : []),
    ...(beside.length === 0
      ? []
      : [
          `${listText(beside)} ${one ? "stays" : "stay"} stopped on ${cloud} until the switch is done and the old app is stopped.${database === undefined ? "" : ` So from the start of the maintenance window until then ${one ? "it runs" : "they run"} on neither side.`} Until its infrastructure is complete, usually some minutes, ${one ? "it runs" : "they run"} a placeholder that does nothing, never the app's code.${deploysTwice(next) ? ` After the switch one more deploy gives ${one ? "it" : "them"} the app, which takes about ${DEPLOY_RUN_MINUTES} minutes.` : ""}`,
        ]),
    ...(cache === undefined ? [] : [`${cache.name} starts empty on ${cloud}.`]),
    ...(bucket === undefined
      ? files
        ? [
            `The app's files stay in the storage it uses now, with the same settings and keys. OpsCrew copies none, and makes no bucket on ${cloud}.`,
          ]
        : []
      : [
          `The bucket ${bucket.bucket} stays where it is, and the app keeps using it with the same key. From the move on it is yours alone: OpsCrew no longer manages it.`,
        ]),
    ...(old.dns.proxied && managedDns(old)
      ? [
          `Cloudflare's proxy isn't in front of the app on ${cloud}: ${domain} leads there directly.`,
        ]
      : []),
    ...(old.dns.www && domain !== undefined
      ? [`www.${domain} isn't served on ${cloud}. Redirect it yourself if your visitors use it.`]
      : []),
    ...(database === undefined
      ? []
      : [
          `The snapshots that OpsCrew took of the data on ${words} don't come along: ${isCloudProvider(old.target.provider) ? `\`${FINISH_COMMAND}\` deletes them with that server` : "they stay there with the app's data until you delete them"}, and they can't be restored on ${cloud}, whose database has backups of its own from then on.`,
        ]),
    ...(elsewhere === "" ? [] : [elsewhere]),
    ...(isCloudProvider(old.target.provider) && snapshotsOutlive(old.target.provider)
      ? [
          `Snapshots of the whole server at its provider stay there and are billed until you delete them.`,
        ]
      : []),
    ...(old.observability?.monitoring === undefined
      ? []
      : [`The monitoring on ${words} isn't set up on ${cloud}, and its figures go with ${words}.`]),
  ];
  return {
    from: old.target,
    to: next.target,
    steps,
    extraMonthly: cost.monthly,
    data,
    ...(database === undefined
      ? {}
      : { expectedDowntimeMinutes: minutes, preCopyMinutes: minutes }),
    changes: notes,
    ...(warnings.length === 0 ? {} : { warnings: [...warnings] }),
  };
}

/** The summary in words, as the run says it before it starts. */
function summaryLines(old: DeployPlan, summary: RetargetSummary, cloud: string): string {
  const words = sideWords(old.target, "old");
  const billed = isCloudProvider(old.target.provider)
    ? `; ${words} is billed until the move is finished`
    : "";
  const { data, expectedDowntimeMinutes: minutes } = summary;
  return [
    `Moving ${old.app.name} from ${words} to ${cloud} (${isManagedCloudTarget(summary.to) ? summary.to.region : ""}):`,
    ...summary.steps.map((step, i) => `  ${i + 1}. ${step}`),
    `Extra cost while both run: ${formatMoney(summary.extraMonthly)} per month for ${cloud}${billed}.`,
    ...summary.changes,
    ...(summary.warnings ?? []),
    ...(minutes === undefined
      ? ["The app has no database, so it stays online."]
      : [
          `Data on ${words}: ${data
            .filter(({ copy }) => copy)
            .map(({ owner, bytes }) => `${owner}, ${sizeText(bytes)}`)
            .join("; ")}.`,
          `Expected downtime: about ${minutes} minutes${managedDns(old) ? "" : `, plus the time until ${old.dns.domain === undefined ? "your users use the new address" : "your DNS change reaches your users"}`}. The trial copy says more precisely.`,
        ]),
  ].join("\n");
}

/** Everything before the first change, then the move's record. */
async function start(
  deps: PhaseDeps,
  old: DeployPlan,
  provider: ManagedCloudProvider,
  options: RetargetOptions,
): Promise<CloudMove> {
  const cloud = cloudNameOf(provider);
  const { target: from } = old;
  const services = options.services ?? {};
  requireNoCloudflareMove(old);
  if (from.provider === "localhost") throw thisComputerNoMove();
  if (from.provider === "own" && from.home !== undefined) throw homeNoMove();
  if (from.provider === "portainer" && from.swarm === true) throw swarmNoMove(old, "old");
  if (options.serverLost !== undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew brings an app back from a lost server only on another server, not on ${cloud}. Nothing was changed.`,
      {
        hint: "Run the command with a server's `--to` first. Once the app runs there, move it to the cloud.",
      },
    );
  }
  requireMovable(old, provider, cloud, options.empty);
  await requireNoMoveLeft(deps, old.infra.dir);
  requireAddressedOldSide(old);
  const flags = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
  const again = `${RUN_COMMAND} --to ${provider}${flags}`;
  // A start that was cut off left the old side's connection set aside.
  const { retarget: cutOff } = await readServerAddresses(deps.paths);
  if (cutOff?.fromOwn !== undefined || cutOff?.fromPortainer !== undefined) {
    await restoreOldConnection(deps.paths, { from: from.provider, to: from.provider });
    await endMoveServers(deps, undefined);
  }
  const address = await liveOldSide(deps, old, options);
  requireNoSharedFirewall(old, `${RUN_COMMAND} --to ${provider}`, flags);
  await requireOpenApp(deps, old, options);
  const requirements = await requireRequirements(deps);
  const key =
    providerBucket(old) === undefined
      ? undefined
      : await requireStorageKey(deps, old, services, { command: RUN_COMMAND });
  const sets = await requireKnownValues(deps, old, {
    again,
    there: () => true,
    ...(from.provider === "portainer" ? { known: true as const } : {}),
  });

  const at = cloudOf(provider);
  const { plugin, connector } = await connectHere(at, deps);
  requireOlderDatabase(old, plugin.newDatabaseVersions, cloud);
  await requireManagedAccess(deps, plugin, connector);
  const lacks =
    movedDatabase(old) !== undefined && !movesData(connector)
      ? "copy a database"
      : enabledBeside(old).length > 0 && connector.stopApp === undefined
        ? "keep the app's workers and scheduled commands stopped until its data is there"
        : undefined;
  if (lacks !== undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The installed ${cloud} package can't ${lacks} yet. Nothing was changed.`,
      { hint: `Run \`opscrew plugin add ${provider}\` to update it, then run \`${again}\` again.` },
    );
  }
  deps.reporter.step(`Designing the app's infrastructure on ${cloud}`);
  const { domain } = old.dns;
  const design = await at.design(deps, {
    preview: true,
    requirements: {
      ...requirements,
      provider,
      // A new bucket would be empty: a move leaves the files where they are.
      keepExternalServices: { ...requirements.keepExternalServices, s3: true },
      ...(domain === undefined ? {} : { domain }),
      dnsProvider: managedDns(old) ? "cloudflare" : domain === undefined ? "none" : "other",
    },
    branch: old.cicd.branch,
    appName: old.app.name,
    choose: chooser(provider, cloud, domain, options),
  });
  const plan = newPlan(old, design.plan);
  requireSamePlaces(old, plan, cloud, design.chosen.title);
  // Before anything is made: the certificate's own step must have a listener to turn on.
  if (domain !== undefined) withHttps(plan, plugin, design.chosen.title);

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
    empty: [],
    startedAt: deps.clock.now().toISOString(),
  };
  await setAsideOldConnection(deps.paths, from.provider);
  let move: CloudMove;
  try {
    const moving = { ...old, retarget };
    const servers = address ?? (await userRecords(deps, moving, services))?.address;
    const side: CloudSide = {
      base: {
        deps,
        services,
        command: RUN_COMMAND,
        plan: { ...old, target: plan.target, retarget },
        deployKey: await readDeployKey(deps, RUN_COMMAND),
        servers: servers === undefined ? {} : { from: servers },
      },
      fresh: movingDeps(deps),
      plan,
      cloud,
    };
    move = await openCloudMove(side, old, options);
    const { base } = move;
    const { github } = base;
    const zone = await cloudZone(move);
    if (zone !== undefined && domain !== undefined) {
      // Its records are OpsCrew's own ones, or the switch couldn't take their place.
      await planManagedDns(zone.client, {
        app: old.app.name,
        zoneId: zone.zoneId,
        records: [appRecord(domain, "move.invalid", "")],
        command: again,
        takesOver: true,
      });
    }
    await requireNewestValues(deps, old, github, { again, sets });
    const side0 = moveSide(base, "old");
    await requireWholeData(base, side0, "start");
    await promotionToEnd(base, "Nothing was changed.");
    await requireNoOtherPause(deps, github, old, {
      branch: workflowBranch(old, github.defaultBranch),
      what: "the move",
      workflow: true,
      next: `Then run \`${again}\` again.`,
    });
    deps.reporter.step(`Measuring the app's data on ${sideWords(from, "old")}`);
    const volumes = await side0.volumes(base);
    const files = volumes.filter(({ owner }) => owner === "app");
    if (files.length > 0) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `${old.app.name} keeps files on its server in ${listText(files.map(({ key }) => key))}, and the app has no lasting disk on ${cloud}. Nothing was changed.`,
        {
          hint: `Have the app keep them in a bucket first. Or move it to another server (\`${RUN_COMMAND} --to <target>\`).`,
        },
      );
    }
    const database = movedDatabase(old)?.name;
    const data: MoveData[] = volumes.map(({ owner, key: mount, bytes }) => ({
      owner,
      key: mount,
      bytes,
      copy: owner === database,
    }));
    const summary = summaryOf(old, plan, {
      cloud,
      cost: design.chosen.cost,
      data,
      files: await usesObjectStorage(deps),
      mostDumpBytes: plugin.mostDumpBytes,
      warnings: design.warnings,
    });
    deps.reporter.info(summaryLines(old, summary, cloud));
    if (options.confirmStart !== undefined && !(await options.confirmStart(summary))) {
      throw new OpsCrewError("APPROVAL_REFUSED", "The move was not started. Nothing was changed.", {
        hint: `Run \`${again}\` again when you are ready.`,
      });
    }
    // What a move that ended left when it was cut: its record would speak for this one.
    await clearEndedMove(deps, old.infra.dir);
    await startMoveServers(deps, base.servers);
    await seedValues(deps, move.fresh, { plan, bucket: bucketValues(old, key) });
    await writeRepoPlan(deps, plan, retarget);
  } catch (error) {
    await restoreOldConnection(deps.paths, { from: from.provider, to: provider });
    await endMoveServers(deps, undefined);
    throw error;
  }
  deps.reporter.success(
    `Started the move of ${old.app.name} to ${cloud}; opscrew/plan.yaml records each step.`,
  );
  await auditStep(move.base, "started", `move from ${from.provider} to ${provider}`);
  return move;
}

/** Goes on with the move that `plan` records. */
async function goOn(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: RetargetOptions,
): Promise<CloudMove> {
  const cloud = cloudNameOf(plan.target.provider);
  if (plan.retarget?.abort !== undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The move to ${cloud} is being aborted, so it cannot continue.`,
      { hint: FINISH_ABORT_HINT },
    );
  }
  if (options.to !== undefined && options.to !== plan.target.provider) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `A move to ${cloud} is already in progress, so OpsCrew will not start another one.`,
      { hint: `Run \`${RUN_COMMAND}\` to continue it, or \`${ABORT_COMMAND}\` to undo it.` },
    );
  }
  if (options.serverLost !== undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew can't go on with a move to ${cloud} without its old server. Nothing was changed.`,
      {
        hint: "Start that server again, then run the command without --server-lost.",
      },
    );
  }
  if (options.option !== undefined || options.empty !== undefined) {
    deps.reporter.warn(
      `Only a move's start uses --option and --empty; the move to ${cloud} continues as it started.`,
    );
  }
  const { side, old } = await recordedSide(deps, plan, {
    command: RUN_COMMAND,
    ...(options.services === undefined ? {} : { services: options.services }),
  });
  await requireNobodyThere(side);
  // Users first: a window that was cut left the old app stopped.
  await clearInterrupted(side);
  const move = await openCloudMove(side, old, options);
  if (stepBefore(moveOf(move.base).step, "migrated")) await requireOldSideOpen(move.base, "run");
  return move;
}

async function runSteps(move: CloudMove, options: CloudRunOptions): Promise<RetargetResult> {
  for (;;) {
    let stop: RetargetResult | undefined;
    switch (moveOf(move.base).step) {
      case "started":
      case "renamed":
        stop = await makeStep(move);
        break;
      case "created":
        stop = await deployStep(move);
        break;
      case "deployed":
        stop = await windowStep(move, options);
        break;
      case "migrated":
        stop = await switchStep(move, options);
        break;
      case "switched":
        return settle(move);
    }
    if (stop !== undefined) return stop;
  }
}

/** Starts a move to `options.to` (or the requirements' cloud), or goes on with the one recorded. */
export async function runCloudMove(
  deps: PhaseDeps,
  plan: DeployPlan,
  to: ManagedCloudProvider,
  options: RetargetOptions,
): Promise<RetargetResult> {
  const move = inCloudMove(plan)
    ? await goOn(deps, plan, options)
    : await start(deps, plan, to, options);
  const result = await runSteps(move, options);
  warnUnusedApproval(move.base);
  return result;
}

/**
 * The cloud that a run of `opscrew retarget` for `plan` goes to: the recorded move's, else `--to`'s,
 * else the interview's; `undefined` for every other move.
 */
export async function cloudMoveOf(
  deps: PhaseDeps,
  plan: DeployPlan,
  to: RetargetOptions["to"],
): Promise<ManagedCloudProvider | undefined> {
  const { provider } = plan.target;
  if (inCloudMove(plan)) return isManagedCloudProvider(provider) ? provider : undefined;
  if (plan.retarget !== undefined || isManagedCloudProvider(provider)) return undefined;
  const wanted = to ?? (await readRequirements(deps))?.provider;
  if (wanted === undefined) return undefined;
  return isManagedCloudProvider(wanted) ? wanted : undefined;
}
