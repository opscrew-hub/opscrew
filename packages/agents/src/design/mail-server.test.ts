import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { MAIL_SERVER_HOST_PORTS } from "@opscrew/connector-ssh-host";
import { CLOUD_PROVIDER_IDS, CLOUD_PROVIDER_OUTGOING_MAIL } from "@opscrew/contracts";
import { exists, type OpsCrewError } from "@opscrew/core";
import {
  type Architecture,
  allPublicPortsOf,
  type DeployPlan,
  MAIL_SERVER_PORTS,
  type Requirements,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { setMailServerEnabledForTests } from "@opscrew/plan-schema/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { recordOwnServer } from "../shared";
import {
  createTestPhaseDeps,
  euCatalog,
  MemoryCatalog,
  makeRequirements,
  nextPostgresFacts,
  offer,
  type TestPhaseDeps,
} from "../testing";
import { MAIL_SERVER_BACKUPS_NOTE, outgoingMailText } from "./mail-server";
import { OWN_SERVER_BACKUPS_NOTE } from "./own";
import { previewDesignOptions, runDesign } from "./run";

const DECLARED = `schemaVersion: 1
mailServer:
  runtime: mailcow
  hostname: mail.example.com
  domain: example.com
  timezone: Europe/Berlin
`;
const SERVER = {
  vcpus: 4,
  memoryGb: 7.8,
  diskFreeGb: 60,
  arch: "amd64" as const,
  os: "Ubuntu 24.04.1 LTS",
};
const LOGIN = {
  host: "203.0.113.10",
  port: 22,
  user: "root",
  agent: true,
  reachable: true,
  serve: "dns-only" as const,
};

/** A project whose repository also has a web app with a database, which a mail server ignores. */
async function mailProject(
  requirements: Partial<Requirements> = {},
  declared = DECLARED,
): Promise<TestPhaseDeps> {
  const deps = await createTestPhaseDeps();
  const architecture: Architecture = {
    schemaVersion: 1,
    generatedAt: "2026-12-23T10:00:00.000Z",
    generator: { tool: "opscrew", version: "0.0.0-test" },
    facts: nextPostgresFacts(),
    summary: "A repository.",
    risks: [],
    aiEnriched: false,
  };
  await writeArtifact("architecture", deps.paths.files.architecture, architecture);
  await writeArtifact(
    "requirements",
    deps.paths.files.requirements,
    makeRequirements({
      provider: "hetzner",
      domain: "mail.example.com",
      dnsProvider: "cloudflare",
      signImages: true,
      deployTags: "tag",
      ...requirements,
    }),
  );
  await declare(deps, declared);
  return deps;
}

async function declare(deps: TestPhaseDeps, text: string): Promise<void> {
  await mkdir(dirname(deps.paths.files.declared), { recursive: true });
  await writeFile(deps.paths.files.declared, text, "utf8");
}

async function refusal(run: Promise<unknown>): Promise<OpsCrewError> {
  return run.then(
    () => {
      throw new Error("expected a refusal");
    },
    (error: OpsCrewError) => error,
  );
}

const ownProject = () => {
  const { region: _region, ...rest } = makeRequirements({ provider: "own" });
  return mailProject({ ...rest, region: undefined } as Partial<Requirements>);
};

it("opens on the server the ports that the plan and its approval name (#664)", () => {
  expect(MAIL_SERVER_HOST_PORTS).toEqual(MAIL_SERVER_PORTS.map(({ port }) => port));
  expect(MAIL_SERVER_PORTS.every(({ protocol }) => protocol === "tcp")).toBe(true);
});

describe("design of a mail server while the release's gate is closed (103)", () => {
  let restore: () => void;
  beforeEach(() => {
    restore = setMailServerEnabledForTests(false);
  });
  afterEach(() => restore());

  it("refuses it before it prices or writes anything", async () => {
    const deps = await mailProject();
    for (const run of [
      () => runDesign(deps, { catalog: euCatalog() }),
      () => previewDesignOptions(deps, { catalog: euCatalog() }),
    ]) {
      const error = await refusal(run());
      expect(error.code).toBe("PHASE_PRECONDITION");
      expect(error.message).toContain("isn't available in this version of OpsCrew yet");
      expect(error.hint).toContain("Remove mailServer");
    }
    expect(await exists(deps.paths.files.plan)).toBe(false);
  });
});

describe("design of a mail server (103)", () => {
  let restore: () => void;
  beforeEach(() => {
    restore = setMailServerEnabledForTests(true);
  });
  afterEach(() => restore());

  it("plans mailcow alone on a server sized for it, with nothing built or deployed", async () => {
    const deps = await mailProject();
    const { plan, chosen, options, lines, warnings } = await runDesign(deps, {
      catalog: euCatalog(),
    });
    expect(await readArtifact("plan", deps.paths.files.plan)).toEqual(plan);
    expect(plan.mailServer).toEqual({
      runtime: "mailcow",
      hostname: "mail.example.com",
      domain: "example.com",
      timezone: "Europe/Berlin",
    });
    expect(plan.app).toMatchObject({ healthCheck: { kind: "process" }, env: [], memoryMb: 5760 });
    for (const field of ["build", "port", "releaseCommand", "publicPorts"]) {
      expect(plan.app).not.toHaveProperty(field);
    }
    expect(plan.services).toEqual([]);
    expect(plan.codeChanges).toEqual([]);
    expect(plan.dns).toMatchObject({
      provider: "cloudflare",
      domain: "mail.example.com",
      proxied: false,
    });
    expect(plan.deploy.strategy).toBe("recreate");
    expect(plan.supplyChain.sign).toBe(false);
    expect(plan.cicd.deployTags.enabled).toBe(false);
    expect(plan.observability?.check?.enabled ?? false).toBe(false);
    expect(allPublicPortsOf(plan)).toEqual(MAIL_SERVER_PORTS);

    // The smallest server with 6 GB of memory; every option holds a mail server (FR-10303).
    expect(chosen.target.serverType).toBe("cx33");
    for (const { target, summary } of options) {
      expect(target.memoryGb).toBeGreaterThanOrEqual(6);
      expect(target.diskGb).toBeGreaterThanOrEqual(40);
      expect(summary).toContain("running mailcow");
      expect(summary).not.toMatch(/Docker Compose behind|Postgres/);
    }

    const said = deps.reporter.text();
    expect(said).toContain("as root; three of its containers can control the whole server");
    expect(said).toContain("advises 8 GB for about 5 to 10 users");
    expect(said).toContain("Next: run `opscrew provision`");
    expect(said).not.toMatch(/adapt|cosign|Scheduled check|migration/);
    // FR-10309, before anything is approved.
    expect(warnings.some((line) => /port 25 can be closed at Hetzner/.test(line))).toBe(true);
    expect(lines.some((line) => line.startsWith("Reverse DNS: "))).toBe(true);
  });

  it("says the same options in the preview, and a second design changes nothing", async () => {
    const deps = await mailProject();
    const preview = await previewDesignOptions(deps, { catalog: euCatalog() });
    const first = await runDesign(deps, { catalog: euCatalog() });
    expect(preview.options).toEqual(first.options);
    const text = await readFile(deps.paths.files.plan, "utf8");
    await runDesign(deps, { catalog: euCatalog() });
    expect(await readFile(deps.paths.files.plan, "utf8")).toBe(text);
  });

  it("keeps DNS elsewhere the user's", async () => {
    const deps = await mailProject({ dnsProvider: "other" });
    const { plan } = await runDesign(deps, { catalog: euCatalog() });
    expect(plan.dns).toMatchObject({ provider: "none", domain: "mail.example.com" });
  });

  it("refuses a provider without a big enough server", async () => {
    const deps = await mailProject();
    const catalog = new MemoryCatalog([
      offer({ id: "cx23", vcpus: 2, memoryGb: 4, diskGb: 40, price: 5, location: "fsn1" }),
    ]);
    const error = await refusal(runDesign(deps, { catalog }));
    expect(error.message).toContain("the 6 GB of memory and 40 GB of disk a mail server needs");
  });

  it.each([
    ["aws", /AWS is not offered for a mail server: .*single containers/],
    ["localhost", /This computer is not offered .*can't reach this computer/],
    ["portainer", /Your Portainer is not offered .*needs root/],
    ["hosting", /A hosting account is not offered .*can't run mailcow's containers/],
  ] as const)("refuses %s with its reason (FR-10302)", async (provider, message) => {
    const deps = await mailProject({ provider, region: undefined } as Partial<Requirements>);
    const error = await refusal(runDesign(deps));
    expect(error.message).toMatch(message);
    expect(error.message).toContain("Nothing was written.");
    expect(await exists(deps.paths.files.plan)).toBe(false);
  });

  describe("on a server the user owns", () => {
    const design = async (
      ownServer: NonNullable<Parameters<typeof runDesign>[1]>["ownServer"],
      login: object = LOGIN,
    ) => {
      const deps = await ownProject();
      await recordOwnServer(deps.paths, login as typeof LOGIN);
      return { deps, run: runDesign(deps, { ownServer }) };
    };

    it("plans it when the server is big enough and nothing else is there", async () => {
      const { deps, run } = await design({ facts: SERVER });
      const { plan, warnings } = await run;
      expect(plan.target).toMatchObject({ provider: "own", access: "public" });
      const said = deps.reporter.text();
      expect(said).toContain("1 GB of swap");
      expect(said).toContain(MAIL_SERVER_BACKUPS_NOTE);
      expect(said).not.toContain(OWN_SERVER_BACKUPS_NOTE);
      expect(said).not.toContain("Cloudflare Tunnel");
      expect(warnings).toEqual([expect.stringContaining("ask whoever provides your server")]);
    });

    it.each([
      ["memory", { memoryGb: 3.9 }, /has 3\.9 GB of memory, and mailcow needs 6 GB/],
      ["disk", { diskFreeGb: 12 }, /has 12 GB of free disk, and mailcow needs 20 GB/],
      ["Ubuntu", { os: "Ubuntu 20.04.6 LTS" }, /runs Ubuntu 20\.04, .*Ubuntu 22\.04 or later/],
      ["Debian", { os: "Debian GNU/Linux 10 (buster)" }, /runs Debian 10, .*Debian 11 to 13/],
    ])("refuses one without the %s it needs (FR-10303)", async (_what, facts, message) => {
      const { deps, run } = await design({ facts: { ...SERVER, ...facts } });
      expect((await refusal(run)).message).toMatch(message);
      expect(await exists(deps.paths.files.plan)).toBe(false);
    });

    it("takes a server sold with 6 GB, whose kernel keeps some, and Debian 13", async () => {
      const facts = { ...SERVER, memoryGb: 5.7, os: "Debian GNU/Linux 13 (trixie)" };
      await expect((await design({ facts })).run).resolves.toBeDefined();
    });

    it.each([
      [
        "another OpsCrew app",
        { apps: [{ name: "shop", memoryMb: 512, tunnel: false }] },
        LOGIN,
        /already runs "shop"/,
      ],
      ["a Docker Swarm", {}, { ...LOGIN, swarm: true }, /part of a Docker Swarm/],
      ["a tunnel", { access: "tunnel" as const }, LOGIN, /Tunnel is not offered/],
      ["a private address", {}, { ...LOGIN, reachable: false }, /internet can't reach/],
    ])("refuses one with %s (FR-10302)", async (_what, extra, login, message) => {
      const { run } = await design({ facts: SERVER, ...extra }, login);
      expect((await refusal(run)).message).toMatch(message);
    });
  });

  describe("over an earlier plan", () => {
    const applied = async (deps: TestPhaseDeps) => {
      const plan = await readArtifact("plan", deps.paths.files.plan);
      await writeArtifact("plan", deps.paths.files.plan, {
        ...plan,
        deployment: { ...plan.deployment, lastApplyAt: "2026-12-23T12:00:00.000Z" },
      } as DeployPlan);
    };

    it("refuses to turn a deployed app into a mail server", async () => {
      const deps = await mailProject(
        { domain: undefined, dnsProvider: "none" },
        "schemaVersion: 1\n",
      );
      await runDesign(deps, { catalog: euCatalog() });
      await applied(deps);
      await declare(deps, DECLARED);
      const error = await refusal(runDesign(deps, { catalog: euCatalog() }));
      expect(error.message).toContain("is already deployed as an app");
    });

    it("refuses another name once deployed, and takes one before", async () => {
      const deps = await mailProject();
      await runDesign(deps, { catalog: euCatalog() });
      const renamed = DECLARED.replace("mail.example.com", "mx.example.com");
      await declare(deps, renamed);
      const { plan } = await runDesign(deps, { catalog: euCatalog() });
      expect(plan.dns.domain).toBe("mx.example.com");
      await applied(deps);
      await declare(deps, DECLARED);
      const error = await refusal(runDesign(deps, { catalog: euCatalog() }));
      expect(error.message).toContain("deployed as mx.example.com");
    });

    it("refuses to plan an app from a mail server's plan", async () => {
      const deps = await mailProject();
      await runDesign(deps, { catalog: euCatalog() });
      await declare(deps, "schemaVersion: 1\n");
      const error = await refusal(runDesign(deps, { catalog: euCatalog() }));
      expect(error.message).toContain("has no mailServer");
    });
  });
});

describe("outgoingMailText (FR-10309)", () => {
  const at = (provider: string) =>
    outgoingMailText({ provider } as DeployPlan["target"], "mail.example.com");

  it("says what each provider documents, with its page, and warns unless port 25 is open", () => {
    for (const id of CLOUD_PROVIDER_IDS) {
      const outgoingMail = CLOUD_PROVIDER_OUTGOING_MAIL[id];
      const { port25, reverseDns } = at(id);
      expect(port25.warning).toBe(outgoingMail?.port25 !== "open");
      if (outgoingMail === undefined) expect(port25.text).toContain("doesn't know");
      else expect(port25.text).toContain(outgoingMail.page);
      expect(reverseDns).toContain("mail.example.com");
    }
  });

  it("reads the provider that created a server set up as the user's own", () => {
    const target = { provider: "own", created: { provider: "ovhcloudvps", serverType: "x" } };
    const { port25 } = outgoingMailText(target as DeployPlan["target"], "mail.example.com");
    expect(port25.warning).toBe(false);
  });
});
