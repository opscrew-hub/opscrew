/**
 * What OpenTofu and Azure's own providers make of a first provision on Azure (issue #540), as far
 * as a plan goes: every kind of compute and of database is planned by the real engine and passes
 * OpsCrew's policies. Then what a plan made is applied to a fake of Azure, which fills in what
 * Azure does, and the next plan has nothing to change. The providers sign in to a server of this
 * test, so nothing reaches Azure.
 *
 * Runs only with `OPSCREW_DOCKER_TESTS=1`, on Linux: it needs `openssl`, OpenTofu
 * (`OPSCREW_TOFU_BIN` or `tofu` on PATH) and the network, for the providers.
 */
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { NodeCommandRunner } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { selectEngine } from "@opscrew/iac-engine";
import { type DeployPlan, DeployPlanSchema, readArtifact } from "@opscrew/plan-schema";
import { blockingPolicyFailures } from "@opscrew/secops";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { placedEngine } from "../shared/managed-place";
import { managedCloudProject, provisionWithValues } from "../testing/managed-cloud";
import { FakeResourceManager } from "./__fixtures__/resource-manager";
import { deletedParts, deployedParts, partsOfTarget, plannedChanges } from "./deployed";
import { runAzureDesign } from "./design";
import { azureEngineEnv, loadAzurePlugin } from "./loader";

const run = promisify(execFile);
const RUN = process.env.OPSCREW_DOCKER_TESTS === "1" && process.platform === "linux";
const TMP = process.env.OPSCREW_TEST_TMP ?? os.tmpdir();
const ID = "00000000-0000-4000-8000-000000000001";
const OTHER_SUBSCRIPTION = "00000000-0000-4000-8000-000000000002";

/** A network that is there before the app, and the subnets in it. */
const NETWORK = `/subscriptions/${ID}/resourceGroups/rg-net/providers/Microsoft.Network/virtualNetworks/core`;
let subnets: Record<string, string> = {};

const base64 = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");

const APP_SECRET = fakeSecret("gitea-token", "app");

/** The answers Azure's providers need before they plan: which cloud, who they are, what is on. */
function answerOf(url: URL, origin: string): object | undefined {
  if (url.pathname === "/metadata/endpoints") {
    return {
      name: "AzureCloud",
      portal: origin,
      resourceManager: `${origin}/`,
      microsoftGraphResourceId: `${origin}/`,
      authentication: {
        loginEndpoint: origin,
        audiences: ["https://management.core.windows.net/", "https://management.azure.com/"],
        tenant: "common",
        identityProvider: "AAD",
      },
      suffixes: { keyVaultDns: "vault.azure.net", storage: "core.windows.net" },
    };
  }
  if (url.pathname.endsWith("/.well-known/openid-configuration")) {
    const at = `${origin}/${ID}`;
    return {
      authorization_endpoint: `${at}/oauth2/v2.0/authorize`,
      issuer: `${at}/v2.0`,
      token_endpoint: `${at}/oauth2/v2.0/token`,
    };
  }
  // What Azure started is done at once.
  if (url.pathname === "/done") return { name: "done", status: "Succeeded" };
  if (url.pathname.endsWith("/token")) {
    const claims = { aud: origin, appid: ID, oid: ID, tid: ID, sub: ID, exp: 4_000_000_000 };
    return {
      token_type: "Bearer",
      expires_in: 3599,
      access_token: `${base64({ alg: "none", typ: "JWT" })}.${base64(claims)}.${base64({})}`,
    };
  }
  const [, subscription] =
    /^\/subscriptions\/([0-9a-f-]+)(?:\/providers)?$/.exec(url.pathname) ?? [];
  if (url.pathname.endsWith("/providers") && subscription !== undefined) {
    const names =
      "App Cache Cdn Compute ContainerRegistry DBforMySQL DBforPostgreSQL Insights KeyVault";
    return {
      value: `${names} ManagedIdentity Network OperationalInsights Storage Web`
        .split(" ")
        .map((name) => ({
          id: `/subscriptions/${subscription}/providers/Microsoft.${name}`,
          namespace: `Microsoft.${name}`,
          registrationState: "Registered",
        })),
    };
  }
  if (subscription !== undefined) return { subscriptionId: subscription, state: "Enabled" };
  const subnet = (name: string, addressPrefix = subnets[name]) => ({
    id: `${NETWORK}/subnets/${name}`,
    name,
    // Azure always says both policies, and the provider crashes without the second.
    properties: {
      addressPrefix,
      privateEndpointNetworkPolicies: "Disabled",
      privateLinkServiceNetworkPolicies: "Enabled",
    },
  });
  if (url.pathname === NETWORK) {
    return {
      id: NETWORK,
      name: "core",
      location: "westeurope",
      properties: {
        addressSpace: { addressPrefixes: ["10.42.0.0/16", "fd00:42::/48"] },
        subnets: Object.keys(subnets).map((name) => subnet(name)),
      },
    };
  }
  const name = url.pathname.replace(`${NETWORK}/subnets/`, "");
  if (subnets[name] !== undefined) return subnet(name);
  return undefined;
}

const secret = (name: string) => ({
  name,
  files: ["src/app.ts"],
  clientExposed: false,
  secretLikely: true,
});

const VARIANTS = [
  { compute: "container-apps", engine: "postgres", sets: [] },
  {
    compute: "container-apps",
    engine: "postgres",
    sets: ["database.zoneRedundant=true", "database.extensions=vector,earthdistance"],
  },
  { compute: "container-apps", engine: "mysql", sets: ["database.zoneRedundant=true"] },
  { compute: "app-service", engine: "postgres", sets: [] },
  { compute: "app-service", engine: undefined, sets: [] },
  { compute: "vm-compose", engine: "mysql", sets: [] },
] as const;

/** Every kind of compute with each database, the cache and the storage. */
const KEPT = [
  {
    compute: "container-apps",
    engine: "postgres",
    sets: ["database.zoneRedundant=true", "database.extensions=vector,earthdistance"],
  },
  { compute: "container-apps", engine: "mysql", sets: [] },
  { compute: "app-service", engine: "postgres", sets: [] },
  { compute: "app-service", engine: "mysql", sets: ["database.zoneRedundant=true"] },
  { compute: "vm-compose", engine: "postgres", sets: [] },
  { compute: "vm-compose", engine: "mysql", sets: ["network.natGateway=true"] },
] as const;

/** What a plan would change, value by value. */
function differences(planJson: unknown): string[] {
  const { resource_changes: changes = [] } = planJson as {
    resource_changes?: {
      address: string;
      change: { actions: string[]; before: object | null; after: object | null };
    }[];
  };
  return changes.flatMap(({ address, change: { actions, before, after } }) => {
    if (actions.every((action) => action === "no-op" || action === "read")) return [];
    const [had, gets] = [before ?? {}, after ?? {}] as Record<string, unknown>[];
    const names = Object.keys({ ...had, ...gets }).filter(
      (name) => JSON.stringify(had?.[name]) !== JSON.stringify(gets?.[name]),
    );
    return names.map(
      (name) =>
        `${actions.join("+")} ${address} ${name}: ${JSON.stringify(had?.[name])} -> ${JSON.stringify(gets?.[name])}`,
    );
  });
}

type Variables = Record<string, string | undefined>;

describe.skipIf(!RUN)("Azure's infrastructure, planned by the real engine (#540)", () => {
  let dir = "";
  let tls = { key: "", cert: "" };
  let env: Variables = {};
  const unanswered: string[] = [];
  const closing: (() => void)[] = [];

  /** Azure at an address of this computer, and what the engine needs to ask it. */
  const listen = async (resources?: FakeResourceManager): Promise<Variables> => {
    let origin = "";
    const server = createServer(tls, async (request, response) => {
      const url = new URL(request.url ?? "/", origin);
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const text = Buffer.concat(chunks).toString("utf8");
      const known = answerOf(url, origin);
      const body = resources === undefined || !text.startsWith("{") ? {} : JSON.parse(text);
      const answer =
        known === undefined
          ? resources?.answer(request.method ?? "GET", url, body)
          : { status: 200, body: known };
      if (answer === undefined) unanswered.push(`${request.method} ${url.pathname}`);
      response.writeHead(answer?.status ?? 404, {
        "content-type": "application/json",
        // Nothing takes time here.
        "x-go-azure-sdk-skip-polling-delay": "true",
        ...(answer?.status === 202 ? { "azure-asyncoperation": `${origin}/done` } : {}),
      });
      response.end(
        JSON.stringify(answer?.body ?? { error: { code: "NotFound", message: "no such" } }),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "localhost", resolve));
    closing.push(() => {
      server.closeAllConnections();
      server.close();
    });
    const host = `localhost:${(server.address() as AddressInfo).port}`;
    origin = `https://${host}`;
    if (resources !== undefined) resources.vault = `${origin}/vault/`;
    return {
      PATH: process.env.PATH,
      HOME: dir,
      SSL_CERT_FILE: path.join(dir, "trusted.pem"),
      TF_PLUGIN_CACHE_DIR: process.env.TF_PLUGIN_CACHE_DIR ?? dir,
      AZURE_SUBSCRIPTION_ID: ID,
      AZURE_TENANT_ID: ID,
      AZURE_CLIENT_ID: ID,
      AZURE_CLIENT_SECRET: fakeSecret("gitea-token", "client"),
      ARM_METADATA_HOSTNAME: host,
      ARM_ACTIVE_DIRECTORY_AUTHORITY_HOST: origin,
      ARM_RESOURCE_MANAGER_ENDPOINT: origin,
      ARM_RESOURCE_MANAGER_AUDIENCE: origin,
      ARM_DISABLE_INSTANCE_DISCOVERY: "true",
    };
  };

  beforeAll(async () => {
    dir = await mkdtemp(path.join(TMP, "opscrew-azure-plan-"));
    const [key, cert] = [path.join(dir, "key.pem"), path.join(dir, "cert.pem")];
    await run("openssl", [
      ...["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=localhost"],
      ...["-addext", "subjectAltName=DNS:localhost", "-keyout", key, "-out", cert],
    ]);
    tls = { key: await readFile(key, "utf8"), cert: await readFile(cert, "utf8") };
    // The registry of the providers is asked over TLS too.
    const system = await readFile("/etc/ssl/certs/ca-certificates.crt", "utf8");
    await writeFile(path.join(dir, "trusted.pem"), `${system}\n${tls.cert}`);
    env = await listen();
  }, 60_000);

  afterAll(async () => {
    for (const close of closing) close();
    if (dir !== "") await rm(dir, { recursive: true, force: true });
  });

  interface App {
    compute: string;
    engine: "postgres" | "mysql" | undefined;
    sets: readonly string[];
    name?: string;
    subscription?: string;
    /** Azure, when it isn't the one that has nothing. */
    at?: Variables;
  }

  /** An app on `compute`, and what `opscrew provision --plan-only` makes of it. */
  const designed = async (input: App) => {
    const { compute, engine: database, sets, name, subscription = ID, at = env } = input;
    const { deps } = await managedCloudProject("azure", {
      deployed: false,
      setFlags: [`compute=${compute}`, ...sets],
      // What the terminal gives OpenTofu for the region counts for nothing.
      env: { ...at, AZURE_SUBSCRIPTION_ID: subscription, TF_VAR_location: "eastus", APP_SECRET },
      facts: {
        envVars: [secret("APP_SECRET"), secret("DATABASE_URL"), secret("REDIS_URL")],
        services: [
          { kind: "redis", evidence: ["dependency:ioredis"], variable: "REDIS_URL" },
          { kind: "s3", evidence: ["dependency:@aws-sdk/client-s3"] },
          ...(database === undefined
            ? []
            : [{ kind: database, evidence: ["dependency:prisma"], variable: "DATABASE_URL" }]),
        ],
      },
      ...(name === undefined ? {} : { edit: (plan) => ({ ...plan, app: { ...plan.app, name } }) }),
      cloud: {
        storedSecrets: async () => [],
        verifyCredentials: async () => ({ ok: true, accountId: subscription }),
      },
    });
    const plan = await readArtifact("plan", deps.paths.files.plan);
    const tofu = await selectEngine("tofu", {
      runner: new NodeCommandRunner(),
      env: deps.env,
      redactor: deps.redactor,
    });
    const engine = placedEngine(deps, plan, tofu);
    const plugin = await loadAzurePlugin(deps, { allowWorkspaceFallback: true });
    /** What OpsCrew reads from the engine's plan `of`. */
    const deletes = (
      planSummary: Parameters<typeof plannedChanges>[0],
      { target }: DeployPlan = plan,
    ) => {
      if (target.provider !== "azure") throw new Error("not Azure's plan");
      return [...plannedChanges(planSummary, target).deleted].sort();
    };
    const again = (of: DeployPlan = plan) =>
      provisionWithValues("azure", deps, { plan: of, engine, planOnly: true });
    /** Applies `first`, OpsCrew's plan or another of the same files. */
    const apply = async (first: { planFile: string; planHash: string }) => {
      const env = azureEngineEnv(deps.env);
      const approval = { approvedPlanHash: first.planHash };
      const done = await engine.apply(infra, first.planFile, approval, { env });
      expect(done.ok ? "" : done.log.slice(done.log.indexOf("Error:"))).toBe("");
    };
    const infra = path.join(deps.paths.root, plan.infra.dir);
    /** What the state says is there, and what the design makes. */
    const parts = async () => {
      if (plan.target.provider !== "azure") throw new Error("not Azure's plan");
      const is = await deployedParts(deps, plan, plan.target.compute);
      return { is, planned: partsOfTarget(plan.target, plugin) };
    };
    return { deps, engine, infra, again, apply, parts, deletes, plugin };
  };
  const planned = async (input: App) => (await designed(input)).again();
  /** The names that the plan gives what Azure lets no two customers share. */
  const uniqueNames = ({ planSummary }: Awaited<ReturnType<typeof planned>>) => {
    const { planned_values: values } = planSummary.planJson as {
      planned_values: { root_module: { resources: { type: string; values: { name?: string } }[] } };
    };
    const types = /key_vault$|flexible_server$|web_app$|storage_account$|container_registry$/;
    return Object.fromEntries(
      values.root_module.resources
        .filter(({ type }) => types.test(type))
        .map((one) => [one.type, one.values.name]),
    );
  };

  it.each(VARIANTS)(
    "passes $compute with $engine $sets",
    async (variant) => {
      subnets = {};
      const { planSummary, policyResults } = await planned(variant);
      expect(blockingPolicyFailures([...policyResults])).toEqual([]);
      expect(planSummary.changes.length).toBeGreaterThan(10);
      expect(new Set(planSummary.changes.map(({ action }) => action))).toEqual(new Set(["create"]));
      const text = JSON.stringify(planSummary.planJson);
      expect(text).not.toContain(APP_SECRET);
      expect(text).toContain('"location":"westeurope"');
      expect(text).not.toContain("eastus");
      // The database's first password is asked of nobody and kept nowhere.
      expect(text).not.toMatch(/"administrator_password(_wo)?":"/);
      expect(unanswered).toEqual([]);
    },
    600_000,
  );

  it.concurrent.each(KEPT)(
    "has nothing to change once $compute with $engine $sets is there and deployed, nor what is set there by hand",
    async (variant) => {
      const azure = new FakeResourceManager();
      const { again, apply, parts } = await designed({ ...variant, at: await listen(azure) });
      await apply((await again()).planSummary);
      // OpsCrew reads from the state what its design made.
      const { is, planned: made } = await parts();
      expect(is).toEqual(made);
      azure.deploy("shop.azurecr.io/shop-api:1");
      azure.setByHand();
      const { planSummary: second } = await again();
      expect(differences(second.planJson)).toEqual([]);
      expect(second.changes).toEqual([]);
      expect(unanswered).toEqual([]);
      // The deploy left the checks as the infrastructure has them.
      expect(azure.probes()).toEqual(
        variant.compute === "container-apps" ? ["Readiness", "Startup"] : [],
      );
    },
    1_500_000,
  );

  it.concurrent.each(["postgres", "mysql"] as const)(
    "plans nothing for what Azure and its user change of a %s database, such as a larger disk (#558)",
    async (engine) => {
      const azure = new FakeResourceManager();
      const sets = ["database.zoneRedundant=true", "database.storageGb=64"];
      const app = { compute: "app-service", engine, sets, at: await listen(azure) } as const;
      const { deps, engine: tofu, infra, again, apply, parts, deletes } = await designed(app);
      await apply((await again()).planSummary);
      const disk = async () => (await parts()).is?.settings["database.storageGb"];
      expect(await disk()).toBe(64);
      azure.ageDatabase(engine);

      // Files that name the smaller disk, as those of 0.2.17 did, make the database anew.
      const file = path.join(infra, "database.tf");
      const text = await readFile(file, "utf8");
      const naming = text.replace(/(ignore_changes = \[.*)\bstorage(?:_mb)?, /, "$1");
      expect(naming).not.toBe(text);
      await writeFile(file, naming);
      const planFile = path.join(dir, `smaller-${engine}.tfplan`);
      const earlier = await tofu.plan(infra, planFile, { env: azureEngineEnv(deps.env) });
      expect(
        earlier.changes.flatMap(({ type, action }) =>
          type.endsWith("_flexible_server") ? [action] : [],
        ),
      ).toEqual(["replace"]);

      // Nor does a plan with a larger one than the server has.
      const now = await readArtifact("plan", deps.paths.files.plan);
      if (now.target.provider !== "azure") throw new Error("not Azure's plan");
      const { database, ...others } = now.target.components;
      if (database === undefined) throw new Error("no database");
      const wanted = { ...database, config: { ...database.config, storageGb: 256 } };
      const components = { ...others, database: wanted };
      const larger = await again({ ...now, target: { ...now.target, components } });
      expect(larger.planSummary.changes).toEqual([]);

      const { planSummary } = await again();
      expect(differences(planSummary.planJson)).toEqual([]);
      expect(planSummary.changes).toEqual([]);

      // The state has it from here on, and a later design counts it.
      await apply(planSummary);
      expect(await disk()).toBe(128);
      const design = (...setFlags: string[]) =>
        runAzureDesign(deps, { optionId: "azure-balanced", setFlags, preview: true });
      const { plan, target } = await design();
      expect(target.components.database?.config.storageGb).toBe(128);
      expect((await again(plan)).planSummary.changes.map(({ type }) => type)).not.toContain(
        `azurerm_${engine === "mysql" ? "mysql" : "postgresql"}_flexible_server`,
      );

      // A server that is made anew gets the size that was chosen for it.
      const anew = await design("database.geoRedundantBackup=false", "database.storageGb=256");
      const { planSummary: second } = await again(anew.plan);
      expect(deletes(second, anew.plan)).toContain("database");
      const made = second.changes.find(({ type }) => type.endsWith("_flexible_server"));
      expect(made?.action).toBe("replace");
      expect(differences(second.planJson).join("\n")).toMatch(
        /(?:128|131072).* -> .*(?:256|262144)/,
      );
      expect(unanswered).toEqual([]);
    },
    1_500_000,
  );

  it("says of a later design what the engine then plans to delete", async () => {
    const at = await listen(new FakeResourceManager());
    const app = { compute: "container-apps", engine: "postgres", sets: [], at } as const;
    const { deps, again, apply, parts, deletes, plugin } = await designed(app);
    await apply((await again()).planSummary);
    subnets = { default: "10.42.200.0/24" };
    const { is } = await parts();
    if (is === undefined) throw new Error("the state says nothing");
    for (const [optionId, setFlags, deleted] of [
      ["azure-balanced", [], []],
      ["azure-balanced", ["database.geoRedundantBackup=true"], ["database"]],
      ["azure-balanced", ["compute.zoneRedundant=true"], ["compute"]],
      ["azure-balanced", ["compute=app-service"], ["compute"]],
      // Everything that changes in place.
      [
        "azure-balanced",
        [
          "database.sku=B_Standard_B1ms",
          "database.backupRetentionDays=14",
          "cache.sku=Balanced_B1",
          "cache.highAvailability=true",
          "storage.replication=GRS",
          "observability.logsRetentionDays=60",
          "compute.maxReplicas=3",
        ],
        [],
      ],
      ["azure-balanced", [`pins.existingVnetId=${NETWORK}`], ["compute", "database"]],
      ["azure-production-ha", [], ["compute", "database"]],
    ] as const) {
      const { plan, target } = await runAzureDesign(deps, {
        optionId,
        setFlags: [...setFlags],
        preview: true,
      });
      const { planSummary } = await again(plan);
      const by = [optionId, ...setFlags].join(" ");
      expect(deletes(planSummary, plan), by).toEqual([...deleted]);
      const said = deletedParts(is, partsOfTarget(target, plugin));
      expect([...said].sort(), by).toEqual([...deleted]);
    }
    expect(unanswered).toEqual([]);
  }, 1_500_000);

  it("only adds to a deployed app the workers and jobs it gets, and leaves what deploys change", async () => {
    const azure = new FakeResourceManager();
    const at = await listen(azure);
    const app = { compute: "container-apps", engine: "postgres", sets: [], at } as const;
    const { deps, again, apply, parts } = await designed(app);
    await apply((await again()).planSummary);
    const before = (await parts()).is;
    const plan = await readArtifact("plan", deps.paths.files.plan);
    const worker = { source: "user", count: 1, stopGraceSeconds: 30, memoryMb: 512, enabled: true };
    const withProcesses = DeployPlanSchema.parse({
      ...plan,
      processes: {
        workers: [
          { ...worker, name: "mailer", command: "node m.js", single: false },
          { ...worker, name: "beat", command: "node b.js", single: true },
        ],
        cron: [{ name: "report", schedule: "@daily", command: "node r.js", enabled: true }],
      },
    });
    const { planSummary: adds } = await again(withProcesses);
    expect(adds.changes.map(({ action, address }) => `${action} ${address}`).sort()).toEqual([
      'create azurerm_container_app.worker["beat"]',
      'create azurerm_container_app.worker["mailer"]',
      'create azurerm_container_app_job.job["report"]',
      'create azurerm_role_assignment.deploy_job["report"]',
    ]);
    await apply(adds);
    // The workers are none of the parts that a later design may say it deletes.
    expect((await parts()).is).toEqual(before);
    const none = async (of: DeployPlan) => {
      const { planSummary } = await again(of);
      expect(differences(planSummary.planJson)).toEqual([]);
    };
    await none(withProcesses);
    azure.reschedule("*/5 * * * *");
    await none(withProcesses);
    const [report] = withProcesses.processes.cron;
    if (report === undefined) throw new Error("no job");
    await none({
      ...withProcesses,
      processes: { ...withProcesses.processes, cron: [{ ...report, schedule: "@hourly" }] },
    });
    // Without them, they go, and nothing of the app does.
    const { planSummary: gone } = await again(plan);
    expect(gone.changes.map(({ action }) => action)).toEqual(Array(4).fill("delete"));
    expect(unanswered).toEqual([]);
  }, 1_500_000);

  it("still says where the vault is when a move deleted the old compute and made no new one", async () => {
    const azure = new FakeResourceManager();
    const at = await listen(azure);
    const app = { compute: "container-apps", engine: "postgres", sets: [], at } as const;
    const { deps, engine, infra, again, apply } = await designed(app);
    await apply((await again()).planSummary);
    const env = azureEngineEnv(deps.env);
    const held = () => engine.stateResources(path.join(infra, "terraform.tfstate"), { env });
    const { key_vault_uri: vault } = await engine.output(infra, { env });
    expect(vault).toMatch(/^https:/);
    const { plan } = await runAzureDesign(deps, {
      optionId: "azure-balanced",
      setFlags: ["compute=app-service"],
      preview: true,
    });
    const { planSummary } = await again(plan);
    azure.refuses = "microsoft.web/sites";
    const approval = { approvedPlanHash: planSummary.planHash, allowDestroy: true };
    const { ok } = await engine.apply(infra, planSummary.planFile, approval, { env });
    expect(ok).toBe(false);
    const left = await held();
    expect(left).toContain("azurerm_key_vault.app");
    expect(left).not.toContain("azurerm_container_app.app");
    expect(left).not.toContain("azurerm_linux_web_app.app");
    expect(await engine.output(infra, { env })).toMatchObject({ key_vault_uri: vault });
    // The next one makes what is missing, and deletes nothing.
    azure.refuses = "";
    const { planSummary: next } = await again(plan);
    expect(next.changes.map(({ action }) => action)).not.toContain("delete");
    expect(next.changes.map(({ address }) => address)).toContain("azurerm_linux_web_app.app");
    await apply(next);
    expect(await held()).toContain("azurerm_linux_web_app.app");
    expect(unanswered).toEqual([]);
  }, 1_500_000);

  it("refuses the standby that the engine would ask Azure for on a MySQL server that is there", async () => {
    const at = await listen(new FakeResourceManager());
    const app = { compute: "container-apps", engine: "mysql", sets: [], at } as const;
    const { deps, again, apply, deletes } = await designed(app);
    await apply((await again()).planSummary);
    const design = (...setFlags: string[]) =>
      runAzureDesign(deps, { optionId: "azure-balanced", setFlags, preview: true });
    const only = /standby in another zone only when/;
    await expect(design("database.zoneRedundant=true")).rejects.toThrow(only);
    // Also when the plan has it from elsewhere: the engine plans it in place, and Azure refuses it.
    const { plan } = await design();
    if (plan.target.provider !== "azure") throw new Error("not Azure's plan");
    const { database, ...others } = plan.target.components;
    if (database === undefined) throw new Error("no database");
    const config = { ...database.config, zoneRedundant: true, geoRedundantBackup: false };
    const components = { ...others, database: { ...database, config } };
    await expect(again({ ...plan, target: { ...plan.target, components } })).rejects.toThrow(only);
    // What the refusal names instead makes a new server.
    const anew = await design("database.zoneRedundant=true", "database.geoRedundantBackup=true");
    const { planSummary } = await again(anew.plan);
    expect(deletes(planSummary, anew.plan)).toEqual(["database"]);
    expect(unanswered).toEqual([]);
  }, 1_500_000);

  /**
   * What OpsCrew 0.2.17 rendered otherwise for the computes whose settings go with an upgrade: the
   * web app's name had no part of its own, and the server got its Compose file from cloud-init
   * (`git show v0.2.17:packages/providers/azure/src/hcl/index.ts`).
   */
  it.concurrent.each([
    {
      compute: "app-service",
      address: "azurerm_linux_web_app.app",
      before: (compute: string) =>
        compute.replace(
          /(resource "azurerm_linux_web_app" "app" \{\s+name\s+= ").+"/,
          '$1opscrew-shop-api-prod"',
        ),
    },
    {
      compute: "vm-compose",
      address: "azurerm_linux_virtual_machine.app",
      before: (compute: string) =>
        compute.replace(
          /resource "azurerm_linux_virtual_machine" "app" \{\n/,
          '$&  custom_data = base64encode("#cloud-config\\n")\n',
        ),
    },
  ])(
    "makes the app of 0.2.17 on $compute anew, with nothing of what was set on it",
    async ({ compute, address, before }) => {
      const variant = { compute, engine: undefined, sets: [] };
      const at = await listen(new FakeResourceManager());
      const { deps, engine, infra, again, apply } = await designed({ ...variant, at });
      await again();
      for (const [file, change] of [
        ["compute.tf", before],
        [
          "secrets.tf",
          (text: string) =>
            text.replace(
              /(resource "azurerm_key_vault" "app" \{\s+name\s+= ").+"/,
              '$1kv-shop-api-prod-0a1b2c"',
            ),
        ],
      ] as const) {
        const text = await readFile(path.join(infra, file), "utf8");
        const changed = change(text);
        expect(changed).not.toBe(text);
        await writeFile(path.join(infra, file), changed);
      }
      const file = path.join(dir, `earlier-${compute}.tfplan`);
      await apply(await engine.plan(infra, file, { env: azureEngineEnv(deps.env) }));
      const { planSummary } = await again();
      const replaced = planSummary.changes.filter(({ action }) => action === "replace");
      const addresses = replaced.map((one) => one.address);
      expect(addresses).toEqual(expect.arrayContaining([address, "azurerm_key_vault.app"]));
    },
    1_500_000,
  );

  it("gives the same app other names in another subscription (#540)", async () => {
    const app = { compute: "app-service", engine: "postgres", sets: [] } as const;
    const mine = uniqueNames(await planned(app));
    const theirs = uniqueNames(await planned({ ...app, subscription: OTHER_SUBSCRIPTION }));
    expect(Object.keys(mine)).toHaveLength(5);
    for (const [type, name] of Object.entries(mine)) {
      expect(name, type).toMatch(/shop-?api/);
      expect(theirs[type], type).not.toBe(name);
    }
    expect(uniqueNames(await planned(app))).toEqual(mine);
  }, 600_000);

  it("puts two apps in one network, or says before the approval what is in the way (#540)", async () => {
    const existing = { compute: "container-apps", engine: "postgres" } as const;
    const pin = `pins.existingVnetId=${NETWORK}`;
    subnets = { default: "10.42.200.0/24" };
    const first = await planned({ ...existing, sets: [pin] });
    expect(blockingPolicyFailures([...first.policyResults])).toEqual([]);
    const { changes } = first.planSummary;
    expect(changes.filter(({ type }) => type === "azurerm_virtual_network")).toEqual([]);

    // The first app is there now; its own next plan isn't in its own way.
    const taken = { app: "10.42.0.0/23", db: "10.42.10.0/24", pe: "10.42.12.0/24" };
    for (const [kind, range] of Object.entries(taken)) {
      subnets[`snet-${kind}-shop-api-prod`] = range;
    }
    await planned({ ...existing, sets: [pin] });

    // One of that name in another subscription is another network.
    const elsewhere = pin.replace(ID, OTHER_SUBSCRIPTION);
    await expect(planned({ ...existing, sets: [elsewhere] })).rejects.toThrow(
      new RegExp(`subscription\\s+${OTHER_SUBSCRIPTION}[\\s\\S]*AZURE_SUBSCRIPTION_ID`),
    );

    const second = { ...existing, name: "blog" };
    await expect(planned({ ...second, sets: [pin] })).rejects.toThrow(
      /network\.appSubnetCidr[\s\S]*snet-app-shop-api-prod/,
    );
    const free = [
      "network.appSubnetCidr=10.42.20.0/23",
      "network.dbSubnetCidr=10.42.22.0/24",
      "network.privateEndpointSubnetCidr=10.42.23.0/24",
    ];
    const passed = await planned({ ...second, sets: [pin, ...free] });
    expect(blockingPolicyFailures([...passed.policyResults])).toEqual([]);
    await expect(
      planned({ ...second, sets: [pin, ...free, "network.dbSubnetCidr=10.9.0.0/24"] }),
    ).rejects.toThrow(/network\.dbSubnetCidr/);

    // What Azure refuses to Container Apps only once it makes the environment.
    for (const [range, says] of [
      ["100.100.4.0/23", /100\.100\.0\.0\/17/],
      ["10.42.30.0/28", /\/27\s+or\s+larger/],
    ] as const) {
      const sets = [pin, ...free, `network.appSubnetCidr=${range}`];
      await expect(planned({ ...second, sets })).rejects.toThrow(says);
      if (says.source.includes("27")) {
        await planned({ ...second, compute: "app-service", sets });
      }
    }
    expect(unanswered).toEqual([]);
  }, 1_200_000);
});
