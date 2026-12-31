// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell and Azure Pipelines syntax, not JavaScript templates.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { findExecutable } from "@opscrew/core";
import { sopsDotenv, sopsValue } from "@opscrew/core/testing";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parseDocument } from "yaml";
import { homePlan, testContext, testPlan } from "../__fixtures__/plans";
import {
  azureRepoSlug,
  azureSecureFileName,
  azureVariableGroupName,
  REGISTRY_USER_SECRET,
  renderAzurePipeline,
} from "./azure-pipelines";
import { FORGE_REGISTRY_TOKEN_SECRET } from "./forgejo-gitea";
import { deploySecretName, deploySecretNamesFor, renderWorkflow } from "./index";

const SH_BIN = findExecutable("sh");

/**
 * Repository names and their slugs in OpsCrew's Azure DevOps resource names; the Azure DevOps
 * client's test (@opscrew/git-azure-devops) pins the same examples.
 */
const SLUG_EXAMPLES: Array<[string, string]> = [
  ["web", "web"],
  ["Web", "web"],
  ["My Web", "my-web"],
  ["Shop.API_v2", "shop-api-v2"],
  ["--Ünïcode--App--", "n-code-app"],
];

type Node = Record<string, unknown>;
interface Step extends Node {
  script?: string;
  task?: string;
  name?: string;
  env?: Record<string, string>;
  target?: { commands?: string; settableVariables?: unknown };
}

/** The rendered file's single YAML document, checked to parse without errors. */
function pipelineOf(content: string): Node {
  const doc = parseDocument(content);
  expect(doc.errors).toEqual([]);
  expect(doc.warnings).toEqual([]);
  return doc.toJS() as Node;
}

const DEPLOY_IF = "${{ if eq(parameters.mode, 'deploy') }}";
const ROLLBACK_IF = "${{ if eq(parameters.mode, 'rollback') }}";

/** The stages the mode `deploy` or `rollback` inserts. */
function stagesOf(pipeline: Node, mode: "deploy" | "rollback"): Node[] {
  const key = mode === "deploy" ? DEPLOY_IF : ROLLBACK_IF;
  const entry = (pipeline.stages as Node[]).find((item) => key in item);
  return (entry?.[key] as Node[] | undefined) ?? [];
}

/** Every job of the pipeline, by its id (`job:` or `deployment:`). */
function jobsOf(pipeline: Node): Map<string, Node> {
  const jobs = new Map<string, Node>();
  for (const mode of ["deploy", "rollback"] as const) {
    for (const stage of stagesOf(pipeline, mode)) {
      for (const job of stage.jobs as Node[]) {
        jobs.set((job.job ?? job.deployment) as string, job);
      }
    }
  }
  return jobs;
}

/** A job's steps: its own, or a deployment job's `runOnce` deploy steps. */
function stepsOf(job: Node | undefined): Step[] {
  if (job === undefined) return [];
  if (job.steps !== undefined) return job.steps as Step[];
  const strategy = job.strategy as { runOnce: { deploy: { steps: Step[] } } };
  return strategy.runOnce.deploy.steps;
}

/** The job's script step named `name`. */
function stepNamed(job: Node | undefined, name: string): Step {
  const step = stepsOf(job).find((s) => s.name === name);
  expect(step, name).toBeDefined();
  return step as Step;
}

const DIGEST = `sha256:${"b".repeat(64)}`;
const RUNNING = `sha256:${"a".repeat(64)}`;
const IMAGE = "acmeshop.azurecr.io/web";

function azurePlan(overrides: Record<string, unknown> = {}, cicd: Record<string, unknown> = {}) {
  const base = testPlan({ domain: "shop.example.com" });
  return DeployPlanSchema.parse({
    ...base,
    cicd: {
      ...base.cicd,
      provider: "azure-pipelines",
      registry: "acr",
      registryHost: "acmeshop.azurecr.io",
      workflowPath: undefined,
      ...cicd,
    },
    ...overrides,
  });
}

/** The repository `acme/Shop/_git/Web` of Azure DevOps Services. */
const azureContext = () => testContext({ github: { owner: "acme/Shop", repo: "Web" } });

function inEnvironment(plan: DeployPlan, name: string): DeployPlan {
  return DeployPlanSchema.parse({
    ...plan,
    app: { ...plan.app, name: `${plan.app.name}-${name}` },
    environment: { name },
    cicd: { ...plan.cicd, workflowPath: undefined },
  });
}

function ofApp(plan: DeployPlan, key: string): DeployPlan {
  const { dir: _dir, ...infra } = plan.infra;
  return DeployPlanSchema.parse({
    ...plan,
    app: { ...plan.app, key, name: key },
    infra,
    cicd: { ...plan.cicd, workflowPath: undefined },
  });
}

/** The names of the secrets the group holds for the plan's environment. */
function groupSecrets(plan: DeployPlan): string[] {
  return deploySecretNamesFor(plan).map((name) => deploySecretName(plan, name));
}

/** Every string in `node` with the key path to it. */
function stringsOf(node: unknown, path: string[] = []): Array<[string[], string]> {
  if (typeof node === "string") return [[path, node]];
  if (Array.isArray(node)) return node.flatMap((item, i) => stringsOf(item, [...path, String(i)]));
  if (typeof node === "object" && node !== null) {
    return Object.entries(node).flatMap(([key, value]) => [
      ...stringsOf(key, [...path, "(key)"]),
      ...stringsOf(value, [...path, key]),
    ]);
  }
  return [];
}

/** Azure's macro syntax, which it replaces with a variable's value before the shell runs. */
const MACRO = /\$\([A-Za-z_][A-Za-z0-9_.]*\)/;

/** The parameter as a step gets it: a `$(NAME)` in it would be read as a variable. */
const ROLLBACK_TO = "${{ replace(parameters.rollback_to, '$', '') }}";

describe("Azure Pipelines rendering (059)", () => {
  it("writes the environment's file with typed parameters, the group, the read-only image and the hosted pool", () => {
    const plan = azurePlan();
    const file = renderWorkflow(plan, azureContext());
    expect(file.path).toBe(".azure-pipelines/opscrew-deploy.yml");
    expect(file.path).toBe(plan.cicd.workflowPath);
    expect(
      file.content.startsWith("# Generated by OpsCrew — do not put secrets in this file.\n"),
    ).toBe(true);
    const pipeline = pipelineOf(file.content);
    expect(Object.keys(pipeline)).toEqual([
      "trigger",
      "pr",
      "lockBehavior",
      "parameters",
      "variables",
      "pool",
      "stages",
    ]);
    expect(pipeline.trigger).toEqual({ branches: { include: ["main"] } });
    expect(pipeline.pr).toBe("none");
    // One run at a time, with the environment's Exclusive lock check (the client's).
    expect(pipeline.lockBehavior).toBe("sequential");
    expect(pipeline.parameters).toEqual([
      expect.objectContaining({
        name: "mode",
        type: "string",
        default: "deploy",
        values: ["deploy", "rollback"],
      }),
      // Not empty: the Run pane asks for a value of an empty-default string parameter.
      expect.objectContaining({ name: "rollback_to", type: "string", default: "none" }),
    ]);
    expect(pipeline.variables).toEqual([
      { group: "opscrew-web-production" },
      { name: "OPSCREW_IMAGE_BASE", value: IMAGE, readonly: true },
    ]);
    expect(pipeline.pool).toEqual({ vmImage: "ubuntu-latest" });
  });

  it("runs on the plan's agent pool when it names one (Azure DevOps Server)", () => {
    const pipeline = pipelineOf(
      renderWorkflow(azurePlan({}, { pool: "Linux builders" }), azureContext()).content,
    );
    expect(pipeline.pool).toEqual({ name: "Linux builders" });
  });

  it("stops the build on an agent without the server's CPU, before anything else", () => {
    for (const pool of [{}, { pool: "Linux builders" }]) {
      const jobs = jobsOf(pipelineOf(renderWorkflow(azurePlan({}, pool), azureContext()).content));
      const [first, check] = stepNamed(jobs.get("build"), "build").script?.split("\n") ?? [];
      expect(first).toBe("set -eu");
      expect(check).toContain("Set cicd.pool in opscrew/plan.yaml to an agent pool");
      if (SH_BIN === undefined) continue;
      for (const [machine, status] of [
        ["x86_64", 0],
        ["aarch64", 1],
      ] as const) {
        const run = spawnSync(SH_BIN, ["-c", `uname() { echo ${machine}; }\n${check}`]);
        expect(run.status, machine).toBe(status);
      }
    }
  });

  it("deploys in deploy mode and rolls back only in rollback mode, each job on the deploy branch", () => {
    const pipeline = pipelineOf(renderWorkflow(azurePlan(), azureContext()).content);
    expect((pipeline.stages as Node[]).map((item) => Object.keys(item))).toEqual([
      [DEPLOY_IF],
      [ROLLBACK_IF],
    ]);
    expect(stagesOf(pipeline, "deploy").map((stage) => stage.stage)).toEqual([
      "build",
      "deploy",
      "verify",
    ]);
    expect(stagesOf(pipeline, "rollback").map((stage) => stage.stage)).toEqual(["rollback"]);
    const jobs = jobsOf(pipeline);
    expect([...jobs.keys()]).toEqual(["build", "deploy", "verify", "rollback"]);
    for (const [id, job] of jobs) {
      expect(job.condition, id).toMatch(
        /^and\(succeeded\(\), eq\(variables\['Build\.SourceBranch'\], 'refs\/heads\/main'\), eq\('', coalesce\(variables\[.*'\]\)\)\)$/,
      );
      // Not while a variable that alone runs a command is set, in any form the agent maps to it.
      const checked = [...String(job.condition).matchAll(/variables\['([^']+)'\]/g)].map(
        (m) => m[1],
      );
      for (const name of ["BASH_ENV", "bash.env", "BASH ENV", "SHELLOPTS", "GIT.CONFIG_COUNT"]) {
        expect(checked, id).toContain(name.toUpperCase());
      }
      const mapped = checked.slice(1).map((name) => name?.replace(/[. ]/g, "_"));
      expect([...new Set(mapped)], id).toEqual([
        "BASH_ENV",
        "SHELLOPTS",
        "NODE_OPTIONS",
        "GIT_CONFIG_COUNT",
        "GIT_CONFIG_PARAMETERS",
        "DOCKER_HOST",
        "GODEBUG",
      ]);
    }
    // The deploy and the rollback are deployment jobs in the environment; the others aren't.
    expect(jobs.get("build")?.job).toBe("build");
    expect(jobs.get("verify")?.job).toBe("verify");
    // A self-hosted pool's checkout is cleaned first; verify checks nothing out.
    expect(stepsOf(jobs.get("build"))[0]).toEqual({ checkout: "self", clean: true });
    expect(stepsOf(jobs.get("verify"))[0]).toEqual({ checkout: "none" });
    for (const id of ["deploy", "rollback"]) {
      expect(jobs.get(id)?.deployment, id).toBe(id);
      expect(jobs.get(id)?.environment, id).toBe("opscrew-web-production");
      // Deployment jobs check nothing out by default.
      expect(stepsOf(jobs.get(id))[0], id).toEqual({ checkout: "self", clean: true });
    }
    // The deploy reads the build's digest; the rollback builds nothing.
    expect(jobs.get("deploy")?.variables).toEqual({
      OPSCREW_BUILT_IMAGE: "$[ stageDependencies.build.build.outputs['image.APP_IMAGE'] ]",
    });
    expect(stepsOf(jobs.get("rollback")).some((s) => s.script?.includes("BUILD_SECRETS_DIR"))).toBe(
      false,
    );
  });

  it("downloads the deploy key from the environment's secure file and maps it into the deploy's env", () => {
    const plan = azurePlan();
    const jobs = jobsOf(pipelineOf(renderWorkflow(plan, azureContext()).content));
    for (const id of ["deploy", "rollback"]) {
      const job = jobs.get(id);
      expect(stepsOf(job)[1], id).toEqual({
        task: "DownloadSecureFile@1",
        name: "deployKey",
        displayName: "Download the deploy key",
        inputs: { secureFile: "opscrew-web-production-ssh-key" },
      });
      expect(stepNamed(job, id).env?.OPSCREW_SSH_PRIVATE_KEY, id).toBe(
        "$(deployKey.secureFilePath)",
      );
    }
    expect(azureSecureFileName(plan, "Web")).toBe("opscrew-web-production-ssh-key");
    expect(azureVariableGroupName(plan, "Web")).toBe("opscrew-web-production");
  });

  it("maps secrets only into the env of the steps that need them, and no script holds ${{ or $(name)", () => {
    const plan = azurePlan();
    const pipeline = pipelineOf(
      renderWorkflow(plan, { ...azureContext(), originTls: { hostnames: ["shop.example.com"] } })
        .content,
    );
    const secrets = groupSecrets(plan);
    expect(secrets).toEqual(
      expect.arrayContaining(["OPSCREW_REGISTRY_USER", "OPSCREW_REGISTRY_TOKEN"]),
    );
    // Outside an env mapping, no secret's macro appears anywhere in the file.
    for (const [path, value] of stringsOf(pipeline)) {
      if (path[path.length - 2] === "env") continue;
      for (const name of secrets) {
        expect(value, `${path.join(".")}: ${name}`).not.toContain(`$(${name})`);
      }
    }
    const jobs = jobsOf(pipeline);
    const scripts: Step[] = [...jobs.values()]
      .flatMap(stepsOf)
      .filter((s) => s.script !== undefined);
    expect(scripts.length).toBeGreaterThan(0);
    for (const step of scripts) {
      expect(step.script, step.name).not.toContain("${{");
      expect(step.script, step.name).not.toMatch(MACRO);
      // Each env value is a macro of a secret, of the deploy key's file or the build's digest, or
      // the rollback_to parameter.
      for (const [key, value] of Object.entries(step.env ?? {})) {
        expect(
          [
            ...secrets.map((name) => `$(${name})`),
            "$(deployKey.secureFilePath)",
            "$(OPSCREW_BUILT_IMAGE)",
            ROLLBACK_TO,
          ],
          `${step.name}: ${key}`,
        ).toContain(value);
      }
    }
    const envOf = (job: string, step: string) =>
      Object.keys(stepNamed(jobs.get(job), step).env ?? {}).sort();
    expect(envOf("build", "build")).toEqual([
      "OPSCREW_BUILD_ENV",
      "OPSCREW_BUILD_SECRETS",
      "OPSCREW_REGISTRY_TOKEN",
      "OPSCREW_REGISTRY_USER",
    ]);
    expect(envOf("build", "image")).toEqual([]);
    const toServer = [
      "OPSCREW_APP_ENV",
      "OPSCREW_HOST",
      "OPSCREW_ORIGIN_TLS",
      "OPSCREW_REGISTRY_TOKEN",
      "OPSCREW_REGISTRY_USER",
      "OPSCREW_SERVICE_DB_ENV",
      "OPSCREW_SSH_KNOWN_HOSTS",
      "OPSCREW_SSH_PRIVATE_KEY",
    ];
    expect(envOf("deploy", "deploy")).toEqual(["APP_IMAGE", ...toServer]);
    expect(envOf("deploy", "restore")).toEqual([
      "OPSCREW_HOST",
      "OPSCREW_SSH_KNOWN_HOSTS",
      "OPSCREW_SSH_PRIVATE_KEY",
    ]);
    expect(stepNamed(jobs.get("deploy"), "restore").condition).toBe("or(failed(), canceled())");
    expect(envOf("rollback", "rollback")).toEqual([...toServer, "OPSCREW_ROLLBACK_TO"].sort());
    expect(envOf("rollback", "restore")).toEqual([
      "OPSCREW_HOST",
      "OPSCREW_SSH_KNOWN_HOSTS",
      "OPSCREW_SSH_PRIVATE_KEY",
    ]);
    expect(stepNamed(jobs.get("rollback"), "restore").condition).toBe("or(failed(), canceled())");
    expect(envOf("deploy", "label")).toEqual([
      "APP_IMAGE",
      "OPSCREW_REGISTRY_TOKEN",
      "OPSCREW_REGISTRY_USER",
    ]);
    expect(envOf("rollback", "label")).toEqual(["OPSCREW_REGISTRY_TOKEN", "OPSCREW_REGISTRY_USER"]);
    expect(stepsOf(jobs.get("verify")).every((s) => s.env === undefined)).toBe(true);
    expect(stepNamed(jobs.get("rollback"), "rollback").env?.OPSCREW_ROLLBACK_TO).toBe(ROLLBACK_TO);
  });

  it("restricts every script step's logging commands, and lets only the step that records the image's digest set a variable (APP_IMAGE)", () => {
    const jobs = jobsOf(pipelineOf(renderWorkflow(azurePlan(), azureContext()).content));
    for (const [id, job] of jobs) {
      for (const step of stepsOf(job).filter((s) => s.script !== undefined)) {
        const settable = id === "build" && step.name === "image" ? ["APP_IMAGE"] : "none";
        // restricted: no ##vso[artifact.upload] or [task.uploadfile] from a build or the server.
        expect(step.target, `${id}: ${step.name}`).toEqual({
          commands: "restricted",
          settableVariables: settable,
        });
      }
    }
    const image = stepNamed(jobs.get("build"), "image").script as string;
    expect(image).toContain('image_digest APP_IMAGE "$APP_IMAGE" "$APP_IMAGE_BASE"');
    expect(image).toContain(
      [
        'image_digest APP_IMAGE "$APP_IMAGE" "$APP_IMAGE_BASE"',
        'echo "##vso[task.setvariable variable=APP_IMAGE;isOutput=true]$APP_IMAGE"',
        'echo "OpsCrew image: $APP_IMAGE"',
      ].join("\n"),
    );
    // The deploy checks the digest it is given again before it reaches the server.
    expect(stepNamed(jobs.get("deploy"), "deploy").script).toContain(
      'image_digest APP_IMAGE "${APP_IMAGE:-}" "$APP_IMAGE_BASE"',
    );
  });

  it("logs in to the user's registry on the agent and, during the deploy only, on the server, logging out on exit", () => {
    const jobs = jobsOf(pipelineOf(renderWorkflow(azurePlan(), azureContext()).content));
    const agentLogin =
      'printf \'%s\\n\' "$OPSCREW_REGISTRY_TOKEN" | docker login "$REGISTRY_HOST" -u "$OPSCREW_REGISTRY_USER" --password-stdin';
    const build = stepNamed(jobs.get("build"), "build").script as string;
    expect(build).toContain("REGISTRY_HOST='acmeshop.azurecr.io'");
    expect(build).toContain('APP_IMAGE_BASE="$OPSCREW_IMAGE_BASE"');
    expect(build).toContain('export DOCKER_CONFIG="$AGENT_TEMPDIRECTORY/opscrew-docker"');
    expect(build).toContain(agentLogin);
    expect(build).toContain('docker push "${APP_IMAGE_BASE}:$BUILD_SOURCEVERSION"');
    for (const id of ["deploy", "rollback"]) {
      const script = stepNamed(jobs.get(id), id).script as string;
      expect(script, id).toContain(
        `printf '%s\\n' "$OPSCREW_REGISTRY_TOKEN" | ssh $SSH_OPTS "deploy@$DEPLOY_HOST" "umask 077 && mkdir -p /srv/apps/shop/.docker && chmod 700 /srv/apps/shop/.docker && DOCKER_CONFIG=/srv/apps/shop/.docker docker login '$REGISTRY_HOST' -u '$OPSCREW_REGISTRY_USER' --password-stdin"`,
      );
      expect(script, id).toContain("trap cleanup_logout EXIT");
      expect(script, id).toContain("docker logout '$REGISTRY_HOST'");
      expect(stepNamed(jobs.get(id), "label").script, id).toContain(agentLogin);
    }
  });

  it("gives a further app and environment their own file, group, secure file, environment and image", () => {
    const prod = azurePlan();
    const cases: Array<[DeployPlan, string, string, string]> = [
      [
        inEnvironment(prod, "staging"),
        ".azure-pipelines/opscrew-deploy-staging.yml",
        "staging",
        IMAGE,
      ],
      [
        ofApp(prod, "docs"),
        ".azure-pipelines/opscrew-deploy-docs.yml",
        "docs-production",
        `${IMAGE}-docs`,
      ],
      [
        inEnvironment(ofApp(prod, "docs"), "staging"),
        ".azure-pipelines/opscrew-deploy-docs-staging.yml",
        "docs-staging",
        `${IMAGE}-docs`,
      ],
    ];
    for (const [plan, path, environment, image] of cases) {
      const file = renderWorkflow(plan, azureContext());
      expect(file.path).toBe(path);
      expect(azureVariableGroupName(plan, "Web")).toBe(`opscrew-web-${environment}`);
      expect(azureSecureFileName(plan, "Web")).toBe(`opscrew-web-${environment}-ssh-key`);
      const pipeline = pipelineOf(file.content);
      expect(pipeline.variables, path).toEqual([
        { group: `opscrew-web-${environment}` },
        { name: "OPSCREW_IMAGE_BASE", value: image, readonly: true },
      ]);
      const jobs = jobsOf(pipeline);
      expect(jobs.get("deploy")?.environment, path).toBe(`opscrew-web-${environment}`);
      expect(stepsOf(jobs.get("deploy"))[1]?.inputs, path).toEqual({
        secureFile: `opscrew-web-${environment}-ssh-key`,
      });
      // The environment's own secret names (deploySecretName) map into its steps.
      const host = deploySecretName(plan, "OPSCREW_HOST");
      expect(stepNamed(jobs.get("deploy"), "deploy").env?.[host], path).toBe(`$(${host})`);
    }
    // Staging builds its own commit tag.
    const staging = jobsOf(
      pipelineOf(renderWorkflow(inEnvironment(prod, "staging"), azureContext()).content),
    );
    expect(stepNamed(staging.get("build"), "build").script).toContain(
      'docker push "${APP_IMAGE_BASE}:$BUILD_SOURCEVERSION-staging"',
    );
    expect(stepNamed(staging.get("deploy"), "label").script).toContain(
      '--tag "$APP_IMAGE_BASE:opscrew-staging" "$APP_IMAGE"',
    );
  });

  it("names the group, secure file and environment opscrew-<repository slug>-<environment>", () => {
    // The same examples as the Azure DevOps client's test (@opscrew/git-azure-devops).
    expect(SLUG_EXAMPLES.map(([repo]) => azureRepoSlug(repo))).toEqual(
      SLUG_EXAMPLES.map(([, slug]) => slug),
    );
    for (const repo of ["___", "äö", " - "]) {
      expect(() => azureRepoSlug(repo), repo).toThrow(/has no letter a-z or digit/);
    }
    const docsStaging = inEnvironment(ofApp(azurePlan(), "docs"), "staging");
    expect(azureVariableGroupName(docsStaging, "My Web")).toBe("opscrew-my-web-docs-staging");
    expect(azureSecureFileName(docsStaging, "My Web")).toBe("opscrew-my-web-docs-staging-ssh-key");
    // A pipeline renders for it, its image named with the same slug.
    const context = testContext({ github: { owner: "acme/Shop", repo: "My Web" } });
    const pipeline = pipelineOf(renderWorkflow(docsStaging, context).content);
    expect(pipeline.variables).toEqual([
      { group: "opscrew-my-web-docs-staging" },
      { name: "OPSCREW_IMAGE_BASE", value: "acmeshop.azurecr.io/my-web-docs", readonly: true },
    ]);
    const jobs = jobsOf(pipeline);
    for (const id of ["deploy", "rollback"]) {
      expect(jobs.get(id)?.environment, id).toBe("opscrew-my-web-docs-staging");
      expect(stepsOf(jobs.get(id))[1]?.inputs, id).toEqual({
        secureFile: "opscrew-my-web-docs-staging-ssh-key",
      });
    }
    expect(azureVariableGroupName(azurePlan(), "web")).toBe("opscrew-web-production");
    expect(azureSecureFileName(azurePlan(), "web")).toBe("opscrew-web-production-ssh-key");
  });

  it("names the image <registryHost>/<repo>, lower case, under the registry's namespace", () => {
    const image = (registry: string, registryHost: string) => {
      const pipeline = pipelineOf(
        renderWorkflow(azurePlan({}, { registry, registryHost }), azureContext()).content,
      );
      return (pipeline.variables as Node[])[1]?.value;
    };
    expect(image("acr", "acmeshop.azurecr.io/team")).toBe("acmeshop.azurecr.io/team/web");
    expect(image("ghcr", "ghcr.io/acme")).toBe("ghcr.io/acme/web");
    expect(image("docker-hub", "docker.io/acme")).toBe("docker.io/acme/web");
    const ghcr = jobsOf(
      pipelineOf(
        renderWorkflow(
          azurePlan({}, { registry: "ghcr", registryHost: "ghcr.io/acme" }),
          azureContext(),
        ).content,
      ),
    );
    expect(stepNamed(ghcr.get("build"), "build").script).toContain("REGISTRY_HOST='ghcr.io'");
  });

  it("refuses a repository whose name has no slug, and targets other than servers", () => {
    expect(() =>
      renderWorkflow(azurePlan(), testContext({ github: { owner: "acme/Shop", repo: "___" } })),
    ).toThrow(/repository name "___" has no letter a-z or digit/);
    const portainer = {
      ...azurePlan(),
      target: {
        provider: "portainer",
        mode: "portainer-stack",
        environmentId: 1,
        arch: "amd64",
        redeploy: "updater",
        web: { kind: "direct" },
      },
    } as unknown as DeployPlan;
    expect(() => renderAzurePipeline(portainer, azureContext())).toThrow(
      /cloud server and own-server/,
    );
  });

  it("adds the registry's user and token to the deploy secrets of Azure Pipelines only", () => {
    expect(REGISTRY_USER_SECRET).toBe("OPSCREW_REGISTRY_USER");
    expect(deploySecretNamesFor(azurePlan())).toEqual(
      expect.arrayContaining([REGISTRY_USER_SECRET, FORGE_REGISTRY_TOKEN_SECRET]),
    );
    const staging = inEnvironment(azurePlan(), "staging");
    expect(groupSecrets(staging)).toEqual(
      expect.arrayContaining(["OPSCREW_STAGING_REGISTRY_USER", "OPSCREW_STAGING_REGISTRY_TOKEN"]),
    );
    const base = testPlan({ domain: "shop.example.com" });
    const gitlab = DeployPlanSchema.parse({
      ...base,
      cicd: {
        ...base.cicd,
        provider: "gitlab-ci",
        registry: "gitlab-registry",
        workflowPath: undefined,
      },
    });
    for (const plan of [base, gitlab]) {
      expect(deploySecretNamesFor(plan)).not.toContain(REGISTRY_USER_SECRET);
      expect(deploySecretNamesFor(plan)).not.toContain(FORGE_REGISTRY_TOKEN_SECRET);
    }
  });

  it.skipIf(!SH_BIN)("every script step passes POSIX sh -n", () => {
    const sh = SH_BIN as string;
    const prod = azurePlan();
    for (const plan of [
      prod,
      inEnvironment(ofApp(prod, "docs"), "staging"),
      azurePlan({ dns: { provider: "none", proxied: false } }),
    ]) {
      const jobs = jobsOf(pipelineOf(renderWorkflow(plan, azureContext()).content));
      for (const [id, job] of jobs) {
        for (const step of stepsOf(job).filter((s) => s.script !== undefined)) {
          const syntax = spawnSync(sh, ["-n"], { input: step.script, encoding: "utf8" });
          expect(syntax.status, `${id}: ${step.name}: ${syntax.stderr}`).toBe(0);
        }
      }
    }
  });
});

describe("Azure Pipelines: values a run could forge (059 US3)", () => {
  const slash = (path: string) => path.replace(/\\/g, "/");

  /** The group's values the tests store (any name not here stays an unexpanded macro, as on Azure). */
  const group = (o: Record<string, string> = {}): Record<string, string> => ({
    OPSCREW_HOST: "203.0.113.10",
    OPSCREW_SSH_KNOWN_HOSTS: "203.0.113.10 ssh-ed25519 AAAA",
    OPSCREW_REGISTRY_USER: "acme-push",
    OPSCREW_REGISTRY_TOKEN: "registry-token",
    OPSCREW_APP_ENV: "PORT=3000",
    OPSCREW_SERVICE_DB_ENV: "POSTGRES_PASSWORD=pw",
    ...o,
  });

  /**
   * Runs the step `script` under `sh` as Azure would: its `env` resolved (a group secret's macro to
   * `values`' entry or, without one, left as it is; the deploy key's file; the build's digest; the
   * `rollback_to` parameter), the pipeline's variables exported, and stubs on PATH that log each
   * call of `ssh`, `scp` and `docker`.
   */
  function runStep(
    step: Step,
    o: {
      values: Record<string, string>;
      builtImage?: string;
      rollbackTo?: string;
      files?: Record<string, string>;
      env?: Record<string, string>;
    },
  ) {
    const dir = mkdtempSync(join(tmpdir(), "opscrew-azure-step-"));
    const root = slash(dir);
    try {
      const bin = join(dir, "bin");
      mkdirSync(bin);
      const log = `${root}/calls.log`;
      const stub = (name: string, body: string[]) => {
        writeFileSync(
          join(bin, name),
          ["#!/bin/sh", `printf '${name} %s\\n' "$*" >> "${log}"`, ...body].join("\n"),
          "utf8",
        );
        chmodSync(join(bin, name), 0o755);
      };
      stub("ssh", [
        'case "$*" in',
        '  *"cat /srv/apps/shop/.start.outcome"*) echo finished ;;',
        '  *"cat /srv/apps/shop/.env"*) printf \'APP_IMAGE=%s\\n\' "$RUNNING_REF" ;;',
        "  *) cat > /dev/null ;;",
        "esac",
      ]);
      stub("scp", []);
      stub("docker", [
        'case "$1" in inspect) printf \'%s\\n\' "$INSPECT_REF" ;; build) [ -z "${DOCKER_BUILD_FAILS:-}" ] || exit 1 ;; esac',
        "cat > /dev/null",
      ]);
      writeFileSync(join(dir, "deploy-key"), "key\n");
      for (const [name, content] of Object.entries(o.files ?? {})) {
        mkdirSync(dirname(join(dir, name)), { recursive: true });
        writeFileSync(join(dir, name), content);
      }
      const resolve = (value: string): string => {
        if (value === "$(deployKey.secureFilePath)") return `${root}/deploy-key`;
        if (value === "$(OPSCREW_BUILT_IMAGE)") return o.builtImage ?? "";
        if (value === ROLLBACK_TO) return (o.rollbackTo ?? "").replaceAll("$", "");
        const name = /^\$\(([A-Za-z0-9_]+)\)$/.exec(value)?.[1];
        return name !== undefined && name in o.values ? (o.values[name] as string) : value;
      };
      const mapped = Object.fromEntries(
        Object.entries(step.env ?? {}).map(([key, value]) => [key, resolve(value)]),
      );
      writeFileSync(join(dir, "step.sh"), step.script as string, "utf8");
      const pathSep = process.platform === "win32" ? ";" : ":";
      const result = spawnSync(SH_BIN as string, ["step.sh"], {
        cwd: dir,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${bin}${pathSep}${process.env.PATH ?? ""}`,
          HOME: root,
          AGENT_TEMPDIRECTORY: root,
          BUILD_SOURCEVERSION: "c".repeat(40),
          OPSCREW_IMAGE_BASE: IMAGE,
          RUNNING_REF: `${IMAGE}@${RUNNING}`,
          INSPECT_REF: `${IMAGE}@${DIGEST}`,
          ...o.env,
          ...mapped,
        },
      });
      const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : "");
      return {
        ...result,
        calls: read(log),
        deployEnv: read(join(dir, "deploy.env")),
        rollbackEnv: read(join(dir, "rollback.env")),
        pwned: existsSync(join(dir, "pwned")),
        /** What the step left of the SSH folder in the agent's temp folder, and in the home. */
        sshLeft: existsSync(join(dir, "opscrew-ssh")) || existsSync(join(dir, ".ssh")),
        /** Whether the agent's registry login (its DOCKER_CONFIG) outlived the step. */
        dockerLeft: existsSync(join(dir, "opscrew-docker")),
        root,
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  const steps = () => {
    const jobs = jobsOf(pipelineOf(renderWorkflow(azurePlan(), azureContext()).content));
    return {
      build: stepNamed(jobs.get("build"), "build"),
      image: stepNamed(jobs.get("build"), "image"),
      deploy: stepNamed(jobs.get("deploy"), "deploy"),
      deployLabel: stepNamed(jobs.get("deploy"), "label"),
      rollback: stepNamed(jobs.get("rollback"), "rollback"),
      rollbackLabel: stepNamed(jobs.get("rollback"), "label"),
    };
  };

  /** What `stdout`'s `task.setsecret` lines have the agent mask, `%AZP25` decoded as it does. */
  const masked = (stdout: string) =>
    stdout
      .split("\n")
      .filter((line) => line.startsWith("##vso[task.setsecret]"))
      .map((line) => line.slice("##vso[task.setsecret]".length).replaceAll("%AZP25", "%"));

  it.skipIf(!SH_BIN)("has the agent mask each value a step takes out of a secret", () => {
    const base = azurePlan();
    const plan = DeployPlanSchema.parse({
      ...base,
      security: { ...base.security, basicAuth: { username: "team" } },
    });
    const jobs = jobsOf(
      pipelineOf(
        renderWorkflow(plan, { ...azureContext(), originTls: { hostnames: ["shop.example.com"] } })
          .content,
      ),
    );
    const block = (kind: string, body: string) =>
      [`-----BEGIN ${kind}-----`, body, `-----END ${kind}-----`].join("\n");
    const hash = `$2b$12$${"a".repeat(53)}`;
    const values = group({
      OPSCREW_BUILD_ENV: "VITE_TITLE=public-title",
      OPSCREW_BUILD_SECRETS: 'COMPOSER_AUTH={"token":"composer-value"}\nSHORT=abc',
      OPSCREW_APP_ENV: [
        "# a comment-line",
        "APP_ENV=production",
        "APP_URL=https://shop.example.com",
        "DJANGO_ALLOWED_HOSTS=shop.example.com",
        "CALLBACK=https://db.example.com/a%0Ab%5D",
        "PHRASE='two words; and ]'",
        'LINES="first line\\nsecond \\"$$line\\\\"',
        "PORT=3000",
        `SIGNING_KEY="${block("PRIVATE KEY", "env-key-line").replaceAll("\n", "\\n")}"`,
      ].join("\n"),
      OPSCREW_SERVICE_DB_ENV: "POSTGRES_PASSWORD=database-value",
      OPSCREW_ORIGIN_TLS: [
        block("CERTIFICATE", "certificate-line"),
        block("PRIVATE KEY", "private-key-line"),
      ].join("\n"),
      OPSCREW_BASIC_AUTH: `team:${hash}`,
    });
    const build = runStep(stepNamed(jobs.get("build"), "build"), { values });
    expect(build.status, build.stderr).toBe(0);
    expect(masked(build.stdout)).toEqual(['{"token":"composer-value"}']);

    const parts = [
      "https://db.example.com/a%0Ab%5D",
      "two words; and ]",
      "first line",
      'second "$line\\',
      "-----BEGIN PRIVATE KEY-----",
      "env-key-line",
      "-----END PRIVATE KEY-----",
      "database-value",
      "private-key-line",
      hash,
    ];
    const deploy = runStep(stepNamed(jobs.get("deploy"), "deploy"), {
      values,
      builtImage: `${IMAGE}@${DIGEST}`,
    });
    expect(deploy.status, deploy.stderr).toBe(0);
    expect(masked(deploy.stdout)).toEqual(parts);
    const rollback = runStep(stepNamed(jobs.get("rollback"), "rollback"), {
      values,
      rollbackTo: DIGEST,
    });
    expect(rollback.status, rollback.stderr).toBe(0);
    expect(masked(rollback.stdout)).toEqual(parts);
    // A carriage return ends the agent's line too: each part is masked, a private key's included.
    const returns = runStep(stepNamed(jobs.get("build"), "build"), {
      values: group({
        OPSCREW_BUILD_SECRETS: [
          "PAIR=first-half\rsecond-half\rshort",
          `KEY="quoted-one\rquoted-two"\r`,
          block("PRIVATE KEY", "key-line-one\rkey-line-two\r"),
        ].join("\n"),
      }),
    });
    expect(returns.status, returns.stderr).toBe(0);
    expect(masked(returns.stdout)).toEqual([
      "first-half",
      "second-half",
      "quoted-one",
      "quoted-two",
      "key-line-one",
      "key-line-two",
    ]);
    // A part of the image's address stays readable: the dashboard reads the image from the log.
    const registryHost = IMAGE.split("/")[0] as string;
    const part = runStep(stepNamed(jobs.get("build"), "build"), {
      values: group({ OPSCREW_BUILD_SECRETS: `REGISTRY=${registryHost}\nTOKEN=build-secret` }),
    });
    expect(part.status, part.stderr).toBe(0);
    expect(masked(part.stdout)).toEqual(["build-secret"]);
    // Before the first command that could print one.
    for (const [job, step] of [
      ["build", "build"],
      ["deploy", "deploy"],
      ["rollback", "rollback"],
    ] as const) {
      const script = stepNamed(jobs.get(job), step).script as string;
      const at = script.indexOf("##vso[task.setsecret]");
      expect(at).toBeGreaterThan(0);
      expect(script.slice(0, at)).not.toMatch(/^\s*(ssh|scp|docker) /m);
    }
  });

  it.skipIf(!SH_BIN)("has the agent mask the decrypted values right after the decryption", () => {
    const base = azurePlan();
    // The plan's schema gives Azure no runner of its own yet, so this plan is built past it.
    const plan: DeployPlan = {
      ...base,
      environment: {
        ...base.environment,
        name: "production",
        runner: "server",
        encryptedEnvFile: ".env.production",
      },
    } as DeployPlan;
    const jobs = jobsOf(pipelineOf(renderWorkflow(plan, azureContext()).content));
    const key = ["BEGIN", "END"].map((edge) => `-----${edge} PRIVATE KEY-----`);
    const parts = [
      "decrypted-plain-value",
      key[0] as string,
      "synthetic-key-body",
      key[1] as string,
      "value-after-the-key",
    ];
    const plain = [
      `PLAIN_VALUE=${parts[0]}`,
      `SIGNING_PEM="${parts.slice(1, 4).join("\\n")}"`,
      `AFTER_KEY=${parts[4]}`,
    ].join("\n");
    const sops = mkdtempSync(join(tmpdir(), "opscrew-azure-sops-"));
    try {
      writeFileSync(join(sops, "age.key"), "key\n");
      writeFileSync(
        join(sops, "sops"),
        `#!/bin/sh\ncat > /dev/null\ncat <<'PLAIN'\n${plain}\nPLAIN\n`,
      );
      chmodSync(join(sops, "sops"), 0o755);
      const step = stepNamed(jobs.get("deploy"), "deploy");
      const script = (step.script as string).replaceAll(
        `/srv/runners/${plan.app.name}/.sops`,
        slash(sops),
      );
      const deploy = runStep(
        { ...step, script },
        {
          values: Object.fromEntries(
            Object.entries(group()).map(([name, value]) => [deploySecretName(plan, name), value]),
          ),
          builtImage: `${IMAGE}@${DIGEST}`,
          files: { ".env.production": sopsDotenv({ PLAIN_VALUE: sopsValue("plain") }) },
        },
      );
      expect(deploy.status, deploy.stderr).toBe(0);
      expect(masked(deploy.stdout)).toEqual(parts);
      const printed = `${deploy.stdout}\n${deploy.stderr}`
        .split("\n")
        .filter((line) => !line.startsWith("##vso[task.setsecret]"))
        .join("\n");
      for (const part of parts) expect(printed).not.toContain(part);
    } finally {
      rmSync(sops, { recursive: true, force: true });
    }
    // A rollback decrypts on its own: its mask comes right after that too.
    const rollback = stepNamed(jobs.get("rollback"), "rollback").script as string;
    const decrypted = rollback.indexOf('" decrypt --input-type dotenv');
    expect(decrypted).toBeGreaterThan(0);
    const after = rollback.indexOf(`printf '%s\\n' "$_OPSCREW_JOINED_APP_ENV" | awk -v keep=`);
    expect(after).toBeGreaterThan(decrypted);
    expect(rollback.slice(decrypted, after)).not.toMatch(/^\s*(ssh|scp|docker) /m);
  });

  const hex63 = "b".repeat(63);
  const hex65 = "b".repeat(65);
  /** US3 scenario 2's values, each as `field` takes it. */
  const hostile = {
    rollbackTo: [
      "$(id)",
      "; rm -rf /",
      "-oProxyCommand=touch pwned",
      `${DIGEST}\n'; touch pwned; '`,
      `sha256:${hex63}`,
      `sha256:${hex65}`,
      `registry.example.com/other@${DIGEST}`,
    ],
    word: [
      "$(id)",
      "; rm -rf /",
      "-oProxyCommand=touch pwned",
      "acme\n'; touch pwned; '",
      "acme`touch pwned`",
    ],
    appImage: [
      `${IMAGE}@${DIGEST}$(id)`,
      `${IMAGE}@${DIGEST}; rm -rf /`,
      "-oProxyCommand=touch pwned",
      `${IMAGE}@${DIGEST}\n'; touch pwned; '`,
      `${IMAGE}@sha256:${hex63}`,
      `${IMAGE}@sha256:${hex65}`,
      `registry.example.com/other@${DIGEST}`,
      `${IMAGE}:latest`,
      "",
    ],
  };

  it.skipIf(!SH_BIN)(
    "a valid digest deploys and rolls back, reaching the server's switch once",
    () => {
      const s = steps();
      const deploy = runStep(s.deploy, { values: group(), builtImage: `${IMAGE}@${DIGEST}` });
      expect(deploy.status, deploy.stderr).toBe(0);
      expect(deploy.calls.match(/^ssh .*sh -s -- .*$/gm)).toEqual([
        expect.stringContaining(`sh -s -- ${IMAGE}@${DIGEST}`),
      ]);
      expect(deploy.deployEnv).toBe(`PREVIOUS_IMAGE=${IMAGE}@${RUNNING}\nSWITCHED=yes\n`);
      // The secrets go in on stdin, never on a command line.
      expect(deploy.calls).not.toContain("registry-token");
      expect(deploy.calls).not.toContain("PORT=3000");
      // The key and known hosts live in the job's temp folder, used by every ssh and scp, and go
      // on exit: never the agent user's ~/.ssh.
      const sshDir = `${deploy.root}/opscrew-ssh`;
      const calls = deploy.calls.split("\n").filter((line) => /^(ssh|scp) /.test(line));
      expect(calls.length).toBeGreaterThan(3);
      for (const call of calls) {
        expect(call).toContain(`-i ${sshDir}/id_deploy`);
        expect(call).toContain(`-o UserKnownHostsFile=${sshDir}/known_hosts`);
      }
      expect(deploy.sshLeft).toBe(false);

      const rollback = runStep(s.rollback, { values: group(), rollbackTo: DIGEST });
      expect(rollback.status, rollback.stderr).toBe(0);
      expect(rollback.calls.match(/^ssh .*sh -s -- .*$/gm)).toEqual([
        expect.stringContaining(`sh -s -- ${IMAGE}@${DIGEST} rollback`),
      ]);
      expect(rollback.rollbackEnv).toBe(
        `APP_IMAGE=${IMAGE}@${DIGEST}\nPREVIOUS_IMAGE=${IMAGE}@${RUNNING}\nSWITCHED=yes\n`,
      );
    },
  );

  it.skipIf(!SH_BIN)(
    "a rollback started with rollback_to's default (none) says what to give it and changes nothing",
    () => {
      const pipeline = pipelineOf(renderWorkflow(azurePlan(), azureContext()).content);
      const parameter = (pipeline.parameters as Node[]).find((p) => p.name === "rollback_to");
      const run = runStep(steps().rollback, {
        values: group(),
        rollbackTo: parameter?.default as string,
      });
      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain(
        "The rollback_to parameter is not an image digest (sha256: and 64 hexadecimal digits), so nothing changed. Run the pipeline again with the digest of the version to roll back to.",
      );
      expect(run.calls).toBe("");
    },
  );

  it.skipIf(!SH_BIN)(
    "refuses every forged value before anything reaches ssh, scp or docker",
    () => {
      const s = steps();
      const cases: Array<[string, Step, Parameters<typeof runStep>[1], string]> = [
        ...hostile.rollbackTo.map((to): [string, Step, Parameters<typeof runStep>[1], string] => [
          `rollback_to ${JSON.stringify(to)}`,
          s.rollback,
          { values: group(), rollbackTo: to },
          "The rollback_to parameter is not an image digest",
        ]),
        ...hostile.appImage.map((image): [string, Step, Parameters<typeof runStep>[1], string] => [
          `APP_IMAGE ${JSON.stringify(image)}`,
          s.deploy,
          { values: group(), builtImage: image },
          "The value of APP_IMAGE is not one OpsCrew passes on to the server, so nothing changed.",
        ]),
        ...[s.deploy, s.rollback].flatMap((step) =>
          hostile.word.flatMap(
            (value): Array<[string, Step, Parameters<typeof runStep>[1], string]> => [
              [
                `${step.name}: host ${JSON.stringify(value)}`,
                step,
                {
                  values: group({ OPSCREW_HOST: value }),
                  builtImage: `${IMAGE}@${DIGEST}`,
                  rollbackTo: DIGEST,
                },
                "The value of OPSCREW_HOST is not one OpsCrew passes on to the server, so nothing changed.",
              ],
              [
                `${step.name}: registry user ${JSON.stringify(value)}`,
                step,
                {
                  values: group({ OPSCREW_REGISTRY_USER: value }),
                  builtImage: `${IMAGE}@${DIGEST}`,
                  rollbackTo: DIGEST,
                },
                "The value of OPSCREW_REGISTRY_USER is not one OpsCrew passes on to the server, so nothing changed.",
              ],
            ],
          ),
        ),
      ];
      for (const [what, step, input, message] of cases) {
        const run = runStep(step, input);
        expect(run.status, what).not.toBe(0);
        expect(run.stderr, what).toContain(message);
        expect(run.calls, what).toBe("");
        expect(run.pwned, what).toBe(false);
        expect(run.sshLeft, what).toBe(false);
      }
    },
  );

  it.skipIf(!SH_BIN)(
    "empties a secret the group doesn't hold before the SSH connection reads it",
    () => {
      const { deploy, rollback } = steps();
      for (const step of [deploy, rollback]) {
        const script = step.script as string;
        const blank = script.indexOf(`case "\${OPSCREW_SSH_KNOWN_HOSTS:-}" in '$('*)`);
        expect(blank, step.name).toBeGreaterThan(0);
        expect(blank, step.name).toBeLessThan(script.indexOf("known_hosts"));
        expect(blank, step.name).toBeLessThan(script.indexOf("DEPLOY_HOST="));
        // No OPSCREW_HOST in the group: Azure passes "$(OPSCREW_HOST)" on, which reads as none.
        const { OPSCREW_HOST: _host, ...values } = group();
        const run = runStep(step, { values, builtImage: `${IMAGE}@${DIGEST}`, rollbackTo: DIGEST });
        expect(run.status, step.name).not.toBe(0);
        expect(run.stderr, step.name).toContain(
          "The value of OPSCREW_HOST is not one OpsCrew passes on to the server",
        );
        expect(run.calls, step.name).toBe("");
      }
    },
  );

  it.skipIf(!SH_BIN)(
    "a secret the group doesn't hold reaches the step as nothing, not as Azure's unexpanded macro",
    () => {
      const { build } = steps();
      // No OPSCREW_BUILD_ENV in the group: Azure passes "$(OPSCREW_BUILD_ENV)" on as it is.
      const run = runStep(build, {
        values: group(),
        files: { "opscrew-docker/config.json": "{}" },
      });
      expect(run.status, run.stderr).toBe(0);
      expect(run.calls).toContain(
        `docker build --pull -f Dockerfile --label dev.opscrew.commit=${"c".repeat(40)} -t ${IMAGE}:${"c".repeat(40)} .`,
      );
      expect(run.calls).not.toContain("--build-arg");
      expect(run.calls).toContain(`docker push ${IMAGE}:${"c".repeat(40)}`);
      // The agent's login ends with the step: a logout on exit, and its DOCKER_CONFIG removed.
      expect(run.calls.trimEnd().split("\n").at(-1)).toBe("docker logout acmeshop.azurecr.io");
      expect(run.dockerLeft).toBe(false);
      // Also when the build fails.
      const failed = runStep(build, {
        values: group(),
        files: { "opscrew-docker/config.json": "{}" },
        env: { DOCKER_BUILD_FAILS: "1" },
      });
      expect(failed.status).not.toBe(0);
      expect(failed.calls).toContain("docker logout acmeshop.azurecr.io");
      expect(failed.dockerLeft).toBe(false);
      // The registry user is checked on the agent too.
      const forged = runStep(build, {
        values: group({ OPSCREW_REGISTRY_USER: "-oProxyCommand=x" }),
      });
      expect(forged.status).not.toBe(0);
      expect(forged.stderr).toContain("The value of OPSCREW_REGISTRY_USER");
      expect(forged.calls).toBe("");
    },
  );

  it.skipIf(!SH_BIN)(
    "records the pushed image's digest, only in the image's repository, and prints it once",
    () => {
      const { image } = steps();
      const ok = runStep(image, { values: group() });
      expect(ok.status, ok.stderr).toBe(0);
      // The agent consumes the ##vso line, so the dashboard reads the checked digest from the plain one.
      expect(ok.stdout).toBe(
        `##vso[task.setvariable variable=APP_IMAGE;isOutput=true]${IMAGE}@${DIGEST}\nOpsCrew image: ${IMAGE}@${DIGEST}\n`,
      );
      expect(ok.stdout.split("OpsCrew image:")).toHaveLength(2);
      // Docker Hub's repository digests drop `docker.io/`: the digest is the image's own either way.
      const hub = runStep(image, {
        values: group(),
        env: { OPSCREW_IMAGE_BASE: "docker.io/acme/web", INSPECT_REF: `acme/web@${DIGEST}` },
      });
      expect(hub.status, hub.stderr).toBe(0);
      expect(hub.stdout).toContain(`isOutput=true]docker.io/acme/web@${DIGEST}`);
      for (const forged of [
        `${IMAGE}@sha256:${hex63}`,
        `${IMAGE}@${DIGEST}$(id)`,
        `${IMAGE}@${DIGEST}\n##vso[task.setvariable variable=X]y`,
        "",
      ]) {
        const run = runStep(image, { values: group(), env: { INSPECT_REF: forged } });
        expect(run.status, JSON.stringify(forged)).not.toBe(0);
        expect(run.stderr, JSON.stringify(forged)).toContain("The value of APP_IMAGE");
        expect(run.stdout, JSON.stringify(forged)).not.toContain("##vso");
        expect(run.stdout, JSON.stringify(forged)).not.toContain("OpsCrew image:");
      }
    },
  );

  it.skipIf(!SH_BIN)(
    "labels the image after a deploy or a rollback only when the switch finished",
    () => {
      const s = steps();
      const held = runStep(s.deployLabel, {
        values: group(),
        builtImage: `${IMAGE}@${DIGEST}`,
        files: { "deploy.env": `PREVIOUS_IMAGE=${IMAGE}@${RUNNING}\n` },
      });
      expect(held.status, held.stderr).toBe(0);
      expect(held.stdout).toContain("did not switch");
      expect(held.calls).toBe("");

      const done = runStep(s.deployLabel, {
        values: group(),
        builtImage: `${IMAGE}@${DIGEST}`,
        files: {
          "deploy.env": `PREVIOUS_IMAGE=${IMAGE}@${RUNNING}\nSWITCHED=yes\n`,
          "opscrew-docker/config.json": "{}",
        },
      });
      expect(done.status, done.stderr).toBe(0);
      expect(done.calls.trimEnd().split("\n").at(-1)).toBe("docker logout acmeshop.azurecr.io");
      expect(done.dockerLeft).toBe(false);
      expect(done.calls).toContain(
        `docker buildx imagetools create --tag ${IMAGE}:opscrew-prod ${IMAGE}@${DIGEST}`,
      );
      expect(done.calls).toContain(
        `docker buildx imagetools create --tag ${IMAGE}:opscrew-prod-previous ${IMAGE}@${RUNNING}`,
      );

      const rolled = runStep(s.rollbackLabel, {
        values: group(),
        files: {
          "rollback.env": `APP_IMAGE=${IMAGE}@${RUNNING}\nPREVIOUS_IMAGE=${IMAGE}@${DIGEST}\nSWITCHED=yes\n`,
        },
      });
      expect(rolled.status, rolled.stderr).toBe(0);
      expect(rolled.calls).toContain(
        `docker buildx imagetools create --tag ${IMAGE}:opscrew-prod ${IMAGE}@${RUNNING}`,
      );
    },
  );
});

describe("Azure Pipelines at home, from the user's own pool (#638)", () => {
  const atHome = (proxied: boolean) =>
    DeployPlanSchema.parse({
      ...homePlan({ proxied }),
      environment: { runner: "github" },
      cicd: {
        provider: "azure-pipelines",
        registry: "acr",
        registryHost: "acmeshop.azurecr.io",
        branch: "main",
        pool: "Home",
      },
    });
  const jobs = (plan: DeployPlan) =>
    jobsOf(pipelineOf(renderWorkflow(plan, azureContext()).content));

  it("checks that the agent reaches the server before the build, with no key", () => {
    const build = stepsOf(jobs(atHome(true)).get("build"));
    expect(build.map((step) => step.name)).toEqual([undefined, "reach", "build", "image", "scan"]);
    const reach = build[1] as Step;
    expect(reach.env).toEqual({
      OPSCREW_HOST: "$(OPSCREW_HOST)",
      OPSCREW_SSH_KNOWN_HOSTS: "$(OPSCREW_SSH_KNOWN_HOSTS)",
    });
    expect(reach.script).not.toMatch(MACRO);
    // Away from home the job starts with no such check, on the user's pool too.
    const away = stepsOf(jobs(azurePlan({}, { pool: "Home" })).get("build"));
    expect(away.map((step) => step.name)).toEqual([undefined, "build", "image", "scan"]);
  });

  it.skipIf(!SH_BIN)("stops when another machine answers, or none does", () => {
    const reach = stepNamed(jobs(atHome(true)).get("build"), "reach").script as string;
    expect(spawnSync(SH_BIN as string, ["-n"], { input: reach }).status).toBe(0);
    const dir = mkdtempSync(join(tmpdir(), "opscrew-azure-reach-"));
    try {
      const run = (answer: string) =>
        spawnSync(SH_BIN as string, ["-s"], {
          input: `ssh() { printf '%s\\n' "$SSH_ANSWER"; return 255; }\n${reach}`,
          encoding: "utf8",
          env: {
            ...process.env,
            AGENT_TEMPDIRECTORY: dir.replaceAll("\\", "/"),
            OPSCREW_HOST: "192.168.1.20",
            OPSCREW_SSH_KNOWN_HOSTS: "192.168.1.20 ssh-ed25519 AAAA",
            SSH_ANSWER: answer,
          },
        });
      const reached = run("deploy@192.168.1.20: Permission denied (publickey).");
      expect(reached.status, reached.stderr).toBe(0);
      expect(run("Host key verification failed.").stderr).toContain("Another machine answered");
      // The machine's own policy or network refused the connection: no server answered.
      const refused = run("ssh: connect to host 192.168.1.20 port 22: Permission denied");
      expect(refused.status).toBe(1);
      const silent = run("ssh: connect to host 192.168.1.20 port 22: No route to host");
      expect(silent.status).toBe(1);
      expect(silent.stderr).toContain("This agent can't reach your server's SSH port (22)");
      expect(existsSync(join(dir, "opscrew-reach"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("checks a DNS-only site at the server's address, a proxied one from outside", () => {
    const direct = stepNamed(jobs(atHome(false)).get("verify"), "verify");
    expect(direct.env).toEqual({ OPSCREW_HOST: "$(OPSCREW_HOST)" });
    expect(direct.script).toContain('--connect-to "shop.example.com:443:$EDGE:443"');
    expect(direct.script).not.toMatch(MACRO);
    if (SH_BIN) expect(spawnSync(SH_BIN, ["-n"], { input: direct.script }).status).toBe(0);
    const proxied = stepNamed(jobs(atHome(true)).get("verify"), "verify");
    expect(proxied.env).toBeUndefined();
    expect(proxied.script).not.toContain("--connect-to");
  });
});
