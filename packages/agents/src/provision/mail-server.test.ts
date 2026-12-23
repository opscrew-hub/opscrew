import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { hostPlanHash } from "@opscrew/connector-ssh-host";
import { findExecutable } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { readArtifact } from "@opscrew/plan-schema";
import { setMailServerEnabledForTests } from "@opscrew/plan-schema/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ED25519_FINGERPRINT, everythingPrinted } from "../drift/__fixtures__/own-project";
import {
  createProject,
  createTestPhaseDeps,
  FakeEngine,
  FakeGitHub,
  ownCloudflare,
  projectRunner,
  ScriptedApprovalHandler,
  ScriptedRunner,
} from "../testing";
import {
  FakeMailcow,
  FakeMailServer,
  MAIL,
  type MailProject,
  mailPlan,
  mailProject,
  mailZone,
} from "./__fixtures__/mail-server";
import { mailcowSecretsFile } from "./mailcow-secrets";
import { runProvision } from "./run";
import type { ProvisionOptions } from "./types";

let close: () => void;
beforeAll(() => {
  close = setMailServerEnabledForTests(true);
});
afterAll(() => close());

const provision = (s: MailProject, options: ProvisionOptions = {}) =>
  runProvision(s.deps, { services: s.services, hostKey: ED25519_FINGERPRINT, ...options });

const mailcowPlans = (s: MailProject) =>
  s.host.applies.filter(({ plan }) => plan.steps.some((step) => step.id.startsWith("mailcow-")));

/** The secrets this computer made for mailcow. */
async function secretsOf(s: Pick<MailProject, "deps">): Promise<string[]> {
  return Object.values(JSON.parse(await readFile(mailcowSecretsFile(s.deps.paths), "utf8")));
}

const mxOf = (s: MailProject) => s.zone.all.filter((r) => r.type === "MX");

describe.skipIf(!findExecutable("git"))("provision of a mail server (103)", () => {
  it("sets up the server, mailcow and its DNS, each after its own approval (SC-10301)", async () => {
    const s = await mailProject();
    const result = await provision(s);
    const requests = s.handler.requests;
    const hostApplies = requests.filter((r) => r.kind === "host-apply");
    expect(hostApplies).toHaveLength(2);
    // The infrastructure first, mailcow after the server's setup, the mail records last.
    const at = (text: RegExp) => requests.findIndex((r) => text.test(r.title));
    const order = [
      requests.findIndex((r) => r.kind === "iac-apply"),
      requests.findIndex((r) => r.kind === "host-apply"),
      at(/mailcow/),
      at(/mail DNS|mail domain/i),
    ];
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // Each change is bound to the hash of what was shown.
    const [setup] = mailcowPlans(s);
    if (setup === undefined) throw new Error("mailcow was not set up");
    expect(setup.options.approvedHash).toBe(hostPlanHash(setup.plan));
    expect(result.mailDnsPlanHash).toMatch(/^[0-9a-f]{64}$/);
    expect(s.mailcow).toMatchObject({ secured: true, published: "refused", ports: "open" });
    // FR-10309: said before the first approval.
    expect(requests[order[0] as number]?.details).toContain("port 25");
    expect(requests[order[0] as number]?.details).toContain("everse DNS");
    // FR-10308: the records, with mailcow's own key.
    expect(s.zone.all.map((r) => `${r.type} ${r.name}`)).toEqual([
      "MX example.com",
      "CNAME autodiscover.example.com",
      "CNAME autoconfig.example.com",
      "TXT example.com",
      "TXT _dmarc.example.com",
      "TXT dkim._domainkey.example.com",
    ]);
    // Nothing of the repository is built or deployed.
    expect(s.github.pulls).toEqual([]);
    const plan = await readArtifact("plan", s.deps.paths.files.plan);
    expect(plan.deployment).toMatchObject({ url: "https://mail.example.com" });
    expect(plan.deployment.firstDeployAt).toBeDefined();
    expect(s.deps.reporter.text()).toContain("https://mail.example.com/admin");

    // Again: nothing to approve, nothing written.
    requests.length = 0;
    s.engine.changes = [];
    const applies = s.host.applies.length;
    await provision(s);
    expect(requests.filter((r) => r.kind !== "repo-write")).toEqual([]);
    expect(s.host.applies).toHaveLength(applies);
  });

  it("sends the secrets only with the approved steps, and shows them nowhere (SC-10302)", async () => {
    const s = await mailProject();
    await provision(s);
    const secrets = await secretsOf(s);
    expect(secrets).toHaveLength(5);
    const sent = Object.values(mailcowPlans(s)[0]?.options.secrets ?? {});
    expect([...sent].sort()).toEqual([...secrets].sort());
    const seen = [
      everythingPrinted(s as never),
      JSON.stringify(s.handler.requests),
      JSON.stringify(s.runner.calls.map(({ command, args }) => [command, args])),
      JSON.stringify(s.host.applies.map(({ plan }) => plan)),
      await readFile(s.deps.paths.files.plan, "utf8"),
      await readFile(s.deps.paths.files.state, "utf8"),
    ].join("\n");
    for (const secret of secrets) expect(seen).not.toContain(secret);
  });

  it.each([
    ["mailcow-install", "none", "accepted"],
    ["mailcow-admin", "closed", "accepted"],
    ["mailcow-open", "closed", "refused"],
  ] as const)(
    "stops at a failed %s with nothing open and no mail record, and goes on from there (SC-10303)",
    async (step, ports, published) => {
      const s = await mailProject();
      s.mailcow.failAt = step;
      await expect(provision(s)).rejects.toMatchObject({ code: "COMMAND_FAILED" });
      expect(s.mailcow).toMatchObject({ ports, published });
      expect(s.zone.all).toEqual([]);
      const secrets = await secretsOf(s);
      s.engine.changes = [];
      await provision(s);
      // The same passwords, so a server that took them before it stopped is never locked out.
      expect(await secretsOf(s)).toEqual(secrets);
      expect(s.mailcow).toMatchObject({ ports: "open", published: "refused" });
      expect(mxOf(s)).toHaveLength(1);
    },
  );

  it("closes nothing and opens nothing when the host plan is refused", async () => {
    const s = await mailProject({ answer: (r) => !/mailcow/.test(r.title) });
    await expect(provision(s)).rejects.toMatchObject({ code: "APPROVAL_REFUSED" });
    expect(s.mailcow.installed).toBe(false);
    expect(s.zone.all).toEqual([]);
  });

  it("refuses a server that can't hold it before anything changes (FR-10303)", async () => {
    const s = await mailProject();
    s.mailcow.problems = ["port|25 master"];
    await expect(provision(s)).rejects.toMatchObject({ code: "PHASE_PRECONDITION" });
    expect(s.engine.calls).not.toContain("apply");
    expect(s.host.applies).toEqual([]);
    expect(s.handler.requests.filter((r) => r.kind !== "repo-write")).toEqual([]);
  });

  it("shows every plan it can with --plan-only, and changes nothing", async () => {
    const s = await mailProject();
    const result = await provision(s, { planOnly: true });
    expect(result.applied).toBe(false);
    expect(result.planHash).toBeDefined();
    expect(result.hostPlanHash).toBeDefined();
    expect(result.serverHostPlanHashes).toHaveLength(1);
    expect(s.engine.calls).not.toContain("apply");
    expect(s.host.applies).toEqual([]);
    expect(s.zone.all).toEqual([]);
    expect(s.deps.reporter.text()).toContain("DKIM");
  });

  it("changes a foreign MX record only when it is approved by name", async () => {
    const records = [{ type: "MX", name: MAIL.domain, content: "mx.example.net", priority: 5 }];
    const refused = await mailProject({ records, answer: (r) => r.confirmPhrase === undefined });
    await provision(refused).catch(() => undefined);
    expect(mxOf(refused).map((r) => r.content)).toEqual(["mx.example.net"]);
    const typed = await mailProject({ records });
    await provision(typed);
    expect(mxOf(typed).map((r) => r.content)).toEqual([MAIL.hostname]);
    const phrases = typed.handler.requests.map((r) => r.confirmPhrase).filter(Boolean);
    expect(phrases).toEqual(["MX example.com"]);
  });

  it("prints the records when OpsCrew does not manage the domain's DNS", async () => {
    const s = await mailProject({ dns: "none" });
    s.engine.changes = [];
    await provision(s);
    const text = s.deps.reporter.text();
    for (const record of ["MX example.com", "v=spf1", "v=DMARC1", "v=DKIM1"]) {
      expect(text).toContain(record);
    }
    expect(s.zone.all).toEqual([]);
  });

  it("does the same on a server OpsCrew creates, over the deploy login", async () => {
    const plan = mailPlan({ cloud: true });
    const project = await createProject(plan);
    const mailcow = new FakeMailcow();
    const host = new FakeMailServer(mailcow);
    const zone = mailZone();
    const handler = new ScriptedApprovalHandler();
    const base = projectRunner();
    const deps = await createTestPhaseDeps({
      root: project.root,
      env: {
        ...process.env,
        OPSCREW_HOME: join(project.root, ".home-opscrew"),
        HCLOUD_TOKEN: fakeSecret("hcloud-token"),
      },
      runner: new ScriptedRunner((command, args, options) => base.run(command, args, options)),
      approvalHandler: handler,
    });
    const engine = new FakeEngine();
    await runProvision(deps, {
      services: {
        engine: async () => engine,
        github: new FakeGitHub(),
        cloudflare: ownCloudflare(),
        sharedCloudflare: zone.client,
        tcpConnect: async () => true,
        sleep: async () => undefined,
        own: { host },
        provider: { configured: true, verify: async () => ({ ok: true, message: "ok" }) },
        remote: (address) => ({
          host: address,
          run: async (command: string, options?: { input?: string }) =>
            mailcow.answer(command, options?.input) ?? {
              exitCode: 0,
              stdout: "ready\n",
              stderr: "",
            },
        }),
      },
    });
    expect(handler.requests.map((r) => r.kind)).toEqual(
      expect.arrayContaining(["iac-apply", "host-apply"]),
    );
    expect(host.applies).toHaveLength(1);
    // Root only through Docker, with OpsCrew's own image.
    expect(host.applies[0]?.options).toMatchObject({
      rootImage: expect.stringMatching(/@sha256:/),
    });
    expect(mailcow).toMatchObject({ ports: "open", published: "refused" });
    expect(zone.all).toHaveLength(6);
  });
});
