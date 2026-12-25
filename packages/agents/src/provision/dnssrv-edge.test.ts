/**
 * An edge proxy in front of a domain in OpsCrew Managed DNS (#599), end to end against fakes: the
 * records point at the edge, the server's certificate comes through the domain's DNS, and an edge
 * that issues its certificate only then gets a second infrastructure plan with its own approval.
 */
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { HostFactsSchema } from "@opscrew/connector-ssh-host";
import type { ApprovalRequest, FetchLike } from "@opscrew/contracts";
import { findExecutable } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { DeployPlanSchema, readArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { dnssrvDrift } from "../dnssrv/drift";
import { edgeCertificateNote, readDnssrvEdge } from "../dnssrv/edge";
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
} from "../testing";
import { noOtherApps } from "../testing/other-apps";
import { runProvision } from "./run";
import type { ProvisionServices } from "./types";

const DOMAIN = "app.example.com";
const EDGE_HOST = "opscrew-shop.b-cdn.net";
const EDGE_IP = "198.51.100.20";
/** What the approval of the second infrastructure plan says. */
const SECOND = /plan 2 of 2/;
const HCLOUD = fakeSecret("hcloud-token");
const BUNNY_KEY = fakeSecret("generic-password", "bunny-key");
const acmeToken = (digit: string) => ["dnssrv", "acme", `testtoken${digit.repeat(16)}`].join("_");

function bunnyPlan() {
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
      : { Items: [] };
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as unknown as FetchLike;
}

interface World {
  /** The address the name resolves to while provision waits (default: the edge's). */
  resolves?: () => string;
  answer?: (request: ApprovalRequest) => boolean;
  token?: string | null;
}

async function setup(world: World = {}) {
  const project = await createProject(bunnyPlan());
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
  };
  delete env.OPSCREW_DNSSRV_ACME_TOKEN;
  if (world.token !== null) env.OPSCREW_DNSSRV_ACME_TOKEN = world.token ?? acmeToken("a");
  const deps = await createTestPhaseDeps({
    root: project.root,
    env,
    runner: projectRunner(),
    approvalHandler: handler,
  });
  const engine = new FakeEngine({
    outputs: {
      server_ipv4: SERVER_IPV4,
      server_ipv6: SERVER_IPV6,
      url: `https://${DOMAIN}`,
      bunny_pullzone_id: 55,
      bunny_pullzone_hostname: EDGE_HOST,
      edge_cname_target: EDGE_HOST,
    },
  });
  const dns = new FakeDnssrv(["example.com"]);
  const host = new FakeHostServer(HostFactsSchema.parse(freshFacts()));
  let now = 0;
  const slept: number[] = [];
  const services: ProvisionServices = {
    otherApps: { inspect: noOtherApps },
    engine: async () => engine,
    provider: { configured: true, verify: async () => ({ ok: true, message: "ok" }) },
    github: new FakeGitHub(),
    tcpConnect: async () => true,
    remote: readyRemote,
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
  const acmeSteps = () =>
    host.applies.filter(({ plan: applied }) =>
      applied.steps.some((step) => step.id === "dnssrv-acme-tls"),
    );
  return { deps, handler, engine, dns, host, services, slept, mainFile, plan, merge, acmeSteps };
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
      await runProvision(w.deps, { services: w.services, planOnly: true });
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
  },
);
