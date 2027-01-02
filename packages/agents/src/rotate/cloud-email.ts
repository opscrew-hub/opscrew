/**
 * `opscrew rotate email` for managed transactional email (Feature 114, Wave 2, T11407):
 * - SMTP mode (e.g. Amazon SES `ses-smtp`): hash-approved, crash-resumable, zero-downtime dual-key
 *   swap on the dedicated SMTP IAM user:
 *     1. Respects the 2-key ceiling and tracks non-secret phase checkpoints in
 *        `pending_email_rotation.json` (zero secrets stored — Access Key IDs only) so interrupting
 *        after create-before-store, after store-before-deploy, or after deactivate-before-delete
 *        resumes accurately on rerun (L3).
 *     2. Creates key #2, derives the region-specific SMTP password in memory, and registers secrets
 *        with the redactor.
 *     3. Writes new `SMTP_USER` and `SMTP_PASS` to the cloud's secret store.
 *     4. Dispatches the deploy workflow and verifies app health on every compute (L2) while key #1
 *        stays active.
 *     5. Only after deploy + health check succeed, deactivates and deletes key #1.
 * - API / IAM-role mode (e.g. `ses-api`): exits cleanly explaining that short-lived role
 *   credentials rotate automatically with zero static SMTP keys.
 */
import { rm } from "node:fs/promises";
import { join, posix, resolve } from "node:path";
import type { IacEngine, ManagedCloudConnector } from "@opscrew/contracts";
import {
  canonicalJson,
  errorText,
  listText,
  OpsCrewError,
  sha256Hex,
  writeFileAtomic,
} from "@opscrew/core";
import { type DeployPlan, isManagedCloudTarget } from "@opscrew/plan-schema";
import { z } from "zod";
import { cloudFacts } from "../clouds/facts";
import type { PhaseDeps } from "../context";
import { requestApproval } from "../shared/approvals";
import { type DispatchRepository, deployWaitMs, dispatchAndFollow } from "../shared/deploy-run";
import { chooseEngine } from "../shared/engine";
import { codeOf, hintOf } from "../shared/errors";
import { readValidJson } from "../shared/files";
import {
  managedCloudName,
  previousOutputs,
  provisionCommand,
  requireManagedAccount,
  requireSameAccount,
  writeManagedSecrets,
} from "../shared/managed-cloud";
import type { CloudRotation } from "./cloud";
import { cloudStore } from "./cloud-database";

/** The name `opscrew rotate` takes for managed email credentials. */
export const CLOUD_EMAIL = "email";

const PendingEmailRotationSchema = z.strictObject({
  userName: z.string(),
  newKeyId: z.string(),
  oldKeyIds: z.array(z.string()),
  phase: z.enum(["created", "stored", "deactivating"]),
});
type PendingEmailRotation = z.infer<typeof PendingEmailRotationSchema>;

const pendingRotationFile = (deps: Pick<PhaseDeps, "paths">) =>
  join(deps.paths.projectHomeDir, "pending_email_rotation.json");

async function readPendingRotation(
  deps: Pick<PhaseDeps, "paths">,
  userName: string,
): Promise<PendingEmailRotation | undefined> {
  const parsed = await readValidJson(pendingRotationFile(deps), PendingEmailRotationSchema);
  return parsed?.userName === userName ? parsed : undefined;
}

async function savePendingRotation(
  deps: Pick<PhaseDeps, "paths">,
  record: PendingEmailRotation,
): Promise<void> {
  await writeFileAtomic(pendingRotationFile(deps), `${JSON.stringify(record)}\n`);
}

async function clearPendingRotation(deps: Pick<PhaseDeps, "paths">): Promise<void> {
  await rm(pendingRotationFile(deps), { force: true }).catch(() => undefined);
}

/** Returns managed email metadata for `plan` via `CloudFacts`, or `undefined` if none. */
export function managedEmailOf(plan: Pick<DeployPlan, "target">) {
  if (!isManagedCloudTarget(plan.target)) return undefined;
  return cloudFacts(plan.target.provider).managedEmail(plan.target);
}

/** Plain-English refusal when `plan` has no managed email credentials to rotate. */
export function noManagedEmail(plan: DeployPlan, cloud: string, flags: string): OpsCrewError {
  return new OpsCrewError(
    "INVALID_INPUT",
    `OpsCrew made no managed email setup for ${plan.app.name} on ${cloud}. Nothing was changed.`,
    {
      hint: `\`opscrew rotate${flags}\` lists what it rotates here. If the app uses an external mail provider (Resend, Postmark, SendGrid, or your own SMTP), replace the key there, set it in this terminal, and run \`opscrew rotate app:<NAME>${flags}\`.`,
    },
  );
}

/**
 * Rotates managed email credentials for `plan`:
 * - Auto-rotating IAM-role mode (`ses-api`): no-op reporting automatic credential rotation.
 * - Static SMTP mode (`ses-smtp`): hash-approved, crash-resumable zero-downtime dual-key swap.
 */
export async function rotateCloudEmail(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: {
    engine?: IacEngine;
    github?: () => Promise<DispatchRepository>;
    sleep?: (ms: number) => Promise<void>;
    flags: string;
  },
): Promise<CloudRotation> {
  const cloudName = managedCloudName(plan.target.provider) ?? plan.target.provider;
  const emailInfo = managedEmailOf(plan);
  if (emailInfo === undefined) {
    throw noManagedEmail(plan, cloudName, options.flags);
  }
  if (emailInfo.autoRotates) {
    const summary = `${emailInfo.displayName} for ${plan.app.name} uses IAM role authentication (${emailInfo.service}) with zero static SMTP keys — ${cloudName} rotates temporary role credentials automatically. Nothing needed to be rotated.`;
    deps.reporter.info(summary);
    return {
      names: [],
      summary,
      next: `No action needed: \`${emailInfo.service}\` authenticates via your compute's IAM role without static SMTP keys.`,
    };
  }

  const { root, environment } = deps.paths;
  const command = `opscrew rotate ${CLOUD_EMAIL}${options.flags}`;
  if (options.github === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `A zero-downtime ${emailInfo.displayName} SMTP key rotation needs a deploy before the old key can be deleted, and OpsCrew has no GitHub repository to start it in. Nothing was changed.`,
      { hint: `Run \`${command}\` in the app's repository, with a GitHub token.` },
    );
  }

  const github = await options.github();
  const engine = options.engine ?? (await chooseEngine(deps, plan.infra.engine));
  const outputs = await previousOutputs(engine, resolve(root, plan.infra.dir), deps.env);
  const { plugin, store } = await cloudStore(deps, plan, engine);
  const connector = store.connector as ManagedCloudConnector;
  const { region } = store;

  if (connector.emailSmtpKeys === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The installed ${plugin.displayName} plugin does not support out-of-band SMTP key rotation yet. Nothing was changed.`,
      {
        hint: `Update the ${plugin.displayName} plugin with \`opscrew plugin add ${plugin.id}\`, then run this command again.`,
      },
    );
  }

  const userName =
    typeof outputs.ses_smtp_user_name === "string" && outputs.ses_smtp_user_name !== ""
      ? outputs.ses_smtp_user_name
      : `opscrew-${plan.app.name}-${environment}-ses-smtp`;
  const keyApi = connector.emailSmtpKeys({ region, userName });
  const existingKeys = await keyApi.list();

  if (existingKeys.length === 0) {
    await clearPendingRotation(deps);
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${plan.app.name} has no active ${emailInfo.displayName} SMTP access key on IAM user ${userName} yet. Nothing was changed.`,
      {
        hint: `Run \`${await provisionCommand(deps)}\` first to create the initial SMTP credentials.`,
      },
    );
  }

  const pending = await readPendingRotation(deps, userName);
  const activeKeys = existingKeys.filter((k) => k.status === "Active");
  const inactiveKeys = existingKeys.filter((k) => k.status === "Inactive");
  const storedUser = await store.readValue?.("SMTP_USER");

  // Mode of this run:
  // - "finish-delete": previous run already deployed + passed health check and began deactivating
  //   the old key(s), then crashed before deleting them -> ONLY finish deleting those old key(s)!
  // - "resume-deploy": previous run already wrote key #2 to the secret store, then crashed during
  //   deploy/health check -> deploy + verify health + deactivate & delete old key(s).
  // - "fresh": normal full dual-key swap (cleaning up any stale inactive key or orphaned unstored
  //   key from an earlier crash between create() and writeManagedSecrets()).
  let mode: "fresh" | "resume-deploy" | "finish-delete" = "fresh";
  let deletesUnstoredActiveKey = false;
  let cleanupKeys: string[] = inactiveKeys.map((k) => k.accessKeyId);
  let oldKeys: string[] = [];

  if (
    pending?.phase === "deactivating" &&
    storedUser === pending.newKeyId &&
    activeKeys.some((k) => k.accessKeyId === pending.newKeyId)
  ) {
    const remainingOld = existingKeys
      .map((k) => k.accessKeyId)
      .filter((id) => pending.oldKeyIds.includes(id));
    if (remainingOld.length > 0) {
      mode = "finish-delete";
      cleanupKeys = [];
      oldKeys = remainingOld;
    } else {
      await clearPendingRotation(deps);
    }
  }

  if (mode === "fresh") {
    if (existingKeys.length === 1) {
      oldKeys = activeKeys.map((k) => k.accessKeyId);
    } else if (inactiveKeys.length > 0 && activeKeys.length === 1) {
      oldKeys = activeKeys.map((k) => k.accessKeyId);
    } else if (activeKeys.length === 2) {
      // Check if an earlier run crashed between create() and writeManagedSecrets():
      // `pending.phase === "created"` and the store still holds the OLD key (not `pending.newKeyId`).
      if (
        pending?.phase === "created" &&
        storedUser !== pending.newKeyId &&
        activeKeys.some((k) => k.accessKeyId === pending.newKeyId) &&
        activeKeys.some((k) => k.accessKeyId === storedUser)
      ) {
        // Delete the orphaned unstored key #2 and perform a fresh rotation (not "Finish rotating").
        cleanupKeys = [pending.newKeyId];
        oldKeys = activeKeys
          .filter((k) => k.accessKeyId !== pending.newKeyId)
          .map((k) => k.accessKeyId);
      } else {
        const matching = activeKeys.find((k) => k.accessKeyId === storedUser);
        if (matching === undefined) {
          const listed = activeKeys.map((k) => k.accessKeyId).join(", ");
          throw new OpsCrewError(
            "PHASE_PRECONDITION",
            `IAM user ${userName} already has 2 active access keys (${listed}), which is the maximum, and OpsCrew could not confirm which key the app currently stores. Nothing was changed.`,
            {
              hint: `Deactivate or delete the unused access key on IAM user ${userName} in ${cloudName} IAM, then run \`${command}\` again.`,
            },
          );
        }
        const other = activeKeys.find((k) => k.accessKeyId !== matching.accessKeyId);
        const matchingTime =
          matching.createdAt === undefined ? Number.NaN : Date.parse(matching.createdAt);
        const otherTime = other?.createdAt === undefined ? Number.NaN : Date.parse(other.createdAt);
        // L3: Without a pending checkpoint, if the stored key is OLDER than the other active key,
        // the newer key was never written to the store (e.g. a crash or manual key creation). Run
        // a fresh rotation (delete the unstored newer orphan key, then swap `matching`) instead of
        // deleting the orphan and reporting "Rotated" while leaving the old key active.
        if (
          pending === undefined &&
          other !== undefined &&
          !Number.isNaN(matchingTime) &&
          !Number.isNaN(otherTime) &&
          matchingTime < otherTime
        ) {
          mode = "fresh";
          deletesUnstoredActiveKey = true;
          cleanupKeys = [other.accessKeyId];
          oldKeys = [matching.accessKeyId];
        } else {
          mode = "resume-deploy";
          cleanupKeys = [];
          oldKeys = activeKeys
            .filter((k) => k.accessKeyId !== matching.accessKeyId)
            .map((k) => k.accessKeyId);
        }
      }
    } else {
      // 2 inactive keys: clean both up and create a new active key.
      oldKeys = [];
    }
  }

  const workflow = posix.basename(plan.cicd.workflowPath);
  const account = await requireManagedAccount(deps, plugin, connector);
  const names = ["SMTP_USER", "SMTP_PASS"];
  const hash = sha256Hex(
    canonicalJson({
      rotation: CLOUD_EMAIL,
      target: plugin.id,
      app: plan.app.name,
      environment,
      account,
      region,
      userName,
      mode,
      cleanupKeys: [...cleanupKeys].sort(),
      oldKeys: [...oldKeys].sort(),
      names,
      workflow,
      branch: plan.cicd.branch,
    }),
  );

  const steps =
    mode === "finish-delete"
      ? [
          `finishes deleting already-deactivated old access key(s) ${listText(oldKeys)} on ${userName}`,
        ]
      : [
          ...(cleanupKeys.length === 0
            ? []
            : [`deletes stale or orphaned key(s) ${listText(cleanupKeys)} on ${userName}`]),
          ...(mode === "resume-deploy"
            ? [`keeps the new SMTP key already stored in ${store.store}`]
            : [
                `creates a second access key on IAM user ${userName}, derives its region-specific SMTP password in memory, and writes ${listText(names)} to ${store.store}`,
              ]),
          `starts ${workflow} on branch ${plan.cicd.branch} so the running app picks up the new SMTP credentials`,
          "verifies the app is healthy",
          ...(oldKeys.length === 0
            ? []
            : [`deactivates and deletes the old access key(s) ${listText(oldKeys)}`]),
        ];

  const title =
    mode === "finish-delete"
      ? `Finish deleting old ${emailInfo.displayName} SMTP key(s) for ${plan.app.name} (${region})`
      : mode === "resume-deploy"
        ? `Finish rotating ${emailInfo.displayName} SMTP credentials for ${plan.app.name} (${region})`
        : `Rotate ${emailInfo.displayName} SMTP credentials for ${plan.app.name} (${region})`;

  const unstoredKeyWarning = deletesUnstoredActiveKey
    ? " Note: deleting the unstored active key may affect another machine or service if that key is in use elsewhere."
    : "";
  const details =
    mode === "finish-delete"
      ? `On IAM user ${userName} in ${cloudName} account ${account}, the app already runs with the rotated SMTP key: OpsCrew ${steps[0]}.`
      : `Zero-downtime dual-key swap on IAM user ${userName} in ${cloudName} account ${account}: OpsCrew ${steps.slice(0, -1).join(", ")}, and then ${steps.at(-1)}. The old key remains valid throughout the deploy so in-flight mail never fails.${unstoredKeyWarning}`;

  await requestApproval(deps, {
    title,
    details,
    hash,
    refused: {
      plan: `${emailInfo.displayName} SMTP key rotation`,
      unchanged: "Nothing was rotated.",
      again: command,
    },
  });
  await deps.approvals.assertApprovedRemoteExec(hash);
  await requireSameAccount(deps, plugin, connector, account);

  let createdKeyId: string | undefined;
  let storedNewCredentials = mode !== "fresh";
  let activeNewKeyId = storedUser ?? "";

  if (mode !== "finish-delete") {
    try {
      // Step 1: Clean up stale inactive or orphaned unstored key(s) to stay under the 2-key ceiling.
      for (const staleId of cleanupKeys) {
        deps.reporter.step(`Removing stale IAM access key ${staleId} on ${userName}`);
        await keyApi.remove(staleId);
      }

      // Step 2: Create key #2 + derive SigV4 SMTP password + write to secret store (unless resuming).
      if (mode === "fresh") {
        deps.reporter.step(`Creating new IAM access key and deriving SMTP password for ${region}`);
        const created = await keyApi.create();
        createdKeyId = created.accessKeyId;
        activeNewKeyId = created.accessKeyId;
        deps.redactor.addLiteral(created.smtpPassword, "SMTP_PASS");
        await savePendingRotation(deps, {
          userName,
          newKeyId: created.accessKeyId,
          oldKeyIds: oldKeys,
          phase: "created",
        });

        const secretPairs = [
          { name: "SMTP_USER", value: created.accessKeyId },
          { name: "SMTP_PASS", value: created.smtpPassword },
        ];
        const writes = await store.writes(secretPairs);
        await writeManagedSecrets(deps, {
          provider: store.provider,
          connector,
          region,
          store: store.store,
          writes,
          names,
          action: "aws-rotate-ses-smtp",
          hash,
          detail: (done) =>
            `Wrote rotated ${emailInfo.displayName} SMTP credentials (${names.join(", ")}) in ${done.join(", ")}`,
          again: command,
        });
        storedNewCredentials = true;
        await savePendingRotation(deps, {
          userName,
          newKeyId: created.accessKeyId,
          oldKeyIds: oldKeys,
          phase: "stored",
        });
      }

      // Step 3: Deploy with the new credentials while old key(s) remain active.
      const run = await dispatchAndFollow(deps, plan, github, {
        workflowFile: workflow,
        ref: plan.cicd.branch,
        inputs: {},
        target: environment,
        command,
        detail: `${workflow} on ${plan.cicd.branch}, for rotated ${emailInfo.displayName} SMTP credentials`,
        timeoutMs: deployWaitMs(plan),
      });
      if (run.status === "waiting") {
        throw new OpsCrewError(
          "PHASE_PRECONDITION",
          `The deploy with the rotated ${emailInfo.displayName} SMTP credentials waits for a reviewer in GitHub (${run.runUrl}).`,
          {
            hint: "Approve the run and let it finish, then run this command again to delete the old key.",
          },
        );
      }

      // Step 4: Verify app health on EVERY compute before deleting old key(s) (L2).
      const computeKind = (plan.target as { compute: string }).compute;
      const status = await connector.readStatus({
        appName: plan.app.name,
        environment,
        region,
        computeKind,
      });
      if (!status.healthy) {
        throw new OpsCrewError(
          "COMMAND_FAILED",
          `The app isn't healthy after deploying rotated ${emailInfo.displayName} SMTP credentials (${status.compute.kind}: ${status.compute.status}).`,
          {
            hint: `Check \`opscrew logs${options.flags}\` and fix the issue before deleting the old key.`,
          },
        );
      }
    } catch (error) {
      // If we created a new key but failed BEFORE writing it to the secret store, clean up the
      // orphan key so the 2-key slot isn't wasted and the old key remains cleanly active.
      if (createdKeyId !== undefined && !storedNewCredentials) {
        const cleaned = await keyApi
          .remove(createdKeyId)
          .then(() => true)
          .catch(() => false);
        if (cleaned) await clearPendingRotation(deps);
      }
      const stillWorks =
        oldKeys.length > 0
          ? ` The old SMTP key ${listText(oldKeys)} is still active so outbound mail keeps working.`
          : "";
      const text = deps.redactor.redact(errorText(error)).replace(/\.$/, "");
      throw new OpsCrewError(codeOf(error), `${text}.${stillWorks}`, {
        hint: `${hintOf(error)}Then run \`${command}\` again to ${storedNewCredentials ? "finish rotating and delete the old key" : "retry"}.`,
        cause: error,
      });
    }
  }

  // Step 5: Deactivate and delete old key(s) only after deploy + health check succeeded.
  if (oldKeys.length > 0) {
    await savePendingRotation(deps, {
      userName,
      newKeyId: activeNewKeyId,
      oldKeyIds: oldKeys,
      phase: "deactivating",
    });
  }
  try {
    for (const oldId of oldKeys) {
      if (mode !== "finish-delete") {
        deps.reporter.step(`Deactivating and deleting old IAM access key ${oldId} on ${userName}`);
        await keyApi.deactivate?.(oldId);
      } else {
        deps.reporter.step(`Finishing deletion of old IAM access key ${oldId} on ${userName}`);
      }
      await keyApi.remove(oldId);
    }
    await clearPendingRotation(deps);
  } catch (error) {
    const text = deps.redactor.redact(errorText(error)).replace(/\.$/, "");
    throw new OpsCrewError(
      codeOf(error),
      `${text}. The app already runs with the new ${emailInfo.displayName} SMTP credentials, but an old access key may still exist on ${userName}.`,
      {
        hint: `Run \`${command}\` again to finish deleting the old access key, or remove it in ${cloudName} IAM.`,
        cause: error,
      },
    );
  }

  await deps.audit.append({
    at: deps.clock.now().toISOString(),
    kind: "provider-call",
    actor: "opscrew",
    action: "aws-rotate-ses-smtp-complete",
    target: hash,
    decision: "approved",
    detail: deps.redactor.redact(
      `Rotated ${emailInfo.displayName} SMTP credentials on ${userName} in ${region}; removed ${oldKeys.length} old key(s).`,
    ),
  });

  return {
    hash,
    names,
    next: `send a test email to confirm outbound mail flows with the rotated ${emailInfo.displayName} SMTP credentials.`,
  };
}
