import { describe, expect, it } from "vitest";
import { waitForDeploymentRollout } from "./apply";
import type { K8sClient, K8sResource } from "./types";

/** A client whose Deployment shows each of `statuses` in turn, then stays at the last one. */
function clientShowing(
  statuses: readonly Record<string, unknown>[],
  spec: Record<string, unknown> = { replicas: 1 },
): { client: K8sClient; reads: () => number } {
  let reads = 0;
  const client = {
    getResource: async (): Promise<K8sResource> => {
      const status = statuses[Math.min(reads, statuses.length - 1)];
      reads += 1;
      return {
        apiVersion: "apps/v1",
        kind: "Deployment",
        metadata: { name: "shop-web", namespace: "shop", generation: 2 },
        spec,
        status,
      };
    },
  } as unknown as K8sClient;
  return { client, reads: () => reads };
}

/** A clock that only moves when the wait sleeps. */
function clock() {
  let now = 0;
  return {
    timeoutMs: 50,
    intervalMs: 10,
    now: () => now,
    sleep: async (ms: number) => {
      now += ms;
    },
  };
}

const READY = {
  observedGeneration: 2,
  replicas: 1,
  updatedReplicas: 1,
  availableReplicas: 1,
  conditions: [{ type: "Available", status: "True" }],
};
const EXCEEDED = { type: "Progressing", status: "False", reason: "ProgressDeadlineExceeded" };

describe("waitForDeploymentRollout", () => {
  it("does not blame a new rollout for the deadline an earlier one missed", async () => {
    const { client, reads } = clientShowing([
      { ...READY, observedGeneration: 1, conditions: [EXCEEDED] },
      READY,
    ]);
    await waitForDeploymentRollout(client, "shop", "shop-web", clock());
    expect(reads()).toBe(2);
  });

  it("stops once this rollout misses its deadline", async () => {
    const { client } = clientShowing([{ ...READY, updatedReplicas: 0, conditions: [EXCEEDED] }]);
    await expect(waitForDeploymentRollout(client, "shop", "shop-web", clock())).rejects.toThrow(
      /exceeded its progress deadline/,
    );
  });

  it("is not done while the release before still serves and the new pod isn't ready", async () => {
    // The new pod exists (updated 1), but the one that is available is the old one.
    const { client } = clientShowing([{ ...READY, replicas: 2, updatedReplicas: 1 }]);
    await expect(waitForDeploymentRollout(client, "shop", "shop-web", clock())).rejects.toThrow(
      /did not become ready/,
    );
  });

  it("follows the autoscaler's count when the Deployment names none", async () => {
    const { client, reads } = clientShowing(
      [
        { ...READY, replicas: 4, updatedReplicas: 1, availableReplicas: 3 },
        { ...READY, replicas: 3, updatedReplicas: 3, availableReplicas: 3 },
      ],
      {},
    );
    await waitForDeploymentRollout(client, "shop", "shop-web", clock());
    expect(reads()).toBe(2);
  });
});
