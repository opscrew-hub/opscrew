// Feature 111 (T11115): design for a Kubernetes cluster the user already runs.
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { OpsCrewError } from "@opscrew/core";
import {
  type Architecture,
  type DeployPlan,
  DeployPlanSchema,
  type ProjectFacts,
  type Requirements,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { environmentPaths } from "../environments";
import { kubernetesQuestionContext } from "../interview/kubernetes";
import { type KubernetesConnection, recordKubernetesConnection } from "../kubernetes/record";
import { writeKubernetesRecord } from "../provision/kubernetes-client";
import {
  createTestPhaseDeps,
  FakeK8sCluster,
  type FakeK8sClusterOptions,
  makeRequirements,
  nextPostgresFacts,
  staticSpaFacts,
  type TestPhaseDeps,
  testPlan,
} from "../testing";
import { renderKubernetesBootstrapFile, restrictedLoginSteps } from "./kubernetes";
import { previewDesignOptions, runDesign } from "./run";

const CONNECTION: KubernetesConnection = {
  schemaVersion: 1,
  context: "home",
  namespace: "shop",
  clusterKind: "k3s",
  ingressClassName: "traefik",
};

const answers = (overrides: Partial<Requirements> = {}) =>
  makeRequirements({
    provider: "kubernetes",
    region: undefined,
    dnsProvider: "other",
    domain: "app.example.com",
    ...overrides,
  });

async function setup({
  requirements = answers(),
  connection = CONNECTION,
  facts = staticSpaFacts(),
}: {
  requirements?: Requirements;
  connection?: KubernetesConnection | null;
  facts?: ProjectFacts;
} = {}): Promise<TestPhaseDeps> {
  const deps = await createTestPhaseDeps();
  const architecture: Architecture = {
    schemaVersion: 1,
    generatedAt: "2026-12-29T10:00:00.000Z",
    generator: { tool: "opscrew", version: "0.0.0-test" },
    facts,
    summary: "A test app.",
    risks: [],
    aiEnriched: false,
  };
  await writeArtifact("architecture", deps.paths.files.architecture, architecture);
  await writeArtifact("requirements", deps.paths.files.requirements, requirements);
  if (connection !== null) await recordKubernetesConnection(deps.paths, connection);
  return deps;
}

const cluster = (options: FakeK8sClusterOptions = {}) => {
  const fake = new FakeK8sCluster({ namespace: "shop", ...options });
  return { kubernetes: { client: fake.createClient() } };
};

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );
const refusal = async (promise: Promise<unknown>): Promise<OpsCrewError> =>
  promise.then(
    () => {
      throw new Error("expected a refusal");
    },
    (error) => error,
  );
const bootstrapFile = (deps: TestPhaseDeps) =>
  join(deps.paths.root, "opscrew", "k8s", "bootstrap-rbac.yaml");

/** The plan as it is once provisioned, or with what the user edits. */
async function editPlan(deps: TestPhaseDeps, edit: (plan: DeployPlan) => unknown) {
  const plan = await readArtifact("plan", deps.paths.files.plan);
  await writeArtifact("plan", deps.paths.files.plan, DeployPlanSchema.parse(edit(plan)));
}

describe("the options for the user's Kubernetes cluster", () => {
  it("are one unpriced option that says what OpsCrew leaves to the user", async () => {
    const deps = await setup({ facts: nextPostgresFacts() });
    const preview = await previewDesignOptions(deps, cluster());
    expect(preview.options).toHaveLength(1);
    const [option] = preview.options;
    expect(option).toMatchObject({
      id: "kubernetes",
      title: "Your Kubernetes cluster (shop)",
      cost: { monthly: { amount: 0 } },
      services: [],
      recommended: true,
    });
    const said = option?.tradeoffs.join("\n");
    expect(said).toContain("OpsCrew's deploy workflow builds the app's image");
    expect(said).toContain("shows the record that points app.example.com at your Ingress");
    expect(said).toContain("OpsCrew takes no backups or snapshots in your cluster");
    expect(said).toContain('namespace "shop"');
    // The app's database is one it reaches elsewhere.
    expect(preview.lines.join("\n")).toContain(
      "The app uses PostgreSQL, which OpsCrew doesn't run in your cluster with this plan",
    );
    // It offers one inside, and says what that is (feature 125).
    expect(preview.lines.join("\n")).toMatch(
      /can run PostgreSQL in the namespace instead: one copy .* no automatic failover\. An app that can't be down should keep it outside.*keepExternalServices\.postgres: false/,
    );
    expect(preview.warnings.join("\n")).not.toContain("couldn't check");
    // Nothing is written for a preview.
    expect(await exists(deps.paths.files.plan)).toBe(false);
    expect(await exists(bootstrapFile(deps))).toBe(false);
  });

  it("warn that design will write no plan for a login that can change the whole cluster", async () => {
    const deps = await setup();
    const { warnings, options } = await previewDesignOptions(
      deps,
      cluster({ overPrivileged: true }),
    );
    expect(options).toHaveLength(1);
    expect(warnings.join("\n")).toContain("can change the whole cluster");
    expect(warnings.join("\n")).toContain("instead of a plan");
  });

  it("come without the check when the cluster can't be read", async () => {
    const deps = await setup();
    const { warnings, options } = await previewDesignOptions(deps, {
      kubernetes: {
        config: {
          env: {},
          readFile: async () => {
            throw Object.assign(new Error("no such file"), { code: "ENOENT" });
          },
        },
      },
    });
    expect(options).toHaveLength(1);
    expect(warnings.join("\n")).toContain("OpsCrew couldn't check your Kubernetes cluster");
    expect(warnings.join("\n")).toContain("`opscrew provision` checks the login");
  });
});

describe("a design for the user's Kubernetes cluster", () => {
  it("runs Valkey in the namespace for the app's Redis when the user wants it there", async () => {
    const facts = nextPostgresFacts();
    const [postgres] = facts.services;
    const withRedis = {
      ...facts,
      services: [{ ...postgres, kind: "redis", evidence: ["dependency:bullmq"] }],
    } as ProjectFacts;
    const outside = await previewDesignOptions(await setup({ facts: withRedis }), cluster());
    expect(outside.lines.join("\n")).toMatch(
      /can run Valkey for the app's Redis in the namespace instead: .*keepExternalServices\.redis: false/,
    );
    const { plan } = await runDesign(
      await setup({
        facts: withRedis,
        requirements: answers({ keepExternalServices: { redis: false } }),
      }),
      cluster(),
    );
    expect(plan.services).toEqual([expect.objectContaining({ kind: "valkey", enabled: true })]);
    const [service] = plan.services;
    expect(plan.target).toMatchObject({
      databaseVolumes: { [service?.name as string]: { sizeGb: expect.any(Number) } },
    });
  });

  it("writes a valid plan and the file that creates OpsCrew's login", async () => {
    const deps = await setup({ facts: nextPostgresFacts() });
    const { plan, lines } = await runDesign(deps, cluster());
    expect(plan.target).toEqual({
      provider: "kubernetes",
      mode: "kubernetes",
      namespace: "shop",
      clusterKind: "k3s",
      ingressClassName: "traefik",
      networkPolicy: true,
    });
    expect(plan.services).toEqual([]);
    expect(plan.deploy.strategy).toBe("rolling");
    expect(plan.dns).toMatchObject({ domain: "app.example.com", proxied: false });
    expect(plan.observability?.check).toEqual({ enabled: true });
    expect(plan.app.env.find(({ name }) => name === "DATABASE_URL")).toMatchObject({
      source: "user",
      secret: true,
    });
    expect(await readArtifact("plan", deps.paths.files.plan)).toEqual(plan);
    expect(await readFile(bootstrapFile(deps), "utf8")).toContain("opscrew-deployer");
    const said = lines.join("\n");
    expect(said).toContain("kubectl apply -f opscrew/k8s/bootstrap-rbac.yaml");
    expect(said).toContain("until you merge it no image exists");
    expect(said).toContain("Image signing: off (the default)");
    expect(said).toContain("Scheduled check: every 60 minutes");
    // No server: no memory split or server price.
    expect(said).not.toMatch(/Memory on/);
    expect(deps.reporter.text()).toContain(
      "no server cost (you already run this Kubernetes cluster)",
    );
    // The context stays on this computer.
    expect(await readFile(deps.paths.files.plan, "utf8")).not.toContain("context");
  });

  it("promotes nothing into the cluster or from it, before it reads the cluster", async () => {
    // A client that is never called: the refusal comes first.
    const untouched = {
      kubernetes: { client: new Proxy({}, { get: () => expect.unreachable("read the cluster") }) },
    } as unknown as ReturnType<typeof cluster>;
    const deps = await setup();
    await runDesign(deps, cluster());
    const staging = environmentPaths(deps.paths, "staging");
    const prod = await readArtifact("plan", deps.paths.files.plan);
    const promoted = (plan: DeployPlan, name: string, source: string) =>
      DeployPlanSchema.parse({
        ...plan,
        app: { ...plan.app, name: `${plan.app.name}-${name}` },
        dns: { ...plan.dns, domain: `${name}.example.com` },
        environment: { name, deploySource: { from: "promote", source } },
      });
    await writeArtifact("plan", staging.files.plan, promoted(testPlan(), "staging", "prod"));
    const others = await refusal(runDesign(deps, untouched));
    expect(others.message).toBe(
      "staging is promoted from prod, and OpsCrew promotes no release from your Kubernetes cluster. Nothing was written.",
    );
    expect(others.hint).toContain("`opscrew env set staging --from main --branch <branch>`");
    expect(await readArtifact("plan", deps.paths.files.plan)).toEqual(prod);

    await writeArtifact("plan", staging.files.plan, promoted(prod, "staging", "prod"));
    const into = await refusal(runDesign({ ...deps, paths: staging }, untouched));
    expect(into.message).toContain("OpsCrew can't deploy staging with prod's releases");
  });

  it("only reads the cluster", async () => {
    const deps = await setup();
    const fake = new FakeK8sCluster({ namespace: "shop" });
    const before = JSON.stringify([...fake.objects]);
    await runDesign(deps, { kubernetes: { client: fake.createClient() } });
    expect(JSON.stringify([...fake.objects])).toBe(before);
  });

  it("serves through a tunnel behind Cloudflare", async () => {
    const { ingressClassName: _class, ...rest } = CONNECTION;
    const deps = await setup({
      requirements: answers({ dnsProvider: "cloudflare" }),
      connection: { ...rest, tunnel: "cloudflare" },
    });
    const { plan, lines } = await runDesign(deps, cluster());
    expect(plan.target).toMatchObject({ tunnel: "cloudflare" });
    expect(plan.dns.proxied).toBe(true);
    expect(lines.join("\n")).toContain("OpsCrew creates the Cloudflare tunnel");
  });

  it("never drops the Cloudflare Access a server's plan has: it stops, and says why (#761)", async () => {
    const deps = await setup({ requirements: answers({ dnsProvider: "cloudflare" }) });
    const server = testPlan({ domain: "app.example.com" });
    const before = DeployPlanSchema.parse({
      ...server,
      security: {
        ...server.security,
        httpAllowedFrom: "edge",
        cloudflareAccess: { allowedEmails: ["alice@example.com"] },
      },
    });
    await writeArtifact("plan", deps.paths.files.plan, before);
    const error = await refusal(runDesign(deps, cluster()));
    expect(error.message).toContain(
      "security.cloudflareAccess is not supported on Kubernetes targets",
    );
    expect(error.message).toContain("plan.yaml was not changed");
    expect(await readArtifact("plan", deps.paths.files.plan)).toEqual(before);
  });

  it("creates the domain's record in Cloudflare, and signs and tags as answered", async () => {
    const deps = await setup({
      requirements: answers({ dnsProvider: "cloudflare", signImages: true, deployTags: "tag" }),
    });
    const { plan, lines } = await runDesign(deps, cluster());
    expect(plan.supplyChain.sign).toBe(true);
    expect(plan.cicd.deployTags).toEqual({ enabled: true, release: false });
    const said = lines.join("\n");
    expect(said).toContain("OpsCrew creates app.example.com's record in Cloudflare");
    // Nothing is promised of Cloudflare's proxy in front of an Ingress anyone can reach (#761).
    expect(plan.dns.proxied).toBe(false);
    expect(said).toContain("It is DNS only: OpsCrew doesn't manage your cluster's firewall");
    expect(said).toContain("Image signing: on");
    expect(said).toContain("Deploy tags: on");
  });

  it("names the environment's own bootstrap file", async () => {
    const deps = await setup();
    const { plan } = await runDesign(deps, cluster());
    const staging = DeployPlanSchema.parse({
      ...plan,
      environment: { name: "staging" },
      app: { ...plan.app, name: `${plan.app.name}-staging` },
    });
    const file = renderKubernetesBootstrapFile(staging);
    expect(file.path).not.toBe("opscrew/k8s/bootstrap-rbac.yaml");
    expect(file.content).toContain(`kubectl apply -f ${file.path}\n`);
  });

  it("starts the next interview from the Ingress class edited in plan.yaml", async () => {
    const deps = await setup();
    await runDesign(deps, cluster());
    await editPlan(deps, (plan) => ({
      ...plan,
      target: { ...plan.target, ingressClassName: "nginx", tlsSecretName: "shop-tls" },
    }));
    const context = await kubernetesQuestionContext(deps);
    expect(context.previous).toMatchObject({
      ingressClassName: "nginx",
      tlsSecretName: "shop-tls",
    });
    // An answer newer than the plan is the one that counts.
    await writeArtifact("requirements", deps.paths.files.requirements, {
      ...answers(),
      answeredAt: "2099-01-01T00:00:00.000Z",
    });
    expect((await kubernetesQuestionContext(deps)).previous).toEqual(CONNECTION);
  });

  it("keeps what the user set in plan.yaml, and is the same plan again", async () => {
    const deps = await setup();
    await runDesign(deps, cluster());
    await editPlan(deps, (plan) => ({
      ...plan,
      target: {
        ...plan.target,
        ingressClassName: "nginx",
        ingressAnnotations: { "example.com/limit": "10" },
        networkPolicy: false,
      },
      app: { ...plan.app, replicas: 3 },
    }));
    const { plan } = await runDesign(deps, cluster());
    expect(plan.target).toMatchObject({
      ingressClassName: "nginx",
      ingressAnnotations: { "example.com/limit": "10" },
      networkPolicy: false,
    });
    expect(plan.app.replicas).toBe(3);
    const text = await readFile(deps.paths.files.plan, "utf8");
    await runDesign(deps, cluster());
    expect(await readFile(deps.paths.files.plan, "utf8")).toBe(text);
  });
});

describe("a database in the namespace (feature 125)", () => {
  const withDatabase = () =>
    setup({
      facts: nextPostgresFacts(),
      requirements: answers({ keepExternalServices: { postgres: false } }),
    });

  it("is in the plan with its volume, and the login's file has the rights for it", async () => {
    const deps = await withDatabase();
    const { plan, lines } = await runDesign(deps, cluster());
    expect(plan.services).toEqual([
      expect.objectContaining({
        name: "db",
        kind: "postgres",
        enabled: true,
        options: { logins: "separate" },
      }),
    ]);
    expect(plan.target).toMatchObject({ databaseVolumes: { db: { sizeGb: 10 } } });
    expect(plan.app.env.find(({ name }) => name === "DATABASE_URL")).toMatchObject({
      source: "derived",
    });
    const file = await readFile(bootstrapFile(deps), "utf8");
    expect(file).toContain("statefulsets");
    expect(file).toContain("persistentvolumeclaims");
    const said = lines.join("\n");
    expect(said).toContain("one copy on a volume of your cluster, down for a short time");
    expect(said).toContain("10 GiB, on your cluster's default storage class");
    expect(said).toContain("`kubectl get storageclass` shows it");
    expect(said).toContain(
      "`kubectl apply -f opscrew/k8s/bootstrap-rbac.yaml`, unless you already did since the plan has a database",
    );
    // k3s's own class keeps the data on one node.
    expect(said).toContain('usually "local-path"');
    expect(said).toContain("the data is gone when that node is");
    expect(said).not.toContain("which OpsCrew doesn't run in your cluster");
  });

  it("is said in the option, beside what the cluster's owner sees to", async () => {
    const { options } = await previewDesignOptions(await withDatabase(), cluster());
    expect(options[0]?.services.map(({ name }) => name)).toEqual(["db"]);
    const said = options[0]?.tradeoffs.join("\n");
    expect(said).toContain("no automatic failover");
    expect(said).toContain("Nothing backs the database up until you say where its copies go");
    expect(said).not.toContain("Databases remain outside the cluster");
  });

  it("keeps the volume the plan gave it", async () => {
    const deps = await withDatabase();
    await runDesign(deps, cluster());
    const databaseVolumes = { db: { sizeGb: 50, storageClassName: "fast" } };
    await editPlan(deps, (plan) => ({ ...plan, target: { ...plan.target, databaseVolumes } }));
    const { plan, lines } = await runDesign(deps, cluster());
    expect(plan.target).toMatchObject({ databaseVolumes });
    expect(lines.join("\n")).toContain('50 GiB, on the storage class "fast"');
    expect(lines.join("\n")).not.toContain("the data is gone when that node is");
  });

  it("leaves the login's file as it was without one", async () => {
    const deps = await setup({ facts: nextPostgresFacts() });
    await runDesign(deps, cluster());
    const file = await readFile(bootstrapFile(deps), "utf8");
    expect(file).not.toMatch(/statefulsets|persistentvolumeclaims|database/);
  });
});

describe("an app without a web process", () => {
  const worker = () => ({ ...staticSpaFacts(), appKind: "worker" as const });
  const requirements = () => answers({ domain: undefined, dnsProvider: "none" });

  it("gets a plan without a port, an address, an Ingress or a tunnel", async () => {
    const deps = await setup({
      facts: worker(),
      requirements: requirements(),
      connection: { ...CONNECTION, tlsSecretName: "shop-tls" },
    });
    const { plan, lines } = await runDesign(deps, cluster());
    expect(plan.target).toEqual({
      provider: "kubernetes",
      mode: "kubernetes",
      namespace: "shop",
      clusterKind: "k3s",
      networkPolicy: true,
    });
    expect(plan.app).toMatchObject({ healthCheck: { kind: "process" } });
    expect(plan.app.port).toBeUndefined();
    expect(plan.dns).toMatchObject({ provider: "none" });
    const said = lines.join("\n");
    expect(said).toContain("judges its health by its ready pods and the last run of its CronJobs");
    expect(said).not.toContain("Ingress controller's address");
  });

  it("is offered the cluster in the preview, even after a tunnel was answered", async () => {
    const { ingressClassName: _class, ...rest } = CONNECTION;
    const deps = await setup({
      facts: worker(),
      requirements: requirements(),
      connection: { ...rest, tunnel: "cloudflare" },
    });
    const { options } = await previewDesignOptions(deps, cluster());
    expect(options[0]?.tradeoffs.join("\n")).toContain("no Service, no Ingress");
  });
});

describe("what stops a design for the user's Kubernetes cluster", () => {
  it("a login that can change the whole cluster: only the bootstrap file is written", async () => {
    const deps = await setup();
    const error = await refusal(runDesign(deps, cluster({ overPrivileged: true })));
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain('limited to the namespace "shop"');
    expect(error.hint).toContain("kubectl apply -f opscrew/k8s/bootstrap-rbac.yaml");
    expect(error.hint).toContain("kubectl create token opscrew-deployer -n shop");
    expect(await exists(deps.paths.files.plan)).toBe(false);
    expect(await exists(bootstrapFile(deps))).toBe(true);
  });

  it("a namespace GitOps manages", async () => {
    const managed = cluster({
      liveObjects: [
        {
          apiVersion: "apps/v1",
          kind: "Deployment",
          metadata: {
            name: "web",
            namespace: "shop",
            annotations: { "argocd.argoproj.io/tracking-id": "shop:apps/Deployment:shop/web" },
          },
        },
      ],
    });
    for (const run of [previewDesignOptions, runDesign]) {
      const deps = await setup();
      const error = await refusal(run(deps, managed));
      expect(error.code).toBe("PHASE_PRECONDITION");
      expect(error.message).toMatch(/Argo CD|GitOps/);
      expect(await exists(deps.paths.files.plan)).toBe(false);
    }
  });

  it("another cluster than the one the app is deployed to", async () => {
    for (const run of [previewDesignOptions, runDesign]) {
      const deps = await setup();
      await writeKubernetesRecord(deps.paths, {
        namespace: "shop",
        clusterServer: "https://k8s.example.com:6443",
        clusterCaSha256: "b".repeat(64),
        updatedAt: "2026-12-29T12:00:00.000Z",
      });
      const error = await refusal(run(deps, cluster()));
      expect(error.code).toBe("PHASE_PRECONDITION");
      expect(error.message).toContain("does not match the recorded cluster");
      expect(await exists(deps.paths.files.plan)).toBe(false);
    }
  });

  it.each([
    ["eks", "or bind an IAM role to"],
    ["gke", "or bind a service account to"],
    ["aks", "or bind an Entra ID identity to"],
  ] as const)("names the identity of %s", (clusterKind, said) => {
    expect(restrictedLoginSteps({ namespace: "shop", clusterKind }, "file.yaml")).toContain(said);
  });

  it("no answers about the cluster", async () => {
    const deps = await setup({ connection: null });
    const error = await refusal(runDesign(deps, cluster()));
    expect(error).toMatchObject({ code: "PHASE_PRECONDITION" });
    expect(error.hint).toContain("opscrew interview");
  });

  it("a tunnel without a domain on Cloudflare", async () => {
    const { ingressClassName: _class, ...rest } = CONNECTION;
    const deps = await setup({ connection: { ...rest, tunnel: "cloudflare" } });
    const error = await refusal(runDesign(deps, cluster()));
    expect(error.message).toContain("A Cloudflare tunnel needs a domain");
  });

  it("another engine than Valkey for the app's Redis", async () => {
    const facts = nextPostgresFacts();
    const [postgres] = facts.services;
    const redis = { ...postgres, kind: "redis", evidence: ["compose-image:dragonfly"] };
    const deps = await setup({
      facts: { ...facts, services: [redis] } as ProjectFacts,
      requirements: answers({ keepExternalServices: { redis: false } }),
    });
    expect((await refusal(runDesign(deps, cluster()))).message).toContain(
      "OpsCrew runs no redis there",
    );
  });

  it("a service OpsCrew can't run there", async () => {
    const facts = nextPostgresFacts();
    const [postgres] = facts.services;
    const deps = await setup({
      facts: { ...facts, services: [{ ...postgres, kind: "amqp" }] } as ProjectFacts,
      requirements: answers({ keepExternalServices: { amqp: false } }),
    });
    const error = await refusal(runDesign(deps, cluster()));
    expect(error.message).toContain("OpsCrew runs no amqp there");
    expect(error.hint).toContain("keepExternalServices.amqp: true");
  });

  it("an app deployed on a server, or in the cluster when a server is asked for", async () => {
    const deployed = "2026-12-29T12:00:00.000Z";
    const deps = await setup();
    await runDesign(deps, cluster());
    await editPlan(deps, (plan) => ({
      ...plan,
      deployment: { ...plan.deployment, lastApplyAt: deployed },
    }));
    await writeKubernetesRecord(deps.paths, {
      namespace: "shop",
      clusterServer: "https://k8s.example.com:6443",
      clusterCaSha256: "a".repeat(64),
      updatedAt: deployed,
    });
    await writeArtifact("requirements", deps.paths.files.requirements, makeRequirements());
    const error = await refusal(runDesign(deps));
    expect(error.message).toContain("deployed in your Kubernetes cluster");
    expect(error.hint).toContain("to or from your Kubernetes cluster");
    expect(error.hint).not.toContain("retarget");
  });
});
