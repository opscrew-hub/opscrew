import { portainerClient } from "@opscrew/connector-portainer";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { NODE_ID, swarmPlan, swarmPortainer } from "../portainer/__fixtures__/swarm";
import { createTestPhaseDeps, fakeCertificate, PORTAINER_URL, portainerPlan } from "../testing";
import { inspectAudited } from "./portainer-stacks";

const TOKEN = fakeSecret("generic-password", "portainer-token");

async function inspected(plan: ReturnType<typeof portainerPlan>) {
  const deps = await createTestPhaseDeps();
  const fake = swarmPortainer({ token: TOKEN });
  const endpoint = { url: PORTAINER_URL, certFingerprint: fakeCertificate().fingerprint };
  const client = portainerClient(endpoint, TOKEN, {
    redactor: deps.redactor,
    request: fake.request,
  });
  if (plan.target.provider !== "portainer") throw new Error("a Portainer plan");
  return inspectAudited(deps, client, { plan, target: plan.target, step: "Inspecting" });
}

describe("inspectAudited on a Docker Swarm (FR-7514)", () => {
  it("reads a Swarm for a plan on one (target.swarm)", async () => {
    const facts = await inspected(swarmPlan());
    expect(facts.environment?.swarm?.nodeId).toBe(NODE_ID);
    expect(facts.findings).toEqual([]);
  });

  it("still refuses a Swarm for a plan on a standalone environment", async () => {
    const facts = await inspected(portainerPlan());
    expect(facts.environment?.swarm).toBeUndefined();
    expect(facts.findings.map((finding) => finding.message).join("\n")).toContain("Swarm");
  });
});
