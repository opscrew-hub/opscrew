import {
  CICD_HOSTS,
  type CicdProvider,
  type DeployPlan,
  DeployPlanSchema,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { testContext, testPlan } from "../__fixtures__/plans";
import { renderCheck } from "../check";
import { localhostPlan, serverPlan, splitPlan } from "./__fixtures__/plans";
import { renderWorkflowFiles } from "./index";
import { deployNeeds, isPipelineFile, pipelineScripts, pipelineSets } from "./set";

describe("pipelineScripts", () => {
  it("finds each script a pipeline runs once, however it is run", () => {
    const text = [
      '      - run: exec bash -euo pipefail "$GITHUB_WORKSPACE/opscrew/deploy-steps/deploy-upload.sh"',
      '      - run: exec bash -euo pipefail "$GITHUB_WORKSPACE/opscrew/deploy-steps/deploy-upload.sh"',
      "      - run: node opscrew/check/check.mjs run",
      "        sh ./opscrew/steps/a.sh",
      `        bash "\${CI_PROJECT_DIR}/opscrew/steps/b.sh"`,
      "      # bash opscrew/steps/commented.sh",
      "      - run: cat opscrew/compose.yaml",
      '          - "opscrew/deploy-steps/deploy-upload.sh"',
    ].join("\n");
    expect(pipelineScripts(text)).toEqual([
      "opscrew/deploy-steps/deploy-upload.sh",
      "opscrew/check/check.mjs",
      "opscrew/steps/a.sh",
      "opscrew/steps/b.sh",
    ]);
  });
});

describe("pipelineSets", () => {
  it("puts a deploy workflow, its step scripts and their Git attributes together", () => {
    const files = renderWorkflowFiles(serverPlan(), testContext());
    const infra = { path: "opscrew/infra/prod/main.tf", content: "", kind: "infra" as const };
    const sets = pipelineSets([...files, infra]);
    expect(sets).toHaveLength(1);
    expect(sets[0]?.files.map((file) => file.path).sort()).toEqual(
      files.map((file) => file.path).sort(),
    );
    expect(files.length).toBeGreaterThan(2);
  });

  it("puts the scheduled check's script and its settings with its workflow", () => {
    const base = testPlan({ domain: "example.com" });
    const plan = DeployPlanSchema.parse({ ...base, observability: { check: { enabled: true } } });
    const files = renderCheck({
      plans: [plan],
      repo: { owner: "example-org", name: "example-app", public: true },
    });
    const [set] = pipelineSets(files);
    expect(set?.files.map((file) => file.path)).toEqual(
      expect.arrayContaining(["opscrew/check/check.mjs", "opscrew/check/check.json"]),
    );
  });

  it("keeps a pipeline that runs no script of the repository to itself", () => {
    const files = renderWorkflowFiles(onHost(serverPlan(), "gitlab-ci"), testContext());
    expect(pipelineSets(files).map((set) => set.files.length)).toEqual([1]);
  });
});

/** The registry a plan on `provider` needs, where GitHub's isn't one it can take. */
const REGISTRY: Record<CicdProvider, Record<string, string>> = {
  "github-actions": {},
  "gitlab-ci": { registry: "gitlab-registry" },
  "forgejo-actions": { registry: "forgejo-registry" },
  "gitea-actions": { registry: "gitea-registry" },
  "azure-pipelines": { registry: "acr", registryHost: "acmeshop.azurecr.io" },
  "bitbucket-pipelines": { registry: "bitbucket-packages" },
};

/** `plan` on another Git host. */
function onHost(plan: DeployPlan, provider: CicdProvider): DeployPlan {
  return DeployPlanSchema.parse({
    ...plan,
    cicd: { ...plan.cicd, workflowPath: undefined, provider, ...REGISTRY[provider] },
  });
}

const edited = (plan: DeployPlan, more: Record<string, unknown>) =>
  DeployPlanSchema.parse({ ...plan, ...more });

describe("deployNeeds", () => {
  const everywhere: [string, DeployPlan][] = [
    ["a server with a database", serverPlan()],
    ["several servers", splitPlan()],
    [
      "a login for the site",
      edited(serverPlan(), {
        security: { ...serverPlan().security, basicAuth: { username: "team" } },
      }),
    ],
    ["encrypted data", edited(serverPlan(), { dataEncryption: { backing: "file", sizeGb: 20 } })],
  ];
  const hosts = Object.keys(CICD_HOSTS) as CicdProvider[];

  it.each(everywhere.flatMap(([name, plan]) => hosts.map((host) => [name, host, plan] as const)))(
    "is met by what OpsCrew renders: %s on %s",
    (_, host, plan) => {
      const moved = onHost(plan, host);
      const ctx = {
        ...testContext(),
        originTls: { hostnames: ["shop.example.com"] },
        // Azure Pipelines and Bitbucket name the server in the file.
        pinnedTarget: {
          host: "198.51.100.10",
          knownHosts: "198.51.100.10 ssh-ed25519 AAAATestKey",
        },
      };
      const text = renderWorkflowFiles(moved, ctx)
        .map((file) => file.content)
        .join("\n");
      const needs = deployNeeds(moved, { originTls: true });
      expect(needs.length).toBeGreaterThan(0);
      for (const need of needs) expect(text, `${need.does} (${need.text})`).toContain(need.text);
    },
  );

  it("names a server the deploy must reach, and not one of an earlier plan", () => {
    const names = (plan: DeployPlan) =>
      deployNeeds(plan, { originTls: false }).map(({ does }) => does);
    const more = names(splitPlan()).filter((does) => does.startsWith("deploy to the server"));
    expect(more.length).toBeGreaterThan(0);
    expect(names(serverPlan()).filter((does) => does.startsWith("deploy to the server"))).toEqual(
      [],
    );
  });

  it("asks nothing of a deploy that only builds, or runs on this computer", () => {
    expect(deployNeeds(localhostPlan(), { originTls: false })).toEqual([]);
  });

  it("knows a pipeline's own file on every Git host", () => {
    for (const host of Object.values(CICD_HOSTS)) {
      expect(isPipelineFile(host.workflowPath([]))).toBe(true);
    }
  });
});
