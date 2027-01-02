import { spawnSync } from "node:child_process";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { rootCertificates } from "node:tls";
import {
  FakeGitHub,
  FakeK8sCluster,
  rollbackGitHub,
  TEST_K8S_IMAGE,
  TEST_K8S_IMAGE_CI,
  TEST_K8S_IMAGE_PREV,
  testClusterConnection,
  testKubernetesPlan,
} from "@opscrew/agents/testing";
import { OPSCREW_CI_FIELD_MANAGER } from "@opscrew/connector-kubernetes";
import { resolveProjectPaths } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import {
  K8S_CLI_PACKAGE_SPEC,
  renderKubernetesGitLabPipeline,
  renderKubernetesWorkflow,
  renderSnapshotJob,
} from "@opscrew/iac-templates";
import { DeployPlanSchema, readArtifact, writeArtifact } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { parseAllDocuments, parse as parseYaml } from "yaml";
import { withServices } from "../deps";
import {
  git,
  projectContext,
  run,
  type TempProject,
  tempProject,
} from "../ui/__fixtures__/harness";

const TEST_VALUE_KEY = new Uint8Array(32).fill(0x55);

let project: TempProject | undefined;
afterEach(async () => {
  await project?.cleanup();
  project = undefined;
});

/** The project as a repository on GitHub (pushes go to a folder) whose Dockerfile names its user. */
async function onGitHub(temp: TempProject): Promise<void> {
  const bare = path.join(temp.dir, "remote.git");
  await git(temp.env, temp.root, "init", "--bare", bare);
  await git(temp.env, temp.root, "init", "-b", "main");
  await git(temp.env, temp.root, "remote", "add", "origin", "https://github.com/acme/shop.git");
  await git(temp.env, temp.root, "remote", "set-url", "--push", "origin", bare);
  await writeFile(path.join(temp.root, "Dockerfile"), "FROM node:24-alpine\nUSER node\n");
  await writeFile(path.join(temp.root, ".gitignore"), ".opscrew/\n");
  await git(temp.env, temp.root, "add", "--all");
  await git(temp.env, temp.root, "commit", "-m", "init");
}

async function setupKubernetesProject(options?: {
  cluster?: FakeK8sCluster;
  envFile?: Record<string, string>;
  plan?: Parameters<typeof testKubernetesPlan>[0];
}) {
  project = await tempProject();
  const cluster = options?.cluster ?? new FakeK8sCluster({ namespace: "shop-prod" });
  const env: Record<string, string | undefined> = { ...project.env };
  if (options?.envFile !== undefined) {
    const envPath = path.join(project.root, ".opscrew-test.env");
    const lines = Object.entries(options.envFile).map(([k, v]) => `${k}=${v}`);
    await writeFile(envPath, `${lines.join("\n")}\n`, "utf8");
    env.OPSCREW_APP_ENV_FILE = envPath;
  }
  const paths = resolveProjectPaths(project.root, { env });
  const plan = testKubernetesPlan({
    namespace: "shop-prod",
    deployed: true,
    ...options?.plan,
  });
  await onGitHub(project);
  await writeArtifact("plan", paths.files.plan, plan);
  return { project, cluster, plan, env, paths };
}

function makeCtx(
  temp: TempProject,
  env: Record<string, string | undefined>,
  cluster: FakeK8sCluster,
  extra?: { image?: string | null; github?: FakeGitHub },
) {
  const ctx = projectContext({ ...temp, env });
  const k8s = {
    client: cluster.createClient(),
    connection: testClusterConnection(cluster),
    ...(extra?.image === null ? {} : { image: extra?.image ?? TEST_K8S_IMAGE }),
    randomBytes: () => TEST_VALUE_KEY,
    wait: {
      intervalMs: 1,
      timeoutMs: 5_000,
      sleep: () => new Promise<void>((resolve) => setImmediate(resolve)),
    },
  };
  const github = extra?.github ?? new FakeGitHub();
  withServices(ctx, {
    provision: { kubernetes: k8s, github },
    logs: { kubernetes: k8s },
    rollback: { kubernetes: k8s, github: rollbackGitHub(github), sleep: async () => undefined },
    destroy: { kubernetes: k8s, github },
  });
  return ctx;
}

/** The hold of a restore that goes on. */
const HOLD = {
  apiVersion: "v1",
  kind: "ConfigMap",
  metadata: {
    name: "shop-hold",
    namespace: "shop-prod",
    labels: {
      "app.kubernetes.io/managed-by": "opscrew",
      "opscrew.dev/app": "shop",
      "opscrew.dev/env": "prod",
      "opscrew.dev/component": "hold",
    },
  },
  data: { held: "restore" },
};

describe("Kubernetes CLI commands (T11112)", () => {
  it("routes provision --plan-only and --approve <hash>, then status, logs, drift, rollback, rotate, and destroy", async () => {
    const secretVal = fakeSecret("stripe-live-key", "k8s-cli");
    const cluster = new FakeK8sCluster({
      namespace: "shop-prod",
      podLogs: {
        "shop-web-pod-1": {
          current: `2026-10-11T11:00:00Z boot ok key=${secretVal}\n`,
          previous: "2026-10-11T10:59:00Z previous crash line\n",
        },
      },
    });
    const { project: temp, env } = await setupKubernetesProject({
      cluster,
      envFile: { STRIPE_KEY: secretVal },
    });

    // 1. provision --plan-only --yes writes opscrew/k8s/*.yaml and prints the k8s plan hash without applying
    const planCtx = makeCtx(temp, env, cluster, { image: TEST_K8S_IMAGE_PREV });
    expect(
      await run(planCtx, "provision", "--plan-only", "--public-image", "--yes"),
      planCtx.errors,
    ).toBe(0);
    const hashMatch = planCtx.output.match(/--approve ([0-9a-f]{64})/);
    expect(hashMatch?.[1], planCtx.output).toMatch(/^[0-9a-f]{64}$/);
    expect(cluster.get("apps/v1", "Deployment", "shop-web")).toBeUndefined();

    // 2. provision --approve <hash> --yes applies under k8s-apply
    const github = new FakeGitHub();
    const applyCtx = makeCtx(temp, env, cluster, { image: TEST_K8S_IMAGE_PREV, github });
    expect(
      await run(
        applyCtx,
        "provision",
        "--approve",
        hashMatch?.[1] ?? "",
        "--public-image",
        "--yes",
      ),
      applyCtx.errors,
    ).toBe(0);
    expect(applyCtx.output).toContain("Applied the Kubernetes plan");
    expect(cluster.get("apps/v1", "Deployment", "shop-web")).toBeDefined();

    // 3. status (text + json) and status --ip refusal
    const statusCtx = makeCtx(temp, env, cluster);
    expect(await run(statusCtx, "status"), statusCtx.errors).toBe(0);
    expect(statusCtx.output).toContain("shop-web");

    const statusJsonCtx = makeCtx(temp, env, cluster);
    expect(await run(statusJsonCtx, "status", "--json"), statusJsonCtx.errors).toBe(0);
    const parsedStatus = JSON.parse(statusJsonCtx.output) as {
      kubernetes?: { namespace: string; deployments: Array<{ name: string }> };
    };
    expect(parsedStatus.kubernetes?.namespace).toBe("shop-prod");
    expect(parsedStatus.kubernetes?.deployments.some((d) => d.name === "shop-web")).toBe(true);

    const ipCtx = makeCtx(temp, env, cluster);
    expect(await run(ipCtx, "status", "--ip")).toBe(1);
    expect(ipCtx.errors).toContain("Kubernetes cluster");

    // 4. logs and logs --previous (with secret redaction)
    cluster.put({
      apiVersion: "v1",
      kind: "Pod",
      metadata: {
        name: "shop-web-pod-1",
        namespace: "shop-prod",
        labels: {
          "app.kubernetes.io/managed-by": "opscrew",
          "opscrew.dev/app": "shop",
          "opscrew.dev/env": "prod",
          "opscrew.dev/component": "web",
        },
      },
      status: {
        phase: "Running",
        containerStatuses: [{ name: "web", ready: true, restartCount: 1 }],
      },
    });
    const logsCtx = makeCtx(temp, env, cluster);
    expect(await run(logsCtx, "logs"), logsCtx.errors).toBe(0);
    expect(logsCtx.output).toContain("boot ok");

    const prevLogsCtx = makeCtx(temp, env, cluster);
    expect(await run(prevLogsCtx, "logs", "--previous"), prevLogsCtx.errors).toBe(0);
    expect(prevLogsCtx.output).toContain("previous crash line");

    // 5. drift is clean even after CI deploys a newer image under fieldManager=opscrew-ci
    cluster.simulateCiImageDeploy("shop-web", "web", TEST_K8S_IMAGE_CI);
    const driftCtx = makeCtx(temp, env, cluster, { image: TEST_K8S_IMAGE_PREV });
    expect(await run(driftCtx, "drift"), driftCtx.errors).toBe(0);
    expect(driftCtx.output).toContain("matches");

    // 6. rollback --list and rollback --to <prev> (--plan-only then --approve)
    const listCtx = makeCtx(temp, env, cluster);
    expect(await run(listCtx, "rollback", "--list"), listCtx.errors).toBe(0);
    expect(listCtx.output).toContain(TEST_K8S_IMAGE_CI.slice(0, 28));

    const rbPlanCtx = makeCtx(temp, env, cluster);
    expect(
      await run(rbPlanCtx, "rollback", "--to", TEST_K8S_IMAGE_PREV, "--plan-only"),
      rbPlanCtx.errors,
    ).toBe(0);
    const rbHash = rbPlanCtx.output.match(/([0-9a-f]{64})/)?.[1];
    expect(rbHash).toMatch(/^[0-9a-f]{64}$/);

    const rbApplyCtx = makeCtx(temp, env, cluster);
    expect(
      await run(rbApplyCtx, "rollback", "--to", TEST_K8S_IMAGE_PREV, "--approve", rbHash ?? ""),
      rbApplyCtx.errors,
    ).toBe(0);

    // 7. rotate listing + rotate app (--plan-only then --approve)
    const rotListCtx = makeCtx(temp, env, cluster);
    expect(await run(rotListCtx, "rotate"), rotListCtx.errors).toBe(0);
    expect(rotListCtx.output).toContain("app");

    const newSecret = fakeSecret("stripe-live-key", "k8s-cli-rotated");
    await writeFile(path.join(temp.root, ".opscrew-test.env"), `STRIPE_KEY=${newSecret}\n`, "utf8");
    const rotPlanCtx = makeCtx(temp, env, cluster);
    expect(await run(rotPlanCtx, "rotate", "app", "--plan-only"), rotPlanCtx.errors).toBe(0);
    const rotHash = rotPlanCtx.output.match(/([0-9a-f]{64})/)?.[1];
    expect(rotHash).toMatch(/^[0-9a-f]{64}$/);

    // The pull request of the provision above is still open.
    github.openPull = { number: 7, url: "https://github.com/acme/shop/pull/7" };
    const rotApplyCtx = makeCtx(temp, env, cluster, { github });
    expect(
      await run(rotApplyCtx, "rotate", "app", "--approve", rotHash ?? ""),
      rotApplyCtx.errors,
    ).toBe(0);
    expect(rotApplyCtx.output).toContain("Rotated");
    expect(rotApplyCtx.output).not.toContain(newSecret);

    // 8. destroy --undo-host refused, destroy --plan-only works, destroy --confirm shop deletes labeled workloads only
    const badDestroyCtx = makeCtx(temp, env, cluster);
    expect(await run(badDestroyCtx, "destroy", "--undo-host")).toBe(2);
    expect(badDestroyCtx.errors).toContain("--undo-host");
    expect(badDestroyCtx.errors).toContain("--delete-data");

    const destroyPlanCtx = makeCtx(temp, env, cluster);
    expect(await run(destroyPlanCtx, "destroy", "--plan-only"), destroyPlanCtx.errors).toBe(0);
    expect(destroyPlanCtx.output).toContain("shop-prod");
    expect(cluster.get("apps/v1", "Deployment", "shop-web")).toBeDefined();

    const destroyCtx = makeCtx(temp, env, cluster);
    expect(
      await run(destroyCtx, "destroy", "--delete-data", "--confirm", "shop"),
      destroyCtx.errors,
    ).toBe(0);
    expect(destroyCtx.output).toContain("Applied Kubernetes teardown plan");
    expect(destroyCtx.output).toContain(
      "kubectl -n shop-prod delete rolebinding,role,serviceaccount opscrew-deployer",
    );
    expect(cluster.get("apps/v1", "Deployment", "shop-web")).toBeUndefined();
  });

  it("rotates a database's password by its name, apart from the app's own secrets", async () => {
    const {
      project: temp,
      env,
      cluster,
    } = await setupKubernetesProject({
      plan: {
        database: { sizeGb: 10 },
        env: [
          { name: "SESSION_SECRET", secret: true, source: "generated" },
          { name: "DATABASE_URL", secret: true, source: "derived" },
        ],
      },
    });
    const hashIn = (text: string) => text.match(/([0-9a-f]{64})/)?.[1] ?? "";
    const database = () => cluster.get("v1", "Secret", "shop-db-db")?.data;
    const github = new FakeGitHub();
    const planned = makeCtx(temp, env, cluster);
    const provision = ["provision", "--public-image", "--yes"];
    expect(await run(planned, ...provision, "--plan-only"), planned.errors).toBe(0);
    const approve = planned.output.match(/--approve ([0-9a-f]{64})/)?.[1] ?? "";
    const made = makeCtx(temp, env, cluster, { github });
    expect(await run(made, ...provision, "--approve", approve), made.errors).toBe(0);
    github.openPull = { number: 7, url: "https://github.com/acme/shop/pull/7" };

    const list = makeCtx(temp, env, cluster);
    expect(await run(list, "rotate"), list.errors).toBe(0);
    expect(list.output).toContain("A Job in the cluster gives PostgreSQL its new passwords");

    const before = database();
    const look = makeCtx(temp, env, cluster);
    expect(await run(look, "rotate", "db", "--plan-only"), look.errors).toBe(0);
    expect(database()).toEqual(before);
    const turn = makeCtx(temp, env, cluster, { github });
    const hash = hashIn(look.output);
    expect(await run(turn, "rotate", "db", "--approve", hash, "--yes"), turn.errors).toBe(0);
    // As for a server: the rotation's record and the recovery copy go to the repository.
    expect(turn.output.match(/Pull request: /g)).toHaveLength(1);
    expect(database()).not.toEqual(before);
    expect(Object.keys(database() as object)).toEqual(Object.keys(before as object));
    for (const value of Object.values(database() as Record<string, string>)) {
      expect(turn.output).not.toContain(Buffer.from(value, "base64").toString());
    }

    for (const [args, says] of [
      [["db", "--undo"], "nothing to undo"],
      [["app", "--undo"], "have no undo on a Kubernetes cluster"],
      [["db", "app", "--plan-only"], "change in two plans"],
      [["SESSION_SECRET"], "rotate together"],
      [["cache"], "no database of shop"],
    ] as const) {
      const refused = makeCtx(temp, env, cluster);
      expect(await run(refused, "rotate", ...args), args.join(" ")).not.toBe(0);
      expect(refused.errors).toContain(says);
    }
  });

  it("goes from the interview to a deployment and its removal (T11115)", async () => {
    project = await tempProject("nextjs-postgres");
    const login = fakeSecret("generic-password", "k8s-cli-login");
    const database = `postgresql://shop:${fakeSecret("generic-password", "k8s-cli-db")}@db.example.com:5432/shop`;
    const kubeconfig = path.join(project.dir, "kubeconfig");
    await writeFile(
      kubeconfig,
      JSON.stringify({
        apiVersion: "v1",
        kind: "Config",
        "current-context": "home",
        clusters: [{ name: "home", cluster: { server: "https://k3s.example.com:6443" } }],
        contexts: [{ name: "home", context: { cluster: "home", user: "home" } }],
        users: [{ name: "home", user: { token: login } }],
      }),
    );
    const values = path.join(project.dir, "production.env");
    await writeFile(values, `DATABASE_URL=${database}\n`);
    const answers = path.join(project.dir, "answers.yaml");
    await writeFile(
      answers,
      [
        "provider: kubernetes",
        "expectedMonthlyUsers: <1k",
        "uptime: standard",
        "dataCriticality: important",
        "domain: shop.example.com",
        "dnsProvider: other",
        "kubernetes.context: home",
        "kubernetes.namespace: shop-prod",
        "kubernetes.clusterKind: k3s",
        "kubernetes.ingressClassName: traefik",
      ].join("\n"),
    );
    const env = { ...project.env, KUBECONFIG: kubeconfig, OPSCREW_APP_ENV_FILE: values };
    const cluster = new FakeK8sCluster({ namespace: "shop-prod" });
    const temp = project;
    await onGitHub(temp);
    const github = new FakeGitHub();
    const step = async (...args: string[]) => {
      // No image is given: the workflow of the pull request builds the first one.
      const ctx = makeCtx(temp, env, cluster, { image: null, github });
      expect(await run(ctx, ...args), `${args.join(" ")}: ${ctx.errors}`).toBe(0);
      expect(ctx.output + ctx.errors).not.toContain(login);
      expect(ctx.output + ctx.errors).not.toContain(database);
      return ctx.output;
    };

    expect(await step("analyze", "--no-ai")).toBeDefined();
    const asked = await step("interview", "--answers", answers);
    expect(asked).toContain("Runs in: your Kubernetes cluster");
    expect(asked).toContain("you already run the cluster");

    const designed = await step("design");
    expect(designed).toContain("no server cost (you already run this Kubernetes cluster)");
    expect(designed).toContain("kubectl apply -f opscrew/k8s/bootstrap-rbac.yaml");
    expect(cluster.objects.size).toBe(0);
    const paths = resolveProjectPaths(temp.root, { env });
    const plan = await readArtifact("plan", paths.files.plan);
    expect(plan.target).toMatchObject({ provider: "kubernetes", namespace: "shop-prod" });
    const name = plan.app.name;

    const planned = await step("provision", "--plan-only", "--public-image", "--yes");
    const hash = planned.match(/--approve ([0-9a-f]{64})/)?.[1] ?? "";
    expect(cluster.objects.size).toBe(0);
    const applied = await step("provision", "--approve", hash, "--public-image", "--yes");
    // The pull request with the workflow is open, and no `--image` was asked for.
    expect(applied).toContain("https://github.com/acme/shop/pull/7");
    expect(github.pulls).toHaveLength(1);
    expect(planned).toContain("no release command runs");
    expect(cluster.get("apps/v1", "Deployment", `${name}-web`)).toBeDefined();
    expect(await step("status")).toContain(`${name}-web`);

    // While it runs there, no other namespace and no server is taken.
    await writeFile(
      answers,
      (await readFile(answers, "utf8")).replace("namespace: shop-prod", "namespace: other"),
    );
    const moved = makeCtx(temp, env, cluster);
    expect(await run(moved, "interview", "--answers", answers)).toBe(1);
    expect(moved.errors).toContain("opscrew destroy");

    await step("destroy", "--confirm", name);
    expect(cluster.get("apps/v1", "Deployment", `${name}-web`)).toBeUndefined();
    await step("interview", "--answers", answers);
  });

  it("starts the cron jobs with the first image, never one the user suspended", async () => {
    project = await tempProject();
    const cluster = new FakeK8sCluster({ namespace: "shop-prod" });
    const base = testKubernetesPlan({ namespace: "shop-prod" });
    const cron = (name: string, run: { command: string } | { route: string }) => ({
      name,
      schedule: "0 3 * * *",
      enabled: true,
      ...run,
    });
    const plan = DeployPlanSchema.parse({
      ...base,
      app: {
        ...base.app,
        env: [{ name: "CRON_SECRET", secret: true, source: "generated" }],
      },
      processes: {
        workers: [],
        cron: [cron("report", { command: "node report.js" }), cron("tick", { route: "/tick" })],
      },
    });
    const { env } = project;
    await onGitHub(project);
    await writeArtifact("plan", resolveProjectPaths(project.root, { env }).files.plan, plan);
    const temp = project;
    const provision = async (...args: string[]) => {
      const ctx = makeCtx(temp, env, cluster, { image: null });
      expect(await run(ctx, "provision", "--public-image", "--yes", ...args), ctx.errors).toBe(0);
      return ctx.output;
    };
    const hash = (await provision("--plan-only")).match(/--approve ([0-9a-f]{64})/)?.[1] ?? "";
    await provision("--approve", hash);
    const suspended = (name: string) =>
      (cluster.get("batch/v1", "CronJob", name)?.spec as { suspend?: boolean } | undefined)
        ?.suspend;
    expect([suspended("shop-cron-report"), suspended("shop-cron-tick")]).toEqual([true, true]);

    const deploy = async () => {
      const ctx = makeCtx(temp, env, cluster);
      const flags = ["--namespace", "shop-prod", "--app", "shop", "--env", "prod"];
      const workloads = "Deployment/shop-web=web,CronJob/shop-cron-report=report";
      const image = ["--image", TEST_K8S_IMAGE_CI, "--force-image-only"];
      const code = await run(ctx, "k8s", "ci-deploy", ...flags, ...image, "--workloads", workloads);
      expect(code, ctx.errors).toBe(0);
    };
    await deploy();
    expect([suspended("shop-cron-report"), suspended("shop-cron-tick")]).toEqual([false, false]);

    // `kubectl patch` makes the suspension the user's.
    const tick = cluster.get("batch/v1", "CronJob", "shop-cron-tick");
    if (tick === undefined) throw new Error("no cron job");
    const owned = { "f:spec": { "f:suspend": {} } };
    cluster.put({
      ...tick,
      metadata: {
        ...tick.metadata,
        managedFields: [{ manager: "kubectl-patch", operation: "Update", fieldsV1: owned }],
      },
      spec: { ...(tick.spec as object), suspend: true },
    });
    await deploy();
    expect(suspended("shop-cron-tick")).toBe(true);
  });

  it.each([
    ["GitHub", "k8s", "ci-deploy"],
    ["GitLab", "k8s", "ci-deploy"],
    ["GitHub", "k8s", "check"],
  ] as const)("logs in to EKS with %s's own token of the job: %s %s", async (host, ...command) => {
    const { project: temp, env, cluster } = await setupKubernetesProject();
    cluster.put({
      apiVersion: "batch/v1",
      kind: "CronJob",
      metadata: {
        name: "shop-cron-report",
        namespace: "shop-prod",
        labels: {
          "app.kubernetes.io/managed-by": "opscrew",
          "opscrew.dev/app": "shop",
          "opscrew.dev/env": "prod",
        },
      },
      spec: {
        jobTemplate: {
          spec: {
            template: { spec: { containers: [{ name: "report", image: TEST_K8S_IMAGE_PREV }] } },
          },
        },
      },
    });
    const job = fakeSecret("generic-password", "job token");
    const session = fakeSecret("generic-password", "sts session");
    const asked: { url: string; body: string }[] = [];
    const ctx = projectContext({
      ...temp,
      env: {
        ...env,
        OPSCREW_K8S_SERVER: cluster.clusterServer,
        OPSCREW_K8S_CA_DATA: rootCertificates[0],
        OPSCREW_AWS_DEPLOY_ROLE_ARN: "arn:aws:iam::123456789012:role/shop-deploy",
        OPSCREW_AWS_REGION: "eu-central-1",
        OPSCREW_EKS_CLUSTER_NAME: "shop",
        ...(host === "GitLab"
          ? { OPSCREW_OIDC_TOKEN: job }
          : {
              OPSCREW_OIDC_AUDIENCE: "sts.amazonaws.com",
              ACTIONS_ID_TOKEN_REQUEST_URL: "https://actions.example.com/token?api-version=2",
              ACTIONS_ID_TOKEN_REQUEST_TOKEN: fakeSecret("generic-password", "request"),
            }),
      },
    });
    withServices(ctx, {
      provision: {
        kubernetes: { transport: cluster.createTransport(), wait: { sleep: async () => {} } },
      },
      fetch: async (url, init) => {
        asked.push({ url: String(url), body: String(init?.body ?? "") });
        const { hostname } = new URL(String(url));
        if (hostname === "actions.example.com") return Response.json({ value: job });
        const Credentials = {
          AccessKeyId: "ACCESS",
          SecretAccessKey: fakeSecret("generic-password", "sts secret"),
          SessionToken: session,
        };
        return Response.json({
          AssumeRoleWithWebIdentityResponse: { AssumeRoleWithWebIdentityResult: { Credentials } },
        });
      },
    });
    const flags = ["--namespace", "shop-prod", "--app", "shop", "--env", "prod", "--login", "eks"];
    const deploy = [
      ...["--image", TEST_K8S_IMAGE_CI, "--force-image-only"],
      ...["--workloads", "CronJob/shop-cron-report=report"],
    ];
    const code = await run(ctx, ...command, ...flags, ...(command[1] === "check" ? [] : deploy));
    expect(code, ctx.errors).toBe(0);
    if (host === "GitHub") {
      expect(new URL(asked[0]?.url ?? "").searchParams.get("audience")).toBe("sts.amazonaws.com");
    }
    const sts = asked.at(-1);
    expect(asked).toHaveLength(host === "GitHub" ? 2 : 1);
    expect(sts?.url).toBe("https://sts.eu-central-1.amazonaws.com/");
    expect(new URLSearchParams(sts?.body).get("WebIdentityToken")).toBe(job);
    expect(ctx.output + ctx.errors).not.toContain(job);
    expect(ctx.output + ctx.errors).not.toContain(session);
  });

  it("logs in again after the release command, before it changes an image", async () => {
    const { project: temp, env, cluster, paths } = await setupKubernetesProject();
    const plan = testKubernetesPlan({
      namespace: "shop-prod",
      releaseCommand: "npx prisma migrate deploy",
      deployed: true,
    });
    await writeArtifact("plan", paths.files.plan, plan);
    const provision = async (...args: string[]) => {
      const ctx = makeCtx(temp, env, cluster, { image: TEST_K8S_IMAGE_PREV });
      expect(await run(ctx, "provision", ...args, "--public-image", "--yes"), ctx.errors).toBe(0);
      return ctx.output;
    };
    const hash = (await provision("--plan-only")).match(/--approve ([0-9a-f]{64})/)?.[1] ?? "";
    await provision("--approve", hash);

    const jobName = `shop-release-${TEST_K8S_IMAGE_CI.split("sha256:")[1]?.slice(0, 12)}`;
    const patched = cluster.patchCalls.length;
    /** Per login: whether the release command had run, and how many images had changed. */
    const logins: { released: boolean; patches: number }[] = [];
    const ctx = projectContext({
      ...temp,
      env: {
        ...env,
        OPSCREW_K8S_SERVER: cluster.clusterServer,
        OPSCREW_K8S_CA_DATA: rootCertificates[0],
        OPSCREW_AZURE_CLIENT_ID: "11111111-1111-4111-8111-111111111111",
        OPSCREW_AZURE_TENANT_ID: "22222222-2222-4222-8222-222222222222",
        OPSCREW_OIDC_TOKEN: fakeSecret("generic-password", "job token"),
      },
    });
    withServices(ctx, {
      provision: {
        kubernetes: { transport: cluster.createTransport(), wait: { sleep: async () => {} } },
      },
      fetch: async () => {
        logins.push({
          released: cluster.get("batch/v1", "Job", jobName) !== undefined,
          patches: cluster.patchCalls.length - patched,
        });
        return Response.json({ access_token: fakeSecret("generic-password", "aks token") });
      },
    });
    const code = await run(
      ctx,
      ...["k8s", "ci-deploy", "--namespace", "shop-prod", "--app", "shop", "--env", "prod"],
      ...["--image", TEST_K8S_IMAGE_CI, "--force-image-only", "--login", "aks"],
      ...[
        "--workloads",
        "Deployment/shop-web=web",
        "--release-job",
        "opscrew/k8s/release-job.yaml",
      ],
    );
    expect(code, ctx.errors).toBe(0);
    expect(logins).toEqual([
      { released: false, patches: 0 },
      { released: true, patches: 0 },
    ]);
    expect(cluster.patchCalls.length).toBeGreaterThan(patched);
  });

  it.each(["Complete", "Failed"] as const)(
    "takes the snapshot before the release, and stops there when it fails (%s)",
    async (releaseJobOutcome) => {
      const about = {
        id: "20261106T190000Z",
        kind: "release",
        taken: "2026-11-06T19:00:00Z",
        version: TEST_K8S_IMAGE.split("@")[1],
        services: [{ name: "db", kind: "postgres", file: "db.dump", size: 7 }],
      };
      const cluster = new FakeK8sCluster({
        namespace: "shop-prod",
        releaseJobOutcome,
        releaseJobLogs:
          releaseJobOutcome === "Complete"
            ? `opscrew-snapshot ${JSON.stringify(about)}\n`
            : "OpsCrew: the dump of db failed; the reason is above.\n",
      });
      const { project: temp, env } = await setupKubernetesProject({ cluster });
      const provisioned = makeCtx(temp, env, cluster);
      const plan = DeployPlanSchema.parse({
        ...testKubernetesPlan({ namespace: "shop-prod", database: { sizeGb: 1 } }),
        snapshots: { offsite: { provider: "hetzner", bucket: "shop-backups", region: "fsn1" } },
      });
      const hash = async () => {
        const ctx = makeCtx(temp, env, cluster);
        expect(await run(ctx, "provision", "--plan-only", "--public-image", "--yes")).toBe(0);
        return ctx.output.match(/--approve ([0-9a-f]{64})/)?.[1] ?? "";
      };
      expect(
        await run(provisioned, "provision", "--approve", await hash(), "--public-image", "--yes"),
        provisioned.errors,
      ).toBe(0);
      await writeFile(
        path.join(temp.root, "snapshot-job.yaml"),
        JSON.stringify(renderSnapshotJob(plan, "release")),
      );
      const deploy = async (mode: string, image: string, ...more: string[]) => {
        const ctx = makeCtx(temp, env, cluster);
        const code = await run(
          ctx,
          ...["k8s", "ci-deploy", "--namespace", "shop-prod", "--app", "shop", "--env", "prod"],
          ...["--image", image, "--mode", mode, "--force-image-only"],
          ...["--workloads", "Deployment/shop-web=web", "--snapshot-job", "snapshot-job.yaml"],
          ...more,
        );
        return { code, text: `${ctx.output}${ctx.errors}` };
      };
      const jobs = () => [...cluster.objects.values()].filter(({ kind }) => kind === "Job");
      const patched = cluster.patchCalls.length;
      // Nothing to copy for an image that runs already, nor on a rollback.
      expect((await deploy("deploy", TEST_K8S_IMAGE)).code).toBe(0);
      expect((await deploy("rollback", TEST_K8S_IMAGE)).code).toBe(0);
      expect(jobs()).toEqual([]);
      const before = cluster.patchCalls.length;
      expect(before).toBeGreaterThan(patched);

      const { code, text } = await deploy("deploy", TEST_K8S_IMAGE_CI);
      expect(jobs().map(({ metadata }) => metadata.name)).toEqual([
        `shop-snapshot-${"3".repeat(12)}`,
      ]);
      if (releaseJobOutcome === "Complete") {
        expect(code, text).toBe(0);
        expect(text).toContain("Took the snapshot 20261106T190000Z before the release.");
        expect(cluster.patchCalls.length).toBeGreaterThan(before);

        // A restore that began while the snapshot was taken: its data gets no release command.
        const open = cluster.createTransport.bind(cluster);
        cluster.createTransport = () => {
          const transport = open();
          return {
            ...transport,
            request: async (req) => {
              if (req.method === "POST" && req.path.endsWith("/jobs")) cluster.put(HOLD);
              return transport.request(req);
            },
          };
        };
        const ran = jobs().length;
        const patches = cluster.patchCalls.length;
        const release = ["--release-job", "snapshot-job.yaml"];
        const held = await deploy("deploy", TEST_K8S_IMAGE_PREV, ...release);
        expect(held.code).toBe(1);
        expect(held.text).toContain("so nothing was deployed");
        expect(jobs()).toHaveLength(ran + 1);
        expect(cluster.patchCalls.length).toBe(patches);
      } else {
        expect(code).toBe(2);
        expect(text).toContain("the dump of db failed");
        expect(text).toContain("set deploy.snapshots to false");
        expect(cluster.patchCalls.length).toBe(before);
      }
    },
  );

  it("deploys nothing while a restore holds the app, and says how that ends", async () => {
    const { project: temp, env, cluster } = await setupKubernetesProject();
    cluster.put(HOLD);
    for (const mode of ["deploy", "rollback"]) {
      const ctx = makeCtx(temp, env, cluster);
      const code = await run(
        ctx,
        ...["k8s", "ci-deploy", "--namespace", "shop-prod", "--app", "shop", "--env", "prod"],
        ...["--image", TEST_K8S_IMAGE_CI, "--mode", mode, "--force-image-only"],
        ...["--workloads", "Deployment/shop-web=web"],
        ...["--release-job", "opscrew/k8s/release-job.yaml"],
      );
      expect(code).toBe(1);
      expect(ctx.errors).toContain("so nothing was deployed");
      expect(ctx.errors).toContain("opscrew restore --undo");
    }
    expect(cluster.patchCalls).toEqual([]);
    expect([...cluster.objects.values()].map(({ kind }) => kind)).toEqual(["ConfigMap"]);
  });

  it("runs no release command and changes no image while a workload isn't the app's own", async () => {
    const { project: temp, env, cluster } = await setupKubernetesProject();
    const theirs = {
      apiVersion: "apps/v1",
      kind: "Deployment",
      metadata: { name: "shop-web", namespace: "shop-prod" },
      spec: { template: { spec: { containers: [{ name: "web", image: "nginx" }] } } },
    };
    cluster.put(theirs);
    const ctx = makeCtx(temp, env, cluster);
    const code = await run(
      ctx,
      ...["k8s", "ci-deploy", "--namespace", "shop-prod", "--app", "shop", "--env", "prod"],
      ...["--image", TEST_K8S_IMAGE_CI, "--force-image-only"],
      ...[
        "--workloads",
        "Deployment/shop-web=web",
        "--release-job",
        "opscrew/k8s/release-job.yaml",
      ],
    );
    expect(code).toBe(1);
    expect(ctx.errors).toContain('Deployment/shop-web in namespace "shop-prod" is there already');
    expect(cluster.patchCalls).toEqual([]);
    expect([...cluster.objects.values()]).toEqual([theirs]);
  });

  it("reads the pods for the scheduled check with the workflow's own login", async () => {
    const { project: temp, env, cluster } = await setupKubernetesProject();
    const check = async (...more: string[]) => {
      const ctx = makeCtx(temp, env, cluster);
      const flags = ["--namespace", "shop-prod", "--app", "shop", "--env", "prod", ...more];
      expect(await run(ctx, "k8s", "check", ...flags, "--out", "pods.json"), ctx.errors).toBe(0);
      return JSON.parse(await readFile(path.join(temp.root, "pods.json"), "utf8"));
    };
    // Nothing of the app is there.
    expect((await check()).problems).toHaveLength(1);
    cluster.put({
      apiVersion: "apps/v1",
      kind: "Deployment",
      metadata: {
        name: "shop-web",
        namespace: "shop-prod",
        generation: 1,
        labels: { "opscrew.dev/app": "shop", "opscrew.dev/env": "prod" },
      },
      spec: {
        replicas: 1,
        template: { spec: { containers: [{ name: "web", image: TEST_K8S_IMAGE }] } },
      },
      status: { observedGeneration: 1, updatedReplicas: 1, readyReplicas: 1 },
    });
    expect(await check()).toEqual({ version: 1, problems: [] });
    const missing = await check("--database", "db", "--database", "cache");
    expect(missing.problems).toEqual([
      expect.stringContaining("The databases db and cache aren't"),
    ]);
  });

  it("takes an image of the user's own with --image, and never the placeholder's digest (B1)", async () => {
    const { project: temp, env, cluster } = await setupKubernetesProject();
    const provision = (image: string) => {
      const ctx = makeCtx(temp, env, cluster, { image: null });
      return {
        ctx,
        code: run(ctx, "provision", "--plan-only", "--public-image", "--yes", "--image", image),
      };
    };
    const own = provision(TEST_K8S_IMAGE);
    expect(await own.code, own.ctx.errors).toBe(0);
    expect(own.ctx.output).toMatch(/--approve [0-9a-f]{64}/);
    expect(own.ctx.output).toContain(`--image ${TEST_K8S_IMAGE}`);
    const zeros = provision(`ghcr.io/acme/shop@sha256:${"0".repeat(64)}`);
    expect(await zeros.code).toBe(2);
    expect(zeros.ctx.errors).toContain("placeholder");
  });

  it("executes rendered GitHub Actions and GitLab CI `opscrew k8s ci-deploy` argv end-to-end (B2, L6)", async () => {
    const cluster = new FakeK8sCluster({ namespace: "shop-prod" });
    project = await tempProject();
    const env = { ...project.env };
    const paths = resolveProjectPaths(project.root, { env });
    const plan = testKubernetesPlan({
      namespace: "shop-prod",
      releaseCommand: "npx prisma migrate deploy",
      deployed: true,
    });
    await onGitHub(project);
    await writeArtifact("plan", paths.files.plan, plan);

    // Seed cluster via provision so Deployment + opscrew/k8s/release-job.yaml exist.
    const planCtx = makeCtx(project, env, cluster, { image: TEST_K8S_IMAGE_PREV });
    expect(
      await run(planCtx, "provision", "--plan-only", "--public-image", "--yes"),
      planCtx.errors,
    ).toBe(0);
    const hash = planCtx.output.match(/--approve ([0-9a-f]{64})/)?.[1] ?? "";
    const applyCtx = makeCtx(project, env, cluster, { image: TEST_K8S_IMAGE_PREV });
    expect(
      await run(applyCtx, "provision", "--approve", hash, "--public-image", "--yes"),
      applyCtx.errors,
    ).toBe(0);

    // 1. Render real GitHub Actions workflow & verify pinned CLI spec.
    const gha = renderKubernetesWorkflow(plan, {});
    expect(gha.content).toContain(`npx --yes '${K8S_CLI_PACKAGE_SPEC}' k8s ci-deploy`);
    const ghaDoc = parseYaml(gha.content) as {
      jobs: { deploy: { steps: Array<{ id?: string; run?: string }> } };
    };
    const deployStepRun = ghaDoc.jobs.deploy.steps.find((s) => s.id === "deploy")?.run ?? "";
    expect(deployStepRun).toContain("--release-job 'opscrew/k8s/release-job.yaml'");

    // 2. Render real GitLab CI pipeline, extract exact `k8s ci-deploy ...` argv, and execute it!
    const gitlabPlan = { ...plan, cicd: { ...plan.cicd, provider: "gitlab-ci" as const } };
    const gl = renderKubernetesGitLabPipeline(gitlabPlan, {
      opscrewVersion: "0.2.18",
      github: { owner: "acme", repo: "shop" },
      deploySshPublicKey: "",
    });
    expect(gl.content).toContain(`npx --yes '${K8S_CLI_PACKAGE_SPEC}' k8s ci-deploy`);
    const glDocs = parseAllDocuments(gl.content).map((d) => d.toJS() as Record<string, unknown>);
    const pipeline = glDocs[1] as Record<string, { script: string[] }>;

    const extractArgv = (script: string[], image: string): string[] => {
      const line = script.find((s) => s.includes("k8s ci-deploy")) ?? "";
      const cmdMatch = line.match(/k8s ci-deploy[^)]+/);
      expect(cmdMatch?.[0], line).toBeDefined();
      const raw = (cmdMatch?.[0] ?? "")
        .replaceAll("$APP_IMAGE", image)
        .replaceAll("$TARGET_IMAGE", image);
      const tokens: string[] = [];
      for (const m of raw.matchAll(/'([^']*)'|"([^"]*)"|(\S+)/g)) {
        tokens.push(m[1] ?? m[2] ?? m[3] ?? "");
      }
      return tokens;
    };

    // Deploy mode: runs release Job and updates containers[].image under fieldManager=opscrew-ci.
    const deployArgv = extractArgv(pipeline.deploy?.script ?? [], TEST_K8S_IMAGE_CI);
    const ciDeployCtx = makeCtx(project, env, cluster);
    expect(await run(ciDeployCtx, ...deployArgv), ciDeployCtx.errors).toBe(0);
    expect(ciDeployCtx.output).toContain(`previous_image=${TEST_K8S_IMAGE_PREV}`);
    const liveDep = cluster.get("apps/v1", "Deployment", "shop-web");
    const liveContainers = (
      (liveDep?.spec as Record<string, unknown>)?.template as {
        spec: { containers: Array<{ name: string; image: string }> };
      }
    )?.spec.containers;
    expect(liveContainers.find((c) => c.name === "web")?.image).toBe(TEST_K8S_IMAGE_CI);
    expect(
      liveDep?.metadata.managedFields?.some((m) => m.manager === OPSCREW_CI_FIELD_MANAGER),
    ).toBe(true);
    // Release Job for the new digest ran!
    expect(cluster.get("batch/v1", "Job", `shop-release-${"3".repeat(12)}`)).toBeDefined();

    // Rollback mode: skips release Job and rolls image back to previous digest.
    const rollbackArgv = extractArgv(pipeline.rollback?.script ?? [], TEST_K8S_IMAGE_PREV);
    expect(rollbackArgv).toContain("--mode");
    expect(rollbackArgv).toContain("rollback");
    expect(rollbackArgv).not.toContain("--release-job");
    const ciRollbackCtx = makeCtx(project, env, cluster);
    expect(await run(ciRollbackCtx, ...rollbackArgv), ciRollbackCtx.errors).toBe(0);
    expect(ciRollbackCtx.output).toContain(`previous_image=${TEST_K8S_IMAGE_CI}`);
  });

  // Git for Windows' bash finds the real npx.cmd first, so this runs on Linux and macOS.
  it.skipIf(process.platform === "win32")(
    "runs the GitHub Actions deploy step as bash does and passes its arguments to the CLI",
    async () => {
      const { project: temp, env, cluster, paths } = await setupKubernetesProject();
      const plan = testKubernetesPlan({
        namespace: "shop-prod",
        releaseCommand: "npx prisma migrate deploy",
        deployed: true,
      });
      await writeArtifact("plan", paths.files.plan, plan);
      const planCtx = makeCtx(temp, env, cluster, { image: TEST_K8S_IMAGE_PREV });
      expect(
        await run(planCtx, "provision", "--plan-only", "--public-image", "--yes"),
        planCtx.errors,
      ).toBe(0);
      const hash = planCtx.output.match(/--approve ([0-9a-f]{64})/)?.[1] ?? "";
      const applyCtx = makeCtx(temp, env, cluster, { image: TEST_K8S_IMAGE_PREV });
      expect(
        await run(applyCtx, "provision", "--approve", hash, "--public-image", "--yes"),
        applyCtx.errors,
      ).toBe(0);

      const doc = parseYaml(renderKubernetesWorkflow(plan, {}).content) as {
        jobs: { deploy: { steps: Array<{ id?: string; run?: string }> } };
      };
      const script = doc.jobs.deploy.steps.find((step) => step.id === "deploy")?.run ?? "";

      // An `npx` that writes down its arguments and answers as `k8s ci-deploy` does.
      const bin = path.join(temp.root, "fake-bin");
      const log = path.join(temp.root, "npx-args");
      const output = path.join(temp.root, "github-output");
      await mkdir(bin);
      await writeFile(
        path.join(bin, "npx"),
        '#!/bin/sh\nprintf \'%s\\n\' "$@" > "$NPX_ARGS"\necho "previous_image=$PREVIOUS"\n',
      );
      await chmod(path.join(bin, "npx"), 0o755);
      const step = async (mode: string, image: string): Promise<string[]> => {
        const ran = spawnSync("bash", ["-c", script], {
          encoding: "utf8",
          env: {
            PATH: `${bin}:${process.env.PATH}`,
            IMAGE: image,
            MODE: mode,
            GITHUB_OUTPUT: output,
            NPX_ARGS: log,
            PREVIOUS: TEST_K8S_IMAGE_PREV,
          },
        });
        expect(ran.status, `${ran.stdout}${ran.stderr}`).toBe(0);
        const [yes, spec, ...argv] = (await readFile(log, "utf8")).trimEnd().split("\n");
        expect([yes, spec]).toEqual(["--yes", K8S_CLI_PACKAGE_SPEC]);
        return argv;
      };

      const deployCtx = makeCtx(temp, env, cluster);
      expect(
        await run(deployCtx, ...(await step("deploy", TEST_K8S_IMAGE_CI))),
        deployCtx.errors,
      ).toBe(0);
      expect(deployCtx.output).toContain(`previous_image=${TEST_K8S_IMAGE_PREV}`);
      expect(cluster.get("batch/v1", "Job", `shop-release-${"3".repeat(12)}`)).toBeDefined();
      expect(await readFile(output, "utf8")).toBe(`previous=${TEST_K8S_IMAGE_PREV}\n`);

      const back = await step("rollback", TEST_K8S_IMAGE_PREV);
      expect(back).not.toContain("--release-job");
      const backCtx = makeCtx(temp, env, cluster);
      expect(await run(backCtx, ...back), backCtx.errors).toBe(0);
      expect(backCtx.output).toContain(`previous_image=${TEST_K8S_IMAGE_CI}`);
    },
  );

  it("refuses verify, secure, snapshot, and db commands cleanly on Kubernetes targets (L8)", async () => {
    const { project: temp, env, cluster } = await setupKubernetesProject();

    const verifyCtx = makeCtx(temp, env, cluster);
    expect(await run(verifyCtx, "verify")).toBe(1);
    expect(verifyCtx.errors).toContain("Kubernetes");

    const secureCtx = makeCtx(temp, env, cluster);
    expect(await run(secureCtx, "secure")).toBe(1);
    expect(secureCtx.errors).toContain("Kubernetes");

    const snapshotCtx = makeCtx(temp, env, cluster);
    expect(await run(snapshotCtx, "snapshot")).toBe(1);
    expect(snapshotCtx.errors).toContain("Kubernetes");

    const dbCtx = makeCtx(temp, env, cluster);
    expect(await run(dbCtx, "db", "promote")).toBe(1);
    expect(dbCtx.errors).toContain("Kubernetes");
  });
});
