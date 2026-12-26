/**
 * An edge proxy in front of a domain in OpsCrew Managed DNS (#599), end to end against fakes: the
 * records point at the edge, the server's certificate comes through the domain's DNS, and an edge
 * that issues its certificate only then gets a second infrastructure plan with its own approval.
 */
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { HostFactsSchema } from "@opscrew/connector-ssh-host";
import type { ApprovalRequest, FetchLike, ResourceChange } from "@opscrew/contracts";
import { findExecutable, OpsCrewError, Redactor } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import {
  type DeployPlan,
  DeployPlanSchema,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { createDnssrvClient } from "../dnssrv/client";
import { dnssrvDrift } from "../dnssrv/drift";
import {
  closedFor,
  edgeCertificateNote,
  edgeRecordFile,
  readDnssrvEdge,
  recordCertificate,
  recordDnssrvEdge,
  recordedCertificate,
} from "../dnssrv/edge";
import { leftAtEdge } from "../dnssrv/left";
import { FakeDnssrv } from "../dnssrv/testing";
import { replaceToken } from "../rotate/tokens";
import type { PublicAddressLookup } from "../shared/public-dns";
import {
  createProject,
  createTestPhaseDeps,
  FakeEngine,
  FakeGitHub,
  FakeHostServer,
  freshFacts,
  projectRunner,
  readyRemote,
  ScriptedApprovalHandler,
  SERVER_IPV4,
  SERVER_IPV6,
  testPlan,
  writeFakeState,
} from "../testing";
import { noOtherApps } from "../testing/other-apps";
import {
  certificateFirst,
  deployedEdge,
  edgeApprovalNotes,
  leavesEdgeNote,
  namesBeforeEdgeGoes,
  newEdgeNotes,
  originCertificateStep,
  preflightOriginCertificate,
  withServedEdgeNames,
} from "./dnssrv-edge";
import { followingPlans } from "./more-plans";
import { ownDnsNote } from "./own-dns";
import { runProvision } from "./run";
import type { ProvisionServices } from "./types";

const DOMAIN = "app.example.com";
const EDGE_HOST = "opscrew-shop.b-cdn.net";
const EDGE_IP = "198.51.100.20";
/** The edge as an apply records it. */
const EDGE = { displayName: "Bunny.net", cname: EDGE_HOST, ipv4: [], ipv6: [], validation: [] };
/** What the approval of the second infrastructure plan says. */
const SECOND = /plan 2 of 2/;
const HCLOUD = fakeSecret("hcloud-token");
const BUNNY_KEY = fakeSecret("generic-password", "bunny-key");
const acmeToken = (digit: string) => ["dnssrv", "acme", `testtoken${digit.repeat(16)}`].join("_");

function bunnyPlan(dns: Record<string, unknown> = {}) {
  const base = testPlan({ domain: DOMAIN });
  return DeployPlanSchema.parse({
    ...base,
    dns: {
      provider: "dnssrv",
      edge: "bunny",
      domain: DOMAIN,
      zone: "example.com",
      proxied: true,
      www: false,
      ...dns,
    },
    security: { ...base.security, httpAllowedFrom: "edge" },
  });
}

/** Bunny's API, as far as provision asks it: the pull zone, whose header rule it writes. */
function bunnyApi(): FetchLike {
  const rules: Record<string, unknown>[] = [];
  return (async (url: string | URL, init?: RequestInit) => {
    const href = String(url);
    if (href.includes("/edgerules/addOrUpdate")) {
      rules.splice(0, rules.length, {
        Guid: "guid-1",
        Enabled: true,
        ...(JSON.parse(String(init?.body)) as Record<string, unknown>),
      });
      return new Response(null, { status: 201 });
    }
    const body = href.includes("/pullzone/55")
      ? { Id: 55, Name: "opscrew-shop", EdgeRules: rules }
      : { Items: [{ Id: 4321, Domain: "example.com" }] };
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as unknown as FetchLike;
}

/** A change of the resource `type` in the edge's module. */
const edgeChange = (type: string, action: ResourceChange["action"]): ResourceChange => ({
  address: `module.edge.${type}.this`,
  type,
  name: "this",
  provider: "",
  action,
});
/** What Bunny's second plan changes: the hostname's certificate, in place. */
const CERTIFICATE = [edgeChange("bunnynet_pullzone_hostname", "update")];

/** The app of {@link bunnyPlan} without its edge. */
const directPlan = (plan: DeployPlan): DeployPlan => {
  const { edge: _edge, ...dns } = plan.dns;
  return {
    ...plan,
    dns: { ...dns, proxied: false },
    security: { ...plan.security, httpAllowedFrom: "any" },
  };
};

/** The server's answer to the look for the renewal: what it renews, or only files left of it. */
const renewing = (domain: string) =>
  `look=app-tls\nEnvironment=OPSCREW_DOMAIN=${domain}\nEnvironment=OPSCREW_DOMAIN_WWW=no\ntimer=yes\nfiles=yes\ncertificate=yes\n`;

interface World {
  plan?: DeployPlan;
  /** The infrastructure plan's changes after `applied` applies (default: the first run's, then the certificate's). */
  changes?: (applied: number) => ResourceChange[] | undefined;
  /** What the server says of the renewal (default: nothing readable). */
  look?: () => string | undefined;
  /** The address the name resolves to while provision waits (default: the edge's). */
  resolves?: () => string;
  answer?: (request: ApprovalRequest) => boolean;
  token?: string | null;
  dns?: Record<string, unknown>;
  env?: Record<string, string>;
  deployment?: Record<string, unknown>;
  /** The edge's hostname (default: the app's own at Bunny.net). */
  cname?: string;
}

async function setup(world: World = {}) {
  const planned = world.plan ?? bunnyPlan(world.dns);
  const project = await createProject({
    ...planned,
    deployment: { ...planned.deployment, ...world.deployment },
  });
  await writeFile(
    join(project.root, "production.env"),
    `STRIPE_SECRET_KEY=${fakeSecret("stripe-live-key")}\n`,
  );
  const handler = new ScriptedApprovalHandler(world.answer ?? (() => true));
  const env: Record<string, string | undefined> = {
    ...process.env,
    OPSCREW_HOME: join(project.root, ".home-opscrew"),
    HCLOUD_TOKEN: HCLOUD,
    BUNNYNET_API_KEY: BUNNY_KEY,
    OPSCREW_APP_ENV_FILE: "production.env",
    ...world.env,
  };
  delete env.OPSCREW_DNSSRV_ACME_TOKEN;
  if (world.token !== null) env.OPSCREW_DNSSRV_ACME_TOKEN = world.token ?? acmeToken("a");
  const deps = await createTestPhaseDeps({
    root: project.root,
    env,
    runner: projectRunner(),
    approvalHandler: handler,
  });
  /** Where the names pointed when each infrastructure plan was applied. */
  const atApply: string[][] = [];
  const dns = new FakeDnssrv(["example.com"]);
  const engine: FakeEngine = new FakeEngine({
    get changes() {
      const { length } = engine.applied;
      return world.changes?.(length) ?? (length === 0 ? undefined : CERTIFICATE);
    },
    outputs: {
      server_ipv4: SERVER_IPV4,
      server_ipv6: SERVER_IPV6,
      url: `https://${DOMAIN}`,
      bunny_pullzone_id: 55,
      bunny_pullzone_hostname: EDGE_HOST,
      edge_cname_target: world.cname ?? EDGE_HOST,
    },
  });
  const apply = engine.apply.bind(engine);
  engine.apply = async (...args) => {
    atApply.push(records(dns));
    return apply(...args);
  };
  const host = new FakeHostServer(HostFactsSchema.parse(freshFacts()));
  let now = 0;
  const slept: number[] = [];
  const services: ProvisionServices = {
    otherApps: { inspect: noOtherApps },
    engine: async () => engine,
    provider: { configured: true, verify: async () => ({ ok: true, message: "ok" }) },
    github: new FakeGitHub(),
    tcpConnect: async () => true,
    remote: (address) => {
      const ready = readyRemote(address);
      return {
        ...ready,
        run: async (command, options) => {
          const said = command.includes("look=app-tls") ? world.look?.() : undefined;
          return said === undefined
            ? ready.run(command, options)
            : { exitCode: 0, stdout: said, stderr: "" };
        },
      };
    },
    now: () => now,
    sleep: async (ms) => {
      slept.push(ms);
      now += ms;
    },
    edgeFetch: bunnyApi(),
    serverHost: host,
    dnssrv: dns,
    resolveName: async (): Promise<PublicAddressLookup> => ({
      state: "found",
      ipv4: [world.resolves?.() ?? EDGE_IP],
      ipv6: [],
    }),
  };
  const mainFile = () => readFile(join(project.root, "opscrew/infra/prod/main.tf"), "utf8");
  const plan = () => readArtifact("plan", deps.paths.files.plan);
  /** Back on main with what the last run left there, as a person merging the pull request. */
  const merge = async () => {
    const branch = await project.git(project.root, "rev-parse", "--abbrev-ref", "HEAD");
    await project.git(project.root, "checkout", "-q", "main");
    await project.git(project.root, "merge", "-q", "--no-edit", branch);
    await project.git(project.root, "push", "-q", "origin", "main");
  };
  /** {@link merge}, then the plan as a person edits it. */
  const edit = async (change: (plan: DeployPlan) => DeployPlan) => {
    await merge();
    await writeArtifact("plan", deps.paths.files.plan, change(await plan()));
    await project.git(project.root, "commit", "-qam", "edit the plan");
    await project.git(project.root, "push", "-q", "origin", "main");
  };
  const acmeSteps = () =>
    host.applies.filter(({ plan: applied }) =>
      applied.steps.some((step) => step.id === "dnssrv-acme-tls"),
    );
  return {
    ...{ deps, handler, engine, dns, host, services, slept, mainFile, plan, merge, edit },
    ...{ acmeSteps, atApply },
  };
}

const records = (dns: FakeDnssrv) => dns.stored.map((r) => `${r.type} ${r.fqdn} ${r.content}`);

describe.skipIf(!findExecutable("git"))(
  "opscrew provision with Bunny.net in front of OpsCrew Managed DNS (#599)",
  () => {
    it("creates the edge, points the name at it, then asks for its certificate in a second plan", async () => {
      const w = await setup();
      await runProvision(w.deps, { services: w.services });

      expect(records(w.dns)).toEqual([`CNAME ${DOMAIN} ${EDGE_HOST}`]);
      const hashes = w.engine.applied.map(({ approval }) => approval.approvedPlanHash);
      expect(hashes).toHaveLength(2);
      expect(new Set(hashes).size).toBe(2);
      const asked = w.handler.requests.filter((r) => r.kind === "iac-apply");
      const [first, pointed] = asked;
      const second = asked.find(({ details }) => SECOND.test(details));
      expect(first?.planHash).toBe(hashes[0]);
      expect(pointed?.title).toContain("OpsCrew Managed DNS records");
      // The time without HTTPS is said before the records move, not after.
      expect(pointed?.details).toContain("HTTPS");
      expect(second?.planHash).toBe(hashes[1]);

      const { deployment } = await w.plan();
      expect(deployment.edgeNames).toMatchObject({ edge: "bunny", hostnames: [DOMAIN] });
      expect(deployment.edgeNames?.at).toBeDefined();
      expect(edgeCertificateNote(await w.plan())).toBeUndefined();
      expect(await readDnssrvEdge(w.deps.paths, await w.plan())).toMatchObject({
        cname: EDGE_HOST,
      });
      expect(await dnssrvDrift(w.deps, await w.plan(), w.dns, [])).toEqual([]);
    });

    it("gets the server's certificate through the domain's DNS, its token on standard input only", async () => {
      const w = await setup();
      await runProvision(w.deps, { services: w.services });
      const [step] = w.acmeSteps();
      expect(w.acmeSteps()).toHaveLength(1);
      expect(step?.options.secrets?.dnssrvAcmeToken).toBe(acmeToken("a"));
      expect(JSON.stringify(step?.plan)).not.toContain(acmeToken("a"));
      expect(w.deps.reporter.text()).not.toContain(acmeToken("a"));
      const request = w.handler.requests.find((r) => r.title.includes("server's certificate"));
      expect(request?.details).toContain(`_acme-challenge.${DOMAIN}`);
      expect(request?.details).not.toContain(acmeToken("a"));
    });

    it("needs the ACME token before anything is created", async () => {
      const w = await setup({ token: null });
      await expect(runProvision(w.deps, { services: w.services })).rejects.toThrow(
        /OPSCREW_DNSSRV_ACME_TOKEN is missing/,
      );
      expect(w.engine.applied).toEqual([]);
      expect(w.dns.writes).toEqual([]);
    });

    it("stops waiting after 10 minutes, says what to do, and the next run goes on there", async () => {
      let address = SERVER_IPV4;
      const w = await setup({ resolves: () => address });
      await runProvision(w.deps, { services: w.services });
      expect(w.engine.applied).toHaveLength(1);
      expect(w.slept.reduce((sum, ms) => sum + ms, 0)).toBeGreaterThanOrEqual(10 * 60_000);
      expect(w.deps.reporter.text()).toContain("HTTPS isn't ready yet at Bunny.net");
      expect((await w.plan()).deployment.edgeNames).toBeUndefined();
      expect(edgeCertificateNote(await w.plan())?.problem).toContain(DOMAIN);

      address = EDGE_IP;
      await w.merge();
      await runProvision(w.deps, { services: w.services });
      expect(edgeCertificateNote(await w.plan())).toBeUndefined();
    });

    it("keeps the rest of the run when the second plan is refused, and asks again with the next", async () => {
      let refuse = true;
      const w = await setup({ answer: ({ details }) => !(refuse && SECOND.test(details)) });
      await runProvision(w.deps, { services: w.services });
      expect(w.engine.applied).toHaveLength(1);
      expect(w.deps.reporter.text()).toContain("HTTPS isn't ready yet at Bunny.net");
      const { deployment } = await w.plan();
      expect(deployment.edgeNames).toEqual({ edge: "bunny", hostnames: [DOMAIN] });
      expect(edgeCertificateNote(await w.plan())).toBeDefined();

      refuse = false;
      await w.merge();
      await runProvision(w.deps, { services: w.services });
      expect((await w.plan()).deployment.edgeNames?.at).toBeDefined();
    });

    it("says in a plan-only run what follows the infrastructure plan, and changes nothing", async () => {
      const w = await setup();
      const planned = await runProvision(w.deps, { services: w.services, planOnly: true });
      expect(followingPlans(planned)).toContainEqual({
        plan: "the infrastructure plan for Bunny.net's certificate",
        certain: true,
      });
      const text = w.deps.reporter.text();
      expect(text).toContain("A second infrastructure plan for Bunny.net's certificate");
      expect(w.dns.writes).toEqual([]);
      expect(w.engine.applied).toEqual([]);
      expect(w.host.applies).toEqual([]);
    });

    it("leaves the renewal alone without the token once it is installed, and rotates it", async () => {
      const w = await setup();
      await runProvision(w.deps, { services: w.services });
      const plan = await w.plan();
      const again = await createTestPhaseDeps({
        root: w.deps.paths.root,
        env: { ...w.deps.env, OPSCREW_DNSSRV_ACME_TOKEN: undefined },
        runner: projectRunner(),
        approvalHandler: w.handler,
      });
      await w.merge();
      await runProvision(again, { services: w.services });
      expect(w.acmeSteps()).toHaveLength(1);
      expect(again.reporter.text()).toContain("OpsCrew didn't check that setup");

      const next = await createTestPhaseDeps({
        root: w.deps.paths.root,
        env: { ...w.deps.env, OPSCREW_DNSSRV_ACME_TOKEN: acmeToken("b") },
        runner: projectRunner(),
        approvalHandler: w.handler,
      });
      const replaced = await replaceToken(next, plan, "dnssrv-acme", { server: w.services });
      expect(replaced.copies).toEqual([{ kind: "server-file" }]);
      expect(w.acmeSteps()).toHaveLength(2);
      expect(w.acmeSteps()[1]?.options.secrets?.dnssrvAcmeToken).toBe(acmeToken("b"));
      expect(next.reporter.text()).not.toContain(acmeToken("b"));
    });

    it("points the names at the server before it deletes the edge, and says how long that lasts", async () => {
      const gone = [edgeChange("bunnynet_pullzone", "delete")];
      const w = await setup({
        changes: (applied) => (applied < 2 ? undefined : applied === 2 ? gone : []),
      });
      await runProvision(w.deps, { services: w.services });
      await w.edit(directPlan);
      const before = w.handler.requests.length;
      await runProvision(w.deps, { services: w.services });

      expect(w.atApply[2]).toContain(`A ${DOMAIN} ${SERVER_IPV4}`);
      expect(w.atApply[2]?.join(" ")).not.toContain(EDGE_HOST);
      const asked = w.handler.requests.slice(before).filter((r) => r.kind === "iac-apply");
      expect(asked.map(({ title }) => title.includes("Managed DNS"))).toEqual([false, true]);
      for (const { details } of asked) {
        expect(details).toContain("until the deploy that follows");
        expect(details).toContain("Bunny.net");
      }
    });

    it("leaves the edge and the app working when that records plan is refused", async () => {
      let refuse = false;
      const w = await setup({
        changes: (applied) =>
          applied < 2 ? undefined : [edgeChange("bunnynet_pullzone", "delete")],
        answer: ({ title }) => !(refuse && title.includes("Managed DNS")),
      });
      await runProvision(w.deps, { services: w.services });
      await w.edit(directPlan);
      refuse = true;
      await expect(runProvision(w.deps, { services: w.services })).rejects.toThrow(
        /Nothing was changed: Bunny\.net is still in front of the app/,
      );
      expect(w.engine.applied).toHaveLength(2);
      expect(records(w.dns)).toEqual([`CNAME ${DOMAIN} ${EDGE_HOST}`]);
    });

    it("switches to another edge by the server's address, and waits until the old answer is gone", async () => {
      const plan = bunnyPlan();
      const w = await setup({
        plan: {
          ...plan,
          deployment: { ...plan.deployment, lastApplyAt: "2026-12-01T10:00:00.000Z" },
        },
        changes: (applied) =>
          applied === 0
            ? [
                edgeChange("gcore_cdn_resource", "delete"),
                edgeChange("bunnynet_pullzone", "create"),
              ]
            : undefined,
      });
      w.dns.add(DOMAIN, "CNAME", "cl-1.gcdn.co");
      await runProvision(w.deps, { services: w.services });
      expect(w.atApply[0]).toContain(`A ${DOMAIN} ${SERVER_IPV4}`);
      expect(records(w.dns)).toEqual([`CNAME ${DOMAIN} ${EDGE_HOST}`]);
      expect(w.slept.reduce((sum, ms) => sum + ms, 0)).toBeGreaterThanOrEqual(300_000);
    });

    it("says before adding an edge that closes the server how long the app is unreachable", () => {
      const live = bunnyPlan();
      const fastly: DeployPlan = {
        ...live,
        dns: { ...live.dns, edge: "fastly" },
        deployment: { ...live.deployment, lastApplyAt: "2026-12-01T10:00:00.000Z" },
      };
      const add = [edgeChange("fastly_service_vcl", "create")];
      expect(edgeApprovalNotes(fastly, add).join(" ")).toMatch(
        /takes web traffic from Fastly only.*nobody reaches.*and the deploy that follows this run has finished/,
      );
      // Nobody visits a first deployment yet; Bunny.net's server stays open.
      expect(edgeApprovalNotes({ ...fastly, deployment: live.deployment }, add)).toEqual([]);
      expect(edgeApprovalNotes({ ...fastly, dns: live.dns }, add)).toEqual([]);
      expect(edgeApprovalNotes(fastly, [edgeChange("fastly_service_vcl", "update")])).toEqual([]);
    });

    it("asks for the token before it approves a plan that replaces the server", async () => {
      const w = await setup({
        changes: (applied) =>
          applied < 2
            ? undefined
            : [
                {
                  address: "module.server.hcloud_server.this",
                  type: "hcloud_server",
                  name: "this",
                  provider: "",
                  action: "replace",
                },
              ],
      });
      await runProvision(w.deps, { services: w.services });
      await w.merge();
      const { length } = w.handler.requests;
      const again = await createTestPhaseDeps({
        root: w.deps.paths.root,
        env: { ...w.deps.env, OPSCREW_DNSSRV_ACME_TOKEN: undefined },
        runner: projectRunner(),
        approvalHandler: w.handler,
      });
      await expect(runProvision(again, { services: w.services })).rejects.toThrow(
        /OPSCREW_DNSSRV_ACME_TOKEN is missing: this plan makes a new server/,
      );
      expect(w.handler.requests.slice(length).map((r) => r.kind)).not.toContain("iac-apply");
      expect(w.engine.applied).toHaveLength(2);
    });

    it("believes the server, not this computer's record, about the certificate it renews", async () => {
      let look = "look=app-tls\n";
      const w = await setup({ look: () => look });
      await runProvision(w.deps, { services: w.services });
      await w.merge();
      const again = await createTestPhaseDeps({
        root: w.deps.paths.root,
        env: { ...w.deps.env, OPSCREW_DNSSRV_ACME_TOKEN: undefined },
        runner: projectRunner(),
        approvalHandler: w.handler,
      });
      // Recorded here, but the server was replaced since, from another computer.
      const { length } = w.engine.applied;
      await expect(runProvision(again, { services: w.services })).rejects.toThrow(
        /OPSCREW_DNSSRV_ACME_TOKEN is missing/,
      );
      expect(w.engine.applied).toHaveLength(length);
      // Not recorded here, but installed from another computer.
      await recordCertificate(w.deps.paths, undefined);
      look = renewing(DOMAIN);
      await runProvision(again, { services: w.services });
      expect(w.acmeSteps()).toHaveLength(1);
      expect(again.reporter.text()).toContain("OpsCrew didn't check that setup");
    });

    describe("a domain that leaves together with its edge, or its DNS elsewhere", () => {
      const NEW = "new.example.com";
      const gone = [edgeChange("bunnynet_pullzone", "delete")];
      const kept = [edgeChange("bunnynet_pullzone_hostname", "replace")];
      const moved = (plan: DeployPlan): DeployPlan => ({
        ...plan,
        dns: { ...plan.dns, domain: NEW },
      });
      const without = (plan: DeployPlan): DeployPlan => {
        const { domain: _domain, zone: _zone, ...dns } = directPlan(plan).dns;
        // Only `none` may go without a domain.
        return { ...directPlan(plan), dns: { ...dns, provider: "none" } };
      };
      const elsewhere = (plan: DeployPlan): DeployPlan => ({
        ...directPlan(plan),
        dns: { ...directPlan(plan).dns, provider: "none" },
      });
      const cases = [
        ["changed, the edge kept", moved, kept],
        ["changed, the edge removed", (plan: DeployPlan) => directPlan(moved(plan)), gone],
        ["removed with the edge", without, gone],
        ["in other DNS, the edge removed", elsewhere, gone],
      ] as const;
      const changes = (last: readonly ResourceChange[]) => (applied: number) =>
        applied < 2 ? undefined : applied === 2 ? [...last] : [];

      for (const [what, change, last] of cases) {
        it(`leaves no name at Bunny.net: the domain ${what}`, async () => {
          const w = await setup({ changes: changes(last) });
          await runProvision(w.deps, { services: w.services });
          await w.edit(change);
          const before = w.handler.requests.length;
          await runProvision(w.deps, { services: w.services });

          expect(w.atApply[2]?.filter((record) => record.includes(` ${DOMAIN} `))).toEqual([]);
          expect(records(w.dns).join(" ")).not.toContain(` ${DOMAIN} `);
          const asked = w.handler.requests.slice(before).filter((r) => r.kind === "iac-apply");
          // The infrastructure's approval names it before anything changes; the deletion is typed.
          expect(asked[0]?.details).toContain(DOMAIN);
          expect(asked[0]?.details).toContain("OpsCrew Managed DNS");
          expect(asked[0]?.details).toContain("Bunny.net");
          expect(asked[1]?.title).toContain("Delete");
          expect(asked[1]).toMatchObject({ allowDestroy: true, confirmPhrase: "shop" });
        });

        it(`changes nothing when that is refused: the domain ${what}`, async () => {
          let refuse = false;
          const w = await setup({
            changes: changes(last),
            answer: ({ title }) => !(refuse && title.includes("Delete the OpsCrew Managed DNS")),
          });
          await runProvision(w.deps, { services: w.services });
          await w.edit(change);
          refuse = true;
          await expect(runProvision(w.deps, { services: w.services })).rejects.toThrow(
            /Nothing was changed/,
          );
          expect(w.engine.applied).toHaveLength(2);
          expect(records(w.dns)).toEqual([`CNAME ${DOMAIN} ${EDGE_HOST}`]);
          // The next run still knows of the name.
          refuse = false;
          await runProvision(w.deps, { services: w.services });
          expect(records(w.dns).join(" ")).not.toContain(` ${DOMAIN} `);
        });
      }

      it("shows the deletion's own hash in a plan-only run, and changes nothing", async () => {
        const w = await setup({ changes: changes(gone) });
        await runProvision(w.deps, { services: w.services });
        await w.edit(elsewhere);
        const shown = await runProvision(w.deps, { services: w.services, planOnly: true });
        expect(shown.leftRecordsPlanHash).toMatch(/^[0-9a-f]{64}$/);
        expect(w.deps.reporter.text()).toContain(`delete CNAME ${DOMAIN}`);
        expect(records(w.dns)).toEqual([`CNAME ${DOMAIN} ${EDGE_HOST}`]);
      });

      it("says in a plan-only run that also replaces the server that the records follow it", async () => {
        const w = await setup({
          changes: changes([
            ...gone,
            {
              ...edgeChange("hcloud_server", "replace"),
              address: "module.server.hcloud_server.this",
            },
          ]),
        });
        await runProvision(w.deps, { services: w.services });
        await w.edit(directPlan);
        const shown = await runProvision(w.deps, { services: w.services, planOnly: true });
        expect(shown.dnsRecordsPlanHash).toMatch(/^[0-9a-f]{64}$/);
        expect(followingPlans(shown)).toContainEqual({
          plan: "the records in OpsCrew Managed DNS",
          certain: true,
        });
      });

      it("keeps the names while the same edge serves them with DNS elsewhere, and remembers them", async () => {
        const w = await setup();
        const plan = bunnyPlan();
        await recordDnssrvEdge(w.deps.paths, plan, EDGE);
        w.dns.add(DOMAIN, "CNAME", EDGE_HOST);
        const client = () => w.dns;
        const other: DeployPlan = { ...plan, dns: { ...plan.dns, provider: "none" } };
        expect(await leftAtEdge(w.deps, { plan: other, client })).toBeUndefined();
        const later = await leftAtEdge(w.deps, { plan: elsewhere(plan), client });
        expect(later).toMatchObject({ names: [DOMAIN], displayName: "Bunny.net" });
      });

      it("leaves a name that points elsewhere by now, and asks nothing", async () => {
        const w = await setup();
        await recordDnssrvEdge(w.deps.paths, bunnyPlan(), EDGE);
        w.dns.add(DOMAIN, "CNAME", "another-app.b-cdn.net");
        const plan = moved(bunnyPlan());
        expect(await leftAtEdge(w.deps, { plan, client: () => w.dns })).toBeUndefined();
      });

      it("keeps the name an app serves from now on as www., and takes www. off the edge first", async () => {
        const w = await setup();
        const plan = bunnyPlan();
        const at = (domain: string, www: boolean): DeployPlan => ({
          ...plan,
          dns: { ...plan.dns, domain, www },
        });
        await recordDnssrvEdge(w.deps.paths, at("example.com", true), EDGE);
        w.dns.add("example.com", "ALIAS", EDGE_HOST);
        w.dns.add("www.example.com", "CNAME", EDGE_HOST);
        const client = () => w.dns;
        const toWww = await leftAtEdge(w.deps, { plan: at("www.example.com", false), client });
        expect(toWww?.names).toEqual(["example.com"]);
        const noWww = await leftAtEdge(w.deps, { plan: at("example.com", false), client });
        expect(noWww?.names).toEqual(["www.example.com"]);
      });

      it("leaves another app's name alone where the edge's address is the account's", async () => {
        const SHARED = "cl-ab12cd34.gcdn.co";
        const w = await setup({
          changes: (applied) => (applied < 2 ? undefined : []),
          cname: SHARED,
        });
        await runProvision(w.deps, { services: w.services });
        // Another computer moved the app to a new name, and another app took the old one.
        const theirs = moved(bunnyPlan());
        w.dns.stored.splice(0);
        w.dns.add(NEW, "CNAME", SHARED);
        w.dns.add(DOMAIN, "CNAME", SHARED);
        w.engine.scenario.outputs = { ...w.engine.outputs, url: `https://${NEW}` };
        await w.edit((plan) => ({
          ...plan,
          dns: theirs.dns,
          deployment: { ...plan.deployment, url: `https://${NEW}` },
        }));
        const before = w.handler.requests.length;
        await runProvision(w.deps, { services: w.services });
        expect(records(w.dns)).toContain(`CNAME ${DOMAIN} ${SHARED}`);
        const asked = w.handler.requests.slice(before).filter((r) => r.kind === "iac-apply");
        expect(asked.filter(({ details }) => details.includes(DOMAIN))).toEqual([]);
        expect(w.deps.reporter.text()).toMatch(/app\.example\.com pointed at .*deleted nothing/);
      });

      it("says what it can't see: a zone that isn't there", async () => {
        const w = await setup();
        await recordDnssrvEdge(w.deps.paths, bunnyPlan(), EDGE);
        w.dns.zones.clear();
        const gonePlan = elsewhere(bunnyPlan());
        const plan: DeployPlan = {
          ...gonePlan,
          deployment: { ...gonePlan.deployment, url: `https://${DOMAIN}` },
        };
        const left = await leftAtEdge(w.deps, { plan, client: () => w.dns });
        expect(left?.unseen).toBe(true);
        expect(edgeApprovalNotes(plan, gone, left).join(" ")).toMatch(
          /app\.example\.com.*can't read.*OpsCrew dashboard/,
        );
      });

      describe("without this computer's record of the edge", () => {
        const SHARED = "cl-ab12cd34.gcdn.co";
        /** The first run's state, and a record file that is gone. */
        const forgotten = async (world: World, change: (plan: DeployPlan) => DeployPlan) => {
          const w = await setup(world);
          await runProvision(w.deps, { services: w.services });
          await w.edit(change);
          await rm(edgeRecordFile(w.deps.paths));
          await writeFakeState(w.deps.paths);
          return w;
        };
        const state = (cname: string, id = "bunny") => ({
          id,
          outputs: async () => ({ url: `https://${DOMAIN}`, edge_cname_target: cname }),
        });

        for (const [what, change, last] of cases) {
          it(`finds the names by the edge's address in the state: the domain ${what}`, async () => {
            const w = await forgotten({ changes: changes(last) }, change);
            // A name from an earlier edit, one that points elsewhere, and one of the user's own.
            w.dns.add("old.example.com", "CNAME", EDGE_HOST);
            w.dns.add("shop.example.com", "CNAME", "opscrew-other.b-cdn.net");
            w.dns.add("mine.example.com", "CNAME", EDGE_HOST, "user");
            const before = w.handler.requests.length;
            await runProvision(w.deps, { services: w.services });

            const there = w.atApply[2]?.join(" ") ?? "";
            expect(there).not.toContain(` ${DOMAIN} `);
            expect(there).not.toContain(" old.example.com ");
            expect(there).toContain(" shop.example.com ");
            expect(there).toContain(" mine.example.com ");
            const asked = w.handler.requests.slice(before).filter((r) => r.kind === "iac-apply");
            for (const name of [DOMAIN, "old.example.com", EDGE_HOST]) {
              expect(asked[0]?.details).toContain(name);
              expect(asked[1]?.details).toContain(name);
            }
            expect(asked[1]).toMatchObject({ allowDestroy: true, confirmPhrase: "shop" });
          });
        }

        it("looks at the app's own names only at an address its other apps may share", async () => {
          const w = await setup();
          w.dns.add(DOMAIN, "CNAME", SHARED);
          w.dns.add("shop.example.com", "CNAME", SHARED);
          const plan = moved(bunnyPlan());
          const left = await leftAtEdge(w.deps, {
            ...{ plan, client: () => w.dns, state: state(SHARED, "gcore") },
          });
          expect(left).toMatchObject({ names: [DOMAIN], displayName: "Gcore" });
        });

        it("deletes older names first: refused, no name has moved", async () => {
          for (const refused of ["Delete the OpsCrew Managed DNS", "Point the OpsCrew"] as const) {
            let refuse = false;
            const world: World = {
              changes: changes(gone),
              answer: ({ title }) => !(refuse && title.startsWith(refused)),
            };
            // The edge goes and the domain stays, so its name moves to the server first.
            const w = await forgotten(world, directPlan);
            w.dns.add("old.example.com", "CNAME", EDGE_HOST);
            refuse = true;
            const error = await runProvision(w.deps, { services: w.services }).catch(
              (e: unknown) => e as Error,
            );
            const { message } = error as Error;
            expect(w.engine.applied).toHaveLength(2);
            expect(records(w.dns)).toContain(`CNAME ${DOMAIN} ${EDGE_HOST}`);
            expect(await closedFor(w.deps.paths)).toBeUndefined();
            const old = `CNAME old.example.com ${EDGE_HOST}`;
            if (refused.startsWith("Delete")) {
              expect(message).toContain("Nothing was changed");
              expect(records(w.dns)).toContain(old);
            } else {
              expect(message).not.toContain("Nothing was changed");
              expect(message).toContain("Only the records of old.example.com were deleted");
              expect(records(w.dns)).not.toContain(old);
            }
          }
        });

        it("names the address to look for when the DNS moved away and it can't look", async () => {
          for (const client of [
            () => createDnssrvClient({ fetch: bunnyApi(), env: {}, redactor: new Redactor() }),
            () => new FakeDnssrv([]),
          ]) {
            const w = await setup();
            const plan = elsewhere(bunnyPlan());
            const left = await leftAtEdge(w.deps, { plan, client, state: state(EDGE_HOST) });
            expect(left).toMatchObject({ unseen: true, names: [DOMAIN] });
            const note = edgeApprovalNotes(plan, gone, left).join(" ");
            expect(note).toContain(DOMAIN);
            expect(note).toContain(EDGE_HOST);
            expect(note).toMatch(/before you approve this/);
          }
        });

        it("remembers the names an edge keeps serving after the DNS moved elsewhere", async () => {
          const w = await forgotten({}, (plan) => ({
            ...plan,
            dns: { ...plan.dns, provider: "none" },
          }));
          await runProvision(w.deps, { services: w.services });
          expect(records(w.dns)).toEqual([`CNAME ${DOMAIN} ${EDGE_HOST}`]);
          const later = await leftAtEdge(w.deps, {
            ...{ plan: elsewhere(bunnyPlan()), client: () => w.dns },
          });
          expect(later).toMatchObject({ names: [DOMAIN], displayName: "Bunny.net" });
        });

        it("asks nothing with nothing left there, or without an edge in the state", async () => {
          const w = await setup();
          const plan = moved(bunnyPlan());
          const client = () => w.dns;
          expect(await leftAtEdge(w.deps, { plan, client, state: state(EDGE_HOST) })).toBe(
            undefined,
          );
          w.dns.add(DOMAIN, "CNAME", EDGE_HOST);
          const outputs = async () => ({ url: `https://${DOMAIN}` });
          expect(
            await leftAtEdge(w.deps, { plan, client, state: { id: "bunny", outputs } }),
          ).toBeUndefined();
        });
      });
    });

    it("records a certificate for the leaving edge only when the server has one", async () => {
      const gone = [edgeChange("fastly_service_vcl", "delete")];
      const plan = directPlan(bunnyPlan());
      const w = await setup();
      const look = (said: string | undefined) =>
        namesBeforeEdgeGoes(w.deps, {
          plan,
          changes: gone,
          client: w.dns,
          address: async () => ({ ipv4: SERVER_IPV4 }),
          command: "opscrew provision",
          phase: "provision",
          server: async () => {
            if (said === undefined) throw new Error("no answer");
            return {
              name: "app",
              remote: {
                host: SERVER_IPV4,
                run: async () => ({ exitCode: 0, stdout: said, stderr: "" }),
              },
              facts: w.host.facts,
              apply: (remote, hostPlan, options) => w.host.apply(remote, hostPlan, options),
              verifyLogin: async () => true,
              sshPort: 22,
              alone: true,
            };
          },
        });
      await look(undefined);
      expect(await recordedCertificate(w.deps.paths)).toBeUndefined();
      await look("look=app-tls\n");
      expect(await recordedCertificate(w.deps.paths)).toBeUndefined();
      await look(renewing(DOMAIN));
      expect(await recordedCertificate(w.deps.paths)).toEqual({ domain: DOMAIN, www: false });
    });

    it("says in every later stop that nobody reaches the app, until a run finishes", async () => {
      let refuse = false;
      let fails = true;
      const w = await setup({
        changes: (applied) =>
          applied < 2
            ? undefined
            : applied === 2
              ? [edgeChange("bunnynet_pullzone", "delete")]
              : [],
        answer: ({ title }) => !(refuse && !title.includes("Managed DNS")),
      });
      await runProvision(w.deps, { services: w.services });
      await w.edit(directPlan);
      const apply = w.engine.apply.bind(w.engine);
      w.engine.apply = async (...args) => {
        if (fails) throw new OpsCrewError("ENGINE_FAILED", "The apply failed.");
        return apply(...args);
      };
      const unreachable = /nobody reaches the app.*Bunny\.net/;
      const stop = () => runProvision(w.deps, { services: w.services });
      await expect(stop()).rejects.toThrow(unreachable);
      await expect(stop()).rejects.toThrow(unreachable);
      refuse = true;
      await expect(stop()).rejects.toThrow(unreachable);
      refuse = false;
      fails = false;
      await runProvision(w.deps, { services: w.services });
      expect(await closedFor(w.deps.paths)).toBeUndefined();
    });

    it("shows in a plan-only run what adding Fastly to a live app means", async () => {
      const live = bunnyPlan();
      const w = await setup({
        plan: DeployPlanSchema.parse({
          ...live,
          dns: { ...live.dns, edge: "fastly" },
          deployment: { ...live.deployment, lastApplyAt: "2026-12-01T10:00:00.000Z" },
        }),
        changes: () => [edgeChange("fastly_service_vcl", "create")],
      });
      w.deps.env.FASTLY_API_KEY = BUNNY_KEY;
      const services: ProvisionServices = {
        ...w.services,
        edgeFetch: (async (url: string | URL) =>
          new Response(
            JSON.stringify(
              String(url).includes("public-ip-list")
                ? { addresses: ["23.235.32.0/20"], ipv6_addresses: ["2a04:4e40::/32"] }
                : { id: "tok-1" },
            ),
            { status: 200, headers: { "Content-Type": "application/json" } },
          )) as unknown as FetchLike,
      };
      await runProvision(w.deps, { services, planOnly: true });
      expect(w.deps.reporter.text()).toContain("takes web traffic from Fastly only");
    });

    it("stops the second plan when it would delete something or change more than the edge", async () => {
      for (const extra of [
        edgeChange("bunnynet_pullzone", "replace"),
        {
          ...edgeChange("hcloud_firewall", "update"),
          address: "module.server.hcloud_firewall.this",
        },
      ]) {
        const w = await setup({
          changes: (applied) => (applied === 1 ? [...CERTIFICATE, extra] : undefined),
        });
        await runProvision(w.deps, { services: w.services });
        expect(w.engine.applied).toHaveLength(1);
        expect(w.handler.requests.some(({ details }) => SECOND.test(details))).toBe(false);
        const text = w.deps.reporter.text();
        expect(text).toContain("HTTPS isn't ready yet at Bunny.net");
        expect(text).toContain(extra.address);
        expect(text).toContain("Run `opscrew provision` again");
      }
    });

    it("finds a renewal set up from another computer, and forgets it only once its files are gone", async () => {
      const w = await setup();
      const plan = directPlan(bunnyPlan());
      let look = "look=app-tls\nfiles=yes\n";
      const step = () =>
        originCertificateStep(w.deps, {
          plan,
          command: "opscrew provision",
          phase: "provision",
          server: async () => ({
            name: "app",
            remote: {
              host: SERVER_IPV4,
              run: async (command: string) => ({
                exitCode: 0,
                stdout: command.includes("look=app-tls")
                  ? look
                  : command.includes("dnssrv-acme-tls.remove.check")
                    ? "state=in-place\n"
                    : "root\n",
                stderr: "",
              }),
            },
            facts: w.host.facts,
            apply: (remote, hostPlan, options) => w.host.apply(remote, hostPlan, options),
            verifyLogin: async () => true,
            sshPort: 22,
            alone: true,
          }),
        });
      // Nothing recorded: no app without such an edge is asked anything.
      expect(await step()).toBeUndefined();
      await recordCertificate(w.deps.paths, { domain: DOMAIN, www: false });
      await step();
      expect(await recordedCertificate(w.deps.paths)).toBeDefined();
      look = "look=app-tls\n";
      await step();
      expect(await recordedCertificate(w.deps.paths)).toBeUndefined();
    });
  },
);

/** A scoped Bunny key as its API makes them; put together so no secret-shaped text is in here. */
const bunnyAcmeKey = ["bnyscpd", `testkey${"c".repeat(24)}`].join("_");

describe.skipIf(!findExecutable("git"))(
  "opscrew provision with Bunny.net and the DNS elsewhere (#607)",
  () => {
    const dns = { provider: "bunny", edge: undefined };

    it("gets the server's certificate through Bunny DNS, and the edge's in a second plan", async () => {
      const w = await setup({ dns, token: null, env: { OPSCREW_BUNNY_ACME_KEY: bunnyAcmeKey } });
      await runProvision(w.deps, { services: w.services });
      const [step] = w.acmeSteps();
      expect(step?.options.secrets).toEqual({ acmeDns01Token: bunnyAcmeKey });
      expect(step?.plan.steps[0]?.params).toMatchObject({
        dnsId: "bunny",
        dnsZone: "example.com",
        dnsZoneId: 4321,
      });
      expect(JSON.stringify([step?.plan, w.handler.requests])).not.toContain(bunnyAcmeKey);
      expect(w.deps.reporter.text()).not.toContain(bunnyAcmeKey);
      expect(w.engine.applied).toHaveLength(2);
      expect(w.dns.writes).toEqual([]);
      expect((await w.plan()).deployment.edgeNames).toMatchObject({
        edge: "bunny",
        hostnames: [DOMAIN],
        at: expect.any(String),
      });
      expect(await w.mainFile()).not.toContain("certificate_later");
    });

    it("asks the server through which DNS it renews, and needs the token for another", async () => {
      const at = { lastApplyAt: "2026-12-01T00:00:00.000Z" };
      let look = `${renewing(DOMAIN)}Environment=OPSCREW_ACME_HOOK=/usr/local/lib/opscrew/opscrew-acme-dns01-bunny\n`;
      const w = await setup({ dns, token: null, deployment: at, look: () => look });
      const plan = await w.plan();
      const zone = { id: 4321, name: "example.com" };
      const check = () =>
        preflightOriginCertificate(w.deps, plan, zone, w.services, "opscrew provision");
      await expect(check()).resolves.toBeUndefined();
      look = renewing(DOMAIN);
      await expect(check()).rejects.toThrow(/OPSCREW_BUNNY_ACME_KEY is missing/);
    });

    it("looks for a renewal this computer has no record of when an app leaves Bunny.net", async () => {
      const w = await setup({ dns, token: null });
      const asked: string[] = [];
      const step = (before: string | undefined) =>
        originCertificateStep(w.deps, {
          plan: directPlan(bunnyPlan(dns)),
          before,
          command: "opscrew provision",
          phase: "provision",
          server: async () => {
            asked.push(String(before));
            throw new Error("asked the server");
          },
        });
      expect(await step(undefined)).toBeUndefined();
      expect(await step("gcore")).toBeUndefined();
      await expect(step("bunny")).rejects.toThrow("asked the server");
      expect(asked).toEqual(["bunny"]);
    });

    it("keeps asking later while the name doesn't point at the edge", async () => {
      const w = await setup({
        dns,
        token: null,
        env: { OPSCREW_BUNNY_ACME_KEY: bunnyAcmeKey },
        resolves: () => SERVER_IPV4,
      });
      await runProvision(w.deps, { services: w.services });
      expect(w.engine.applied).toHaveLength(1);
      expect((await w.plan()).deployment.edgeNames).toEqual({ edge: "bunny", hostnames: [] });
      expect(await w.mainFile()).toContain("certificate_later");
      expect(edgeCertificateNote(await w.plan())?.problem).toContain("HTTPS isn't ready yet");
      expect(w.deps.reporter.text()).toContain("Bunny.net's name servers");
    });

    it.each([
      ["no key", {}, /OPSCREW_BUNNY_ACME_KEY is missing/],
      ["the account's key", { OPSCREW_BUNNY_ACME_KEY: BUNNY_KEY }, /same key as BUNNYNET_API_KEY/],
      ["something else", { OPSCREW_BUNNY_ACME_KEY: "x".repeat(30) }, /doesn't look like/],
    ])("stops before anything is created with %s", async (_name, env, message) => {
      const w = await setup({ dns, token: null, env });
      await expect(runProvision(w.deps, { services: w.services })).rejects.toThrow(message);
      expect(w.engine.applied).toEqual([]);
      expect(w.host.applies).toEqual([]);
    });

    it("refuses DNS that OpsCrew can't write for a new app, and names what works", async () => {
      const w = await setup({ dns: { provider: "none" }, token: null });
      await expect(runProvision(w.deps, { services: w.services })).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringContaining('dns.provider "none"'),
        hint: expect.stringContaining('Gcore (dns.provider "gcore")'),
      });
      expect(w.engine.applied).toEqual([]);
    });

    it("only warns for an app that ran behind that edge already, and refuses a new edge", async () => {
      const w = await setup({
        dns: { provider: "none" },
        token: null,
        deployment: { lastApplyAt: "2026-12-01T00:00:00.000Z" },
      });
      const plan = await w.plan();
      const check = () =>
        preflightOriginCertificate(w.deps, plan, undefined, w.services, "opscrew provision");
      // Live without an edge until now: Bunny.net would be new.
      await expect(check()).rejects.toThrow(/Nothing was changed/);
      const infra = join(w.deps.paths.root, "opscrew/infra/prod");
      await mkdir(infra, { recursive: true });
      await writeFile(
        join(infra, "main.tf"),
        'module "edge" {\n  source = "../modules/bunny-edge"\n',
      );
      await check();
      expect(w.deps.reporter.text()).toContain("Once the server's certificate ends");
    });

    it.each([
      ["OpsCrew Managed DNS", {}, {}],
      ["Bunny DNS", dns, { OPSCREW_BUNNY_ACME_KEY: bunnyAcmeKey }],
    ])(
      "gets the server's certificate before the names of a live app move (%s)",
      async (_n, at, env) => {
        const behind = bunnyPlan(at);
        let refuse = true;
        let refuseInfra = false;
        const w = await setup({
          plan: directPlan(behind),
          env,
          changes: (applied) =>
            applied === 1 ? [edgeChange("bunnynet_pullzone", "create")] : undefined,
          answer: ({ title }) =>
            !(refuse && title.includes("server's certificate")) &&
            !(refuseInfra && title.startsWith("Apply the infrastructure plan")),
        });
        await runProvision(w.deps, { services: w.services });
        await w.edit((plan) => ({ ...plan, dns: behind.dns, security: behind.security }));

        // Refused: the app runs on as it did, and its names stay.
        const [names, asked] = [records(w.dns), w.handler.requests.length];
        await expect(runProvision(w.deps, { services: w.services })).rejects.toThrow();
        expect(w.engine.applied).toHaveLength(1);
        expect(records(w.dns)).toEqual(names);

        refuse = false;
        const applied: number[] = [];
        const apply = w.host.apply.bind(w.host);
        w.host.apply = (remote, plan, options) => {
          if (plan.steps.some(({ id }) => id === "dnssrv-acme-tls")) {
            applied.push(w.engine.applied.length);
            expect(records(w.dns)).toEqual(names);
          }
          return apply(remote, plan, options);
        };
        // The certificate is on the server by the time the infrastructure plan is refused.
        refuseInfra = true;
        const stop = await runProvision(w.deps, { services: w.services }).catch(
          (error: unknown) => error as Error,
        );
        expect(applied).toHaveLength(1);
        expect(w.engine.applied).toHaveLength(1);
        const { message } = stop as Error;
        expect(message).not.toContain("Nothing was changed");
        expect(message).toContain("certificate and its daily renewal are on the server");
        expect(records(w.dns)).toEqual(names);

        refuseInfra = false;
        await runProvision(w.deps, { services: w.services });
        expect(applied[0]).toBe(1);
        // The approval that moves the names says how long visitors get an error.
        const said = w.handler.requests
          .slice(asked)
          .map(({ details }) => details)
          .join("\n");
        expect(said).toMatch(/HTTPS fails.*second infrastructure plan/s);
        expect(said).toMatch(/up to about half an hour/);
      },
    );
  },
);

describe("an app that changes its edge (#607)", () => {
  const at = "2026-12-01T00:00:00.000Z";
  const planOf = (dns: Record<string, unknown>, deployment: Record<string, unknown>) =>
    DeployPlanSchema.parse({ ...bunnyPlan(dns), deployment });

  it("is recorded without certificates at Bunny.net unless it was behind it already", () => {
    const plan = planOf({ provider: "bunny", edge: undefined }, { lastApplyAt: at });
    expect(withServedEdgeNames(plan, "bunny").deployment.edgeNames).toBeUndefined();
    for (const before of ["gcore", undefined]) {
      expect(withServedEdgeNames(plan, before).deployment.edgeNames).toEqual({
        edge: "bunny",
        hostnames: [],
      });
    }
    const gone = planOf(
      { provider: "gcore", edge: undefined },
      { lastApplyAt: at, edgeNames: { edge: "bunny", hostnames: [DOMAIN], at } },
    );
    expect(withServedEdgeNames(gone, "bunny").deployment.edgeNames).toBeUndefined();
  });

  it("says that the site fails until the deploy when it leaves Gcore", () => {
    const deployed = { lastApplyAt: at };
    const bunny = planOf({ provider: "bunny", edge: undefined }, deployed);
    const direct = planOf({ provider: "gcore", edge: undefined, proxied: false }, deployed);
    const gcore = planOf({ provider: "gcore", edge: undefined }, deployed);
    expect(leavesEdgeNote(bunny, "gcore")).toContain("a certificate it signed itself");
    expect(leavesEdgeNote(direct, "gcore")).toContain("let the deploy run right after");
    expect(leavesEdgeNote(direct, "bunny")).toContain("only to Bunny.net, so");
    // Gcore takes the certificate the server has, and sends the same header.
    expect(leavesEdgeNote(gcore, "bunny")).toBeUndefined();
    expect(leavesEdgeNote(gcore, "gcore")).toBeUndefined();
    expect(leavesEdgeNote(gcore, undefined)).toBeUndefined();
    // With OpsCrew Managed DNS the names move by their own plan, and the approval says that.
    expect(
      leavesEdgeNote(planOf({ edge: undefined, proxied: false }, deployed), "gcore"),
    ).toBeUndefined();
  });

  it("says that the site fails until the deploy when it leaves Fastly, whose certificate the server asks for", () => {
    const deployed = { lastApplyAt: at };
    for (const provider of ["bunny", "gcore"]) {
      const direct = planOf({ provider, edge: undefined, proxied: false }, deployed);
      expect(leavesEdgeNote(direct, "fastly")).toBe(
        `${DOMAIN} moves away from Fastly. Until the next deploy the server serves the site only to Fastly, so visitors get an error once this plan is applied: merge the pull request and let the deploy run right after.`,
      );
      // No other edge shows Fastly's client certificate either.
      const other = planOf({ provider, edge: undefined }, deployed);
      expect(leavesEdgeNote(other, "fastly")).toContain("only to Fastly, so");
    }
  });

  it("names the gap before the names of a live app move to each edge", () => {
    const deployed = { lastApplyAt: at };
    const bunny = planOf({ provider: "gcore", edge: "bunny" }, deployed);
    const [toBunny] = newEdgeNotes(bunny, undefined);
    expect(toBunny).toMatch(/second infrastructure plan/);
    expect(toBunny).toMatch(/up to about half an hour/);
    const [toGcore] = newEdgeNotes(planOf({ provider: "gcore", edge: undefined }, deployed));
    expect(toGcore).toContain("up to about half an hour");
    expect(toGcore).not.toContain("second infrastructure plan");
    const [toFastly] = newEdgeNotes(planOf({ provider: "bunny", edge: "fastly" }, deployed));
    expect(toFastly).toMatch(/up to an hour/);
    expect(toFastly).toMatch(/takes web traffic from Fastly only/);
    const [byHand] = newEdgeNotes(planOf({ provider: "none", edge: "gcore" }, deployed));
    expect(byHand).toMatch(/at your DNS provider/);
    // A new app, the same edge, and names that a records plan of their own moves.
    expect(newEdgeNotes(planOf({ provider: "gcore", edge: "bunny" }, {}))).toEqual([]);
    expect(newEdgeNotes(bunny, "bunny")).toEqual([]);
    expect(newEdgeNotes(planOf({}, deployed))).toEqual([]);
  });

  it("asks for the certificate first only where the domain's DNS already is", async () => {
    const main = async (text: string) => {
      const deps = await createTestPhaseDeps({
        runner: {
          run: async (_command: string, args: readonly string[]) => ({
            exitCode: 0,
            stderr: "",
            stdout: args.at(-1)?.endsWith("main.tf") ? text : "{}",
          }),
        },
      } as Parameters<typeof createTestPhaseDeps>[0]);
      return certificateFirst(
        deps,
        planOf({ provider: "gcore", edge: "bunny" }, { lastApplyAt: at }),
        undefined,
      );
    };
    expect(await main('module "edge" {\n  source = "../modules/gcore-edge"\n')).toBe(true);
    expect(await main('module "dns" {\n  source = "../modules/cloudflare-dns"\n')).toBe(false);
  });

  it("asks for it later behind Fastly, whose record holds the name of the check", async () => {
    const deps = await createTestPhaseDeps();
    const plan = planOf({}, { lastApplyAt: at });
    expect(await certificateFirst(deps, plan, undefined)).toBe(true);
    expect(await certificateFirst(deps, plan, "fastly")).toBe(false);
    expect(await certificateFirst(deps, plan, "bunny")).toBe(false);
  });

  describe("a name in the user's own DNS", () => {
    const committed = async (main: string, tfvars = '{ "www": true }') =>
      createTestPhaseDeps({
        runner: {
          run: async (_command: string, args: readonly string[]) => ({
            exitCode: 0,
            stderr: "",
            stdout: args.at(-1)?.endsWith("main.tf") ? main : tfvars,
          }),
        },
      } as Parameters<typeof createTestPhaseDeps>[0]);
    const GCORE =
      'module "edge" {\n  source = "../modules/gcore-edge"\n  manage_dns        = false\n}\n';
    const served = { lastApplyAt: at, url: `https://${DOMAIN}` };
    const gcore = { provider: "none", edge: "gcore", www: true };

    it("is named before the approval that takes it off the edge", async () => {
      const deps = await committed(GCORE);
      const note = (dns: Record<string, unknown>) => ownDnsNote(deps, planOf(dns, served), {});
      expect(await note(gcore)).toBeUndefined();
      const changed = await note({ ...gcore, domain: "new.example.com" });
      expect(changed).toContain(`${DOMAIN} and www.${DOMAIN}`);
      expect(changed).toMatch(/at your DNS provider.*Gcore.*before you approve this/);
      expect(await note({ ...gcore, edge: undefined, proxied: false })).toContain("Gcore");
      expect(await note({ ...gcore, www: false })).toContain(`www.${DOMAIN}`);
      // DNS that OpsCrew writes: its own plans take the names away.
      const managed = await committed(`${GCORE}output "edge_cname_target" {\n}\n`);
      const moved = planOf({ ...gcore, domain: "new.example.com" }, served);
      expect(await ownDnsNote(managed, moved, {})).toBeUndefined();
    });

    it("is named before a teardown, and without an edge too", async () => {
      const behind = await ownDnsNote(await committed(GCORE), planOf(gcore, served), {
        teardown: true,
      });
      expect(behind).toMatch(/Gcore.*before you confirm/);
      const direct = await committed("", "{}");
      const plan = (domain: string) =>
        planOf({ provider: "none", edge: undefined, proxied: false, domain }, served);
      expect(await ownDnsNote(direct, plan(DOMAIN), { teardown: true })).toMatch(/the server/);
      expect(await ownDnsNote(direct, plan(DOMAIN), {})).toBeUndefined();
      expect(await ownDnsNote(direct, plan("new.example.com"), {})).toContain(DOMAIN);
    });
  });

  it("reads the edge it was behind from the committed infrastructure", async () => {
    const deps = await createTestPhaseDeps({
      runner: {
        run: async (_command: string, args: readonly string[]) => ({
          exitCode: 0,
          stderr: "",
          stdout: args.at(-1)?.endsWith("main.tf")
            ? 'module "edge" {\n  source = "../modules/gcore-edge"\n'
            : '{ "gcore_proxied": true }',
        }),
      },
    } as Parameters<typeof createTestPhaseDeps>[0]);
    const plan = planOf({ provider: "bunny", edge: undefined }, { lastApplyAt: at });
    expect(await deployedEdge(deps, plan)).toBe("gcore");
    expect(await deployedEdge(deps, { ...plan, deployment: {} })).toBeUndefined();
  });
});

describe("the edge in the committed infrastructure (#599)", () => {
  it("is none for a deployed app without one", async () => {
    const at = async (main: string) => {
      const deps = await createTestPhaseDeps({
        runner: {
          run: async (_command: string, args: readonly string[]) => ({
            exitCode: 0,
            stderr: "",
            stdout: args.at(-1)?.endsWith("main.tf") ? main : "{}",
          }),
        },
      } as Parameters<typeof createTestPhaseDeps>[0]);
      const plan = bunnyPlan();
      return deployedEdge(deps, {
        ...plan,
        deployment: { ...plan.deployment, lastApplyAt: "2026-12-01T00:00:00.000Z" },
      });
    };
    expect(await at('module "edge" {\n  source = "../modules/bunny-edge"\n')).toBe("bunny");
    expect(await at('module "server" {\n  source = "../modules/hetzner-server"\n')).toBeUndefined();
  });
});
