/** What gives an app on Azure its settings, its registry and its connections (issue #540). */
import type { AzureTarget, ProjectFacts, Requirements } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import {
  AZURE_MANAGED_PROVIDER,
  AZURE_UNIT_RATES_USD,
  applyAzureOverrides,
  createAzureConnector,
  designAzureTarget,
} from "./index";

function design(services: string[], sets: string[] = []) {
  const facts = {
    appKind: "fullstack",
    services: services.map((kind) => ({ kind, evidence: ["dependency"] })),
  } as unknown as ProjectFacts;
  const requirements = { region: "us-east", dnsProvider: "none" } as unknown as Requirements;
  const { target } = designAzureTarget({ facts, requirements, preset: "lean" });
  return applyAzureOverrides(target, sets).target;
}

function files(target: AzureTarget, extra: object = {}): Record<string, string> {
  const rendered = AZURE_MANAGED_PROVIDER.renderHcl?.({
    appName: "shop",
    environment: "prod",
    target,
    githubRepo: "acme/shop",
    containerPort: 8080,
    ...extra,
  });
  return Object.fromEntries((rendered ?? []).map(({ path, content }) => [path, content]));
}

const workflow = (target: AzureTarget, extra: object = {}) =>
  AZURE_MANAGED_PROVIDER.renderWorkflow?.({
    appName: "shop",
    environment: "prod",
    branch: "main",
    target,
    containerPort: 8080,
    ...extra,
  }).content ?? "";

/** `target` as OpsCrew designed it before an app had a registry of its own. */
function asBefore(target: AzureTarget): AzureTarget {
  const before = structuredClone(target);
  delete before.components.registry;
  return before;
}

describe("the services an app on Azure is connected to (#540)", () => {
  const services = (target: AzureTarget) => AZURE_MANAGED_PROVIDER.appServices?.({ target });

  it("are its managed database and cache, on every compute", () => {
    for (const compute of ["container-apps", "app-service", "vm-compose"]) {
      const sets = [`compute=${compute}`];
      expect(services(design([], sets))).toEqual({});
      expect(services(design(["postgres", "redis"], sets))).toEqual({
        database: { engine: "postgres" },
        cache: { tls: true },
      });
      expect(services(design(["mysql"], sets))).toEqual({ database: { engine: "mysql" } });
    }
  });
});

describe("the infrastructure of an app on Azure (#540)", () => {
  it("has a registry of the app's own, priced, which the deploy writes and the app reads", () => {
    const target = design([]);
    expect(target.components.registry).toMatchObject({
      service: "container-registry",
      monthlyCostUsd: AZURE_UNIT_RATES_USD.containerRegistryBasicMonthly,
    });
    const { "main.tf": main, "iam.tf": iam, "compute.tf": compute } = files(target);
    expect(main).toMatch(/"azurerm_container_registry" "app" \{[^}]+admin_enabled\s+= false/);
    expect(iam).toMatch(/"AcrPush"\s+principal_id\s+= azurerm_user_assigned_identity\.deploy\./);
    expect(iam).toMatch(/"AcrPull"\s+principal_id\s+= azurerm_user_assigned_identity\.runtime\./);
    expect(compute).toMatch(/registry \{\s+server\s+= azurerm_container_registry\.app\./);
    expect(files(design([], ["compute=app-service"]))["compute.tf"]).toMatch(
      /container_registry_use_managed_identity\s+= true/,
    );
  });

  it("stays on GitHub's registry for a plan without one", () => {
    const before = asBefore(design([]));
    const all = Object.values(files(before)).join("\n");
    expect(all).not.toMatch(/azurerm_container_registry|Acr(Push|Pull)|registry \{/);
    expect(workflow(before)).toContain("registry: ghcr.io");
    expect(workflow(design([]))).not.toMatch(/ghcr|packages: write/);
  });

  it.each([
    ["postgres", "azurerm_postgresql_flexible_server", "postgresql", 5432],
    ["mysql", "azurerm_mysql_flexible_server", "mysql", 3306],
  ])("gives %s a login whose password no file, plan or state has", (kind, type, engine, port) => {
    const {
      "database.tf": database,
      "outputs.tf": outputs,
      "versions.tf": versions,
    } = files(design([kind]));
    expect(database).toContain(`resource "${type}" "app"`);
    expect(database).toContain('ephemeral "random_password" "database"');
    expect(database).toMatch(/administrator_login\s+= "opscrew"/);
    expect(database).toMatch(/administrator_password_wo\s+= ephemeral\./);
    expect(database).not.toMatch(/administrator_password\s/);
    // The app's identity still signs in without a password.
    expect(database).toMatch(/_active_directory_administrator" "runtime"/);
    expect(database).toMatch(/public_network_access(_enabled)?\s+= (false|"Disabled")/);
    // Write-only values need it.
    expect(versions).toContain('required_version = ">= 1.11.0"');
    expect(outputs).toMatch(new RegExp(`"database_port" \\{\\s+value = ${port}`));
    expect(outputs).toContain(`value = "rg-opscrew-shop-prod/${engine}/opscrew-shop-prod-db"`);
    expect(outputs).toContain('output "opscrew_after_apply"');
    expect(outputs).not.toContain("password_wo");
  });

  it("gives MySQL a size that MySQL has, at its price", () => {
    const priced = (sets: string[]) => {
      const { database } = design(["mysql"], sets).components;
      return database?.monthlyCostUsd;
    };
    const single = AZURE_UNIT_RATES_USD.flexibleMysqlD2adsSingleMonthly;
    expect(priced(["database.sku=GP_Standard_D2ads_v5"])).toBe(single);
    // Two servers, on the smallest size that can have a second.
    const redundant = ["database.zoneRedundant=true"];
    expect(priced(redundant)).toBe(2 * single);
    expect(files(design(["mysql"], redundant))["database.tf"]).toContain('"GP_Standard_D2ads_v5"');
  });

  it("needs no newer engine and says nothing of a password without a database", () => {
    const { "versions.tf": versions, "outputs.tf": outputs } = files(design(["redis"]));
    expect(versions).toContain('required_version = ">= 1.6.0"');
    expect(outputs).not.toMatch(/database_|opscrew_after_apply/);
  });

  it("puts the cache in the app's network, over TLS, where any client can use it", () => {
    const { "cache.tf": cache = "" } = files(design(["redis"]));
    expect(cache).toMatch(/publicNetworkAccess = "Disabled"/);
    expect(cache).toMatch(/clientProtocol\s+= "Encrypted"/);
    expect(cache).toMatch(/clusteringPolicy\s+= "NoCluster"/);
    expect(cache).toContain("private_dns_zone_ids = [azurerm_private_dns_zone.cache.id]");
    // Its keys are read after the apply, never by the engine.
    expect(cache).not.toMatch(/listKeys|primaryKey/);
    const service = files(design(["redis"], ["compute=app-service"]))["compute.tf"];
    expect(service).toMatch(/vnet_route_all_enabled\s+= true/);
  });

  it("leaves to the deploys what they set, and nothing else", () => {
    // One line: `opscrew drift` reads it there.
    expect(files(design([]))["compute.tf"]).toContain(
      "    ignore_changes = [secret, template[0].container[0].env, template[0].container[0].image]\n",
    );
    expect(files(design([], ["compute=app-service"]))["compute.tf"]).toContain(
      "    ignore_changes = [app_settings, site_config[0].application_stack]\n",
    );
  });

  it("gives a server a name of its own at Azure and only its web ports, with nothing on it", () => {
    const vm = files(design([], ["compute=vm-compose"]));
    expect(vm["compute.tf"]).toMatch(/domain_name_label\s+= "opscrew-shop-prod-\$\{substr\(/);
    expect(vm["compute.tf"]).toContain("app_fqdn = azurerm_public_ip.app.fqdn");
    // Azure makes the server again when this changes.
    expect(vm["compute.tf"]).not.toContain("custom_data");
    const ports = (rendered = "") =>
      [...rendered.matchAll(/destination_port_range\s+= "(.+)"/g)].map((match) => match[1]);
    expect(ports(vm["network.tf"])).toEqual(["443", "80"]);
    expect(ports(files(design([]))["network.tf"])).toEqual(["443"]);
    expect(vm["iam.tf"]).toContain('"AcrPull"');
  });

  it("answers on the app's own port until the first deploy", () => {
    const image = (containerPort: number) =>
      /"container_image"[^}]+default\s+= "([^"]+)"/.exec(
        files(design([]), { containerPort })["variables.tf"] ?? "",
      )?.[1];
    expect(image(8080)).toContain("dotnet/samples:aspnetapp");
    // That sample may not open port 80; this one opens no other.
    expect(image(80)).toContain("containerapps-helloworld");
  });
});

describe("the deploy of an app on Azure (#540)", () => {
  const secretNames = ["DATABASE_URL", "SESSION_KEY"];

  it("names each secret and never a value", () => {
    const app = workflow(design([]), { secretNames, appEnv: { APP_MODE: "a$(id)`b`" } });
    expect(app).toContain('"database-url=keyvaultref:$VAULT_URL/secrets/DATABASE-URL,');
    expect(app).toContain('"DATABASE_URL=secretref:database-url"');
    // A plain setting's text is in the step's environment, where no shell reads it.
    expect(app).toContain('SETTING_1: "a$(id)`b`"');
    expect(app).toContain('"APP_MODE=$SETTING_1"');
    expect(app.split("$(id)")).toHaveLength(2);
    const service = workflow(design([], ["compute=app-service"]), { secretNames });
    expect(service).toContain(
      '"SESSION_KEY=@Microsoft.KeyVault(SecretUri=$VAULT_URL/secrets/SESSION-KEY)"',
    );
  });

  it("sends the server the secrets' names, and its own identity reads them", () => {
    const vm = workflow(design([], ["compute=vm-compose"]), { secretNames, domain: "shop.test" });
    expect(vm).toContain(
      'SECRETS = [["DATABASE_URL","DATABASE-URL"],["SESSION_KEY","SESSION-KEY"]]',
    );
    expect(vm).toContain('DOMAIN: "shop.test"');
    expect(vm).not.toMatch(/GITHUB_TOKEN|keyvault secret show/);
    const before = workflow(asBefore(design([], ["compute=vm-compose"])));
    expect(before).toContain("ghcr.io");
    expect(before).not.toContain("OPSCREW_REGISTRY ");
    expect(before).toContain("SECRETS = []");
  });

  it("sets no secret for an app without any", () => {
    expect(workflow(design([]))).not.toMatch(/secret set|secretref|keyvaultref/);
  });

  it("refuses two variables that Azure can't tell apart, before anything is made", () => {
    const names = ["API_KEY", "api_key"];
    expect(() => workflow(design([]), { secretNames: names })).toThrow(/API_KEY.*Rename one/);
  });
});

const SERVER =
  "/subscriptions/sub-1/resourceGroups/rg-opscrew-shop-prod/providers/Microsoft.DBforMySQL/flexibleServers/opscrew-shop-prod-db?api-version=2024-12-30";
const INSTANCE = "rg-opscrew-shop-prod/mysql/opscrew-shop-prod-db";
const VAULT = "https://kv-shop.vault.azure.net";

interface Asked {
  url: string;
  method: string;
  body: string;
}

function connect(
  answer: (asked: Asked, count: number) => Response,
  env: Record<string, string> = { AZURE_KEY_VAULT_URL: `${VAULT}/` },
) {
  const asked: Asked[] = [];
  const hidden: string[] = [];
  const connector = createAzureConnector({
    fetch: async (input, init) => {
      const one = {
        url: String(input),
        method: init?.method ?? "GET",
        body: String(init?.body ?? ""),
      };
      asked.push(one);
      return answer(one, asked.length);
    },
    env: {
      AZURE_SUBSCRIPTION_ID: "sub-1",
      AZURE_ACCESS_TOKEN: "arm",
      AZURE_KEY_VAULT_ACCESS_TOKEN: "vault",
      ...env,
    },
    redactor: {
      addLiteral: (value) => {
        hidden.push(value);
      },
      redact: (text) => text,
      redactDeep: (value) => value,
    },
    sleep: async () => undefined,
  });
  return { connector, asked, hidden };
}

const answer = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers });

describe("the database's password at Azure (#540)", () => {
  const input = { region: "westeurope", instance: INSTANCE, user: "opscrew", password: "NewOne1" };
  const server = answer.bind(undefined, { properties: { administratorLogin: "opscrew" } });
  const operation = `https://management.azure.com/subscriptions/sub-1/operations/9?t=1`;

  it("is changed once Azure is free, and waited for", async () => {
    const { connector, asked } = connect(({ method, url }, count) => {
      if (method === "PATCH") {
        return count === 2
          ? answer({ error: { code: "ServerIsBusy" } }, 409)
          : answer({}, 202, { "Azure-AsyncOperation": operation });
      }
      return url === operation
        ? answer({ status: count > 4 ? "Succeeded" : "InProgress" })
        : server();
    });
    await connector.setDatabasePassword?.(input);
    expect(asked.map(({ method, url }) => `${method} ${url}`)).toEqual([
      `GET https://management.azure.com${SERVER}`,
      `PATCH https://management.azure.com${SERVER}`,
      `PATCH https://management.azure.com${SERVER}`,
      `GET ${operation}`,
      `GET ${operation}`,
    ]);
    expect(JSON.parse(asked[1]?.body ?? "")).toEqual({
      properties: { administratorLoginPassword: "NewOne1" },
    });
  });

  it("isn't taken as changed when Azure fails it or sends us elsewhere for its progress", async () => {
    for (const [headers, message] of [
      [{ "Azure-AsyncOperation": operation }, /could not finish the change of the password/],
      [{ "Azure-AsyncOperation": "https://example.com/9" }, /didn't say where its progress is/],
    ] as const) {
      const { connector, asked } = connect(({ method, url }) =>
        method === "PATCH"
          ? answer({}, 202, headers)
          : url === operation
            ? answer({ status: "Failed", error: { code: "ServerError" } })
            : server(),
      );
      await expect(connector.setDatabasePassword?.(input)).rejects.toThrow(message);
      expect(asked.some(({ url }) => url.includes("example.com"))).toBe(false);
    }
  });

  it("isn't changed for another administrator, nor at an instance that isn't ours", async () => {
    const { connector, asked } = connect(() =>
      answer({ properties: { administratorLogin: "someone" } }),
    );
    await expect(connector.setDatabasePassword?.(input)).rejects.toThrow(
      /has the administrator someone, not opscrew\./,
    );
    await expect(
      connector.setDatabasePassword?.({ ...input, instance: "rg/oracle/db" }),
    ).rejects.toThrow(/names no database server/);
    expect(asked.map(({ method }) => method)).toEqual(["GET"]);
  });
});

describe("the cache's key at Azure (#540)", () => {
  const input = { region: "westeurope", instance: "rg-opscrew-shop-prod/amr-shop-prod-1" };

  it("is read after the apply and hidden from then on", async () => {
    const { connector, asked, hidden } = connect(() => answer({ primaryKey: "key+1/=" }));
    expect(await connector.readCachePassword?.(input)).toBe("key+1/=");
    expect(hidden).toEqual(["key+1/="]);
    expect(asked).toEqual([
      {
        method: "POST",
        url: "https://management.azure.com/subscriptions/sub-1/resourceGroups/rg-opscrew-shop-prod/providers/Microsoft.Cache/redisEnterprise/amr-shop-prod-1/databases/default/listKeys?api-version=2025-07-01",
        body: "",
      },
    ]);
  });

  it("is none for a cache that is gone, and an error when Azure refuses it", async () => {
    expect(
      await connect(() => answer({}, 404)).connector.readCachePassword?.(input),
    ).toBeUndefined();
    await expect(
      connect(() => answer({}, 403)).connector.readCachePassword?.(input),
    ).rejects.toThrow(/HTTP 403/);
  });
});

describe("the values an app's Key Vault has (#540)", () => {
  const input = {
    region: "westeurope",
    appName: "shop",
    environment: "prod",
    names: ["DATABASE_URL", "SESSION_KEY", "OLD"],
  };
  const secret = (name: string, enabled = true) => ({
    id: `${VAULT}/secrets/${name}`,
    attributes: { enabled },
  });

  it("are read by name, over every page, without one that is turned off", async () => {
    const next = `${VAULT}:443/secrets?api-version=7.4&$skiptoken=2`;
    const { connector, asked } = connect(({ url }) =>
      url === next
        ? answer({ value: [secret("SESSION-KEY"), secret("someone-elses")], nextLink: null })
        : answer({ value: [secret("DATABASE-URL"), secret("OLD", false)], nextLink: next }),
    );
    expect(await connector.storedSecrets?.(input)).toEqual(["DATABASE_URL", "SESSION_KEY"]);
    expect(asked.map(({ url }) => url)).toEqual([`${VAULT}/secrets?api-version=7.4`, next]);
  });

  it("are none before the vault is there, which Azure's own API says", async () => {
    const { connector, asked } = connect(() => answer({}, 404), {});
    expect(await connector.storedSecrets?.(input)).toEqual([]);
    expect(asked).toHaveLength(1);
    expect(asked[0]?.url).toContain("/providers/Microsoft.KeyVault/vaults/kv-shop-prod-");
  });

  it("are an error, not none, when the vault doesn't answer or leads elsewhere", async () => {
    await expect(
      connect(() => answer({}, 403)).connector.storedSecrets?.(input),
    ).rejects.toMatchObject({ hint: expect.stringContaining("Key Vault Secrets Officer") });
    const elsewhere = connect(() => answer({ value: [], nextLink: "https://example.com/more" }));
    await expect(elsewhere.connector.storedSecrets?.(input)).rejects.toThrow(/isn't the vault/);
    expect(elsewhere.asked).toHaveLength(1);
  });

  it("are written once the role the apply just gave reaches the vault, and no longer refused", async () => {
    const write = {
      region: "westeurope",
      secrets: [{ store: "key-vault" as const, name: "ONE", value: "1" }],
    };
    const denied = (code: string) =>
      answer({ error: { code: "Forbidden", innererror: { code } } }, 403);
    const late = connect((_one, count) => (count < 3 ? denied("ForbiddenByRbac") : answer({})));
    expect(await late.connector.writeSecrets(write)).toEqual({ written: ["ONE"] });
    // A firewall's refusal doesn't pass by waiting.
    const closed = connect(() => denied("ForbiddenByFirewall"));
    await expect(closed.connector.writeSecrets(write)).rejects.toThrow(/HTTP 403/);
    expect(closed.asked).toHaveLength(1);
  });
});
