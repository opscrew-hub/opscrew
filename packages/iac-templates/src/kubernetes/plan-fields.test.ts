/*
 * Every field a plan on a Kubernetes cluster may have, by who reads it (Feature 111, T11107).
 * A field that the plan's schema gets and nobody lists here fails the first test: render it
 * (`renderKubernetesManifests`), refuse it (`requireKubernetesSupport` / `checkKubernetesTarget`),
 * or say here why neither is needed. A field Kubernetes leaves out silently is a bug.
 */
import { readFileSync } from "node:fs";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { testPlan, testServices } from "../__fixtures__/plans";
import { renderKubernetesManifests, requireKubernetesSupport } from "./index";

type Node = {
  $ref?: string;
  anyOf?: Node[];
  oneOf?: Node[];
  allOf?: Node[];
  properties?: Record<string, Node>;
  items?: Node;
  additionalProperties?: Node | boolean;
  const?: unknown;
};

const SCHEMA = JSON.parse(
  readFileSync(new URL("../../../plan-schema/schemas/plan.schema.json", import.meta.url), "utf8"),
) as Node;

/** The path of every value in a Kubernetes plan: `[]` for a list's items, `*` for free keys. */
function planFields(): string[] {
  const found = new Set<string>();
  const walk = (node: Node, path: string, seen: readonly string[]): void => {
    if (node.$ref !== undefined) {
      if (seen.includes(node.$ref)) return;
      const at = node.$ref
        .split("/")
        .slice(1)
        .reduce((here, key) => (here as Record<string, unknown>)[key], SCHEMA as unknown);
      walk(at as Node, path, [...seen, node.$ref]);
      return;
    }
    const choices = [...(node.anyOf ?? []), ...(node.oneOf ?? []), ...(node.allOf ?? [])];
    for (const each of choices) {
      const provider = each.properties?.provider?.const;
      if (path === "target" && provider !== "kubernetes") continue;
      walk(each, path, seen);
    }
    if (node.properties !== undefined) {
      for (const [key, value] of Object.entries(node.properties)) {
        walk(value, path === "" ? key : `${path}.${key}`, seen);
      }
    } else if (node.items !== undefined) {
      walk(node.items, `${path}[]`, seen);
    } else if (typeof node.additionalProperties === "object") {
      walk(node.additionalProperties, `${path}.*`, seen);
    } else if (choices.length === 0) {
      found.add(path.replace(/\[\]$/, ""));
    }
  };
  walk(SCHEMA, "", []);
  return [...found];
}

/** `under("a.b", "c d")`: `a.b.c` and `a.b.d`. */
const under = (at: string, names: string) => names.split(" ").map((name) => `${at}.${name}`);

/** `renderKubernetesManifests` reads it, proven below. */
const RENDERED = [
  ...under("app", "name key port healthPath single replicas releaseCommand capAdd memoryMb"),
  ...under("deploy", "strategy drainSeconds"),
  ...under("processes.workers[]", "name command count single stopGraceSeconds memoryMb enabled"),
  ...under("processes.cron[]", "name schedule command route enabled"),
  ...under("dns", "domain www"),
  ...under(
    "target",
    "provider namespace ingressClassName ingressAnnotations.* tlsSecretName networkPolicy tunnel",
  ),
  ...under(
    "target.hpa",
    "minReplicas maxReplicas targetCpuPercent targetMemoryPercent scaleDownStabilizationSeconds",
  ),
  ...under("target.databaseVolumes.*", "sizeGb storageClassName"),
  "environment.name",
];

/** Refused by `requireKubernetesSupport`, each tested below. */
const REFUSED = [
  "security.sshAllowedCidrs",
  "app.publicPorts[].**",
  // Takes effect only beside a public port.
  "app.publicPortsIpv6",
  "app.dependsOn",
  "environment.previews.**",
  "environment.encryptedEnvFile",
  "environment.encryptedFiles[].**",
  ...under("environment.deploySource", "source requiredChecks"),
];

/** Refused by `DeployPlanSchema` on Kubernetes targets, by `checkKubernetesTarget` for most. */
const REFUSED_BY_SCHEMA = [
  // All but a database OpsCrew runs in a cluster, which `databases.test.ts` renders (feature 125).
  "services[].**",
  "dataEncryption.**",
  "servers[].**",
  "network.**",
  "deploy.snapshots",
  // Currently refused by checkHealthTimeout / checkReleaseTimeout in @opscrew/plan-schema on kubernetes.
  "deploy.healthTimeoutSeconds",
  "deploy.releaseTimeoutMinutes",
  "snapshots.**",
  "scaling.**",
  "tuning[].**",
  "adminPorts[].**",
  "gameServer.**",
  "mailServer.**",
  "gitea.**",
  "headscale.**",
  "portainer.**",
  "companions[].**",
  "storage.**",
  // Each names a server from `servers`, which is refused on Kubernetes.
  "app.servers",
  "processes.workers[].servers",
  "app.healthCheck.**",
  // `checkEnvironmentProtection`: OpsCrew puts no login of its own in front of a cluster's app.
  "security.basicAuth.**",
  "security.cloudflareAccess.**",
];

/** The app's image, its Dockerfile and the CI/CD workflow that builds and deploys it. */
const BUILD = [
  ...under("app", "buildContext dockerfile sharedPaths"),
  ...under("app.env[]", "name buildArg buildSecret"),
  ...under("app.build", "builder chosen reason automatic workdir webRoot probe githubToken"),
  ...under("app.build", "phpRuntime pythonRuntime rubyRuntime jsRuntime denoPermissions"),
  ...under("app.build.runtime", "language version"),
  ...under("app.build", "phpExtensions phpSwooleExtension phpVersion phpWorkers phpTaskWorkers"),
  ...under("app.build", "phpMaxRequests phpWorkerMemoryMb phpMemoryLimitMb phpConfigCache"),
  ...under("app.build", "phpRequestTimeoutSeconds phpSkipPostAutoloadScripts"),
  ...under("app.build", "phpAuthoritativeAutoload phpSymfonyBuildWarmup"),
  ...under("app.build", "pythonInterface pythonWorkers pythonWorkerMemoryMb pythonMaxRequests"),
  ...under("app.build", "rubyVersion rubyWorkers rubyThreads rubyYjit rubyJemalloc"),
  ...under("app.build", "jvmMaxRamPercentage javaNativeImage goCgoEnabled dotnetNativeAot"),
  ...under("app.build", "elixirVersion otpVersion"),
  ...under("cicd", "provider workflowPath registry host registryHost pool runnerLabels branch"),
  "cicd.skipPaths",
  ...under("cicd.deployTags", "enabled release"),
  ...under("cicd.imageRetention", "enabled keep"),
  "security.imageScan",
  "supplyChain.sign",
  ...under("environment", "runner build secrets"),
  ...under("environment.runnerHost", "name arch"),
  "environment.deploySource.from",
  "target.clusterKind",
];

/** `opscrew provision`, `design`, `status`, `logs`, `drift`, `rollback`, `rotate`, `destroy` read it. */
const COMMANDS = [
  ...under("app.env[]", "secret source optional"),
  ...under("app.migrations", "tool status down"),
  ...under("infra", "engine dir stateEncryption"),
  "credentials.maxAgeDays",
  ...under("deploy", "keepSnapshots snapshotStop"),
  "externalServices",
  "observability.**",
];

/** Owned by the cluster's ingress controller / DNS provider or configured via `target.ingressAnnotations`. */
const EXPLAINED = [
  "app.maxBodyMb",
  // Read by the policy checks (`@opscrew/secops`), not the manifests.
  "app.streaming",
  ...under("dns", "provider edge zone proxied"),
  ...under("dns.registration", "registrar registeredAt expiresAt autoRenew privacy dnssec"),
  ...under("security", "httpAllowedFrom wafCustomRules wordpressXmlrpc probeRule"),
];

/** Metadata written by design or commands that does not alter rendered manifests. */
const RECORDS = [
  "schemaVersion",
  "createdAt",
  "updatedAt",
  "designOption",
  "target.mode",
  "deploy.reason",
  "processes.workers[].source",
  "cost.**",
  "codeChanges[].**",
  "approvals[].**",
  "deployment.**",
  "retarget.**",
  "cloudflareMove.**",
  "move.**",
];

const LISTED = [
  ...RENDERED,
  ...REFUSED,
  ...REFUSED_BY_SCHEMA,
  ...BUILD,
  ...COMMANDS,
  ...EXPLAINED,
  ...RECORDS,
];

const covers = (entry: string, field: string) =>
  entry.endsWith(".**") ? field.startsWith(entry.slice(0, -2)) : entry === field;

/** `value` behind a proxy that records every property path read into `read`. */
function watched<T>(value: T, read: Set<string>, path = ""): T {
  if (typeof value !== "object" || value === null) return value;
  return new Proxy(value as object, {
    get(target, key, receiver) {
      const got = Reflect.get(target, key, receiver) as unknown;
      if (typeof key !== "string" || typeof got === "function") return got;
      if (Array.isArray(target)) {
        return /^\d+$/.test(key) ? watched(got, read, `${path}[]`) : got;
      }
      const at = path === "" ? key : `${path}.${key}`;
      read.add(at);
      return watched(got, read, at);
    },
  }) as T;
}

const IMAGE = `ghcr.io/acme/shop@sha256:${"a".repeat(64)}`;

function k8s(fields: Record<string, unknown> = {}): DeployPlan {
  const base = testPlan({ postgres: false, domain: "shop.example.com" });
  const { snapshots: _dropSnapshots, ...deploy } = base.deploy;
  return DeployPlanSchema.parse({
    ...base,
    deploy,
    services: [],
    externalServices: ["postgres"],
    target: {
      provider: "kubernetes",
      mode: "kubernetes",
      namespace: "shop-prod",
      clusterKind: "eks",
    },
    ...fields,
  });
}

describe("the fields of a plan on a Kubernetes cluster (T11107)", () => {
  it("lists every field in plan.schema.json so no new field is silently ignored", () => {
    const fields = planFields();
    expect(fields.length).toBeGreaterThan(250);
    const missing = fields.filter((field) => !LISTED.some((entry) => covers(entry, field)));
    expect(missing, "nothing says what Kubernetes does with these fields").toEqual([]);
    const gone = LISTED.filter((entry) => !fields.some((field) => covers(entry, field)));
    expect(gone, "the plan schema no longer has these fields").toEqual([]);
    expect(new Set(LISTED).size).toBe(LISTED.length);
  });

  it("reads every field listed in RENDERED", () => {
    const read = new Set<string>();
    const render = (plan: DeployPlan) =>
      renderKubernetesManifests(watched(plan, read), { image: IMAGE });

    // Plan 1: fixed replicas, Ingress with class + annotations + TLS, workers, cron (cmd + route), releaseCommand, env, key.
    const base = k8s();
    render(
      k8s({
        app: {
          ...base.app,
          name: "shop-staging",
          key: "shop",
          replicas: 2,
          memoryMb: 512,
          capAdd: ["NET_BIND_SERVICE"],
          releaseCommand: "npx prisma migrate deploy",
        },
        deploy: {
          ...base.deploy,
          strategy: "rolling",
          drainSeconds: 30,
        },
        environment: { name: "staging" },
        dns: {
          provider: "cloudflare",
          domain: "example.com",
          zone: "example.com",
          proxied: true,
          www: true,
        },
        target: {
          provider: "kubernetes",
          mode: "kubernetes",
          namespace: "shop-staging",
          clusterKind: "k3s",
          ingressClassName: "traefik",
          ingressAnnotations: { "traefik.ingress.kubernetes.io/router.entrypoints": "websecure" },
          tlsSecretName: "shop-tls",
          networkPolicy: true,
        },
        processes: {
          workers: [
            {
              name: "mail",
              command: "node dist/mail.js",
              source: "user",
              count: 2,
              single: false,
              stopGraceSeconds: 45,
              memoryMb: 256,
              enabled: true,
            },
          ],
          cron: [
            {
              name: "cleanup",
              schedule: "0 3 * * *",
              command: "node dist/cleanup.js",
              enabled: true,
            },
            { name: "ping", schedule: "*/5 * * * *", route: "/tick", enabled: true },
          ],
        },
      }),
    );

    // Plan 2: HPA + Cloudflare tunnel.
    render(
      k8s({
        app: { ...base.app, memoryMb: 512 },
        target: {
          provider: "kubernetes",
          mode: "kubernetes",
          namespace: "shop-prod",
          clusterKind: "gke",
          tunnel: "cloudflare",
          networkPolicy: false,
          hpa: {
            minReplicas: 2,
            maxReplicas: 8,
            targetCpuPercent: 75,
            targetMemoryPercent: 80,
            scaleDownStabilizationSeconds: 300,
          },
        },
      }),
    );

    // Plan 3: single-copy web app with recreate strategy and no domain.
    render(
      k8s({
        app: {
          ...base.app,
          single: true,
        },
        deploy: { ...base.deploy, strategy: "recreate" },
        dns: { provider: "none", proxied: false },
      }),
    );

    // Plan 4: a database in the namespace.
    render(
      k8s({
        services: testServices({ postgres: true }).map((service) => ({
          ...service,
          options: { logins: "separate" },
        })),
        externalServices: [],
        target: {
          provider: "kubernetes",
          mode: "kubernetes",
          namespace: "shop-prod",
          clusterKind: "k3s",
          databaseVolumes: { db: { sizeGb: 20, storageClassName: "fast" } },
        },
      }),
    );

    const path = (field: string) => field.replace(/\.\*$/, "").replace(".*.", ".db.");
    expect(RENDERED.filter((field) => !read.has(path(field)))).toEqual([]);
  });

  const refusal = (plan: DeployPlan): string => {
    try {
      requireKubernetesSupport(plan);
    } catch (error) {
      expect(error).toMatchObject({ code: "PHASE_PRECONDITION" });
      const { message, hint } = error as Error & { hint: string };
      return `${message}\n${hint}`;
    }
    return "";
  };

  it("refuses every field in REFUSED with a plain-English error naming the field", () => {
    const base = k8s();
    expect(refusal(base)).toBe("");

    expect(
      refusal({
        ...base,
        security: { ...base.security, sshAllowedCidrs: ["203.0.113.4/32"] },
      } as DeployPlan),
    ).toMatch(/security\.sshAllowedCidrs/);

    expect(
      refusal({
        ...base,
        app: {
          ...base.app,
          publicPorts: [{ port: 25565, protocol: "tcp", publishMode: "host" }],
        },
      } as DeployPlan),
    ).toMatch(/app\.publicPorts/);

    expect(
      refusal({
        ...base,
        app: { ...base.app, dependsOn: ["cache"] },
      } as DeployPlan),
    ).toMatch(/app\.dependsOn/);

    expect(
      refusal({
        ...base,
        environment: {
          name: "staging",
          previews: { cap: 3, lifetimeDays: 7, domain: "preview.example.com", seed: null },
        },
      } as unknown as DeployPlan),
    ).toMatch(/environment\.previews/);

    expect(
      refusal({
        ...base,
        environment: {
          name: "staging",
          encryptedEnvFile: "opscrew/env.enc.yaml",
        },
      } as unknown as DeployPlan),
    ).toMatch(/environment\.encryptedEnvFile/);

    expect(
      refusal({
        ...base,
        environment: {
          name: "staging",
          encryptedFiles: [{ file: "service.enc.json", mountPath: "/app/service.json" }],
        },
      } as unknown as DeployPlan),
    ).toMatch(/environment\.encryptedFiles/);

    expect(
      refusal({
        ...base,
        environment: { name: "staging", deploySource: { from: "promote", source: "dev" } },
      } as unknown as DeployPlan),
    ).toMatch(/promoted from dev \(environment\.deploySource\)/);
  });
});
