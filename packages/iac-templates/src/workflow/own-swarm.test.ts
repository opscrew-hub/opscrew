// biome-ignore-all lint/suspicious/noTemplateCurlyInString: bash and GitHub Actions syntax, not JavaScript templates.
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testContext, testPlan } from "../__fixtures__/plans";
import { renderDeployment } from "../render";
import { ownSwarmImageTag } from "../swarm";
import { inEnvironment, ofApp, serverPlan, withPlan } from "./__fixtures__/plans";
import { deploySecretNamesFor, renderWorkflow } from "./index";
import { valuesOnlyRollout } from "./shared";
import { templateOf } from "./template";

type Step = { name?: string; env?: Record<string, string>; run?: string; uses?: string };
type Job = {
  name: string;
  needs?: string | string[];
  if?: string;
  environment?: unknown;
  permissions: Record<string, string>;
  steps: Step[];
};
type Workflow = { on: Record<string, unknown>; jobs: Record<string, Job> };

/** A server's plan on the user's own Docker Swarm. */
function ownSwarm(plan: DeployPlan = testPlan({ provider: "own" })): DeployPlan {
  return DeployPlanSchema.parse({
    ...plan,
    target: {
      provider: "own",
      mode: "vps-compose",
      arch: "amd64",
      access: "public",
      swarm: true,
    },
    deploy: { ...plan.deploy, snapshots: false },
  });
}

const read = (plan: DeployPlan) => {
  const file = renderWorkflow(plan, testContext());
  return { file, doc: parse(file.content) as Workflow };
};

describe("the workflow of an app on the user's own Docker Swarm", () => {
  it("builds the image as for any other target and hands it over, with no login to the Swarm", () => {
    const { file, doc } = read(ownSwarm());
    const server = parse(
      renderWorkflow(testPlan({ provider: "own" }), testContext()).content,
    ) as Workflow;
    expect(file.template).toEqual(templateOf("gha-own-swarm"));
    expect(doc.jobs.build).toEqual(server.jobs.build);
    expect(Object.keys(doc.jobs)).toEqual([
      "branch",
      "changes",
      "paused",
      "build",
      "verify",
      "deploy",
      "prune",
    ]);
    // CI gets no credential of the Swarm: the build's values are the only stored secrets it reads.
    const secrets = [...file.content.matchAll(/secrets\.([A-Z_]+)/g)].map(([, name]) => name);
    expect([...new Set(secrets)].sort()).toEqual([
      "GITHUB_TOKEN",
      "OPSCREW_BUILD_ENV",
      "OPSCREW_BUILD_SECRETS",
    ]);
    expect(file.content).not.toMatch(/\bssh\b|docker stack|docker login/);
  });

  it("tags the image for provision once the build succeeded, and says it isn't live", () => {
    const { deploy } = read(ownSwarm()).doc.jobs;
    const server = parse(
      renderWorkflow(testPlan({ provider: "own" }), testContext()).content,
    ) as Workflow;
    expect(deploy?.name).toBe("Hand the image to opscrew provision");
    expect(deploy?.if).toBe(server.jobs.deploy?.if);
    expect(deploy?.permissions).toEqual({ packages: "write" });
    // No GitHub environment: nothing is deployed there.
    expect(deploy?.environment).toBeUndefined();
    const script = deploy?.steps.at(-1)?.run ?? "";
    expect(script).toContain(
      'docker buildx imagetools create --tag "${IMAGE%@*}:opscrew-prod.next" "$IMAGE"',
    );
    expect(script).toContain("not live yet");
    expect(script).toContain("::notice::");
    expect(script).toContain("\\`opscrew provision\\`");
  });

  it("compares a push with the newest built image, since GitHub doesn't know what the Swarm runs", () => {
    const { content } = read(ownSwarm()).file;
    expect(content).toContain('"$name:opscrew-prod.next"');
    expect(content).not.toMatch(/opscrew-prod(?!\.next)["`\\]/);
  });

  it("names a further app's and another environment's own tag and command", () => {
    const { file } = read(ownSwarm(inEnvironment(ofApp(serverPlan(), "api"), { name: "staging" })));
    expect(file.content).toContain('"$name:opscrew-staging.next"');
    expect(file.content).toContain("opscrew provision --app api --env staging");
    // No environment's name has a dot, so the tag is never another environment's.
    expect(ownSwarmImageTag("staging")).toBe("opscrew-staging.next");
  });

  it("deletes only intermediate and old pull request images, whatever retention says", () => {
    const plan = withPlan(ownSwarm(), {
      imageRetention: { enabled: true, keep: 3 },
      deployTags: { enabled: true },
    });
    const { jobs } = read(plan).doc;
    expect(jobs.prune?.steps.at(-1)?.env).not.toHaveProperty("KEEP");
    expect(jobs.prune?.steps.at(-1)?.env).not.toHaveProperty("PREVIOUS");
    // Its messages speak of the build: this workflow deploys nothing.
    expect(jobs.prune?.steps.at(-1)?.run).toContain("The build itself succeeded");
    expect(jobs.prune?.steps.at(-1)?.run).not.toMatch(/the next deploy|The deploy itself/);
    // Nothing was deployed, so no deploy is tagged.
    expect(jobs).not.toHaveProperty("tag");
  });

  it("signs the image when the plan says so", () => {
    const plan = withPlan(ownSwarm(), { supplyChain: { sign: true } });
    expect(read(plan).doc.jobs.sign?.needs).toBe("build");
  });

  it("is the only file of the deployment, and reads only the build's secrets", () => {
    const plan = ownSwarm();
    expect(renderDeployment(plan, testContext()).map(({ path }) => path)).toEqual([
      ".github/workflows/opscrew-deploy.yml",
    ]);
    expect(deploySecretNamesFor(plan)).toEqual(["OPSCREW_BUILD_ENV", "OPSCREW_BUILD_SECRETS"]);
    // Nothing on GitHub can roll values out to it.
    expect(valuesOnlyRollout(plan)).toBe(false);
  });
});
