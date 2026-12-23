import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { setMailServerEnabledForTests } from "@opscrew/plan-schema/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ownPlan, sharedServerProject, testPlan } from "../testing";
import { exportFacts, readFacts } from "./facts";
import { firstApp } from "./first-app";
import { ownFirstApp } from "./own-first-app";
import { firstAppPaths } from "./reference";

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

  it("by the server's facts either: it exports none, and none of it are read", async () => {
    const plan = asMailServer(testPlan({ deployed: true }));
    const project = await sharedServerProject({ plan });
    const first = { ...project.deps, paths: firstAppPaths(project.deps.paths, project.ref) };
    await expect(exportFacts(first)).rejects.toThrow(/is a mail server, which runs alone/);
    const facts = JSON.stringify({
      schemaVersion: 1,
      kind: "opscrew-shared-server",
      environment: "prod",
      plan,
      address: { ipv4: "203.0.113.10" },
      login: { host: "203.0.113.10", port: 22 },
      hostKey: { type: "ssh-ed25519", key: "AAAA" },
    });
    expect(() => readFacts(facts, "facts.json")).toThrow(/is a mail server, which runs alone/);
  });
});
