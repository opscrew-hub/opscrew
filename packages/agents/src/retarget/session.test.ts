import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { findExecutable } from "@opscrew/core";
import { DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { moveHarness, ownPlan, SERVER_IPV4, testPlan } from "../testing";
import { openSession, renderFiles, withApply } from "./session";

describe("withApply", () => {
  it("records whom the apply opened the web ports to, for a server OpsCrew created (108)", () => {
    const plan = testPlan({ deployed: true });
    const applied = (moving: typeof plan) =>
      withApply(moving, { planHash: "a".repeat(64) }, "2026-12-24T12:00:00.000Z").deployment;
    expect(applied(plan)).toMatchObject({ webPortsOpenTo: "any" });
    const limited = { ...plan, target: { ...plan.target, sharedWeb: "cloudflare" } } as typeof plan;
    expect(applied(limited)).toMatchObject({ webPortsOpenTo: "cloudflare" });
    expect(applied({ ...ownPlan(), deployment: applied(limited) })).not.toHaveProperty(
      "webPortsOpenTo",
    );
  });
});

const TFVARS = "opscrew/infra/prod/terraform.tfvars.json";

/** A move's session for the deployed plan with Portainer on a subdomain behind Cloudflare Access. */
async function portainerSession(committed: Record<string, unknown> | undefined) {
  const h = await moveHarness();
  const plan = DeployPlanSchema.parse({
    ...h.plan,
    dns: { ...h.plan.dns, zone: "example.com" },
    portainer: {
      enabled: true,
      version: "2.45.2",
      access: "subdomain",
      hostname: "portainer.example.com",
      allowedEmails: ["owner@example.com"],
    },
    // A session is a move's.
    retarget: {
      from: { target: h.plan.target },
      step: "started",
      startedAt: "2026-11-06T12:00:00.000Z",
    },
  });
  await writeArtifact("plan", h.paths.files.plan, plan);
  if (committed !== undefined) {
    const file = join(h.root, TFVARS);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, `${JSON.stringify(committed, null, 2)}\n`);
  }
  return openSession(h.deps, plan, {
    command: "opscrew retarget",
    providers: [h.from, h.to],
    services: h.services,
    servers: { from: { ipv4: SERVER_IPV4 } },
  });
}

describe.skipIf(!findExecutable("git"))("a move's session", () => {
  it("renders Portainer's Access with the one-time PIN login the last provision used", async () => {
    const session = await portainerSession({ one_time_pin_identity_provider_id: "pin-last-run" });
    const tfvars = (await renderFiles(session)).find((file) => file.path === TFVARS);
    expect(JSON.parse(tfvars?.content ?? "{}")).toMatchObject({
      portainer_hostname: "portainer.example.com",
      one_time_pin_identity_provider_id: "pin-last-run",
    });
  });

  it("stops plainly without the PIN login's id, saying to run provision", async () => {
    const session = await portainerSession(undefined);
    await expect(renderFiles(session)).rejects.toThrow(
      expect.objectContaining({
        code: "PHASE_PRECONDITION",
        hint: expect.stringContaining("Run `opscrew provision` again"),
      }),
    );
  });
});

/** A move's session from Hetzner to DigitalOcean, the plan at its new side. */
async function serverMove(token: boolean) {
  const h = await moveHarness();
  const plan = DeployPlanSchema.parse({
    ...h.plan,
    dns: { ...h.plan.dns, zone: "example.com" },
    target: {
      ...h.plan.target,
      provider: "digitalocean",
      location: "fra1",
      serverType: "s-1vcpu-2gb",
      image: "ubuntu-24-04-x64",
    },
    retarget: {
      from: { target: h.plan.target },
      step: "started",
      startedAt: "2026-11-06T12:00:00.000Z",
    },
  });
  await writeArtifact("plan", h.paths.files.plan, plan);
  if (token) {
    h.github.secrets.set("OPSCREW_AGENT_TOKEN", "stored");
    h.github.variables.set("OPSCREW_AGENT_URL", "wss://app.example.com/agent");
  }
  const session = await openSession(h.deps, plan, {
    command: "opscrew retarget",
    providers: [h.from, h.to],
    services: h.services,
    servers: { from: { ipv4: SERVER_IPV4 } },
  });
  return renderFiles(session);
}

describe.skipIf(!findExecutable("git"))("a move between servers and OpsCrew's agent", () => {
  it("keeps the agent's services and files with its token, and renders none without", async () => {
    const withAgent = await serverMove(true);
    const compose = withAgent.find((file) => file.path === "opscrew/runtime/compose.yaml");
    expect(compose?.content).toContain("opscrew-agent-proxy:");
    expect(withAgent.map((file) => file.path)).toEqual(
      expect.arrayContaining([
        "opscrew/runtime/agent/agent.mjs",
        "opscrew/runtime/agent/Caddyfile",
      ]),
    );

    const without = await serverMove(false);
    expect(without.map((file) => file.path).filter((path) => path.includes("agent/"))).toEqual([]);
    for (const file of without) expect(file.content, file.path).not.toContain("opscrew-agent");
  });
});
