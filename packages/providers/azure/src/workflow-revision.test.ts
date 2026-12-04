// Revision guard for AZURE_MANAGED_PROVIDER.workflowTemplate (feature 061, plan design 4).
import type { AzureTarget } from "@opscrew/plan-schema";
import { defineManagedWorkflowRevisionSuite } from "../../managed-workflow-revision";
import { AZURE_MANAGED_PROVIDER, AZURE_WORKFLOW_ACTIONS, renderAzureDeployWorkflow } from "./index";
import { StandaloneAzureTargetSchema } from "./schema";

function targetFor(compute: AzureTarget["compute"]): AzureTarget {
  return StandaloneAzureTargetSchema.parse({
    provider: "azure",
    mode: "azure-managed",
    preset: "balanced",
    region: "westeurope",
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
  label: "Azure",
  providerSymbol: "AZURE_MANAGED_PROVIDER",
  expectedTemplateId: "azure-deploy",
  provider: AZURE_MANAGED_PROVIDER,
  checkoutAction: AZURE_WORKFLOW_ACTIONS.checkout,
  fixtures: [
    { name: "container-apps", target: targetFor("container-apps") },
    { name: "app-service", target: targetFor("app-service") },
    { name: "vm-compose", target: targetFor("vm-compose") },
  ],
  render: (target) =>
    renderAzureDeployWorkflow({
      appName: "shop",
      environment: "prod",
      workflowPath: ".github/workflows/opscrew-deploy.yml",
      branch: "main",
      target,
    }),
  snapshotUrl: new URL("./__snapshots__/workflow-revision.txt", import.meta.url),
});
