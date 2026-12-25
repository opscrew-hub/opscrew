/**
 * An edge proxy in front of a domain in OpsCrew Managed DNS (#599), end to end against fakes: the
 * records point at the edge, the server's certificate comes through the domain's DNS, and an edge
 * that issues its certificate only then gets a second infrastructure plan with its own approval.
 */
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { HostFactsSchema } from "@opscrew/connector-ssh-host";
import type { ApprovalRequest, FetchLike, ResourceChange } from "@opscrew/contracts";
import { findExecutable } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import {
  type DeployPlan,
  DeployPlanSchema,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { dnssrvDrift } from "../dnssrv/drift";
import {
  edgeCertificateNote,
  readDnssrvEdge,
  recordCertificate,
  recordedCertificate,
} from "../dnssrv/edge";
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
import { edgeApprovalNotes, originCertificateStep } from "./dnssrv-edge";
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
}

async function setup(world: World = {}) {
  const project = await createProject(world.plan ?? bunnyPlan());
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
      edge_cname_target: EDGE_HOST,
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
