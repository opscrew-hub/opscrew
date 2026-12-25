import type { FetchLike, ProviderRedactor } from "@opscrew/contracts";
import type { ProjectFacts, Requirements } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import {
  AZURE_MANAGED_PROVIDER,
  applyAzureOverrides,
  azureGithubOidcSubject,
  azureUniqueNames,
  azureUniquePart,
  createAzureConnector,
  designAzureTarget,
  hclString,
  renderAzureDeployWorkflow,
  renderAzureHcl,
} from "./index";

function sampleFacts(): ProjectFacts {
  return {
    schemaVersion: 1,
    name: "acme-web",
    language: "typescript",
    packageManager: "pnpm",
    appKind: "fullstack",
    platformExport: "none",
    port: 3000,
    healthEndpoint: "/health",
    services: [
      { kind: "postgres", confidence: "high", evidence: ["pg"] },
      { kind: "redis", confidence: "high", evidence: ["ioredis"] },
      { kind: "s3", confidence: "high", evidence: ["@aws-sdk/client-s3"] },
    ],
    envVars: [],
    hasDockerfile: true,
    hasDockerignore: true,
    warnings: [],
  } as unknown as ProjectFacts;
}

function sampleRequirements(overrides: Partial<Requirements> = {}): Requirements {
  return {
    schemaVersion: 1,
    expectedMonthlyUsers: "1k-10k",
    budgetMonthly: { amount: 40, currency: "USD" },
    provider: "azure",
    region: "eu-central",
    uptime: "standard",
    dataCriticality: "important",
    domain: "app.example.com",
    dnsProvider: "cloudflare",
    ...overrides,
  } as unknown as Requirements;
}

const passThroughRedactor: ProviderRedactor = {
  addLiteral: () => undefined,
  redact: (text) => text.replace(/SUPER_SECRET_TOKEN/g, "[REDACTED]"),
  redactDeep: <T>(value: T): T => value,
};

describe("@opscrew/provider-azure (Wave 2: T3802, T3803, T3805)", () => {
  it("designs lean, balanced, and production-ha presets with zero NAT/FrontDoor traps on lean and Azure Managed Redis", () => {
    const lean = designAzureTarget({
      facts: sampleFacts(),
      requirements: sampleRequirements(),
      preset: "lean",
    });
    expect(lean.target.region).toBe("westeurope");
    expect(lean.target.compute).toBe("app-service");
    expect(lean.target.components.network?.config.natGateway).toBe(false);
    expect(lean.target.components.cache?.service).toBe("managed-redis");
    expect(lean.target.components.edge?.service).toBe("cloudflare-edge");
    expect(lean.target.observability.logsRetentionDays).toBe(30);

    const ha = designAzureTarget({
      facts: sampleFacts(),
      requirements: sampleRequirements({
        dnsProvider: "none",
        budgetMonthly: { amount: 500, currency: "USD" },
      }),
      preset: "production-ha",
    });
    expect(ha.target.components.database?.config.zoneRedundant).toBe(true);
    expect(ha.target.components.edge?.service).toBe("azure-front-door");
    expect(ha.target.observability.logsRetentionDays).toBe(90);
    expect(ha.totalMonthlyUsd).toBeGreaterThan(lean.totalMonthlyUsd);
  });

  it("picks a server for a lean app with workers or jobs, which App Service doesn't run (110)", () => {
    const lean = (runsWorkers: boolean) =>
      designAzureTarget({
        facts: sampleFacts(),
        requirements: sampleRequirements(),
        preset: "lean",
        runsWorkers,
      }).target;
    expect(lean(false).compute).toBe("app-service");
    expect(lean(true).compute).toBe("vm-compose");
  });

  it("starts the workers and jobs of an app on its server once the app answers (110)", () => {
    const target = applyAzureOverrides(
      designAzureTarget({ facts: sampleFacts(), requirements: sampleRequirements() }).target,
      ["compute=vm-compose"],
    ).target;
    const input = {
      appName: "shop",
      environment: "prod",
      target,
      workflowPath: ".github/workflows/deploy.yml",
      branch: "main",
      containerPort: 3000,
      secretNames: ["KEY"],
    };
    const processes = {
      services: {
        mailer: { command: ["node", "m.js"], deploy: { replicas: 2 } },
        cron: { command: ["supercronic", "/crontab"], configs: ["crontab"] },
      },
      // biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub's syntax, not JavaScript's.
      configs: { crontab: { content: "# report\n0 3 * * * node r.js $$HOME ${{ x }}\n" } },
      imageLines: ["ADD supercronic"],
    };
    const { content } = renderAzureDeployWorkflow({ ...input, processes });
    // Each gets the app's image and, by YAML's own reference, its settings.
    expect(content).toContain("environment: &settings\n");
    expect(content.match(/ {4}environment: \*settings\n/g)).toHaveLength(2);
    expect(content).toContain('    command: ["node","m.js"]\n');
    expect(content).toContain('    configs: ["crontab"]\n');
    // Nothing of a job is an expression of GitHub's.
    expect(content).toContain("node r.js $$HOME $\\u007b{ x }}\\n");
    expect(content).toContain('PROCESSES = {"mailer":2,"cron":1}');
    expect(content).toContain("- <<EOF\n          FROM $IMAGE_TAG\n          ADD supercronic\n");

    // An app without them, and one on another compute, has the same workflow as before.
    expect(renderAzureDeployWorkflow(input).content).not.toMatch(
      /PROCESSES|: [&*]settings|<<EOF\n/,
    );
    const web = {
      ...input,
      target: applyAzureOverrides(target, ["compute=container-apps"]).target,
    };
    expect(renderAzureDeployWorkflow({ ...web, processes })).toEqual(
      renderAzureDeployWorkflow(web),
    );
  });

  it("applies --set overrides, syncs compute, reprices, and enforces guardrails", () => {
    const { target } = designAzureTarget({
      facts: sampleFacts(),
      requirements: sampleRequirements(),
      preset: "lean",
    });
    const res = applyAzureOverrides(target, [
      "compute=container-apps",
      "observability.logsRetentionDays=60",
    ]);
    expect(res.target.compute).toBe("container-apps");
    expect(res.target.components.compute?.service).toBe("container-apps");
    expect(res.target.observability.logsRetentionDays).toBe(60);
    expect(res.deltaMonthlyUsd).not.toBe(0);

    expect(() => applyAzureOverrides(target, ["cache.service=azure-cache-for-redis"])).toThrow(
      /retiring Azure Cache for Redis/,
    );

    expect(() => applyAzureOverrides(target, ["guardrails.privateDatabase=false"])).toThrow(
      /cannot be disabled silently/,
    );
  });

  it("escapes HCL strings cleanly (preserving $${}) and renders valid HCL across all 3 compute kinds & existingVnetId", () => {
    const sampleExpr = ['a "b" $', "{foo} %{bar}\nc"].join("");
    const expectedExpr = ['"a \\"b\\" $$', '{foo} %%{bar}\\nc"'].join("");
    expect(hclString(sampleExpr)).toBe(expectedExpr);
    expect(azureGithubOidcSubject({ owner: "acme", repo: "web", environmentName: "prod" })).toBe(
      "repo:acme/web:environment:prod",
    );

    const { target } = designAzureTarget({
      facts: sampleFacts(),
      requirements: sampleRequirements(),
      preset: "lean",
      pins: {
        existingVnetId:
          "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/rg-net/providers/Microsoft.Network/virtualNetworks/vnet-core",
      },
    });
    const files = renderAzureHcl({
      appName: "acme-web",
      environment: "prod",
      target,
      domain: "app.example.com",
      dnsProvider: "cloudflare",
      github: { owner: "acme", repo: "web", environmentName: "prod" },
    });
    const byPath = new Map(files.map((f) => [f.path, f.content]));
    expect(byPath.get("network.tf")).toContain('data "azurerm_virtual_network" "existing"');
    expect(byPath.get("iam.tf")).toMatch(/subject\s+=\s+"repo:acme\/web:environment:prod"/);
    expect(byPath.get("iam.tf")).toMatch(/audience\s+=\s+\["api:\/\/AzureADTokenExchange"\]/);
    expect(byPath.get("cache.tf")).toContain("Microsoft.Cache/redisEnterprise@");
    expect(byPath.get("cache.tf")).not.toContain('resource "azurerm_redis_cache"');
    expect(byPath.get("secrets.tf")).toContain('resource "azurerm_key_vault" "app"');
    expect(byPath.get("secrets.tf")).not.toContain('resource "azurerm_key_vault_secret"');
    expect(byPath.get("outputs.tf")).toContain("asuid.app.example.com");

    // App Service & VM Compose compute renderers
    const appSvc = applyAzureOverrides(target, ["compute=app-service"]).target;
    const appSvcFiles = new Map(
      renderAzureHcl({
        appName: "acme-web",
        environment: "prod",
        target: appSvc,
        github: { owner: "acme", repo: "web", environmentName: "prod" },
      }).map((f) => [f.path, f.content]),
    );
    expect(appSvcFiles.get("compute.tf")).toContain('resource "azurerm_linux_web_app" "app"');

    const vmTarget = applyAzureOverrides(target, ["compute=vm-compose"]).target;
    const vmFiles = new Map(
      renderAzureHcl({
        appName: "acme-web",
        environment: "prod",
        target: vmTarget,
        github: { owner: "acme", repo: "web", environmentName: "prod" },
      }).map((f) => [f.path, f.content]),
    );
    expect(vmFiles.get("compute.tf")).toContain('resource "azurerm_linux_virtual_machine" "app"');

    const wf = renderAzureDeployWorkflow({
      appName: "acme-web",
      environment: "prod",
      workflowPath: ".github/workflows/opscrew-deploy.yml",
      target,
      branch: "main",
    });
    expect(wf.content).toContain("id-token: write");
    expect(wf.content).toContain('environment: "prod"');
    expect(wf.content).toMatch(/uses: azure\/login@[0-9a-f]{40} # v\d+\.\d+\.\d+/);
    expect(wf.content).not.toContain("AZURE_CLIENT_SECRET");
  });

  it("binds the domain with Azure's managed certificate on Container Apps and App Service only once compute.customDomain is set", () => {
    const { target } = designAzureTarget({
      facts: sampleFacts(),
      requirements: sampleRequirements(),
      preset: "balanced",
    });
    const render = (t: typeof target) =>
      new Map(
        renderAzureHcl({
          appName: "acme-web",
          environment: "prod",
          target: t,
          domain: "app.example.com",
          dnsProvider: "cloudflare",
          github: { owner: "acme", repo: "web", environmentName: "prod" },
        }).map((f) => [f.path, f.content]),
      );

    expect(render(target).has("custom-domain.tf")).toBe(false);
    // The environment's IP, which an apex domain's A record points at.
    expect(render(target).get("outputs.tf")).toMatch(
      /output "static_ip"[\s\S]*azurerm_container_app_environment\.app\.static_ip_address/,
    );
    expect(
      render(applyAzureOverrides(target, ["compute=app-service"]).target).get("outputs.tf"),
    ).not.toContain("static_ip");

    const containerApps = render(applyAzureOverrides(target, ["compute.customDomain=true"]).target);
    const ca = containerApps.get("custom-domain.tf") ?? "";
    expect(ca).toContain('resource "azurerm_container_app_custom_domain" "app"');
    expect(ca).toMatch(/name\s+=\s+"app\.example\.com"/);
    expect(ca).toContain('resource "azurerm_container_app_environment_managed_certificate" "app"');
    expect(ca).toMatch(/domain_control_validation\s+=\s+"CNAME"/);
    expect(ca).toContain("depends_on = [azurerm_container_app_custom_domain.app]");

    const apex = render(
      applyAzureOverrides(target, [
        "compute.customDomain=true",
        "compute.customDomainValidation=HTTP",
      ]).target,
    );
    expect(apex.get("custom-domain.tf")).toMatch(/domain_control_validation\s+=\s+"HTTP"/);

    const appService = render(
      applyAzureOverrides(target, ["compute=app-service", "compute.customDomain=true"]).target,
    );
    const as = appService.get("custom-domain.tf") ?? "";
    expect(as).toContain('resource "azurerm_app_service_custom_hostname_binding" "app"');
    expect(as).toContain('resource "azurerm_app_service_managed_certificate" "app"');
    expect(as).toMatch(/ssl_state\s+=\s+"SniEnabled"/);

    const vm = render(
      applyAzureOverrides(target, ["compute=vm-compose", "compute.customDomain=true"]).target,
    );
    expect(vm.has("custom-domain.tf")).toBe(false);
  });

  it("reads an App Service by the name that has the subscription's part", async () => {
    const { connector, asked } = connectorWith(() => new Response("{}", { status: 200 }));
    const app = { appName: "acme", environment: "prod", region: "westeurope" };
    await connector.readStatus({ ...app, computeKind: "app-service" });
    const { webApp } = azureUniqueNames("acme", "prod", azureUniquePart("sub-123", "acme", "prod"));
    expect(asked[0]?.url).toContain(`/Microsoft.Web/sites/${webApp}?`);
  });

  it("verifies credentials, reads status/logs, writes Key Vault secrets out-of-band, lists backups newest-first, and completes honest PITR restore drills", async () => {
    let pollCount = 0;
    let deleted = false;
    const calls: string[] = [];

    const fakeFetch: FetchLike = async (input, init) => {
      const url = typeof input === "string" ? input : String(input);
      const method = init?.method ?? "GET";
      calls.push(`${method} ${url}`);

      if (url.includes("/subscriptions/sub-123?api-version=")) {
        return new Response(JSON.stringify({ subscriptionId: "sub-123", displayName: "Dev Sub" }), {
          status: 200,
        });
      }
      if (url.includes("/containerApps/opscrew-acme-prod")) {
        return new Response(
          JSON.stringify({
            properties: {
              runningStatus: "Running",
              configuration: { ingress: { fqdn: "acme.azurecontainerapps.io" } },
            },
          }),
          { status: 200 },
        );
      }
      if (url.includes("api.loganalytics.io/v1/workspaces/ws-1/query")) {
        return new Response(
          JSON.stringify({
            tables: [
              {
                rows: [["2026-11-27T12:00:00Z", "app", "Started with SUPER_SECRET_TOKEN"]],
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes("kv-acme-prod.vault.azure.net/secrets/DATABASE-URL")) {
        return new Response(JSON.stringify({ id: "secret-v1" }), { status: 200 });
      }
      if (url.includes("/backups?api-version=")) {
        return new Response(
          JSON.stringify({
            value: [
              {
                name: "bkp-old",
                properties: { completedTime: "2026-11-26T00:00:00Z", backupType: "Automatic" },
              },
              {
                name: "bkp-new",
                properties: { completedTime: "2026-11-27T00:00:00Z", backupType: "OnDemand" },
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes("/flexibleServers/opscrew-acme-prod-0a1b2c3d-db-drill")) {
        if (method === "PUT") {
          const parsedBody = JSON.parse(String(init?.body ?? "{}")) as {
            properties?: { network?: { publicNetworkAccess?: string } };
          };
          expect(parsedBody.properties?.network?.publicNetworkAccess).toBe("Disabled");
          return new Response(JSON.stringify({ properties: { state: "Creating" } }), {
            status: 202,
          });
        }
        if (method === "DELETE") {
          deleted = true;
          return new Response("", { status: 202 });
        }
        if (deleted) {
          return new Response("", { status: 404 });
        }
        pollCount += 1;
        return new Response(
          JSON.stringify({ properties: { state: pollCount >= 2 ? "Ready" : "Creating" } }),
          { status: 200 },
        );
      }
      return new Response("Not Found", { status: 404 });
    };

    const connector = createAzureConnector({
      fetch: fakeFetch,
      env: {
        AZURE_SUBSCRIPTION_ID: "sub-123",
        AZURE_ACCESS_TOKEN: "tok-arm-test",
        AZURE_KEY_VAULT_ACCESS_TOKEN: "tok-kv-test",
        AZURE_LOG_ANALYTICS_ACCESS_TOKEN: "tok-log-test",
        AZURE_KEY_VAULT_URL: "https://kv-acme-prod.vault.azure.net",
      },
      redactor: passThroughRedactor,
      sleep: async () => undefined,
    });

    const id = await connector.verifyCredentials();
    expect(id.ok).toBe(true);
    expect(id.accountId).toBe("sub-123");

    const status = await connector.readStatus({
      appName: "acme",
      environment: "prod",
      region: "westeurope",
      computeKind: "container-apps",
    });
    expect(status.healthy).toBe(true);
    expect(status.compute.endpoint).toBe("https://acme.azurecontainerapps.io");

    const logs = await connector.readLogs({ logGroup: "ws-1", region: "westeurope" });
    expect(logs[0]?.message).toContain("[REDACTED]");
    expect(logs[0]?.message).not.toContain("SUPER_SECRET_TOKEN");

    const secrets = await connector.writeSecrets({
      region: "westeurope",
      secrets: [{ store: "key-vault", name: "DATABASE_URL", value: "postgres://..." }],
    });
    expect(secrets.written).toEqual(["DATABASE-URL"]);

    const snaps = await connector.listSnapshots({
      region: "westeurope",
      identifierPrefix: "opscrew-acme-prod-0a1b2c3d-db",
    });
    expect(snaps.map((s) => s.id)).toEqual(["bkp-new", "bkp-old"]);

    const badDrill = await connector.runRestoreDrill({
      region: "westeurope",
      snapshotId: "not-a-timestamp",
      service: "flexible-postgres",
      drillInstanceId: "opscrew-acme-prod-0a1b2c3d-db-drill",
    });
    expect(badDrill.verified).toBe(false);
    expect(badDrill.cleanedUp).toBe(false);

    await expect(
      connector.writeSecrets({
        region: "westeurope",
        secrets: [
          { store: "key-vault", name: "FOO_BAR", value: "1" },
          { store: "key-vault", name: "FOO-BAR", value: "2" },
        ],
      }),
    ).rejects.toThrow(/collision/);

    const drill = await connector.runRestoreDrill({
      region: "westeurope",
      snapshotId: "2026-11-27T00:00:00Z",
      service: "flexible-postgres",
      drillInstanceId: "opscrew-acme-prod-0a1b2c3d-db-drill",
    });
    expect(drill.verified).toBe(true);
    expect(drill.cleanedUp).toBe(true);
    expect(AZURE_MANAGED_PROVIDER.id).toBe("azure");
  });
});

describe("Azure log lines (issue #531)", () => {
  it("asks only for the lines since a time", async () => {
    const queries: string[] = [];
    const connector = createAzureConnector({
      fetch: async (_url, init) => {
        queries.push((JSON.parse(String(init?.body)) as { query: string }).query);
        return new Response(JSON.stringify({ tables: [] }), { status: 200 });
      },
      env: {
        AZURE_SUBSCRIPTION_ID: "sub-123",
        AZURE_ACCESS_TOKEN: "tok-arm-test",
        AZURE_LOG_ANALYTICS_ACCESS_TOKEN: "tok-log-test",
      },
      redactor: passThroughRedactor,
    });
    await connector.readLogs({ logGroup: "ws-1", region: "westeurope" });
    await connector.readLogs({
      logGroup: "ws-1",
      region: "westeurope",
      since: new Date("2026-11-27T11:00:00.000Z"),
    });
    expect(queries[0]).not.toContain("TimeGenerated >=");
    expect(queries[1]).toContain("| where TimeGenerated >= datetime(2026-11-27T11:00:00.000Z) |");
  });
});

describe("Azure autoscaling at its most replicas (issue #531)", () => {
  const now = Date.parse("2026-11-27T12:30:00.000Z");
  /** A revision's hourly minimums, the newest first. */
  const revision = (minimums: (number | undefined)[]) => ({
    data: minimums.map((minimum, i) => ({
      timeStamp: new Date(now - (i + 1) * 3_600_000).toISOString(),
      ...(minimum === undefined ? {} : { minimum }),
    })),
  });
  const scaling = async (timeseries: unknown[], status = 200) => {
    const urls: URL[] = [];
    const connector = createAzureConnector({
      fetch: async (url) => {
        urls.push(new URL(String(url)));
        return new Response(JSON.stringify({ value: [{ timeseries }] }), { status });
      },
      env: { AZURE_SUBSCRIPTION_ID: "sub-123", AZURE_ACCESS_TOKEN: "tok-arm-test" },
      redactor: passThroughRedactor,
      now: () => new Date(now),
    });
    const found = await connector.readScaling?.({
      appName: "acme",
      environment: "prod",
      region: "westeurope",
      computeKind: "container-apps",
      most: 6,
    });
    return { found, urls };
  };

  it("counts the unbroken hours a revision had the most, up to now", async () => {
    const { found, urls } = await scaling([revision([0, 0, 0]), revision([6, 6, 6, 5, 6])]);
    expect(found).toEqual({ atMostSince: "2026-11-27T09:30:00.000Z" });
    expect(urls.at(-1)?.pathname).toMatch(/containerApps\/.+\/Microsoft\.Insights\/metrics$/);
    expect(urls.at(-1)?.searchParams.get("metricnames")).toBe("Replicas");
    expect(urls.at(-1)?.searchParams.get("$filter")).toBe("revisionName eq '*'");
  });

  it("claims nothing below the most now or without recent figures, and says when it can't read", async () => {
    expect((await scaling([revision([5, 6, 6])])).found).toEqual({});
    expect((await scaling([revision([undefined, undefined, undefined, 6])])).found).toEqual({});
    await expect(scaling([], 403)).rejects.toThrow(/HTTP 403/);
  });
});

/** A connector whose requests `answer` answers, with what was asked and the warnings. */
function connectorWith(
  answer: (url: string, method: string) => Response | Promise<Response>,
  secret?: string,
) {
  const asked: { url: string; method: string; body: string }[] = [];
  const warnings: string[] = [];
  const connector = createAzureConnector({
    fetch: async (input, init) => {
      const [url, method] = [String(input), init?.method ?? "GET"];
      asked.push({ url, method, body: String(init?.body ?? "") });
      return answer(url, method);
    },
    env: {
      AZURE_SUBSCRIPTION_ID: "sub-123",
      AZURE_ACCESS_TOKEN: "tok-arm-test",
      AZURE_KEY_VAULT_ACCESS_TOKEN: "tok-kv-test",
      AZURE_LOG_ANALYTICS_ACCESS_TOKEN: "tok-log-test",
      AZURE_KEY_VAULT_URL: "https://kv-acme-prod.vault.azure.net",
      // Never read: another environment's names must not reach this one's calls.
      AZURE_RESOURCE_GROUP: "rg-of-another-app",
      AZURE_DB_SERVICE: "flexible-mysql",
    },
    redactor:
      secret === undefined
        ? passThroughRedactor
        : { ...passThroughRedactor, redact: (text) => text.replaceAll(secret, "[REDACTED]") },
    sleep: async () => undefined,
    warn: (message) => warnings.push(message),
  });
  return { connector, asked, warnings };
}

const DATABASE = { region: "westeurope", identifierPrefix: "opscrew-acme-staging-0a1b2c3d-db" };

describe("Azure errors (issue #531, review of #539)", () => {
  it("redacts what Azure answered before cutting it, so no part of a secret is left", async () => {
    const secret = "hidden-value-of-the-app";
    const { connector } = connectorWith(
      () => new Response(`${"x".repeat(190)}${secret}`, { status: 500 }),
      secret,
    );
    const write = { store: "key-vault" as const, name: "ONE", value: "1" };
    const take = { region: "westeurope", service: "flexible-postgres", instanceId: "db" };
    for (const call of [
      async () => {
        throw new Error((await connector.verifyCredentials()).error);
      },
      () => connector.readLogs({ logGroup: "ws-1", region: "westeurope" }),
      () => connector.writeSecrets({ region: "westeurope", secrets: [write] }),
      () => connector.listSnapshots(DATABASE),
      () => connector.takeSnapshot({ ...take, snapshotId: "one" }),
    ]) {
      const error = await call().then(
        () => undefined,
        (reason: unknown) => reason as Error,
      );
      expect(error?.message).toContain("HTTP 500");
      expect(error?.message).not.toContain("hidden");
    }
  });

  it("says which secrets were written when a write stops halfway, a lost connection included", async () => {
    const secrets = ["ONE_A", "TWO", "THREE"].map((name) => ({
      store: "key-vault" as const,
      name,
      value: "1",
    }));
    for (const stop of [
      () => new Response("denied", { status: 403 }),
      () => {
        throw new TypeError("fetch failed");
      },
    ]) {
      const { connector } = connectorWith((url) =>
        url.includes("/secrets/TWO") ? stop() : new Response("{}", { status: 200 }),
      );
      await expect(connector.writeSecrets({ region: "westeurope", secrets })).rejects.toMatchObject(
        { code: "COMMAND_FAILED", written: ["ONE-A"] },
      );
    }
  });
});

describe("Azure backups by engine (issue #531, review of #539)", () => {
  it.each([
    ["flexible-postgres", "Microsoft.DBforPostgreSQL", "2024-08-01"],
    ["flexible-mysql", "Microsoft.DBforMySQL", "2024-12-30"],
  ])(
    "lists and takes %s backups with that engine's own API version",
    async (service, ns, version) => {
      const { connector, asked } = connectorWith(() => new Response("{}", { status: 200 }));
      await connector.listSnapshots({ ...DATABASE, service });
      await connector.takeSnapshot({
        region: "westeurope",
        service,
        instanceId: "opscrew-acme-staging-0a1b2c3d-db",
        snapshotId: "one",
      });
      const server = `https://management.azure.com/subscriptions/sub-123/resourceGroups/rg-opscrew-acme-staging/providers/${ns}/flexibleServers/opscrew-acme-staging-0a1b2c3d-db/backups`;
      expect(asked.map((call) => call.url)).toEqual([
        `${server}?api-version=${version}`,
        `${server}/one?api-version=${version}`,
      ]);
      // Neither engine's call takes a body.
      expect(asked.map((call) => call.body)).toEqual(["", ""]);
    },
  );

  it.each([
    ["flexible-postgres", "2024-08-01", "pointInTimeUTC"],
    ["flexible-mysql", "2024-12-30", "restorePointInTime"],
  ])("restores a %s drill with that engine's own field", async (service, version, field) => {
    const at = "2026-11-27T00:00:00Z";
    const { connector, asked } = connectorWith((_url, method) =>
      method === "DELETE"
        ? new Response("", { status: 404 })
        : new Response(JSON.stringify({ properties: { state: "Ready" } }), { status: 200 }),
    );
    await connector.runRestoreDrill({
      region: "westeurope",
      snapshotId: at,
      service,
      drillInstanceId: "opscrew-acme-staging-0a1b2c3d-db-drill",
    });
    expect(asked[0]?.url).toContain(`api-version=${version}`);
    expect(JSON.parse(asked[0]?.body ?? "{}")).toMatchObject({
      properties: {
        createMode: "PointInTimeRestore",
        [field]: at,
        sourceServerResourceId: expect.stringContaining("/resourceGroups/rg-opscrew-acme-staging/"),
      },
    });
  });

  it("asks Azure for the resource group of a server whose name was cut", async () => {
    const server = `${`opscrew-${"a".repeat(41)}`.slice(0, 45)}-0a1b2c3d-db`;
    const group = `rg-opscrew-${"a".repeat(41)}-staging`;
    const { connector, asked } = connectorWith((url) =>
      url.includes("/resources?")
        ? new Response(
            JSON.stringify({
              value: [{ id: `/subscriptions/sub-123/resourceGroups/${group}/providers/x/y/z` }],
            }),
            { status: 200 },
          )
        : new Response("{}", { status: 200 }),
    );
    await connector.listSnapshots({ region: "westeurope", identifierPrefix: server });
    expect(asked[0]?.url).toContain(encodeURIComponent(server));
    expect(asked[1]?.url).toContain(`/resourceGroups/${group}/`);
    const gone = connectorWith(() => new Response('{"value":[]}', { status: 200 }));
    await expect(
      gone.connector.listSnapshots({ region: "westeurope", identifierPrefix: server }),
    ).rejects.toThrow(/doesn't know the database server/);
  });

  it("knows a MySQL backup of ours by its name", async () => {
    const backup = (name: string) => ({
      name,
      properties: { completedTime: "2026-11-27T00:00:00Z", backupType: "FULL" },
    });
    const { connector } = connectorWith(
      () =>
        new Response(JSON.stringify({ value: [backup("customer_1_ours"), backup("daily_2")] }), {
          status: 200,
        }),
    );
    const found = await connector.listSnapshots({ ...DATABASE, service: "flexible-mysql" });
    expect(found.map((entry) => [entry.id, entry.automatic === true])).toEqual([
      ["customer_1_ours", false],
      ["daily_2", true],
    ]);
  });

  it("reads every page, never following a link off Azure, and says when it stops", async () => {
    const page = (name: string, nextLink?: string) =>
      new Response(JSON.stringify({ value: [{ name }], ...(nextLink ? { nextLink } : {}) }), {
        status: 200,
      });
    const next = "https://management.azure.com/next?api-version=2024-08-01&$skiptoken=2";
    const two = connectorWith((url) => (url === next ? page("two") : page("one", next)));
    expect(await two.connector.listSnapshots(DATABASE)).toHaveLength(2);
    expect(two.warnings).toEqual([]);

    const endless = connectorWith(() => page("again", next));
    await endless.connector.listSnapshots(DATABASE);
    expect(endless.asked).toHaveLength(20);
    expect(endless.warnings).toEqual([expect.stringMatching(/first 20 pages.*may be missing/)]);

    const elsewhere = connectorWith(() => page("one", "https://example.com/next"));
    await expect(elsewhere.connector.listSnapshots(DATABASE)).rejects.toMatchObject({
      code: "PROVIDER_ERROR",
    });
    expect(elsewhere.asked).toHaveLength(1);
  });
});
