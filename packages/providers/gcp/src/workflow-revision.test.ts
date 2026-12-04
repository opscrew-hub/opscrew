// Revision guard for GCP_MANAGED_PROVIDER.workflowTemplate (feature 061, plan design 4).
import type { GcpTarget } from "@opscrew/plan-schema";
import { defineManagedWorkflowRevisionSuite } from "../../managed-workflow-revision";
import { GCP_MANAGED_PROVIDER, GCP_WORKFLOW_ACTIONS, renderGcpDeployWorkflow } from "./index";
import { StandaloneGcpTargetSchema } from "./schema";

function targetFor(compute: GcpTarget["compute"]): GcpTarget {
  return StandaloneGcpTargetSchema.parse({
    provider: "gcp",
    mode: "gcp-managed",
    preset: "balanced",
    region: "europe-west3",
    compute,
    components: {
      compute: {
        service: compute,
        config: {},
        monthlyCostUsd: 20,
        why: "fixture",
      },
    },
  });
}

defineManagedWorkflowRevisionSuite({
  label: "GCP",
  providerSymbol: "GCP_MANAGED_PROVIDER",
  expectedTemplateId: "gcp-deploy",
  provider: GCP_MANAGED_PROVIDER,
  checkoutAction: GCP_WORKFLOW_ACTIONS.checkout,
  fixtures: [
    { name: "cloud-run", target: targetFor("cloud-run") },
    { name: "compute-engine", target: targetFor("compute-engine") },
  ],
  render: (target) =>
    renderGcpDeployWorkflow({
      appName: "shop",
      environment: "prod",
      workflowPath: ".github/workflows/opscrew-deploy.yml",
      branch: "main",
      target,
    }),
  snapshotUrl: new URL("./__snapshots__/workflow-revision.txt", import.meta.url),
});
