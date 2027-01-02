/**
 * Where the snapshots of a cluster's databases go (feature 125, D7): the place's login, asked before
 * any change, its bucket when OpsCrew plans it (the `backups` root, approved by its own hash, as on a
 * server), and the values of the Secret the snapshots' Jobs read.
 */
import { OpsCrewError } from "@opscrew/core";
import { offsitePlace, type RenderedFile, renderBackups } from "@opscrew/iac-templates";
import {
  backupsBucketOf,
  type DeployPlan,
  type Requirements,
  snapshotOffsiteOf,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { knownRecipients } from "../secrets/store";
import { approveAndWriteRenderedFiles } from "../shared/files";
import type { CloudflareSetup, GitHubSetup } from "./credentials";
import { findSavedPlan } from "./plan-apply";
import type { RecoveryCopy } from "./publish";
import { deploymentRenderContext } from "./render";
import { provisionEngine } from "./steps";
import {
  applyBackups,
  BACKUPS_PLAN_SUFFIX,
  bucketKeyOf,
  type offsitePreflight,
  offsiteSetup,
} from "./storage";
import type { ProvisionOptions } from "./types";

/** What provision does for the copies' place before the cluster's plan. */
export interface ClusterOffsite {
  /** The bucket's infrastructure code, for the pull request. */
  files: RenderedFile[];
  backupsPlanHash?: string;
  /** With `--plan-only`: what the Secret's values, and so the cluster's plan, still wait for. */
  waits?: string;
  /** The values of the Secret, made once; the recovery copy's age key is made with them (D11). */
  values: () => Promise<Record<string, string>>;
  /** The recovery copy {@link values} made, for the pull request. */
  recoveryCopy: () => RecoveryCopy | undefined;
}

/** The saved plan of the copies' bucket that a hash given with `--approve` names, not applied yet. */
async function savedBackupsPlan(
  deps: Pick<PhaseDeps, "paths">,
  hashes: readonly string[],
): Promise<string | undefined> {
  for (const hash of hashes) {
    const saved = await findSavedPlan(deps.paths, hash);
    if (saved?.planFile.endsWith(BACKUPS_PLAN_SUFFIX) && saved.appliedAt === undefined) return hash;
  }
  return undefined;
}

/**
 * Makes the copies' bucket when OpsCrew plans it, and says how to get the Secret's values; undefined
 * for a plan without copies. `asked` is what {@link offsitePreflight} answered before any change.
 */
export async function clusterOffsite(
  deps: PhaseDeps,
  options: ProvisionOptions,
  input: {
    plan: DeployPlan;
    requirements: Requirements | undefined;
    repository: { owner: string; repo: string };
    cloudflare: CloudflareSetup | undefined;
    asked: Awaited<ReturnType<typeof offsitePreflight>>;
    /** Brings the recovery copy up to date at the repository's host, when that isn't GitHub. */
    makeCopy: GitHubSetup | (() => Promise<RecoveryCopy>);
    command: string;
  },
): Promise<ClusterOffsite | undefined> {
  const { plan, cloudflare, asked, makeCopy, command } = input;
  const offsite = snapshotOffsiteOf(plan);
  if (offsite === undefined) return undefined;
  const services = options.services ?? {};
  const planOnly = options.planOnly === true;
  const unchanged = "Nothing in your cluster was changed.";
  let files: RenderedFile[] = [];
  let backupsPlanHash: string | undefined;
  let waits: string | undefined;
  if (backupsBucketOf(plan) !== undefined) {
    const ctx = await deploymentRenderContext(deps, {
      plan,
      requirements: input.requirements,
      github: input.repository,
      deployPublicKey: "",
      cloudflare,
      recordsOnly: cloudflare === undefined,
    });
    files = renderBackups(plan, ctx);
    await approveAndWriteRenderedFiles(deps, deps.paths.root, files, {
      what: "the infrastructure code of the snapshots' bucket",
      refused: `Nothing was written. ${unchanged}`,
    });
    const { engine, env } = await provisionEngine(deps, plan, options);
    const saved = await savedBackupsPlan(deps, options.approveHashes ?? []);
    const applied = await applyBackups(deps, {
      engine,
      env,
      plan,
      files,
      key: bucketKeyOf(asked.key),
      ...(saved === undefined ? {} : { approvePlanHash: saved }),
      ...(planOnly ? { planOnly: true } : {}),
      command,
      phase: "provision",
      ...(services.sleep === undefined ? {} : { sleep: services.sleep }),
    });
    if (applied.plan !== undefined && applied.plan.changes.length > 0) {
      backupsPlanHash = applied.planHash;
      if (!applied.applied)
        waits = "the key of the snapshots' bucket, so it comes once that exists";
    }
  }
  if (planOnly && waits === undefined && (await knownRecipients(deps.paths)) === undefined) {
    waits = "the age key the snapshots are encrypted to, which the first run that applies makes";
  }
  let made: Promise<Awaited<ReturnType<typeof offsiteSetup>>> | undefined;
  let recoveryCopy: RecoveryCopy | undefined;
  return {
    files,
    ...(backupsPlanHash === undefined ? {} : { backupsPlanHash }),
    ...(waits === undefined ? {} : { waits }),
    values: async () => {
      made ??= offsiteSetup(deps, plan, services, {
        ...(planOnly ? {} : typeof makeCopy === "function" ? { makeCopy } : { github: makeCopy }),
        ...(asked.recovery === undefined ? {} : { recovery: asked.recovery }),
        key: asked.key,
        cloudflare,
        command,
        already: unchanged,
        ...(options.rotateStorageKey === true ? { rotate: true } : {}),
      });
      const setup = await made;
      recoveryCopy = setup.recoveryCopy;
      for (const value of Object.values(setup.values)) deps.redactor.addLiteral(value, "offsite");
      return setup.values;
    },
    recoveryCopy: () => recoveryCopy,
  };
}

/** What the approval of a cluster's plan says of the copies' login in the namespace. */
export function offsiteSecretNote(plan: DeployPlan, secret: string): string {
  const offsite = snapshotOffsiteOf(plan);
  if (offsite === undefined) throw new OpsCrewError("INTERNAL", "The plan has no off-site copies.");
  return `The Secret ${secret} holds the login to ${offsitePlace(plan, offsite)}: who can read Secrets in the namespace can read and delete the encrypted copies there. The key that opens them never goes to the cluster.`;
}
