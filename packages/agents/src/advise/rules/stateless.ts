/**
 * What keeps an app on one server: state on that server's disk, or a part that can't have a second
 * copy (feature 033). Advise names it before it proposes a copy anywhere else.
 */
import {
  type DeployPlan,
  gameServerAgentOf,
  gameServerRuntimeOf,
  type ProjectFacts,
} from "@opscrew/plan-schema";
import { withoutStop } from "./shared";

/** Concrete local-state blockers preventing safe multi-server web scaling (`app.servers`). */
export function statelessBlockers(
  plan: Pick<DeployPlan, "storage"> & Partial<Pick<DeployPlan, "companions">>,
  facts: Pick<ProjectFacts, "statelessIssues"> | undefined,
): string[] {
  const blockers: string[] = [];
  if (plan.storage?.sqlite !== undefined) {
    blockers.push(
      `Local SQLite database (${plan.storage.sqlite.dir}) cannot be shared across multiple web servers: migrate to PostgreSQL or another networked database first`,
    );
  }
  if (plan.storage?.files !== undefined) {
    blockers.push(
      `Local persistent files folder (${plan.storage.files.dir}) is bound to one server: move uploads/files to S3-compatible object storage first`,
    );
  }
  for (const volume of plan.storage?.volumes ?? []) {
    blockers.push(
      `Local persistent volume ${volume.name} (${volume.dir}) is bound to one server: move shared data to S3-compatible object storage or a networked service first`,
    );
  }
  for (const companion of (plan.companions ?? []).filter((c) => c.enabled)) {
    blockers.push(
      `Companion container ${companion.name} runs on a single host and cannot be scaled out with app.servers`,
    );
  }
  for (const issue of facts?.statelessIssues ?? []) {
    const label = issue.kind === "local-sessions" ? "Local sessions" : "Local file uploads";
    const where = issue.file === undefined ? "" : ` in ${issue.file}`;
    blockers.push(
      withoutStop(
        `${label} (${issue.framework}${where}): ${withoutStop(issue.evidence)}. ${issue.remediation}`,
      ),
    );
  }
  return blockers;
}

/**
 * What keeps the web process on one server: what a plan refuses beside `app.servers` whatever the
 * app stores, then {@link statelessBlockers}.
 */
export function webCopyBlockers(
  plan: Pick<DeployPlan, "app" | "gameServer" | "storage" | "companions">,
  facts: Pick<ProjectFacts, "statelessIssues"> | undefined,
): string[] {
  const { app } = plan;
  const larger = "a larger server is its way to more room";
  return [
    ...(app.healthCheck === undefined
      ? []
      : [
          `The app has no web process (app.healthCheck), so there are no web requests for a second server to take: ${larger}`,
        ]),
    ...(app.single === undefined
      ? []
      : [
          `The app's web process must never run twice (app.single), so it can't have a copy on a second server: ${larger}`,
        ]),
    ...((app.publicPorts?.length ?? 0) === 0
      ? []
      : [
          `The app publishes ports of its server (app.publicPorts), and those run on one server only: ${larger}`,
        ]),
    ...(gameServerRuntimeOf(plan) === "linuxgsm"
      ? [
          `The game server runs with LinuxGSM, as one server with one world, and can't have a second copy: ${larger}`,
        ]
      : []),
    ...(gameServerAgentOf(plan) === undefined
      ? []
      : [
          `The game server's action agent (gameServer.agent) works on one container and its world, so there can't be a second copy: ${larger}`,
        ]),
    ...statelessBlockers(plan, facts),
  ];
}
