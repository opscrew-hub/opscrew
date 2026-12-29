import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import type { AuditEntry } from "@opscrew/contracts";
import { resolveProjectPaths } from "@opscrew/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  formatSwarmAutoscaleStatusLines,
  ingestSwarmActionsAudit,
  parseSwarmActionsLog,
} from "./own-swarm";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

describe("Swarm autoscaler status, audit ingestion, and alerts (T11324, FR-11329)", () => {
  it("parses actions.log JSONL, ingests each entry ONCE into the user audit log, and skips malformed lines", async () => {
    const dir = await mkdtemp(`${tmpdir()}/opscrew-swarm-status-`);
    dirs.push(dir);
    const paths = resolveProjectPaths(dir);
    const appended: AuditEntry[] = [];
    const deps = {
      paths,
      audit: {
        async append(entry: AuditEntry) {
          appended.push(entry);
        },
      },
    } as unknown as Parameters<typeof ingestSwarmActionsAudit>[0];

    const raw = [
      JSON.stringify({
        at: "2026-12-29T08:00:00.000Z",
        controller: "swarm-autoscale",
        recipeHash: HASH_A,
        service: "app",
        action: "scale-out",
        reason: "cpu_percent exceeded 75",
        holder: "tick-1",
        fromCopies: 2,
        targetCopies: 3,
      }),
      "not-json-line",
      JSON.stringify({
        at: "2026-12-29T08:05:00.000Z",
        controller: "swarm-autoscale",
        recipeHash: HASH_A,
        service: "jobs",
        action: "refused-budget",
        reason: "exceeds monthlyBudgetCap",
        holder: "tick-2",
      }),
    ].join("\n");

    const parsed = parseSwarmActionsLog(raw);
    expect(parsed).toHaveLength(2);

    // First ingestion writes both entries
    const first = await ingestSwarmActionsAudit(deps, { app: "shop", environment: "prod" }, parsed);
    expect(first).toBe(2);
    expect(appended).toHaveLength(2);
    expect(appended[0]).toMatchObject({
      at: "2026-12-29T08:00:00.000Z",
      action: "autoscale:scale-out",
      decision: "allow",
    });
    expect(appended[1]).toMatchObject({
      at: "2026-12-29T08:05:00.000Z",
      action: "autoscale:refused-budget",
      decision: "deny",
    });

    // Second ingestion of the same entries is a strict no-op (copied once only)
    const second = await ingestSwarmActionsAudit(
      deps,
      { app: "shop", environment: "prod" },
      parsed,
    );
    expect(second).toBe(0);
    expect(appended).toHaveLength(2);
  });

  it("displays armed/paused state, installed vs approved recipe hash, replicas, cooldown, last five actions, and open alerts", () => {
    const actions = Array.from({ length: 7 }, (_, i) => ({
      at: `2026-12-29T08:0${i}:00.000Z`,
      controller: "swarm-autoscale" as const,
      recipeHash: HASH_A,
      service: "app",
      action: i === 6 ? "recipe-changed" : "scale-out",
      reason: i === 6 ? "recipe hash mismatch" : `step ${i + 1}`,
      holder: `tick-${i + 1}`,
      ...(i === 6 ? {} : { fromCopies: 2, targetCopies: 3 }),
    }));

    const lines = formatSwarmAutoscaleStatusLines({
      state: "armed",
      approvedRecipeHash: HASH_A,
      installedRecipeHash: HASH_B,
      services: [
        { service: "app", currentCopies: 3, minCopies: 2, maxCopies: 6, cooldownRemainingSec: 45 },
        { service: "jobs", currentCopies: 1, minCopies: 0, maxCopies: 4 },
      ],
      actions,
    });
    const text = lines.join("\n");
    expect(text).toContain("Swarm autoscaler: armed");
    expect(text).toContain("MISMATCH");
    expect(text).toContain("app: 3 replicas (bounds 2..6, cooldown 45s remaining)");
    expect(text).toContain("jobs: 1 replicas (bounds 0..4)");
    // Shows only the last 5 actions (tick 3..7, not tick 1 or 2)
    expect(text).not.toContain("step 1");
    expect(text).not.toContain("step 2");
    expect(text).toContain("step 3");
    expect(text).toContain("recipe-changed");
    expect(text).toContain("Open alerts (2):");
  });
});
