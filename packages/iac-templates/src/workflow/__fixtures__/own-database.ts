import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";

/** The Debian image, whose `postgres` user is 999:999 (the Alpine one's is 70:70). */
export const POSTGRES_COMPANION = {
  repository: "postgres",
  tag: "17-bookworm",
  digest: "sha256:b05ed042e6779f57c6a9b67eb475035c254a7ac8b6dfb1280491aa5bd83da3b8",
} as const;

const SEARCH_IMAGE = {
  repository: "example/search",
  tag: "1",
  digest: `sha256:${"b".repeat(64)}`,
} as const;

/**
 * `plan` as an app that brings its own database (#617): the companion `pg` runs as 999:999 with
 * `pgdata`, `indexer` needs it and reads it, `idle` mounts nothing. `pgdata` stops for its copy,
 * `uploads` is copied live and `scratch` not at all. On a server `pg` also has a public port.
 */
export function withOwnDatabase(
  plan: DeployPlan,
  o: {
    deploy?: Partial<DeployPlan["deploy"]>;
    volumes?: readonly object[];
    companions?: readonly object[];
  } = {},
): DeployPlan {
  const onServer = "mode" in plan.target && plan.target.mode === "vps-compose";
  return DeployPlanSchema.parse({
    ...plan,
    app: {
      ...plan.app,
      env: [
        ...plan.app.env,
        { name: "POSTGRES_PASSWORD", secret: true, source: "user", optional: false },
      ],
    },
    services: [],
    externalServices: [],
    deploy: { ...plan.deploy, strategy: "recreate", ...o.deploy },
    storage: {
      volumes: o.volumes ?? [
        { name: "pgdata", dir: "pgdata", snapshot: "stopped" },
        { name: "uploads", dir: "uploads" },
        { name: "scratch", dir: "scratch", snapshot: "none" },
      ],
    },
    companions: o.companions ?? [
      {
        name: "indexer",
        image: SEARCH_IMAGE,
        memoryMb: 128,
        dependsOn: ["pg"],
        volumes: [{ volume: "pgdata", target: "/pg", readOnly: true }],
      },
      {
        name: "pg",
        image: POSTGRES_COMPANION,
        memoryMb: 256,
        shmSizeMb: 128,
        user: "999:999",
        envFrom: ["POSTGRES_PASSWORD"],
        env: { PGDATA: "/data/pg" },
        volumes: [
          { volume: "pgdata", target: "/data" },
          { volume: "scratch", target: "/scratch" },
        ],
        ...(onServer
          ? { publicPorts: [{ port: 5433, containerPort: 5432, protocol: "tcp", purpose: "SQL" }] }
          : {}),
        healthCheck: { command: ["pg_isready", "-h", "127.0.0.1", "-U", "postgres"] },
      },
      { name: "idle", image: SEARCH_IMAGE, memoryMb: 64 },
    ],
  });
}
