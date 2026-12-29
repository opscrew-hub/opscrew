/**
 * `opscrew rotate email` for Amazon SES on AWS (Feature 114, Wave 2, T11407):
 * - `ses-smtp`: hash-approved, crash-resumable, zero-downtime dual-key swap on
 *   `aws_iam_user.ses_smtp`:
 *     1. Respects AWS IAM's 2-key ceiling (cleans up any stale inactive key, or resumes if both
 *        keys are active and the secret store already holds the newer key).
 *     2. Creates key #2 via `IAM CreateAccessKey`, derives the region-specific SigV4 SMTP password
 *        in memory, and registers secrets with the redactor.
 *     3. Writes new `SMTP_USER` and `SMTP_PASS` to the AWS secret store (SSM / Secrets Manager).
 *     4. Dispatches the deploy workflow and verifies the app is healthy while key #1 stays active.
 *     5. Only after deploy + health check succeed, deactivates and deletes key #1.
 * - `ses-api`: exits cleanly explaining that IAM role credentials rotate automatically with zero
 *   static SMTP keys.
 */
import { posix, resolve } from "node:path";
import type { IacEngine, ManagedCloudConnector } from "@opscrew/contracts";
import { canonicalJson, errorText, listText, OpsCrewError, sha256Hex } from "@opscrew/core";
import {
  type AwsTarget,
  type DeployPlan,
  isAwsSesEmailService,
  isManagedCloudTarget,
} from "@opscrew/plan-schema";
import {
  awsBundleValues,
  awsSecretBundleName,
  awsSecretsBundled,
  awsSecretWrites,
} from "../aws/provision";
import { cloudFacts } from "../clouds/facts";
import type { PhaseDeps } from "../context";
import { requestApproval } from "../shared/approvals";
import { type DispatchRepository, deployWaitMs, dispatchAndFollow } from "../shared/deploy-run";
import { chooseEngine } from "../shared/engine";
import { codeOf, hintOf } from "../shared/errors";
import {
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

/** Returns the AWS SES service ID configured on `plan`, or `undefined` if none. */
export function awsSesServiceOf(
  plan: Pick<DeployPlan, "target">,
): "ses-smtp" | "ses-api" | undefined {
  if (!isManagedCloudTarget(plan.target)) return undefined;
  const email = cloudFacts(plan.target.provider).managedEmail(plan.target);
  return email !== undefined && isAwsSesEmailService(email.service) ? email.service : undefined;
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

/** Reads the currently stored `SMTP_USER` (Access Key ID) from AWS Secrets Manager or SSM, if readable. */
async function readStoredSmtpUser(
  deps: PhaseDeps,
  plan: DeployPlan,
  target: AwsTarget,
  connector: ManagedCloudConnector,
): Promise<string | undefined> {
  const { region } = target;
  const { environment } = deps.paths;
  if (awsSecretsBundled(target)) {
    const bundle = await awsBundleValues(
      deps,
      connector,
      region,
      awsSecretBundleName(plan, environment),
    ).catch(() => undefined);
    return bundle?.SMTP_USER;
  }
  const param = `/opscrew/${plan.app.name}/${environment}/SMTP_USER`;
  const direct = await connector.readSecret?.({ region, name: param }).catch(() => undefined);
  if (direct !== undefined && direct !== "") return direct;
  const all = await connector
    .storedValues?.({ region, appName: plan.app.name, environment })
    .catch(() => undefined);
  return all?.find((v) => v.name === "SMTP_USER")?.value;
}

/**
 * Rotates Amazon SES email credentials for `plan`:
 * - `ses-api`: no-op reporting automatic IAM role rotation.
 * - `ses-smtp`: hash-approved, crash-resumable zero-downtime dual-key swap.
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
  const service = awsSesServiceOf(plan);
  if (service === undefined) {
    throw noManagedEmail(plan, "AWS", options.flags);
  }
  if (service === "ses-api") {
    const summary = `Amazon SES for ${plan.app.name} uses IAM role authentication (ses-api) with zero static SMTP keys — AWS rotates temporary role credentials automatically. Nothing needed to be rotated.`;
    deps.reporter.info(summary);
    return {
      names: [],
      summary,
      next: "No action needed: `ses-api` authenticates via your compute's AWS IAM role without static SMTP keys.",
    };
  }

  const target = plan.target as AwsTarget;
  const { root, environment } = deps.paths;
  const command = `opscrew rotate ${CLOUD_EMAIL}${options.flags}`;
  if (options.github === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "A zero-downtime SES SMTP key rotation needs a deploy before the old key can be deleted, and OpsCrew has no GitHub repository to start it in. Nothing was changed.",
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
      "The installed AWS plugin does not support out-of-band SES SMTP key rotation yet. Nothing was changed.",
      { hint: "Update the AWS plugin with `opscrew plugin add aws`, then run this command again." },
    );
  }

  const userName =
    typeof outputs.ses_smtp_user_name === "string" && outputs.ses_smtp_user_name !== ""
      ? outputs.ses_smtp_user_name
      : `opscrew-${plan.app.name}-${environment}-ses-smtp`;
  const keyApi = connector.emailSmtpKeys({ region, userName });
  const existingKeys = await keyApi.list();

  if (existingKeys.length === 0) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${plan.app.name} has no active Amazon SES SMTP access key on IAM user ${userName} yet. Nothing was changed.`,
      {
        hint: `Run \`${await provisionCommand(deps)}\` first to create the initial SMTP credentials.`,
      },
    );
  }

  const activeKeys = existingKeys.filter((k) => k.status === "Active");
  const staleInactive = existingKeys
    .filter((k) => k.status === "Inactive")
    .map((k) => k.accessKeyId);

  let resumes = false;
  let oldKeys: string[] = [];

  if (existingKeys.length === 1) {
    if (activeKeys.length === 0) {
      // Only an inactive key exists — clean it up and create a fresh active key.
      oldKeys = [];
    } else {
      oldKeys = activeKeys.map((k) => k.accessKeyId);
    }
  } else {
    // AWS IAM enforces a hard ceiling of 2 access keys per user.
    if (staleInactive.length > 0 && activeKeys.length === 1) {
      // Clean up stale inactive key to free slot #2, then perform normal dual-key swap.
      oldKeys = activeKeys.map((k) => k.accessKeyId);
    } else if (activeKeys.length === 2) {
      // Both keys are active: check if the secret store already holds one (resuming an interrupted run).
      const storedUser = await readStoredSmtpUser(deps, plan, target, connector);
      const matching = activeKeys.find((k) => k.accessKeyId === storedUser);
      if (matching === undefined) {
        const listed = activeKeys.map((k) => k.accessKeyId).join(", ");
        throw new OpsCrewError(
          "PHASE_PRECONDITION",
          `IAM user ${userName} already has 2 active access keys (${listed}), which is AWS IAM's maximum, and OpsCrew could not confirm which key the app currently stores. Nothing was changed.`,
          {
            hint: `Deactivate or delete the unused access key on IAM user ${userName} in the AWS IAM console, then run \`${command}\` again.`,
          },
        );
      }
      resumes = true;
      oldKeys = activeKeys
        .filter((k) => k.accessKeyId !== matching.accessKeyId)
        .map((k) => k.accessKeyId);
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
      resumes,
      staleInactive: [...staleInactive].sort(),
      oldKeys: [...oldKeys].sort(),
      names,
      workflow,
      branch: plan.cicd.branch,
    }),
  );

  const steps = [
    ...(staleInactive.length === 0
      ? []
      : [`deletes stale inactive key(s) ${listText(staleInactive)} on ${userName}`]),
    ...(resumes
      ? [`keeps the new SMTP key already stored in ${store.store}`]
      : [
          `creates a second access key on IAM user ${userName}, derives its region-specific SigV4 SMTP password in memory, and writes ${listText(names)} to ${store.store}`,
        ]),
    `starts ${workflow} on branch ${plan.cicd.branch} so the running app picks up the new SMTP credentials`,
    "verifies the app is healthy",
    ...(oldKeys.length === 0
      ? []
      : [`deactivates and deletes the old access key(s) ${listText(oldKeys)}`]),
  ];

  await requestApproval(deps, {
    title: `${resumes ? "Finish rotating" : "Rotate"} Amazon SES SMTP credentials for ${plan.app.name} (${region})`,
    details: `Zero-downtime dual-key swap on IAM user ${userName} in AWS account ${account}: OpsCrew ${steps.slice(0, -1).join(", ")}, and then ${steps.at(-1)}. The old key remains valid throughout the deploy so in-flight mail never fails.`,
    hash,
    refused: { plan: "SES SMTP key rotation", unchanged: "Nothing was rotated.", again: command },
  });
  await deps.approvals.assertApprovedRemoteExec(hash);
  await requireSameAccount(deps, plugin, connector, account);

  let createdKeyId: string | undefined;
  let storedNewCredentials = resumes;

  try {
    // Step 1: Clean up stale inactive key(s) if needed to stay under AWS IAM's 2-key ceiling.
    for (const staleId of staleInactive) {
      deps.reporter.step(`Removing stale inactive IAM access key ${staleId} on ${userName}`);
      await keyApi.remove(staleId);
    }

    // Step 2: Create key #2 + derive SigV4 SMTP password + write to secret store (unless resuming).
    if (!resumes) {
      deps.reporter.step(
        `Creating new IAM access key and deriving SigV4 SMTP password for ${region}`,
      );
      const created = await keyApi.create();
      createdKeyId = created.accessKeyId;
      deps.redactor.addLiteral(created.smtpPassword, "SMTP_PASS");

      const secretPairs = [
        { name: "SMTP_USER", value: created.accessKeyId },
        { name: "SMTP_PASS", value: created.smtpPassword },
      ];
      const current = awsSecretsBundled(target)
        ? ((await awsBundleValues(
            deps,
            connector,
            region,
            awsSecretBundleName(plan, environment),
          )) ?? {})
        : undefined;
      const writes = awsSecretWrites(plan, target, environment, secretPairs, current, names);
      await writeManagedSecrets(deps, {
        provider: "aws",
        connector,
        region,
        store: store.store,
        writes,
        names,
        action: "aws-rotate-ses-smtp",
        hash,
        detail: (done) =>
          `Wrote rotated SES SMTP credentials (${names.join(", ")}) in ${done.join(", ")}`,
        again: command,
      });
      storedNewCredentials = true;
    }

    // Step 3: Deploy with the new credentials while old key(s) remain active.
    const run = await dispatchAndFollow(deps, github, {
      workflowFile: workflow,
      ref: plan.cicd.branch,
      inputs: {},
      target: environment,
      command,
      detail: `${workflow} on ${plan.cicd.branch}, for rotated Amazon SES SMTP credentials`,
      timeoutMs: deployWaitMs(plan),
    });
    if (run.status === "waiting") {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `The deploy with the rotated SES SMTP credentials waits for a reviewer in GitHub (${run.runUrl}).`,
        {
          hint: "Approve the run and let it finish, then run this command again to delete the old key.",
        },
      );
    }

    // Step 4: Verify app health before deleting old key(s).
    const computeKind = target.compute;
    if (computeKind === "ecs-fargate" || computeKind === "ecs-ec2") {
      const status = await connector.readStatus({
        appName: plan.app.name,
        environment,
        region,
        computeKind,
      });
      if (!status.healthy) {
        throw new OpsCrewError(
          "COMMAND_FAILED",
          `The app isn't healthy after deploying rotated SES SMTP credentials (${status.compute.kind}: ${status.compute.status}).`,
          {
            hint: `Check \`opscrew logs${options.flags}\` and fix the issue before deleting the old key.`,
          },
        );
      }
    }
  } catch (error) {
    // If we created a new key but failed BEFORE writing it to the secret store, clean up the orphan
    // key so the 2-key slot isn't wasted and the old key remains cleanly active.
    if (createdKeyId !== undefined && !storedNewCredentials) {
      await keyApi.remove(createdKeyId).catch(() => undefined);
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

  // Step 5: Delete old key(s) only after deploy + health check succeeded.
  try {
    for (const oldId of oldKeys) {
      deps.reporter.step(`Deactivating and deleting old IAM access key ${oldId} on ${userName}`);
      await keyApi.deactivate?.(oldId);
      await keyApi.remove(oldId);
    }
  } catch (error) {
    const text = deps.redactor.redact(errorText(error)).replace(/\.$/, "");
    throw new OpsCrewError(
      codeOf(error),
      `${text}. The app already runs with the new SES SMTP credentials, but an old access key may still exist on ${userName}.`,
      {
        hint: `Run \`${command}\` again to finish deleting the old access key, or remove it in AWS IAM.`,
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
      `Rotated SES SMTP credentials on ${userName} in ${region}; removed ${oldKeys.length} old key(s).`,
    ),
  });

  return {
    hash,
    names,
    next: "Send a test email (or check `opscrew status`) to confirm outbound mail flows with the rotated Amazon SES SMTP credentials.",
  };
}
