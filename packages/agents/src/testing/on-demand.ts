import { appendFile } from "node:fs/promises";
import {
  AutoscalePolicySchema,
  type DeployPlan,
  DeployPlanSchema,
  type Pool,
  type PoolSlot,
  WorkerAutoscalePolicySchema,
} from "@opscrew/plan-schema";
import { testKeyPair } from "./network";

/**
 * `plan` with copies on servers OpsCrew creates (100, T10017): the web copy `web-9`, the worker
 * `mailer`'s `job-9`, or both, at 0.01 and 0.02 EUR an hour. Its schema refuses such a plan until
 * T10008, so they are added to a parsed one. With `installed` each has its key, as after the
 * install.
 */
export function withCreatedCopies(
  plan: DeployPlan,
  options: { web?: boolean; worker?: boolean; installed?: boolean } = {},
): DeployPlan {
  const { web = true, worker = true, installed = false } = options;
  const workers = plan.processes.workers.filter((w) => w.name !== "mailer");
  const base = worker
    ? DeployPlanSchema.parse({
        ...plan,
        processes: {
          ...plan.processes,
          workers: [
            ...workers,
            { source: "user", name: "mailer", command: "node mailer.js", memoryMb: 256 },
          ],
        },
      })
    : plan;
  const monthlyBudgetCap = { amount: 100, currency: "EUR" as const };
  const prefix = (plan.network?.range ?? "10.200.4.0/24").split(".").slice(0, 3).join(".");
  const slot = (name: string, host: number): PoolSlot => ({
    name,
    address: `${prefix}.${host}`,
    ...(installed ? { publicKey: testKeyPair(name).publicKey } : {}),
  });
  const price = (amount: number) => ({
    amount,
    currency: "EUR" as const,
    asOf: "2026-12-23T10:00:00.000Z",
  });
  const pool: Pool = {
    provider: "hetzner",
    location: "nbg1",
    sizes: [
      ...(web ? [{ runs: "app", serverType: "cx23", hourlyPrice: price(0.01) }] : []),
      ...(worker ? [{ runs: "mailer", serverType: "cx33", hourlyPrice: price(0.02) }] : []),
    ],
    slots: [...(web ? [slot("web-9", 90)] : []), ...(worker ? [slot("job-9", 91)] : [])],
  };
  return {
    ...base,
    scaling: {
      ...base.scaling,
      ...(web
        ? {
            autoscale: AutoscalePolicySchema.parse({
              app: plan.app.name,
              environment: plan.environment?.name ?? "prod",
              poolMode: "on-demand",
              statelessCopies: ["web-9"],
              minCopies: 1,
              maxCopies: 2,
              triggers: [{ metric: "cpu_percent", scaleOutAbove: 70, scaleInBelow: 25 }],
              monthlyBudgetCap,
            }),
          }
        : {}),
      ...(worker
        ? {
            workerAutoscale: {
              ...WorkerAutoscalePolicySchema.parse({
                monthlyBudgetCap,
                workers: [
                  {
                    worker: "mailer",
                    copies: ["job-9"],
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
              }),
              poolMode: "on-demand" as const,
            },
          }
        : {}),
      pool,
    },
  };
}

/**
 * Adds web copies on demand to the plan in `file`, as earlier versions accepted them: every reader
 * but `readDeployedPlan` refuses the plan now (100, T10016).
 */
export async function addOnDemandCopies(file: string): Promise<void> {
  await appendFile(
    file,
    `scaling:
  autoscale:
    app: shop
    environment: prod
    poolMode: on-demand
    statelessCopies: [pool-1, pool-2]
    minCopies: 1
    maxCopies: 3
    triggers:
      - { metric: cpu_percent, scaleOutAbove: 70, scaleInBelow: 25 }
    monthlyBudgetCap: { amount: 40, currency: EUR }
`,
  );
}
