import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { findExecutable } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { FakeDnssrv } from "../dnssrv/testing";
import {
  createProject,
  createTestPhaseDeps,
  FakeEngine,
  FakeGitHub,
  projectRunner,
  readyRemote,
  ScriptedApprovalHandler,
  SERVER_IPV4,
  testPlan,
} from "../testing";
import { noOtherApps } from "../testing/other-apps";
import { runProvision } from "./run";

const HCLOUD = fakeSecret("hcloud-token");

/** The test plan with its domain in OpsCrew Managed DNS. */
function dnssrvPlan() {
  const plan = testPlan();
  return {
    ...plan,
    dns: {
      ...plan.dns,
      provider: "dnssrv" as const,
      domain: "app.example.com",
      proxied: false,
      zone: "example.com",
    },
  };
}

async function setup(answer: (kind: string) => boolean = () => true) {
  const plan = dnssrvPlan();
  const project = await createProject(plan);
  await writeFile(
    join(project.root, "production.env"),
    `STRIPE_SECRET_KEY=${fakeSecret("stripe-live-key")}\n`,
  );
  const handler = new ScriptedApprovalHandler((request) => answer(request.kind));
  const deps = await createTestPhaseDeps({
    root: project.root,
    env: {
      ...process.env,
      OPSCREW_HOME: join(project.root, ".home-opscrew"),
      HCLOUD_TOKEN: HCLOUD,
      OPSCREW_APP_ENV_FILE: "production.env",
    },
    runner: projectRunner(),
    approvalHandler: handler,
  });
  const engine = new FakeEngine();
  const dns = new FakeDnssrv(["example.com"]);
  const services = {
    otherApps: { inspect: noOtherApps },
    engine: async () => engine,
    provider: { configured: true, verify: async () => ({ ok: true, message: "ok" }) },
    github: new FakeGitHub(),
    tcpConnect: async () => true,
    remote: readyRemote,
    sleep: async () => undefined,
    dnssrv: dns,
  };
  return { deps, handler, engine, dns, services, plan };
}

describe.skipIf(!findExecutable("git"))("opscrew provision on OpsCrew Managed DNS (#187)", () => {
  it("writes the domain's records once the server's address is known, after their own approval", async () => {
    const { deps, handler, dns, services, plan } = await setup();
    await runProvision(deps, { services });

    const kinds = handler.requests.map((r) => r.kind);
    const infra = kinds.indexOf("iac-apply");
    const records = kinds.indexOf("iac-apply", infra + 1);
    expect(records).toBeGreaterThan(infra);
    expect(handler.requests[records]?.title).toContain("OpsCrew Managed DNS records");
    const domain = plan.dns.domain ?? "";
    expect(dns.writes[0]).toMatch(new RegExp(`^PUT ${domain.replace(/\./g, "\\.")} A`));
    expect(dns.stored.find((r) => r.fqdn === domain && r.type === "A")?.content).toBe(SERVER_IPV4);
  });

  it("writes nothing in OpsCrew Managed DNS when its records plan is refused", async () => {
    let iac = 0;
    const { deps, dns, services } = await setup((kind) => kind !== "iac-apply" || ++iac === 1);
    await expect(runProvision(deps, { services })).rejects.toThrow(
      /Nothing in OpsCrew Managed DNS was changed/,
    );
    expect(dns.writes).toEqual([]);
  });

  it("says in a plan-only run that the records follow the apply, and writes none", async () => {
    const { deps, dns, services } = await setup();
    await runProvision(deps, { services, planOnly: true });
    expect(deps.reporter.text()).toContain(
      "The domain's records in OpsCrew Managed DNS follow once this infrastructure plan is applied",
    );
    expect(dns.writes).toEqual([]);
  });
});
