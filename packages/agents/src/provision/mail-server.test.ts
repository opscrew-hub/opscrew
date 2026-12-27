import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeDocker } from "@opscrew/connector-docker/testing";
import { hostPlanHash } from "@opscrew/connector-ssh-host";
import type { ServerSnapshotApi } from "@opscrew/contracts";
import { exists, findExecutable } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { readArtifact, writeArtifact } from "@opscrew/plan-schema";
import { setMailServerEnabledForTests } from "@opscrew/plan-schema/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ED25519_FINGERPRINT, everythingPrinted } from "../drift/__fixtures__/own-project";
import {
  createProject,
  createTestPhaseDeps,
  FAKE_SOPS,
  FakeEngine,
  FakeGitHub,
  FakeGitPlatform,
  FakeSops,
  ownCloudflare,
  projectRunner,
  ScriptedApprovalHandler,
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
import { followingPlans, laterTexts } from "./more-plans";
import { runProvision } from "./run";
import { OFFSITE_KEY_VARS } from "./storage";
import type { ProvisionOptions, ProvisionServices } from "./types";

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
    expect(result.mailServer).toMatchObject({
      dns: true,
      later: [
        {
          plan: "the plan for the mail domain's DNS records",
          why: expect.stringContaining("DKIM key"),
        },
      ],
      replaces: [],
    });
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
    // Only that record is left: the run names its plan, so nothing calls the server up to date.
    refused.engine.changes = [];
    const left = await provision(refused, { planOnly: true });
    expect(left.mailDnsPlanHash).toBeUndefined();
    expect(left.mailServer).toMatchObject({
      later: [],
      replaces: [{ record: "MX example.com", hash: expect.stringMatching(/^[0-9a-f]{64}$/) }],
    });
    const typed = await mailProject({ records });
    await provision(typed);
    expect(mxOf(typed).map((r) => r.content)).toEqual([MAIL.hostname]);
    const phrases = typed.handler.requests.map((r) => r.confirmPhrase).filter(Boolean);
    expect(phrases).toEqual(["MX example.com"]);
  });

  it("says that a password changed in mailcow no longer matches its copy, and changes nothing", async () => {
    const s = await mailProject();
    await provision(s);
    s.engine.changes = [];
    s.mailcow.saved = "refused";
    const applies = s.host.applies.length;
    s.handler.requests.length = 0;
    await provision(s);
    expect(s.deps.reporter.text()).toContain("no longer accepts the admin password OpsCrew saved");
    expect(s.handler.requests).toEqual([]);
    expect(s.host.applies).toHaveLength(applies);
  });

  it("stops before anything changes when the plan names another mail server than the deployed one (#607)", async () => {
    const s = await mailProject();
    await provision(s);
    const records = structuredClone(s.zone.all);
    const plan = await readArtifact("plan", s.deps.paths.files.plan);
    await writeArtifact("plan", s.deps.paths.files.plan, {
      ...plan,
      dns: { ...plan.dns, domain: "mail.example.org", zone: "example.org" },
      mailServer: { ...MAIL, hostname: "mail.example.org", domain: "example.org" },
    });
    s.handler.requests.length = 0;
    const [plans, applies] = [s.engine.plans.length, s.host.applies.length];
    await expect(provision(s)).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message:
        "The mail server is deployed as mail.example.com, and the plan names mail.example.org for example.org. OpsCrew can't rename it yet, and its DNS records stay as they are, because mail may still use them. Nothing was changed.",
      hint: expect.stringMatching(
        /Set mailServer\.hostname back to mail\.example\.com.*dns\.domain back to mail\.example\.com and dns\.zone/,
      ),
    });
    expect(s.zone.all).toEqual(records);
    expect(s.handler.requests).toEqual([]);
    expect([s.engine.plans.length, s.host.applies.length]).toEqual([plans, applies]);
  });

  it("prints the records when OpsCrew does not manage the domain's DNS", async () => {
    const s = await mailProject({ dns: "none" });
    s.engine.changes = [];
    await provision(s);
    const text = s.deps.reporter.text();
    for (const record of [
      "MX example.com",
      "v=spf1 mx ~all",
      "v=DMARC1",
      "v=DKIM1",
      "ALIAS or ANAME",
      "don't add a second one: add ip4:",
    ]) {
      expect(text).toContain(record);
    }
    expect(s.zone.all).toEqual([]);
  });

  it("sets up its snapshots, on a schedule when the plan has one (FR-10311)", async () => {
    const off = await mailProject();
    await provision(off);
    expect(off.mailcow.snapshots.split(" ").slice(2)).toEqual(["none", "0"]);
    const s = await mailProject({ snapshots: { schedule: { every: "daily", keep: 7 } } });
    await provision(s);
    expect(s.mailcow.snapshots.split(" ").slice(2)).toEqual(["none", "1"]);
    // Taken off the server's schedule: only that step changes.
    s.engine.changes = [];
    s.mailcow.snapshots = s.mailcow.snapshots.replace(/1$/, "0");
    await provision(s);
    expect(
      mailcowPlans(s)
        .at(-1)
        ?.plan.steps.map(({ state }) => state),
    ).toEqual(["in-place", "in-place", "in-place", "change"]);
    expect(s.mailcow.snapshots.endsWith(" 1")).toBe(true);
  });

  it("sends the off-server copy's key only with the approved step, and nothing the second time", async () => {
    const key = fakeSecret("aws-secret-access-key", "mail-offsite");
    const s = await mailProject({
      snapshots: {
        offsite: {
          provider: "s3",
          endpoint: "https://s3.eu-central-1.wasabisys.com",
          bucket: "post-backups",
          region: "eu-central-1",
        },
      },
    });
    const sops = new FakeSops();
    Object.assign(s.deps, { runner: sops.runner(s.runner) });
    Object.assign(s.deps.env, {
      OPSCREW_SOPS_BIN: FAKE_SOPS,
      [OFFSITE_KEY_VARS.accessKeyId]: fakeSecret("aws-access-key-id", "mail-offsite"),
      [OFFSITE_KEY_VARS.secretAccessKey]: key,
    });
    s.services.docker = () => new FakeDocker();
    const keyOut = join(await mkdtemp(join(tmpdir(), "opscrew-mail-key-")), "age-key.txt");
    const recovery = { recovery: { keyOut: async () => keyOut } };

    const planned = await provision(s, { ...recovery, planOnly: true });
    expect(planned.applied).toBe(false);
    expect(s.host.applies).toEqual([]);

    await provision(s, recovery);
    const sent = mailcowPlans(s).at(-1)?.options.secrets?.mailcowOffsiteEnv;
    expect(sent).toContain(`${OFFSITE_KEY_VARS.secretAccessKey}=${key}`);
    expect(sent).toMatch(/OPSCREW_OFFSITE_RECIPIENT=age1/);
    for (const text of [
      everythingPrinted(s as never),
      JSON.stringify(s.handler.requests),
      JSON.stringify(s.host.applies.map(({ plan }) => plan)),
      JSON.stringify(s.runner.calls.map(({ command, args }) => [command, args])),
    ]) {
      expect(text).not.toContain(key);
    }
    s.engine.changes = [];
    const applies = s.host.applies.length;
    await provision(s, recovery);
    expect(s.host.applies).toHaveLength(applies);
  });

  /** A mail server on a server OpsCrew creates, reached as `deploy`. */
  async function cloudProject() {
    const project = await createProject(mailPlan({ cloud: true }));
    const mailcow = new FakeMailcow();
    const host = new FakeMailServer(mailcow);
    const zone = mailZone();
    const handler = new ScriptedApprovalHandler();
    const deps = await createTestPhaseDeps({
      root: project.root,
      env: {
        ...process.env,
        OPSCREW_HOME: join(project.root, ".home-opscrew"),
        HCLOUD_TOKEN: fakeSecret("hcloud-token"),
      },
      runner: projectRunner(),
      approvalHandler: handler,
    });
    const engine = new FakeEngine();
    const services: ProvisionServices = {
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
          mailcow.answer(command, options?.input) ?? { exitCode: 0, stdout: "ready\n", stderr: "" },
      }),
    };
    return { deps, engine, handler, host, mailcow, services, zone };
  }

  it.each(["private", "public"] as const)(
    "asks the repository's own Git host whether it is %s before the copy's first commit",
    async (visibility) => {
      const { deps, services } = await cloudProject();
      const { root } = deps.paths;
      const git = await deps.runner.run("git", [
        ...["-C", root, "remote", "set-url", "origin", "https://gitlab.com/acme/mail.git"],
      ]);
      expect(git.exitCode).toBe(0);
      Object.assign(deps, { runner: new FakeSops().runner(deps.runner) });
      deps.env.OPSCREW_SOPS_BIN = FAKE_SOPS;
      const platform = new FakeGitPlatform();
      platform.visibility = visibility;
      const keyOut = join(await mkdtemp(join(tmpdir(), "opscrew-mail-key-")), "age-key.txt");
      await runProvision(deps, {
        services: { ...services, gitPlatform: platform.client },
        recovery: { keyOut: async () => keyOut },
      });
      expect(await exists(join(root, "opscrew/secrets.sops.json"))).toBe(visibility === "private");
    },
  );

  it("buys no second server when the provider has the mail server and no state is here (#663)", async () => {
    const { deps, engine, handler, services } = await cloudProject();
    const { name } = mailPlan({ cloud: true }).app;
    const servers = {
      findAppServers: async () => [{ id: "4711", name, status: "running" }],
    } as unknown as ServerSnapshotApi;
    const provider = { ...services.provider, servers } as ProvisionServices["provider"];
    await expect(runProvision(deps, { services: { ...services, provider } })).rejects.toMatchObject(
      {
        code: "PHASE_PRECONDITION",
        message: expect.stringContaining(`has the server ${name} (id 4711)`),
      },
    );
    expect(engine.calls).toEqual([]);
    expect(handler.requests).toEqual([]);
  });

  it("does the same on a server OpsCrew creates, over the deploy login", async () => {
    const { deps, handler, host, mailcow, services, zone } = await cloudProject();
    await runProvision(deps, { services });
    expect(handler.requests.map((r) => r.kind).filter((kind) => kind !== "repo-write")).toEqual([
      "iac-apply",
      "host-apply",
      "iac-apply",
    ]);
    expect(host.applies).toHaveLength(1);
    // Root only through Docker, with OpsCrew's own image.
    expect(host.applies[0]?.options).toMatchObject({
      rootImage: expect.stringMatching(/@sha256:/),
    });
    expect(mailcow).toMatchObject({ ports: "open", published: "refused" });
    expect(zone.all).toHaveLength(6);
  });

  it("keeps the last run's infrastructure files when it stops before its plan (#583)", async () => {
    const { deps, engine, services } = await cloudProject();
    const { infra } = await readArtifact("plan", deps.paths.files.plan);
    const dir = join(deps.paths.root, infra.dir);
    await mkdir(dir, { recursive: true });
    const last = { "terraform.tfvars.json": "{}\n", "main.tf": "# the last run's\n" };
    for (const [name, text] of Object.entries(last)) await writeFile(join(dir, name), text);
    engine.init = async () => {
      throw new Error("init failed");
    };
    await expect(runProvision(deps, { services })).rejects.toThrow("init failed");
    for (const [name, text] of Object.entries(last)) {
      expect(await readFile(join(dir, name), "utf8")).toBe(text);
    }
    await expect(readFile(join(dir, "variables.tf"), "utf8")).rejects.toThrow("ENOENT");
  });

  it("goes on after a stopped setup without creating the server again", async () => {
    const { deps, engine, host, mailcow, services, zone } = await cloudProject();
    mailcow.failAt = "mailcow-admin";
    await expect(runProvision(deps, { services })).rejects.toMatchObject({
      code: "COMMAND_FAILED",
    });
    expect(mailcow).toMatchObject({ ports: "closed", published: "accepted" });
    expect(zone.all).toEqual([]);
    engine.scenario.changes = [];
    await runProvision(deps, { services });
    expect(engine.applied).toHaveLength(1);
    expect(host.applies.at(-1)?.plan.steps.map(({ id, state }) => [id, state])).toEqual([
      ["mailcow-install", "in-place"],
      ["mailcow-admin", "change"],
      ["mailcow-open", "change"],
      ["mailcow-snapshots", "change"],
    ]);
    expect(mailcow).toMatchObject({ ports: "open", published: "refused" });
    expect(zone.all).toHaveLength(6);
  });

  it("plans nothing on a server its plan replaces, and names what the new one needs", async () => {
    const { deps, engine, host, services, zone } = await cloudProject();
    await runProvision(deps, { services });
    const [applies, records] = [host.applies.length, zone.all.length];
    engine.scenario.changes = [
      {
        address: "module.server.hcloud_server.this",
        type: "hcloud_server",
        name: "this",
        provider: "registry.opentofu.org/hetznercloud/hcloud",
        action: "replace",
      },
    ];
    const result = await runProvision(deps, { services, planOnly: true });
    expect(result.planHash).toBeDefined();
    expect([result.serverHostPlanHashes, result.mailDnsPlanHash]).toEqual([undefined, undefined]);
    expect(followingPlans(result)).toEqual([
      { plan: "the host plan that installs mailcow", certain: true },
      { plan: "the plan for the mail domain's DNS records", certain: true },
    ]);
    expect([host.applies.length, zone.all.length]).toEqual([applies, records]);
  });

  it("says with --plan-only that mailcow's plan follows once the server exists", async () => {
    const { deps, engine, services } = await cloudProject();
    const result = await runProvision(deps, { services, planOnly: true });
    expect(result.planHash).toBeDefined();
    expect(result.serverHostPlanHashes).toBeUndefined();
    expect(engine.applied).toEqual([]);
    expect(laterTexts(result.mailServer?.later)).toEqual([
      expect.stringContaining("The host plan that installs mailcow follows"),
      expect.stringContaining("DKIM key"),
    ]);
    expect(deps.reporter.text()).toContain("The host plan that installs mailcow follows");
  });

  it("warns once when the server-agent token is set and goes on normally (#667)", async () => {
    const { deps, services } = await cloudProject();
    const github = new FakeGitHub();
    github.secrets.set("OPSCREW_AGENT_TOKEN", "stored");
    const result = await runProvision(deps, { services: { ...services, github }, planOnly: true });
    expect(result.planHash).toBeDefined();
    const warnings = deps.reporter.lines.filter(
      (line) =>
        line.level === "warn" &&
        line.message.includes("so OpsCrew installs none on a mail server."),
    );
    expect(warnings).toHaveLength(1);
    // A mail server has no workflow, so nothing reads its logs through one.
    expect(warnings[0]?.message).not.toContain("GitHub Actions");
  });
});
