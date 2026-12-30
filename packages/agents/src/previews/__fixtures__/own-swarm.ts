import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import type { ApprovalRequest } from "@opscrew/contracts";
import { type DeployPlan, writeArtifact } from "@opscrew/plan-schema";
import { requireGitRepo } from "../../shared";
import {
  createProject,
  createTestPhaseDeps,
  FakeGitHub,
  projectRunner,
  ScriptedApprovalHandler,
  testPlan,
} from "../../testing";

/**
 * A project on GitHub whose `preview` environment is `plan`, with previews on the user's own Swarm:
 * `.env.*` is ignored, `ssh-keyscan` answers with `hostKey` (`type key`), and `input` is what
 * `provisionOwnSwarmPreviews` gets from `opscrew provision`.
 */
export async function ownSwarmPreviewProject(options: {
  plan: DeployPlan;
  hostKey: string;
  answer?: (request: ApprovalRequest) => boolean;
}) {
  const { root, git, bare } = await createProject(testPlan());
  await appendFile(join(root, ".gitignore"), ".env.*\n");
  await git(root, "commit", "-q", "-m", "Ignore the environments' values", "--", ".gitignore");
  await git(root, "push", "-q", "origin", "HEAD:main");
  const handler = new ScriptedApprovalHandler(options.answer ?? (() => true));
  const deps = await createTestPhaseDeps({
    root,
    environment: "preview",
    env: { ...process.env, OPSCREW_HOME: join(root, ".home-opscrew") },
    runner: projectRunner(options.hostKey),
    approvalHandler: handler,
  });
  await writeArtifact("plan", deps.paths.files.plan, options.plan);
  const input = { git: await requireGitRepo(deps), phase: "provision" as const };
  return { root, git, bare, deps, input, github: new FakeGitHub(), requests: handler.requests };
}
