/**
 * What becomes of an app's file bucket at its cloud (feature 109, plan.md decisions 10 and 11): it
 * outlives the app unless the user asks for its deletion and types a name for it, a new provision
 * connects the app to it again, and `opscrew status` shows it.
 */
import { rm } from "node:fs/promises";
import path from "node:path";
import type {
  IacEngine,
  ManagedCloudBucket,
  ManagedCloudConnector,
  PlanSummary,
  ResourceChange,
} from "@opscrew/contracts";
import {
  canonicalJson,
  errorText,
  listText,
  OpsCrewError,
  plural,
  sha256Hex,
  writeFileAtomic,
} from "@opscrew/core";
import { type DeployPlan, isManagedCloudTarget } from "@opscrew/plan-schema";
import { z } from "zod";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { requireNoUnfinishedFiles } from "../snapshot/cloud-restore-record";
import { storageVariableKind } from "./app-env";
import { requestApproval } from "./approvals";
import { COPY_AGAIN, connectedBucket, connectedBucketValue, MANAGED_BUCKET } from "./cloud-bucket";
import { DATA_TASK_NAME } from "./data-task";
import { readValidJson } from "./files";
import { beforeChanges, managedCloudName, provisionCommand } from "./managed-cloud";
import {
  deployedResources,
  nothingToDestroy,
  type StateVersion,
  samePlace,
  sameState,
  stateVersion,
} from "./managed-place";
import { planningCopy, removeLeftCopies } from "./planning-copy";
import type { RunEnd } from "./run-end";

type Connector = Pick<ManagedCloudConnector, "bucket" | "emptyBucket" | "fileStore">;
type Cloud = "aws" | "azure" | "gcp";

interface BucketOfCloud {
  /** The bucket in the infrastructure, and its attribute with the name. */
  type: string;
  name: string;
  attribute: string;
  /** What stays with it: its own settings, and what it is in. */
  with: readonly string[];
  /** The account of the key that the app reaches it with, and that account's right to it. */
  key?: readonly string[];
  /** The right the app has to its files, the narrower one first, and who has it. */
  rights: readonly { type: string; name: string; identity: string; right?: string }[];
  /** The outputs that name a bucket the state doesn't hold, for the look at its rules. */
  outputs: (name: string) => Record<string, unknown>;
}

const BUCKETS: Readonly<Record<Cloud, BucketOfCloud>> = {
  aws: {
    type: "aws_s3_bucket",
    name: "uploads",
    attribute: "bucket",
    with: [
      "aws_s3_bucket_cors_configuration.uploads",
      "aws_s3_bucket_lifecycle_configuration.uploads",
      "aws_s3_bucket_policy.uploads",
      "aws_s3_bucket_public_access_block.uploads",
      "aws_s3_bucket_server_side_encryption_configuration.uploads",
      "aws_s3_bucket_versioning.uploads",
    ],
    rights: [{ type: "aws_iam_role_policy", name: "app_files", identity: "role", right: "name" }],
    outputs: (name) => ({ uploads_bucket_name: name }),
  },
  gcp: {
    type: "google_storage_bucket",
    name: "app",
    attribute: "name",
    with: [],
    key: ["google_service_account.files", "google_storage_bucket_iam_member.files_object_user"],
    rights: ["files_object_user", "runtime_object_user"].map((name) => ({
      type: "google_storage_bucket_iam_member",
      name,
      identity: "member",
      right: "role",
    })),
    outputs: (name) => ({ files: { bucket: name } }),
  },
  azure: {
    type: "azurerm_storage_account",
    name: "app",
    attribute: "name",
    with: ["azurerm_resource_group.app", "azurerm_storage_management_policy.app"],
    rights: [
      { type: "azurerm_role_assignment", name: "runtime_storage_blob", identity: "principal_id" },
    ],
    outputs: (name) => ({ storage_url: `https://${name}.blob.core.windows.net/` }),
  },
};

const AZURE_GROUP = "azurerm_resource_group.app";
const cloudOf = (plan: Pick<DeployPlan, "target">): BucketOfCloud | undefined =>
  BUCKETS[plan.target.provider as Cloud];
const nameOf = (plan: Pick<DeployPlan, "target">) =>
  managedCloudName(plan.target.provider) ?? plan.target.provider;
const text = (value: unknown) => (typeof value === "string" && value !== "" ? value : undefined);
const thing = (plan: Pick<DeployPlan, "target">) =>
  plan.target.provider === "azure" ? "storage account" : "bucket";

/** The name of the app's bucket that the state on this computer holds. */
export async function appBucketName(
  paths: Pick<PhaseDeps["paths"], "root">,
  plan: Pick<DeployPlan, "target" | "infra">,
): Promise<string | undefined> {
  const its = cloudOf(plan);
  if (its === undefined) return undefined;
  const there = (await deployedResources(paths, plan)).find(
    ({ type, name }) => type === its.type && name === its.name,
  );
  return text(there?.attributes[its.attribute]);
}

const KIB = 1024;

/** `512 KB`, `3.2 GB`. */
function sizeText(bytes: number): string {
  for (const [unit, size] of [
    ["TB", KIB ** 4],
    ["GB", KIB ** 3],
    ["MB", KIB ** 2],
  ] as const) {
    if (bytes >= size) return `${(bytes / size).toFixed(1)} ${unit}`;
  }
  return bytes === 0 ? "0 KB" : `${Math.max(1, Math.round(bytes / KIB))} KB`;
}

/** What it holds by the cloud's own daily count; nothing where that isn't known. */
function holdsText({ bytes, files }: Pick<ManagedCloudBucket, "bytes" | "files">): string {
  const parts = [
    ...(files === undefined ? [] : [plural(Math.round(files), "file")]),
    ...(bytes === undefined ? [] : [sizeText(bytes)]),
  ];
  return parts.length === 0
    ? ""
    : `${parts.join(" and ")}, old versions included, by the cloud's last count`;
}

const costText = (plan: Pick<DeployPlan, "target">, { monthlyUsd }: Partial<ManagedCloudBucket>) =>
  monthlyUsd === undefined
    ? `${nameOf(plan)} bills what it holds each month`
    : monthlyUsd < 0.01
      ? `${nameOf(plan)} bills less than a cent a month for what it holds now`
      : `${nameOf(plan)} bills about $${monthlyUsd.toFixed(2)} a month for what it holds now`;

interface AtCloud {
  plan: DeployPlan;
  connector: Connector;
  region: string;
}
const appOf = (deps: Pick<PhaseDeps, "paths">, { plan, region }: AtCloud) => ({
  region,
  appName: plan.app.name,
  environment: deps.paths.environment,
  target: plan.target,
});

/**
 * What the bucket holds, counted file by file, where this computer can reach them. An old version
 * and an upload that nobody finished count too: the cloud keeps and bills both.
 */
async function countedText(
  deps: Pick<PhaseDeps, "reporter">,
  { plan, connector, region }: AtCloud,
  name: string,
): Promise<string | undefined> {
  // Azure's storage answers only inside the app's own network.
  if (plan.target.provider === "azure") return undefined;
  const store = connector.fileStore?.({ region, files: { bucket: name } });
  if (store === undefined) return undefined;
  deps.reporter.step(`Counting the files in ${name}`);
  let files = 0;
  let old = 0;
  let bytes = 0;
  for await (const one of store.versions()) {
    if (one.deletion === true) continue;
    if (one.current) files += 1;
    else old += 1;
    bytes += one.bytes;
  }
  const unfinished = (await store.unfinished?.()) ?? 0;
  const uploads = `${plural(unfinished, "upload")} that never finished`;
  if (files + old === 0) {
    return unfinished === 0 ? "no file, as it is empty" : `no file, but ${uploads}`;
  }
  const all = `${plural(files, "file")}${old === 0 ? "" : ` and ${plural(old, "old version")} of files`} (${sizeText(bytes)})`;
  return unfinished === 0 ? all : `${all}, and ${uploads}`;
}

/** What a deletion takes. */
async function lossText(
  deps: Pick<PhaseDeps, "reporter">,
  at: AtCloud,
  bucket: ManagedCloudBucket,
): Promise<string> {
  const counted = await countedText(deps, at, bucket.name);
  if (counted !== undefined) return counted;
  const holds = holdsText(bucket);
  return holds === ""
    ? `every file in it, of which ${nameOf(at.plan)} didn't say how many there are`
    : `every file in it: ${holds}`;
}

/** What nobody can bring back afterwards, as each cloud has it. */
const GONE: Readonly<Record<Cloud, string>> = {
  aws: "They are gone for good afterwards: neither OpsCrew nor AWS can bring them back.",
  gcp: "They are gone afterwards: OpsCrew can't bring them back. Google Cloud itself keeps what is deleted for a week and bills it (soft delete), unless you changed that.",
  azure: "They are gone afterwards: OpsCrew can't bring them back.",
};
const goneText = (plan: Pick<DeployPlan, "target">) => GONE[plan.target.provider as Cloud];

/** The deletion of the bucket that an approved plan makes. */
export interface BucketDrop {
  /** What the user types to approve it. */
  readonly name: string;
  /** What the approval says of it. */
  readonly text: string;
  /**
   * Deletes the files, right before the approved plan's apply deletes the bucket (Azure deletes them
   * with it, in the apply). Every end of the run says from then on that they are gone.
   * @throws OpsCrewError `PLAN_HASH_MISMATCH` when the plan no longer fits the state.
   */
  empty(hash: string): Promise<void>;
}

const deletes = (action: ResourceChange["action"]) => action === "delete" || action === "replace";

/**
 * The deletion of the app's bucket in a provision's plan (feature 109): only for a design without the
 * bucket, never to make it anew, and only once the user types its name. `undefined` when the plan
 * leaves the bucket alone.
 * @throws OpsCrewError `PHASE_PRECONDITION` naming the bucket where it can't be the user's choice.
 */
export async function requireBucketKept(
  deps: Pick<PhaseDeps, "audit" | "clock" | "paths" | "redactor" | "reporter">,
  plan: DeployPlan,
  changes: readonly Pick<ResourceChange, "type" | "action" | "name">[],
  options: {
    planOnly?: boolean | undefined;
    connector: Connector;
    region: string;
    /** The state the plan was made from. */
    state: StateVersion | undefined;
    end: RunEnd;
    /** The bucket that this provision connects the app to again, which the state doesn't hold yet. */
    kept?: string | undefined;
  },
): Promise<BucketDrop | undefined> {
  const its = cloudOf(plan);
  if (its === undefined) return undefined;
  const lost = changes.find(
    ({ type, name, action }) => type === its.type && name !== DATA_TASK_NAME && deletes(action),
  );
  const { connector, region, planOnly, state, end, kept: reconnects } = options;
  if (
    reconnects !== undefined &&
    (lost !== undefined ||
      changes.some((one) => `${one.type}.${one.name}` === AZURE_GROUP && deletes(one.action)))
  ) {
    throw await keptElsewhere(deps, plan, reconnects);
  }
  if (lost === undefined) return undefined;
  const cloud = nameOf(plan);
  const word = thing(plan);
  const azure = plan.target.provider === "azure";
  const name = await appBucketName(deps.paths, plan);
  // OpsCrew 0.2.17 gave it a name without the part that is the app's own, and Azure renames none.
  const renames =
    azure && lost.action === "replace" && name !== undefined && !/[0-9a-f]{8}$/.test(name);
  const again = lost.action === "replace" && !renames;
  const kept = again
    ? "A cloud makes such storage anew when a setting changes that it can't change in place, such as the region. To keep it, put `target.region`, or what else changed under `target`, in opscrew/plan.yaml back as it is in an earlier commit."
    : renames
      ? "To keep them, copy the files out first (allow your address under Networking in the Azure portal), then approve: every later provision plans the same. Until you approve, the app that runs now goes on with this account."
      : `To keep it, run \`opscrew design\`, which puts the ${word} back in the plan, or put \`target.components.storage\` back in opscrew/plan.yaml from an earlier commit.`;
  if (
    again ||
    name === undefined ||
    // Azure deletes the files with their account, in the apply.
    (!azure && connector.emptyBucket === undefined) ||
    (!renames && isManagedCloudTarget(plan.target) && plan.target.components.storage !== undefined)
  ) {
    const message = `This plan ${again ? "replaces" : "deletes"} the app's ${word}${name === undefined ? "" : ` ${name}`} on ${cloud}. It holds the app's files, and OpsCrew doesn't do that in a provision. Nothing was changed.`;
    const hint = `${kept} Then run provision again.`;
    if (planOnly !== true) throw new OpsCrewError("PHASE_PRECONDITION", message, { hint });
    deps.reporter.warn(`${message} ${hint}`);
    return undefined;
  }
  if (planOnly !== true) await requireNoUnfinishedFiles(deps, plan, `delete the app's ${word}`);
  const at = { plan, connector, region };
  const count = await beforeChanges(deps, async () => {
    // The other clouds' files are counted one by one.
    const seen = azure ? await connector.bucket?.({ ...appOf(deps, at), name }) : undefined;
    return lossText(deps, at, { ...seen, name, whose: "app" });
  });
  // The app goes on until the apply takes its right to the files away.
  const meanwhile = azure
    ? "The app can store files until then, and those go too."
    : `The app can store files until the apply takes its right to them away: one that comes in after OpsCrew deleted the files makes ${cloud} keep the bucket and the apply fail, and another \`opscrew provision\` then deletes both.`;
  const why = renames
    ? `OpsCrew 0.2.17 gave the app's storage account a name that another customer can take, and Azure can't rename one, so this plan makes an empty one under a name of the app's own and deletes`
    : `This design has no ${word} for the app, so this plan deletes`;
  const what = `${why} the app's ${word} ${name} on ${cloud} with ${count}. ${goneText(plan)} ${meanwhile}`;
  deps.reporter.warn(`${what} ${kept}`);
  return {
    name,
    text: ` ${what}${renames ? ` ${kept}` : ""} Type "${name}" to confirm.`,
    empty: async (hash) => {
      // The engine would refuse the plan too, but only once the files are gone.
      if (!sameState(state, await stateVersion(path.join(deps.paths.root, plan.infra.dir)))) {
        throw new OpsCrewError(
          "PLAN_HASH_MISMATCH",
          `The infrastructure changed after this plan was made, so OpsCrew deletes no file in ${name}. Nothing was changed.`,
          {
            hint: `Run \`${await provisionCommand(deps)}\` again: it plans anew and asks for your approval.`,
          },
        );
      }
      const said = `The files in ${name} are deleted already.`;
      const some = `Some of the files in ${name} may be deleted already.`;
      if (azure) {
        end.says({
          said,
          stopped: `The files in ${name} may be deleted already.`,
          holds: async () => (await appBucketName(deps.paths, plan)) !== name,
        });
      } else {
        deps.reporter.step(`Deleting the files in ${name}`);
        end.says({ said: some });
      }
      await erase(deps, at, name, hash, false);
      if (!azure) end.says({ said });
    },
  };
}

/** Deletes the files, and with `remove` the bucket, and records it. */
async function erase(
  deps: Pick<PhaseDeps, "audit" | "clock" | "paths">,
  at: AtCloud,
  name: string,
  hash: string,
  remove: boolean,
): Promise<void> {
  const { target: _target, ...app } = appOf(deps, at);
  await deps.audit.append({
    at: deps.clock.now().toISOString(),
    kind: "iac",
    actor: "opscrew",
    action: `${at.plan.target.provider}-bucket-delete`,
    target: hash,
    decision: "allow",
    detail: `Deletes ${remove ? `the bucket ${name} with every file in it` : `every file in the bucket ${name}`}`,
  });
  // Azure deletes the files with their account.
  if (!remove && at.plan.target.provider === "azure") return;
  await at.connector.emptyBucket?.({ ...app, name, remove });
}

/** The app's bucket that an earlier destroy left, for a provision that would make a new one. */
export interface KeptBucket {
  /** For the files (`renderHcl`'s `keptBucket`); absent without such a bucket. */
  readonly input: { readonly keptBucket?: string };
  /** The outputs that name it, for the look at its lifecycle rules. */
  readonly outputs: Readonly<Record<string, unknown>>;
  /** The addresses the state holds, with the bucket's among them. */
  readonly held: readonly string[];
  /** What the approval says of it. */
  readonly text: string;
}

/**
 * Looks for the bucket before a provision makes one: the app is connected to it again only when it
 * is in the app's own account with the marks OpsCrew gives this app's bucket. It changes nothing.
 * @throws OpsCrewError `PHASE_PRECONDITION` for another bucket of that name; nothing changed.
 */
export async function findKeptBucket(
  deps: Pick<PhaseDeps, "paths" | "redactor" | "reporter">,
  input: AtCloud & { held: readonly string[]; outputs: Readonly<Record<string, unknown>> },
): Promise<KeptBucket> {
  const { plan, connector, held, outputs } = input;
  const none: KeptBucket = { input: {}, outputs, held, text: "" };
  const its = cloudOf(plan);
  if (its === undefined || !isManagedCloudTarget(plan.target)) return none;
  const address = `${its.type}.${its.name}`;
  if (plan.target.components.storage === undefined || held.includes(address)) return none;
  const found = await beforeChanges(deps, async () => connector.bucket?.(appOf(deps, input)));
  if (found === undefined) return none;
  const { name, whose } = found;
  const cloud = nameOf(plan);
  const word = thing(plan);
  const marks =
    plan.target.provider === "aws"
      ? `the tags ManagedBy=opscrew, App=${plan.app.name} and Environment=${deps.paths.environment}`
      : plan.target.provider === "gcp"
        ? `the labels managed-by=opscrew, app=${plan.app.name.toLowerCase()} and environment=${deps.paths.environment}`
        : `the tags managed_by=opscrew, app=${plan.app.name} and environment=${deps.paths.environment} on its resource group`;
  if (!isOwn(found, await leftName(deps, plan))) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      whose === "closed"
        ? `${cloud} has a ${word} named ${name} already, the name this app's would get, and it belongs to another account or these credentials can't read it. OpsCrew connects the app to none that it can't tell is the app's. Nothing was changed.`
        : whose === "other"
          ? `${cloud} has a ${word} named ${name} already, the name this app's would get, with the marks of another app or environment, so OpsCrew leaves it alone. Nothing was changed.`
          : `${cloud} has a ${word} named ${name} already, the name this app's would get, but without the marks OpsCrew gives it, so OpsCrew can't tell that it is this app's. Nothing was changed.`,
      {
        hint:
          whose === "closed"
            ? "Check in the cloud's console that you are signed in to the account the app belongs in, with the right to read its storage, then run provision again."
            : `Look at what is in it. If it is this app's, give it ${marks} in the console; if nobody needs it, delete it there. Then run provision again.`,
      },
    );
  }
  const { region: is } = found;
  if (is !== undefined && samePlace(plan.target.provider, "region", is, input.region) === false) {
    // As the cloud's own commands and `design` write a region.
    const plainName = is.replace(/\s+/g, "").toLowerCase();
    throw await keptElsewhere(deps, plan, name, { is: plainName, wants: input.region });
  }
  // It is only told: a count that fails stops nothing.
  const holds = (await countedText(deps, input, name).catch(() => undefined)) ?? holdsText(found);
  const says = `The app's ${word} ${name} from an earlier deployment is still on ${cloud}, with ${holds === "" ? "files that OpsCrew couldn't count" : holds}: this plan connects the app to it again and deletes nothing in it.`;
  deps.reporter.info(
    `${says} If the app still runs, set up from another computer, stop here and provision on that one.`,
  );
  return {
    input: { keptBucket: name },
    outputs: { ...outputs, ...its.outputs(name) },
    held: [...held, address],
    text: ` ${says}`,
  };
}

/**
 * What the approval says when an app that runs gets its bucket's name with the apply: new copies of
 * the version that runs already use the bucket then. After a space; empty when nothing changes that.
 */
export async function switchApprovalText(
  plan: Pick<DeployPlan, "app" | "target" | "processes">,
  input: {
    outputs: Readonly<Record<string, unknown>>;
    values: {
      changes: (
        outputs: Readonly<Record<string, unknown>>,
      ) => Promise<{ values: readonly { name: string }[]; waiting: readonly string[] }>;
    };
    /** The plan makes the bucket. */
    creates: boolean;
  },
): Promise<string> {
  const named = new Set(
    plan.app.env.flatMap(({ name, source }) =>
      source === "derived" &&
      connectedBucketValue(name, storageVariableKind(name), plan) === MANAGED_BUCKET
        ? [name]
        : [],
    ),
  );
  if (named.size === 0) return "";
  const { values, waiting } = await input.values.changes(input.outputs);
  if (![...values.map(({ name }) => name), ...waiting].some((name) => named.has(name))) return "";
  const workers = plan.processes.workers.some(({ enabled }) => enabled);
  const copies = `new copies of the version that runs now${workers ? ", also of its workers," : ""} do so right after this apply`;
  return ` The app then looks for its files in its bucket: ${copies}, before any deploy. ${
    input.creates
      ? `OpsCrew makes the bucket, and it is empty: approve this when nobody uploads files, copy the files as soon as the bucket is there, then deploy, and ${COPY_AGAIN}.`
      : `So copy the files that the app needs to the bucket before you approve this, deploy after it, and ${COPY_AGAIN}.`
  }`;
}

/**
 * A provision whose bucket from an earlier deployment can't stay where the plan puts the app: Azure
 * would make the storage account anew, without its files.
 */
async function keptElsewhere(
  deps: Pick<PhaseDeps, "paths">,
  plan: Pick<DeployPlan, "target">,
  name: string,
  /** Where the files are, and the plan's region; absent when it is anything else that changed. */
  regions?: { is: string; wants: string },
): Promise<OpsCrewError> {
  const { root, environment, app } = deps.paths;
  const flags = await commandFlags(root, environment, app);
  const cloud = nameOf(plan);
  const word = thing(plan);
  const deletes =
    (await leftName(deps, plan)) === name
      ? `run \`opscrew destroy${flags} --delete-data\``
      : `delete the ${word} ${name} in ${plan.target.provider === "azure" ? "the Azure portal" : `${cloud}'s console`}`;
  const provision = `opscrew provision${flags}`;
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    regions === undefined
      ? `This plan deletes the app's ${word} ${name} from an earlier deployment, or makes it anew, and the files in it would be gone. Nothing was changed.`
      : `The app's files from an earlier deployment are in the ${word} ${name} in ${regions.is} on ${cloud}, and opscrew/plan.yaml puts the app in ${regions.wants}. ${cloud} can't move a ${word}, so it would make an empty one and delete those files. Nothing was changed.`,
    {
      hint: `${regions === undefined ? `To keep the files, put what changed under \`target\` in opscrew/plan.yaml back as it is in an earlier commit` : `To keep the files, put the app where they are: \`opscrew design${flags} --set region=${regions.is}\``}, then run \`${provision}\`. To give them up instead, delete them on purpose: ${deletes}, then run \`${provision}\`.`,
    },
  );
}

/** Where this computer keeps which bucket a destroy left. */
const leftFile = (deps: Pick<PhaseDeps, "paths">, plan: Pick<DeployPlan, "target">) =>
  path.join(
    deps.paths.stateDir,
    `${plan.target.provider}-kept-bucket-${deps.paths.environment}.json`,
  );
const LeftSchema = z.object({ name: z.string().min(1) });
const leftName = async (deps: Pick<PhaseDeps, "paths">, plan: Pick<DeployPlan, "target">) =>
  (await readValidJson(leftFile(deps, plan), LeftSchema))?.name;

/**
 * Whether the bucket is this app's: by its marks, or, only while it lacks some, by its name in this
 * computer's record (`left`) of the one a destroy kept. Another app's marks always win.
 */
const isOwn = ({ name, whose }: ManagedCloudBucket, left: string | undefined) =>
  whose === "app" || (whose === "unmarked" && name === left);

/** A destroy at the end of a move: the app runs elsewhere, and `opscrew destroy` would be of there. */
export interface MovedAway {
  /** The command that goes on where this destroy stops. */
  readonly command: string;
  /** The app goes on using the bucket with its key, so that key's account stays too. */
  readonly keepsBucket: boolean;
}

/** The bucket's part in a destroy. */
export interface BucketAtDestroy {
  /** Where the destroy is planned, and what the engine needs there. */
  readonly dir: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** What the destroy's approval says of it. */
  readonly text: string;
  /** @throws OpsCrewError when the destroy's plan has the bucket in it; nothing was deleted. */
  check(planned: Pick<PlanSummary, "changes">): void;
  /** Asks for the bucket's own deletion, where it goes too, before anything changes. */
  approve(): Promise<void>;
  /** Takes the bucket out of the state: right before the approved destroy's apply. */
  letGo(): Promise<void>;
  /** Deletes the bucket where that was approved. What stays, for the user to know. */
  finish(): Promise<readonly string[]>;
  /** All of that for a destroy whose plan is empty: at most the bucket is left. What stays. */
  alone(): Promise<readonly string[]>;
  /** Removes what planning needed. */
  close(): Promise<void>;
}

/**
 * The app's bucket in `opscrew destroy`. A destroy plan deletes all that the state holds, and a cloud
 * refuses to delete a bucket with files, halfway through. So the bucket is no part of that plan: it is
 * planned on a copy of the state without the bucket, which leaves the state itself only once the plan
 * is approved. With `deleteData` the bucket goes last, through an approval of its own, when no app is
 * left that writes to it.
 */
export async function bucketAtDestroy(
  deps: PhaseDeps,
  input: Omit<AtCloud, "connector"> & {
    /** Makes the cloud's connector: a destroy of an app without a bucket needs none. */
    connect: () => Promise<Connector>;
    engine: IacEngine;
    infraDir: string;
    deleteData: boolean;
    moved?: MovedAway | undefined;
    end: RunEnd;
  },
): Promise<BucketAtDestroy> {
  const { plan, region, engine, infraDir, deleteData, moved, end } = input;
  const its = cloudOf(plan);
  const nothing: { -readonly [key in keyof BucketAtDestroy]: BucketAtDestroy[key] } = {
    dir: infraDir,
    env: deps.env,
    text: "",
    check: () => undefined,
    approve: async () => undefined,
    letGo: async () => undefined,
    finish: async () => [],
    alone: async () => {
      await nothingToDestroy(deps, plan);
      return [];
    },
    close: async () => undefined,
  };
  if (its === undefined) return nothing;
  /** The bucket never goes with a destroy's plan, whatever the engine made of the state. */
  const check = (parts: readonly string[]) => (planned: Pick<PlanSummary, "changes">) => {
    const one = planned.changes.find(({ type, name }) => parts.includes(`${type}.${name}`));
    if (one === undefined) return;
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `This destroy's plan has ${one.address} in it, which belongs to the app's files, and OpsCrew deletes those only on their own. Nothing was deleted.`,
      {
        hint: `Look in ${plan.infra.dir} for something you changed or added there that names it, and undo that. Then run the command again.`,
      },
    );
  };
  nothing.check = check([`${its.type}.${its.name}`]);
  await removeLeftCopies(deps.paths.stateDir);
  const inState = await appBucketName(deps.paths, plan);
  const file = leftFile(deps, plan);
  const left = await leftName(deps, plan);
  if (inState === undefined && left === undefined && !deleteData) return nothing;
  // It writes to the bucket, and can't go on once the app is gone.
  await requireNoUnfinishedFiles(deps, plan, "destroy the app");
  const connector = await input.connect();
  const at: AtCloud = { plan, region, connector };
  const look = async (name: string | undefined) =>
    connector.bucket?.({ ...appOf(deps, at), ...(name === undefined ? {} : { name }) });
  const cloud = nameOf(plan);
  const word = thing(plan);
  const { root, environment, app } = deps.paths;
  const plain = moved?.command ?? `opscrew destroy${await commandFlags(root, environment, app)}`;
  const again = `${plain} --delete-data`;

  let bucket: ManagedCloudBucket | undefined;
  let marked = true;
  /** Somebody deleted it at the cloud: the state still has it. */
  let gone = false;
  if (inState !== undefined) {
    // The state says that it is the app's. What the cloud adds is only told.
    const seen = deleteData
      ? await beforeChanges(deps, () => look(inState))
      : await look(inState).catch(() => ({}) as Partial<ManagedCloudBucket>);
    gone = seen === undefined && connector.bucket !== undefined;
    marked =
      seen === undefined ||
      seen.whose === undefined ||
      seen.whose === "app" ||
      seen.whose === "unmarked";
    bucket = { ...seen, name: inState, whose: "app" };
  } else if (left !== undefined && !deleteData) {
    // An earlier destroy left it, or one that stopped halfway.
    bucket = await look(left).catch(() => ({ name: left, whose: "app" as const }));
    if (bucket === undefined) return nothing;
    marked = isOwn(bucket, left);
  } else {
    bucket = await beforeChanges(deps, () => look(left));
    if (bucket === undefined) return nothing;
    if (left === undefined) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `OpsCrew can't tell from this computer whether the app still runs: it has neither the app's bucket in its state nor a record of a destroy that kept the files. So it leaves the ${word} ${bucket.name} on ${cloud} alone. Nothing was changed.`,
        {
          hint: `Run \`${again}\` on the computer that you deployed the app from. If the app no longer runs anywhere and you need nothing in the ${word}, delete it in ${cloud}'s console. \`${plain}\` destroys what this computer knows of and leaves the files.`,
        },
      );
    }
    if (!isOwn(bucket, left)) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `OpsCrew can't tell that the ${word} ${bucket.name} on ${cloud} is this app's: ${bucket.whose === "closed" ? "these credentials can't read it" : bucket.whose === "other" ? "it has the marks of another app or environment" : "it doesn't have the marks OpsCrew gives the app's"}. Nothing was changed.`,
        {
          hint: `Look at it in ${cloud}'s console, and delete it there if it was the app's and you need nothing in it.`,
        },
      );
    }
  }
  const { name } = bucket;
  const deletesFiles = deleteData && !gone;
  if (deletesFiles && connector.emptyBucket === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `This version of the ${cloud} package can't delete the app's ${word}. Nothing was changed.`,
      { hint: "Install a newer version of OpsCrew, then run the command again." },
    );
  }
  const addresses =
    inState === undefined
      ? []
      : (
          await engine.stateResources(path.join(infraDir, "terraform.tfstate"), { env: deps.env })
        ).filter(
          (one) =>
            one === `${its.type}.${its.name}` ||
            // Without it nothing keeps Azure's group, so that goes with the rest.
            (its.with.includes(one) && !(gone && one === AZURE_GROUP)) ||
            (moved?.keepsBucket === true && its.key?.includes(one)),
        );

  const count = deletesFiles
    ? await beforeChanges(deps, () => lossText(deps, at, bucket))
    : undefined;
  const details = `Deletes the app's ${word} ${name} on ${cloud} with ${count}. ${goneText(plan)}`;
  const hash = sha256Hex(
    canonicalJson({
      deletes: word,
      name,
      cloud: plan.target.provider,
      region,
      app: plan.app.name,
      environment,
      count: count ?? "",
    }),
  );
  const holds = holdsText(bucket);
  const account = text(
    (await deployedResources(deps.paths, plan)).find(
      ({ type, name: called }) => `${type}.${called}` === its.key?.[0],
    )?.attributes.email,
  );
  const stays = `The app's ${word} ${name} on ${cloud} stays with its files${holds === "" ? "" : ` (${holds})`}, and ${costText(plan, bucket)}.`;

  /** Whose it is after a move, which `opscrew destroy` no longer deletes. */
  const yours =
    moved?.keepsBucket === true
      ? `The app goes on using it, with its key of the account ${account ?? "that OpsCrew made for it"}. Both are yours alone now: OpsCrew no longer manages them, and without either the app can't reach its files.`
      : `The app no longer uses it, and it is yours alone now: once you need nothing in it, delete it in ${plan.target.provider === "azure" ? "the Azure portal" : `${cloud}'s console`}.`;

  // Copied so that a refused plan leaves the state as it was.
  const copy = addresses.length > 0 ? await planningCopy(infraDir, deps.paths.stateDir) : undefined;
  const planned = copy === undefined ? undefined : await stateVersion(copy);
  const env =
    copy === undefined
      ? deps.env
      : { ...deps.env, TF_DATA_DIR: path.resolve(infraDir, deps.env.TF_DATA_DIR ?? ".terraform") };
  const close = async () => {
    if (copy !== undefined) await rm(copy, { recursive: true, force: true });
  };
  if (copy !== undefined) {
    try {
      await engine.stateRemove(copy, addresses, { env });
    } catch (error) {
      await close();
      throw error;
    }
  }
  const approve = async () => {
    if (!deletesFiles) return;
    await requestApproval(deps, {
      kind: "iac-apply",
      title: `Delete the files of ${plan.app.name} on ${cloud}`,
      details: `${details} Type "${plan.app.name}" to confirm.`,
      hash,
      guard: { allowDestroy: true, confirmPhrase: plan.app.name },
      refused: {
        plan: `deletion of the app's ${word}`,
        unchanged: "Nothing was deleted.",
        again,
        scripted: false,
      },
    });
    await deps.approvals.assertApprovedPlan(hash, { allowDestroy: true });
  };
  const letGo = async () => {
    if (copy !== undefined && !sameState(planned, await stateVersion(infraDir))) {
      throw new OpsCrewError(
        "PLAN_HASH_MISMATCH",
        "The infrastructure changed after this destroy was planned. Nothing was deleted.",
        {
          hint: `Run \`${deleteData ? again : plain}\` again: it plans anew and asks for your approval.`,
        },
      );
    }
    if (!gone) {
      end.says({
        said: `The app's ${word} ${name} on ${cloud} is still there with its files.`,
        next: deleteData
          ? `\`${again}\` goes on with the rest, and deletes them last.`
          : `\`${plain}\` goes on with the rest and leaves them.`,
      });
    }
    if (addresses.length === 0) return;
    // First, so that a run that stops here still finds the bucket.
    if (!gone) await writeFileAtomic(file, `${JSON.stringify({ name })}\n`);
    await engine.stateRemove(infraDir, addresses, { env: deps.env });
  };
  const finish = async () => {
    if (gone) {
      await rm(file, { force: true });
      deps.reporter.info(`The app's ${word} ${name} was gone from ${cloud} already.`);
      return [];
    }
    if (!deleteData) {
      const group =
        plan.target.provider === "azure"
          ? " It is reached only from inside a network of its own, which is gone: to copy files out, allow your address under Networking in the Azure portal."
          : "";
      if (moved !== undefined) return [`${stays} ${yours}${group}`];
      // S3 completed the name of an earlier OpsCrew's bucket, so no other run comes to it.
      const other =
        plan.target.provider === "aws" &&
        isManagedCloudTarget(plan.target) &&
        plan.target.components.storage?.config.ownName !== true;
      const back = other
        ? "A new deployment gets another bucket: copy the files you need there."
        : marked
          ? "The next `opscrew provision` of this app connects it to them again."
          : "The next `opscrew provision` of this app finds it, and says what to do with it.";
      return [`${stays} ${back}${group} To delete it with every file in it, run \`${again}\`.`];
    }
    deps.reporter.step(`Deleting the app's ${word} ${name} with its files`);
    end.says({
      said: `Everything else of the app on ${cloud} is gone. The ${word} ${name} is still there, and its files are deleted already, some or all of them.`,
      next: `\`${again}\` goes on with the rest.`,
    });
    await erase(deps, at, name, hash, true);
    end.says({ said: `The files in ${name} are deleted already, and the ${word} too.` });
    await rm(file, { force: true });
    deps.reporter.success(`Deleted the app's ${word} ${name} with every file in it.`);
    return [];
  };
  return {
    dir: copy ?? infraDir,
    env,
    text: gone
      ? ` The app's ${word} ${name} is gone from ${cloud} already.`
      : deleteData
        ? ` The app's ${word} ${name} and its files go last, with an approval of their own.`
        : moved !== undefined
          ? ` ${stays} ${yours}`
          : ` ${stays} To delete it with every file as well, stop here and run \`${again}\`.`,
    check: check([`${its.type}.${its.name}`, ...addresses]),
    approve,
    letGo,
    alone: async () => {
      if (!deletesFiles) {
        await nothingToDestroy(
          deps,
          plan,
          addresses.length === 0 ? undefined : { addresses, name: `${word} ${name}`, again },
        );
        // Nothing has to change for it: the state goes on naming it.
        if (inState !== undefined && !gone) {
          if (moved !== undefined) return [`${stays} ${yours}`];
          return [
            `Only the app's ${word} ${name} is left on ${cloud}, with its files${holds === "" ? "" : ` (${holds})`}, and ${costText(plan, bucket)}. To delete it with every file in it, run \`${again}\`.`,
          ];
        }
      }
      await approve();
      await letGo();
      return finish();
    },
    finish,
    close,
  };
}

/**
 * The end of a destroy whose resources are gone: the domain's records, through an approval of their
 * own, then the bucket, whose approval was given before anything went. So the bucket's part is done
 * also when the records' stops, which is thrown after it. Answers what is left for the user.
 */
export async function endDestroy(
  deps: Pick<PhaseDeps, "reporter" | "redactor">,
  records: () => Promise<{ left?: string }>,
  bucket: Pick<BucketAtDestroy, "finish">,
): Promise<readonly string[]> {
  const removed = await records().catch((error: unknown) => ({ error }));
  if (!("error" in removed)) {
    return [...(removed.left === undefined ? [] : [removed.left]), ...(await bucket.finish())];
  }
  const { error } = removed;
  let kept: readonly string[];
  try {
    kept = await bucket.finish();
  } catch (failed) {
    deps.reporter.warn(deps.redactor.redact(errorText(error)));
    throw failed;
  }
  for (const line of kept) deps.reporter.info(deps.redactor.redact(line));
  throw error;
}

/**
 * The bucket's row in `opscrew status`, from calls that only read and cost nothing; none for an app
 * without one. `more` is what else a cloud has to say of it.
 */
export async function bucketStatusLines(
  deps: Pick<PhaseDeps, "paths" | "redactor">,
  input: AtCloud,
  more: () => Promise<readonly string[]> = async () => [],
): Promise<string[]> {
  const { plan, connector } = input;
  const its = cloudOf(plan);
  const name = await appBucketName(deps.paths, plan);
  if (its === undefined || name === undefined || connector.bucket === undefined) return [];
  const resources = await deployedResources(deps.paths, plan);
  const access = its.rights
    .flatMap((one) =>
      resources
        .filter(({ type, name: called }) => type === one.type && called === one.name)
        .flatMap(({ attributes }) => {
          const identity = text(attributes[one.identity]);
          const right = one.right === undefined ? undefined : text(attributes[one.right]);
          return identity === undefined
            ? []
            : [{ identity, ...(right === undefined ? {} : { right }) }];
        }),
    )
    .at(0);
  const word = thing(plan);
  const title = `${word[0]?.toUpperCase()}${word.slice(1)} ${name}`;
  // Azure's storage has no such setting: the app always signs in to it.
  const connected = plan.target.provider === "azure" || connectedBucket(plan) !== undefined;
  try {
    const found = await connector.bucket({
      ...appOf(deps, input),
      name,
      ...(access === undefined ? {} : { access }),
    });
    if (found === undefined) {
      return [
        `${title}: missing at ${nameOf(plan)}, although OpsCrew made it. The app can't keep files. \`opscrew provision\` makes a new, empty one.`,
      ];
    }
    if (found.whose === "closed") {
      return [`${title}: these credentials may not read it, so OpsCrew can't say how it is.`];
    }
    const reach = !connected
      ? "the app doesn't use it"
      : access === undefined || found.reachable === false
        ? "the app can't reach it, as its right to the files is missing (`opscrew provision` gives it again)"
        : found.reachable === true
          ? "the app can reach it"
          : "whether the app can reach it isn't known";
    const holds = holdsText(found);
    const parts = [
      ...(found.private === undefined
        ? []
        : [found.private ? "private" : "NOT protected from public access"]),
      reach,
      holds === "" ? "its size isn't known (a new one has none for a day or two)" : holds,
    ];
    return [`${title}: ${parts.join("; ")}`, ...(await more())];
  } catch (error) {
    const why = deps.redactor.redact(errorText(error)).replace(/\.$/, "");
    return [`${title}: OpsCrew couldn't read it. ${why}.`];
  }
}

/** The keys of the bucket's account that the app doesn't use, in a sentence; none without any. */
export const spareKeysText = (ids: readonly string[], rotate: string): string[] =>
  ids.length === 0
    ? []
    : [
        `Storage keys the app doesn't use: ${listText(ids)}, left from a run that stopped. \`${rotate}\` deletes them when it replaces the key.`,
      ];
