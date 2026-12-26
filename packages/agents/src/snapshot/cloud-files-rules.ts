/**
 * Whether the app's file bucket has a lifecycle rule that the user made (feature 104): looked for
 * before a provision renders its files, because a cloud has one list of rules per bucket, which
 * OpsCrew's rule would replace, or be refused beside.
 */
import type { ManagedCloudConnector, ManagedCloudFileRules } from "@opscrew/contracts";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { beforeChanges } from "../shared/managed-cloud";

const BUCKETS = [
  "aws_s3_bucket.uploads",
  "azurerm_storage_account.app",
  "google_storage_bucket.app",
];

/** What a provision lets go of when the user has a rule: OpsCrew's own, and since when it was there. */
const LET_GO = [
  "aws_s3_bucket_lifecycle_configuration.uploads",
  "azurerm_storage_management_policy.app",
  "terraform_data.files_since",
];

/** What the provider's `renderHcl` gets for the rules that are there. */
export interface FileRulesInput {
  readonly keptBucket?: string;
  readonly fileRules?: ManagedCloudFileRules;
  readonly stateResources?: readonly string[];
}

/** The name of an app's storage account on Azure, from the address in its outputs. */
function storageAccount({ storage_url: url }: Readonly<Record<string, unknown>>) {
  return typeof url === "string" ? /^https:\/\/([a-z0-9]{3,24})\.blob\./.exec(url)?.[1] : undefined;
}

/**
 * Each way a provision may have rendered the bucket's rules, for `opscrew drift`. `outputs`
 * are the infrastructure's from its last apply. A provision that took over the bucket `kept` named it
 * in its files (feature 109), which stay so until the next one.
 */
export function fileRulesRenders(
  target: { readonly components: { readonly storage?: unknown } },
  outputs: Readonly<Record<string, unknown>> = {},
  kept?: string,
): readonly FileRulesInput[] {
  if (target.components.storage === undefined) return [{}];
  const days = outputs.files_rule_days;
  const left = storageAccount(outputs);
  const fileRules = { yours: true, ...(typeof days === "number" ? { days } : {}) };
  const renders = [
    {},
    { fileRules },
    { fileRules, stateResources: LET_GO },
    ...(left === undefined ? [] : [{ fileRules: { yours: false, left } }]),
  ];
  return kept === undefined
    ? renders
    : [...renders, ...renders.map((one) => ({ ...one, keptBucket: kept }))];
}

/** The input for a provision: nothing while OpsCrew's rule is the only one. */
export async function fileRulesInput(
  deps: Pick<PhaseDeps, "paths" | "redactor" | "reporter">,
  input: {
    readonly plan: DeployPlan;
    readonly connector: Pick<ManagedCloudConnector, "fileRules">;
    /** The infrastructure's outputs and the addresses in its state, from before this run. */
    readonly outputs: Readonly<Record<string, unknown>>;
    readonly held: readonly string[];
  },
): Promise<FileRulesInput> {
  const { plan, connector, outputs, held } = input;
  const { target } = plan;
  if (!("components" in target) || target.components.storage === undefined) return {};
  if (!held.some((address) => BUCKETS.includes(address))) return {};
  const fileRules = await beforeChanges(deps, async () =>
    connector.fileRules?.({
      region: target.region,
      appName: plan.app.name,
      environment: deps.paths.environment,
      target,
      outputs,
    }),
  );
  if (fileRules === undefined) return {};
  if (held.includes("azurerm_storage_account.app") && storageAccount(outputs) === undefined) {
    deps.reporter.info(
      "OpsCrew doesn't know the address of the app's storage yet, so it couldn't look for lifecycle rules there. If Azure refuses the storage's policy because one exists already, provision again: OpsCrew then knows the address, and leaves a rule of yours alone.",
    );
  }
  if (!fileRules.yours) {
    const taken =
      fileRules.left !== undefined && !held.includes("azurerm_storage_management_policy.app");
    return taken ? { fileRules, stateResources: held } : {};
  }
  deps.reporter.info(
    "The app's file storage has a lifecycle rule of yours, so OpsCrew leaves its rules as they are and adds none of its own for old versions of files.",
  );
  return { fileRules, stateResources: held };
}
