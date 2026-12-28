import { readFile } from "node:fs/promises";
import type { OpsCrewError } from "@opscrew/core";
import { portainerHostSettingProblem } from "@opscrew/iac-templates";
import {
  type Architecture,
  DesignOptionSchema,
  type Requirements,
  readArtifact,
  serviceOf,
  snapshotsOn,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import {
  type PortainerConnectionInput,
  recordPortainerConnection,
  recordServerAddress,
} from "../shared";
import {
  autoBuild,
  createTestPhaseDeps,
  euCatalog,
  makeRequirements,
  nextPostgresFacts,
  staticSpaFacts,
  type TestPhaseDeps,
} from "../testing";
import { optionToPlan } from "./plan";
import {
  buildPortainerOption,
  componentsKeepData,
  PORTAINER_HOST_NOTE,
  PORTAINER_OPTION_ID,
  PORTAINER_SWARM_NOTE,
  portainerBackupsNote,
  portainerDesignChoice,
} from "./portainer";
import { previewDesignOptions, runDesign } from "./run";
import { SWARM_SNAPSHOTS_LINE } from "./snapshots";
import { PORTAINER_RECREATE_NOTE } from "./strategy";

const URL_ = "https://nas.home.example.com:9443";
const now = new Date("2026-10-11T12:00:00.000Z");

const CONNECTION: PortainerConnectionInput = {
  url: URL_,
  environmentId: 3,
  environmentName: "local",
  arch: "arm64",
  redeploy: "updater",
  web: { mode: "tunnel" },
};

const onCloudflare = (overrides: Partial<Requirements> = {}) =>
  makeRequirements({
    provider: "portainer",
    region: undefined,
    dnsProvider: "cloudflare",
    domain: "app.example.com",
    ...overrides,
  });

async function setup(
  requirements: Requirements,
  connection: PortainerConnectionInput | null = CONNECTION,
  facts = staticSpaFacts(),
): Promise<TestPhaseDeps> {
  const deps = await createTestPhaseDeps();
  const architecture: Architecture = {
    schemaVersion: 1,
    generatedAt: "2026-10-11T10:00:00.000Z",
    generator: { tool: "opscrew", version: "0.0.0-test" },
    facts,
    summary: "A test app.",
    risks: [],
    aiEnriched: false,
  };
  await writeArtifact("architecture", deps.paths.files.architecture, architecture);
  await writeArtifact("requirements", deps.paths.files.requirements, requirements);
  if (connection !== null) await recordPortainerConnection(deps.paths, connection);
  return deps;
}

describe("the design option in an existing Portainer", () => {
  it("is one unpriced option with the environment's architecture and the notes", () => {
    const option = buildPortainerOption({
      facts: nextPostgresFacts(),
      requirements: onCloudflare(),
      choice: { environmentId: 3, arch: "arm64", redeploy: "updater", web: { mode: "tunnel" } },
      now,
    });
    expect(DesignOptionSchema.parse(option)).toEqual(option);
    expect(option).toMatchObject({
      id: PORTAINER_OPTION_ID,
      title: "Your Portainer",
      target: { provider: "portainer", architecture: "arm" },
      backups: false,
      fitsBudget: true,
      recommended: true,
      cost: { monthly: { amount: 0, currency: "EUR" }, source: "live" },
    });
    expect(option.summary).toContain("Docker Compose stack in the environment you picked (arm64)");
    expect(option.summary).toContain("No server price: you already run this Portainer.");
    expect(option.summary).toContain(PORTAINER_HOST_NOTE);
    expect(option.summary).toContain(portainerBackupsNote(true));
    expect(PORTAINER_HOST_NOTE).toBe(
      "OpsCrew does not change the host: its firewall, SSH and Portainer's own security stay yours.",
    );
    expect(option.tradeoffs).toContain(
      "Your Portainer host uses arm64, so OpsCrew builds the app image for arm64.",
    );
    expect(option.tradeoffs).toContain(portainerBackupsNote(true));
    expect(serviceOf(option, "postgres")).toBeDefined();
    // Never Portainer's address.
    expect(JSON.stringify(option)).not.toContain("nas.home");
  });

  it("on a Docker Swarm, is a Swarm stack whose data stays on one node, and the plan says so (FR-7513)", () => {
    const facts = nextPostgresFacts();
    const requirements = onCloudflare();
    const choice = {
      environmentId: 3,
      arch: "amd64",
      redeploy: "updater",
      web: { mode: "tunnel" },
    } as const;
    const swarm = buildPortainerOption({
      facts,
      requirements,
      choice: { ...choice, swarm: true },
      now,
    });
    expect(swarm.summary).toContain("Docker Swarm stack in the environment you picked (amd64)");
    expect(swarm.tradeoffs).toContain(PORTAINER_SWARM_NOTE);
    expect(
      optionToPlan(swarm, {
        facts,
        requirements,
        now,
        codeChanges: [],
        portainer: { ...choice, swarm: true },
        build: autoBuild(facts),
      }).target,
    ).toMatchObject({ provider: "portainer", swarm: true });
    // A standalone environment's plan has no `swarm`, and its option no Swarm wording.
    const standalone = buildPortainerOption({ facts, requirements, choice, now });
    expect(standalone.summary).toContain("Docker Compose stack");
    expect(standalone.tradeoffs).not.toContain(PORTAINER_SWARM_NOTE);
    const plan = optionToPlan(standalone, {
      facts,
      requirements,
      now,
      codeChanges: [],
      portainer: choice,
      build: autoBuild(facts),
    });
    expect("swarm" in plan.target).toBe(false);
  });

  it("refuses plainly without the interview's answers or the environment's architecture", () => {
    expect(() => portainerDesignChoice(undefined)).toThrow(
      expect.objectContaining({
        code: "PHASE_PRECONDITION",
        message: expect.stringContaining("does not know which Portainer and environment"),
      }),
    );
    const { arch: _arch, ...noArch } = CONNECTION;
    expect(() =>
      portainerDesignChoice({ ...noArch, created: { stacks: [], volumes: [] } } as never),
    ).toThrow(
      expect.objectContaining({
        code: "PHASE_PRECONDITION",
        hint: "Pick the environment again with `opscrew interview`, then run `opscrew design` again.",
      }),
    );
  });
});

describe("runDesign for an existing Portainer", () => {
  it("writes the plan's target from the answers, with no price and no address", async () => {
    const deps = await setup(onCloudflare());
    const result = await runDesign(deps);
    expect(result.options.map((o) => o.id)).toEqual([PORTAINER_OPTION_ID]);
    expect(result.plan.target).toEqual({
      provider: "portainer",
      mode: "portainer-stack",
      environmentId: 3,
      arch: "arm64",
      redeploy: "updater",
      web: { mode: "tunnel" },
      // A lone small site: design's 64 MB for its Caddy (#285).
      caddyMemoryMb: 64,
    });
    // Served through the tunnel, behind Cloudflare.
    expect(result.plan.dns).toMatchObject({ provider: "cloudflare", proxied: true });
    const plan = await readFile(deps.paths.files.plan, "utf8");
    expect(plan).not.toMatch(/nas\.home|9443/);
    expect(deps.reporter.text()).toContain("no server cost (you already run this Portainer)");
    expect(deps.reporter.text()).toContain(PORTAINER_HOST_NOTE);
    // A static site keeps no data: no snapshots to name.
    expect(deps.reporter.text()).toContain(portainerBackupsNote(false));
    expect((await deps.state.read()).phases.design).toMatchObject({
      status: "ok",
      summary: "portainer, no server cost",
    });
    // FR-1217: Portainer recreates the stack, and design says so.
    expect(result.plan.deploy).toEqual({
      strategy: "recreate",
      drainSeconds: 30,
      reason: PORTAINER_RECREATE_NOTE,
    });
    expect(deps.reporter.text()).toContain(`Deploys: recreate. ${PORTAINER_RECREATE_NOTE}`);
    // Built for the environment's architecture.
    expect(result.plan.app.build).toMatchObject({ builder: "generated-dockerfile" });
  });

  it("serves the user's proxy and Caddy with DNS only, and keeps the port", async () => {
    const proxy = await setup(onCloudflare({ domain: "api.shop.example.com" }), {
      ...CONNECTION,
      arch: "amd64",
      redeploy: "cloudflare",
      web: { mode: "proxy", port: 8081 },
    });
    const viaProxy = await runDesign(proxy);
    expect(viaProxy.plan.target).toMatchObject({
      arch: "amd64",
      redeploy: "cloudflare",
      web: { mode: "proxy", port: 8081 },
    });
    // DNS only: a name deeper than Cloudflare's free certificate is fine then.
    expect(viaProxy.plan.dns).toMatchObject({ domain: "api.shop.example.com", proxied: false });
    expect(viaProxy.plan.security.httpAllowedFrom).toBe("any");

    const caddy = await setup(
      makeRequirements({
        provider: "portainer",
        region: undefined,
        domain: "app.example.com",
        dnsProvider: "other",
      }),
      {
        ...CONNECTION,
        web: { mode: "caddy" },
      },
    );
    const viaCaddy = await runDesign(caddy);
    expect(viaCaddy.plan.target).toMatchObject({ web: { mode: "caddy" }, redeploy: "updater" });
    expect(viaCaddy.plan.dns).toMatchObject({ provider: "none", domain: "app.example.com" });
  });

  it("refuses answers the requirements no longer allow, before plan.yaml is written", async () => {
    for (const [connection, requirements, message] of [
      [
        CONNECTION,
        makeRequirements({ provider: "portainer", region: undefined }),
        /Cloudflare Tunnel, which needs a domain on your Cloudflare account/,
      ],
      [
        { ...CONNECTION, redeploy: "cloudflare", web: { mode: "proxy", port: 8080 } },
        makeRequirements({ provider: "portainer", region: undefined }),
        /through Cloudflare Access, which needs a domain on your Cloudflare account/,
      ],
      [
        { ...CONNECTION, web: { mode: "caddy" } },
        makeRequirements({ provider: "portainer", region: undefined }),
        /Caddy serves the app on ports 80 and 443 with certificates for your domain/,
      ],
      [
        CONNECTION,
        onCloudflare({ domain: "api.shop.example.com" }),
        /api\.shop\.example\.com would fail HTTPS at Cloudflare's edge/,
      ],
    ] as const) {
      const deps = await setup(requirements, connection);
      await expect(runDesign(deps)).rejects.toThrow(message);
      await expect(readFile(deps.paths.files.plan, "utf8")).rejects.toThrow();
    }
    const unanswered = await setup(onCloudflare(), null);
    await expect(runDesign(unanswered)).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("does not know which Portainer and environment"),
    });
  });

  it("plans cron routes the stack's image cannot call turned off, saying why, by the stack renderer's check", async () => {
    const facts = {
      ...staticSpaFacts(),
      cronJobs: [
        { schedule: "0 5 * * *", route: "/api/cron/cleanup", source: "vercel.json" as const },
      ],
    };
    const deps = await setup(onCloudflare(), CONNECTION, facts);
    const { plan } = await runDesign(deps);
    expect(plan.target.provider).toBe("portainer");
    expect(plan.app.build?.probe).toBe("wget");
    expect(plan.processes.cron).toEqual([
      { name: "cleanup", schedule: "0 5 * * *", route: "/api/cron/cleanup", enabled: false },
    ]);
    expect(deps.reporter.text()).toContain(
      "The cron job cleanup calls the app's routes, but the image is a static site served by Caddy, whose busybox wget cannot send the job's secret, and a static site answers no route, so OpsCrew turned it off in opscrew/plan.yaml (processes.cron).",
    );
  });

  it("keeps the app's files in Garage in the app's stack, its cheapest storage there", async () => {
    const facts = {
      ...nextPostgresFacts(),
      services: [
        ...nextPostgresFacts().services,
        { kind: "s3" as const, evidence: ["dependency:@aws-sdk/client-s3"] },
      ],
      objectStorage: { client: "@aws-sdk/client-s3", presignedUploads: false, variables: [] },
    };
    const deps = await setup(
      onCloudflare({ keepExternalServices: { s3: false } }),
      CONNECTION,
      facts,
    );
    const { plan } = await runDesign(deps);
    expect(plan.storage?.objectStorage).toMatchObject({ provider: "garage", region: "garage" });
    expect(serviceOf(plan, "garage")).toBeDefined();
  });

  it.each([
    ["opensearch", "@opensearch-project/opensearch"],
    ["elasticsearch", "@elastic/elasticsearch"],
  ] as const)("keeps %s external, saying why and what to use instead", async (kind, client) => {
    const facts = {
      ...nextPostgresFacts(),
      services: [...nextPostgresFacts().services, { kind, evidence: [`dependency:${client}`] }],
    };
    const deps = await setup(onCloudflare(), CONNECTION, facts);
    const { plan } = await runDesign(deps);
    expect(plan.services.map((service) => service.kind)).not.toContain(kind);
    expect(plan.externalServices).toContain(kind);
    const line = portainerHostSettingProblem(kind) as string;
    expect(line).toContain("vm.max_map_count");
    expect(deps.reporter.text()).toContain(line);
  });

  it("keeps cron routes on in a stack whose image can call them", async () => {
    const facts = {
      ...nextPostgresFacts(),
      cronJobs: [
        { schedule: "0 5 * * *", route: "/api/cron/cleanup", source: "vercel.json" as const },
      ],
    };
    const deps = await setup(onCloudflare(), CONNECTION, facts);
    const { plan } = await runDesign(deps);
    expect(plan.processes.cron[0]?.enabled).toBe(true);
    expect(deps.reporter.text()).not.toContain("OpsCrew turned it off");
  });

  it("previews the option without writing anything", async () => {
    const deps = await setup(onCloudflare());
    const preview = await previewDesignOptions(deps);
    expect(preview.options.map((o) => o.id)).toEqual([PORTAINER_OPTION_ID]);
    expect(preview.portainer).toMatchObject({ environmentId: 3, arch: "arm64" });
    await expect(readFile(deps.paths.files.plan, "utf8")).rejects.toThrow();
  });

  it("stops before a switch to or from a deployed Portainer target", async () => {
    const deps = await setup(onCloudflare());
    const deployed = await runDesign(deps);
    await writeArtifact("plan", deps.paths.files.plan, {
      ...deployed.plan,
      deployment: { ...deployed.plan.deployment, lastApplyAt: "2026-10-11T12:30:00.000Z" },
    });
    await writeArtifact("requirements", deps.paths.files.requirements, makeRequirements());
    await expect(runDesign(deps, { catalog: euCatalog() })).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message:
        "Your app is deployed in your Portainer, but opscrew/requirements.yaml now asks for Hetzner Cloud. opscrew/plan.yaml was not changed.",
      hint: expect.stringContaining(
        "OpsCrew cannot move an app to or from your Portainer. Run `opscrew destroy` first",
      ),
    });
    expect((await readArtifact("plan", deps.paths.files.plan)).target.provider).toBe("portainer");
  });

  it("treats stacks OpsCrew's record lists as live, even when no apply was recorded", async () => {
    const deps = await setup(onCloudflare());
    await runDesign(deps);
    // A stack apply that failed half-way: the record lists the stack, the plan no apply time.
    await recordPortainerConnection(deps.paths, {
      ...CONNECTION,
      created: { stacks: [{ id: 12, name: "opscrew-landing", role: "app" }], volumes: [] },
    });
    await writeArtifact("requirements", deps.paths.files.requirements, makeRequirements());
    await expect(runDesign(deps, { catalog: euCatalog() })).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining(
        "An earlier apply may have created resources for your Portainer",
      ),
      hint: expect.stringContaining("OpsCrew cannot move an app to or from your Portainer."),
    });
    // Nothing recorded as created: the switch is allowed.
    await recordPortainerConnection(deps.paths, CONNECTION);
    const switched = await runDesign(deps, { catalog: euCatalog() });
    expect(switched.plan.target.provider).toBe("hetzner");
  });

  it("takes design's 64 MB for Caddy along from a server, and away once the site is sized for more users", async () => {
    const deps = await setup(makeRequirements());
    const first = await runDesign(deps, { catalog: euCatalog() });
    expect(first.plan.target).toMatchObject({ provider: "hetzner", caddyMemoryMb: 64 });
    await writeArtifact("requirements", deps.paths.files.requirements, onCloudflare());
    expect((await runDesign(deps)).plan.target).toMatchObject({
      provider: "portainer",
      caddyMemoryMb: 64,
    });
    await writeArtifact(
      "requirements",
      deps.paths.files.requirements,
      onCloudflare({ answeredAt: "2026-10-12T07:00:00.000Z", expectedMonthlyUsers: "10k-100k" }),
    );
    const later = await createTestPhaseDeps({
      root: deps.paths.root,
      env: deps.env,
      clock: { now: () => new Date("2026-10-12T08:00:00.000Z") },
    });
    const { plan } = await runDesign(later);
    expect(plan.target.provider).toBe("portainer");
    expect(plan.target).not.toHaveProperty("caddyMemoryMb");
  });

  it("stops before a deployed Hetzner server is switched to a Portainer", async () => {
    const deps = await setup(makeRequirements());
    const deployed = await runDesign(deps, { catalog: euCatalog() });
    await writeArtifact("plan", deps.paths.files.plan, {
      ...deployed.plan,
      deployment: { ...deployed.plan.deployment, lastApplyAt: "2026-10-11T12:30:00.000Z" },
    });
    await recordServerAddress(deps.paths, { ipv4: "203.0.113.10" });
    await writeArtifact("requirements", deps.paths.files.requirements, onCloudflare());
    await expect(runDesign(deps)).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message:
        "Your app is deployed on Hetzner Cloud, but opscrew/requirements.yaml now asks for your Portainer. opscrew/plan.yaml was not changed.",
      hint: expect.stringContaining(
        "OpsCrew cannot move an app to or from your Portainer. Run `opscrew destroy` first",
      ),
    });
    expect((await readArtifact("plan", deps.paths.files.plan)).target.provider).toBe("hetzner");
  });
});

describe("runDesign on a Docker Swarm in Portainer (FR-7513)", () => {
  it("plans target.swarm from the interview's record, with no snapshots, saying why", async () => {
    const deps = await setup(
      onCloudflare({ dataCriticality: "important" }),
      CONNECTION,
      nextPostgresFacts(),
    );
    // On a single Docker host first: snapshots proposed.
    expect((await runDesign(deps)).plan.snapshots).toBeDefined();
    await recordPortainerConnection(deps.paths, { ...CONNECTION, swarm: true });
    deps.reporter.lines.length = 0;
    const { plan } = await runDesign(deps);
    expect(plan.target).toMatchObject({ provider: "portainer", swarm: true, arch: "arm64" });
    expect(plan.snapshots).toBeUndefined();
    expect(plan.deploy.snapshots).toBe(false);
    const said = deps.reporter.text();
    expect(said).toContain(SWARM_SNAPSHOTS_LINE);
    // `opscrew rotate` changes a service's password there too (#631).
    expect(said).not.toContain("the password of a service");
    expect(said).toContain(PORTAINER_SWARM_NOTE);
    expect(said).not.toContain("opscrew snapshot");
    // Swarm starts the new version beside the old one; a single Docker host can't.
    expect(plan.deploy.strategy).toBe("rolling");
    // What the Swarm stack checks before it refuses snapshots.
    expect(snapshotsOn(plan)).toBe(false);
    // PostgreSQL has its two logins there too, made by the stack's one-time setup (#619).
    expect(serviceOf(plan, "postgres")?.options).toEqual({ logins: "separate" });
    // One that ran with a single login before keeps it.
    await writeArtifact("plan", deps.paths.files.plan, {
      ...plan,
      services: plan.services.map((service) =>
        service.kind === "postgres" ? { ...service, options: {} } : service,
      ),
    });
    expect(serviceOf((await runDesign(deps)).plan, "postgres")?.options).toEqual({});
  });

  it("keeps the web copies and the encrypted networks the user set, and drops them off a Swarm (113)", async () => {
    const facts = nextPostgresFacts({
      statelessIssues: [
        {
          kind: "local-uploads",
          framework: "Next.js",
          evidence: "uploads are written to public/uploads",
          remediation: "Keep them in object storage.",
        },
      ],
    });
    const deps = await setup(onCloudflare(), { ...CONNECTION, swarm: true }, facts);
    const first = (await runDesign(deps)).plan;
    expect(first.app.replicas).toBeUndefined();
    await writeArtifact("plan", deps.paths.files.plan, {
      ...first,
      app: { ...first.app, replicas: 3 },
      target: { ...first.target, overlayEncrypted: true } as typeof first.target,
    });
    deps.reporter.lines.length = 0;
    const { plan } = await runDesign(deps);
    expect(plan.app.replicas).toBe(3);
    expect(plan.target).toMatchObject({ swarm: true, overlayEncrypted: true });
    expect(serviceOf(plan, "postgres")?.options).toMatchObject({ pooler: "pgbouncer" });
    const said = deps.reporter.text();
    expect(said).toContain("Web copies on a Docker Swarm (local file uploads, Next.js)");
    expect(said).toContain("running 3 web copies multiplies database connections");
    expect(said).toContain("IP protocol 50 (ESP)");
    // Again, with nothing changed.
    expect((await runDesign(deps)).plan).toEqual(plan);

    await recordPortainerConnection(deps.paths, CONNECTION);
    deps.reporter.lines.length = 0;
    const single = (await runDesign(deps)).plan;
    expect(single.app).not.toHaveProperty("replicas");
    expect(single.target).not.toHaveProperty("overlayEncrypted");
    expect(deps.reporter.text()).toContain(
      "app.replicas (3) and target.overlayEncrypted are left out: they are only for a Docker Swarm.",
    );
  });

  it("takes a release command, and stops at one without a site GitHub reaches, saying the way through (#619)", async () => {
    const migrating = nextPostgresFacts({
      build: {
        buildCommand: "npm run build",
        startCommand: "npm start",
        releaseCommand: "npm run migrate",
      },
    });
    // On a single Docker host, deploys run it before each new version.
    const single = await setup(onCloudflare(), CONNECTION, migrating);
    expect((await runDesign(single)).plan.app.releaseCommand).toBe("npm run migrate");

    const swarm = await setup(onCloudflare(), { ...CONNECTION, swarm: true }, migrating);
    expect((await runDesign(swarm)).plan.app.releaseCommand).toBe("npm run migrate");

    const deps = await setup(
      onCloudflare({ domain: undefined, dnsProvider: "none" }),
      { ...CONNECTION, redeploy: "updater", web: { mode: "proxy", port: 8080 }, swarm: true },
      migrating,
    );
    const error = await runDesign(deps).catch((e: unknown) => e);
    expect(error).toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining(
        "cannot deploy acme-shop to a Docker Swarm yet: it uses a release command (app.releaseCommand)",
      ),
      hint: expect.stringContaining("run the migrations in the app's start command"),
    });
    expect((error as OpsCrewError).hint).toContain(
      "or deploy it to a server or a Docker host without Swarm",
    );
    await expect(readFile(deps.paths.files.plan, "utf8")).rejects.toThrow();
  });

  it("plans the stack's Caddy DNS only, so no origin TLS the stack would refuse (FR-7509)", async () => {
    const caddy = { ...CONNECTION, web: { mode: "caddy" } } as const;
    const deps = await setup(onCloudflare(), { ...caddy, swarm: true }, nextPostgresFacts());
    const { plan } = await runDesign(deps);
    expect(plan.dns).toMatchObject({ provider: "cloudflare", proxied: false });
    // Proxied by hand in plan.yaml, it is DNS only again after design (provision refuses it).
    await writeArtifact("plan", deps.paths.files.plan, {
      ...plan,
      dns: { ...plan.dns, proxied: true },
    });
    expect((await runDesign(deps)).plan.dns.proxied).toBe(false);
  });
});

describe("runDesign's snapshots in an existing Portainer (024 FR-2410)", () => {
  it("proposes the schedule and the copy on R2 when the data matters, and keeps the user's choice", async () => {
    const deps = await setup(
      onCloudflare({ dataCriticality: "important" }),
      CONNECTION,
      nextPostgresFacts(),
    );
    const result = await runDesign(deps);
    const bucket = `${result.plan.app.name}-prod-backups`;
    expect(result.plan.snapshots).toEqual({
      schedule: { every: "weekly", keep: 4 },
      offsite: { provider: "r2", bucket, days: 90 },
    });
    const said = deps.reporter.text();
    expect(said).toContain(
      "Scheduled snapshots of the app's data (snapshots.schedule): weekly, the last 4 kept, on the Portainer host; `opscrew snapshot schedule off` turns them off.",
    );
    expect(said).toContain(
      `An encrypted copy of each snapshot off the Portainer host (snapshots.offsite): the private bucket ${bucket} on Cloudflare R2, each copy kept 90 days. Expected cost: $0.00/month at Cloudflare R2, plus what the copies store beyond what that includes.`,
    );

    // The user turned the copy off (`opscrew snapshot offsite off`): design keeps that.
    const plan = await readArtifact("plan", deps.paths.files.plan);
    await writeArtifact("plan", deps.paths.files.plan, {
      ...plan,
      snapshots: { schedule: { every: "daily", keep: 2 } },
    });
    const again = await runDesign(deps);
    expect(again.plan.snapshots).toEqual({ schedule: { every: "daily", keep: 2 } });
    expect(again.lines).toContain(
      "The snapshots stay on the Portainer host, so losing it loses them too: `opscrew snapshot offsite on --to hetzner --region <region>` (or `--to digitalocean`) keeps an encrypted copy elsewhere, and `--to s3` or `--to sftp` keeps it in your own S3-compatible bucket or on your own machine, which OpsCrew prices nothing for.",
    );
  });

  it("proposes none when the data matters little", async () => {
    const deps = await setup(onCloudflare(), CONNECTION, nextPostgresFacts());
    expect((await runDesign(deps)).plan.snapshots).toBeUndefined();
  });
});

describe("componentsKeepData", () => {
  it("counts a kept folder as data, as SQLite", () => {
    const components = {
      app: { memoryMb: 512 },
      processes: { workers: [], cron: [] },
      services: [],
      externalServices: [],
    };
    expect(componentsKeepData(components)).toBe(false);
    expect(componentsKeepData({ ...components, storage: { files: { dir: "storage" } } })).toBe(
      true,
    );
  });
});
