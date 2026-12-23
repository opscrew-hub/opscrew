/**
 * What keeps an app on one server: state on that server's disk, or a part that can't have a second
 * copy (feature 033). Advise names it before it proposes a copy anywhere else.
 */
import type { DeployPlan, ProjectFacts } from "@opscrew/plan-schema";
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
