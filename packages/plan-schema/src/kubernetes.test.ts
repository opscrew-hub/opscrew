import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  DeployPlanSchema,
  DeployProviderSchema,
  isKubernetesProvider,
  isKubernetesTarget,
  KUBERNETES_CLUSTER_KINDS,
  KubernetesHpaSchema,
  KubernetesTargetSchema,
  readArtifact,
  releaseLimitMinutes,
  VpsProviderSchema,
} from "./index";

const PLAN_FIXTURE = path.resolve(import.meta.dirname, "__fixtures__/plan.yaml");

const K8S_TARGET = {
  provider: "kubernetes",
  mode: "kubernetes",
  namespace: "acme-prod",
  clusterKind: "k3s",
} as const;

async function baseK8sPlan(overrides: Record<string, unknown> = {}) {
  const base = await readArtifact("plan", PLAN_FIXTURE);
  return {
    ...base,
    services: [],
    externalServices: ["postgres", "stripe"],
    target: {
      provider: "kubernetes" as const,
      mode: "kubernetes" as const,
      namespace: "acme-prod",
      clusterKind: "eks" as const,
    },
    ...overrides,
  };
}

describe("KubernetesTargetSchema and DeployPlanSchema Kubernetes rules (FR-11101)", () => {
  it("registers kubernetes in DeployProviderSchema and NOT in VpsProviderSchema", () => {
    expect(DeployProviderSchema.safeParse("kubernetes").success).toBe(true);
    expect(VpsProviderSchema.safeParse("kubernetes").success).toBe(false);
    expect(isKubernetesProvider("kubernetes")).toBe(true);
    expect(isKubernetesProvider("portainer")).toBe(false);
  });

  it.each(KUBERNETES_CLUSTER_KINDS)(
    "accepts valid Kubernetes plan for clusterKind %j with defaults",
    async (clusterKind) => {
      const plan = await baseK8sPlan({
        target: {
          provider: "kubernetes",
          namespace: "my-app-prod",
          clusterKind,
        },
      });
      const parsed = DeployPlanSchema.parse(plan);
      expect(isKubernetesTarget(parsed.target)).toBe(true);
      if (isKubernetesTarget(parsed.target)) {
        expect(parsed.target.mode).toBe("kubernetes");
        expect(parsed.target.networkPolicy).toBe(true);
        expect(parsed.target.clusterKind).toBe(clusterKind);
        expect(parsed.target.ingressClassName).toBeUndefined();
      }
    },
  );

  it("accepts Ingress options, Cloudflare tunnel, workers, CronJobs, releaseCommand, fixed replicas, and HPA", async () => {
    const withIngressAndHpa = await baseK8sPlan({
      app: {
        ...(await readArtifact("plan", PLAN_FIXTURE)).app,
        releaseCommand: "npx prisma migrate deploy",
      },
      processes: {
        workers: [
          { name: "jobs", command: "node dist/worker.js", source: "user", count: 2, memoryMb: 256 },
        ],
        cron: [{ name: "cleanup", schedule: "0 3 * * *", command: "node dist/cleanup.js" }],
      },
      target: {
        provider: "kubernetes",
        mode: "kubernetes",
        namespace: "acme-prod",
        clusterKind: "gke",
        ingressClassName: "traefik",
        ingressAnnotations: { "traefik.ingress.kubernetes.io/router.entrypoints": "websecure" },
        tlsSecretName: "acme-origin-tls",
        networkPolicy: false,
        hpa: {
          minReplicas: 2,
          maxReplicas: 10,
          targetCpuPercent: 75,
          targetMemoryPercent: 80,
          scaleDownStabilizationSeconds: 300,
        },
      },
    });
    expect(DeployPlanSchema.safeParse(withIngressAndHpa).success).toBe(true);

    const withTunnelAndFixedReplicas = await baseK8sPlan({
      app: {
        ...(await readArtifact("plan", PLAN_FIXTURE)).app,
        replicas: 3,
      },
      target: {
        provider: "kubernetes",
        mode: "kubernetes",
        namespace: "acme-k3s",
        clusterKind: "k3s",
        tunnel: "cloudflare",
      },
    });
    expect(DeployPlanSchema.safeParse(withTunnelAndFixedReplicas).success).toBe(true);
  });

  it("accepts gitlab-ci (skipping SSH pipeline checks) and deploy.releaseTimeoutMinutes, and refuses unsupported CI hosts", async () => {
    const base = await readArtifact("plan", PLAN_FIXTURE);
    const withGitLabAndTimeout = await baseK8sPlan({
      app: {
        ...base.app,
        releaseCommand: "npx prisma migrate deploy",
      },
      deploy: {
        ...base.deploy,
        releaseTimeoutMinutes: 45,
      },
      cicd: {
        ...base.cicd,
        provider: "gitlab-ci",
        workflowPath: ".gitlab-ci.yml",
        registry: "gitlab-registry",
      },
      target: {
        provider: "kubernetes",
        mode: "kubernetes",
        namespace: "acme-prod",
        clusterKind: "k3s",
        tunnel: "cloudflare",
      },
    });
    const gitlabResult = DeployPlanSchema.safeParse(withGitLabAndTimeout);
    expect(gitlabResult.success).toBe(true);
    if (gitlabResult.success) {
      expect(gitlabResult.data.cicd.provider).toBe("gitlab-ci");
      expect(gitlabResult.data.deploy.releaseTimeoutMinutes).toBe(45);
    }

    // The pipeline's login to a managed cluster lasts an hour, so its release command gets less.
    for (const clusterKind of ["eks", "gke", "aks"] as const) {
      const managed = { ...withGitLabAndTimeout, target: { ...K8S_TARGET, clusterKind } };
      expect(DeployPlanSchema.safeParse(managed).success).toBe(true);
      const longer = DeployPlanSchema.safeParse({
        ...managed,
        deploy: { ...managed.deploy, releaseTimeoutMinutes: 46 },
      });
      expect(longer.error?.issues.map((i) => `${i.path.join(".")} ${i.message}`)).toEqual([
        expect.stringMatching(
          /^deploy\.releaseTimeoutMinutes can be at most 45 on Amazon EKS, .* login to the cluster lasts an hour/,
        ),
      ]);
      expect(releaseLimitMinutes({ target: managed.target, deploy: {} })).toBe(45);
    }
    expect(releaseLimitMinutes({ target: K8S_TARGET, deploy: {} })).toBe(60);

    const withUnsupportedCi = await baseK8sPlan({
      cicd: {
        ...base.cicd,
        provider: "forgejo-actions",
        workflowPath: ".forgejo/workflows/opscrew-deploy.yml",
        registry: "forgejo-registry",
      },
    });
    const unsupportedResult = DeployPlanSchema.safeParse(withUnsupportedCi);
    expect(unsupportedResult.success).toBe(false);
    expect(unsupportedResult.error?.issues.some((i) => i.path.join(".") === "cicd.provider")).toBe(
      true,
    );
  });

  it.each(["", "UPPER", "-leading", "trailing-", "has space", "a".repeat(64), "a.b"])(
    "refuses invalid Kubernetes namespace %j",
    (badNamespace) => {
      const result = KubernetesTargetSchema.safeParse({
        provider: "kubernetes",
        namespace: badNamespace,
        clusterKind: "eks",
      });
      expect(result.success, badNamespace).toBe(false);
    },
  );

  it("refuses invalid HPA bounds", () => {
    expect(KubernetesHpaSchema.safeParse({ minReplicas: 0, maxReplicas: 2 }).success).toBe(false);
    expect(KubernetesHpaSchema.safeParse({ minReplicas: 1, maxReplicas: 51 }).success).toBe(false);
    expect(KubernetesHpaSchema.safeParse({ minReplicas: 5, maxReplicas: 3 }).success).toBe(false);
    expect(
      KubernetesHpaSchema.safeParse({ minReplicas: 1, maxReplicas: 5, targetCpuPercent: 0 })
        .success,
    ).toBe(false);
    expect(
      KubernetesHpaSchema.safeParse({ minReplicas: 1, maxReplicas: 5, targetCpuPercent: 101 })
        .success,
    ).toBe(false);
    expect(
      KubernetesHpaSchema.safeParse({ minReplicas: 1, maxReplicas: 5, targetMemoryPercent: 0 })
        .success,
    ).toBe(false);
    expect(
      KubernetesHpaSchema.safeParse({
        minReplicas: 1,
        maxReplicas: 5,
        scaleDownStabilizationSeconds: 0,
      }).success,
    ).toBe(false);
    expect(
      KubernetesHpaSchema.safeParse({
        minReplicas: 1,
        maxReplicas: 5,
        scaleDownStabilizationSeconds: 3601,
      }).success,
    ).toBe(false);
    // Valid minimal HPA (uses sensible renderer default for CPU target)
    expect(KubernetesHpaSchema.safeParse({ minReplicas: 1, maxReplicas: 50 }).success).toBe(true);
  });

  it("refuses app.replicas when target.hpa is set, refuses app.replicas > 1 with app.single, and refuses target.hpa with app.single or no web port", async () => {
    const base = await readArtifact("plan", PLAN_FIXTURE);
    const withReplicasAndHpa = await baseK8sPlan({
      app: { ...base.app, replicas: 2 },
      target: {
        provider: "kubernetes",
        mode: "kubernetes",
        namespace: "acme-prod",
        clusterKind: "aks",
        hpa: { minReplicas: 2, maxReplicas: 5, targetCpuPercent: 70 },
      },
    });
    const r1 = DeployPlanSchema.safeParse(withReplicasAndHpa);
    expect(r1.success).toBe(false);
    expect(r1.error?.issues.some((i) => i.path.join(".") === "app.replicas")).toBe(true);

    const withSingleAndReplicas = await baseK8sPlan({
      app: { ...base.app, single: true, replicas: 2 },
      deploy: { ...base.deploy, strategy: "recreate" },
      target: {
        provider: "kubernetes",
        mode: "kubernetes",
        namespace: "acme-prod",
        clusterKind: "eks",
      },
    });
    const rSingle = DeployPlanSchema.safeParse(withSingleAndReplicas);
    expect(rSingle.success).toBe(false);
    expect(rSingle.error?.issues.some((i) => i.path.join(".") === "app.replicas")).toBe(true);

    const withSingle = await baseK8sPlan({
      app: { ...base.app, single: true },
      deploy: { ...base.deploy, strategy: "recreate" },
      target: {
        provider: "kubernetes",
        mode: "kubernetes",
        namespace: "acme-prod",
        clusterKind: "eks",
        hpa: { minReplicas: 1, maxReplicas: 3, targetCpuPercent: 70 },
      },
    });
    const r2 = DeployPlanSchema.safeParse(withSingle);
    expect(r2.success).toBe(false);
    expect(r2.error?.issues.some((i) => i.path.join(".") === "target.hpa")).toBe(true);

    const { port: _port, healthPath: _healthPath, ...noPortApp } = base.app;
    const withoutWebPort = await baseK8sPlan({
      app: { ...noPortApp, healthCheck: { kind: "process" } },
      dns: { provider: "none", proxied: false },
      security: { httpAllowedFrom: "any", wafCustomRules: false },
      target: {
        provider: "kubernetes",
        mode: "kubernetes",
        namespace: "acme-prod",
        clusterKind: "eks",
        hpa: { minReplicas: 1, maxReplicas: 3, targetCpuPercent: 70 },
      },
    });
    const r3 = DeployPlanSchema.safeParse(withoutWebPort);
    expect(r3.success).toBe(false);
    expect(r3.error?.issues.some((i) => i.path.join(".") === "target.hpa")).toBe(true);
  });

  it("runs an app without a web process, with no domain, tunnel, HPA or LinuxGSM check", async () => {
    const base = await readArtifact("plan", PLAN_FIXTURE);
    const { port: _port, healthPath: _healthPath, ...noPortApp } = base.app;
    const worker = async (overrides: Record<string, unknown> = {}) =>
      DeployPlanSchema.safeParse(
        await baseK8sPlan({
          app: { ...noPortApp, healthCheck: { kind: "process" } },
          deploy: { ...base.deploy, strategy: "recreate" },
          dns: { provider: "none", proxied: false },
          security: { httpAllowedFrom: "any", wafCustomRules: false },
          ...overrides,
        }),
      );
    const refusedAt = async (overrides: Record<string, unknown>) =>
      (await worker(overrides)).error?.issues.map((issue) => issue.path.join(".")) ?? [];
    const target = {
      provider: "kubernetes",
      mode: "kubernetes",
      namespace: "acme-prod",
      clusterKind: "k3s",
    };

    expect((await worker()).error?.issues).toBeUndefined();
    expect(await refusedAt({ dns: { provider: "none", domain: "a.example.com" } })).toContain(
      "dns.domain",
    );
    expect(await refusedAt({ target: { ...target, tunnel: "cloudflare" } })).toContain(
      "target.tunnel",
    );
    const hpa = { minReplicas: 1, maxReplicas: 3, targetCpuPercent: 70 };
    expect(await refusedAt({ target: { ...target, hpa } })).toContain("target.hpa");
    expect(await refusedAt({ app: { ...noPortApp, healthCheck: { kind: "linuxgsm" } } })).toContain(
      "app.healthCheck.kind",
    );
    expect(await refusedAt({ deploy: { ...base.deploy, strategy: "rolling" } })).toContain(
      "deploy.strategy",
    );
  });

  it("refuses in-cluster self-hosted databases in plan.services", async () => {
    const base = await readArtifact("plan", PLAN_FIXTURE);
    const withDb = await baseK8sPlan({
      services: base.services,
    });
    const result = DeployPlanSchema.safeParse(withDb);
    expect(result.success).toBe(false);
    const issue = result.error?.issues.find((i) => i.path.join(".") === "services.0");
    expect(issue?.message).toMatch(/self-hosted databases/i);
  });

  it("refuses target.tunnel: cloudflare without Cloudflare DNS and domain", async () => {
    const plan = await baseK8sPlan({
      dns: { provider: "none", proxied: false },
      security: { httpAllowedFrom: "any", wafCustomRules: false },
      target: {
        provider: "kubernetes",
        mode: "kubernetes",
        namespace: "acme-prod",
        clusterKind: "k3s",
        tunnel: "cloudflare",
      },
    });
    const result = DeployPlanSchema.safeParse(plan);
    expect(result.success).toBe(false);
    expect(result.error?.issues.some((i) => i.path.join(".") === "target.tunnel")).toBe(true);
  });

  it.each([
    ["a tunnel", { tunnel: "cloudflare" }, true],
    ["an Ingress behind Cloudflare's proxy", {}, true],
    ["an Ingress whose record is DNS only", {}, false],
  ])("refuses a login of OpsCrew's in front of the app with %s", async (_what, target, proxied) => {
    const refused = async (security: Record<string, unknown>) =>
      DeployPlanSchema.safeParse(
        await baseK8sPlan({
          target: { ...K8S_TARGET, ...target },
          dns: { provider: "cloudflare", domain: "app.example.com", proxied },
          security: { httpAllowedFrom: proxied ? "edge" : "any", ...security },
        }),
      ).error?.issues.map(({ path: at, message }) => `${at.join(".")} ${message}`) ?? [];
    expect(await refused({})).toEqual([]);
    // Its advice is one a cluster can follow: no password of OpsCrew's, which has no proxy there.
    expect(await refused({ cloudflareAccess: { allowedEmails: ["alice@example.com"] } })).toEqual([
      expect.stringMatching(
        /^security\.cloudflareAccess is not supported on Kubernetes targets .*use a login in the app or in your Ingress controller, or deploy the app on a server target$/,
      ),
    ]);
    expect(await refused({ basicAuth: { username: "reviewer" } })).toEqual([
      expect.stringMatching(/^security\.basicAuth .*not "kubernetes"/),
    ]);
  });

  it("refuses every VPS/host-only field on a Kubernetes target", async () => {
    const base = await readArtifact("plan", PLAN_FIXTURE);
    const cases: readonly [string, Record<string, unknown>, string][] = [
      ["dataEncryption", { dataEncryption: { backing: "file", sizeGb: 10 } }, "dataEncryption"],
      [
        "servers",
        {
          servers: [
            {
              name: "extra",
              target: {
                provider: "hetzner",
                mode: "vps-compose",
                location: "nbg1",
                serverType: "cpx22",
                backups: false,
              },
            },
          ],
        },
        "servers",
      ],
      ["network", { network: { kind: "wireguard", cidr: "10.99.0.0/24" } }, "network"],
      ["deploy.snapshots", { deploy: { ...base.deploy, snapshots: true } }, "deploy.snapshots"],
      ["snapshots", { snapshots: { schedule: { at: "03:00", keep: 7 } } }, "snapshots"],
      [
        "scaling.loadBalancer",
        { scaling: { loadBalancer: { kind: "edge", policy: "round_robin" } } },
        "scaling.loadBalancer",
      ],
      ["scaling.canary", { scaling: { canary: { enabled: true } } }, "scaling.canary"],
      [
        "scaling.crashLoopRollback",
        {
          scaling: {
            crashLoopRollback: {
              enabled: true,
              restartThreshold: 3,
              observationWindowSeconds: 300,
            },
          },
        },
        "scaling.crashLoopRollback",
      ],
      [
        "scaling.autoscale",
        {
          scaling: {
            autoscale: {
              enabled: true,
              statelessCopies: ["copy-2"],
              metric: "cpu_percent",
              scaleOutAbove: 75,
              scaleInBelow: 25,
              cooldownSeconds: 300,
              minCopies: 1,
              maxCopies: 3,
              monthlyBudgetCap: { amount: 50, currency: "EUR" },
            },
          },
        },
        "scaling.autoscale",
      ],
      [
        "scaling.pool",
        {
          scaling: {
            pool: {
              provider: "hetzner",
              location: "nbg1",
              sizes: [],
              slots: [],
            },
          },
        },
        "scaling.pool",
      ],
      [
        "scaling.workerAutoscale",
        {
          processes: {
            workers: [
              {
                name: "jobs",
                command: "node dist/worker.js",
                source: "user",
                count: 1,
                memoryMb: 256,
              },
            ],
            cron: [],
          },
          scaling: {
            workerAutoscale: {
              monthlyBudgetCap: { amount: 50, currency: "EUR" },
              workers: [
                {
                  worker: "jobs",
                  copies: ["worker-2"],
                  minCopies: 1,
                  maxCopies: 2,
                  backlog: {
                    command: "node dist/queue-depth.js",
                    unit: "jobs",
                    scaleOutAbove: 100,
                    scaleInBelow: 10,
                  },
                  monthlyShare: { amount: 25, currency: "EUR" },
                },
              ],
            },
          },
        },
        "scaling.workerAutoscale",
      ],
      ["tuning", { tuning: { host: { "net.core.somaxconn": 4096 } } }, "tuning"],
      [
        "adminPorts",
        {
          adminPorts: {
            pages: [{ name: "admin", port: 8080, protocol: "tcp", access: "mesh" }],
          },
        },
        "adminPorts",
      ],
      ["gameServer", { gameServer: { runtime: "docker" } }, "gameServer"],
      [
        "mailServer",
        {
          mailServer: {
            hostname: "mail.example.com",
            domain: "example.com",
            timezone: "UTC",
            version: "2026-01",
          },
        },
        "mailServer",
      ],
      [
        "gitea",
        {
          gitea: {
            enabled: false,
            version: "1.22.0",
            hostname: "git.example.com",
            adminEmail: "admin@example.com",
          },
        },
        "gitea",
      ],
      [
        "headscale",
        { headscale: { enabled: false, version: "0.23.0", hostname: "vpn.example.com" } },
        "headscale",
      ],
      ["portainer", { portainer: { enabled: false, version: "2.21.0" } }, "portainer"],
      [
        "companions",
        {
          companions: [
            {
              name: "sidecar",
              image: {
                repository: "ghcr.io/example/sidecar",
                tag: "1.0.0",
                digest: `sha256:${"a".repeat(64)}`,
              },
              memoryMb: 128,
            },
          ],
        },
        "companions",
      ],
      ["storage", { storage: { files: { dir: "uploads" } } }, "storage"],
    ];

    for (const [label, override, expectedPath] of cases) {
      const plan = await baseK8sPlan(override);
      const result = DeployPlanSchema.safeParse(plan);
      expect(result.success, `expected ${label} to be refused`).toBe(false);
      const matching = result.error?.issues.find((i) => i.path.join(".") === expectedPath);
      expect(
        matching,
        `expected issue at ${expectedPath} for ${label}, got: ${JSON.stringify(result.error?.issues.map((i) => i.path.join(".")))}`,
      ).toBeDefined();
      if (label === "scaling.pool") {
        expect(matching?.message, `label=${label}`).toMatch(/is refused on a Kubernetes target/);
      }
    }
  });
});
