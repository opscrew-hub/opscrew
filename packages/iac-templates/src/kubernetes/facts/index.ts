/** The databases OpsCrew runs in a cluster (feature 125): one row each, proven by its container tests. */
import type { KubernetesDatabaseKind } from "@opscrew/plan-schema";
import { MONGODB } from "./mongodb";
import { MARIADB, MYSQL } from "./mysql";
import { POSTGRES } from "./postgres";
import { type KubernetesDatabase, SET_ASIDE } from "./types";
import { VALKEY } from "./valkey";

export type { DatabaseSwap, KubernetesDatabase } from "./types";

export const KUBERNETES_DATABASES: Readonly<Record<KubernetesDatabaseKind, KubernetesDatabase>> = {
  postgres: POSTGRES,
  mysql: MYSQL,
  mariadb: MARIADB,
  mongodb: MONGODB,
  valkey: VALKEY,
};

/**
 * What the app's data is called while the restore `run` loads another in its place. Each restore has a
 * name of its own, so it never puts back or deletes what an earlier one left.
 */
export const setAsideName = (run: string): string =>
  `${SET_ASIDE}${run.toLowerCase().replace(/[^a-z0-9]/g, "")}`;
