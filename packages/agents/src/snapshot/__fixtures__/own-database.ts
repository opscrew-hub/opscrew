import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";

type Copy = "live" | "stopped" | "none";

/**
 * `plan` as an app that brings its own database (#617): the companion `pg` with the folder
 * `pgdata`, the companion `search` that needs it, and the folder `scratch`.
 */
export function withOwnDatabase(
  plan: DeployPlan,
  o: { pgdata?: Copy; scratch?: Copy; fields?: Record<string, unknown> } = {},
): DeployPlan {
  const image = (repository: string) => ({
    repository,
    tag: "1",
    digest: `sha256:${"d".repeat(64)}`,
  });
  return DeployPlanSchema.parse({
    ...plan,
    services: [],
    deploy: { ...plan.deploy, strategy: "recreate" },
    storage: {
      volumes: [
        { name: "pgdata", dir: "pgdata", snapshot: o.pgdata ?? "stopped" },
        { name: "scratch", dir: "scratch", snapshot: o.scratch ?? "none" },
      ],
    },
    companions: [
      { name: "search", image: image("example/search"), memoryMb: 128, dependsOn: ["pg"] },
      {
        name: "pg",
        image: image("postgres"),
        memoryMb: 256,
        user: "999:999",
        volumes: [{ volume: "pgdata", target: "/data" }],
      },
    ],
    ...o.fields,
  });
}
