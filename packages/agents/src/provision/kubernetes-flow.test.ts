// `opscrew provision` for an app in the user's cluster, from the checks to the pull request
// (feature 111, T11116 and T11117). The cluster, GitHub, Cloudflare and the engine are fakes.
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findExecutable } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { isPlaceholderImageDigest, renderDockerAssets } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import {
  clusterRecordPlanJson,
  clusterTunnelPlanJson,
  FAKE_SOPS,
  FakeGitPlatform,
  FakeK8sCluster,
  FakeSops,
  kubernetesProject,
  makeFacts,
  nextPostgresFacts,
  testKubernetesPlan,
} from "../testing";
import { runProvision } from "./run";
import { OFFSITE_KEY_VARS } from "./storage";

type Project = Awaited<ReturnType<typeof kubernetesProject>>;

/** A public load balancer's address (documentation addresses count as private). */
const INGRESS_IPV4 = "93.184.216.34";

/** What the app's web Deployment has in the cluster. */
function webPod({ cluster, plan }: Pick<Project, "cluster" | "plan">) {
  const live = cluster.get("apps/v1", "Deployment", `${plan.app.name}-web`);
  const spec = live?.spec as
    | {
        template?: {
          spec?: {
            securityContext?: Record<string, unknown>;
            imagePullSecrets?: { name: string }[];
            containers?: { image?: string; env?: { name: string; value?: string }[] }[];
          };
        };
      }
    | undefined;
  const pod = spec?.template?.spec;
  return { ...pod, container: pod?.containers?.[0] };
}

/** Every secret name GitHub holds, in the repository or one of its environments. */
const storedNames = ({ github }: Pick<Project, "github">) =>
  [
    ...github.secrets.keys(),
    ...[...github.environments.values()].flatMap((secrets) => [...secrets.keys()]),
  ].sort();

const kinds = ({ handler }: Pick<Project, "handler">) => handler.requests.map(({ kind }) => kind);

/** The files of the commit OpsCrew pushed, as one text. */
async function pushedText({ bare, git }: Pick<Project, "bare" | "git">, branch: string) {
  const names = (await git(bare, "ls-tree", "-r", "--name-only", branch)).split("\n");
  const texts = await Promise.all(
    names
      .filter((name) => name.startsWith("opscrew/") || name.startsWith(".git"))
      .map((name) => git(bare, "show", `${branch}:${name}`)),
  );
  return { names, text: texts.join("\n") };
}

/** What the user does between two runs: merges OpsCrew's pull request, back on main. */
async function mergeSetup({ git, root }: Pick<Project, "git" | "root">) {
  await git(root, "checkout", "-q", "main");
  await git(root, "merge", "-q", "opscrew/deploy-setup");
}

const onCloudflare = (tunnel?: "cloudflare"): DeployPlan => {
  const plan = testKubernetesPlan({
    domain: "shop.example.com",
    dnsProvider: "cloudflare",
    ...(tunnel === undefined ? {} : { tunnel }),
  });
  return DeployPlanSchema.parse({ ...plan, dns: { ...plan.dns, proxied: tunnel !== undefined } });
};

describe.skipIf(!findExecutable("git"))("provision for a Kubernetes cluster", () => {
  it("puts the app in the namespace to wait for its image, then opens the pull request that builds it", async () => {
    const plan = testKubernetesPlan({ releaseCommand: "npx prisma migrate deploy" });
    const project = await kubernetesProject({ plan });
    const { deps, services, handler, github, cluster } = project;
    const result = await runProvision(deps, { publicImage: true, services });

    // The namespace is ready, but no image exists: its pods wait and no migration runs.
    expect(result).toMatchObject({
      k8sApplied: true,
      prUrl: "https://github.com/acme/shop/pull/7",
    });
    const { container, securityContext, imagePullSecrets } = webPod(project);
    expect(isPlaceholderImageDigest(container?.image ?? "")).toBe(true);
    expect(container?.image).toMatch(/^ghcr\.io\/acme\/shop@/);
    expect(container?.env).toContainEqual({ name: "PORT", value: "3000" });
    // The Dockerfile says `USER node`: the pod needs its number.
    expect(securityContext).toMatchObject({ runAsNonRoot: true, runAsUser: 1000 });
    expect(imagePullSecrets).toEqual([{ name: "shop-registry" }]);
    expect([...cluster.objects.values()].filter(({ kind }) => kind === "Job")).toEqual([]);
    expect(handler.requests.find(({ kind }) => kind === "k8s-apply")?.details).toContain(
      "no release command runs",
    );

    // Every secret the workflow gets was named before it was stored.
    const asked = handler.requests.find(({ kind }) => kind === "github-secrets");
    const names = storedNames(project);
    expect(names).toEqual([
      "OPSCREW_BUILD_ENV",
      "OPSCREW_BUILD_SECRETS",
      "OPSCREW_K8S_CA_DATA",
      "OPSCREW_K8S_SERVER",
      "OPSCREW_K8S_TOKEN",
    ]);
    for (const name of names) expect(asked?.details).toContain(name);
    expect(asked?.details).toContain("works in the namespace shop-prod alone");

    // The pull request has the workflow and the manifests, and no secret or address in them.
    const [pull] = github.pulls;
    const { names: files, text } = await pushedText(project, pull?.head ?? "");
    expect(files).toEqual(
      expect.arrayContaining([
        plan.cicd.workflowPath,
        "opscrew/k8s/bootstrap-rbac.yaml",
        "opscrew/k8s/web-deployment.yaml",
      ]),
    );
    expect(pull?.body).toContain("opscrew/k8s/");
    expect(text).not.toContain(cluster.clusterServer);
    const login = fakeSecret("generic-password", "cluster login");
    expect(`${text}\n${deps.reporter.text()}\n${asked?.details}`).not.toContain(login);
    expect(kinds(project).indexOf("k8s-apply")).toBeLessThan(
      kinds(project).indexOf("pull-request"),
    );
    expect(deps.reporter.text()).toContain(
      "builds the app's first image, runs its release command",
    );
  });

  it.each([
    ["Node.js", () => nextPostgresFacts(), undefined, 1000],
    ["Python", () => makeFacts({ languages: ["python"], packageManager: "pip" }), "python", 10001],
  ] as const)(
    "gives the pods the number of the user in the Dockerfile OpsCrew writes for %s",
    async (_name, facts, language, uid) => {
      const files = renderDockerAssets(facts(), { appPort: 3000, healthPath: "/health" });
      const dockerfile = files.find(({ path }) => path === "Dockerfile")?.content ?? "";
      // Named, as every image OpsCrew writes for them: Kubernetes alone would refuse its pods.
      expect(dockerfile, language).toMatch(/^USER [a-z]+$/m);
      const project = await kubernetesProject({ dockerfile });
      await runProvision(project.deps, { publicImage: true, services: project.services });
      expect(webPod(project).securityContext).toMatchObject({ runAsUser: uid });
    },
  );

  it.each([
    ["root", "FROM node:24\nUSER root\n", "runs the app as root"],
    [
      "a name without a number",
      "FROM alpine\nRUN adduser -D web\nUSER web\n",
      "needs that user's number",
    ],
  ])(
    "refuses a Dockerfile that runs as %s before anything changes",
    async (_name, dockerfile, says) => {
      const project = await kubernetesProject({ dockerfile });
      await expect(
        runProvision(project.deps, { publicImage: true, services: project.services }),
      ).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringContaining(says),
      });
      expect(project.cluster.patchCalls).toEqual([]);
      expect(kinds(project)).not.toContain("github-secrets");
    },
  );

  it("plans without changing the cluster, GitHub or the branch", async () => {
    const project = await kubernetesProject();
    const result = await runProvision(project.deps, {
      planOnly: true,
      publicImage: true,
      services: project.services,
    });
    expect(result).toMatchObject({ applied: false, k8sApplied: false });
    expect(result.k8sPlanHash).toMatch(/^[0-9a-f]{64}$/);
    expect(project.cluster.objects.size).toBe(0);
    expect(storedNames(project)).toEqual([]);
    expect(project.github.pulls).toEqual([]);
    expect(project.deps.reporter.text()).toContain("then stores the pipeline's secrets");
  });

  it("stores no login of an administrator: the workflow gets the namespace's own token", async () => {
    // The user's own login is a client certificate, and no token for the workflow is set.
    const auth = { kind: "mtls", clientCertPem: "test", clientKeyPem: "test" } as const;
    const without = await kubernetesProject({ auth });
    await expect(
      runProvision(without.deps, { publicImage: true, services: without.services }),
    ).rejects.toMatchObject({
      code: "CREDENTIALS_MISSING",
      hint: expect.stringContaining("OPSCREW_K8S_CI_TOKEN"),
    });
    expect(without.cluster.patchCalls).toEqual([]);

    const token = fakeSecret("generic-password", "ci token");
    const given = await kubernetesProject({ auth, env: { OPSCREW_K8S_CI_TOKEN: token } });
    await runProvision(given.deps, { publicImage: true, services: given.services });
    expect(storedNames(given).filter((name) => name.startsWith("OPSCREW_K8S_"))).toEqual([
      "OPSCREW_K8S_CA_DATA",
      "OPSCREW_K8S_SERVER",
      "OPSCREW_K8S_TOKEN",
    ]);
    expect(given.deps.reporter.text()).not.toContain(token);

    // A token that may change the whole cluster is refused, though the user's own login is fine.
    const wide = await kubernetesProject({ auth, env: { OPSCREW_K8S_CI_TOKEN: token } });
    const admin = new FakeK8sCluster({ namespace: "shop-prod", overPrivileged: true });
    await expect(
      runProvision(wide.deps, {
        publicImage: true,
        services: {
          ...wide.services,
          kubernetes: { ...wide.services.kubernetes, transport: admin.createTransport() },
        },
      }),
    ).rejects.toThrow(/cluster-admin|cluster-wide/i);
    expect(storedNames(wide)).toEqual([]);
  });

  it("asks a cloud's cluster for the workflow's identity, and stores no token there", async () => {
    const plan = testKubernetesPlan({ clusterKind: "eks" });
    const without = await kubernetesProject({ plan });
    await expect(
      runProvision(without.deps, { publicImage: true, services: without.services }),
    ).rejects.toMatchObject({
      code: "CREDENTIALS_MISSING",
      message: expect.stringMatching(/ROLE_ARN[\s\S]*REGION[\s\S]*CLUSTER_NAME/),
    });
    const project = await kubernetesProject({
      plan,
      env: {
        OPSCREW_AWS_DEPLOY_ROLE_ARN: "arn:aws:iam::123456789012:role/shop-deploy",
        OPSCREW_AWS_REGION: "eu-central-1",
        OPSCREW_EKS_CLUSTER_NAME: "shop",
      },
    });
    await runProvision(project.deps, { publicImage: true, services: project.services });
    expect(storedNames(project)).toEqual([
      "OPSCREW_AWS_DEPLOY_ROLE_ARN",
      "OPSCREW_AWS_REGION",
      "OPSCREW_BUILD_ENV",
      "OPSCREW_BUILD_SECRETS",
      "OPSCREW_EKS_CLUSTER_NAME",
      "OPSCREW_K8S_CA_DATA",
      "OPSCREW_K8S_SERVER",
    ]);
  });

  it("pulls a private image with a token that can only read packages, kept in the namespace", async () => {
    const token = fakeSecret("github-token", "pull");
    const answer = (scopes: string) => async () =>
      new Response(JSON.stringify({ login: "acme-bot" }), {
        headers: { "x-oauth-scopes": scopes },
      });
    const none = await kubernetesProject();
    await expect(runProvision(none.deps, { services: none.services })).rejects.toMatchObject({
      code: "CREDENTIALS_MISSING",
      hint: expect.stringContaining("read:packages"),
    });

    const wide = await kubernetesProject({
      env: { OPSCREW_GHCR_READ_TOKEN: token },
      fetch: answer("repo, write:packages, read:packages"),
    });
    await expect(runProvision(wide.deps, { services: wide.services })).rejects.toMatchObject({
      code: "CREDENTIALS_INVALID",
      message: expect.stringContaining("repo, write:packages"),
    });
    expect(wide.cluster.patchCalls).toEqual([]);

    const project = await kubernetesProject({
      env: { OPSCREW_GHCR_READ_TOKEN: token },
      fetch: answer("read:packages"),
    });
    await runProvision(project.deps, { services: project.services });
    const secret = project.cluster.get("v1", "Secret", "shop-registry");
    const [config = ""] = Object.values((secret?.data ?? {}) as Record<string, string>);
    expect(JSON.parse(Buffer.from(config, "base64").toString("utf8"))).toMatchObject({
      auths: { "ghcr.io": { username: "acme-bot" } },
    });
    // Nowhere else: not on GitHub, in a file or in what the run said.
    expect(storedNames(project)).not.toContain("OPSCREW_GHCR_READ_TOKEN");
    const { text } = await pushedText(project, project.github.pulls[0]?.head ?? "");
    const said = project.handler.requests.map(({ details }) => details).join("\n");
    expect(`${text}\n${project.deps.reporter.text()}\n${said}`).not.toContain(token);
    expect(said).toContain("GitHub can't limit such a token to one image");
  });

  it("opens GitLab's merge request with its pipeline, and refuses a host the feature doesn't name", async () => {
    const base = testKubernetesPlan();
    const on = (cicd: object) => DeployPlanSchema.parse({ ...base, cicd });
    const gitlab = await kubernetesProject({
      plan: on({ provider: "gitlab-ci", registry: "gitlab-registry", branch: "main" }),
      env: {
        OPSCREW_REGISTRY_PULL_USER: "gitlab+deploy-token-1",
        OPSCREW_REGISTRY_PULL_TOKEN: fakeSecret("generic-password", "deploy token"),
      },
    });
    const { git, root, bare } = gitlab;
    await git(root, "remote", "set-url", "origin", "git@gitlab.com:acme/shop.git");
    await git(root, "remote", "set-url", "--push", "origin", bare);
    const platform = Object.assign(new FakeGitPlatform(), {
      restrictPipelineVariables: async () => undefined,
    });
    const services = { ...gitlab.services, github: null, gitPlatform: platform.client };
    await runProvision(gitlab.deps, { services });
    const pipeline = await readFile(join(root, ".gitlab-ci.yml"), "utf8");
    expect(pipeline).toContain("k8s ci-deploy");
    expect(webPod(gitlab).container?.image).toMatch(/^registry\.gitlab\.com\/acme\/shop@/);

    // No command gets further than reading such a plan.
    expect(() =>
      on({ provider: "bitbucket-pipelines", registry: "bitbucket-packages", branch: "main" }),
    ).toThrow(/only with \\?"github-actions\\?" or \\?"gitlab-ci/);
  });

  it("creates the tunnel first, and keeps its token in the namespace alone", async () => {
    const token = fakeSecret("generic-password", "tunnel");
    const plan = onCloudflare("cloudflare");
    const project = await kubernetesProject({
      plan,
      env: { CLOUDFLARE_API_TOKEN: fakeSecret("cloudflare-token") },
      engine: {
        planJson: clusterTunnelPlanJson(plan),
        changes: [
          {
            address: "module.tunnel.cloudflare_zero_trust_tunnel_cloudflared.this",
            type: "cloudflare_zero_trust_tunnel_cloudflared",
            name: "this",
            provider: "registry.opentofu.org/cloudflare/cloudflare",
            action: "create",
          },
        ],
        outputs: { url: "https://shop.example.com", tunnel_id: "tunnel-app", tunnel_token: token },
      },
    });
    const { deps, services, cluster, handler } = project;
    const planned = await runProvision(deps, { planOnly: true, publicImage: true, services });
    expect(planned.planHash).toMatch(/^[0-9a-f]{64}$/);
    expect(planned.later?.[0]?.why).toContain("tunnel's token");

    await runProvision(deps, { publicImage: true, services });
    const order = kinds(project).filter((kind) => kind === "iac-apply" || kind === "k8s-apply");
    expect(order).toEqual(["iac-apply", "k8s-apply"]);
    const secret = cluster.get("v1", "Secret", "shop-cloudflared-token");
    expect(Object.values((secret?.data ?? {}) as Record<string, string>)).toEqual([
      Buffer.from(token).toString("base64"),
    ]);
    const { text, names } = await pushedText(project, project.github.pulls[0]?.head ?? "");
    expect(names).toContain("opscrew/infra/prod/main.tf");
    const said = handler.requests.map(({ details }) => details).join("\n");
    expect(`${text}\n${said}\n${deps.reporter.text()}`).not.toContain(token);
  });

  /** A project with a tunnel whose cluster is `cluster`, up to provision's refusal. */
  async function refusedTunnel(cluster: FakeK8sCluster) {
    const project = await kubernetesProject({
      plan: onCloudflare("cloudflare"),
      env: { CLOUDFLARE_API_TOKEN: fakeSecret("cloudflare-token") },
      cluster,
    });
    const error = await runProvision(project.deps, {
      publicImage: true,
      services: project.services,
    }).then(
      () => undefined,
      (cause: unknown) => cause as Error,
    );
    return { project, message: error?.message ?? "" };
  }

  it.each([
    ["a login that lacks access", { missingRbacVerbs: ["patch"] }, /patch/],
    ["a login for the whole cluster", { overPrivileged: true }, /cluster-admin|cluster-wide/i],
    [
      "a GitOps controller",
      {
        liveObjects: [
          {
            apiVersion: "v1",
            kind: "ConfigMap",
            metadata: {
              name: "theirs",
              namespace: "shop-prod",
              labels: { "kustomize.toolkit.fluxcd.io/name": "apps" },
            },
          },
        ],
      },
      /Flux/,
    ],
    [
      "a Secret of the user's own under a name the app needs",
      {
        liveObjects: [
          {
            apiVersion: "v1",
            kind: "Secret",
            metadata: { name: "shop-registry", namespace: "shop-prod" },
          },
        ],
      },
      /Secret\/shop-registry in namespace "shop-prod" is there already/,
    ],
  ])("asks for no approval and creates no tunnel with %s", async (_what, options, says) => {
    const cluster = new FakeK8sCluster({ namespace: "shop-prod", ...options });
    const before = structuredClone([...cluster.objects.values()]);
    const { project, message } = await refusedTunnel(cluster);
    expect(message).toMatch(says);
    expect(project.handler.requests).toEqual([]);
    expect([...cluster.objects.values()]).toEqual(before);
  });

  it("stops before any change when the login has no rights for the plan's database, and names the command", async () => {
    const project = await kubernetesProject({
      plan: testKubernetesPlan({ database: { sizeGb: 10 } }),
      cluster: new FakeK8sCluster({
        namespace: "shop-prod",
        deniedResources: ["statefulsets", "persistentvolumeclaims"],
      }),
    });
    const { deps, services, cluster, handler, github } = project;
    const error = await runProvision(deps, { publicImage: true, services }).then(
      () => undefined,
      (cause: unknown) => cause as { message: string; hint?: string },
    );
    expect(error?.message).toContain("may not run a database there yet");
    expect(error?.message).toContain("Nothing was changed");
    expect(error?.hint).toContain("kubectl apply -f opscrew/k8s/bootstrap-rbac.yaml");
    expect(cluster.patchCalls).toEqual([]);
    expect(handler.requests).toEqual([]);
    expect(github.pulls).toEqual([]);
    // The file it names has the rights, whatever was there before.
    const file = await readFile(join(deps.paths.root, "opscrew/k8s/bootstrap-rbac.yaml"), "utf8");
    expect(file).toContain("persistentvolumeclaims");
  });

  it.each([
    ["with --plan-only", ["statefulsets"], true, /Run `opscrew provision` without --plan-only/],
    ["when the login lacks more than a database's rights", ["secrets"], false, /Role/],
  ])("leaves the rights' file alone %s", async (_when, deniedResources, planOnly, hint) => {
    const { deps, services } = await kubernetesProject({
      plan: testKubernetesPlan({ database: { sizeGb: 10 } }),
      cluster: new FakeK8sCluster({ namespace: "shop-prod", deniedResources }),
    });
    const file = join(deps.paths.root, "opscrew/k8s/bootstrap-rbac.yaml");
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(file, "the user's own\n");
    await expect(
      runProvision(deps, { publicImage: true, planOnly, services }),
    ).rejects.toMatchObject({ hint: expect.stringMatching(hint) });
    expect(await readFile(file, "utf8")).toBe("the user's own\n");
  });

  describe("with copies of the database's snapshots", () => {
    const key = {
      accessKeyId: fakeSecret("aws-access-key-id", "offsite"),
      secretAccessKey: fakeSecret("aws-secret-access-key", "offsite"),
    };
    const env = {
      [OFFSITE_KEY_VARS.accessKeyId]: key.accessKeyId,
      [OFFSITE_KEY_VARS.secretAccessKey]: key.secretAccessKey,
    };
    const withCopies = (changes: Partial<DeployPlan> = {}) => {
      const plan = testKubernetesPlan({ database: { sizeGb: 10 } });
      return DeployPlanSchema.parse({
        ...plan,
        snapshots: {
          schedule: { every: "daily" },
          offsite: { provider: "hetzner", bucket: "shop-prod-backups", region: "fsn1" },
        },
        deploy: { ...plan.deploy, snapshots: true },
        ...changes,
      });
    };
    const withSops = (project: Project) => {
      Object.assign(project.deps, { runner: new FakeSops().runner(project.deps.runner) });
      project.deps.env.OPSCREW_SOPS_BIN = FAKE_SOPS;
      return project;
    };
    const newKeyFile = async () =>
      join(await mkdtemp(join(tmpdir(), "opscrew-age-key-")), "age.key");
    /** Every text of the run that anyone but the cluster sees. */
    const everything = async (project: Project, branch: string) =>
      [
        (await pushedText(project, branch)).text,
        ...project.handler.requests.map(({ title, details }) => `${title}\n${details}`),
        project.deps.reporter.text(),
        JSON.stringify(project.deps.audit.entries),
      ].join("\n");
    const offsiteSecret = ({ cluster }: Pick<Project, "cluster">) =>
      Object.fromEntries(
        Object.entries(
          (cluster.get("v1", "Secret", "shop-offsite")?.data ?? {}) as Record<string, string>,
        ).map(([name, value]) => [name, Buffer.from(value, "base64").toString()]),
      );

    it("creates the bucket first, then the Secret its key is in, and shows neither", async () => {
      const project = await kubernetesProject({
        plan: withCopies(),
        env,
        engine: { changes: [], outputs: {} },
      });
      const { deps, services, handler, cluster, github } = withSops(project);
      const keyOut = await newKeyFile();
      const result = await runProvision(deps, {
        publicImage: true,
        services,
        recovery: { keyOut: async () => keyOut },
      });
      expect(result.k8sApplied).toBe(true);
      const secret = offsiteSecret(project);
      expect(secret).toMatchObject({
        OPSCREW_OFFSITE_ACCESS_KEY_ID: key.accessKeyId,
        OPSCREW_OFFSITE_SECRET_ACCESS_KEY: key.secretAccessKey,
      });
      // Only the public half of the key that opens the copies.
      const identity = (await readFile(keyOut, "utf8")).match(/AGE-SECRET-KEY-\S+/)?.[0] ?? "";
      expect(identity).not.toBe("");
      expect(secret.OPSCREW_OFFSITE_RECIPIENT).toMatch(/^age1/);
      expect(JSON.stringify([...cluster.objects.values()])).not.toContain(identity);
      expect(JSON.stringify(cluster.get("batch/v1", "CronJob", "shop-snapshot"))).toContain("dump");

      const approval = handler.requests.find(({ kind }) => kind === "k8s-apply");
      expect(approval?.details).toContain("The Secret shop-offsite holds the login to");
      expect(approval?.details).toContain("never goes to the cluster");
      const branch = github.pulls[0]?.head ?? "";
      const { names } = await pushedText(project, branch);
      expect(names).toEqual(
        expect.arrayContaining([
          "opscrew/infra/backups/main.tf",
          "opscrew/k8s/snapshot-job.yaml",
          "opscrew/.sops.yaml",
        ]),
      );
      const all = await everything(project, branch);
      for (const value of [key.accessKeyId, key.secretAccessKey, identity]) {
        expect(all).not.toContain(value);
      }
    });

    it("says in --plan-only what the cluster's plan waits for, and makes nothing", async () => {
      const project = await kubernetesProject({
        plan: withCopies(),
        env,
        engine: { changes: [], outputs: {} },
      });
      const { deps, services, cluster, engine } = project;
      const result = await runProvision(deps, { planOnly: true, publicImage: true, services });
      expect(result.later?.[0]?.why).toContain("the age key the snapshots are encrypted to");
      expect(cluster.patchCalls).toEqual([]);
      expect(engine.applied).toEqual([]);
    });

    it("stops before any change without the bucket's key", async () => {
      const project = await kubernetesProject({ plan: withCopies() });
      const { deps, services, cluster, handler } = project;
      await expect(runProvision(deps, { publicImage: true, services })).rejects.toMatchObject({
        code: "CREDENTIALS_MISSING",
      });
      expect(cluster.patchCalls).toEqual([]);
      expect(handler.requests).toEqual([]);
    });

    it("makes the key and the recovery copy on GitLab too", async () => {
      const cicd = { provider: "gitlab-ci", registry: "gitlab-registry", branch: "main" };
      const project = await kubernetesProject({
        plan: withCopies({
          cicd: cicd as DeployPlan["cicd"],
          snapshots: {
            offsite: {
              provider: "s3",
              endpoint: "https://s3.example.com",
              bucket: "theirs",
              days: 30,
            },
          },
        }),
        env: {
          ...env,
          OPSCREW_REGISTRY_PULL_USER: "gitlab+deploy-token-1",
          OPSCREW_REGISTRY_PULL_TOKEN: fakeSecret("generic-password", "pull"),
        },
      });
      const { git, root, deps, bare } = withSops(project);
      await git(root, "remote", "set-url", "origin", "git@gitlab.com:acme/shop.git");
      await git(root, "remote", "set-url", "--push", "origin", bare);
      const platform = Object.assign(new FakeGitPlatform(), {
        restrictPipelineVariables: async () => undefined,
      });
      await runProvision(deps, {
        services: { ...project.services, github: null, gitPlatform: platform.client },
        recovery: { keyOut: newKeyFile },
      });
      expect(offsiteSecret(project)).toMatchObject({
        OPSCREW_OFFSITE_ENDPOINT: "https://s3.example.com",
        OPSCREW_OFFSITE_RECIPIENT: expect.stringMatching(/^age1/),
      });
      expect(await readFile(join(root, "opscrew/.sops.yaml"), "utf8")).toContain("age1");
    });
  });

  it("points the domain at the Ingress controller, in no committed file, once it has an address", async () => {
    const plan = onCloudflare();
    const make = (ingressAddress?: { ip: string }) =>
      kubernetesProject({
        plan,
        env: { CLOUDFLARE_API_TOKEN: fakeSecret("cloudflare-token") },
        cluster: new FakeK8sCluster({
          namespace: "shop-prod",
          ...(ingressAddress === undefined ? {} : { ingressAddress }),
        }),
        engine: {
          planJson: clusterRecordPlanJson(plan, INGRESS_IPV4),
          changes: [
            {
              address: "module.dns.cloudflare_dns_record.app",
              type: "cloudflare_dns_record",
              name: "app",
              provider: "registry.opentofu.org/cloudflare/cloudflare",
              action: "create",
            },
          ],
          outputs: { url: "https://shop.example.com" },
        },
      });
    const project = await make({ ip: INGRESS_IPV4 });
    await runProvision(project.deps, { publicImage: true, services: project.services });
    const order = kinds(project).filter((kind) => kind === "iac-apply" || kind === "k8s-apply");
    expect(order).toEqual(["k8s-apply", "iac-apply"]);
    const { text } = await pushedText(project, project.github.pulls[0]?.head ?? "");
    expect(text).not.toContain(INGRESS_IPV4);

    // No address, or only one of a home network: the record waits, and the rest is done.
    for (const [address, why] of [
      [undefined, "has no address yet"],
      [{ ip: "192.168.1.20" }, "only a private address"],
    ] as const) {
      const waiting = await make(address);
      await runProvision(waiting.deps, { publicImage: true, services: waiting.services });
      expect(kinds(waiting)).not.toContain("iac-apply");
      expect(waiting.deps.reporter.text()).toContain(why);
      expect(waiting.deps.reporter.text()).toContain("OPSCREW_INGRESS_ADDRESS");
      expect(waiting.github.pulls).toHaveLength(1);
    }
  });

  it("shows the exact record to add at another DNS provider", async () => {
    const project = await kubernetesProject({
      plan: testKubernetesPlan({ domain: "shop.example.com" }),
      cluster: new FakeK8sCluster({
        namespace: "shop-prod",
        ingressAddress: { ip: INGRESS_IPV4 },
      }),
    });
    await runProvision(project.deps, { publicImage: true, services: project.services });
    expect(project.deps.reporter.text()).toContain(`  A  shop.example.com  ${INGRESS_IPV4}`);
    expect(kinds(project)).not.toContain("iac-apply");
  });

  it("never plans the infrastructure of the server the app had before", async () => {
    const server =
      '# Generated by OpsCrew from opscrew/plan.yaml. You own this code\nmodule "server" {}\n';
    const earlier = async (plan: DeployPlan) => {
      const project = await kubernetesProject({
        plan,
        env: { CLOUDFLARE_API_TOKEN: fakeSecret("cloudflare-token") },
      });
      await mkdir(join(project.root, plan.infra.dir), { recursive: true });
      await writeFile(join(project.root, plan.infra.dir, "main.tf"), server);
      return project;
    };
    // The record would go into that server's state, and planning it would delete the server.
    const cloudflare = await earlier(onCloudflare());
    await expect(
      runProvision(cloudflare.deps, { publicImage: true, services: cloudflare.services }),
    ).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("would delete that server"),
    });
    expect(cloudflare.cluster.patchCalls).toEqual([]);

    const elsewhere = await earlier(testKubernetesPlan({ domain: "shop.example.com" }));
    await runProvision(elsewhere.deps, { publicImage: true, services: elsewhere.services });
    expect(elsewhere.engine.calls).toEqual([]);
    expect(elsewhere.deps.reporter.text()).toContain("describes the server this app had before");
  });

  it("keeps the image the workflow deployed when it runs again", async () => {
    const project = await kubernetesProject();
    const { deps, services, cluster } = project;
    await runProvision(deps, { publicImage: true, services });
    await mergeSetup(project);
    const image = `ghcr.io/acme/shop@sha256:${"4".repeat(64)}`;
    cluster.simulateCiImageDeploy("shop-web", "web", image);
    await runProvision(deps, { publicImage: true, services });
    expect(webPod(project).container?.image).toBe(image);
    // The committed manifests don't follow each release, so a later change's diff shows only it.
    expect(
      await readFile(join(project.root, "opscrew/k8s/web-deployment.yaml"), "utf8"),
    ).not.toContain(image);
  });

  it("leaves staging's secrets apart from prod's", async () => {
    const prod = testKubernetesPlan();
    const project = await kubernetesProject({ plan: prod });
    await runProvision(project.deps, { publicImage: true, services: project.services });
    await mergeSetup(project);
    const before = storedNames(project).length;
    await writeArtifact(
      "plan",
      join(project.root, "opscrew/environments/staging/plan.yaml"),
      DeployPlanSchema.parse({
        ...prod,
        environment: { name: "staging" },
        app: { ...prod.app, name: "shop-staging" },
        infra: { ...prod.infra, dir: "opscrew/infra/staging" },
        cicd: { ...prod.cicd, workflowPath: ".github/workflows/opscrew-deploy-staging.yml" },
      }),
    );
    await project.git(project.root, "add", "opscrew/environments");
    await project.git(project.root, "commit", "-qm", "staging");
    // Both environments are in the repository now: prod's workflow stays prod's.
    await runProvision(project.deps, { publicImage: true, services: project.services });
    expect(storedNames(project)).toHaveLength(before);
    expect([...project.github.environments.keys()].join(" ")).not.toContain("staging");
  });
});
