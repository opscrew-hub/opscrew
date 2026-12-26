/**
 * The steps of a move to a cloud (feature 104, plan.md decision 10), each one a `step` of
 * `opscrew/plan.yaml`: the infrastructure there and the domain's certificate (`created`), a trial
 * copy and the first deploy (`deployed`), the maintenance window (`migrated`) and the switch. The
 * old app serves until the window, and starts again when anything in it fails.
 */
import { resolveCname, resolveTxt } from "node:dns/promises";
import type { ManagedCloudProviderDefinition } from "@opscrew/contracts";
import {
  errorMessage,
  errorText,
  listText,
  normalizeHostName,
  OpsCrewError,
  upperFirst,
} from "@opscrew/core";
import {
  AwsTargetSchema,
  type DeployPlan,
  isCloudProvider,
  requireWebProcess,
} from "@opscrew/plan-schema";
import { withBinding } from "../azure/provision";
import { changeCheckPause } from "../check/pause";
import { workflowBranch } from "../environments/branches";
import { withDeploysPaused } from "../move/deploys";
import { managedCloudVariables } from "../provision/publish";
import { approveManagedDns, validationPairs } from "../shared/managed-dns";
import { pollUntil } from "../shared/wait";
import { requireOldSideOpen } from "./closed";
import { movedDatabase } from "./managed-check";
import {
  type CloudDatabase,
  loadCloud,
  lookAtCloud,
  MOVE_RUNS,
  type OldDump,
  requireCloudRoom,
  uploadToCloud,
} from "./managed-copy";
import { awaitApp } from "./managed-probe";
import {
  bringOldBack,
  clearLeft,
  cloudSides,
  deploysLeaveStopped,
  enabledBeside,
  isHalted,
  notBack,
  resumeCloud,
  startThere,
  stopBeside,
} from "./managed-rest";
import {
  type CloudMove,
  type CloudRunOptions,
  type CloudSide,
  cloudDatabaseOf,
  cloudOutputs,
  cloudZone,
  movingWorkflowText,
  noteMove,
  notHere,
  type OrStop,
  phasesOf,
  provisionCloud,
  readMoveRecord,
} from "./managed-side";
import { bringBack, emptyCopy, isWhole, keepTo, readyToSwitch, takeCopy } from "./managed-turn";
import { noteVisitors, sentAlready, visitorsAt } from "./managed-where";
import { auditMove, auditStep, moveOf, saveMove, waitsOf } from "./session";
import { moveSide, sideWords } from "./sides";
import { dumpMysqlDatabase, mysqlDumpVolume, removeMysqlDumpVolume } from "./sides/mysql";
import { dumpPostgres, moveDumpVolume, removeDumpVolume } from "./sides/postgres";
import type { SideDocker } from "./sides/types";
import {
  appliesNow,
  deploymentBranchSnapshot,
  dispatchAndWaitDeployWorkflow,
  pendingStop,
  proposeRenderedDeployFiles,
} from "./steps";
import { systemResolve, waitForUrl } from "./switch";
import {
  ABORT_COMMAND,
  approveCommand,
  DEPLOY_RUN_MINUTES,
  FINISH_COMMAND,
  MAINTENANCE_WINDOW_TITLE,
  RUN_COMMAND,
} from "./texts";
import type { RetargetResult } from "./types";
import { requireWholeData } from "./whole-data";
import {
  asOpsCrewError,
  audited,
  mysqlOn,
  postgresOn,
  quietly,
  removeLeftoverDumps,
  stepBefore,
  withoutAddresses,
} from "./window";

const MB_100 = 100 * 1024 ** 2;
const LISTENER = "edge.httpsListener=true";

/** Said with Azure's second plan: the domain has no certificate there before it. */
const UNTIL_BOUND = "Visitors see an error in the place of the app until this plan is applied.";

/** The minutes that a copy of `bytes` takes at most, before one showed how long it is. */
export const copyMinutes = (bytes: number): number => 10 + 2 * Math.ceil(bytes / MB_100);

/** Whether one more deploy follows the switch, for the workers and jobs. */
export const deploysTwice = (plan: DeployPlan): boolean =>
  deploysLeaveStopped(plan) && enabledBeside(plan).length > 0;

/** What the window's approval says of the workers and jobs: when they start, and how long they stand still. */
function besideWaits(plan: DeployPlan, cloud: string): string {
  const names = enabledBeside(plan);
  const [it, runs] = names.length === 1 ? ["it", "runs"] : ["them", "run"];
  const last = deploysTwice(plan)
    ? ` and deploys once more, which gives ${it} the app (about ${DEPLOY_RUN_MINUTES} minutes)`
    : "";
  return `After the switch, once the app answers its visitors on ${cloud}, OpsCrew starts ${listText(names)} there${last}. From step 1 until then ${listText(names)} ${runs} on neither side, so for longer than the minutes above.`;
}

const oldWords = ({ base }: Pick<CloudSide, "base">) => sideWords(moveOf(base).from.target, "old");

/** Said after a failure before the window: where the users are. */
const serves = (move: Pick<CloudSide, "base">) => `The app on ${oldWords(move)} still serves.`;

const healthPath = (plan: DeployPlan) => requireWebProcess(plan, "the move").healthPath;

const stop = (move: CloudMove, next: string[], pendingPlanHash?: string): RetargetResult => ({
  step: moveOf(move.base).step,
  done: false,
  ...(pendingPlanHash === undefined ? {} : { pendingPlanHash }),
  next,
});

/**
 * Said before a switch to a cloud that makes the domain's certificate only once the domain leads
 * there: Azure looks for it over HTTP or by its CNAME, and documents no other way for a Container
 * App. `undefined` where HTTPS is proved before the switch.
 */
export function httpsGap(plan: Pick<DeployPlan, "dns" | "target">, cloud: string) {
  const { domain } = plan.dns;
  if (plan.target.provider !== "azure" || domain === undefined) return undefined;
  return `${cloud} makes the certificate of ${domain} only once the domain leads there, with a second plan that you approve then. Until that one is applied, some minutes after the switch, visitors see an error in the place of the app. Browsers that remember that the site is HTTPS only (HSTS, which OpsCrew's web server and many others ask of them) let nobody past that error.`;
}

/**
 * `plan` with its load balancer serving HTTPS. AWS makes that listener only once the certificate is
 * there, so the first apply goes without it; Google Cloud's load balancer has it from the start.
 * @throws OpsCrewError when `option` has no load balancer that could.
 */
export function withHttps(
  plan: DeployPlan,
  plugin: ManagedCloudProviderDefinition,
  option: string,
): DeployPlan {
  const { target } = plan;
  if (target.provider === "aws") {
    const secured = plugin.applyOverrides?.({ target, setFlags: [LISTENER] }).target;
    const parsed = AwsTargetSchema.safeParse(secured);
    if (parsed.success && parsed.data.components.edge?.config.httpsListener === true) {
      return { ...plan, target: parsed.data };
    }
  } else if (target.provider !== "gcp") {
    return plan;
  } else if (target.components.edge?.service === "global-alb-cloud-cdn") {
    return plan;
  }
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${option} has no load balancer that serves ${plan.dns.domain} over HTTPS, so the domain can't move there. Nothing was changed.`,
    { hint: "Pick another option with --option, then run the same command again." },
  );
}

/** Where the app answers at the cloud, before its domain leads there. */
export async function addressOf(move: CloudMove): Promise<string> {
  const address = phasesOf(move).endpoint(await cloudOutputs(move));
  if (address === undefined) throw notHere(move);
  return address;
}

/** The records that prove the domain and aren't in public DNS yet: none once the move can go on. */
async function awaitRecords(
  move: CloudMove,
  domain: string,
  outputs: Record<string, unknown>,
): Promise<{ name: string; value: string }[]> {
  const { base } = move;
  // Azure's own is a TXT record, for which it takes the domain.
  const { asuid_validation_records: asuid } = outputs;
  const { resolveCname: cname = resolveCname, resolveTxt: txt = resolveTxt } = base.services;
  const lookup = async (name: string) =>
    asuid === undefined ? cname(name) : (await txt(name)).map((pieces) => pieces.join(""));
  const records = validationPairs(
    asuid ?? outputs.acm_validation_records ?? outputs.acme_validation_records,
  );
  if (records.length === 0) {
    throw new OpsCrewError(
      "PROVIDER_ERROR",
      `${move.cloud} named no DNS record that proves ${domain}. ${serves(move)}`,
      { hint: `Run \`${RUN_COMMAND}\` again.` },
    );
  }
  let left = records;
  const ask = async () => {
    const found = await Promise.all(
      records.map(({ name }) => lookup(normalizeHostName(name)).catch((): string[] => [])),
    );
    left = records.filter(
      ({ value }, i) => !found[i]?.map(normalizeHostName).includes(normalizeHostName(value)),
    );
    return left.length === 0 ? true : undefined;
  };
  await ask();
  // The user's own DNS may take hours: the next run looks again.
  if (left.length > 0 && move.plan.dns.provider === "cloudflare") {
    base.deps.reporter.step("Waiting until the record that proves the domain is in public DNS");
    await pollUntil(ask, {
      timeoutMs: 10 * 60_000,
      intervalMs: 15_000,
      ...waitsOf(base.services),
    });
  }
  return left;
}

/** Step `created`: the infrastructure, and the domain's HTTPS proved there. */
export async function makeStep(move: CloudMove): Promise<RetargetResult | undefined> {
  const { base, cloud, plan } = move;
  const { domain } = plan.dns;
  base.deps.reporter.step(`Creating the app's infrastructure on ${cloud}`);
  const made = await provisionCloud(move);
  if ("stop" in made) return made.stop;
  if (domain !== undefined) {
    const records = await awaitRecords(move, domain, made.value.outputs);
    if (records.length > 0) {
      const type = move.plan.target.provider === "azure" ? "TXT" : "CNAME";
      const lines = records.map(({ name, value }) => `  ${type} ${name} → ${value}`);
      return stop(
        move,
        move.plan.dns.provider === "cloudflare"
          ? [
              `The record that proves ${domain} isn't in public DNS yet. ${serves(move)}`,
              ...lines,
              `Run \`${RUN_COMMAND}\` again in a few minutes.`,
            ]
          : [
              `Create this record at your DNS provider. It proves ${domain} to ${cloud} and sends no visitor anywhere. ${serves(move)}`,
              ...lines,
              `Then run \`${RUN_COMMAND}\` again.`,
            ],
      );
    }
    const { plugin } = await phasesOf(move).plugin(move.fresh);
    const next = withHttps(move.plan, plugin, cloud);
    if (JSON.stringify(next.target) !== JSON.stringify(move.plan.target)) {
      move.plan = next;
      base.deps.reporter.step(`Turning on HTTPS for ${domain} on ${cloud}`);
      const secured = await provisionCloud(move);
      if ("stop" in secured) return secured.stop;
    }
  }
  // After the last apply, which would set their counts again. Only a placeholder ran until now.
  await stopBeside(move);
  if (domain !== undefined && httpsGap(plan, cloud) === undefined) {
    base.deps.reporter.step(`Checking the certificate of ${domain} on ${cloud}`);
    await awaitApp(
      base.services,
      { address: await addressOf(move), domain, path: healthPath(move.plan) },
      {
        // Google issues the certificate only now, and its load balancer takes a while to serve it.
        minutes: move.plan.target.provider === "gcp" ? 30 : 10,
        // Nothing is deployed there yet: any answer over a valid certificate will do.
        served: false,
        what: `${cloud} didn't serve ${domain} over HTTPS with a valid certificate`,
        unchanged: serves(move),
        hint: `Run \`${RUN_COMMAND}\` again: it goes on from here.`,
      },
    );
  }
  await saveMove(base, { ...moveOf(base), step: "created" });
  base.deps.reporter.success(`The app's infrastructure on ${cloud} is ready.`);
  await auditStep(base, "created", `infrastructure created on ${cloud}`);
  return undefined;
}

/** The size of the old side's database, on its disk. */
async function databaseBytes(move: CloudMove): Promise<number> {
  const name = movedDatabase(move.base.plan)?.name;
  const volumes = await moveSide(move.base, "old").volumes(move.base);
  return volumes.find(({ owner }) => owner === name)?.bytes ?? 0;
}

async function dumpOld(move: CloudMove, docker: SideDocker, sourceBytes: number): Promise<OldDump> {
  const { base } = move;
  const old = moveSide(base, "old");
  const database = movedDatabase(base.plan);
  if (database === undefined) throw new Error("The app has no database to copy.");
  const { name } = database;
  if (database.kind === "postgres") {
    const sha256 = await dumpPostgres(docker, await postgresOn(base, old, name));
    const dump = { volume: moveDumpVolume(base.plan.app.name), name: "app.dump" };
    return { dump, sha256, sourceBytes };
  }
  const login = { ...(await mysqlOn(base, old, { name, kind: "mysql" })), kind: "mysql" as const };
  const sha256 = await dumpMysqlDatabase(docker, login);
  return { dump: { volume: mysqlDumpVolume(login), name: "all.sql" }, sha256, sourceBytes };
}

/** Copies the old side's database to the cloud's, in the place of what is there. */
async function copyDatabase(
  move: CloudMove,
  db: CloudDatabase,
  docker: SideDocker,
  run: string,
  sourceBytes: number,
): Promise<void> {
  const { base, cloud } = move;
  const { deps, plan } = base;
  const words = oldWords(move);
  const name = movedDatabase(plan)?.name ?? "the database";
  try {
    deps.reporter.step(`Dumping ${name} on ${words}`);
    let dumped: OldDump | undefined;
    await audited(base, `dump ${name}`, words, async () => {
      dumped = await dumpOld(move, docker, sourceBytes);
    });
    if (dumped === undefined) throw new Error("No dump was made.");
    const dump = dumped;
    deps.reporter.step(`Sending the dump from ${words} to ${cloud}`);
    await audited(base, `send ${name}`, cloud, () => uploadToCloud(db, docker, run, dump));
    deps.reporter.step(`Loading the dump into the database on ${cloud}`);
    // Before it begins: a run that is cut here leaves a copy that the next one takes out.
    await cloudSides(move).note({ copy: "loading" });
    await audited(base, `load ${name}`, cloud, () => loadCloud(db, run, dump));
  } finally {
    const clean = await withoutAddresses(base);
    await quietly(base, clean, `remove the database's dump on ${words}`, () =>
      db.kind === "postgres"
        ? removeDumpVolume(docker.client, plan.app.name)
        : removeMysqlDumpVolume(docker.client, { app: plan.app.name, service: name }),
    );
  }
}

/** The copy while the old app serves: the proof that the database there takes this data. */
async function trialCopy(move: CloudMove): Promise<void> {
  const db = await cloudDatabaseOf(move);
  if (db === undefined || (await readMoveRecord(move)).trial === "cleared") return;
  const { base } = move;
  const old = moveSide(base, "old");
  await requireWholeData(base, old, "copy");
  const bytes = await databaseBytes(move);
  const docker = await old.docker(base);
  try {
    await emptyCopy(cloudSides(move));
    if ((await readMoveRecord(move)).trial === undefined) {
      requireCloudRoom(db, await lookAtCloud(db), bytes, serves(move));
      const from = base.deps.clock.now().getTime();
      await copyDatabase(move, db, docker, MOVE_RUNS.trial, bytes);
      const seconds = Math.max(0, (base.deps.clock.now().getTime() - from) / 1000);
      await noteMove(move, { trial: "loaded", seconds });
      await emptyCopy(cloudSides(move));
    }
  } finally {
    await docker.close();
  }
  await noteMove(move, { trial: "cleared" });
  base.deps.reporter.success(
    `The trial copy of the database went well, and is out of ${move.cloud}'s database again.`,
  );
}

/** The variables the deploy workflow signs in with that GitHub doesn't have, or has otherwise. */
async function missingVariables(move: CloudMove): Promise<string[]> {
  const { githubApi, github } = move.base;
  const values = phasesOf(move).signIn(await cloudOutputs(move));
  const missing: string[] = [];
  for (const { input, name, source } of managedCloudVariables(move.plan)) {
    const value = values[input];
    const there = await githubApi.getRepoVariable(github.owner, github.repo, name);
    if (value === undefined ? (there ?? "") !== "" : there?.trim() === value) continue;
    missing.push(`  ${name} = ${value ?? `(${source})`}`);
  }
  return missing;
}

/** The deploy workflow for the cloud in a pull request, and the variables it signs in with. */
async function publishWorkflow(move: CloudMove): Promise<RetargetResult | undefined> {
  const { base, cloud, plan } = move;
  const { deps, git, github } = base;
  const path = plan.cicd.workflowPath;
  const branch = workflowBranch(plan, github.defaultBranch);
  const { sha, read } = await deploymentBranchSnapshot(deps, branch);
  if (sha === undefined) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `OpsCrew couldn't fetch the branch ${branch} from GitHub. ${serves(move)}`,
      { hint: `Check that \`git fetch\` works here, then run \`${RUN_COMMAND}\` again.` },
    );
  }
  // What an abort proposes back, before the first proposal could be merged.
  if ((await readMoveRecord(move)).workflow === undefined) {
    await noteMove(move, { workflow: (await read(path)) ?? null });
  }
  const { plugin } = await phasesOf(move).plugin(move.fresh);
  const proposal = await proposeRenderedDeployFiles({
    deps,
    git,
    github,
    plan,
    files: [
      {
        path,
        content: await movingWorkflowText(move),
        kind: "workflow",
        ...(plugin.workflowTemplate === undefined ? {} : { template: plugin.workflowTemplate }),
      },
    ],
    readBranchFile: read,
    phase: "retarget",
  });
  const missing = await missingVariables(move);
  if (proposal.kind === "merged" && missing.length === 0) return undefined;
  return stop(move, [
    ...(missing.length === 0
      ? []
      : [
          `Add these variables in GitHub (https://github.com/${github.owner}/${github.repo}/settings/variables/actions), with which the deploy workflow signs in to ${cloud}:`,
          ...missing,
        ]),
    ...(proposal.kind === "merged"
      ? []
      : proposal.kind === "waiting"
        ? proposal.why
        : [
            `${proposal.merge}. From then on each push to ${branch} deploys to ${cloud}, and no longer to ${oldWords(move)}, whose app keeps serving.`,
          ]),
    `Then run \`${RUN_COMMAND}\` again (\`${ABORT_COMMAND}\` undoes the move).`,
  ]);
}

/** Runs the deploy workflow and waits until the app answers at the cloud's own address. */
async function deployThere(move: CloudMove, still: string): Promise<void> {
  const { base, cloud, plan } = move;
  const { deps, github, githubApi } = base;
  const released = plan.app.releaseCommand !== undefined;
  const again = `Open the run to see what failed${released ? " (of the release command it shows the last lines)" : ""} and push a fix, then run \`${RUN_COMMAND}\` again.`;
  await dispatchAndWaitDeployWorkflow({
    deps,
    github: { api: githubApi, owner: github.owner, repo: github.repo },
    plan,
    how: { inputs: {}, purpose: `for ${cloud}`, still, hint: again },
  });
  // Before the switch Azure knows the app by its own name alone.
  const domain = httpsGap(plan, cloud) === undefined ? plan.dns.domain : undefined;
  deps.reporter.step(`Checking the app on ${cloud} at its own address`);
  await awaitApp(
    base.services,
    { address: await addressOf(move), domain, path: healthPath(plan) },
    {
      minutes: 5,
      served: true,
      what: `The app on ${cloud} didn't answer well`,
      unchanged: still,
      hint: `Look at the app's logs on ${cloud} and push a fix, then run \`${RUN_COMMAND}\` again.`,
    },
  );
}

/**
 * Starts the workers and jobs there. Where the deploys so far left them out, one more gives them the
 * app: until then they run a sample that does nothing.
 */
async function startBeside(move: CloudMove, still: string): Promise<void> {
  await startThere(move, "beside");
  if ((await readMoveRecord(move)).undeployed !== true) return;
  await deployThere(move, still);
  await noteMove(move, { undeployed: false });
}

/** Step `deployed`: the trial copy, the deploy workflow, and the app there on an empty database. */
export async function deployStep(move: CloudMove): Promise<RetargetResult | undefined> {
  const { base, cloud } = move;
  await trialCopy(move);
  // Again before the workflow is there, which a merge runs by itself: nobody else may have started them.
  await stopBeside(move);
  await cloudSides(move).note({ to: "may-run" });
  const waits = await publishWorkflow(move);
  if (waits !== undefined) return waits;
  await deployThere(move, serves(move));
  await saveMove(base, { ...moveOf(base), step: "deployed" });
  base.deps.reporter.success(`The app runs on ${cloud}. ${serves(move)}`);
  await auditStep(base, "deployed", `the app answers on ${cloud}, at its own address`);
  return undefined;
}

type Switch = { stop: RetargetResult } | { write: (() => Promise<void>) | undefined };

/** Asks for the plan of the domain's records in Cloudflare, before anything stops. */
async function approveRecords(move: CloudMove, flags: string[]): Promise<Switch> {
  const { base, plan } = move;
  const gap = httpsGap(plan, move.cloud);
  if (gap !== undefined) base.deps.reporter.warn(gap);
  const zone = await cloudZone(move);
  if (zone === undefined) return { write: undefined };
  const { held } = await readMoveRecord(move);
  if (held === undefined || held.length === 0) throw notHere(move);
  const request = {
    app: plan.app.name,
    records: held,
    command: RUN_COMMAND,
    phase: "retarget" as const,
    takesOver: true,
  };
  const { deps } = base;
  if (!deps.interactive) {
    const { pendingHash } = await approveManagedDns(deps, zone, { ...request, planOnly: true });
    if (pendingHash === undefined) return { write: undefined };
    if (!appliesNow(base, pendingHash)) return { stop: pendingStop(base, pendingHash, flags) };
  }
  const { write } = await approveManagedDns(deps, zone, { ...request, planOnly: false });
  return { write };
}

/** The record the user changes at their own DNS provider, or the address their users go to. */
async function recordLines(move: CloudMove): Promise<string[]> {
  const { domain } = move.plan.dns;
  if (domain === undefined) {
    const address = await addressOf(move);
    const url = address.includes("://") ? address : `http://${address}`;
    return [`The app's new address is ${url}. Tell your users (or update the links) to use it.`];
  }
  const { held } = await readMoveRecord(move);
  if (held === undefined || held.length === 0) throw notHere(move);
  const { static_ip: root } = await cloudOutputs(move);
  return [
    `Put this in the place of ${domain}'s A, AAAA and CNAME records at your DNS provider:`,
    ...held.map(({ type, name, content }) => `  ${type} ${name} → ${content}`),
    ...(!held.some(({ type, name }) => type === "CNAME" && name === domain)
      ? []
      : move.plan.target.provider === "azure" && typeof root === "string"
        ? [
            `If ${domain} is the root of its zone (example.com, not app.example.com), put this there instead:`,
            `  A ${domain} → ${root}`,
          ]
        : [
            "A domain without a subdomain takes a CNAME only at some providers (often called ALIAS, ANAME or CNAME flattening).",
          ]),
  ];
}

/**
 * Starts the old app again after `error` and gives the error to throw. Where the visitors are, or may
 * be, at the cloud already, it starts nothing: the move stays where it is.
 */
async function backToOld(move: CloudMove, error: unknown, what: string): Promise<OpsCrewError> {
  const { base, cloud } = move;
  const cause = asOpsCrewError(error);
  const clean = await withoutAddresses(base);
  const why = base.deps.redactor.redact(clean(cause.message));
  const stopped = moveOf(base).oldAppStoppedAt !== undefined;
  const before = `${what}: ${why.replace(/\.$/, "")}. `;
  if (moveOf(base).step === "migrated") {
    const { domain } = move.plan.dns;
    const { at, error: look } = await noteVisitors(move);
    if (at !== "old") {
      const reason =
        look === undefined
          ? "from this computer its addresses are neither side's, as behind a proxy"
          : base.deps.redactor.redact(clean(errorText(look))).replace(/\.$/, "");
      const where =
        at === "cloud"
          ? `${domain} leads to ${cloud} already.`
          : `It isn't known whether ${domain} leads to ${cloud} now (${reason}).`;
      const started = stopped
        ? `OpsCrew started and stopped nothing: the app on ${oldWords(move)} stays stopped, and the one on ${cloud} runs with its data.`
        : `The app runs on both sides.`;
      const back =
        at === "cloud" || move.plan.dns.provider === "cloudflare"
          ? `\`${ABORT_COMMAND}\` goes back.`
          : `\`${ABORT_COMMAND}\` goes back; it asks you to type the domain where OpsCrew can't see that it leads there.`;
      return new OpsCrewError(cause.code, `${before}${where} ${started}`, {
        hint: `Run \`${RUN_COMMAND}\` again: it looks again and goes on from there. ${back}`,
        cause: error,
      });
    }
  }
  if (stopped) await bringOldBack(move, before);
  return new OpsCrewError(cause.code, `${before}${serves(move)}`, {
    hint: `${cause.hint === undefined ? "" : `${cause.hint} `}\`${RUN_COMMAND}\` tries again, and \`${ABORT_COMMAND}\` undoes the move.`,
    cause: error,
  });
}

/** What runs in the window, with the old app stopped: any failure starts it again. */
async function copyInWindow(
  move: CloudMove,
  db: CloudDatabase,
  docker: SideDocker,
  minutes: number,
): Promise<void> {
  const { base } = move;
  const { deps, github, plan, services } = base;
  const old = moveSide(base, "old");
  const words = oldWords(move);
  const sides = cloudSides(move);
  await withDeploysPaused(deps, github, plan, services, RUN_COMMAND, async () => {
    await requireOldSideOpen(base, "window");
    await requireWholeData(base, old, "copy");
    if ((await changeCheckPause(deps, github, plan, "retarget", "retarget")) === "refused") {
      throw new OpsCrewError(
        "APPROVAL_REFUSED",
        `The scheduled check was not paused, so it would open an issue while the app is offline for the copy. Nothing was changed. ${serves(move)}`,
        {
          hint: `Run \`${RUN_COMMAND}\` again and approve the pause, or \`${ABORT_COMMAND}\` to undo the move.`,
        },
      );
    }
    await auditMove(base, {
      kind: "remote-exec",
      action: "maintenance window",
      target: words,
      decision: "approved",
      detail: `maintenance window started, about ${minutes} minutes`,
    });
    const copied = await takeCopy(sides, async () =>
      copyDatabase(move, db, docker, MOVE_RUNS.window, await databaseBytes(move)),
    );
    if (copied === undefined) {
      throw new OpsCrewError(
        "COMMAND_FAILED",
        `OpsCrew couldn't read whether the app on ${words} stayed stopped while its data was copied, so the copy may miss what it wrote`,
        { hint: `Check that Docker answers on ${words}.` },
      );
    }
    if (!copied) {
      throw new OpsCrewError(
        "COMMAND_FAILED",
        `The app on ${words} was started again while its data was copied, so the copy may miss what it wrote`,
        { hint: `Check what starts it there, such as a deploy or a person.` },
      );
    }
  });
  await releaseThere(move);
}

/** The end of the window: the app there takes over its whole copy of the data. */
async function releaseThere(move: CloudMove): Promise<void> {
  const { base, cloud } = move;
  const words = oldWords(move);
  const sides = cloudSides(move);
  await sides.note({ to: "may-run" });
  // An earlier window that failed stopped it.
  await startThere(move, "web");
  // With the deploys on again: this one runs the release command on the copied data, then starts the
  // app there on it.
  await deployThere(move, "Nothing was switched.");
  await sides.note({ copy: "released" });
  await saveMove(base, { ...moveOf(base), step: "migrated" });
  base.deps.reporter.success(
    `The app runs on ${cloud} with its data. The one on ${words} is stopped.`,
  );
  await auditStep(base, "migrated", `data copied to ${cloud}; the old app stays stopped`);
}

/**
 * Goes on with a window that was cut once its copy was whole, where the old side can't run the app any
 * more: that copy is the app's data now.
 */
async function goOnWithCopy(
  move: CloudMove,
  options: CloudRunOptions,
): Promise<RetargetResult | undefined> {
  const { deps, github, plan, services } = move.base;
  const approved = await approveRecords(move, []);
  if ("stop" in approved) return whileOffline(move, approved.stop);
  try {
    // The cut window may have left them paused.
    await withDeploysPaused(deps, github, plan, services, RUN_COMMAND, async () => undefined);
    await releaseThere(move);
  } catch (error) {
    throw await backToOld(move, error, "The maintenance window failed");
  }
  return sendVisitors(move, options, approved.write);
}

/** Step `migrated`: the maintenance window, and the switch right after it. */
export async function windowStep(
  move: CloudMove,
  options: CloudRunOptions,
): Promise<RetargetResult | undefined> {
  const { base, cloud, plan } = move;
  const { deps } = base;
  const words = oldWords(move);
  const db = await cloudDatabaseOf(move);
  if (db === undefined) {
    await saveMove(base, { ...moveOf(base), step: "migrated" });
    await auditStep(base, "migrated", "the app has no data to copy");
    return undefined;
  }
  const sides = cloudSides(move);
  const turn = await sides.read();
  if (isWhole(turn) && turn.from === "stopped") return goOnWithCopy(move, options);
  const docker = await moveSide(base, "old").docker(base);
  try {
    // A window that was cut left its copy, which the app there must not work on.
    await emptyCopy(sides);
    requireCloudRoom(db, await lookAtCloud(db), await databaseBytes(move), serves(move));
    const { seconds } = await readMoveRecord(move);
    const beside = enabledBeside(plan);
    const minutes =
      seconds === undefined
        ? copyMinutes(await databaseBytes(move))
        : Math.ceil(seconds / 60) + DEPLOY_RUN_MINUTES + 1;
    const byHand = plan.dns.provider !== "cloudflare";
    const after = byHand
      ? `, and stays offline until ${plan.dns.domain === undefined ? "your users use the new address" : "your DNS change has reached your users"}`
      : "";
    const gap = httpsGap(plan, cloud);
    const approved = await approveRecords(move, ["--allow-downtime"]);
    if ("stop" in approved) return approved.stop;
    if (!deps.interactive && options.allowDowntime !== true) {
      const { approvePlanHash: hash } = options;
      const command =
        hash === undefined
          ? `${RUN_COMMAND} --allow-downtime`
          : approveCommand(RUN_COMMAND, hash, ["--allow-downtime"]);
      return stop(
        move,
        [
          `The next step stops ${plan.app.name} on ${words} for about ${minutes} minutes while its database is copied to ${cloud}${after}.`,
          ...(gap === undefined ? [] : [gap]),
          `Run \`${command}\` when that is acceptable, or \`${ABORT_COMMAND}\` to undo the move.`,
        ],
        hash,
      );
    }
    const approval = await deps.approvals.request({
      kind: "remote-exec",
      title: `${MAINTENANCE_WINDOW_TITLE} stop ${plan.app.name} on ${words} and copy its database to ${cloud} (about ${minutes} minutes of downtime)`,
      details: [
        `1. Stop the app, its workers and its cron on ${words}. Its database keeps running and is only read.`,
        `2. Dump the database there, send the dump to ${cloud} and load it, in the place of what the app on ${cloud} has now.`,
        plan.app.releaseCommand === undefined
          ? `3. Deploy the app on ${cloud} again and check it at its own address.`
          : `3. Deploy the app on ${cloud} again, which first runs the release command (app.releaseCommand) on the copied data, and check it at its own address. What that command takes on all the data comes on top of the minutes above.`,
        `If a step fails, the app on ${words} starts again with its data as it was.`,
        ...(byHand ? [`The app is offline for that long${after}.`] : []),
        ...(beside.length === 0 ? [] : [besideWaits(plan, cloud)]),
        ...(gap === undefined ? [] : [gap]),
      ].join("\n"),
    });
    if (!approval.approved) {
      throw new OpsCrewError(
        "APPROVAL_REFUSED",
        `The maintenance window was not approved. ${serves(move)}`,
        {
          hint: `Run \`${RUN_COMMAND}\` again when the downtime is acceptable (\`--allow-downtime\` in scripts), or \`${ABORT_COMMAND}\` to undo the move.`,
        },
      );
    }
    try {
      await copyInWindow(move, db, docker, minutes);
    } catch (error) {
      if (moveOf(base).oldAppStoppedAt === undefined) throw error;
      throw await backToOld(move, error, "The maintenance window failed");
    }
    return sendVisitors(move, options, approved.write);
  } finally {
    await docker.close();
  }
}

/** Step `switched`, on its own: a run that stopped between the window and the switch, or no data. */
export async function switchStep(
  move: CloudMove,
  options: CloudRunOptions,
): Promise<RetargetResult | undefined> {
  let approved: Switch;
  try {
    approved = await approveRecords(move, []);
  } catch (error) {
    throw await backToOld(move, error, "The switch stopped");
  }
  if ("stop" in approved) {
    return moveOf(move.base).oldAppStoppedAt === undefined
      ? approved.stop
      : whileOffline(move, approved.stop);
  }
  return sendVisitors(move, options, approved.write);
}

/** `waits`, with the old app stopped and its data at the cloud. */
const whileOffline = (move: CloudMove, waits: RetargetResult): RetargetResult => ({
  ...waits,
  next: [
    `Your app is offline until the switch: ${oldWords(move)} has it stopped, and its data is on ${move.cloud}.`,
    ...waits.next,
  ],
});

/** The user's own change of the record: asked in a terminal, `--dns-switched` in a script. */
async function switchedByHand(
  move: CloudMove,
  options: CloudRunOptions,
): Promise<RetargetResult | undefined> {
  const { base, cloud, plan } = move;
  const { deps } = base;
  const lines = await recordLines(move);
  // From here on the domain may lead to the cloud without a word to OpsCrew.
  await cloudSides(move).note({ visitors: "unsure", newest: "to" });
  const offline =
    moveOf(base).oldAppStoppedAt === undefined
      ? []
      : [`The app on ${oldWords(move)} is stopped, so your users are offline until then.`];
  if (options.dnsSwitched === true) {
    await auditMove(base, {
      kind: "approval",
      actor: "user",
      action: "dns-switched",
      target: cloud,
      decision: "approved",
      detail: `the user confirmed the switch to ${cloud} with --dns-switched`,
    });
    return undefined;
  }
  if (!deps.interactive) {
    deps.reporter.info(lines.join("\n"));
    return stop(move, [...offline, ...lines, `Then run \`${RUN_COMMAND} --dns-switched\`.`]);
  }
  const approval = await deps.approvals.request({
    kind: "remote-exec",
    title: `Switch ${plan.app.name} to ${cloud}`,
    details: [...lines, "", ...offline, "Confirm once you made this change."].join("\n"),
  });
  if (approval.approved) return undefined;
  throw await backToOld(
    move,
    new OpsCrewError("APPROVAL_REFUSED", "The switch was not confirmed."),
    "Nothing was switched",
  );
}

/**
 * Notes the domain's records as they are, for the way back: before each attempt again, as the user may
 * change them between two, unless an earlier one wrote.
 */
async function noteRecordsBefore(move: CloudMove): Promise<void> {
  const zone = await cloudZone(move);
  const { domain } = move.plan.dns;
  if (zone === undefined || domain === undefined) return;
  if (await sentAlready(move)) return;
  const listed = await zone.client.listDnsRecords(zone.zoneId, { name: normalizeHostName(domain) });
  const before = listed.flatMap(({ type, name, content, proxied, comment }) =>
    type === "A" || type === "AAAA" || type === "CNAME"
      ? [
          {
            type,
            name,
            content,
            proxied: proxied === true,
            ...(comment ? { comment } : {}),
          } as const,
        ]
      : [],
  );
  await noteMove(move, { before });
}

/** Sends the visitors to the cloud and records it. */
async function sendVisitors(
  move: CloudMove,
  options: CloudRunOptions,
  write: (() => Promise<void>) | undefined,
): Promise<RetargetResult | undefined> {
  const { base, cloud } = move;
  const sides = cloudSides(move);
  if (sides.data) {
    try {
      await readyToSwitch(sides);
    } catch (error) {
      throw await backToOld(move, error, "The switch stopped");
    }
  }
  try {
    // Before the user is asked: from the user's own change on there is no way back here.
    await requireOldSideOpen(base, "switch");
    if (write !== undefined) {
      await noteRecordsBefore(move);
      await sides.note({ visitors: "unsure", newest: "to" });
      await write();
    }
  } catch (error) {
    if ((await visitorsAt(move)).at !== "cloud") {
      throw await backToOld(move, error, "The switch failed");
    }
    const clean = await withoutAddresses(base);
    const why = base.deps.redactor.redact(clean(errorText(error))).replace(/\.$/, "");
    base.deps.reporter.warn(
      `${upperFirst(why)}. ${move.plan.dns.domain} leads to ${cloud} already, so the move goes on.`,
    );
  }
  if ((await cloudZone(move)) === undefined) {
    const waits = await switchedByHand(move, options);
    if (waits !== undefined) return waits;
  }
  await sides.note({ visitors: "to", newest: "to" });
  await saveMove(base, { ...moveOf(base), step: "switched" });
  await auditStep(base, "switched", `traffic goes to ${cloud}`);
  return undefined;
}

/** What `--abort` loses after the switch, in one sentence. */
export const lostByAbort = (move: Pick<CloudSide, "base" | "cloud">): string =>
  movedDatabase(move.base.plan) === undefined
    ? ""
    : ` What the app wrote on ${move.cloud} is lost with that.`;

/**
 * Azure's last step: a provision that binds the domain, which leads there now, and makes its
 * certificate, by a plan of its own. Once done it isn't asked again.
 */
async function bindDomain(move: CloudMove): Promise<RetargetResult | undefined> {
  const { base, cloud, plan } = move;
  const { domain, provider } = plan.dns;
  const { target } = plan;
  if (domain === undefined || target.provider !== "azure") return undefined;
  if ((await readMoveRecord(move)).bound === true) return undefined;
  if (provider !== "cloudflare") {
    // How Azure checks the domain: by its CNAME, or over HTTP where it has an address (its zone's root).
    const lookup = base.services.resolveCname ?? resolveCname;
    const named = (await lookup(domain).catch((): string[] => [])).length > 0;
    const next = withBinding(target, !named);
    if (named) delete next.components.compute?.config.customDomainValidation;
    move.plan = { ...plan, target: next };
  }
  base.deps.reporter.step(
    `Binding ${domain} to the app on ${cloud}, with its certificate (this can take several minutes)`,
  );
  const made = await provisionCloud(move, false);
  if ("stop" in made) {
    const { next, ...stopped } = made.stop;
    return {
      ...stopped,
      next: [`${domain} leads to ${cloud} already. ${UNTIL_BOUND}`, ...next],
    };
  }
  if (!made.value.domainBound) {
    throw new OpsCrewError("PROVIDER_ERROR", `${cloud} has no plan that binds ${domain}`);
  }
  await noteMove(move, { bound: true });
  return undefined;
}

/**
 * After the switch: stops unless the app answers at its domain from the cloud, then stops an old app
 * that still runs (one with no data to copy). Asked again before `--finish` deletes the old side.
 */
export async function requireServed(move: CloudMove): Promise<OrStop<string>> {
  const { base, cloud, plan } = move;
  const { deps, services, servers } = base;
  const { domain } = plan.dns;
  const waits = waitsOf(services);
  // A way back that was undone halfway left it stopped.
  await resumeCloud(move);
  const names = listText(enabledBeside(plan));
  const { stopped } = await readMoveRecord(move);
  const waiting =
    (stopped?.workers ?? stopped?.jobs) === undefined
      ? ""
      : ` Until it is, OpsCrew doesn't start ${names} there.`;
  const refuse = (problem: string, hint: string) =>
    new OpsCrewError(
      "COMMAND_FAILED",
      `The switch to ${cloud} is recorded, but the app isn't served from there yet: ${problem}. The app's old side is kept.${waiting}`,
      {
        hint: `${hint} Then run \`${base.command}\` again. \`${ABORT_COMMAND}\` goes back.${lostByAbort(move)}`,
      },
    );
  const address = await addressOf(move);
  const site =
    domain === undefined
      ? address.includes("://")
        ? address
        : `http://${address}`
      : `https://${domain}`;
  if (domain !== undefined) {
    const old = [servers.from?.ipv4, servers.from?.ipv6].filter((ip) => ip !== undefined);
    const resolve = services.resolve ?? systemResolve;
    let leads: string[] = [];
    deps.reporter.step(`Checking that ${domain} no longer leads to ${oldWords(move)}`);
    const moved = await pollUntil(
      async () => {
        // A name that doesn't resolve yet is what the check below says.
        leads = (await resolve(domain).catch(() => [])).filter((ip) => old.includes(ip));
        return leads.length === 0 ? true : undefined;
      },
      { timeoutMs: 5 * 60_000, intervalMs: 10_000, ...waits },
    );
    if (moved !== true) {
      throw refuse(
        `${domain} still leads to ${oldWords(move)} from this computer`,
        plan.dns.provider === "cloudflare"
          ? "The change takes a few minutes to reach every DNS server."
          : "Change the record at your DNS provider and wait until it reaches this computer.",
      );
    }
  }
  try {
    const waits = await bindDomain(move);
    if (waits !== undefined) return { stop: waits };
  } catch (error) {
    const why = deps.redactor.redact(errorMessage(error)).replace(/\.$/, "");
    const { code, hint } = asOpsCrewError(error);
    const declined = code === "PLAN_NOT_APPROVED" || code === "APPROVAL_REFUSED";
    throw refuse(
      `${domain} isn't bound to the app there, so it has no HTTPS (${why})`,
      declined
        ? `Approve that plan when it is shown again. ${UNTIL_BOUND}`
        : // During a move it is the move that provisions.
          (hint?.replaceAll("`opscrew provision`", `\`${base.command}\``) ??
            "The records of a domain can take a while to reach the cloud."),
    );
  }
  const check = `${site}${healthPath(plan)}`;
  deps.reporter.step(`Checking the app at ${check} (up to 5 minutes)`);
  const answer = await waitForUrl(deps.fetch, check, waits);
  if (!answer.ok) {
    const last = answer.last === undefined ? "" : ` (last answer: ${answer.last})`;
    throw refuse(
      deps.redactor.redact(`it didn't answer at ${check} within 5 minutes${last}`),
      `Look at the app's logs on ${cloud}.`,
    );
  }
  const sides = cloudSides(move);
  try {
    await keepTo(sides);
  } catch (error) {
    if (sides.data) throw error;
    const clean = await withoutAddresses(base);
    const reason = deps.redactor.redact(clean(errorText(error)));
    throw refuse(
      `the app on ${oldWords(move)} still runs beside it (${reason})`,
      "Check that server.",
    );
  }
  // Only now: what they do can't be lost without a word any more, and the old ones are stopped.
  await startBeside(move, `The app runs on ${cloud}, and ${names} may not yet.`);
  return { value: site };
}

/** The end of `opscrew retarget`: the app is served from the cloud. */
export async function settle(move: CloudMove): Promise<RetargetResult> {
  const { base, cloud, plan } = move;
  const served = await requireServed(move);
  if ("stop" in served) return served.stop;
  const site = served.value;
  const from = moveOf(base).from.target;
  const words = oldWords(move);
  base.deps.reporter.success(`${plan.app.name} now runs on ${cloud} at ${site}.`);
  return {
    step: "switched",
    done: true,
    next: [
      `Check your app at ${site}.`,
      isCloudProvider(from.provider)
        ? `When you are happy with it, run \`${FINISH_COMMAND}\` to delete ${words} (it is billed until then).`
        : `When you are happy with it, run \`${FINISH_COMMAND}\` to remove the app from ${words}.`,
      `Until then \`${ABORT_COMMAND}\` brings the app on ${words} back.${lostByAbort(move)}`,
    ],
  };
}

/**
 * Before a run goes on: one app runs again. A window that was cut left the old one stopped, so it
 * starts first. Where it can't, and the copy is whole, the move goes on to the cloud with that. After
 * the window it is the app there that a way back which was cut left stopped.
 */
export async function clearInterrupted(side: CloudSide): Promise<void> {
  const { base, cloud } = side;
  const { oldAppStoppedAt, step } = moveOf(base);
  if (!stepBefore(step, "migrated")) return resumeCloud(side);
  if (oldAppStoppedAt !== undefined) {
    base.deps.reporter.warn(
      `An earlier run stopped in the maintenance window. OpsCrew starts the app on ${oldWords(side)} again first; the window is repeated with a fresh copy.`,
    );
    // An old app that runs again may have died since, with a whole copy left.
  } else if (!isWhole(await cloudSides(side).read())) return;
  const halted = await isHalted(side);
  const brought = await bringBack(cloudSides(side));
  if (brought.at === "from") {
    await clearLeft(side);
    await removeLeftoverDumps(base, ["old"]);
    return;
  }
  const why = await notBack(side, brought, { halted });
  if (brought.at === "nowhere") throw why;
  base.deps.reporter.warn(
    `${why.message} The move goes on to ${cloud} with the copy it has, which is whole.`,
  );
}

/**
 * Before a window begins again: the user may have changed the domain's record since the last one. Where
 * visitors are at the cloud, on an app that runs, the new copy would replace what they wrote there.
 */
export async function requireNobodyThere(side: CloudSide): Promise<void> {
  const { base, cloud } = side;
  if (!stepBefore(moveOf(base).step, "migrated")) return;
  // Also where OpsCrew stopped the app there: a push or a person may have started it again.
  if ((await cloudSides(side).read()).visitors === "from") return;
  if ((await visitorsAt(side)).at !== "cloud") return;
  const { domain } = side.plan.dns;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${domain} leads to ${cloud} already, but the last maintenance window didn't end, so the data has to be copied again. That would replace what visitors wrote there. Nothing was changed.`,
    {
      hint: `Point ${domain} at ${oldWords(side)} again at your DNS provider, then run \`${RUN_COMMAND}\` again. \`${ABORT_COMMAND}\` undoes the move and asks first.`,
    },
  );
}
