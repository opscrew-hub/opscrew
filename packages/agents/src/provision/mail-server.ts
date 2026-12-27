/**
 * `opscrew provision` for a mail server (feature 103): the server and its address record through
 * the infrastructure plan, mailcow through host steps that keep every port on the server itself
 * until its published admin password is refused, then the mail domain's DNS records. Nothing is
 * built or deployed, so there is no workflow, deploy secret or pull request. Each change is a plan
 * approved by its hash, and a run that stopped goes on from what the server says is there.
 */
import { join } from "node:path";
import type { GitClient } from "@opscrew/connector-github";
import {
  type HostFinding,
  type MailcowFacts,
  mailcowBlockers,
  planMailcow,
  withMailcowSnapshots,
} from "@opscrew/connector-ssh-host";
import type { ApprovalRecord, IacEngine } from "@opscrew/contracts";
import { listText, OpsCrewError } from "@opscrew/core";
import { MAILCOW, renderBackups, rootMainFile, withServerImports } from "@opscrew/iac-templates";
import {
  APP_SERVER,
  backupsBucketOf,
  type CloudProvider,
  type DeployPlan,
  isCloudTarget,
  type MailServer,
  onGitHub,
  type Requirements,
  snapshotOffsiteOf,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { setupFeeOf } from "../design/cost";
import { outgoingMailText } from "../design/mail-server";
import { resolveCatalog } from "../design/run";
import {
  type MailDkim,
  type MailDnsOutcome,
  mailDnsRecords,
  mailRecordText,
  syncMailDns,
} from "../domain/mail-dns";
import { spfPartsOf } from "../domain/mail-spf";
import { planProvider, providerProfile, vpsConnector } from "../providers";
import { refreshRecoveryCopy } from "../secrets";
import { keyHandoverNote, knownRecipients } from "../secrets/store";
import {
  addressFromOutputs,
  approvalEntry,
  approveAndApplyHostPlan,
  approveAndWriteRenderedFiles,
  continuesHint,
  createsServer,
  ensureDeployKey,
  infrastructureOutputs,
  type NewServerRepair,
  type PlanApproval,
  readyNewServer,
  recordOwnServer,
  recordServerAddress,
  requireNoBlockers,
  type ServerAddress,
  serverAddress,
  writePlanIfChanged,
  writeRenderedFiles,
} from "../shared";
import { detectProjectGitPlatform } from "../shared/git-platform";
import { repositoryPrivate } from "../shared/github";
import { requireDeployedMailName } from "../shared/mail-server";
import { readOwnServerRecord } from "../shared/own-server";
import { withAppliedWebPorts } from "../shared/provisioned-plan";
import { serversToMake } from "../shared/servers";
import {
  createdByOpsCrew,
  deployMailShell,
  type MailServerShell,
  mailSnapshotsOf,
  readMailcow,
  savedPasswordChanged,
  savedPasswordText,
} from "../status/mailcow";
import { adoptApproved, adoptedTarget, adoptionNotes, requireAdoptableServer } from "./adopted";
import {
  cancelApprovalNotes,
  cancelFailedNote,
  cancelledByPlan,
  givenServers,
  showCancelDates,
  shutDownCancelled,
} from "./cancel";
import {
  createdHandOffPending,
  createdStop,
  createdTarget,
  handOffCreated,
  requireNoUnknownServer,
  withCurrentAddress,
} from "./created";
import { checkProvider, setupCloudflare, setupGitHub } from "./credentials";
import { judgedByPlan, refuseFixedResize, requireNoSmallerDisk, tfvarsText } from "./disk-guard";
import { mailcowApplySecrets, mailcowSecretsFile, readMailcowSecrets } from "./mailcow-secrets";
import { checkOffsiteWriteOnServers } from "./offsite-check";
import { orderedServerFollows, ordersServer, rebuildOrdered, resolveEarlierOrder } from "./ordered";
import {
  applyOwnHostPlan,
  connectForProvision,
  type OwnServerRun,
  ownEngineEnv,
  ownTarget,
  prepareOwnServer,
} from "./own";
import { findSavedPlan, planAndApply } from "./plan-apply";
import { plannedImports } from "./plan-json";
import { follows } from "./plan-steps";
import { deploymentFiles, deploymentRenderContext, requireSavedWebPorts } from "./render";
import { type LastRootFiles, lastRootFiles } from "./root-files";
import { sharedCloudflareClient } from "./shared-cloudflare";
import {
  currentOutputs,
  deploymentRecord,
  type ProvisionPhase,
  provisionEngine,
  type SavedInfrastructureHashes,
  withLearnedZone,
} from "./steps";
import {
  applyBackups,
  bucketKeyOf,
  offsiteEnvFile,
  offsitePreflight,
  offsiteSetup,
} from "./storage";
import {
  clearApplyMarker,
  lostServers,
  markApplyStarted,
  NOTHING_LOST,
  requireNoEarlierSetup,
  takeoverNotes,
} from "./takeover";
import type {
  LaterPlan,
  MailServerOutcome,
  ProvisionOptions,
  ProvisionResult,
  SavedPlan,
} from "./types";

/** What provision's own flow hands over once its first checks passed. */
export interface MailServerRun {
  plan: DeployPlan;
  mail: MailServer;
  requirements: Requirements | undefined;
  git: GitClient;
  phase: ProvisionPhase;
  /** Puts the last run's infrastructure files back when this run stops before its plan. */
  lastFiles: LastRootFiles;
  /** The command again for this environment. */
  command: string;
  /** The saved infrastructure plan the `--approve` hashes name. */
  saved: SavedInfrastructureHashes;
  /** Reads the server's address again after a failed apply. */
  refreshAddress: (
    engine: IacEngine,
    dir: string,
    env: Record<string, string | undefined>,
  ) => Promise<void>;
  /** The repair of a new cloud server whose first boot failed. */
  repair: (outputs: Record<string, unknown>, sshPublicKey: string) => NewServerRepair | undefined;
}

/** The mail server's shell on a server of the user's own, over its connected admin login. */
function ownMailShell(run: Pick<OwnServerRun, "session" | "facts" | "host">): MailServerShell {
  const { privilege } = run.facts;
  if (privilege !== "root" && privilege !== "sudo") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "The login to your server can't become root without a password, which mailcow's installer needs. Nothing was changed.",
      { hint: "Give the login passwordless sudo, or use root's, then run the command again." },
    );
  }
  return {
    remote: run.session.remote,
    privilege,
    apply: (...input) => run.host.apply(...input),
    words: "your server",
  };
}

/** Stops on `findings` before anything changes. */
function requireNone(
  app: string,
  findings: readonly HostFinding[],
  where: { server: string; command: string },
): void {
  requireNoBlockers(
    { schemaVersion: 1, purpose: "setup", app, findings: [...findings], steps: [] },
    where,
  );
}

/** What the approval of mailcow's host plan says first. */
const MAILCOW_INTRO = [
  "OpsCrew runs mailcow's own installer, as root, from the release and commit below. Three of mailcow's containers can control the whole server.",
  "mailcow starts with a published admin password. Its ports answer only on the server itself until OpsCrew has replaced that password and mailcow refuses it.",
];

/** Stands for the off-server copy's key in a plan made before it exists; never sent. */
const KEY_TO_COME = "the key follows";

/**
 * mailcow's host plan, its snapshots' files included: shown, approved by its hash and applied; `undefined` with `planOnly` while
 * the server's own setup still has to install Docker.
 */
async function mailcowHostPlan(
  deps: PhaseDeps,
  shell: MailServerShell,
  input: {
    plan: DeployPlan;
    mail: MailServer;
    current: MailcowFacts;
    command: string;
    phase: ProvisionPhase;
    planOnly: boolean;
    /** `offsite.env`'s text while the copy off the server is on. */
    offsiteEnv: string | undefined;
  },
) {
  const { plan, mail, current, command, phase, planOnly, offsiteEnv } = input;
  if (planOnly && current.problems.some(({ what }) => what === "docker") && !current.installed) {
    return undefined;
  }
  const mailcow = planMailcow(
    {
      app: plan.app.name,
      hostname: mail.hostname,
      domain: mail.domain,
      timezone: mail.timezone,
      url: MAILCOW.url,
      tag: MAILCOW.tag,
      commit: MAILCOW.commit,
      created: createdByOpsCrew(plan),
    },
    current,
    command,
  );
  const hostPlan = withMailcowSnapshots(
    mailcow,
    { ...mailSnapshotsOf(plan, mail), ...(offsiteEnv === undefined ? {} : { offsiteEnv }) },
    current,
  );
  const { rootImage } = shell;
  return approveAndApplyHostPlan(deps, {
    plan: hostPlan,
    remote: shell.remote,
    apply: (remote, approved, options) =>
      shell.apply(remote, approved, rootImage === undefined ? options : { ...options, rootImage }),
    // mailcow's steps change neither SSH nor its logins.
    verifyLogin: async () => true,
    title: `Set up mailcow for ${mail.hostname} on ${shell.words}`,
    intro: MAILCOW_INTRO,
    server: shell.words,
    planOf: `mailcow on ${shell.words}`,
    upToDate: `mailcow runs on ${shell.words}, its published admin password is refused, its ports are open and its snapshots are set up.`,
    command,
    phase,
    ...(planOnly ? { planOnly: true } : {}),
    secrets: async (steps) => ({
      ...(await mailcowApplySecrets(deps, steps, {
        there: current.folder === "ours",
        secured: current.secured,
      })),
      ...(offsiteEnv !== undefined && steps.some((step) => step.id === "mailcow-snapshots")
        ? { mailcowOffsiteEnv: offsiteEnv }
        : {}),
    }),
    applying: `Setting up mailcow on ${shell.words}${current.installed ? "" : " (downloading its containers can take 10 minutes or more)"}`,
  });
}

/** The records OpsCrew can't write, for the user to set where the domain's DNS is. */
function sayRecords(
  deps: Pick<PhaseDeps, "reporter">,
  input: {
    mail: MailServer;
    dkim: MailDkim | undefined;
    why: string;
    /** The server's addresses; its own records are among those to set when `hostRecord`. */
    address: ServerAddress | undefined;
    hostRecord: boolean;
  },
): void {
  const { mail, dkim, address } = input;
  const own =
    address === undefined || !input.hostRecord
      ? []
      : [
          `A ${mail.hostname} → ${address.ipv4}`,
          ...(address.ipv6 === undefined ? [] : [`AAAA ${mail.hostname} → ${address.ipv6}`]),
        ];
  deps.reporter.warn(
    [
      `${input.why} Set these records where the DNS of ${mail.domain} is, without a proxy:`,
      ...[...own, ...mailDnsRecords(mail, dkim, "none").map(mailRecordText)].map(
        (line) => `  ${line}`,
      ),
      `If ${mail.domain} has an SPF record already, don't add a second one: add ${listText(spfPartsOf({ ...mail, address }))} to it, before its last part. Keep a DMARC record you have as it is.`,
      `SPF's ~all and DMARC's p=none only mark and watch, which is right while something else may send mail for ${mail.domain}. If only this server sends for it, set -all and p=quarantine instead.`,
      `If ${mail.domain} itself is an alias (CNAME) there, MX and TXT records can't stand beside it. To keep your website, use the DNS service's ALIAS or ANAME record in its place, or A and AAAA records with the website's addresses.`,
    ].join("\n"),
  );
}

/** Whether `domain` is in the Cloudflare zone `zone`. */
const inZone = (domain: string, zone: string) => domain === zone || domain.endsWith(`.${zone}`);

export async function provisionMailServer(
  deps: PhaseDeps,
  options: ProvisionOptions,
  run: MailServerRun,
): Promise<ProvisionResult> {
  const { mail, phase, command, saved } = run;
  let { plan } = run;
  if (phase !== "provision") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `\`opscrew ${phase}\` does not change a mail server's records: \`opscrew provision\` manages them with the server. Nothing was changed.`,
    );
  }
  requireDeployedMailName(plan, command);
  const services = options.services ?? {};
  const { root } = deps.paths;
  const ownServer = plan.target.provider === "own";
  const profile = providerProfile(planProvider(plan));
  const approveHash = saved.apply;
  const planOnly = options.planOnly === true && approveHash === undefined;
  const planning = options.planOnly === true ? { planOnly: true as const } : {};

  // 1. Logins and the server, read-only: every stop here comes before any change.
  deps.reporter.step(
    `Checking the login to ${ownServer ? "your server" : `your ${profile.displayName} account`}${plan.dns.provider === "cloudflare" ? " and Cloudflare" : ""}`,
  );
  await checkProvider(deps, profile.id, services, plan);
  // A server of this app's that no state on this computer knows: before any key is made (#663).
  await requireNoEarlierSetup(deps, { plan, services, command });
  const disks = {
    root,
    plan,
    catalogFor: async (provider: CloudProvider, location?: string) =>
      location === undefined
        ? vpsConnector(provider, deps).catalog()
        : (await resolveCatalog(deps, provider, location)).catalog,
    command,
  };
  const diskWarnings = await requireNoSmallerDisk(disks);
  for (const warning of diskWarnings) deps.reporter.warn(warning);
  // Again by the infrastructure plan, whose change the files may hold already (#583).
  const before = await tfvarsText(root, plan);
  const disksOfPlan = async (planned: SavedPlan): Promise<string[]> => {
    const lines = await judgedByPlan(() => requireNoSmallerDisk({ ...disks, planned }));
    const unsaid = lines.filter((line) => !diskWarnings.includes(line));
    for (const line of unsaid) deps.reporter.warn(line);
    return unsaid;
  };
  // The off-server copy's key, and the age key the copies are encrypted to, before any change.
  const offsite = snapshotOffsiteOf(plan);
  const rotate = options.rotateStorageKey === true ? { rotate: true } : {};
  const { key: offsiteKey, recovery } = await offsitePreflight(deps, plan, services, {
    command,
    planOnly: options.planOnly,
    recovery: options.recovery,
    ...rotate,
  });
  const state =
    createdTarget(plan) === undefined
      ? undefined
      : await infrastructureOutputs(deps, plan, {
          ...(services.engine !== undefined ? { engine: services.engine } : {}),
          ...(options.engine !== undefined ? { preference: options.engine } : {}),
        });
  const stateNow =
    state === undefined
      ? undefined
      : await withCurrentAddress(deps, {
          plan,
          outputs: state,
          ...(services.provider?.servers !== undefined
            ? { servers: services.provider.servers }
            : {}),
        });
  const creating =
    createdTarget(plan) !== undefined &&
    createdHandOffPending(plan, stateNow, await readOwnServerRecord(deps.paths));
  const early =
    ownServer && !creating
      ? await connectForProvision(deps, { plan, hostKey: options.hostKey, services, phase })
      : undefined;
  const cloudflare = await setupCloudflare(deps, plan, services);
  const approvedPlan =
    approveHash === undefined
      ? undefined
      : await findSavedPlan(deps.paths.files.plansDir, approveHash);
  if (approvedPlan !== undefined) {
    await requireSavedWebPorts(deps, { saved: approvedPlan, plan, cloudflare, command });
  }
  plan = withLearnedZone(deps, plan, cloudflare, command).plan;
  const deployKey = await ensureDeployKey(deps.paths, deps.redactor);
  if (deployKey.created) deps.reporter.info("Created a dedicated SSH deploy key for this project.");
  const prepareOwn = (inspected: Parameters<typeof prepareOwnServer>[1]["inspected"]) =>
    prepareOwnServer(deps, {
      plan,
      options,
      services,
      deployPublicKey: deployKey.publicKeyOpenSsh,
      deployKeyFile: deployKey.privateKeyFile,
      phase,
      command,
      ...(inspected !== undefined ? { inspected } : {}),
      ...(cloudflare !== undefined ? { cloudflare } : {}),
    });
  let ownRun = early === undefined ? undefined : await prepareOwn(early);
  let shell = ownRun === undefined ? undefined : ownMailShell(ownRun);
  // What mailcow needs of a server that is there already (FR-10303), before anything changes. A
  // cloud server is OpsCrew's own: it is read once it answers, right before mailcow's own plan.
  let current: MailcowFacts | undefined;
  if (shell !== undefined) {
    current = await readMailcow(deps, shell, plan, mail);
    requireNone(plan.app.name, mailcowBlockers(current, command, { beforeSetup: true }), {
      server: shell.words,
      command,
    });
  } else if (planOnly && !ownServer) {
    shell = await deployMailShell(deps, plan, services);
    try {
      current = shell === undefined ? undefined : await readMailcow(deps, shell, plan, mail);
    } catch (error) {
      if (!(error instanceof OpsCrewError)) throw error;
      shell = undefined;
      deps.reporter.warn(`OpsCrew could not read mailcow on the server. ${error.message}`);
    }
  }

  // 2. The infrastructure: the server (when OpsCrew creates it), its firewall and its address
  // record.
  const { engine, env } = await provisionEngine(deps, plan, options);
  const dir = join(root, plan.infra.dir);
  const cancel = { deps, plan, services, command, phase };
  if (creating) {
    if (adoptedTarget(plan) !== undefined) {
      await requireAdoptableServer(deps, {
        plan,
        outputs: state,
        adoption: services.provider?.adoption,
        approving: approveHash !== undefined,
        command,
      });
    }
    await resolveEarlierOrder(deps, { plan, outputs: state, services });
    await ownEngineEnv(
      deps,
      { target: ownTarget(plan) },
      env,
      state === undefined ? undefined : async () => state,
    );
    await requireNoUnknownServer(deps, {
      plan,
      outputs: state,
      ...(services.provider?.servers !== undefined ? { servers: services.provider.servers } : {}),
      command,
    });
  } else if (ownRun !== undefined) {
    await ownEngineEnv(deps, ownRun, env, () =>
      infrastructureOutputs(deps, plan, { engine: async () => engine, engineEnv: env }),
    );
  }
  const lost =
    approveHash === undefined
      ? await lostServers(deps, { plan, engine, env, services, command })
      : NOTHING_LOST;
  for (const note of lost.notes) deps.reporter.warn(note);
  const context = await deploymentRenderContext(deps, {
    plan,
    requirements: run.requirements,
    // Only a deploy workflow names the repository, and a mail server has none.
    github: { owner: "", repo: "" },
    deployPublicKey: deployKey.publicKeyOpenSsh,
    cloudflare,
    server: ownServer
      ? undefined
      : await serverAddress(deps, plan, { engine: async () => engine, engineEnv: env }),
    ...(ownServer ? { own: { sshPort: ownRun?.sshPort ?? 22 } } : {}),
  });
  const rendered = deploymentFiles(plan, context);
  const files = withServerImports(rendered, plan, lost.takeovers);
  run.lastFiles.putBack = await lastRootFiles(deps, plan, files, renderBackups(plan, context));
  const written = await approveAndWriteRenderedFiles(
    deps,
    root,
    approveHash === undefined ? files : files.filter((file) => file.kind !== "infra"),
  );
  const outgoing = outgoingMailText(plan.target, mail.hostname);
  const approvals: PlanApproval[] = [];
  const record = async (approval: ApprovalRecord) => {
    approvals.push(approvalEntry(approval));
    await writePlanIfChanged(deps, { ...plan, approvals: [...plan.approvals, ...approvals] });
  };
  const main = {
    engine,
    dir,
    env,
    deployPlan: plan,
    files,
    command,
    phase,
    firewalls: services.firewalls,
    providerBackups: services.providerBackups,
    servers: (provider: Parameters<typeof givenServers>[1]) => givenServers(cancel, provider),
  };
  let applied: Awaited<ReturnType<typeof planAndApply>>;
  try {
    applied = await planAndApply(deps, {
      ...main,
      serverFirewall: {
        plan,
        ...(services.remote !== undefined ? { remote: services.remote } : {}),
        ...(services.serverHost !== undefined ? { host: services.serverHost } : {}),
      },
      planMade: async (planned) => {
        await judgedByPlan(() => refuseFixedResize({ plan, command, planned, before }));
        delete run.lastFiles.putBack;
      },
      approvalNotes: async (planned) => [
        ...(await disksOfPlan(planned)),
        outgoing.port25.text,
        outgoing.reverseDns,
        ...cancelApprovalNotes(plan, planned),
        ...adoptionNotes(plan, planned, command),
        ...(approveHash === undefined ? lost.notes : takeoverNotes(plan, planned)),
      ],
      beforeApply: async (planned) => {
        await shutDownCancelled(cancel, planned);
        await adoptApproved(deps, {
          plan,
          saved: planned,
          adoption: services.provider?.adoption,
          deployPublicKey: deployKey.publicKeyOpenSsh,
          phase,
          command,
        });
        await markApplyStarted(deps, plan, planned);
      },
      afterApply: async (planned, approval) => {
        await showCancelDates(cancel, planned);
        if (approval !== undefined) await record(approval);
      },
      withoutCostDelta: (planned) => cancelledByPlan(plan, planned).length > 0,
      failedNote: (planned) => cancelFailedNote(plan, planned),
      ...(approveHash !== undefined ? { approvePlanHash: approveHash } : {}),
      ...planning,
    });
  } catch (error) {
    if (!ownServer && error instanceof OpsCrewError && error.code === "ENGINE_FAILED") {
      await run.refreshAddress(engine, dir, env);
    }
    throw error;
  }
  if (options.planOnly === true && applied.plan !== undefined) await disksOfPlan(applied.plan);
  if (options.planOnly !== true) {
    plan = { ...plan, deployment: withAppliedWebPorts(plan.deployment, plan) };
    await writePlanIfChanged(deps, { ...plan, approvals: [...plan.approvals, ...approvals] });
    await clearApplyMarker(deps);
  }
  if (applied.applied && plannedImports(applied.plan?.planJson).length > 0) {
    await writeRenderedFiles(
      root,
      rendered.filter((file) => file.path === rootMainFile(plan)),
      { version: deps.version },
    );
  }
  for (const outcome of applied.serverFirewallPlans ?? []) {
    if (outcome.approval) approvals.push(approvalEntry(outcome.approval));
  }
  const firewallHashes = (applied.serverFirewallPlans ?? []).map((outcome) => outcome.hash);
  // The bucket of the off-server copies, when OpsCrew plans it: a plan of its own.
  const bucket = backupsBucketOf(plan);
  const backups =
    bucket === undefined
      ? undefined
      : await applyBackups(deps, {
          engine,
          env,
          plan,
          files: renderBackups(plan, context),
          key: bucketKeyOf(offsiteKey),
          ...(saved.backups !== undefined ? { approvePlanHash: saved.backups } : {}),
          ...planning,
          command,
          phase,
          ...(services.sleep !== undefined ? { sleep: services.sleep } : {}),
        });
  if (backups?.approval) await record(backups.approval);
  const backupsHash =
    backups?.plan !== undefined && backups.plan.changes.length > 0 && backups.planHash !== undefined
      ? { backupsPlanHash: backups.planHash }
      : {};
  const offsiteAlready = `${bucket === undefined ? "" : `The bucket ${bucket.bucket} exists. `}OpsCrew did not change the off-server copy's settings on the server.`;
  const offsiteValues = async () =>
    (
      await offsiteSetup(deps, plan, services, {
        ...(recovery !== undefined ? { recovery } : {}),
        key: offsiteKey,
        cloudflare,
        command,
        already: offsiteAlready,
        ...rotate,
      })
    ).values;

  const cloudflareZone =
    cloudflare !== undefined && inZone(mail.domain, cloudflare.zoneName) ? cloudflare : undefined;
  const mailDns = async (
    dkim: MailDkim | undefined,
    address: ServerAddress | undefined,
    only: boolean,
  ) =>
    cloudflareZone === undefined
      ? undefined
      : syncMailDns(deps, {
          client: sharedCloudflareClient(deps, services),
          app: plan.app.name,
          mail,
          zoneId: cloudflareZone.zoneId,
          zoneName: cloudflareZone.zoneName,
          address,
          dkim,
          command,
          phase,
          planOnly: only,
        });

  const outcomeOf = (
    dns: MailDnsOutcome | undefined,
    mailcowApplied: boolean,
    later: LaterPlan[],
  ): MailServerOutcome => ({
    dns: cloudflareZone !== undefined,
    applied: { mailcow: mailcowApplied, dns: dns?.applied === true },
    later,
    replaces: dns?.left ?? [],
    ...(firewallHashes.length > 0 ? { firewall: firewallHashes } : {}),
  });

  if (planOnly) {
    const later: LaterPlan[] = [];
    if (creating && ordersServer(plan)) follows(deps, later, orderedServerFollows());
    if (serversToMake(plan, applied.plan?.changes ?? []).has(APP_SERVER)) {
      // What was read is of the server this plan replaces: the new one has none of it yet.
      shell = undefined;
      current = undefined;
    }
    let hostPlanHash: string | undefined;
    if (ownRun !== undefined) {
      hostPlanHash = (
        await applyOwnHostPlan(deps, ownRun, {
          plan,
          outputs: {},
          deployPublicKey: deployKey.publicKeyOpenSsh,
          ...(options.passwordLogins !== undefined
            ? { passwordLogins: options.passwordLogins }
            : {}),
          planOnly: true,
          phase,
          command,
        })
      ).hash;
    }
    // The key itself only once the server has one to compare it with: nothing is asked for a plan.
    const keyThere = current?.snapshots !== undefined && current.snapshots.offsite !== "none";
    const offsiteEnv =
      offsite === undefined
        ? undefined
        : keyThere
          ? await offsiteValues().then(offsiteEnvFile, () => KEY_TO_COME)
          : KEY_TO_COME;
    const mailcow =
      shell === undefined || current === undefined
        ? undefined
        : await mailcowHostPlan(deps, shell, {
            plan,
            mail,
            current,
            command,
            phase,
            planOnly: true,
            offsiteEnv,
          });
    if (shell === undefined || current === undefined) {
      follows(deps, later, {
        plan: "the host plan that installs mailcow",
        why: "The host plan that installs mailcow follows once the infrastructure plan is applied and the server answers SSH: `opscrew provision` then shows it and asks for its approval separately.",
      });
    } else if (mailcow === undefined) {
      follows(deps, later, {
        plan: "the host plan that installs mailcow",
        why: "The host plan that installs mailcow follows once the server's own setup is applied, because that setup installs Docker.",
      });
    }
    const dns =
      current?.dkim === undefined
        ? undefined
        : await mailDns(
            current.dkim,
            ownRun !== undefined
              ? ownRun.address
              : await serverAddress(deps, plan, { engine: async () => engine, engineEnv: env }),
            true,
          );
    if (cloudflareZone !== undefined && dns === undefined) {
      follows(deps, later, {
        plan: "the plan for the mail domain's DNS records",
        why:
          current?.installed === true
            ? "The plan for the mail domain's DNS records follows once OpsCrew can read the DKIM key one of them holds from mailcow, which it could not now."
            : "The plan for the mail domain's DNS records follows once mailcow is set up, because mailcow makes the DKIM key one of them holds.",
      });
    }
    const hashes = [...firewallHashes, ...(mailcow === undefined ? [] : [mailcow.hash])];
    return {
      ...(applied.planHash !== undefined ? { planHash: applied.planHash } : {}),
      ...(hostPlanHash !== undefined ? { hostPlanHash } : {}),
      ...(hashes.length > 0 ? { serverHostPlanHashes: hashes } : {}),
      ...(dns?.planHash !== undefined ? { mailDnsPlanHash: dns.planHash } : {}),
      ...backupsHash,
      mailServer: outcomeOf(dns, false, later),
      applied: false,
      outputs: {},
    };
  }

  // 3. A server OpsCrew created is handed to its setup, and the address recorded on this computer.
  if (creating) {
    applied = await rebuildOrdered(deps, {
      applied,
      main,
      services,
      saved: approveHash !== undefined,
      record,
    });
    const handed = await handOffCreated(deps, {
      plan,
      outputs: await currentOutputs(applied, engine, dir, env),
      known: state,
      hostKey: options.hostKey,
      services,
      phase,
      command,
    });
    try {
      ownRun = await prepareOwn(handed);
    } catch (error) {
      throw createdStop(plan, error);
    }
  }
  const address =
    ownRun !== undefined
      ? ownRun.address
      : (addressFromOutputs(applied.outputs) ??
        (await serverAddress(deps, plan, { engine: async () => engine, engineEnv: env })));
  if (address === undefined && ownRun === undefined) {
    throw new OpsCrewError("ENGINE_FAILED", "The server's address is unknown after the apply.", {
      hint: `Run \`${command}\` again; it reads the address from the infrastructure state.`,
    });
  }
  await recordServerAddress(deps.paths, address);
  if (ownRun !== undefined && address !== undefined) {
    const { publicIpv4, publicIpv6, ...rest } = ownRun.session.connection;
    if (publicIpv4 !== address.ipv4 || publicIpv6 !== address.ipv6) {
      await recordOwnServer(deps.paths, {
        ...rest,
        publicIpv4: address.ipv4,
        ...(address.ipv6 !== undefined ? { publicIpv6: address.ipv6 } : {}),
      });
    }
  }
  const unrecorded =
    !applied.applied &&
    plan.deployment.lastApplyAt === undefined &&
    Object.keys(applied.outputs).length > 0;
  const firstApply = plan.deployment.lastApplyAt === undefined;
  const firstRecord = firstApply && (applied.applied || unrecorded);
  const created = applied.applied && createsServer(applied.plan?.changes ?? [], profile);
  const setupFee =
    isCloudTarget(plan.target) && (created || firstRecord)
      ? await setupFeeOf(
          deps,
          plan.target,
          deps.clock.now().toISOString(),
          plan.cost.monthly.currency,
        )
      : undefined;
  const recorded = deploymentRecord(deps, {
    plan,
    url: `https://${mail.hostname}`,
    iac: applied,
    approvals,
    setupFee,
  });
  // From here on the server answers, and may hold mail: a first deploy is recorded, so OpsCrew
  // never offers to install the server's system again.
  const setUp = (otherApplied: boolean): DeployPlan => {
    const next = recorded(otherApplied);
    const firstDeployAt = next.deployment.firstDeployAt ?? deps.clock.now().toISOString();
    return { ...next, deployment: { ...next.deployment, firstDeployAt } };
  };
  plan = recorded(unrecorded);
  await writePlanIfChanged(deps, plan);

  // 4. The server's own setup (Docker, SSH), then mailcow.
  let hostHash: string | undefined;
  let hostApplied = false;
  if (ownRun !== undefined) {
    const host = await applyOwnHostPlan(deps, ownRun, {
      plan,
      outputs: {},
      deployPublicKey: deployKey.publicKeyOpenSsh,
      ...(options.passwordLogins !== undefined ? { passwordLogins: options.passwordLogins } : {}),
      phase,
      command,
    });
    hostHash = host.hash;
    hostApplied = host.applied;
    if (host.approval) approvals.push(approvalEntry(host.approval));
    shell = ownMailShell(ownRun);
  } else {
    const repair = run.repair(applied.outputs, deployKey.publicKeyOpenSsh.trim());
    await readyNewServer(deps, {
      host: (address as ServerAddress).ipv4,
      server: "server",
      profile,
      keyFile: deployKey.privateKeyFile,
      again: continuesHint(command),
      services,
      ...(repair !== undefined ? { repair } : {}),
    });
    shell = await deployMailShell(deps, plan, services);
  }
  plan = setUp(unrecorded || hostApplied);
  await writePlanIfChanged(deps, plan);
  if (shell === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "OpsCrew could not connect to the server to set mailcow up. mailcow was not installed.",
      { hint: `Run \`${command}\` again once the server answers over SSH.` },
    );
  }
  current = await readMailcow(deps, shell, plan, mail);

  // The recovery copy, whose age key encrypts the off-server copies too.
  const copied: string[] = [];
  const refreshRecovery = async () => {
    const copy = await refreshRecoveryCopy(deps, plan, {
      // Asked only before the copy's first commit; one its Git host
      // doesn't tell OpsCrew about counts as public.
      repositoryPrivate: async () => {
        try {
          const detected = await detectProjectGitPlatform(deps);
          if (detected !== undefined && !onGitHub({ provider: detected.platform.cicdProvider })) {
            return services.gitPlatform
              ? (await services.gitPlatform.getRepo(detected.remote)).private
              : (await repositoryPrivate(deps)) === true;
          }
          const github = await setupGitHub(deps, run.git, services);
          return (await github.api.getRepo(github.owner, github.repo)).private;
        } catch {
          return false;
        }
      },
      ...(recovery ?? options.recovery),
    });
    if (copy.changed && copy.firstKey !== undefined) {
      deps.reporter.warn(keyHandoverNote(copy.firstKey));
    }
    if (copy.changed && copy.folderCopy !== undefined) {
      deps.reporter.info(`Wrote the encrypted recovery copy to ${copy.folderCopy}.`);
    }
    if (copy.warning !== undefined) deps.reporter.warn(deps.redactor.redact(copy.warning));
    if (copy.changed) {
      const files = await approveAndWriteRenderedFiles(deps, root, copy.repositoryFiles);
      copied.push(...files.map((file) => file.path));
    }
  };
  let offsiteEnv: string | undefined;
  if (offsite !== undefined) {
    if ((await knownRecipients(deps.paths))?.[0] === undefined) await refreshRecovery();
    const values = await offsiteValues();
    // On the user's own bucket or machine, the server writes and deletes a test file first.
    await checkOffsiteWriteOnServers(deps, plan, services, values, {
      already: offsiteAlready,
      command,
    });
    offsiteEnv = offsiteEnvFile(values);
  }
  const mailcow = await mailcowHostPlan(deps, shell, {
    plan,
    mail,
    current,
    command,
    phase,
    planOnly: false,
    offsiteEnv,
  });
  if (mailcow?.approval) approvals.push(approvalEntry(mailcow.approval));
  plan = setUp(unrecorded || hostApplied || mailcow?.applied === true);
  await writePlanIfChanged(deps, plan);

  // 5. The recovery copy as soon as the passwords exist, then the mail domain's records.
  await refreshRecovery();

  const after = mailcow?.applied === true ? await readMailcow(deps, shell, plan, mail) : current;
  const { dkim } = after;
  const later: LaterPlan[] =
    dkim === undefined
      ? [
          {
            plan: "the plan for the mail domain's DKIM record",
            why: `OpsCrew could not read mailcow's DKIM key for ${mail.domain}, so no DKIM record is set. It is on mailcow's web page under Configuration, ARC/DKIM keys; run \`${command}\` again to write the record.`,
          },
        ]
      : [];
  for (const { why } of later) deps.reporter.warn(why);
  const dns = await mailDns(dkim, address, false);
  for (const approval of dns?.approvals ?? []) approvals.push(approvalEntry(approval));
  if (dns === undefined) {
    sayRecords(deps, {
      mail,
      dkim,
      why:
        cloudflare === undefined
          ? "OpsCrew doesn't manage this domain's DNS."
          : `The mail domain is not in the Cloudflare zone ${cloudflare.zoneName}.`,
      address,
      hostRecord: cloudflare === undefined,
    });
  }
  plan = setUp(unrecorded || hostApplied || mailcow?.applied === true || dns?.applied === true);
  await writePlanIfChanged(deps, plan);

  // 6. What is left to the user.
  const changed = await savedPasswordChanged(deps, shell, plan, mail, after);
  const passwordKnown = !changed && (await readMailcowSecrets(deps)) !== undefined;
  deps.reporter.success(`The mail server is set up at https://${mail.hostname}.`);
  deps.reporter.info(
    [
      `Sign in at https://${mail.hostname}/admin as "admin". ${
        passwordKnown
          ? `Its password is in ${mailcowSecretsFile(deps.paths)} on this computer (adminPassword).`
          : changed
            ? "Its password is the one set in mailcow since."
            : "Its password was set earlier: by OpsCrew (then it is in OpsCrew's folder on the computer that ran it, and in the recovery copy) or by you."
      } Create the mailboxes there; none exists yet on a new server.`,
      "The certificate can take a few minutes after the address record is live; until then browsers warn about it.",
      outgoing.reverseDns,
    ].join("\n"),
  );
  if (changed) deps.reporter.warn(savedPasswordText(deps.paths));
  if (outgoing.port25.warning) deps.reporter.warn(outgoing.port25.text);
  const repositoryFiles = [...new Set([...written.map((file) => file.path), ...copied])];
  deps.reporter.info(
    `Commit ${listText(["opscrew/plan.yaml", ...repositoryFiles])} and push them: a mail server has no deploy workflow, so OpsCrew opens no pull request for it.`,
  );
  return {
    ...(applied.planHash !== undefined ? { planHash: applied.planHash } : {}),
    ...(hostHash !== undefined ? { hostPlanHash: hostHash, hostApplied } : {}),
    ...(created || (firstApply && hostApplied) ? { newServer: true } : {}),
    serverHostPlanHashes: [...firewallHashes, ...(mailcow === undefined ? [] : [mailcow.hash])],
    ...(dns?.planHash !== undefined ? { mailDnsPlanHash: dns.planHash } : {}),
    ...backupsHash,
    mailServer: outcomeOf(dns, mailcow?.applied === true, later),
    applied: applied.applied,
    outputs: applied.outputs,
  };
}
