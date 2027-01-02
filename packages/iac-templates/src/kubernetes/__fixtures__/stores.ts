/** A plan for the user's cluster with one database of any kind it can run there. Tests only. */
import {
  type DeployPlan,
  DeployPlanSchema,
  type KubernetesDatabaseKind,
  type PlanService,
} from "@opscrew/plan-schema";
import { testPlan } from "../../__fixtures__/plans";
import { serviceSpec } from "../../catalog";

const OPTIONS: Partial<Record<KubernetesDatabaseKind, object>> = {
  postgres: { logins: "separate" },
  mongodb: { replicaSet: true },
  valkey: { mode: "queue" },
};

/** The app `shop` with the database `db` of `kind`, as small as it can be, and a place for copies. */
export function clusterPlan(kind: KubernetesDatabaseKind): DeployPlan {
  const { defaultVersion, memory } = serviceSpec(kind);
  const base = testPlan({ postgres: false, domain: "shop.example.com" });
  return DeployPlanSchema.parse({
    ...base,
    services: [
      {
        name: "db",
        kind,
        version: defaultVersion,
        memoryMb: memory.minimumMb,
        enabled: true,
        options: OPTIONS[kind] ?? {},
        reason: "The app uses it.",
        licence: "Its own",
      },
    ],
    externalServices: [],
    snapshots: { offsite: { provider: "r2", bucket: "shop-prod-backups", days: 30 } },
    target: {
      provider: "kubernetes",
      mode: "kubernetes",
      namespace: "shop-prod",
      clusterKind: "k3s",
      databaseVolumes: { db: { sizeGb: 20 } },
    },
  });
}

/** The plan's database. */
export function databaseOf(plan: DeployPlan): PlanService {
  const [service] = plan.services;
  if (service === undefined) throw new Error("The plan has no database.");
  return service;
}
