// Feature 123: `environment.runner: none` and what the first version refuses (T12301, FR-12301).
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { CICD_PROVIDERS } from "./cicd-hosts";
import { DeployPlanSchema, parseArtifact, serializeArtifact } from "./index";
import { type NoRunnerFields, noRunnerRefusals, releasedByUser } from "./no-runner";

const FIXTURE = new URL("./__fixtures__/plan.yaml", import.meta.url);
const environment = { deploySource: { from: "main" }, runner: "none", secrets: "server" } as const;

/** The fixture's plan without a runner, its deploy secrets on the app's server. */
async function released(edit: Record<string, unknown> = {}) {
  const plan = parseArtifact("plan", await readFile(FIXTURE, "utf8"), "plan.yaml");
  return { ...plan, environment, ...edit };
}

/** What the plan schema says, by field. */
function issues(plan: unknown): { path: string; message: string }[] {
  const result = DeployPlanSchema.safeParse(plan);
  return result.success
    ? []
    : result.error.issues.map(({ path, message }) => ({ path: path.join("."), message }));
}

/** {@link noRunnerRefusals} itself, for what the schema refuses on its own account too. */
const decided = (plan: unknown) => noRunnerRefusals(plan as NoRunnerFields);

describe("environment.runner: none (123, FR-12301)", () => {
  it("is accepted with the deploy secrets on the app's server, and kept in the plan's file", async () => {
    const plan = DeployPlanSchema.parse(await released());
    expect(plan.environment).toEqual(environment);
    expect(releasedByUser(plan)).toBe(true);
    expect(parseArtifact("plan", serializeArtifact("plan", plan), "plan.yaml")).toEqual(plan);
  });

  it("is off for every other plan", async () => {
    const plan = await released();
    expect(releasedByUser(DeployPlanSchema.parse({ ...plan, environment: undefined }))).toBe(false);
    const server = { ...environment, runner: "server" };
    expect(releasedByUser(DeployPlanSchema.parse({ ...plan, environment: server }))).toBe(false);
  });

  it("goes with every Git host, since none of them deploys", async () => {
    const plan = await released();
    const registries: Record<string, object> = {
      "azure-pipelines": { registry: "ghcr", registryHost: "ghcr.io/acme" },
      "bitbucket-pipelines": { registry: "bitbucket-packages" },
    };
    for (const provider of CICD_PROVIDERS) {
      const { registry: _registry, workflowPath: _path, ...cicd } = plan.cicd;
      expect(
        issues({ ...plan, cicd: { ...cicd, provider, ...registries[provider] } }),
        provider,
      ).toEqual([]);
    }
  });

  it("lets the build read a secret, which comes from the server's store or the user's computer", async () => {
    const plan = await released();
    const variable = { name: "NPM_TOKEN", secret: true, buildSecret: true, source: "user" };
    expect(issues({ ...plan, app: { ...plan.app, env: [...plan.app.env, variable] } })).toEqual([]);
  });
});

describe("what the first version can't release from the user's computer (123)", () => {
  it("needs the deploy secrets on the server", async () => {
    for (const secrets of [undefined, "environment", "prefixed"]) {
      const [found, ...rest] = issues(await released({ environment: { ...environment, secrets } }));
      expect(rest).toEqual([]);
      expect(found?.path).toBe("environment.runner");
      expect(found?.message).toContain('needs environment.secrets "server"');
      expect(found?.message).toContain("--runner none --secrets server");
    }
  });

  it.each([
    ["Portainer", { provider: "portainer" }],
    ["this computer", { provider: "localhost" }],
    ["a cluster", { provider: "kubernetes" }],
    ["a managed cloud", { provider: "aws" }],
    ["a Docker Swarm of the user's own", { provider: "own", swarm: true }],
  ])("refuses a target that isn't one server: %s", async (_what, target) => {
    const found = decided(await released({ target }));
    expect(found).toHaveLength(1);
    expect(found[0]).toContain("on this target");
    expect(found[0]).toContain("choose a cloud server or your own server");
  });

  const shares = { app: "shop", provider: "hetzner" };
  it.each<[string, Record<string, unknown>, string, string]>([
    ["extra servers", { servers: [{}] }, "extra servers", "remove servers"],
    [
      "copies on servers OpsCrew creates",
      { scaling: { pool: { provider: "hetzner" } } },
      "scaling.pool",
      "remove scaling.pool",
    ],
    [
      "a provider's load balancer",
      { scaling: { loadBalancer: { kind: "provider" } } },
      "a cloud provider's load balancer",
      "remove scaling.loadBalancer",
    ],
    [
      "one that is still being taken away",
      { deployment: { loadBalancer: { stage: "rollback", id: "42", canaryFront: true } } },
      "a cloud provider's load balancer",
      "until the balancer is gone",
    ],
    [
      "a shared server",
      { target: { provider: "own", shares } },
      "another app's server",
      "a server of its own",
    ],
    [
      "encrypted data",
      { dataEncryption: { backing: "file", sizeGb: 20 } },
      "its key would be on the disk it encrypts",
      "turn the encryption off",
    ],
    [
      "a native game",
      { gameServer: { runtime: "linuxgsm" } },
      "without an image",
      'set environment.runner to "server"',
    ],
    ["a mail server", { mailServer: {} }, "a mail server", "remove environment.runner"],
  ])("refuses %s", async (_what, edit, why, instead) => {
    const found = decided(await released(edit));
    expect(found).toHaveLength(1);
    expect(found[0]).toContain(why);
    expect(found[0]).toContain(instead);
  });

  it.each(["canary", "crashLoopRollback", "autoscale", "workerAutoscale"])(
    "refuses scaling.%s, whose program on the server takes only a registry's image",
    async (part) => {
      const [found, ...rest] = decided(await released({ scaling: { [part]: {} } }));
      expect(rest).toEqual([]);
      expect(found).toContain(`scaling.${part}`);
      expect(found).toContain(`remove scaling.${part}`);
    },
  );

  it.each(["buildpacks", "railpack"])("refuses a build by %s", async (builder) => {
    const plan = await released();
    const app = { ...plan.app, build: { builder } };
    const [found, ...rest] = decided({ ...plan, app });
    expect(rest).toEqual([]);
    expect(found).toContain("a Dockerfile");
    expect(found).toContain('app.build.builder to "own-dockerfile"');
  });

  it("refuses a build that reads the token GitHub gives a workflow", async () => {
    const plan = await released();
    const build = { builder: "own-dockerfile", githubToken: true };
    const [found, ...more] = decided({ ...plan, app: { ...plan.app, build } });
    expect(more).toEqual([]);
    expect(found).toContain("app.build.githubToken");
    expect(found).toContain("buildSecret");
    const off = { ...build, githubToken: false };
    expect(decided({ ...plan, app: { ...plan.app, build: off } })).toEqual([]);
  });

  it("refuses files encrypted in the repository", async () => {
    for (const edit of [
      { encryptedEnvFile: "secrets.env" },
      { encryptedFiles: [{ file: "cert.enc.pem", mountPath: "/run/app/cert.pem" }] },
    ]) {
      const [name = ""] = Object.keys(edit);
      const found = issues(await released({ environment: { ...environment, ...edit } }));
      expect(found.map(({ path }) => path)).toEqual([`environment.${name}`]);
      expect(found[0]?.message).toContain('not "none"');
      expect(found[0]?.message).toContain(`remove environment.${name}`);
    }
  });

  it("refuses a preview environment and a promoted one", async () => {
    const previews = { cap: 3, lifetimeDays: 7, domain: "example-previews.com" };
    const [preview] = decided(await released({ environment: { ...environment, previews } }));
    expect(preview).toContain("preview environment");
    expect(preview).toContain("remove environment.runner");
    const deploySource = { from: "promote", source: "prod" };
    const [promoted] = decided(await released({ environment: { ...environment, deploySource } }));
    expect(promoted).toContain("promoted from another one (prod)");
    expect(promoted).toContain("--from main");
  });

  it("refuses what only a pipeline does: a build place, deploy tags and signatures", async () => {
    const plan = await released();
    for (const build of ["github", "runner"]) {
      const found = issues({ ...plan, environment: { ...environment, build } });
      expect(found.map(({ path }) => path)).toEqual(["environment.build"]);
      expect(found[0]?.message).toContain("remove environment.build");
    }
    const tags = { enabled: true, release: false };
    const tagged = issues({ ...plan, cicd: { ...plan.cicd, deployTags: tags } });
    expect(tagged.map(({ path }) => path)).toEqual(["cicd.deployTags.enabled"]);
    expect(tagged[0]?.message).toContain("set cicd.deployTags.enabled to false");
    const signed = issues({ ...plan, supplyChain: { sign: true } });
    expect(signed.map(({ path }) => path)).toEqual(["supplyChain.sign"]);
    expect(signed[0]?.message).toContain("set supplyChain.sign to false");
  });
});
