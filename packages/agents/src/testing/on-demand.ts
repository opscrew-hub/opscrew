import { appendFile } from "node:fs/promises";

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
