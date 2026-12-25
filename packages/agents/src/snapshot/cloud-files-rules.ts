/**
 * Whether the app's file bucket has a lifecycle rule that the user made (feature 104): looked for
 * before a provision renders its files, because a cloud has one list of rules per bucket, which
 * OpsCrew's rule would replace, or be refused beside.
 */
import type { ManagedCloudConnector } from "@opscrew/contracts";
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

/** What the provider's `renderHcl` gets for the user's own rules. */
export interface FileRulesInput {
  readonly ownFileRules?: true;
  readonly stateResources?: readonly string[];
}

/** Each way a provision may have rendered the bucket's rules, for `opscrew drift`. */
export function fileRulesRenders(target: {
  readonly components: { readonly storage?: unknown };
}): readonly FileRulesInput[] {
  return target.components.storage === undefined
    ? [{}]
    : [{}, { ownFileRules: true }, { ownFileRules: true, stateResources: LET_GO }];
}

/** The input for a provision: nothing while OpsCrew's rule is the only one. */
export async function fileRulesInput(
  deps: Pick<PhaseDeps, "paths" | "redactor" | "reporter">,
  input: {
    readonly plan: DeployPlan;
    readonly connector: Pick<ManagedCloudConnector, "ownFileRules">;
    /** The infrastructure's outputs and the addresses in its state, from before this run. */
    readonly outputs: Readonly<Record<string, unknown>>;
    readonly held: readonly string[];
  },
): Promise<FileRulesInput> {
  const { plan, connector, outputs, held } = input;
  const { target } = plan;
  if (!("components" in target) || target.components.storage === undefined) return {};
  if (!held.some((address) => BUCKETS.includes(address))) return {};
  const own = await beforeChanges(
    deps,
    async () =>
      (await connector.ownFileRules?.({
        region: target.region,
        appName: plan.app.name,
        environment: deps.paths.environment,
        target,
        outputs,
      })) === true,
  );
  if (!own) return {};
  deps.reporter.info(
    "The app's file storage has a lifecycle rule of yours, so OpsCrew leaves its rules as they are and adds none of its own for old versions of files.",
  );
  return { ownFileRules: true, stateResources: held };
}
