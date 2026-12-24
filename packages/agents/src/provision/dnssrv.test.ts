import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { findExecutable } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { readArtifact, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { DnssrvApiError } from "../dnssrv/client";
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
import { portainerPlan } from "../testing/portainer";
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
      /The server is set up; only its records in OpsCrew Managed DNS are not written yet/,
    );
    expect(dns.writes).toEqual([]);
    // The apply is recorded before the records are asked about, so the refusal never loses it.
    const recorded = await readArtifact("plan", deps.paths.files.plan);
    expect(recorded.deployment.lastApplyAt).toBeDefined();
  });

  it("says once, after a failed write, that the server is set up, never that nothing changed", async () => {
    const { deps, dns, services } = await setup();
    dns.replace = async () => {
      throw new DnssrvApiError(
        "PROVIDER_ERROR",
        "OpsCrew Managed DNS is limiting requests right now. Nothing was changed. Try again in a minute.",
        429,
        "rate_limited",
        { hint: "Run the command again." },
      );
    };
    const failure = (await runProvision(deps, { services }).catch((e: unknown) => e)) as Error;
    expect(failure.message).not.toContain("Nothing was changed");
    expect(failure.message.match(/The server is set up/g)).toHaveLength(1);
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

describe.skipIf(!findExecutable("git"))(
  "opscrew provision on OpsCrew Managed DNS, second round (#187)",
  () => {
    it("stops before the server is created when its records couldn't be written after it", async () => {
      const { deps, handler, engine, dns, services } = await setup();
      dns.add("app.example.com", "A", "198.51.100.7", "user");
      await expect(runProvision(deps, { services })).rejects.toThrow(/OpsCrew did not create/);
      expect(handler.requests.map((r) => r.kind)).not.toContain("iac-apply");
      expect(engine.applied).toEqual([]);
    });

    it("shows the records hash once the server exists, and takes it alone in --approve", async () => {
      let approved: string[] = [];
      const { deps, dns, services, plan } = await setup();
      await runProvision(deps, { services });
      // Back on main, as a person would be once the deploy-setup branch is pushed.
      await deps.runner.run("git", ["-C", deps.paths.root, "checkout", "-q", "main"]);
      // The records change (www. on); a script approves them by hash, without a person.
      await writeArtifact("plan", deps.paths.files.plan, {
        ...plan,
        dns: { ...plan.dns, www: true },
      });
      const scripted = await createTestPhaseDeps({
        root: deps.paths.root,
        env: deps.env,
        runner: projectRunner(),
        approvalHandler: new ScriptedApprovalHandler(
          (request) => request.kind !== "iac-apply" || approved.includes(request.planHash ?? ""),
        ),
      });
      const planned = await runProvision(scripted, { services, planOnly: true });
      const shown = /OpsCrew Managed DNS records plan \(hash ([0-9a-f]{64})\)/.exec(
        scripted.reporter.text(),
      )?.[1] as string;
      expect(shown).toMatch(/^[0-9a-f]{64}$/);
      expect(shown).not.toBe(planned.planHash);
      expect(planned.dnsRecordsPlanHash).toBe(shown);
      dns.writes.length = 0;

      // The records hash alone is never taken for the infrastructure plan's: provision plans the
      // infrastructure afresh and asks for it, and writes nothing.
      approved = [shown];
      await expect(runProvision(scripted, { services, approveHashes: [shown] })).rejects.toThrow(
        /infrastructure plan was not approved/,
      );
      expect(dns.writes).toEqual([]);

      // Both hashes: the infrastructure first, then the records.
      await scripted.runner.run("git", ["-C", deps.paths.root, "checkout", "-q", "main"]);
      const infra = (await runProvision(scripted, { services, planOnly: true })).planHash as string;
      approved = [infra, shown];
      await runProvision(scripted, { services, approveHashes: [infra, shown] });
      expect(dns.writes).toEqual(["PUT www.app.example.com A,AAAA"]);
    });

    it("refuses OpsCrew Managed DNS on a Portainer target before anything changes", async () => {
      const { deps, services, plan } = await setup();
      const portainer = portainerPlan({ web: { mode: "caddy" } });
      await writeArtifact("plan", deps.paths.files.plan, {
        ...portainer,
        dns: { ...portainer.dns, provider: "dnssrv", domain: plan.dns.domain, proxied: false },
      });
      await expect(runProvision(deps, { services })).rejects.toThrow(
        /doesn't write records for an app in your Portainer yet/,
      );
    });
  },
);
