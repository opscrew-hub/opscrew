import { randomBytes } from "node:crypto";
import { APP_SERVER, type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";

const key = () => randomBytes(32).toString("base64");

/** Worker `mailer` runs on app, w-2 and the web copy web-2 and scales; `reports` runs on app. */
export function scalingPlan(o: { scaled?: boolean; canary?: boolean; web?: string[] } = {}): DeployPlan {
  const web = o.web ?? ["web-2"];
  const extra = (name: string) => ({
    name,
    target: {
      provider: "hetzner",
      mode: "vps-compose",
      location: "nbg1",
      serverType: "cpx22",
      backups: false,
    },
  });
  return DeployPlanSchema.parse({
    schemaVersion: 1,
    createdAt: "2026-12-05T10:00:00.000Z",
    updatedAt: "2026-12-05T10:00:00.000Z",
    app: {
      name: "shop",
      port: 3000,
      healthPath: "/api/health",
      buildContext: ".",
      dockerfile: "Dockerfile",
      memoryMb: 512,
      maxBodyMb: 100,
      servers: web,
      env: [],
    },
    target: {
      provider: "hetzner",
      mode: "vps-compose",
      location: "nbg1",
      serverType: "cpx22",
      image: "ubuntu-24.04",
      backups: true,
      edge: "caddy",
    },
    servers: [...web, "w-2"].map(extra),
    network: {
      range: "10.200.4.0/24",
      members: [APP_SERVER, ...web, "w-2"].map((name, i) => ({
        name,
        address: `10.200.4.${i + 1}`,
        port: 51820,
        publicKey: key(),
      })),
    },
    scaling: {
      loadBalancer: { kind: "edge" },
      ...(o.canary === true ? { canary: { enabled: true } } : {}),
      ...(o.scaled === false
        ? {}
        : {
            workerAutoscale: {
              monthlyBudgetCap: { amount: 60, currency: "EUR" },
              workers: [
                {
                  worker: "mailer",
                  copies: ["w-2", "web-2"],
                  maxCopies: 3,
                  backlog: {
                    command: "node backlog.js",
                    unit: "jobs",
                    scaleOutAbove: 100,
                    scaleInBelow: 5,
                  },
                  monthlyShare: { amount: 20, currency: "EUR" },
                },
              ],
            },
          }),
    },
    deploy: { strategy: "rolling", drainSeconds: 15 },
    processes: {
      workers: [
        { name: "mailer", command: "node mailer.js", source: "user", servers: ["w-2", "web-2"] },
        { name: "reports", command: "node reports.js", source: "user" },
      ],
      cron: [],
    },
    services: [],
    externalServices: [],
    cost: {
      monthly: { amount: 24, currency: "EUR" },
      breakdown: [{ item: "servers", monthly: { amount: 24, currency: "EUR" } }],
      pricesIncludeVat: false,
      source: "static",
      asOf: "2026-12-05T00:00:00.000Z",
    },
    codeChanges: [],
    infra: { engine: "tofu", dir: "opscrew/infra/prod", stateEncryption: true },
    dns: { provider: "cloudflare", domain: "shop.example.com", proxied: true, www: false },
    cicd: {
      provider: "github-actions",
      workflowPath: ".github/workflows/opscrew-deploy.yml",
      registry: "ghcr",
      branch: "main",
    },
    security: {
      sshAllowedCidrs: ["0.0.0.0/0", "::/0"],
      httpAllowedFrom: "edge",
      wafCustomRules: true,
      imageScan: true,
    },
    supplyChain: { sign: false },
    approvals: [],
    deployment: {},
  });
}

/**
 * {@link scalingPlan} with a pool: web copies on created servers web-8 and web-9, the worker
 * `mailer` on job-8. w-2, and web-2 with `keptWeb`, are kept servers that don't scale. The schema refuses `on-demand` until
 * T10008, so it is added to the parsed plan.
 */
export function poolPlan(
  o: { canary?: boolean; keptWeb?: boolean; webPool?: boolean; workerPool?: boolean } = {},
): DeployPlan {
  const parsed = scalingPlan({ scaled: false, canary: o.canary });
  const { servers: kept, ...app } = parsed.app;
  const plan = {
    ...parsed,
    app: o.keptWeb === true ? { ...app, servers: kept } : app,
    servers: parsed.servers?.filter((s) => o.keptWeb === true || s.name !== "web-2"),
  };
  const price = { amount: 0.01, currency: "EUR" as const, asOf: "2026-12-23T10:00:00.000Z" };
  const cap = { amount: 60, currency: "EUR" as const };
  const web = o.webPool !== false;
  const worker = o.workerPool !== false;
  return {
    ...plan,
    processes: {
      ...plan.processes,
      workers: plan.processes.workers.map(({ servers: _servers, ...rest }) => rest),
    },
    scaling: {
      ...plan.scaling,
      ...(web
        ? {
            autoscale: {
              app: "shop",
              environment: "prod",
              poolMode: "on-demand",
              statelessCopies: ["web-8", "web-9"],
              minCopies: 1,
              maxCopies: 3,
              triggers: [{ metric: "cpu_percent", scaleOutAbove: 75, scaleInBelow: 25 }],
              monthlyBudgetCap: cap,
            },
          }
        : {}),
      ...(worker
        ? {
            workerAutoscale: {
              poolMode: "on-demand",
              monthlyBudgetCap: cap,
              workers: [
                {
                  worker: "mailer",
                  copies: ["job-8"],
                  maxCopies: 2,
                  backlog: {
                    command: "node backlog.js",
                    unit: "jobs",
                    scaleOutAbove: 100,
                    scaleInBelow: 5,
                  },
                  monthlyShare: { amount: 20, currency: "EUR" },
                },
              ],
            },
          }
        : {}),
      pool: {
        provider: "hetzner",
        location: "nbg1",
        sizes: [
          ...(web ? [{ runs: "app", serverType: "cpx22", hourlyPrice: price }] : []),
          ...(worker ? [{ runs: "mailer", serverType: "cx23", hourlyPrice: price }] : []),
        ],
        slots: [
          ...(web
            ? [
                { name: "web-8", address: "10.200.4.18" },
                { name: "web-9", address: "10.200.4.19" },
              ]
            : []),
          ...(worker ? [{ name: "job-8", address: "10.200.4.20" }] : []),
        ],
      },
    },
  } as DeployPlan;
}
