// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell and pipeline syntax, not JavaScript templates.
import { spawnSync } from "node:child_process";
import { findExecutable } from "@opscrew/core";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { testContext, testPlan } from "../__fixtures__/plans";
import { IMAGES } from "../pins";
import { imageScanLines, SCAN_FROM_DOCKER, scanFromArchive } from "./image-scan";
import { renderWorkflowFiles } from "./index";

const SH = findExecutable("sh");

type Step = { script: string | string[]; name?: string };
const HOSTS = {
  "gitlab-ci": {
    cicd: { registry: "gitlab-registry" },
    // biome-ignore lint/suspicious/noExplicitAny: a parsed pipeline.
    script: (doc: any) => doc.build.script as string[],
    logout: "\nagent_logout\n",
    warning: 'echo "Warning: The image scan',
  },
  "bitbucket-pipelines": {
    cicd: { registry: "bitbucket-packages" },
    // biome-ignore lint/suspicious/noExplicitAny: a parsed pipeline.
    script: (doc: any) => doc.pipelines.branches.main[0].stage.steps[0].step.script as string[],
    logout: "\nagent_logout\n",
    warning: 'echo "Warning: The image scan',
  },
  "azure-pipelines": {
    cicd: { registry: "ghcr", registryHost: "ghcr.io/acme" },
    script: (doc: unknown) => stepsOf(doc).flatMap((s) => s.script),
    logout: "trap agent_logout EXIT",
    warning: 'echo "##vso[task.logissue type=warning]The image scan',
  },
} as const;

/** The steps of the job `build`, wherever the file holds it. */
function stepsOf(node: unknown): Step[] {
  if (Array.isArray(node)) return node.flatMap(stepsOf);
  if (node === null || typeof node !== "object") return [];
  const job = node as { job?: string; steps?: Step[] };
  if (job.job === "build") return (job.steps ?? []).filter((s) => s.script !== undefined);
  return Object.values(node).flatMap(stepsOf);
}

const planOn = (provider: keyof typeof HOSTS, imageScan: boolean): DeployPlan => {
  const base = testPlan({ domain: "shop.example.com" });
  return DeployPlanSchema.parse({
    ...base,
    cicd: { provider, branch: "main", ...HOSTS[provider].cicd },
    security: { ...base.security, imageScan },
  });
};
const render = (plan: DeployPlan) => renderWorkflowFiles(plan, testContext())[0]?.content ?? "";

describe("the report-only image scan on every Git host with its own pipelines (#664)", () => {
  it.each(Object.keys(HOSTS) as (keyof typeof HOSTS)[])(
    "%s: scans what it built, after the registry logout and with no token",
    (provider) => {
      const host = HOSTS[provider];
      // GitLab's file is two documents: its inputs, then the pipeline.
      const docs = parseAllDocuments(render(planOn(provider, true)));
      const script = host.script(docs.at(-1)?.toJS()).join("\n");
      const at = script.indexOf(IMAGES.trivy.ref);
      expect(at).toBeGreaterThan(script.indexOf("docker push"));
      expect(script.indexOf(host.logout)).toBeGreaterThan(-1);
      expect(script.indexOf(host.logout)).toBeLessThan(at);
      expect(script.slice(script.lastIndexOf("docker run", at), at)).not.toMatch(
        /TOKEN|DOCKER_CONFIG|config\.json/,
      );
      expect(script).toContain("--severity HIGH,CRITICAL --exit-code 0");
      expect(script).toContain(host.warning);
    },
  );

  it.each(Object.keys(HOSTS) as (keyof typeof HOSTS)[])(
    "%s: no scan with security.imageScan off",
    (provider) => {
      const content = render(planOn(provider, false));
      expect(content).not.toContain(IMAGES.trivy.ref);
      expect(content).not.toMatch(/IMAGE=.*\n.*trivy|opscrew-scan/);
    },
  );

  it("mounts only the build's own folder on Bitbucket, whose Docker refuses any other", () => {
    const content = render(planOn("bitbucket-pipelines", true));
    // The step's check of DOCKER_HOST names the socket; nothing may mount it.
    expect(content).not.toMatch(/(?:-v|--volume|--mount)[ =]\S*docker\.sock|docker\.sock:/);
    expect(content).toContain('SCAN_DIR="$BITBUCKET_CLONE_DIR/.opscrew-scan"');
    expect(content).toContain('-v "$SCAN_DIR:/scan:ro"');
  });

  it.skipIf(SH === undefined).each([
    ["Docker's socket", SCAN_FROM_DOCKER],
    ["a saved image", scanFromArchive(768)],
  ])("warns and goes on when the scan can't run (%s)", (_, command) => {
    const run = (status: number) =>
      spawnSync(
        SH as string,
        [
          "-c",
          [
            "set -eu",
            `docker() { [ "$1" != run ] || return ${status}; }`,
            "mkdir() { :; }",
            "chmod() { :; }",
            "SCAN_DIR=/nowhere",
            ...imageScanLines('"registry/app:1"', command),
            'echo "after $IMAGE"',
          ].join("\n"),
        ],
        { encoding: "utf8" },
      );
    expect(run(0)).toMatchObject({ status: 0, stdout: "after registry/app:1\n" });
    const failed = run(1);
    expect(failed.status).toBe(0);
    expect(failed.stdout).toContain("Warning: The image scan (Trivy) could not run");
    expect(failed.stdout).toContain("after registry/app:1");
  });
});
