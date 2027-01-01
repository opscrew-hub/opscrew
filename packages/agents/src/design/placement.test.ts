import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { HostFactsSchema } from "@opscrew/connector-ssh-host";
import { cloudTarget } from "@opscrew/iac-templates";
import {
  type Architecture,
  type DeployPlan,
  type ProjectFacts,
  type Requirements,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it, vi } from "vitest";
import { parse, stringify } from "yaml";
import { recordOwnServerAnswers } from "../interview";
import { MONITORING_VERSIONS } from "../monitoring/settings";
import { readServerAddresses, recordServerAddress } from "../shared";
import { generatedValuesFile } from "../shared/app-secrets";
import { inspectOwnServerForDesign } from "../shared/own-server-design";
import {
  createTestPhaseDeps,
  ED25519_FINGERPRINT,
  euCatalog,
  FakeHostServer,
  freshFacts,
  LAN_IPV4,
  MemoryCatalog,
  makeFacts,
  makeRequirements,
  nextPostgresFacts,
  OWN_IPV4,
  offer,
  ownRunner,
  ScriptedRunner,
  type TestPhaseDeps,
  testKeyMaker,
} from "../testing";
import { placementEstimate } from "./placement";
import { previewDesignOptions, runDesign } from "./run";
import { storageServersFile } from "./storage-server";

// Hetzner with an attached volume, as a provider that declares one does (076): the storage
// server's tests below need one, and none declares it yet.
vi.mock("@opscrew/contracts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@opscrew/contracts")>();
  return {
    ...actual,
    CLOUD_PROVIDER_DECLARATIONS: actual.CLOUD_PROVIDER_DECLARATIONS.map((declaration) =>
      declaration.id === "hetzner"
        ? { ...declaration, volume: { minGb: 10, maxGb: 10240, resize: "online" } }
        : declaration,
    ),
  };
});
vi.mock("@opscrew/provider-hetzner", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@opscrew/provider-hetzner")>();
  const { definition } = actual;
  const files = Object.fromEntries(
    ["main.tf", "variables.tf", "outputs.tf", "versions.tf"].map((file) => [file, "# stub\n"]),
  );
  return {
    ...actual,
    definition: {
      ...definition,
      offering: {
        ...definition.offering,
        volume: {
          perGbMonth: 0.044,
          pricesAsOf: "2026-11-11T00:00:00.000Z",
          pricingSource: "https://www.hetzner.com/cloud",
          billing: "hourly",
        },
      },
      terraform: {
        ...definition.terraform,
        volumeModule: { name: "hetzner-volume", files, arguments: () => [] },
      },
    },
  };
});

async function setup(
  facts: ProjectFacts = nextPostgresFacts(),
  requirements: Requirements = makeRequirements(),
  options: Parameters<typeof createTestPhaseDeps>[0] = {},
): Promise<TestPhaseDeps> {
  const deps = await createTestPhaseDeps(options);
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
  return deps;
}

/** Edits plan.yaml as a user does, without OpsCrew's rules (a server with no network yet). */
async function editPlan(
  deps: Pick<TestPhaseDeps, "paths">,
  edit: (raw: Record<string, unknown> & { services: Record<string, unknown>[] }) => void,
): Promise<void> {
  const file = deps.paths.files.plan;
  const raw = parse(await readFile(file, "utf8"));
  edit(raw);
  await writeFile(file, stringify(raw));
}

/** Places the service `service` on the extra server `server`, written as `target` (none: defaults). */
function place(service: string, server: string, target?: Record<string, unknown>) {
  return (raw: Record<string, unknown> & { services: Record<string, unknown>[] }) => {
    const servers = (raw.servers as unknown[] | undefined) ?? [];
    raw.servers = [...servers, { name: server, ...(target === undefined ? {} : { target }) }];
    const entry = raw.services.find((s) => s.name === service);
    if (entry === undefined) throw new Error(`no service ${service}`);
    entry.server = server;
  };
}

/** The first design (Postgres `db` on the app's server), then `db` placed on server `db`. */
async function placedDb(target?: Record<string, unknown>) {
  const deps = await setup();
  const first = await runDesign(deps, { catalog: euCatalog() });
  await editPlan(deps, place("db", "db", target));
  return { deps, first };
}

/** Records a deployment where every service runs on the app's server, as provision does. */
async function deployed(
  deps: TestPhaseDeps,
  placement: Record<string, string> | undefined,
  edit: (plan: DeployPlan) => DeployPlan = (plan) => plan,
): Promise<void> {
  const plan = await readArtifact("plan", deps.paths.files.plan);
  await writeArtifact(
    "plan",
    deps.paths.files.plan,
    edit({
      ...plan,
      deployment: {
        lastApplyAt: "2026-10-11T12:30:00.000Z",
        ...(placement === undefined ? {} : { placement }),
      },
    }),
  );
}

describe("design with a service on a server of its own", () => {
  it("sizes a new server at the app's provider and location, prices each server and the total, and links them", async () => {
    const { deps, first } = await placedDb();
    expect(first.plan.services.map((s) => [s.name, s.server])).toEqual([["db", undefined]]);
    const keys = testKeyMaker();
    const result = await runDesign(deps, { catalog: euCatalog(), keys });
    const { plan } = result;

    // The app's server is sized without Postgres, and server db takes its provider and location.
    expect(plan.target).toMatchObject({ location: "fsn1", serverType: "cx13" });
    expect(plan.servers).toEqual([
      {
        name: "db",
        target: {
          provider: "hetzner",
          mode: "vps-compose",
          location: "fsn1",
          serverType: "cx13",
          image: "ubuntu-24.04",
          backups: false,
        },
      },
    ]);
    expect(plan.services.map((s) => [s.name, s.server])).toEqual([["db", "db"]]);

    // The network: the app's server and server db, with public keys only in the plan.
    const [app, db] = keys.made;
    expect(plan.network?.members).toEqual([
      {
        name: "app",
        address: expect.stringMatching(/\.1$/),
        port: 51820,
        publicKey: app?.publicKey,
      },
      { name: "db", address: expect.stringMatching(/\.2$/), port: 51820, publicKey: db?.publicKey },
    ]);
    const generated = JSON.parse(await readFile(generatedValuesFile(deps), "utf8"));
    expect(generated.network).toEqual({ app: app?.privateKey, db: db?.privateKey });
    const text = await readFile(deps.paths.files.plan, "utf8");
    for (const pair of keys.made) {
      expect(text).not.toContain(pair.privateKey);
      expect(deps.reporter.text()).not.toContain(pair.privateKey);
    }

    // One cost line per server, and the total.
    expect(plan.cost.breakdown).toEqual([
      {
        item: "Server cx13 (fsn1)",
        provider: "hetzner",
        monthly: { amount: 4.19, currency: "EUR" },
      },
      {
        item: "Primary IPv4 address",
        provider: "hetzner",
        monthly: { amount: 0.5, currency: "EUR" },
      },
      {
        item: "Server db (cx13 in fsn1), with its IPv4 address",
        provider: "hetzner",
        monthly: { amount: 4.69, currency: "EUR" },
      },
    ]);
    expect(plan.cost.monthly).toEqual({ amount: 9.38, currency: "EUR" });
    expect(result.lines).toEqual(
      expect.arrayContaining([
        "Server app: Hetzner cx13 in Falkenstein (fsn1), 2 vCPU and 4 GB memory, €4.69/month (estimate as of 2026-09-01).",
        "Memory limits on server app: the app 512 MB (€0.59/month); OpsCrew's edge and the system 512 MB; 3.0 GB of 4.0 GB free.",
        "Server db: Hetzner cx13 in Falkenstein (fsn1), 2 vCPU and 4 GB memory, €4.69/month (estimate as of 2026-09-01).",
        "Memory limits on server db: db 512 MB (€0.59/month); the system 384 MB; 3.1 GB of 4.0 GB free.",
        "Monthly total for the app's 2 servers: €9.38 (estimate as of 2026-09-01).",
        "Each query from the app to db on server db waits about 1 ms (an estimate: 1 ms plus 1 ms per 50 km between fsn1 and fsn1, 0 km apart), so a page that makes 20 queries in a row takes about 20 ms longer.",
      ]),
    );
    expect(result.lines.filter((line) => line.startsWith("Memory limits"))).toHaveLength(2);
    expect(result.warnings.join("\n")).not.toContain("waits about");
    expect(deps.reporter.text()).toContain("€9.38/month for its 2 servers");

    // Nothing changed: the plan stays as it is, and no key is made again.
    const again = await createTestPhaseDeps({ root: deps.paths.root, env: deps.env });
    const kept = await runDesign(again, { catalog: euCatalog(), keys });
    expect(kept.plan).toEqual(plan);
    expect(keys.made).toHaveLength(2);
    expect(again.reporter.text()).toContain("opscrew/plan.yaml is up to date");
  });

  it("keeps the accepted tuning, and drops what named a server that is gone (106)", async () => {
    const { deps } = await placedDb();
    const swappiness = { setting: "vm.swappiness", value: 10 };
    const onDb = { setting: "net.core.somaxconn", value: 8192, server: "db" };
    await editPlan(deps, (raw) => {
      raw.tuning = [swappiness, onDb, { ...onDb, server: undefined, service: "app" }];
    });
    const options = () => ({ catalog: euCatalog(), keys: testKeyMaker() });
    const { plan } = await runDesign(deps, options());
    expect(plan.tuning).toEqual([
      swappiness,
      onDb,
      { setting: "net.core.somaxconn", value: 8192, service: "app" },
    ]);
    const text = await readFile(deps.paths.files.plan, "utf8");
    await runDesign(deps, options());
    expect(await readFile(deps.paths.files.plan, "utf8")).toBe(text);

    await editPlan(deps, (raw) => {
      delete raw.servers;
      delete raw.network;
      for (const service of raw.services) delete service.server;
    });
    const after = await runDesign(deps, options());
    expect(after.plan.tuning).toHaveLength(2);
    expect(after.lines.join("\n")).toContain(
      "Taken out of tuning: net.core.somaxconn on server db",
    );
  });

  it("keeps the size and location the user set, and warns when the hop is long", async () => {
    const { deps } = await placedDb({ provider: "hetzner", location: "hel1", serverType: "cx11" });
    const result = await runDesign(deps, { catalog: euCatalog(), keys: testKeyMaker() });
    expect(result.plan.servers?.[0]?.target).toMatchObject({
      location: "hel1",
      serverType: "cx11",
    });
    expect(result.warnings).toContainEqual(
      expect.stringContaining(
        "Each query from the app to db on server db waits about 28 ms, so a page that makes 20 queries in a row takes about 554 ms longer",
      ),
    );
    // A type the provider does not offer there is refused, naming one that is.
    await editPlan(deps, (raw) => {
      const [server] = raw.servers as { target: Record<string, unknown> }[];
      if (server !== undefined) server.target = { location: "nbg1", serverType: "cx99" };
    });
    const before = await readFile(deps.paths.files.plan, "utf8");
    const error = await runDesign(deps, { catalog: euCatalog() }).catch((e: unknown) => e);
    expect(error).toMatchObject({
      code: "INVALID_INPUT",
      message:
        "Hetzner offers no server type cx99 in nbg1, which server db names (servers[].target.serverType). plan.yaml was not changed.",
      hint: expect.stringContaining("such as cx23"),
    });
    expect(await readFile(deps.paths.files.plan, "utf8")).toBe(before);
  });

  it("prices a server at the other provider in the app's currency", async () => {
    const { deps } = await placedDb({ provider: "digitalocean" });
    const result = await runDesign(deps, { catalog: euCatalog(), keys: testKeyMaker() });
    const server = result.plan.servers?.[0];
    expect(server?.target).toMatchObject({ provider: "digitalocean", location: "fra1" });
    const line = result.plan.cost.breakdown.at(-1);
    expect(line?.item).toMatch(/^Server db \(.+ in fra1\)$/);
    expect(line?.priceSource).toMatch(/^\$\d+\.\d\d converted at 1 EUR = 1\.10 USD$/);
    expect(line?.monthly.currency).toBe("EUR");
    expect(result.warnings).toContainEqual(
      expect.stringContaining("DIGITALOCEAN_TOKEN is not set"),
    );
    // Falkenstein to Frankfurt is past the threshold.
    expect(result.warnings).toContainEqual(
      expect.stringContaining("Each query from the app to db on server db waits about 6 ms"),
    );
    expect(result.lines).toContainEqual(
      expect.stringContaining("Converted at a fixed approximate rate"),
    );
  });

  it("says that only the app's servers reach a Kafka without its login on another server", async () => {
    const facts = makeFacts({
      services: [{ kind: "kafka", evidence: ["dependency:kafkajs"] }],
    });
    const deps = await setup(facts);
    const first = await runDesign(deps, { catalog: euCatalog() });
    const kafka = first.plan.services[0]?.name ?? "";
    await editPlan(deps, place(kafka, "events"));
    const result = await runDesign(deps, { catalog: euCatalog(), keys: testKeyMaker() });
    expect(result.lines).toContain(
      `Apache Kafka (${kafka}) on server events: only the app's servers reach it, through the private network, and no device can be given access to it.`,
    );
    // One line says it has no login: the components' line, which also says how to turn it on.
    expect(result.lines.join("\n").match(/has no login/g)).toHaveLength(1);
  });

  it("keeps the schedule when a service it stops is gone, and says so (#785)", async () => {
    const services = [
      { kind: "kafka", evidence: ["dependency:kafkajs"] },
      { kind: "postgres", evidence: ["dependency:pg"] },
    ] as const;
    const deps = await setup(makeFacts({ services: [...services] }));
    const first = await runDesign(deps, { catalog: euCatalog() });
    const kafka = first.plan.services.find((service) => service.kind === "kafka")?.name ?? "";
    await editPlan(deps, (raw) => {
      raw.snapshots = { schedule: { every: "daily", keep: 7, stop: [kafka] } };
    });
    const same = await runDesign(deps, { catalog: euCatalog() });
    expect(same.plan.snapshots?.schedule).toEqual({ every: "daily", keep: 7, stop: [kafka] });

    const architecture = await readArtifact("architecture", deps.paths.files.architecture);
    await writeArtifact("architecture", deps.paths.files.architecture, {
      ...architecture,
      facts: { ...architecture.facts, services: [services[1]] },
    } as Architecture);
    const result = await runDesign(deps, { catalog: euCatalog() });
    expect(result.plan.services.map((service) => service.kind)).toEqual(["postgres"]);
    expect(result.plan.snapshots?.schedule).toEqual({ every: "daily", keep: 7, stop: [] });
    expect(result.lines).toContainEqual(
      expect.stringContaining(
        `Took ${kafka} (the plan has no such service now) out of snapshots.schedule.stop`,
      ),
    );
  });

  it("says nothing of a missing login for a Kafka with its login on another server", async () => {
    const read = (name: string) => ({
      name,
      files: ["kafka.js"],
      clientExposed: false,
      secretLikely: false,
    });
    const facts = makeFacts({
      services: [{ kind: "kafka", evidence: ["dependency:kafkajs"] }],
      envVars: [read("KAFKA_SASL_PASSWORD"), read("KAFKA_SASL_USERNAME")],
    });
    const deps = await setup(facts);
    const first = await runDesign(deps, { catalog: euCatalog() });
    const kafka = first.plan.services[0]?.name ?? "";
    await editPlan(deps, place(kafka, "events"));
    const result = await runDesign(deps, { catalog: euCatalog(), keys: testKeyMaker() });
    expect(result.plan.services[0]?.options).toMatchObject({ login: true });
    expect(result.lines.join("\n")).not.toContain("has no login");
    expect(result.lines.join("\n")).not.toContain("only the app's servers reach it");
  });

  it("prices the app's server without the placed services in the read-only preview", async () => {
    const { deps } = await placedDb();
    const preview = await previewDesignOptions(deps, { catalog: euCatalog() });
    expect(preview.options.find((o) => o.recommended)?.target.serverType).toBe("cx13");
  });

  it("warns when the servers together cost more than the budget", async () => {
    // The app's cx13 (€4.69) and a cx33 for db (€8.99) are over the budget of €10.
    const { deps } = await placedDb({ serverType: "cx33" });
    const result = await runDesign(deps, { catalog: euCatalog(), keys: testKeyMaker() });
    expect(result.warnings).toContain(
      "The app's 2 servers cost €13.68/month together, over your budget of €10.00/month. Raise the budget with `opscrew interview`, or keep more services on the app's server.",
    );
    // Within the budget, nothing is said.
    const { deps: cheap } = await placedDb();
    const fits = await runDesign(cheap, { catalog: euCatalog(), keys: testKeyMaker() });
    expect(fits.warnings.join("\n")).not.toContain("over your budget");
  });

  it("gives Dragonfly on another server that server's vCPUs as its threads", async () => {
    const facts = nextPostgresFacts({
      services: [
        { kind: "postgres", evidence: ["dependency:pg"] },
        { kind: "redis", evidence: ["compose-image:dragonfly", "dependency:ioredis"] },
      ],
    });
    const deps = await setup(
      facts,
      makeRequirements({ budgetMonthly: { amount: 50, currency: "EUR" } }),
    );
    const first = await runDesign(deps, { catalog: euCatalog() });
    const cache = first.plan.services.find((s) => s.kind === "dragonfly");
    const appVcpus = first.chosen.target.vcpus;
    expect(cache?.options).toMatchObject({ threads: appVcpus });
    // Placed on a server of its own with more vCPUs, the threads design set follow that server.
    await editPlan(deps, (raw) => {
      place("cache", "cache", { serverType: "cx43" })(raw);
      const entry = raw.services.find((s) => s.name === "cache") as {
        options: Record<string, unknown>;
      };
      delete entry.options.threads;
    });
    const result = await runDesign(deps, { catalog: euCatalog(), keys: testKeyMaker() });
    expect(result.plan.services.find((s) => s.name === "cache")?.options).toMatchObject({
      threads: 8,
    });
    expect(appVcpus).not.toBe(8);
  });
});

describe("design refuses what it cannot place, before any change", () => {
  it("refuses a placement when the app does not run on a server", async () => {
    const { deps } = await placedDb();
    await writeArtifact(
      "requirements",
      deps.paths.files.requirements,
      makeRequirements({ provider: "portainer" }),
    );
    const before = await readFile(deps.paths.files.plan, "utf8");
    const error = await runDesign(deps, { catalog: euCatalog() }).catch((e: unknown) => e);
    expect(error).toMatchObject({
      code: "PHASE_PRECONDITION",
      message:
        "opscrew/plan.yaml places services on other servers (servers, services[].server or network), but the app runs on your Portainer, and placement and the private network apply to servers only. Nothing was written.",
      hint: expect.stringContaining("choose a cloud server or your own server"),
    });
    expect(await readFile(deps.paths.files.plan, "utf8")).toBe(before);
  });

  it("stops while `opscrew retarget` moves the app, even with a server added meanwhile", async () => {
    const deps = await setup();
    await runDesign(deps, { catalog: euCatalog() });
    const plan = await readArtifact("plan", deps.paths.files.plan);
    await writeArtifact("plan", deps.paths.files.plan, {
      ...plan,
      target: {
        provider: "digitalocean",
        mode: "vps-compose",
        location: "fra1",
        serverType: "s-1vcpu-2gb",
        image: "ubuntu-24-04-x64",
        backups: true,
        edge: "caddy",
      },
      deployment: { lastApplyAt: "2026-10-11T12:30:00.000Z" },
      retarget: {
        from: { target: cloudTarget(plan.target), deploy: plan.deploy },
        step: "renamed",
        empty: [],
        startedAt: "2026-10-12T09:00:00.000Z",
      },
    });
    await editPlan(deps, place("db", "db"));
    const before = await readFile(deps.paths.files.plan, "utf8");
    const error = await runDesign(deps, { catalog: euCatalog() }).catch((e: unknown) => e);
    expect(error).toMatchObject({
      code: "PHASE_PRECONDITION",
      message: "A move to DigitalOcean is in progress.",
    });
    expect(await readFile(deps.paths.files.plan, "utf8")).toBe(before);
  });
});

/** Answers the login questions of an extra server the user owns, counting the questions asked. */
function loginAsker(host = OWN_IPV4) {
  const asked: string[] = [];
  const ask = async (server: string, questions: { id: string; prompt: string }[]) => {
    asked.push(server);
    expect(questions.map((q) => q.id)).toEqual([
      "server.host",
      "server.port",
      "server.user",
      "server.key",
    ]);
    expect(questions[0]?.prompt).toBe(`Server ${server}: What is your server's address?`);
    return {
      "server.host": host,
      "server.port": "22",
      "server.user": "root",
      "server.key": "agent",
    };
  };
  return { asked, ask };
}

describe("an extra server the user owns", () => {
  it("asks for its login once, keeps it, inspects the server and picks a free port", async () => {
    const deps = await setup(nextPostgresFacts(), makeRequirements(), {
      interactive: true,
      runner: ownRunner(),
    });
    await runDesign(deps, { catalog: euCatalog() });
    await editPlan(deps, place("db", "home", { provider: "own" }));
    const host = new FakeHostServer(
      HostFactsSchema.parse({ ...freshFacts({ memoryGb: 2 }), udpPortsInUse: [51820] }),
    );
    const { asked, ask } = loginAsker();
    const result = await runDesign(deps, {
      catalog: euCatalog(),
      keys: testKeyMaker(),
      askServerLogin: ask,
      extraServers: { host },
    });
    expect(asked).toEqual(["home"]);
    expect(host.inspections).toBe(1);
    expect(result.plan.servers).toEqual([
      { name: "home", target: { provider: "own", mode: "vps-compose", arch: "amd64" } },
    ]);
    const record = await readServerAddresses(deps.paths);
    expect(record.ownServers?.home).toEqual({
      host: OWN_IPV4,
      port: 22,
      user: "root",
      agent: true,
      hostKey: ED25519_FINGERPRINT,
    });
    expect(record.servers?.home).toEqual({ ipv4: OWN_IPV4 });
    // Its address stays on this computer: never in the plan or the audit log.
    expect(await readFile(deps.paths.files.plan, "utf8")).not.toContain(OWN_IPV4);
    expect(JSON.stringify(deps.audit.entries)).not.toContain(OWN_IPV4);
    expect(deps.audit.entries).toContainEqual(
      expect.objectContaining({ action: "inspect host (read-only)", target: "own server home" }),
    );
    // 51820 is taken there, so the network listens on the next port.
    expect(result.plan.network?.members.find((m) => m.name === "home")?.port).toBe(51821);
    expect(result.lines).toEqual(
      expect.arrayContaining([
        "Server home: your own server (2 vCPU, 2 GB memory, Ubuntu 24.04.3 LTS), no server cost.",
        "Memory limits on server home: db 512 MB; the system 384 MB; 1.1 GB of 2.0 GB free.",
        "OpsCrew cannot estimate the delay of each query from the app to db on server home: it does not know your own server's location. `opscrew status` measures it once the servers are linked.",
      ]),
    );
    // The total is the app's server alone: the user already pays for theirs.
    expect(result.plan.cost.monthly).toEqual(result.chosen.cost.monthly);

    // The next design asks nothing and inspects the server again.
    const again = await runDesign(deps, {
      catalog: euCatalog(),
      askServerLogin: ask,
      extraServers: { host },
    });
    expect(asked).toEqual(["home"]);
    expect(host.inspections).toBe(2);
    expect(again.plan.network).toEqual(result.plan.network);
  });

  it("links the app's own server to a cloud server, on a port its inspection shows free", async () => {
    const requirements = makeRequirements({ provider: "own", region: undefined });
    const deps = await setup(nextPostgresFacts(), requirements, { runner: ownRunner() });
    await recordOwnServerAnswers(deps.paths, {
      host: OWN_IPV4,
      port: 22,
      user: "root",
      agent: true,
      reachable: true,
      serve: "dns-only",
    });
    const host = new FakeHostServer(
      HostFactsSchema.parse({
        ...freshFacts({ memoryGb: 8 }),
        udpPortsInUse: [51820],
        wireguardInterfaces: ["wg0"],
      }),
    );
    // What the CLI passes: the inspection of the app's server, with its network's facts.
    const ownServer = await inspectOwnServerForDesign(deps, {
      hostKey: ED25519_FINGERPRINT,
      services: { host },
    });
    expect(ownServer.network).toEqual({ udpPortsInUse: [51820], wireguardInterfaces: ["wg0"] });
    await runDesign(deps, { ownServer });
    await editPlan(deps, place("db", "db", { provider: "hetzner", location: "fsn1" }));
    const result = await runDesign(deps, { ownServer, keys: testKeyMaker() });
    expect(result.plan.network?.members.map((m) => [m.name, m.port])).toEqual([
      ["app", 51821],
      ["db", 51820],
    ]);
    expect(result.plan.servers?.[0]?.target).toMatchObject({
      provider: "hetzner",
      location: "fsn1",
    });
    expect(result.warnings).toContainEqual(expect.stringContaining("HCLOUD_TOKEN is not set"));
  });

  it("stops without a terminal to ask for the login in", async () => {
    const deps = await setup();
    await runDesign(deps, { catalog: euCatalog() });
    await editPlan(deps, place("db", "home", { provider: "own" }));
    const error = await runDesign(deps, { catalog: euCatalog() }).catch((e: unknown) => e);
    expect(error).toMatchObject({
      code: "PHASE_PRECONDITION",
      message:
        "Server home is your own, and OpsCrew does not know its address and SSH login on this computer. plan.yaml was not changed.",
    });
  });

  it("refuses a service on a server without a public address", async () => {
    const deps = await setup(nextPostgresFacts(), makeRequirements(), {
      interactive: true,
      runner: ownRunner(),
    });
    await runDesign(deps, { catalog: euCatalog() });
    await editPlan(deps, place("db", "home", { provider: "own" }));
    const lan = freshFacts({
      addresses: [{ interface: "eth0", family: "ipv4", address: LAN_IPV4, public: false }],
    });
    const before = await readFile(deps.paths.files.plan, "utf8");
    const error = await runDesign(deps, {
      catalog: euCatalog(),
      askServerLogin: loginAsker(LAN_IPV4).ask,
      extraServers: { host: new FakeHostServer(lan) },
    }).catch((e: unknown) => e);
    expect(error).toMatchObject({
      code: "PHASE_PRECONDITION",
      message:
        "Server home has no public IPv4 address OpsCrew can find, so it cannot run db: the deploys and OpsCrew's commands reach an extra server at its public address. plan.yaml was not changed.",
      hint: expect.stringContaining("Place db on a cloud server"),
    });
    expect(await readFile(deps.paths.files.plan, "utf8")).toBe(before);
  });

  it("refuses two servers that both lack a public address", async () => {
    const requirements = makeRequirements({
      provider: "own",
      region: undefined,
      dnsProvider: "cloudflare",
      domain: "shop.example.com",
    });
    const deps = await setup(nextPostgresFacts(), requirements, {
      interactive: true,
      runner: ownRunner(),
    });
    await recordOwnServerAnswers(deps.paths, {
      host: LAN_IPV4,
      port: 22,
      user: "root",
      agent: true,
      reachable: false,
      serve: "tunnel",
    });
    const ownServer = {
      facts: { arch: "amd64", vcpus: 4, memoryGb: 8, diskFreeGb: 100 },
      network: { udpPortsInUse: [], wireguardInterfaces: [] },
    } as const;
    await runDesign(deps, { ownServer });
    await editPlan(deps, place("db", "home", { provider: "own" }));
    const lan = freshFacts({
      addresses: [{ interface: "eth0", family: "ipv4", address: "192.168.1.30", public: false }],
    });
    const error = await runDesign(deps, {
      ownServer,
      askServerLogin: loginAsker("192.168.1.30").ask,
      extraServers: { host: new FakeHostServer(lan) },
    }).catch((e: unknown) => e);
    expect(error).toMatchObject({
      code: "PHASE_PRECONDITION",
      message:
        "Neither the app's server nor server home has a public IPv4 address OpsCrew can find, so the private network cannot link them: one of the two must be reachable. plan.yaml was not changed.",
    });
  });
});

/**
 * Two types in fsn1 alone, so the app's server stays in its location whatever its size: the moves
 * below never replace it.
 */
function fsn1Catalog(): MemoryCatalog {
  return new MemoryCatalog([
    offer({ id: "cx13", vcpus: 2, memoryGb: 4, diskGb: 20, price: 4.19, location: "fsn1" }),
    offer({ id: "cx33", vcpus: 4, memoryGb: 8, diskGb: 80, price: 8.49, location: "fsn1" }),
  ]);
}

/** A runner whose servers report the database's size over SSH. */
function sizedRunner(bytes: number): ScriptedRunner {
  return new ScriptedRunner((command, args) =>
    command === "ssh" && args.join(" ").includes("pg_database_size")
      ? { exitCode: 0, stdout: `${bytes}\n`, stderr: "" }
      : { exitCode: 0, stdout: "", stderr: "" },
  );
}

describe("moving a service of a deployed app", () => {
  it("moves Postgres with its data, showing the window from the database's size", async () => {
    const deps = await setup(nextPostgresFacts(), makeRequirements(), {
      runner: sizedRunner(50 * 1024 * 1024),
    });
    await runDesign(deps, { catalog: fsn1Catalog() });
    await deployed(deps, { db: "app" });
    await recordServerAddress(deps.paths, { ipv4: "203.0.113.10" });
    await mkdir(dirname(deps.paths.files.deployKey), { recursive: true });
    await writeFile(deps.paths.files.deployKey, "the deploy key");
    await editPlan(deps, place("db", "db"));
    const result = await runDesign(deps, { catalog: fsn1Catalog(), keys: testKeyMaker() });
    expect(result.plan.move).toEqual({
      service: "db",
      from: "app",
      to: "db",
      step: "started",
      copy: "dump",
    });
    expect(result.lines).toContain(
      "Moving db (PostgreSQL) from the app's server to server db needs a maintenance window of about 3 minutes for the database's 50.0 MB: the app stops, the data is copied, and the app starts against server db. Any failure starts the app again on the old copy, which stays, stopped, on the app's server until `opscrew provision --finish-move`.",
    );
    const ssh = (deps.runner as ScriptedRunner).calls.find((call) => call.command === "ssh");
    expect(ssh?.args).toContain("deploy@203.0.113.10");

    // The move in progress is kept; another service can't move until it is finished.
    const again = await runDesign(deps, { catalog: fsn1Catalog() });
    expect(again.plan.move).toEqual(result.plan.move);
  });

  it("says when the database's size cannot be read, and moves anyway", async () => {
    const deps = await setup();
    await runDesign(deps, { catalog: fsn1Catalog() });
    // Deployed before placement was recorded: everything runs on the app's server.
    await deployed(deps, undefined);
    await editPlan(deps, place("db", "db"));
    const result = await runDesign(deps, { catalog: fsn1Catalog(), keys: testKeyMaker() });
    expect(result.plan.move).toMatchObject({ from: "app", to: "db", copy: "dump" });
    expect(result.lines).toContainEqual(
      expect.stringContaining(
        "OpsCrew could not read the database's size (OpsCrew does not know the address of the app's server (app) on this computer), so `opscrew provision` measures it",
      ),
    );
  });

  it("starts Valkey empty with a warning about queued jobs", async () => {
    const facts = nextPostgresFacts({
      services: [
        { kind: "postgres", evidence: ["dependency:pg"] },
        { kind: "redis", evidence: ["dependency:ioredis"] },
      ],
    });
    const deps = await setup(facts);
    await runDesign(deps, { catalog: euCatalog() });
    await deployed(deps, { db: "app", cache: "app" });
    await editPlan(deps, place("cache", "cache"));
    const result = await runDesign(deps, { catalog: euCatalog(), keys: testKeyMaker() });
    expect(result.plan.move).toEqual({
      service: "cache",
      from: "app",
      to: "cache",
      step: "started",
      copy: "empty",
    });
    expect(result.warnings).toContain(
      "cache (Valkey) starts empty on server cache: what it holds on the app's server is not copied, so jobs waiting in it are lost. Let the queue drain before `opscrew provision`.",
    );

    // A second move while this one is in progress is refused.
    await editPlan(deps, place("db", "cache"));
    const error = await runDesign(deps, { catalog: euCatalog() }).catch((e: unknown) => e);
    expect(error).toMatchObject({
      code: "PHASE_PRECONDITION",
      message:
        "cache is moving from the app's server to server cache, and OpsCrew moves one service at a time. plan.yaml was not changed.",
    });
  });

  it("refuses moving another kind's data on a live app until 022, and two moves at once", async () => {
    const facts = makeFacts({
      services: [
        { kind: "mongodb", evidence: ["dependency:mongodb"] },
        { kind: "postgres", evidence: ["dependency:pg"] },
      ],
    });
    const deps = await setup(facts);
    const first = await runDesign(deps, { catalog: euCatalog() });
    const [mongo, db] = ["mongodb", "postgres"].map(
      (kind) => first.plan.services.find((s) => s.kind === kind)?.name ?? "",
    );
    await deployed(deps, Object.fromEntries(first.plan.services.map((s) => [s.name, "app"])));
    const before = await readFile(deps.paths.files.plan, "utf8");
    await editPlan(deps, place(mongo ?? "", "data"));
    const refused = await runDesign(deps, { catalog: euCatalog() }).catch((e: unknown) => e);
    expect(refused).toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("Moving the others comes with retargeting anywhere"),
    });
    await writeFile(deps.paths.files.plan, before);
    await editPlan(deps, (raw) => {
      place(db ?? "", "data")(raw);
      const entry = raw.services.find((s) => s.name === mongo);
      if (entry !== undefined) entry.server = "data";
    });
    const both = await runDesign(deps, { catalog: euCatalog() }).catch((e: unknown) => e);
    expect(both).toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("at once, and OpsCrew moves one service at a time"),
    });
  });

  it("places any service anywhere on an app that was never deployed", async () => {
    const facts = makeFacts({ services: [{ kind: "mongodb", evidence: ["dependency:mongodb"] }] });
    const deps = await setup(facts);
    const first = await runDesign(deps, { catalog: euCatalog() });
    await editPlan(deps, place(first.plan.services[0]?.name ?? "", "data"));
    const result = await runDesign(deps, { catalog: euCatalog(), keys: testKeyMaker() });
    expect(result.plan.move).toBeUndefined();
    expect(result.plan.servers?.map((s) => s.name)).toEqual(["data"]);
  });

  it("moves Postgres back to the app's server, keeping its server until the move is finished", async () => {
    const deps = await setup();
    await runDesign(deps, { catalog: fsn1Catalog() });
    await editPlan(deps, place("db", "db"));
    const keys = testKeyMaker();
    const split = await runDesign(deps, { catalog: fsn1Catalog(), keys });
    await deployed(deps, { db: "db" });
    const before = await readFile(deps.paths.files.plan, "utf8");

    // Removing the server while it still holds the data is refused, with or without the network.
    for (const network of [true, false]) {
      await editPlan(deps, (raw) => {
        delete raw.servers;
        if (!network) delete raw.network;
        for (const service of raw.services) delete service.server;
      });
      const error = await runDesign(deps, { catalog: fsn1Catalog() }).catch((e: unknown) => e);
      expect(error).toMatchObject({
        code: "PHASE_PRECONDITION",
        message:
          "Server db still holds db's data, which moves away from it, so it must stay in servers until the move is finished. plan.yaml was not changed.",
      });
      await writeFile(deps.paths.files.plan, before);
    }

    // Kept in servers, it holds the old copy and runs nothing else; it is still priced.
    await editPlan(deps, (raw) => {
      for (const service of raw.services) delete service.server;
    });
    const back = await runDesign(deps, { catalog: fsn1Catalog(), keys });
    expect(back.plan.move).toMatchObject({ service: "db", from: "db", to: "app", copy: "dump" });
    expect(back.plan.servers).toEqual(split.plan.servers);
    expect(back.plan.network?.members).toEqual(split.plan.network?.members);
    // The app's server holds Postgres again, so it grows; server db is still billed.
    expect(back.plan.target).toMatchObject({ serverType: "cx33" });
    expect(back.plan.cost.breakdown.at(-1)).toEqual(split.plan.cost.breakdown.at(-1));
    expect(back.warnings).toContainEqual(
      expect.stringContaining("changes the server type from cx13 to cx33"),
    );
    expect(back.lines).toContainEqual(
      expect.stringContaining("Moving db (PostgreSQL) from server db to the app's server"),
    );
    expect(back.lines.join("\n")).not.toContain("Each query from the app to db");
  });
});

/** An app with Postgres (`db`) and Redis (`cache`), designed once with every service at home. */
async function dbAndCache(catalog: () => MemoryCatalog = euCatalog) {
  const facts = nextPostgresFacts({
    services: [
      { kind: "postgres", evidence: ["dependency:pg"] },
      { kind: "redis", evidence: ["dependency:ioredis"] },
    ],
  });
  const deps = await setup(
    facts,
    makeRequirements({ budgetMonthly: { amount: 100, currency: "EUR" } }),
  );
  await runDesign(deps, { catalog: catalog() });
  return deps;
}

/** Writes the infrastructure root's tfvars as provision last rendered them. */
async function renderedTfvars(deps: TestPhaseDeps, values: Record<string, unknown>) {
  const plan = await readArtifact("plan", deps.paths.files.plan);
  const dir = join(deps.paths.root, plan.infra.dir);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "terraform.tfvars.json"), JSON.stringify(values));
}

describe("an extra server's type", () => {
  it("refuses a type that no longer holds its services, naming one that does", async () => {
    const deps = await dbAndCache();
    await editPlan(deps, place("db", "data", { location: "fsn1", serverType: "cx13" }));
    await runDesign(deps, { catalog: euCatalog(), keys: testKeyMaker() });
    // A second service, bigger, on the same server.
    await editPlan(deps, (raw) => {
      const cache = raw.services.find((s) => s.name === "cache");
      if (cache !== undefined) Object.assign(cache, { server: "data", memoryMb: 4096 });
    });
    const before = await readFile(deps.paths.files.plan, "utf8");
    const error = await runDesign(deps, { catalog: euCatalog() }).catch((e: unknown) => e);
    expect(error).toMatchObject({
      code: "INVALID_INPUT",
      message:
        "Server data is a cx13 (2 vCPU, 4 GB memory), but db and cache on it need 4.9 GB of memory with the system's share. plan.yaml was not changed.",
      hint: "Choose a bigger type for server data, such as cx33, or leave serverType out so OpsCrew sizes the server for its services, then run `opscrew design` again.",
    });
    expect(await readFile(deps.paths.files.plan, "utf8")).toBe(before);
  });

  it("warns when its services leave little of its memory free", async () => {
    const deps = await dbAndCache();
    await editPlan(deps, (raw) => {
      place("db", "data", { location: "fsn1", serverType: "cx13" })(raw);
      const db = raw.services.find((s) => s.name === "db");
      if (db !== undefined) db.memoryMb = 3200;
    });
    const result = await runDesign(deps, { catalog: euCatalog(), keys: testKeyMaker() });
    expect(result.warnings).toContain(
      "Server data (cx13) keeps only 14% of its memory free after its services' memory limits and the system, so a service that grows can make the server run out of memory. Choose a bigger type for it or lower a memory limit in opscrew/plan.yaml.",
    );
  });
});

describe("a deployed extra server that changes", () => {
  it("warns of a resize and a replace, from the location and type provision last rendered", async () => {
    const deps = await dbAndCache(fsn1Catalog);
    await editPlan(deps, place("cache", "data"));
    const split = await runDesign(deps, { catalog: fsn1Catalog(), keys: testKeyMaker() });
    expect(split.plan.servers?.[0]?.target).toMatchObject({ location: "fsn1", serverType: "cx13" });
    await deployed(deps, { db: "app", cache: "data" });
    await renderedTfvars(deps, { data_location: "fsn1", data_server_type: "cx13" });
    const same = await runDesign(deps, { catalog: fsn1Catalog() });
    expect(same.warnings.join("\n")).not.toMatch(/server data/i);

    await editPlan(deps, (raw) => {
      const [server] = raw.servers as { target: Record<string, unknown> }[];
      if (server !== undefined) server.target = { location: "fsn1", serverType: "cx33" };
    });
    const resized = await runDesign(deps, { catalog: fsn1Catalog() });
    expect(resized.warnings).toContain(
      "The plan changes server data's type from cx13 to cx33, so the next `opscrew provision` will resize it. Its services are offline while it restarts.",
    );

    await editPlan(deps, (raw) => {
      const [server] = raw.servers as { target: Record<string, unknown> }[];
      if (server !== undefined) server.target = { location: "hel1", serverType: "cx11" };
    });
    const replaced = await runDesign(deps, { catalog: euCatalog() });
    expect(replaced.warnings).toContain(
      "Server data already runs in fsn1 (cx13). The plan puts it in hel1 (cx11), so the next `opscrew provision` will replace it: it creates a new one and deletes the old one together with the data on it. Back up its data first, or set its location back to fsn1 (servers[].target.location) to keep the server.",
    );
  });

  it("refuses a move in the same design that replaces a server it touches", async () => {
    // The destination: server data moves to another location while db moves onto it.
    const deps = await dbAndCache(fsn1Catalog);
    await editPlan(deps, place("cache", "data"));
    await runDesign(deps, { catalog: fsn1Catalog(), keys: testKeyMaker() });
    await deployed(deps, { db: "app", cache: "data" });
    await renderedTfvars(deps, { data_location: "nbg1", data_server_type: "cx23" });
    await editPlan(deps, (raw) => {
      const db = raw.services.find((s) => s.name === "db");
      if (db !== undefined) db.server = "data";
    });
    const error = await runDesign(deps, { catalog: fsn1Catalog() }).catch((e: unknown) => e);
    expect(error).toMatchObject({
      code: "PHASE_PRECONDITION",
      message:
        "db moves from the app's server to server data, and the next `opscrew provision` would also replace server data (another location or provider). OpsCrew does one at a time. plan.yaml was not changed.",
      hint: expect.stringContaining("servers[].target.location as it was"),
    });

    // The app's server: when nothing is available where it runs, the options replace it.
    const app = await setup();
    // Designed where only nbg1 offers types, so the server runs in nbg1.
    await runDesign(app, {
      catalog: new MemoryCatalog(euCatalog().offers.filter((o) => o.location === "nbg1")),
    });
    await deployed(app, { db: "app" });
    await editPlan(app, place("db", "db"));
    const elsewhere = new MemoryCatalog(euCatalog().offers.filter((o) => o.location === "fsn1"));
    const moved = await runDesign(app, { catalog: elsewhere }).catch((e: unknown) => e);
    expect(moved).toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("would also replace the app's server"),
      hint: expect.stringContaining("`opscrew design --option <id>`"),
    });
    // Design keeps the server where it runs, though a cheaper type is available only in fsn1,
    // and the move goes ahead.
    const kept = await runDesign(app, { catalog: euCatalog(), keys: testKeyMaker() });
    expect(kept.plan.target).toMatchObject({ location: "nbg1" });
    expect(kept.plan.move).toMatchObject({ service: "db", from: "app", to: "db" });
  });
});

describe("a deployed server's disk", () => {
  it("keeps the app server's type when a move away leaves it a smaller one, priced as it is", async () => {
    const deps = await setup(nextPostgresFacts(), makeRequirements(), {
      runner: sizedRunner(50 * 1024 * 1024),
    });
    const first = await runDesign(deps, { catalog: fsn1Catalog() });
    expect(first.plan.target).toMatchObject({ location: "fsn1", serverType: "cx33" });
    await deployed(deps, { db: "app" });
    await recordServerAddress(deps.paths, { ipv4: "203.0.113.10" });
    await editPlan(deps, place("db", "data"));
    const result = await runDesign(deps, { catalog: fsn1Catalog(), keys: testKeyMaker() });

    // Without Postgres a cx13 would do, but its disk is smaller than the cx33's.
    expect(result.plan.target).toMatchObject({ location: "fsn1", serverType: "cx33" });
    expect(result.chosen).toMatchObject({
      id: "hetzner-single-cx33-fsn1",
      target: { serverType: "cx33", diskGb: 80 },
    });
    expect(result.chosen.cost).toEqual(first.chosen.cost);
    expect(result.plan.cost.breakdown[0]).toEqual(first.plan.cost.breakdown[0]);
    const kept =
      "Server app could use cx13 now, but OpsCrew keeps cx33: Hetzner Cloud can't make a server's disk smaller.";
    expect(result.chosen.tradeoffs).toContain(kept);
    expect(result.warnings).toContain(kept);
    expect(result.warnings.join("\n")).not.toMatch(/resize/);
    // The new server is sized for Postgres alone.
    expect(result.plan.servers?.[0]?.target).toMatchObject({ serverType: "cx13" });
    expect(result.plan.move).toMatchObject({ service: "db", from: "app", to: "data" });
  });

  it("keeps an extra server's type when design would size it smaller", async () => {
    const deps = await dbAndCache(fsn1Catalog);
    await editPlan(deps, place("cache", "data", { location: "fsn1", serverType: "cx33" }));
    await runDesign(deps, { catalog: fsn1Catalog(), keys: testKeyMaker() });
    await deployed(deps, { db: "app", cache: "data" });
    await renderedTfvars(deps, { data_location: "fsn1", data_server_type: "cx33" });
    // The user leaves its type out, so design sizes it for cache alone.
    await editPlan(deps, (raw) => {
      const [server] = raw.servers as { target: Record<string, unknown> }[];
      if (server !== undefined) delete server.target.serverType;
    });
    const result = await runDesign(deps, { catalog: fsn1Catalog() });
    expect(result.plan.servers?.[0]?.target).toMatchObject({
      location: "fsn1",
      serverType: "cx33",
    });
    expect(result.warnings).toContain(
      "Server data could use cx13 now, but OpsCrew keeps cx33: Hetzner Cloud can't make a server's disk smaller.",
    );
    expect(result.warnings.join("\n")).not.toMatch(/resize/);
    expect(result.plan.cost.breakdown.at(-1)?.item).toMatch(/^Server data \(cx33 in fsn1\)/);
  });
});

describe("the network follows the servers", () => {
  it("drops a server's member when the server leaves the plan, and keeps the others' keys", async () => {
    const facts = nextPostgresFacts({
      services: [
        { kind: "postgres", evidence: ["dependency:pg"] },
        { kind: "redis", evidence: ["dependency:ioredis"] },
      ],
    });
    const deps = await setup(facts);
    await runDesign(deps, { catalog: euCatalog() });
    await editPlan(deps, (raw) => {
      place("db", "db")(raw);
      place("cache", "cache")(raw);
    });
    const keys = testKeyMaker();
    const both = await runDesign(deps, { catalog: euCatalog(), keys });
    expect(both.plan.network?.members.map((m) => m.name)).toEqual(["app", "db", "cache"]);
    await editPlan(deps, (raw) => {
      raw.servers = (raw.servers as { name: string }[]).filter((s) => s.name !== "cache");
      for (const service of raw.services) if (service.name === "cache") delete service.server;
    });
    const one = await runDesign(deps, { catalog: euCatalog(), keys });
    expect(one.plan.network?.members).toEqual(both.plan.network?.members.slice(0, 2));
    expect(keys.made).toHaveLength(3);
  });
});

describe("reading plan.yaml's placement", () => {
  it("stops on a placement field that is not valid, naming it, and keeps the plan", async () => {
    const { deps } = await placedDb();
    await editPlan(deps, (raw) => {
      raw.servers = [{ name: "Db" }];
      const entry = raw.services[0];
      if (entry !== undefined) entry.server = "app";
    });
    const before = await readFile(deps.paths.files.plan, "utf8");
    const error = await runDesign(deps, { catalog: euCatalog() }).catch((e: unknown) => e);
    expect(error).toMatchObject({
      code: "INVALID_INPUT",
      message: expect.stringMatching(
        /^opscrew\/plan\.yaml places services in a way OpsCrew cannot read: services\.0\.server .+; servers\.0\.name .+\. Nothing was written\.$/,
      ),
    });
    expect(await readFile(deps.paths.files.plan, "utf8")).toBe(before);
  });

  it("writes a new plan, as before, when the rest of the file is not valid", async () => {
    const { deps } = await placedDb();
    await editPlan(deps, (raw) => {
      raw.app = "not an app";
    });
    const result = await runDesign(deps, { catalog: euCatalog() });
    expect(result.warnings).toContainEqual(
      expect.stringContaining("The existing opscrew/plan.yaml could not be read"),
    );
    expect(result.plan.servers).toBeUndefined();
  });
});

describe("self-hosted monitoring across a re-design", () => {
  /** euCatalog with 1 GB and 2 GB types: the stack, Alloy and the system fit the 2 GB one. */
  function smallCatalog(): MemoryCatalog {
    const small = (location: string) => [
      offer({ id: "cx11", vcpus: 1, memoryGb: 1, diskGb: 20, price: 2.49, location }),
      offer({ id: "cx21", vcpus: 1, memoryGb: 2, diskGb: 30, price: 3.29, location }),
    ];
    return new MemoryCatalog([...euCatalog().offers, ...small("nbg1"), ...small("fsn1")]);
  }

  /** Monitoring on a server `monitoring` with `target`, as plan.yaml says it. */
  function monitored(target: Record<string, unknown> = { backups: false }) {
    return (raw: Record<string, unknown>) => {
      raw.servers = [
        ...((raw.servers as unknown[] | undefined) ?? []),
        { name: "monitoring", target },
      ];
      raw.observability = {
        ...(raw.observability as Record<string, unknown> | undefined),
        monitoring: {
          enabled: true,
          where: { kind: "server", server: "monitoring" },
          versions: MONITORING_VERSIONS,
          retention: { metricsDays: 15, logsDays: 7, metricsMaxGb: 23 },
        },
      };
    };
  }

  it("keeps the settings and the server, sized for the stack, and the deployment record", async () => {
    const deps = await setup();
    await runDesign(deps, { catalog: smallCatalog() });
    await deployed(deps, undefined);
    await editPlan(deps, monitored());
    const result = await runDesign(deps, { catalog: smallCatalog(), keys: testKeyMaker() });
    const { plan } = result;
    // No service runs on it: 384 MB would fit the 1 GB type, the stack's 1,376 MB need the 2 GB.
    expect(plan.servers).toEqual([
      {
        name: "monitoring",
        target: {
          provider: "hetzner",
          mode: "vps-compose",
          location: (plan.target as { location: string }).location,
          serverType: "cx21",
          image: "ubuntu-24.04",
          backups: false,
        },
      },
    ]);
    expect(plan.observability?.monitoring).toMatchObject({
      enabled: true,
      where: { kind: "server", server: "monitoring" },
      retention: { metricsDays: 15, logsDays: 7, metricsMaxGb: 23 },
    });
    expect(plan.network?.members.map((m) => m.name)).toEqual(["app", "monitoring"]);
    expect(plan.deployment.lastApplyAt).toBe("2026-10-11T12:30:00.000Z");
    expect(result.lines).toContainEqual(
      expect.stringMatching(
        /^Memory limits on server monitoring: Grafana Alloy 288 MB \(€[\d.]+\/month\), Prometheus 192 MB \(€[\d.]+\/month\), Loki 384 MB \(€[\d.]+\/month\), Grafana 416 MB \(€[\d.]+\/month\), the monitoring front 96 MB \(€[\d.]+\/month\); the system 384 MB; 0\.3 GB of 2\.0 GB free\.$/,
      ),
    );

    // The next design reads the whole plan, monitoring included, and keeps it as it is.
    const again = await runDesign(deps, { catalog: smallCatalog(), keys: testKeyMaker() });
    expect(again.plan.servers).toEqual(plan.servers);
    expect(again.plan.network).toEqual(plan.network);
    expect(again.plan.observability).toEqual(plan.observability);
    expect(again.plan.deployment).toEqual(plan.deployment);
    expect(again.warnings.join("\n")).not.toContain("could not be read");
  });

  it("sizes the app's server for the stack when it runs there", async () => {
    const deps = await setup();
    await runDesign(deps, { catalog: smallCatalog() });
    await editPlan(deps, (raw) => {
      (raw.app as Record<string, unknown>).memoryMb = 6144;
    });
    // The app's 6,144 MB, db's 512, the edge's 128 and the system's 384 fit an 8 GB type.
    const types = (result: { options: { target: { serverType?: string } }[] }) =>
      result.options.map((option) => option.target.serverType);
    const without = await runDesign(deps, { catalog: smallCatalog() });
    expect(without.plan.target).toMatchObject({ serverType: "cx33" });
    await editPlan(deps, (raw) => {
      raw.observability = {
        ...(raw.observability as Record<string, unknown> | undefined),
        monitoring: {
          enabled: true,
          where: { kind: "app" },
          versions: MONITORING_VERSIONS,
          retention: { metricsDays: 15, logsDays: 7, metricsMaxGb: 23 },
        },
      };
    });
    // With Alloy's 288 MB and the stack's 1,088 it is 8,544 MB: no 8 GB type is offered.
    const result = await runDesign(deps, { catalog: smallCatalog() });
    expect(types(result)).not.toContain("cx33");
    expect(result.options.every((option) => option.target.memoryGb >= 16)).toBe(true);
    expect(result.plan.target).toMatchObject({ serverType: "cx43" });
    expect(result.chosen.summary).toContain("Grafana Alloy 288 MB");
    expect(result.plan.observability?.monitoring?.where).toEqual({ kind: "app" });
    expect(result.plan.servers).toBeUndefined();
  });

  it("refuses a service placed on the monitoring server, and keeps the plan", async () => {
    const deps = await setup();
    await runDesign(deps, { catalog: smallCatalog() });
    await editPlan(deps, monitored());
    await runDesign(deps, { catalog: smallCatalog() });
    await editPlan(deps, (raw) => {
      const db = raw.services.find((s) => s.name === "db");
      if (db !== undefined) db.server = "monitoring";
    });
    const before = await readFile(deps.paths.files.plan, "utf8");
    const error = await runDesign(deps, { catalog: smallCatalog() }).catch((e: unknown) => e);
    expect(error).toMatchObject({
      code: "INVALID_INPUT",
      message:
        "OpsCrew cannot place db on server monitoring: it holds only the monitoring stack. plan.yaml was not changed.",
    });
    expect(await readFile(deps.paths.files.plan, "utf8")).toBe(before);
  });

  it("checks one of the user's own servers as the monitoring server against Alloy and the stack", async () => {
    const deps = await setup(nextPostgresFacts(), makeRequirements(), {
      interactive: true,
      runner: ownRunner(),
    });
    await runDesign(deps, { catalog: euCatalog() });
    await editPlan(deps, monitored({ provider: "own" }));
    const { ask } = loginAsker();
    // 1 GB: after the system's 384 MB, the stack and Alloy's 1,376 MB don't fit.
    const small = new FakeHostServer(HostFactsSchema.parse(freshFacts({ memoryGb: 1 })));
    const error = await runDesign(deps, {
      catalog: euCatalog(),
      keys: testKeyMaker(),
      askServerLogin: ask,
      extraServers: { host: small },
    }).catch((e: unknown) => e);
    expect(error).toMatchObject({
      message:
        "Server monitoring has 1024 MB of memory. After 384 MB for the system, 640 MB are left, and this app's services there have 1376 MB of memory limits. plan.yaml was not changed.",
    });
    const fits = new FakeHostServer(HostFactsSchema.parse(freshFacts({ memoryGb: 2 })));
    const result = await runDesign(deps, {
      catalog: euCatalog(),
      keys: testKeyMaker(),
      askServerLogin: ask,
      extraServers: { host: fits },
    });
    expect(result.plan.servers).toEqual([
      { name: "monitoring", target: { provider: "own", mode: "vps-compose", arch: "amd64" } },
    ]);
    expect(result.lines).toContain(
      "Memory limits on server monitoring: Grafana Alloy 288 MB, Prometheus 192 MB, Loki 384 MB, Grafana 416 MB, the monitoring front 96 MB; the system 384 MB; 0.3 GB of 2.0 GB free.",
    );
  });
});

/** Adds the server `server` (written as `target`; none: defaults) as `db`'s standby. */
function standby(server: string, target?: Record<string, unknown>) {
  return (raw: Record<string, unknown> & { services: Record<string, unknown>[] }) => {
    const servers = (raw.servers as unknown[] | undefined) ?? [];
    raw.servers = [...servers, { name: server, ...(target === undefined ? {} : { target }) }];
    const entry = raw.services.find((s) => s.name === "db");
    if (entry === undefined) throw new Error("no service db");
    entry.replica = { server };
  };
}

describe("design with a database replica (057)", () => {
  it("sizes the standby's server like any extra server, for the database, and links it", async () => {
    const { deps } = await placedDb();
    await editPlan(deps, standby("standby"));
    const keys = testKeyMaker();
    const result = await runDesign(deps, { catalog: euCatalog(), keys });
    const { plan } = result;

    expect(plan.servers?.map((s) => [s.name, s.target])).toEqual([
      [
        "db",
        expect.objectContaining({ provider: "hetzner", location: "fsn1", serverType: "cx13" }),
      ],
      [
        "standby",
        expect.objectContaining({ provider: "hetzner", location: "fsn1", serverType: "cx13" }),
      ],
    ]);
    expect(plan.services.map((s) => [s.name, s.server, s.replica])).toEqual([
      ["db", "db", { server: "standby" }],
    ]);
    expect(plan.network?.members.map((m) => m.name)).toEqual(["app", "db", "standby"]);
    expect(result.lines).toEqual(
      expect.arrayContaining([
        "Server standby: Hetzner cx13 in Falkenstein (fsn1), 2 vCPU and 4 GB memory, €4.69/month (estimate as of 2026-09-01).",
        "Memory limits on server standby: db 512 MB (€0.59/month); the system 384 MB; 3.1 GB of 4.0 GB free.",
        "Monthly total for the app's 3 servers: €14.07 (estimate as of 2026-09-01).",
      ]),
    );
    // The app sends its queries to the primary; a same-provider standby needs no traffic note.
    expect(result.lines.join("\n")).not.toContain("on server standby waits");
    expect(result.lines.join("\n")).not.toContain("replication traffic");

    // Designed again, the plan stays as it is, its replica included.
    const again = await createTestPhaseDeps({ root: deps.paths.root, env: deps.env });
    const kept = await runDesign(again, { catalog: euCatalog(), keys });
    expect(kept.plan).toEqual(plan);
    expect(again.reporter.text()).toContain("opscrew/plan.yaml is up to date");
  });

  it("counts the pooler's 32 MB beside the standby", async () => {
    /** The standby's type for a `db` of 3700 MB, with or without the pooler. */
    const standbyType = async (pooler: boolean) => {
      const { deps } = await placedDb();
      await editPlan(deps, (raw) => {
        standby("standby")(raw);
        const db = raw.services[0] as { memoryMb: number; options: Record<string, unknown> };
        db.memoryMb = 3700;
        db.options = { logins: "separate", ...(pooler ? { pooler: "pgbouncer" } : {}) };
      });
      const { plan } = await runDesign(deps, { catalog: euCatalog(), keys: testKeyMaker() });
      return plan.servers?.find((s) => s.name === "standby")?.target;
    };
    // 3700 MB and the system's 384 MB fit 4 GB; with the pooler's 32 MB they don't.
    expect(await standbyType(false)).toMatchObject({ serverType: "cx13" });
    expect(await standbyType(true)).toMatchObject({ serverType: "cx33" });
  });

  it("says the replication traffic leaves the primary's provider for a standby at another", async () => {
    const { deps } = await placedDb();
    await editPlan(deps, standby("standby", { provider: "digitalocean" }));
    const result = await runDesign(deps, { catalog: euCatalog(), keys: testKeyMaker() });
    expect(result.plan.servers?.find((s) => s.name === "standby")?.target).toMatchObject({
      provider: "digitalocean",
      location: "fra1",
    });
    expect(result.lines).toContain(
      "The standby of db on server standby is at DigitalOcean, and db on server db at Hetzner: the replication traffic leaves Hetzner, and `opscrew provision` shows how much it moves (db's size and its daily changes).",
    );
  });

  it("keeps the replica of a database on the app's server", async () => {
    const deps = await setup();
    await runDesign(deps, { catalog: euCatalog() });
    await editPlan(deps, standby("standby"));
    const result = await runDesign(deps, { catalog: euCatalog(), keys: testKeyMaker() });
    expect(result.plan.services.map((s) => [s.name, s.server, s.replica])).toEqual([
      ["db", undefined, { server: "standby" }],
    ]);
    // The standby's server takes the app server's provider and location.
    expect(result.plan.target).toMatchObject({ provider: "hetzner", location: "fsn1" });
    expect(result.plan.servers).toEqual([
      {
        name: "standby",
        target: expect.objectContaining({
          provider: "hetzner",
          location: "fsn1",
          serverType: "cx13",
        }),
      },
    ]);
    expect(result.plan.network?.members.map((m) => m.name)).toEqual(["app", "standby"]);
    expect(result.lines).toContain(
      "Memory limits on server standby: db 512 MB (€0.59/month); the system 384 MB; 3.1 GB of 4.0 GB free.",
    );
  });
});

describe("placementEstimate", () => {
  it("prices one service on one server and estimates its delay", async () => {
    const deps = await setup();
    const { plan } = await runDesign(deps, { catalog: euCatalog() });
    const estimate = await placementEstimate({
      plan,
      service: "db",
      server: { provider: "hetzner", location: "hel1" },
      catalog: euCatalog(),
    });
    expect(estimate.server).toMatchObject({ serverType: "cx11", vcpus: 1, memoryGb: 2 });
    expect(estimate.server?.cost.monthly).toEqual({ amount: 1.5, currency: "EUR" });
    expect(estimate.total).toEqual({
      amount: Math.round((plan.cost.monthly.amount + 1.5) * 100) / 100,
      currency: "EUR",
    });
    expect(estimate.delay.estimate?.roundTripMs).toBeGreaterThan(27);
    expect(estimate.delay.warning).toBeDefined();

    const own = await placementEstimate({ plan, service: "db", server: { provider: "own" } });
    expect(own).toEqual({
      total: plan.cost.monthly,
      delay: {
        text: expect.stringContaining("`opscrew status` measures it"),
      },
    });
    await expect(
      placementEstimate({ plan, service: "nope", server: { provider: "own" } }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT", hint: "Use one of: db." });
  });
});

describe("the storage server (076)", () => {
  /** 1 and 2 GB types in fsn1, and a 4 GB one for the app's server. */
  const storageCatalog = () =>
    new MemoryCatalog([
      offer({ id: "s-1", vcpus: 1, memoryGb: 1, diskGb: 20, price: 2, location: "fsn1" }),
      offer({ id: "s-2", vcpus: 1, memoryGb: 2, diskGb: 40, price: 3.5, location: "fsn1" }),
      offer({ id: "cx33", vcpus: 2, memoryGb: 4, diskGb: 80, price: 4.19, location: "fsn1" }),
    ]);

  /** The first design with a domain on Cloudflare, then `storage` on server files in plan.yaml. */
  async function withStorage(storage: Record<string, unknown>, budget = 100) {
    const deps = await setup(
      nextPostgresFacts(),
      makeRequirements({
        dnsProvider: "cloudflare",
        domain: "shop.example.com",
        budgetMonthly: { amount: budget, currency: "EUR" },
      }),
    );
    await runDesign(deps, { catalog: storageCatalog() });
    await editPlan(deps, (raw) => {
      raw.servers = [{ name: "files", storage }];
    });
    return deps;
  }

  it("reads it from plan.yaml, sizes it for its edge from 2 GB, names it and prices its volume", async () => {
    const deps = await withStorage({ kind: "sftp-links", volumeGb: 50 });
    const keys = testKeyMaker();
    const { plan, lines } = await runDesign(deps, { catalog: storageCatalog(), keys });
    expect(plan.servers).toEqual([
      {
        name: "files",
        target: {
          provider: "hetzner",
          mode: "vps-compose",
          location: "fsn1",
          serverType: "s-2",
          image: "ubuntu-24.04",
          backups: false,
        },
        storage: { kind: "sftp-links", hostname: "storage.shop.example.com", volumeGb: 50 },
      },
    ]);
    expect(plan.cost.breakdown.slice(-2)).toEqual([
      {
        item: "Server files (s-2 in fsn1), with its IPv4 address",
        provider: "hetzner",
        monthly: { amount: 4, currency: "EUR" },
      },
      {
        item: "Server files (storage volume, 50 GB)",
        provider: "hetzner",
        monthly: { amount: 2.2, currency: "EUR" },
      },
    ]);
    expect(lines).toEqual(
      expect.arrayContaining([
        "Memory limits on server files: the storage edge's Caddy 64 MB (€0.13/month), the link verifier 64 MB (€0.13/month); the system 384 MB; 1.5 GB of 2.0 GB free.",
        "Server files: storage volume, 50 GB, €2.20/month (€0.044 per GB, estimate as of 2026-11-11), billed by the hour, and billed while detached.",
        "Each release keeps a full copy of the files on server files's volume: with the last 3 kept, the files can use about 9 GB of its 50 GB.",
      ]),
    );
    // A later design keeps it as written.
    const again = await runDesign(deps, { catalog: storageCatalog(), keys });
    expect(again.plan.servers).toEqual(plan.servers);
    expect(deps.reporter.text()).toContain("opscrew/plan.yaml is up to date");
  });

  it("counts the volume in the budget", async () => {
    // The two servers (€8.00) fit a €10 budget; with the €2.20 volume they don't.
    const deps = await withStorage({ kind: "sftp-links", volumeGb: 50 }, 10);
    const { plan, warnings } = await runDesign(deps, {
      catalog: storageCatalog(),
      keys: testKeyMaker(),
    });
    expect(plan.cost.monthly.amount).toBe(10.2);
    expect(warnings).toContainEqual(
      expect.stringMatching(
        /^The app's 2 servers cost €\d+\.\d\d\/month together, over your budget of €10\.00\/month\./,
      ),
    );
  });

  it("refuses, before any change, what the recorded storage server can't do", async () => {
    const deps = await withStorage({ kind: "sftp-links", volumeGb: 50 });
    await runDesign(deps, { catalog: storageCatalog(), keys: testKeyMaker() });
    const before = await readFile(deps.paths.files.plan, "utf8");
    const refused = async (message: RegExp) => {
      await expect(runDesign(deps, { catalog: storageCatalog() })).rejects.toMatchObject({
        code: "INVALID_INPUT",
        message: expect.stringMatching(message),
      });
      expect(await readFile(deps.paths.files.plan, "utf8")).toBe(before);
    };
    // The kind and provider from provision's record, as soon as it is there.
    await mkdir(deps.paths.stateDir, { recursive: true });
    const record = (
      kind: string,
      provider: string,
      extra?: { location?: string; volumeGb?: number },
    ) =>
      writeFile(
        storageServersFile(deps.paths),
        JSON.stringify({ version: 1, servers: { files: { kind, provider, ...extra } } }),
      );
    await record("s3", "hetzner");
    await refused(
      /^Server files keeps the app's files as "s3", and opscrew\/plan.yaml makes it "sftp-links"/,
    );
    await record("sftp-links", "digitalocean");
    await refused(
      /^Server files keeps the app's files on DigitalOcean, and opscrew\/plan.yaml moves it to Hetzner Cloud/,
    );
    // The location and size from .opscrew/storage-servers.json, once applied.
    await deployed(deps, undefined);
    const applied = await readFile(deps.paths.files.plan, "utf8");
    await record("sftp-links", "hetzner", { location: "fsn1", volumeGb: 80 });
    await expect(runDesign(deps, { catalog: storageCatalog() })).rejects.toMatchObject({
      message: expect.stringMatching(
        /^Server files's volume is 80 GB, and opscrew\/plan.yaml makes it 50 GB/,
      ),
    });
    await record("sftp-links", "hetzner", { location: "nbg1", volumeGb: 50 });
    await expect(runDesign(deps, { catalog: storageCatalog() })).rejects.toMatchObject({
      message: expect.stringMatching(/^Server files keeps the app's files on a volume in nbg1/),
    });
    expect(await readFile(deps.paths.files.plan, "utf8")).toBe(applied);
  });

  it("puts Garage and the bucket on a storage server of kind s3", async () => {
    const deps = await withStorage({ kind: "s3", volumeGb: 50 });
    const { plan, lines } = await runDesign(deps, {
      catalog: storageCatalog(),
      keys: testKeyMaker(),
    });
    expect(plan.services.map((service) => [service.name, service.server])).toEqual([
      ["db", undefined],
      ["garage", "files"],
    ]);
    expect(plan.storage?.objectStorage).toMatchObject({
      provider: "garage",
      bucket: expect.any(String),
    });
    expect(plan.servers?.[0]?.storage).toEqual({
      kind: "s3",
      hostname: "storage.shop.example.com",
      volumeGb: 50,
    });
    expect(lines).toContainEqual(
      expect.stringMatching(
        /^Memory limits on server files: garage \d+ MB \(.+\), the storage edge's Caddy 64 MB \(.+\); the system/,
      ),
    );
    // Garage must stop for its copy: a release, or the schedule, copies it only when it is named.
    const copies = async (schedule: object, deploy: object = {}) => {
      await editPlan(deps, (raw) => {
        raw.snapshots = { schedule };
        raw.deploy = { ...(raw.deploy as object), ...deploy };
      });
      const designed = await runDesign(deps, { catalog: storageCatalog(), keys: testKeyMaker() });
      return designed.lines.filter((line) => line.includes("a full copy of the files"));
    };
    expect(lines.join("\n")).not.toContain("a full copy of the files");
    expect(await copies({ keep: 2 })).toEqual([]);
    expect(await copies({ keep: 2, stop: ["garage"] })).toEqual([
      "Each scheduled snapshot keeps a full copy of the files on server files's volume: with the last 2 kept, the files can use about 11 GB of its 50 GB.",
    ]);
    // The release's list stays on a later design (#785).
    expect(await copies({ keep: 2 }, { snapshotStop: ["garage"], keepSnapshots: 2 })).toEqual([
      "Each release keeps a full copy of the files on server files's volume: with the last 2 kept, the files can use about 11 GB of its 50 GB.",
    ]);
    expect((await readArtifact("plan", deps.paths.files.plan)).deploy).toMatchObject({
      snapshotStop: ["garage"],
      keepSnapshots: 2,
    });
  });
});
