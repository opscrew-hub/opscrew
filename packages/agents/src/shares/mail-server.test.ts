import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { setMailServerEnabledForTests } from "@opscrew/plan-schema/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ownPlan, sharedServerProject, testPlan } from "../testing";
import { firstApp } from "./first-app";
import { ownFirstApp } from "./own-first-app";

/** `plan` as a deployed mail server's. */
function asMailServer(plan: DeployPlan): DeployPlan {
  const { build: _build, port: _port, healthPath: _path, ...app } = plan.app;
  const { check: _check, ...observability } = plan.observability ?? {};
  return DeployPlanSchema.parse({
    ...plan,
    app: { ...app, healthCheck: { kind: "process" } },
    services: [],
    processes: { workers: [], cron: [] },
    observability,
    dns: { provider: "cloudflare", domain: "mail.example.com", proxied: false },
    security: { httpAllowedFrom: "any" },
    deploy: { strategy: "recreate" },
    mailServer: {
      runtime: "mailcow",
      hostname: "mail.example.com",
      domain: "example.com",
      timezone: "UTC",
    },
  });
}

describe("a mail server takes no second app on its server (103, FR-10302)", () => {
  let restore: () => void;
  beforeEach(() => {
    restore = setMailServerEnabledForTests(true);
  });
  afterEach(() => restore());

  it.each([
    ["a server OpsCrew created", () => testPlan({ deployed: true }), firstApp],
    ["a server the user owns", () => ownPlan({ deployed: true }), ownFirstApp],
  ])("on %s", async (_what, plan, read) => {
    const project = await sharedServerProject({ plan: asMailServer(plan()) });
    await expect(read(project.deps, project.ref)).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringMatching(/is a mail server, which runs alone .*Nothing was changed\.$/),
    });
  });
});
