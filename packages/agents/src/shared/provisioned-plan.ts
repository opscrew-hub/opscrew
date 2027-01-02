/**
 * What `opscrew/plan.yaml` says of the last provision: the hash of the plan it provisioned
 * (feature 077), and whom the web ports of the app's server were opened to (spec 108).
 */
import { isDeepStrictEqual } from "node:util";
import { sha256Hex } from "@opscrew/core";
import { isOwnSwarmPlan, webPortsOpenTo } from "@opscrew/iac-templates";
import {
  type DeployPlan,
  DeployPlanSchema,
  isCloudTarget,
  serializeArtifact,
  type WebPortsOpenTo,
} from "@opscrew/plan-schema";
import { parse } from "yaml";

/**
 * A plan file without what OpsCrew records as it deploys and verifies (`updatedAt`,
 * `deployment.firstDeployAt`, `lastApplyAt`, `lastPlanHash`, `provisionedPlanSha256`,
 * `provisionedBy`, `gameRuntime`, `signedReleases`, `webPortsOpenTo`, `generatedBy`), which alone is
 * no change to propose.
 */
function withoutRecords(text: string): Record<string, unknown> {
  const { updatedAt: _updated, deployment, ...rest } = parse(text) ?? {};
  const {
    firstDeployAt: _first,
    lastApplyAt: _apply,
    lastPlanHash: _hash,
    provisionedPlanSha256: _provisioned,
    provisionedBy: _provisionedBy,
    gameRuntime: _gameRuntime,
    publicAdminPages: _publicAdminPages,
    signedReleases: _signedReleases,
    webPortsOpenTo: _web,
    generatedBy: _generatedBy,
    ...kept
  } = deployment ?? {};
  return { ...rest, deployment: kept };
}

/**
 * What `deployment.provisionedPlanSha256` records for `plan` as OpsCrew `version` provisions it:
 * the SHA-256 of the plan with that version, without the plan's records ({@link withoutRecords}),
 * `deployment.url`, `approvals` and `cost` (no workflow reads them, and
 * other commands change them: `opscrew verify` writes and removes the address), and `cicd.skipPaths` and
 * `app.sharedPaths`, the two settings `opscrew workflows update` writes into the pipeline files
 * without a provision. With the version in it, another OpsCrew's update doesn't match: its files
 * can expect server changes only its provision makes.
 */
export function provisionedPlanSha256(plan: DeployPlan, version: string): string {
  const {
    app,
    cicd,
    deployment,
    approvals: _approvals,
    cost: _cost,
    ...rest
  } = withoutRecords(serializeArtifact("plan", plan));
  const { sharedPaths: _shared, ...ownApp } = app as Record<string, unknown>;
  const { skipPaths: _skip, ...pipeline } = cicd as Record<string, unknown>;
  const { url: _url, ...recorded } = deployment as Record<string, unknown>;
  return sha256Hex(
    JSON.stringify({ ...rest, app: ownApp, cicd: pipeline, deployment: recorded, version }),
  );
}

/**
 * True while `plan` is still the plan the last provision finished with, by its own record
 * (`deployment.provisionedPlanSha256`), so what it asks for is what runs.
 */
export function asLastProvisioned(plan: DeployPlan): boolean {
  const { provisionedPlanSha256: sha, provisionedBy } = plan.deployment;
  if (sha === undefined || provisionedBy === undefined) return false;
  return provisionedPlanSha256(plan, provisionedBy) === sha.toLowerCase();
}

/**
 * `deployment` once the infrastructure is as `plan` asks (applied, or nothing to change): with
 * whom the firewall of the server OpsCrew created opens the web ports to from then on. No record
 * for any other target, whose web ports no plan of OpsCrew's at a provider opens.
 */
export function withAppliedWebPorts(
  deployment: DeployPlan["deployment"],
  plan: DeployPlan,
): DeployPlan["deployment"] {
  const { webPortsOpenTo: _before, ...rest } = deployment;
  return isCloudTarget(plan.target) ? { ...rest, webPortsOpenTo: webPortsOpenTo(plan) } : rest;
}

/**
 * Whom the web ports of the server of `plan` are open to since the last apply:
 * `deployment.webPortsOpenTo`, or without it (an older OpsCrew's apply) what the plan asks while it
 * is still the plan that was provisioned. `undefined` when neither says it. The rendered
 * `terraform.tfvars.json` never does: a provision writes it before its plan is approved, so one
 * that is waiting, declined or failed leaves its values there too.
 */
export function appliedWebPorts(plan: DeployPlan): WebPortsOpenTo | undefined {
  const { webPortsOpenTo: recorded } = plan.deployment;
  if (recorded !== undefined) return recorded;
  return isCloudTarget(plan.target) && asLastProvisioned(plan) ? webPortsOpenTo(plan) : undefined;
}

/**
 * True when two texts of a plan file differ only in what is no change to propose: in OpsCrew's
 * records ({@link withoutRecords}), while both say the same of the web ports
 * ({@link appliedWebPorts}), which another computer reads there for an app that shares the server.
 * On the user's own Docker Swarm, where each new version is a provision with an approval of its own,
 * the approvals, the address and the cost's start are records too: else every deploy would propose
 * a change of the plan.
 */
export function onlyRecordsDiffer(a: string, b: string): boolean {
  const plans = [a, b].map((text) => DeployPlanSchema.safeParse(parse(text)));
  const changes = (text: string) => {
    const kept = withoutRecords(text);
    if (!plans.every((plan) => plan.success && isOwnSwarmPlan(plan.data))) return kept;
    const { approvals: _approvals, cost: _cost, deployment, ...rest } = kept;
    const { url: _url, ...recorded } = deployment as Record<string, unknown>;
    return { ...rest, deployment: recorded };
  };
  const web = (text: string) => {
    const plan = DeployPlanSchema.safeParse(parse(text));
    return plan.success && isCloudTarget(plan.data.target) ? appliedWebPorts(plan.data) : undefined;
  };
  return isDeepStrictEqual(changes(a), changes(b)) && web(a) === web(b);
}
