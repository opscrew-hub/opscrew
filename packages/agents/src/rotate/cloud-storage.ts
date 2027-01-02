/**
 * `opscrew rotate storage` (feature 109): a new key for an app whose S3 client reaches its bucket on
 * Google Cloud with one. The old key works until the app runs with the new one: OpsCrew makes a key,
 * stores it, deploys, checks the app and only then deletes the old key. Which of these is left is
 * read from the cloud, so running it again finishes a rotation that stopped. Where another command
 * changed the keys meanwhile, it stops and leaves them.
 */
import { posix, resolve } from "node:path";
import type { IacEngine, ManagedCloudConnector } from "@opscrew/contracts";
import {
  canonicalJson,
  errorText,
  listText,
  OpsCrewError,
  realSleep,
  sha256Hex,
} from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import {
  fileKeyPlace,
  HalfKeyError,
  OtherKeyRunError,
  OverwrittenKeyError,
  readFileKeys,
  removeFileKeys,
  replaceFileKey,
  requireNoOtherRun,
  unfinishedText,
  withFileKeys,
} from "../gcp/file-key";
import { requestApproval } from "../shared/approvals";
import { type DispatchRepository, deployWaitMs, dispatchAndFollow } from "../shared/deploy-run";
import { chooseEngine } from "../shared/engine";
import { codeOf, hintOf } from "../shared/errors";
import {
  beforeChanges,
  previousOutputs,
  provisionCommand,
  requireManagedAccount,
  requireSameAccount,
} from "../shared/managed-cloud";
import type { CloudRotation } from "./cloud";
import { cloudStore } from "./cloud-database";

/** The name `opscrew rotate` takes for it. */
export const CLOUD_STORAGE = "storage";

/** Google may take a minute to know a new key everywhere. */
const KNOWN_MS = 60_000;

/** That `plan`'s app has no key for its files that OpsCrew made. */
export function noStorageKey(plan: DeployPlan, cloud: string, flags: string): OpsCrewError {
  return new OpsCrewError(
    "INVALID_INPUT",
    `OpsCrew made no storage key for ${plan.app.name} on ${cloud}. Only an app with an S3 client in a bucket on Google Cloud has one. Nothing was changed.`,
    {
      hint: `\`opscrew rotate${flags}\` lists what it rotates here. A key of a storage of your own is replaced where that storage is: then set it in this terminal and run \`opscrew rotate app:<NAME>${flags}\`.`,
    },
  );
}

/**
 * Replaces the key.
 * @throws OpsCrewError `PHASE_PRECONDITION` before the first provision or without GitHub, and
 * `APPROVAL_REFUSED`; then nothing changed. After that, the old key works wherever it stopped until
 * the app is deployed with the new one, and its hint names the command that goes on.
 * Halves of two keys in the store are the exception: its message then says so.
 */
export async function rotateCloudStorageKey(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: {
    engine?: IacEngine;
    github?: () => Promise<DispatchRepository>;
    sleep?: (ms: number) => Promise<void>;
    flags: string;
  },
): Promise<CloudRotation> {
  const { root, environment } = deps.paths;
  const { sleep = realSleep } = options;
  const command = `opscrew rotate ${CLOUD_STORAGE}${options.flags}`;
  if (options.github === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "A new storage key needs a deploy before the old one can go, and OpsCrew has no GitHub repository to start it in. Nothing was changed.",
      { hint: `Run \`${command}\` in the app's repository, with a GitHub token.` },
    );
  }
  const github = await options.github();
  const engine = options.engine ?? (await chooseEngine(deps, plan.infra.engine));
  const outputs = await previousOutputs(engine, resolve(root, plan.infra.dir), deps.env);
  const { plugin, store } = await cloudStore(deps, plan, engine);
  const connector = store.connector as Parameters<typeof fileKeyPlace>[1]["connector"] &
    typeof store.connector &
    StatusReader;
  const { region } = store;
  const place = fileKeyPlace(deps, { plan, connector, region, outputs });
  const state =
    place === undefined
      ? undefined
      : await beforeChanges(deps, async () => {
          await requireNoOtherRun(place, command);
          return readFileKeys(deps, place);
        });
  const current = state?.current;
  if (place === undefined || state === undefined || current === undefined || !state.complete) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${plan.app.name} doesn't have a working key for its bucket yet. Nothing was changed.`,
      { hint: `Run \`${await provisionCommand(deps)}\`, which makes one.` },
    );
  }
  const { account } = place;
  const { unfinished } = state;
  // The store has the newest key: an earlier run stopped before it deleted the one before.
  const resumes = unfinished.length === 0 && state.older.length > 0;
  const old = resumes ? state.older : [...state.older, current];
  const names = [...place.ids, ...place.secrets].sort();
  const workflow = posix.basename(plan.cicd.workflowPath);
  const project = await requireManagedAccount(deps, plugin, connector);
  const hash = sha256Hex(
    canonicalJson({
      rotation: CLOUD_STORAGE,
      target: plugin.id,
      app: plan.app.name,
      environment,
      project,
      region,
      account,
      resumes,
      unfinished,
      old,
      names,
      workflow,
      branch: plan.cicd.branch,
    }),
  );
  const steps = [
    ...(unfinished.length === 0 ? [] : [`deletes ${listText(unfinished)}`]),
    ...(resumes
      ? []
      : [`makes a new key of ${account} and writes it to ${store.store} as ${listText(names)}`]),
    `starts ${workflow}, which deploys the branch ${plan.cicd.branch} as it is now`,
    "checks that the app is healthy",
    `deletes the old ${old.length === 1 ? "key" : "keys"} ${listText(old)}`,
  ];
  await requestApproval(deps, {
    title: `${resumes ? "Finish replacing" : "Replace"} the storage key of ${plan.app.name} on Google Cloud (${region})`,
    details: `${unfinished.length === 0 ? "" : `${unfinishedText(unfinished)} `}In ${project}, OpsCrew ${steps.slice(0, -1).join(", ")}, and then ${steps.at(-1)}. Links to files that the app signed with the old key stop working then.`,
    hash,
    refused: { plan: "key rotation", unchanged: "Nothing was rotated.", again: command },
  });
  await deps.approvals.assertApprovedRemoteExec(hash);
  await requireSameAccount(deps, plugin, connector, project);

  let has = current;
  /** After `error`, which of the app's keys work; nothing where another command changed them. */
  const left = (error: unknown) =>
    error instanceof OtherKeyRunError || error instanceof OverwrittenKeyError
      ? ""
      : error instanceof HalfKeyError
        ? `Copies that run already still have ${current}.`
        : `${works}.${has === current && unfinished.length > 0 ? " New copies of the app may still not reach their files." : ""}`;
  const works = `The old ${old.length === 1 ? "key" : "keys"} ${listText(old)} still ${old.length === 1 ? "works" : "work"}`;
  try {
    has = await withFileKeys(deps, place, state, command, async () => {
      if (resumes) return current;
      deps.reporter.step("Making a new storage key, which Google takes up to a minute to know");
      return replaceFileKey(deps, place, state, {
        hash,
        again: command,
        rotate: command,
        sleep,
        ready: () => sleep(KNOWN_MS),
      });
    });
    const run = await dispatchAndFollow(deps, plan, github, {
      workflowFile: workflow,
      ref: plan.cicd.branch,
      inputs: {},
      target: environment,
      command,
      detail: `${workflow} on ${plan.cicd.branch}, for the new storage key`,
      timeoutMs: deployWaitMs(plan),
    });
    if (run.status === "waiting") {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `The deploy with the new key waits for a reviewer in GitHub (${run.runUrl}).`,
        { hint: "Approve the run and let it finish." },
      );
    }
    const status = await connector.readStatus({
      appName: plan.app.name,
      environment,
      region,
      computeKind: (plan.target as { compute: string }).compute,
    });
    if (!status.healthy) {
      throw new OpsCrewError(
        "COMMAND_FAILED",
        `The app isn't healthy after the deploy with the new key (${status.compute.kind}: ${status.compute.status}).`,
        { hint: `See why with \`opscrew logs${options.flags}\`.` },
      );
    }
  } catch (error) {
    throw stopped(deps, error, left(error), command);
  }
  try {
    await withFileKeys(
      deps,
      place,
      (now) => now.current === has,
      command,
      () => removeFileKeys(deps, place, old, hash),
    );
  } catch (error) {
    throw stopped(
      deps,
      error,
      error instanceof OtherKeyRunError
        ? ""
        : "The app runs with the new key, and an old one may still work.",
      command,
    );
  }
  return {
    hash,
    names,
    next: "open a file in the app to check that it still reaches its bucket. Links that it signed with the old key no longer work.",
  };
}

type StatusReader = Pick<ManagedCloudConnector, "readStatus">;

/** `error` with what still works and the command that goes on from there. */
function stopped(
  deps: Pick<PhaseDeps, "redactor">,
  error: unknown,
  works: string,
  command: string,
): OpsCrewError {
  const text = deps.redactor.redact(errorText(error)).replace(/\.$/, "");
  return new OpsCrewError(codeOf(error), `${text}.${works === "" ? "" : ` ${works}`}`, {
    hint:
      error instanceof OtherKeyRunError
        ? (error.hint ?? "")
        : `${hintOf(error)}Then run \`${command}\` again: it goes on from here.`,
    cause: error,
  });
}
