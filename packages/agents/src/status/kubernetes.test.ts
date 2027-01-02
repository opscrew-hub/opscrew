/*
 * What `opscrew status` says of a database in the app's namespace (feature 125, D5, D11). The app's
 * own workloads are in `../kubernetes/ops.test.ts`.
 */
import type { NamespaceStatusSnapshot, ObservedDatabase } from "@opscrew/connector-kubernetes";
import { ensureStateDir, generateAgeIdentity } from "@opscrew/core";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { writeRecord } from "../secrets/store";
import { createTestPhaseDeps, FakeK8sCluster, testKubernetesPlan } from "../testing";
import { copyKeyLines, formatKubernetesStatusLines } from "./kubernetes";
import { kubernetesHealth } from "./kubernetes-health";

const plan = testKubernetesPlan({ database: { sizeGb: 10 }, deployed: true });
const empty: NamespaceStatusSnapshot = {
  namespace: "shop-prod",
  app: "shop",
  environment: "prod",
  deployments: [],
  pods: [],
  hpas: [],
  cronJobs: [],
  warningEvents: [],
};
const said = (databases: ObservedDatabase[] | undefined, given = plan) => {
  const snapshot = { ...empty, ...(databases !== undefined && { databases }) };
  return formatKubernetesStatusLines(given, snapshot).join("\n");
};
const ready: ObservedDatabase = {
  database: "db",
  name: "shop-db-db",
  state: "ready",
  image: "postgres:17.12-alpine",
  node: "node-1",
  volume: { size: "10Gi", storageClassName: "local-path" },
};

describe("a database in `opscrew status`", () => {
  it("has its volume, its node and its image", () => {
    expect(said([ready])).toContain(
      "    db: ready; volume shop-db-db of 10Gi (class local-path), node node-1, image postgres:17.12-alpine",
    );
  });

  it("comes with what to check when something is wrong", () => {
    const text = said([
      {
        ...ready,
        state: "problem",
        problem: {
          text: "no node can take its Pod",
          detail: "1 node(s) were unschedulable",
          hint: "If a node was drained, let it back.",
        },
      },
    ]);
    expect(text).toContain("! db: no node can take its Pod (1 node(s) were unschedulable);");
    expect(text).toContain("      If a node was drained, let it back.");
  });

  it("is missed when the plan has it and the namespace doesn't", () => {
    expect(said([])).toContain("! db: isn't in the namespace. `opscrew provision` starts it.");
    const stopped = said([{ database: "db", name: "shop-db-db", state: "kept", volume: {} }]);
    expect(stopped).toContain("! db: isn't in the namespace");
    expect(stopped).toContain("Its volume shop-db-db is there, with its data.");
  });

  it("the plan dropped is named with the volume that stays", () => {
    const text = said(
      [{ database: "db", name: "shop-db-db", state: "kept", volume: { size: "10Gi" } }],
      testKubernetesPlan({ deployed: true }),
    );
    expect(text).toContain("db: stopped; the plan doesn't have it. Its volume shop-db-db of 10Gi");
  });

  it("says when the login may not see it, and nothing to an app without one", () => {
    expect(said(undefined)).toContain("may not see them in this namespace yet");
    const without = testKubernetesPlan({ deployed: true });
    expect(said(undefined, without)).not.toContain("Databases");
    expect(said([], without)).not.toContain("Databases");
  });
});

describe("an app a restore holds", () => {
  it("is named as held, with how that ends, and not as down", () => {
    const held = { ...empty, databases: [ready], held: true as const };
    const text = formatKubernetesStatusLines(plan, held).join("\n");
    expect(text).toContain("! A restore is replacing the app's data: its pods are stopped");
    expect(text).toContain("`opscrew restore --undo` ends it.");
    const { problems } = kubernetesHealth(held);
    expect(problems).toEqual([expect.stringContaining("A restore is replacing the app's data")]);
  });
});

describe("the key of the cluster's snapshots", () => {
  it("is named when it isn't the recovery copy's any more", async () => {
    const copied = DeployPlanSchema.parse({
      ...plan,
      snapshots: { offsite: { provider: "hetzner", bucket: "shop-backups", region: "fsn1" } },
    });
    const [old, current] = [generateAgeIdentity().recipient, generateAgeIdentity().recipient];
    const deps = await createTestPhaseDeps();
    await ensureStateDir(deps.paths);
    const cluster = new FakeK8sCluster({ namespace: "shop-prod" });
    cluster.put({
      apiVersion: "v1",
      kind: "Secret",
      metadata: { name: "shop-offsite" },
      data: { OPSCREW_OFFSITE_RECIPIENT: Buffer.from(old).toString("base64") },
    });
    const lines = () => copyKeyLines(deps, copied, cluster.createClient(), " --env staging");

    await writeRecord(deps.paths, { recipients: [old] });
    expect(await lines()).toEqual([]);
    await writeRecord(deps.paths, { recipients: [current] });
    const [line = ""] = await lines();
    expect(line).toContain("Warning: the cluster encrypts the app's snapshots to the age key");
    expect(line).toContain("`opscrew provision --env staging`");
    expect(line).toContain("the snapshots made until then open only with it");
  });
});
