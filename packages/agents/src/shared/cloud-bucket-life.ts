/**
 * What becomes of an app's file bucket at its cloud (feature 109, plan.md decisions 10 and 11): it
 * outlives the app unless the user asks for its deletion and types a name for it, a new provision
 * connects the app to it again, and `opscrew status` shows it.
 */
import { copyFile, mkdtemp, readdir, rm } from "node:fs/promises";
import path from "node:path";
import type {
  IacEngine,
  ManagedCloudBucket,
  ManagedCloudConnector,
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
import { requestApproval } from "./approvals";
import { connectedBucket } from "./cloud-bucket";
import { hintOf } from "./errors";
import { readValidJson } from "./files";
import { beforeChanges, managedCloudName } from "./managed-cloud";
import { deployedResources } from "./managed-place";

type Connector = Pick<ManagedCloudConnector, "bucket" | "emptyBucket" | "fileStore">;
type Cloud = "aws" | "azure" | "gcp";

interface BucketOfCloud {
  /** The bucket in the infrastructure, and its attribute with the name. */
  type: string;
  name: string;
  attribute: string;
  /** What stays with it: its own settings, and what it is in. */
  with: readonly string[];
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

/** What a deletion takes, counted file by file where this computer can reach them. */
async function countText(
  deps: Pick<PhaseDeps, "reporter">,
  { plan, connector, region }: AtCloud,
  bucket: ManagedCloudBucket,
): Promise<string> {
  const store =
    plan.target.provider === "azure"
      ? undefined
      : connector.fileStore?.({ region, files: { bucket: bucket.name } });
  if (store === undefined) {
    const holds = holdsText(bucket);
    return holds === ""
      ? "every file in it, of which Azure didn't say how many there are"
      : `every file in it: ${holds}`;
  }
  deps.reporter.step(`Counting the files in ${bucket.name}`);
  let files = 0;
  let old = 0;
  let bytes = 0;
  for await (const one of store.versions()) {
    if (one.deletion === true) continue;
    if (one.current) files += 1;
    else old += 1;
    bytes += one.bytes;
  }
  return files + old === 0
    ? "no file, as it is empty"
    : `${plural(files, "file")}${old === 0 ? "" : ` and ${plural(old, "old version")} of files`} (${sizeText(bytes)})`;
}

const GONE =
  "They are gone for good afterwards: neither OpsCrew nor the cloud can bring them back.";

/** The deletion of the bucket that an approved plan makes. */
export interface BucketDrop {
  /** What the user types to approve it. */
  readonly name: string;
  /** What the approval says of it. */
  readonly text: string;
  /** Deletes the files, right before the approved plan's apply deletes the bucket. */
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
  deps: Pick<PhaseDeps, "paths" | "reporter"> &
    Partial<Pick<PhaseDeps, "audit" | "clock" | "redactor">>,
  plan: DeployPlan,
  changes: readonly Pick<ResourceChange, "type" | "action" | "name">[],
  options: { planOnly?: boolean | undefined; connector?: Connector; region?: string } = {},
): Promise<BucketDrop | undefined> {
  const its = cloudOf(plan);
  // Azure's provision names its storage among what its plan deletes.
  if (its === undefined || plan.target.provider === "azure") return undefined;
  const lost = changes.find(
    ({ type, name, action }) => type === its.type && name === its.name && deletes(action),
  );
  if (lost === undefined) return undefined;
  const cloud = nameOf(plan);
  const name = await appBucketName(deps.paths, plan);
  const { connector, region, planOnly } = options;
  const again = lost.action === "replace";
  const kept = again
    ? "A cloud makes a bucket anew when a setting changes that it can't change in place, such as the region. To keep it, put `target.region`, or what else changed under `target`, in opscrew/plan.yaml back as it is in an earlier commit."
    : "To keep it, run `opscrew design`, which puts the bucket back in the plan, or put `target.components.storage` back in opscrew/plan.yaml from an earlier commit.";
  if (
    again ||
    name === undefined ||
    region === undefined ||
    connector?.emptyBucket === undefined ||
    (isManagedCloudTarget(plan.target) && plan.target.components.storage !== undefined)
  ) {
    const message = `This plan ${again ? "replaces" : "deletes"} the app's bucket${name === undefined ? "" : ` ${name}`} on ${cloud}, which holds the app's files, although the design has a bucket. OpsCrew doesn't do that in a provision. Nothing was changed.`;
    const hint = `${kept} Then run provision again.`;
    if (planOnly !== true) throw new OpsCrewError("PHASE_PRECONDITION", message, { hint });
    deps.reporter.warn(`${message} ${hint}`);
    return undefined;
  }
  const at = { plan, connector, region };
  const { emptyBucket } = connector;
  const count = await beforeChanges(deps as PhaseDeps, () =>
    countText(deps, at, { name, whose: "app" }),
  );
  const what = `This design has no bucket for the app, so this plan deletes the app's bucket ${name} on ${cloud} with ${count}. ${GONE}`;
  deps.reporter.warn(`${what} ${kept}`);
  return {
    name,
    text: ` ${what} Type "${name}" to confirm.`,
    empty: async (hash) => {
      deps.reporter.step(`Deleting the files in ${name}`);
      await erase(deps as PhaseDeps, { ...at, connector: { emptyBucket } }, name, hash, false);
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
  if (whose !== "app") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      whose === "closed"
        ? `${cloud} has a ${word} named ${name} already, the name this app's would get, and it belongs to another account or these credentials can't read it. OpsCrew connects the app to none that it can't tell is the app's. Nothing was changed.`
        : `${cloud} has a ${word} named ${name} already, the name this app's would get, but without the marks OpsCrew gives it, so OpsCrew can't tell that it is this app's. Nothing was changed.`,
      {
        hint:
          whose === "closed"
            ? "Check in the cloud's console that you are signed in to the account the app belongs in, with the right to read its storage, then run provision again."
            : `Look at what is in it. If it is this app's, give it ${marks} in the console; if nobody needs it, delete it there. Then run provision again.`,
      },
    );
  }
  const holds = holdsText(found);
  const says = `The app's ${word} ${name} from an earlier deployment is still on ${cloud}${holds === "" ? "" : ` (${holds})`}: this plan connects the app to it again, with every file in it.`;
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

/** Where this computer keeps which bucket a destroy left. */
const leftFile = (deps: Pick<PhaseDeps, "paths">, plan: Pick<DeployPlan, "target">) =>
  path.join(
    deps.paths.stateDir,
    `${plan.target.provider}-kept-bucket-${deps.paths.environment}.json`,
  );
const LeftSchema = z.object({ name: z.string().min(1) });

/** The bucket's part in a destroy. */
export interface BucketAtDestroy {
  /** Where the destroy is planned, and what the engine needs there. */
  readonly dir: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** What the destroy's approval says of it. */
  readonly text: string;
  /** Whether there is a bucket to say something of, or to delete. */
  readonly found: boolean;
  /** Asks for the bucket's own deletion, where it goes too, before anything changes. */
  approve(): Promise<void>;
  /** Takes the bucket out of the state: right before the approved destroy's apply. */
  letGo(): Promise<void>;
  /** Deletes the bucket where that was approved. What stays, for the user to know. */
  finish(): Promise<readonly string[]>;
  /** Removes what planning needed. */
  close(): Promise<void>;
}

/** The files of the root module, and its state, that a plan needs. */
const PLANNED =
  /(?:\.tf|\.tf\.json|\.tfvars|\.tfvars\.json|^\.terraform\.lock\.hcl|^terraform\.tfstate)$/;

/**
 * The app's bucket in `opscrew destroy`. A destroy plan deletes all that the state holds, and a cloud
 * refuses to delete a bucket with files, halfway through. So the bucket is no part of that plan: it is
 * planned on a copy of the state without the bucket, which leaves the state itself only once the plan
 * is approved. With `deleteData` the bucket goes last, through an approval of its own, when no app is
 * left that writes to it.
 */
export async function bucketAtDestroy(
  deps: PhaseDeps,
  input: AtCloud & { engine: IacEngine; infraDir: string; deleteData: boolean },
): Promise<BucketAtDestroy> {
  const { plan, connector, engine, infraDir, deleteData } = input;
  const its = cloudOf(plan);
  const nothing: BucketAtDestroy = {
    dir: infraDir,
    env: deps.env,
    text: "",
    found: false,
    approve: async () => undefined,
    letGo: async () => undefined,
    finish: async () => [],
    close: async () => undefined,
  };
  if (its === undefined) return nothing;
  const inState = await appBucketName(deps.paths, plan);
  const file = leftFile(deps, plan);
  const left = (await readValidJson(file, LeftSchema))?.name;
  if (inState === undefined && !deleteData) return nothing;
  const look = async (name: string | undefined) =>
    connector.bucket?.({ ...appOf(deps, input), ...(name === undefined ? {} : { name }) });
  const cloud = nameOf(plan);
  const word = thing(plan);
  const { root, environment, app } = deps.paths;
  const again = `opscrew destroy${await commandFlags(root, environment, app)} --delete-data`;

  let bucket: ManagedCloudBucket | undefined;
  if (inState !== undefined) {
    // The state says that it is the app's. What the cloud adds is only told.
    const seen = deleteData
      ? await beforeChanges(deps, () => look(inState))
      : await look(inState).catch(() => undefined);
    bucket = { ...(seen ?? {}), name: inState, whose: "app" };
  } else {
    bucket = await beforeChanges(deps, () => look(left));
    if (bucket === undefined) return nothing;
    if (bucket.whose !== "app") {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `OpsCrew can't tell that the ${word} ${bucket.name} on ${cloud} is this app's: ${bucket.whose === "closed" ? "these credentials can't read it" : "it doesn't have the marks OpsCrew gives the app's"}. Nothing was changed.`,
        {
          hint: `Look at it in ${cloud}'s console, and delete it there if it was the app's and you need nothing in it.`,
        },
      );
    }
  }
  const { name } = bucket;
  if (deleteData && connector.emptyBucket === undefined) {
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
        ).filter((one) => one === `${its.type}.${its.name}` || its.with.includes(one));

  const count = deleteData
    ? await beforeChanges(deps, () => countText(deps, input, bucket))
    : undefined;
  const details = `Deletes the app's ${word} ${name} on ${cloud} with ${count}. ${GONE}`;
  const hash = sha256Hex(
    canonicalJson({
      deletes: word,
      name,
      cloud: plan.target.provider,
      region: input.region,
      app: plan.app.name,
      environment,
      count: count ?? "",
    }),
  );
  const holds = holdsText(bucket);
  const stays = `The app's ${word} ${name} on ${cloud} stays with its files${holds === "" ? "" : ` (${holds})`}, and ${costText(plan, bucket)}.`;

  // Copied so that a refused plan leaves the state as it was.
  let copy: string | undefined;
  if (addresses.length > 0) {
    copy = await mkdtemp(path.join(deps.paths.stateDir, "destroy-"));
    for (const one of await readdir(infraDir)) {
      if (PLANNED.test(one)) await copyFile(path.join(infraDir, one), path.join(copy, one));
    }
  }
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
  return {
    dir: copy ?? infraDir,
    env,
    text: deleteData
      ? ` The app's ${word} ${name} and its files go last, with an approval of their own.`
      : ` ${stays} To delete it with every file as well, stop here and run \`${again}\`.`,
    found: true,
    approve: async () => {
      if (!deleteData) return;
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
    },
    letGo: async () => {
      if (addresses.length === 0) return;
      // First, so that a run that stops here still finds the bucket.
      await writeFileAtomic(file, `${JSON.stringify({ name })}\n`);
      await engine.stateRemove(infraDir, addresses, { env: deps.env });
    },
    finish: async () => {
      if (!deleteData) {
        const group =
          plan.target.provider === "azure"
            ? " It is reached only from inside a network of its own, which is gone: to copy files out, allow your address under Networking in the Azure portal."
            : "";
        const back =
          plan.target.provider === "aws" &&
          isManagedCloudTarget(plan.target) &&
          plan.target.components.storage?.config.ownName !== true
            ? "A new deployment gets another bucket: copy the files you need there."
            : "The next `opscrew provision` of this app connects it to them again.";
        return [`${stays} ${back}${group} To delete it with every file in it, run \`${again}\`.`];
      }
      deps.reporter.step(`Deleting the app's ${word} ${name} with its files`);
      try {
        await erase(deps, input, name, hash, true);
      } catch (error) {
        const why = deps.redactor.redact(errorText(error)).replace(/\.$/, "");
        const hint = hintOf(error);
        throw new OpsCrewError(
          "COMMAND_FAILED",
          `${why}. Everything else of the app on ${cloud} is gone. The ${word} ${name} is still there, and some of its files may be deleted already.`,
          {
            hint: `${hint === undefined ? "" : `${hint} `}\`${again}\` goes on with the rest.`,
            cause: error,
          },
        );
      }
      await rm(file, { force: true });
      deps.reporter.success(`Deleted the app's ${word} ${name} with every file in it.`);
      return [];
    },
    close,
  };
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
