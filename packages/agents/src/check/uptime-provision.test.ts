import { existsSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { UPTIME_RESOURCES, uptimeEntryKey, uptimeSecretName } from "@opscrew/connector-cloudflare";
import { FakeZone } from "@opscrew/connector-cloudflare/testing";
import type { ApprovalRequest, ResourceChange } from "@opscrew/contracts";
import { findExecutable } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { UPTIME_WORKER } from "@opscrew/iac-templates";
import {
  type DeployPlan,
  DeployPlanSchema,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { followingPlans } from "../provision/more-plans";
import { DEPLOY_SETUP_BRANCH } from "../provision/publish";
import { runProvision } from "../provision/run";
import type { ProvisionServices } from "../provision/types";
import {
  createProject,
  createTestPhaseDeps,
  FakeEngine,
  FakeGitHub,
  FakeGitPlatform,
  fakeCloudflare,
  fakeSharedCloudflare,
  planJsonFor,
  projectRunner,
  readyRemote,
  ScriptedApprovalHandler,
  SERVER_IPV4,
  SERVER_IPV6,
  testPlan,
} from "../testing";
import { readReportKey } from "./key";
import { UPTIME_ONLY_LINE } from "./reports";
import { applyUptimeTeardown, planUptimeTeardown, uptimeTeardownNote } from "./uptime";
import {
  FakeReportServer,
  fakeUptimeAccount,
  WEBHOOK_URL,
  withUptimeAccount,
} from "./uptime.fakes";

const ID = "acme/shop/shop/prod";

/** The `shop` app on Hetzner at shop.example.com, checked by the Cloudflare uptime Worker. */
function workerPlan(webhook = true): DeployPlan {
  return DeployPlanSchema.parse({
    ...testPlan({ domain: "shop.example.com" }),
    observability: {
      check: { enabled: true, runner: "cloudflare", ...(webhook ? { webhook: "slack" } : {}) },
    },
  });
}

/** A whole provision of `plan` with fakes, the Worker's account the zone's. */
async function setup(plan: DeployPlan) {
  const project = await createProject(plan);
  await writeFile(join(project.root, "production.env"), "STRIPE_SECRET_KEY=sk\n");
  const github = new FakeGitHub();
  /** The approvals' answers: all granted until a test says otherwise. */
  let answer: (request: ApprovalRequest) => boolean = () => true;
  const handler = new ScriptedApprovalHandler((request) => answer(request));
  const deps = await createTestPhaseDeps({
    root: project.root,
    env: {
      ...process.env,
      OPSCREW_HOME: join(project.root, ".home-opscrew"),
      HCLOUD_TOKEN: "hcloud-test-token",
      OPSCREW_APP_ENV_FILE: "production.env",
      OPSCREW_CHECK_WEBHOOK: WEBHOOK_URL,
    },
    runner: projectRunner(),
    approvalHandler: handler,
  });
  const account = fakeUptimeAccount();
  /** The uptime report on the server OpsCrew creates. */
  const server = new FakeReportServer();
  /** The infrastructure plan's changes (by default it creates the server), and its engines. */
  const scenario: { changes?: ResourceChange[] } = {};
  const engines: FakeEngine[] = [];
  const services: ProvisionServices = {
    engine: async () => {
      const engine = new FakeEngine({
        ...scenario,
        planJson: planJsonFor({ proxied: true }),
        outputs: {
          server_ipv4: SERVER_IPV4,
          server_ipv6: SERVER_IPV6,
          server_id: "4711",
          server_name: "shop",
          url: "https://shop.example.com",
        },
      });
      engines.push(engine);
      return engine;
    },
    provider: { configured: true, verify: async () => ({ ok: true, message: "ok" }) },
    github,
    cloudflare: fakeCloudflare(),
    tcpConnect: async () => true,
    remote: readyRemote,
    sleep: async () => undefined,
    sharedCloudflare: withUptimeAccount(fakeSharedCloudflare(new FakeZone()), account.client),
    serverHost: server,
  };
  const answerWith = (next: (request: ApprovalRequest) => boolean) => {
    answer = next;
  };
  return {
    ...project,
    deps,
    github,
    handler,
    answerWith,
    services,
    account,
    server,
    scenario,
    engines,
  };
}

/** Another app's entry with `count` hostnames in the account's namespace. */
function otherHostnames(account: ReturnType<typeof fakeUptimeAccount>, count: number): void {
  const namespace =
    account.uptime.namespace("opscrew-uptime") ?? account.uptime.addNamespace("opscrew-uptime");
  const id = "acme/big/big/prod";
  namespace.values.set(
    uptimeEntryKey(id),
    JSON.stringify({
      version: 1,
      repository: "acme/big",
      app: "big",
      environment: "prod",
      hosts: Array.from({ length: count }, (_, i) => ({
        hostname: `site${i}.example.org`,
        healthPath: "/",
      })),
      webhook: "slack",
      secret: uptimeSecretName(id),
    }),
  );
}

it("the connector's and the script's names and limits are the same", () => {
  const { name, namespace, binding, cron, compatibilityDate, maxHostnames } = UPTIME_WORKER;
  expect(UPTIME_RESOURCES).toEqual({
    worker: name,
    namespace,
    binding,
    cron,
    compatibilityDate,
    maxHostnames,
  });
});

describe.skipIf(!findExecutable("git"))("provision with the Cloudflare uptime Worker", () => {
  it("applies the uptime plan by its hash, then the server's report, with no Actions workflow and no GitHub check secrets", async () => {
    const { deps, github, handler, services, account, server, root } = await setup(workerPlan());
    await runProvision(deps, { services });

    const uptime = handler.requests.filter(
      (r) => r.kind === "cloudflare-apply" && r.title.includes("uptime plan"),
    );
    expect(uptime).toHaveLength(1);
    expect(uptime[0]?.details).toContain(`Cloudflare uptime plan hash: ${uptime[0]?.planHash}`);
    expect(account.uptime.namespace("opscrew-uptime")?.values.has(uptimeEntryKey(ID))).toBe(true);
    expect(account.uptime.scripts.get("opscrew-uptime")?.secrets.has(uptimeSecretName(ID))).toBe(
      true,
    );
    // The server reports its own checks: its host plan comes after the Cloudflare plan.
    expect(deps.reporter.text()).not.toContain(UPTIME_ONLY_LINE);
    const kinds = handler.requests.map((r) => r.kind);
    const host = handler.requests.find((r) => r.title.includes("Cloudflare uptime Worker"));
    expect(host?.kind).toBe("host-apply");
    expect(kinds.indexOf("host-apply", kinds.indexOf("cloudflare-apply"))).toBeGreaterThan(-1);
    expect(handler.requests.indexOf(host as ApprovalRequest)).toBeGreaterThan(
      handler.requests.indexOf(uptime[0] as ApprovalRequest),
    );
    expect(server.applies.map((a) => a.plan.steps.map((step) => step.id))).toEqual([
      ["uptime-report"],
    ]);
    const key = await readReportKey(deps.paths, deps.redactor);
    expect(server.applies[0]?.options.secrets).toEqual({ uptimeReportKey: key?.value });

    // No workflow, no check key, no GitHub check secrets.
    expect(existsSync(join(root, ".github/workflows/opscrew-check.yml"))).toBe(false);
    expect(existsSync(join(root, "opscrew/check/check.json"))).toBe(false);
    expect([...github.secrets.keys()].filter((name) => name.startsWith("OPSCREW_CHECK"))).toEqual(
      [],
    );
    // The address was given to the redactor, and is nowhere in what was shown, asked or audited.
    expect(deps.redactor.redact(`posting to ${WEBHOOK_URL}`)).not.toContain(WEBHOOK_URL);
    const seen = JSON.stringify([deps.reporter.lines, deps.audit.entries, handler.requests]);
    expect(seen).not.toContain(WEBHOOK_URL);
    expect(seen).not.toContain(key?.value);
  });

  it("applies the uptime plan for a repository on Forgejo too, under its own name there", async () => {
    const cicd = { provider: "forgejo-actions", registry: "forgejo-registry", branch: "main" };
    const s = await setup(DeployPlanSchema.parse({ ...workerPlan(), cicd }));
    const url = "https://codeberg.org/alice/shop.git";
    await s.git(s.root, "remote", "set-url", "origin", url);
    await s.git(s.root, "remote", "set-url", "--push", "origin", s.bare);
    const services = { ...s.services, github: null, gitPlatform: new FakeGitPlatform().client };
    await runProvision(s.deps, { services });

    const id = "alice/shop/shop/prod";
    expect(s.account.uptime.namespace("opscrew-uptime")?.values.has(uptimeEntryKey(id))).toBe(true);
    expect(s.account.uptime.scripts.get("opscrew-uptime")?.secrets.has(uptimeSecretName(id))).toBe(
      true,
    );
    expect(s.deps.reporter.text()).not.toContain("The scheduled check does NOT run");
  });

  it.each([
    {
      what: "in an Azure DevOps project with a space",
      url: "https://acme@dev.azure.com/acme/My%20Project/_git/web",
      cicd: {
        provider: "azure-pipelines",
        registry: "acr",
        registryHost: "acmeshop.azurecr.io",
        branch: "main",
      },
      id: "acme.2FMy.20Project/web/shop/prod",
      label: "acme/My Project/web (shop, prod)",
    },
    {
      what: "with a space in its name too, over SSH",
      url: "git@ssh.dev.azure.com:v3/acme/My%20Project/My%20Repo",
      cicd: {
        provider: "azure-pipelines",
        registry: "acr",
        registryHost: "acmeshop.azurecr.io",
        branch: "main",
      },
      id: "acme.2FMy.20Project/My.20Repo/shop/prod",
      label: "acme/My Project/My Repo (shop, prod)",
    },
    {
      what: "in a GitLab subgroup",
      url: "git@gitlab.com:group/sub/web.git",
      cicd: { provider: "gitlab-ci", registry: "gitlab-registry", branch: "main" },
      id: "group.2Fsub/web/shop/prod",
      label: "group/sub/web (shop, prod)",
    },
    {
      what: "in a GitLab group with an underscore",
      url: "git@gitlab.com:my_group/web.git",
      cicd: { provider: "gitlab-ci", registry: "gitlab-registry", branch: "main" },
      id: "my_group/web/shop/prod",
      label: "my_group/web (shop, prod)",
    },
  ])("plans, applies and removes the entry of a repository $what", async (c) => {
    const plan = DeployPlanSchema.parse({ ...workerPlan(), cicd: c.cicd });
    const s = await setup(plan);
    await s.git(s.root, "remote", "set-url", "origin", c.url);
    await s.git(s.root, "remote", "set-url", "--push", "origin", s.bare);
    const platform = Object.assign(new FakeGitPlatform(), {
      ensurePipeline: async () => undefined,
      restrictPipelineVariables: async () => undefined,
    });
    const services = { ...s.services, github: null, gitPlatform: platform.client };
    const env = {
      ...s.deps.env,
      OPSCREW_REGISTRY_USER: "acmeshop",
      OPSCREW_REGISTRY_TOKEN: fakeSecret("generic-password", "registry"),
    };
    await runProvision({ ...s.deps, env }, { services });

    const uptime = s.handler.requests.filter((r) => r.title.includes("uptime plan"));
    expect(uptime.map((r) => r.title)).toEqual([
      expect.stringContaining(`Apply the Cloudflare uptime plan for ${c.label} (`),
    ]);
    const values = () => s.account.uptime.namespace("opscrew-uptime")?.values;
    expect(values()?.has(uptimeEntryKey(c.id))).toBe(true);
    const secrets = s.account.uptime.scripts.get("opscrew-uptime")?.secrets;
    expect(secrets?.has(uptimeSecretName(c.id))).toBe(true);
    // The server reports for that same entry.
    expect(s.server.applies).toHaveLength(1);
    expect(JSON.stringify(s.server.applies[0]?.plan)).toContain(c.id);

    // The teardown finds the entry again, with this computer's record gone too.
    await rm(join(s.deps.paths.stateDir, "uptime.json"));
    const step = await planUptimeTeardown(s.deps, plan, {
      services,
      github: {},
      command: "opscrew destroy",
    });
    if (step === undefined) throw new Error("no teardown planned");
    expect(uptimeTeardownNote(step)[0]).toContain(`the uptime check's entry for ${c.label} from`);
    await applyUptimeTeardown(s.deps, plan, step, {
      command: "opscrew destroy",
      phase: "provision",
    });
    expect(s.account.uptime.namespace("opscrew-uptime")).toBeUndefined();
    expect(s.account.uptime.scripts.has("opscrew-uptime")).toBe(false);
  });

  it("--plan-only shows the uptime plan with its hash and changes nothing in Cloudflare", async () => {
    const { deps, handler, services, account } = await setup(workerPlan());
    const planned = await runProvision(deps, { services, planOnly: true });
    // The server's uptime report, once there is a server.
    expect(followingPlans(planned)).toEqual([
      { plan: "the host plan for the uptime report", certain: true },
    ]);
    const hash = /Cloudflare uptime plan ([0-9a-f]{64})\. In a script/.exec(
      deps.reporter.text(),
    )?.[1];
    expect(hash).toBeDefined();
    expect(deps.reporter.text()).toContain(`\`--approve ${hash}\``);
    expect(account.uptime.writes()).toEqual([]);
    expect(handler.requests.map((r) => r.title).join("\n")).not.toContain("uptime plan");
  });

  it("applies the uptime plans from a script approving only their hashes, kept apart from the infrastructure's", async () => {
    const { deps, github, handler, answerWith, services, account, server, scenario } = await setup(
      workerPlan(),
    );
    const plan = workerPlan();
    // Everything else is set up already: the Actions check ran, the server exists.
    const actions = DeployPlanSchema.parse({
      ...plan,
      observability: { check: { enabled: true, webhook: "slack" } },
    });
    await writeArtifact("plan", deps.paths.files.plan, actions);
    await runProvision(deps, { services });
    // Its deploy-setup pull request is still open, so the next runs add to it.
    github.openPulls.set(DEPLOY_SETUP_BRANCH, {
      number: 7,
      url: "https://github.com/acme/shop/pull/7",
    });
    await writeArtifact("plan", deps.paths.files.plan, {
      ...(await readArtifact("plan", deps.paths.files.plan)),
      observability: plan.observability,
    });
    scenario.changes = [];
    const shown = await runProvision(deps, { services, planOnly: true });
    // This server never says whether it has servers on demand.
    expect(followingPlans(shown)).toEqual([
      {
        plan: "the deletion of the servers on demand",
        certain: false,
        when: "if there are any; it couldn't be checked",
      },
    ]);
    expect(shown.uptimePlanHash).toMatch(/^[0-9a-f]{64}$/);
    expect(deps.reporter.text()).toContain(`Cloudflare uptime plan ${shown.uptimePlanHash}.`);

    // The server's uptime report has a host plan of its own, shown with its hash.
    const report = /uptime-report plan ([0-9a-f]{64}). In a script/.exec(deps.reporter.text())?.[1];
    expect(report).toBeDefined();
    expect(server.applies).toEqual([]);

    // A script: only the uptime plans' hashes, nothing else bound to a hash is approved.
    const hash = shown.uptimePlanHash as string;
    const hashes = [hash, report as string];
    handler.requests.length = 0;
    deps.interactive = false;
    answerWith((r) =>
      r.planHash === undefined ? r.allowDestroy !== true : hashes.includes(r.planHash),
    );
    await runProvision(deps, { services, approveHashes: hashes });
    expect(handler.requests.find((r) => r.title.includes("uptime plan"))?.planHash).toBe(hash);
    expect(account.uptime.namespace("opscrew-uptime")?.values.has(uptimeEntryKey(ID))).toBe(true);
    expect(server.applies.map((a) => a.options.approvedHash)).toEqual([report]);
  });

  it("stops before any server is created when the account has no workers.dev subdomain", async () => {
    const { deps, handler, services, account, engines } = await setup(workerPlan());
    account.uptime.subdomain = undefined;
    await expect(runProvision(deps, { services })).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("Your Cloudflare account has no workers.dev subdomain yet"),
      hint: expect.stringContaining("Open Workers & Pages in Cloudflare's dashboard once"),
    });
    expect(engines.flatMap((engine) => engine.applied)).toEqual([]);
    expect(handler.requests.map((r) => r.kind)).not.toContain("iac-apply");
    expect(account.uptime.writes()).toEqual([]);
  });

  it("refuses a 41st hostname in the account before any server is created", async () => {
    const { deps, handler, services, account, engines } = await setup(workerPlan());
    otherHostnames(account, 40);
    await expect(runProvision(deps, { services })).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("at most 40 hostnames"),
    });
    expect(engines.flatMap((engine) => engine.applied)).toEqual([]);
    expect(handler.requests.map((r) => r.kind)).not.toContain("iac-apply");
    expect(account.uptime.writes()).toEqual([]);
  });

  it("refuses the Worker without the repository's webhook before any change", async () => {
    const { deps, handler, services, account } = await setup(workerPlan(false));
    await expect(runProvision(deps, { services })).rejects.toMatchObject({
      code: "ARTIFACT_INVALID",
      file: "opscrew/plan.yaml",
    });
    expect(handler.requests).toEqual([]);
    expect(account.uptime.calls).toEqual([]);
  });
});
