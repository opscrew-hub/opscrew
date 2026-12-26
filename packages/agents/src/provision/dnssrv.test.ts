import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { findExecutable } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { type DeployPlan, readArtifact, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { DnssrvApiError } from "../dnssrv/client";
import { edgeRecordFile, readServedNames, recordServedNames } from "../dnssrv/edge";
import { doubtfulAtServer, doubtfulNote, leftAtServer, leftNote } from "../dnssrv/left";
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
  SERVER_IPV6,
  testPlan,
  writeFakeState,
} from "../testing";
import { noOtherApps } from "../testing/other-apps";
import { portainerPlan } from "../testing/portainer";
import { followingPlans } from "./more-plans";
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
    const planned = await runProvision(deps, { services, planOnly: true });
    expect(followingPlans(planned)).toEqual([
      { plan: "the records in OpsCrew Managed DNS", certain: true },
    ]);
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

describe.skipIf(!findExecutable("git"))(
  "a domain that leaves OpsCrew Managed DNS without an edge (#607)",
  () => {
    const OLD = "app.example.com";
    const NEW = "new.example.com";
    const moved = (plan: DeployPlan): DeployPlan => ({
      ...plan,
      dns: { ...plan.dns, domain: NEW },
    });
    const elsewhere = (plan: DeployPlan): DeployPlan => ({
      ...plan,
      dns: { ...plan.dns, provider: "none" },
    });
    const deployedAt = (plan: DeployPlan, domain: string): DeployPlan => ({
      ...plan,
      deployment: { ...plan.deployment, url: `https://${domain}` },
    });
    /** Provisioned at {@link OLD}; then the plan as `change` leaves it. */
    async function served(change: (plan: DeployPlan) => DeployPlan) {
      let refuse = false;
      const w = await setup(() => true);
      const handler = new ScriptedApprovalHandler(
        ({ title }) => !(refuse && title.includes("Delete the OpsCrew Managed DNS")),
      );
      const deps = await createTestPhaseDeps({
        root: w.deps.paths.root,
        env: w.deps.env,
        runner: projectRunner(),
        approvalHandler: handler,
      });
      const { services, dns } = w;
      const run = (options = {}) => runProvision(deps, { services, ...options });
      const edit = async (to: (plan: DeployPlan) => DeployPlan) => {
        const now = await readArtifact("plan", deps.paths.files.plan);
        await deps.runner.run("git", ["-C", deps.paths.root, "checkout", "-q", "main"]);
        await writeArtifact("plan", deps.paths.files.plan, to(now));
      };
      await run();
      await edit(change);
      handler.requests.length = 0;
      return { deps, handler, dns, run, edit, refuse: (value: boolean) => (refuse = value) };
    }
    const at = (dns: FakeDnssrv, name: string) =>
      dns.stored.filter(({ fqdn }) => fqdn === name).map(({ type }) => type);

    it("deletes the old domain's records before it writes the new one's, after their own approval", async () => {
      const w = await served(moved);
      w.dns.writes.length = 0;
      await w.run();
      expect(at(w.dns, OLD)).toEqual([]);
      expect(at(w.dns, NEW)).toContain("A");
      expect(w.dns.writes[0]).toContain(`DELETE ${OLD}`);
      const removal = w.handler.requests.find(({ title }) => title.includes("Delete the OpsCrew"));
      expect(removal).toMatchObject({ allowDestroy: true, confirmPhrase: "shop" });
      expect(removal?.details).toContain(OLD);
    });

    it("changes nothing when that is refused, and asks again with the next run", async () => {
      const w = await served(moved);
      w.dns.writes.length = 0;
      w.refuse(true);
      await expect(w.run()).rejects.toThrow(/not approved/);
      expect(w.dns.writes).toEqual([]);
      w.refuse(false);
      await w.run();
      expect(at(w.dns, OLD)).toEqual([]);
    });

    it("finds them by the plan's last address without this computer's record", async () => {
      const w = await served(moved);
      await rm(edgeRecordFile(w.deps.paths));
      await writeFakeState(w.deps.paths);
      await w.run();
      expect(at(w.dns, OLD)).toEqual([]);
    });

    it("keeps them while only the DNS moved elsewhere, and finds them once the domain goes", async () => {
      const w = await served(elsewhere);
      await w.run();
      expect(at(w.dns, OLD)).toContain("A");
      await w.edit(moved);
      await w.run();
      expect(at(w.dns, OLD)).toEqual([]);
    });

    it("leaves a name that points elsewhere by now, and says what it can't see", async () => {
      const { deps, plan } = await setup();
      const address = { ipv4: SERVER_IPV4, ipv6: SERVER_IPV6 };
      await recordServedNames(deps.paths, plan, address);
      const dns = new FakeDnssrv(["example.com"]);
      dns.add(OLD, "A", "198.51.100.7");
      const input = { plan: moved(deployedAt(plan, OLD)), client: () => dns };
      expect(await leftAtServer(deps, input)).toBeUndefined();
      dns.zones.clear();
      const left = await leftAtServer(deps, input);
      expect(left).toMatchObject({ unseen: true, names: [OLD] });
      if (left !== undefined) {
        expect(leftNote(left)).toMatch(/app\.example\.com.*can't read.*OpsCrew dashboard/);
        expect(leftNote(left)).toContain(SERVER_IPV4);
      }
    });

    it("records the domain it deployed, which tells every computer whose a name is", async () => {
      const w = await served((plan) => plan);
      const plan = await readArtifact("plan", w.deps.paths.files.plan);
      expect(plan.deployment.url).toBe(`https://${OLD}`);
    });

    it("does not record the first deploy as checked: only verify does", async () => {
      const w = await served((plan) => plan);
      const plan = await readArtifact("plan", w.deps.paths.files.plan);
      expect(plan.deployment.firstDeployAt).toBeUndefined();
    });

    describe("two apps on one server", () => {
      /** App 1 left {@link OLD} for {@link NEW} on another computer; app 2 serves {@link OLD} now. */
      async function outdated(www = false) {
        const { deps, plan } = await setup();
        const before = { ...plan, dns: { ...plan.dns, www } };
        await recordServedNames(deps.paths, before, { ipv4: SERVER_IPV4 });
        const dns = new FakeDnssrv(["example.com"]);
        dns.add(OLD, "A", SERVER_IPV4);
        dns.add(NEW, "A", SERVER_IPV4);
        return { deps, dns, client: () => dns, plan: deployedAt(moved(plan), NEW) };
      }

      it("leaves the other app's name alone where this computer's record is outdated", async () => {
        const { deps, client, plan } = await outdated();
        for (const mode of [{}, { teardown: true as const }]) {
          const input = { plan, client, ...mode };
          expect(await leftAtServer(deps, input)).toBeUndefined();
          const doubtful = await doubtfulAtServer(deps, input);
          expect(doubtful?.names).toEqual([OLD]);
          const note = doubtful === undefined ? "" : doubtfulNote(doubtful, "shop");
          for (const part of [OLD, "the server", SERVER_IPV4, "deleted nothing"]) {
            expect(note).toContain(part);
          }
        }
      });

      it("provisions past it, says so once, and records the new names", async () => {
        const w = await served(moved);
        await w.run();
        // As the other computer left it: the plan is up to date, this computer's record is not.
        await w.edit((plan) => plan);
        await recordServedNames(w.deps.paths, dnssrvPlan(), { ipv4: SERVER_IPV4 });
        w.dns.add(OLD, "A", SERVER_IPV4);
        w.handler.requests.length = 0;
        await w.run();
        expect(at(w.dns, OLD)).toEqual(["A"]);
        expect(w.handler.requests.some(({ title }) => title.includes("Delete the OpsCrew"))).toBe(
          false,
        );
        expect(w.deps.reporter.text()).toMatch(/app\.example\.com pointed at .*deleted nothing/);
        expect((await readServedNames(w.deps.paths))?.domain).toBe(NEW);
      });

      it("looks at www. only where the app had it, and names it where it can't tell", async () => {
        const { deps, plan } = await setup();
        const dns = new FakeDnssrv(["example.com"]);
        for (const name of [OLD, `www.${OLD}`]) dns.add(name, "A", SERVER_IPV4);
        const input = {
          ...{ plan: deployedAt(moved(plan), OLD), client: () => dns },
          address: { ipv4: SERVER_IPV4 },
        };
        // Without a record nothing says that the app had www.
        const left = await leftAtServer(deps, input);
        expect(left?.names).toEqual([OLD]);
        const doubtful = await doubtfulAtServer(deps, { ...input, left });
        expect(doubtful?.names).toEqual([`www.${OLD}`]);
        // This computer's record does.
        const withWww = { ...plan, dns: { ...plan.dns, www: true } };
        await recordServedNames(deps.paths, withWww, { ipv4: SERVER_IPV4 });
        expect((await leftAtServer(deps, input))?.names).toEqual([OLD, `www.${OLD}`]);
      });
    });

    it("covers the previews' wildcard of an earlier previews domain", async () => {
      const { deps } = await setup();
      const previews = (domain: string): DeployPlan => {
        const { domain: _domain, ...dns } = dnssrvPlan().dns;
        return {
          ...dnssrvPlan(),
          dns,
          environment: { name: "preview", previews: { domain } },
        } as unknown as DeployPlan;
      };
      await recordServedNames(deps.paths, previews("p.example.com"), { ipv4: SERVER_IPV4 });
      const dns = new FakeDnssrv(["example.com"]);
      dns.add("*.p.example.com", "A", SERVER_IPV4);
      const look = (domain: string) =>
        leftAtServer(deps, { plan: previews(domain), client: () => dns });
      expect(await look("p.example.com")).toBeUndefined();
      expect((await look("q.example.com"))?.names).toEqual(["*.p.example.com"]);
    });
  },
);
