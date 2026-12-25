/** What gives an app on Azure its settings, its registry and its connections (issue #540). */
import { createHash } from "node:crypto";
import {
  type AzurePreset,
  type AzureTarget,
  POSTGRES_EXTENSIONS,
  type ProjectFacts,
  type Requirements,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import {
  AZURE_MANAGED_PROVIDER,
  AZURE_UNIT_RATES_USD,
  applyAzureOverrides,
  azureUniqueNames,
  azureUniquePart,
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

function designed(services: string[], preset: AzurePreset = "lean") {
  const facts = { services: services.map((kind) => ({ kind, evidence: ["dependency"] })) };
  return designAzureTarget({
    facts: facts as unknown as ProjectFacts,
    requirements: { region: "us-east", dnsProvider: "none" } as unknown as Requirements,
    preset,
  });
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

const ON_CONTAINER_APPS = ["compute=container-apps"];

const workflow = (target: AzureTarget, extra: object = {}) =>
  AZURE_MANAGED_PROVIDER.renderWorkflow?.({
    appName: "shop",
    environment: "prod",
    branch: "main",
    target,
    containerPort: 8080,
    ...extra,
  }).content ?? "";

/** What the infrastructure works out from the subscription, in a name. */
const UNIQUE = ["$", "{local.unique}"].join("");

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
      const connected = (...kinds: Parameters<typeof design>[0]) => {
        const { releaseCommand: _, ...rest } =
          services(design(kinds, [`compute=${compute}`])) ?? {};
        return rest;
      };
      expect(connected()).toEqual({});
      expect(connected("postgres", "redis")).toEqual({
        database: { engine: "postgres" },
        cache: { tls: true },
      });
      expect(connected("mysql")).toEqual({ database: { engine: "mysql" } });
    }
  });
});

describe("the infrastructure of an app on Azure (#540)", () => {
  it("has a registry of the app's own, priced, which the deploy writes and the app reads", () => {
    const target = design([], ON_CONTAINER_APPS);
    expect(target.components.registry).toMatchObject({
      service: "container-registry",
      monthlyCostUsd: AZURE_UNIT_RATES_USD.containerRegistryBasicMonthly,
    });
    const { "main.tf": main, "iam.tf": iam, "compute.tf": compute } = files(target);
    expect(main).toMatch(
      /"azurerm_container_registry" "app" \{\n(?: .+\n)+? +admin_enabled\s+= false/,
    );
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
    expect(outputs).toContain(
      [
        "$",
        "{azurerm_resource_group.app.name}/",
        engine,
        "/opscrew-shop-prod-",
        UNIQUE,
        "-db",
      ].join(""),
    );
    expect(outputs).toContain('output "opscrew_after_apply"');
    expect(outputs).not.toContain("password_wo");
  });

  it("gives MySQL a size that MySQL has, at its price", () => {
    const priced = (sets: string[]) => {
      const { database } = design(["mysql"], sets).components;
      return database?.monthlyCostUsd;
    };
    const zone = AZURE_UNIT_RATES_USD.privateDnsZoneMonthly;
    expect(priced(["database.sku=GP_Standard_D2ads_v5"])).toBeCloseTo(128.51 + zone);
    // Two servers, on the smallest size that can have a second.
    const redundant = ["database.zoneRedundant=true"];
    expect(priced(redundant)).toBeCloseTo(2 * 128.51 + zone);
    expect(files(design(["mysql"], redundant))["database.tf"]).toContain('"GP_Standard_D2ads_v5"');
  });

  it("needs no newer engine and says nothing of a password without a database", () => {
    const { "versions.tf": versions, "outputs.tf": outputs } = files(design(["redis"]));
    expect(versions).toContain('required_version = ">= 1.6.0"');
    expect(outputs).not.toMatch(/database_|opscrew_after_apply/);
  });

  it("asks for TLS to the database as the plan says, and always from the internet", () => {
    for (const [kind, on, off] of [
      ["postgres", "on", "off"],
      ["mysql", "ON", "OFF"],
    ] as const) {
      const asked = (sets: string[], open = {}) =>
        /name\s+= "require_secure_transport"[^}]*value\s+= "(\w+)"/.exec(
          files({ ...design([kind], sets), ...open })["database.tf"] ?? "",
        )?.[1];
      // One that OpsCrew made before it knew the choice stays as Azure has it.
      expect(asked([])).toBeUndefined();
      expect(asked(["database.requireTls=true"])).toBe(on);
      expect(asked(["database.requireTls=false"])).toBe(off);
      const open = {
        guardrails: { ...design([kind]).guardrails, privateDatabase: false },
        exceptions: [{ guardrail: "privateDatabase" as const, reason: "a BI tool reads it" }],
      };
      expect(asked(["database.requireTls=false"], open)).toBe(on);
      expect(() => design([kind], ["database.requireTls=1"])).toThrow(/true or false/);
    }
  });

  it("puts the cache in the app's network, over TLS, where any client can use it", () => {
    const { "cache.tf": cache = "" } = files(design(["redis"]));
    expect(cache).toMatch(/publicNetworkAccess = "Disabled"/);
    expect(cache).toMatch(/clientProtocol\s+= "Encrypted"/);
    expect(cache).toMatch(/clusteringPolicy\s+= "NoCluster"/);
    // Its keys are read after the apply, never by the engine.
    expect(cache).not.toMatch(/listKeys|primaryKey/);
  });

  it("lets nobody sign in to an App Service with a password", () => {
    const { "compute.tf": service } = files(design([], ["compute=app-service"]));
    expect(service).toMatch(/ftp_publish_basic_authentication_enabled\s+= false/);
    expect(service).toMatch(/webdeploy_publish_basic_authentication_enabled\s+= false/);
  });

  it("leaves to the deploys what they set, and nothing else", () => {
    // One line: `opscrew drift` reads it there.
    expect(files(design([], ON_CONTAINER_APPS))["compute.tf"]).toContain(
      "    ignore_changes = [secret, template[0].container[0].env, template[0].container[0].image]\n",
    );
    expect(files(design([], ["compute=app-service"]))["compute.tf"]).toContain(
      "    ignore_changes = [app_settings, connection_string, site_config[0].application_stack]\n",
    );
  });

  it("leaves to Azure and its user what they change of a database (#558)", () => {
    const left = (kind: string, ...sets: string[]) =>
      /\n {4}ignore_changes = \[(.+)\]\n/.exec(
        files(design([kind], sets))["database.tf"] ?? "",
      )?.[1];
    // A smaller disk than there is, or an older version, would make the database anew.
    const postgres = "auto_grow_enabled, maintenance_window, storage_mb, version, zone";
    expect(left("postgres")).toBe(postgres);
    expect(left("postgres", "database.zoneRedundant=true")).toBe(
      `${postgres}, high_availability[0].standby_availability_zone`,
    );
    for (const sets of [[], ["database.zoneRedundant=true"]]) {
      expect(left("mysql", ...sets)).toBe("maintenance_window, storage, version");
    }
  });

  it.each([
    ["postgres", undefined, "17"],
    ["postgres", { engine: "postgres", version: "16" }, "16"],
    ["mysql", undefined, "8.4"],
    ["mysql", { engine: "mysql", version: "8.0.21" }, "8.0.21"],
    // Previews, which the provider's own check refuses in the files.
    ["postgres", { engine: "postgres", version: "19" }, "17"],
    ["mysql", { engine: "mysql", version: "9.5" }, "8.4"],
    // The plan moves the app to the other engine: a new server.
    ["mysql", { engine: "postgres", version: "16" }, "8.4"],
  ] as const)(
    "makes a new %s server with its version of today, and one that is there keeps its own (%o)",
    (kind, deployedDatabase, version) => {
      for (const sets of [[], ["database.requireTls=true"], ["database.requireTls=false"]]) {
        const extra = deployedDatabase === undefined ? {} : { deployedDatabase };
        const file = files(design([kind], sets), extra)["database.tf"];
        expect(file).toMatch(new RegExp(`\n  version\\s+= "${version}"\n`));
      }
    },
  );

  it("makes a database with the disk that is asked for, of a size that Azure has (#558)", () => {
    const disk = (kind: string, ...sets: string[]) =>
      /(?:storage_mb|size_gb)\s+= (\d+)/.exec(
        files(design([kind], sets))["database.tf"] ?? "",
      )?.[1];
    expect(disk("postgres")).toBe("32768");
    expect(disk("postgres", "database.storageGb=128")).toBe("131072");
    expect(disk("mysql")).toBe("32");
    expect(disk("mysql", "database.storageGb=100")).toBe("100");
    expect(() => design(["postgres"], ["database.storageGb=100"])).toThrow(/32, 64, 128/);
    for (const wrong of ["19", "20.5", "20000", "large"]) {
      expect(() => design(["mysql"], [`database.storageGb=${wrong}`])).toThrow(/from 20 to 16384/);
    }
    // One that someone wrote into the plan by hand is refused before a file has it.
    for (const [kind, wrong, sizes] of [
      ["postgres", 100, /32, 64, 128/],
      ["mysql", 19, /from 20 to 16384/],
    ] as const) {
      const target = design([kind]);
      if (target.components.database) target.components.database.config.storageGb = wrong;
      expect(() => files(target)).toThrow(sizes);
    }
  });

  it("keeps the backups for 7 days when the plan has a number Azure doesn't take", () => {
    const kept = (kind: "postgres" | "mysql", days: number) => {
      const target = design([kind]);
      if (target.components.database) target.components.database.config.backupRetentionDays = days;
      return Number(
        /backup_retention_days\s+= (\d+)/.exec(files(target)["database.tf"] ?? "")?.[1],
      );
    };
    expect([7, 9, 35].map((days) => kept("postgres", days))).toEqual([7, 9, 35]);
    expect([0, 3, 36, 9.5].map((days) => kept("postgres", days))).toEqual([7, 7, 7, 7]);
    expect([1, 3, 0, 36].map((days) => kept("mysql", days))).toEqual([1, 3, 7, 7]);
  });

  it("asks a new version on Container Apps whether it listens before anybody gets it", () => {
    const { "compute.tf": compute = "" } = files(design([], ON_CONTAINER_APPS));
    for (const probe of ["startup_probe", "readiness_probe"]) {
      expect(compute).toMatch(
        new RegExp(`\\n {6}${probe} \\{\\s+transport\\s+= "TCP"\\s+port\\s+= var\\.container_port`),
      );
    }
    expect(compute).not.toMatch(/ignore_changes.*probe/);
  });

  it("keeps what an App Service app writes where `opscrew logs` reads it", () => {
    const { "compute.tf": compute = "" } = files(design([], ["compute=app-service"]));
    expect(compute).toMatch(
      /"azurerm_monitor_diagnostic_setting" "app" \{[^}]+target_resource_id\s+= azurerm_linux_web_app\.app\.id/,
    );
    expect(compute).toMatch(/category = "AppServiceConsoleLogs"/);
    expect(files(design([], ON_CONTAINER_APPS))["compute.tf"]).not.toContain("diagnostic_setting");
  });

  it("gives a server a name of its own at Azure and only its web ports, with nothing on it", () => {
    const vm = files(design([], ["compute=vm-compose"]));
    expect(vm["compute.tf"]).toMatch(
      /domain_name_label\s+= "opscrew-shop-prod-\$\{local\.unique\}"/,
    );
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

describe("the price of an app on Azure (#540)", () => {
  /** What Azure bills a month beside the app, the database, the cache and the storage themselves. */
  const PRIVATE_ADDRESS = 7.3 + 0.5;
  const SHARED = 5.07 + 0.5 + 2;

  it.each([
    // The load balancer and the two addresses of an environment in the app's own network.
    ["container-apps", 8 + 25.55],
    ["app-service", 12.41],
    // The server, its disk and its address.
    ["vm-compose", 6.86 + 1.54 + 3.65],
  ])("has every part of the private network, on %s", (compute, app) => {
    const total = (services: string[], sets: string[] = []) => {
      const { components } = design(services, [`compute=${compute}`, ...sets]);
      return Object.values(components).reduce((sum, one) => sum + one.monthlyCostUsd, 0);
    };
    expect(total([])).toBeCloseTo(app + SHARED);
    const all = ["postgres", "redis", "s3"];
    const priced = app + SHARED + (16.09 + 0.5) + (11.68 + PRIVATE_ADDRESS) + (1 + PRIVATE_ADDRESS);
    expect(total(all)).toBeCloseTo(priced);
    // A setting that costs nothing changes nothing, and one that does counts.
    expect(total(all, ["cache.sku=Balanced_B0", "storage.publicAccess=false"])).toBeCloseTo(priced);
    expect(total(all, ["cache.highAvailability=true", "storage.replication=GRS"])).toBeCloseTo(
      priced + 11.68 + 1,
    );
  });

  it("is said to have the parts that come with Container Apps, and only there", () => {
    const why = (preset: AzurePreset) => designed([], preset).target.components.compute?.why;
    expect(why("balanced")).toMatch(/\$26 a month.*load balancer/);
    expect(why("lean")).not.toMatch(/load balancer|Container Apps/);
  });

  it("is lowest on App Service, and balanced has no gap at a deploy", () => {
    const [lean, balanced] = (["lean", "balanced"] as const).map(
      (preset) => designed(["postgres"], preset).target,
    );
    expect(lean).toMatchObject({
      compute: "app-service",
      components: {
        compute: { service: "app-service", monthlyCostUsd: 12.41, config: { sku: "B1" } },
      },
    });
    expect(lean?.components.compute?.why).toMatch(/each deploy.*a minute or two/i);
    expect(balanced?.compute).toBe("container-apps");
    expect(balanced?.components.compute?.why).toMatch(/old version.*until the new one/);
    expect(lean?.components.edge?.why).not.toContain("Container Apps");
  });

  it("is of the database that is built, with its storage", () => {
    const { target } = designed(["postgres"], "balanced");
    const price = (sets: string[]) =>
      applyAzureOverrides(target, sets).target.components.database?.monthlyCostUsd;
    expect(files(target)["database.tf"]).toMatch(/sku_name\s+= "B_Standard_B2s"/);
    expect(price([])).toBeCloseTo(49.64 + 3.68 + 0.5);
    expect(price(["database.sku=B_Standard_B2ms"])).toBeCloseTo(99.28 + 3.68 + 0.5);
    expect(price(["database.sku=GP_Standard_D2ds_v5"])).toBeCloseTo(129.94 + 3.68 + 0.5);
  });

  /**
   * A month of each size in East US 2, by Azure's own price list
   * (https://prices.azure.com/api/retail/prices, 730 hours a month).
   */
  const LISTED: Record<string, Record<string, number>> = {
    postgres: {
      B_Standard_B1ms: 12.41,
      B_Standard_B2s: 49.64,
      B_Standard_B2ms: 99.28,
      GP_Standard_D2ds_v5: 129.94,
      GP_Standard_D4ds_v5: 259.88,
      MO_Standard_E2ds_v5: 182.5,
    },
    mysql: {
      B_Standard_B1ms: 12.41,
      B_Standard_B2s: 49.64,
      GP_Standard_D2ads_v5: 124.83,
      GP_Standard_D8ads_v5: 499.32,
      MO_Standard_E4ads_v5: 344.85,
    },
    cache: {
      Balanced_B0: 11.68,
      Balanced_B1: 23.36,
      Balanced_B5: 113.88,
      MemoryOptimized_M10: 157.68,
    },
    "app-service": { B1: 12.41, B2: 24.82, P0v3: 56.58, P1v3: 113.15 },
    "vm-compose": { Standard_B2ats_v2: 6.86, Standard_B2as_v2: 54.9, Standard_D2as_v5: 62.78 },
  };
  const PRESETS = ["lean", "balanced", "production-ha"] as const;
  const listed = (kind: string, size = "") => {
    const price = LISTED[kind]?.[size];
    if (price === undefined) throw new Error(`The files have ${size || "no size"} for ${kind}.`);
    return price;
  };
  const read = (text: string, pattern: RegExp) => pattern.exec(text)?.[1] ?? "";
  /** Each of `one` with each of `other`. */
  const pairs = (one: readonly string[][], other: readonly string[][]) =>
    one.flatMap((left) => other.map((right) => [...left, ...right]));
  const each = (path: string, values: readonly (string | number | boolean)[]) => [
    [],
    ...values.map((value) => [`${path}=${value}`]),
  ];
  const changed = (services: string[], preset: AzurePreset, sets: string[]) =>
    applyAzureOverrides(designed(services, preset).target, sets);

  it.each(["postgres", "mysql"])(
    "is of the %s server in the files, whatever changes its size (#558)",
    (kind) => {
      const settings = pairs(
        each("database.sku", Object.keys(LISTED[kind] ?? {})),
        pairs(each("database.zoneRedundant", [true, false]), each("database.storageGb", [64, 512])),
      );
      for (const preset of PRESETS) {
        for (const sets of settings) {
          const { target } = changed([kind], preset, sets);
          const { "database.tf": text = "" } = files(target);
          const megabytes = Number(read(text, /storage_mb\s+= (\d+)/));
          const disk = megabytes / 1024 || Number(read(text, /size_gb\s+= (\d+)/));
          const servers = text.includes('mode = "ZoneRedundant"') ? 2 : 1;
          const server = listed(kind, read(text, /sku_name\s+= "(.+)"/));
          const by = [preset, ...sets].join(" ");
          expect(target.components.database?.monthlyCostUsd, by).toBeCloseTo(
            servers * (server + 0.115 * disk) + 0.5,
            1,
          );
        }
      }
    },
  );

  it("is of the cache in the files, whatever changes its size (#558)", () => {
    const settings = pairs(
      each("cache.sku", Object.keys(LISTED.cache ?? {})),
      each("cache.highAvailability", [true, false]),
    );
    for (const preset of PRESETS) {
      for (const sets of settings) {
        const { target } = changed(["redis"], preset, sets);
        const { "cache.tf": text = "" } = files(target);
        const nodes = /highAvailability\s+= "Enabled"/.test(text) ? 2 : 1;
        const node = listed("cache", read(text, /sku = \{\s+name = "(.+)"/));
        const by = [preset, ...sets].join(" ");
        const price = target.components.cache?.monthlyCostUsd;
        expect(price, by).toBeCloseTo(nodes * node + PRIVATE_ADDRESS, 1);
      }
    }
  });

  it("is of the compute in the files, whatever changes its size (#558)", () => {
    const price = {
      "app-service": (text: string) => listed("app-service", read(text, /sku_name\s+= "(.+)"/)),
      // With its disk and its address.
      "vm-compose": (text: string) =>
        listed("vm-compose", read(text, /\n {2}size\s+= "(.+)"/)) + 1.54 + 3.65,
      // Of the copies that always run, by their size; without one, a third of a copy.
      "container-apps": (text: string) => {
        const copies = Number(read(text, /min_replicas = (\d+)/));
        const cpu = Number(read(text, /cpu\s+= ([\d.]+)/));
        const memory = Number(read(text, /memory = "([\d.]+)Gi"/));
        return (copies || 1 / 3) * (32.2 * cpu + 7.9 * memory) + 25.55;
      },
    };
    const settings = {
      "app-service": each("compute.sku", Object.keys(LISTED["app-service"] ?? {})),
      "vm-compose": each("compute.vmSize", Object.keys(LISTED["vm-compose"] ?? {})),
      "container-apps": pairs(each("compute.minReplicas", [0, 1, 2, 5]), [
        [],
        ["compute.cpu=0.25", "compute.memoryGb=0.5"],
        ["compute.cpu=2", "compute.memoryGb=4"],
      ]),
    };
    for (const preset of PRESETS) {
      for (const kind of ["app-service", "vm-compose", "container-apps"] as const) {
        for (const sets of settings[kind]) {
          const { target } = changed([], preset, [`compute=${kind}`, ...sets]);
          const { "compute.tf": text = "" } = files(target);
          const by = [preset, kind, ...sets].join(" ");
          expect(target.components.compute?.monthlyCostUsd, by).toBeCloseTo(price[kind](text), 1);
        }
      }
    }
  });

  it("says of a size without a price that it isn't in the total, and guesses none (#558)", () => {
    for (const [services, flag, component, rest] of [
      // The disk has a price of its own.
      [["postgres"], "database.sku=GP_Standard_D2s_v9", "database", 3.68 + 0.5],
      [["mysql"], "database.sku=GP_Standard_D2s_v9", "database", 3.68 + 0.5],
      [["redis"], "cache.sku=Balanced_B2", "cache", PRIVATE_ADDRESS],
      [[], "compute.sku=S1", "compute", 0],
    ] as const) {
      const { target, warnings } = changed([...services], "lean", [flag]);
      expect(target.components[component]?.monthlyCostUsd, flag).toBeCloseTo(rest);
      expect(warnings.join("\n"), flag).toMatch(
        new RegExp(`no price for ${flag.replace("=", " ")}.*total`),
      );
    }
    expect(changed(["postgres", "redis"], "lean", []).warnings).toEqual([]);
  });

  it("is the same in an alternative as after choosing it", () => {
    for (const preset of ["lean", "balanced", "production-ha"] as const) {
      const { target } = designed([], preset);
      const { alternatives = [] } = target.components.compute ?? {};
      expect(alternatives.length).toBeGreaterThan(0);
      for (const { service, monthlyCostUsd } of alternatives) {
        const { components } = applyAzureOverrides(target, [`compute=${service}`]).target;
        expect(components.compute?.monthlyCostUsd, `${preset} ${service}`).toBe(monthlyCostUsd);
      }
    }
    const larger = design([], ["compute.sku=P0v3"]).components.compute;
    expect(larger?.monthlyCostUsd).toBe(56.58);
  });

  it("comes with the settings of the compute that is chosen", () => {
    const config = (...sets: string[]) => design([], sets).components.compute?.config;
    const own = { minReplicas: 0, maxReplicas: 3, cpu: 0.5, memoryGb: 1 };
    expect(config("compute=container-apps")).toEqual(own);
    expect(config("compute.service=container-apps")).toEqual(own);
    // What was given stays, in either order.
    expect(config("compute.cpu=1", "compute=container-apps")).toEqual({ ...own, cpu: 1 });
    expect(config("compute=container-apps", "compute.cpu=1")).toEqual({ ...own, cpu: 1 });
    expect(config("compute=container-apps", "compute=app-service")).toEqual({ sku: "B1" });
  });

  it("is the other region's when the region is chosen", () => {
    const there = design(["redis"], ["region=westeurope"]).components;
    expect(there.cache?.monthlyCostUsd).toBeCloseTo((11.68 + PRIVATE_ADDRESS) * 1.08);
  });
});

describe("the names no two Azure customers can share (#540)", () => {
  const names = (subscription: string, app = "shop", environment = "prod") =>
    azureUniqueNames(app, environment, azureUniquePart(subscription, app, environment));

  it("differ between two subscriptions, two apps and two environments, and stay the same", () => {
    const mine = names("AAAAAAAA-0000-4000-8000-000000000001");
    expect(names("aaaaaaaa-0000-4000-8000-000000000001")).toEqual(mine);
    for (const other of [
      names("bbbbbbbb-0000-4000-8000-000000000001"),
      names("aaaaaaaa-0000-4000-8000-000000000001", "shop", "staging"),
      // The same letters without the dash.
      names("aaaaaaaa-0000-4000-8000-000000000001", "sho", "pprod"),
    ]) {
      for (const [kind, name] of Object.entries(mine)) {
        expect(other[kind as keyof typeof mine], kind).not.toBe(name);
      }
    }
  });

  it("keep Azure's rules, for the longest app and environment too", () => {
    for (const [app, environment] of [
      ["shop", "prod"],
      ["7", "x"],
      ["a-very-long-name-of-an-app-with-41-letters", "staging-europe-1"],
      ["ends-in-dashes-", "p-"],
    ] as const) {
      const { vault, database, webApp, storage, registry } = names("sub-1", app, environment);
      expect(vault).toMatch(/^(?!.*--)[a-z][a-z0-9-]{1,22}[a-z0-9]$/);
      // With "-drill" after it, for the server a restore drill makes.
      expect(`${database}-drill`).toMatch(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/);
      expect(webApp).toMatch(/^(?!.*--)[a-z0-9][a-z0-9-]{0,58}[a-z0-9]$/);
      expect(storage).toMatch(/^[a-z0-9]{3,24}$/);
      expect(registry).toMatch(/^[a-z0-9]{5,50}$/);
    }
  });

  it("are the same in the infrastructure and in the deploy", () => {
    const target = design(["postgres", "s3"], ["compute=app-service"]);
    const all = files(target);
    const { vault, database, webApp, storage, registry } = azureUniqueNames("shop", "prod", UNIQUE);
    expect(all["main.tf"]).toMatch(
      /unique = substr\(sha256\("\$\{lower\(.+\)\}\/shop\/prod"\), 0, 8\)/,
    );
    expect(all["secrets.tf"]).toContain(`= "${vault}"`);
    expect(all["database.tf"]).toContain(`= "${database}"`);
    expect(all["compute.tf"]).toContain(`= "${webApp}"`);
    expect(all["storage.tf"]).toContain(`= "${storage}"`);
    expect(all["main.tf"]).toContain(`= "${registry}"`);
  });
});

describe("the storage of an app on Azure (#540)", () => {
  it.each(["container-apps", "app-service", "vm-compose"])(
    "is reached inside the network by its own name, on %s",
    (compute) => {
      const all = files(design(["s3", "redis"], [`compute=${compute}`]));
      const { "storage.tf": storage = "", "cache.tf": cache = "" } = all;
      const account = "$" + "{azurerm_storage_account.app.name}";
      expect(storage).toContain(`= "${account}.blob.core.windows.net"`);
      expect(cache).toMatch(/= "\$\{azapi_resource\.cache\.name\}\..+\.redis\.azure\.net"/);
      for (const [text, of] of [
        [storage, "storage_blob"],
        [cache, "cache"],
      ] as const) {
        expect(text).toContain(`resource "azurerm_private_dns_zone_virtual_network_link" "${of}"`);
        expect(text).toContain(
          `[azurerm_private_endpoint.${of}.private_service_connection[0].private_ip_address]`,
        );
        // A zone for every account or cache would hide those of others in the user's own network.
        expect(text).not.toContain("privatelink");
      }
      expect(all["outputs.tf"]).toContain('output "storage_url"');
    },
  );

  it("is reached from App Service only over the network", () => {
    const service = (kinds: string[]) =>
      files(design(kinds, ["compute=app-service"]))["compute.tf"];
    expect(service(["s3"])).toMatch(/vnet_route_all_enabled\s+= true/);
    expect(service(["redis"])).toMatch(/vnet_route_all_enabled\s+= true/);
    expect(service([])).not.toContain("vnet_route_all_enabled");
  });

  it("is said not to speak S3", () => {
    expect(designed(["s3"]).warnings.join("\n")).toMatch(/doesn't speak S3/);
    expect(designed([]).warnings).toEqual([]);
  });
});

describe("a message queue on Azure (#540)", () => {
  it("is neither planned nor priced, and the design says what to do", () => {
    const { target, warnings } = designed(["amqp"]);
    expect(target.components).not.toHaveProperty("queues");
    expect(designed(["amqp"]).totalMonthlyUsd).toBe(designed([]).totalMonthlyUsd);
    expect(warnings.join("\n")).toMatch(/message queue.*doesn't set one up/);
  });
});

describe("PostgreSQL's extensions on Azure (#540)", () => {
  const database = (sets: string[]) => files(design(["postgres"], sets))["database.tf"] ?? "";

  it("are allowed on the server when the plan names them", () => {
    expect(database(["database.extensions=vector, uuid-ossp"])).toMatch(
      /name\s+= "azure\.extensions"\s+server_id\s+= \S+\s+value\s+= "UUID-OSSP,VECTOR"/,
    );
    expect(database([])).not.toContain("azure.extensions");
  });

  it("bring the one they are built on", () => {
    expect(database(["database.extensions=earthdistance"])).toContain('"CUBE,EARTHDISTANCE"');
    expect(database(["database.extensions=postgis_raster"])).toContain('"POSTGIS,POSTGIS_RASTER"');
  });

  it("are all those OpsCrew knows, and another is named before anything is made", () => {
    expect(database([`database.extensions=${POSTGRES_EXTENSIONS.join(",")}`])).toContain("VECTOR");
    expect(() => design(["postgres"], ["database.extensions=vector,timescaledb"])).toThrow(
      /timescaledb.*database\.extensions/,
    );
    const edited = design(["postgres"]);
    if (edited.components.database) edited.components.database.config.extensions = "pg_nonsense";
    expect(() => files(edited)).toThrow(/pg_nonsense/);
    expect(() => design(["mysql"], ["database.extensions=vector"])).toThrow(/PostgreSQL/);
  });
});

describe("an app in a network that is there already (#540)", () => {
  const VNET =
    "/subscriptions/00000000-0000-4000-8000-000000000001/resourceGroups/rg-net/providers/Microsoft.Network/virtualNetworks/core";
  const pinned = (sets: string[] = []) =>
    design(["postgres", "redis"], [`pins.existingVnetId=${VNET}`, ...sets]);

  it("has subnets of its own there, checked before the approval", () => {
    const { "network.tf": network = "", "variables.tf": variables = "" } = files(
      pinned(["network.appSubnetCidr=10.1.4.0/23"]),
    );
    for (const name of ["app", "db", "pe"]) {
      expect(network).toContain(`"snet-${name}-shop-prod"`);
    }
    expect(network).toContain('data "azurerm_subnet" "others"');
    expect(network.match(/precondition \{/g)).toHaveLength(3);
    expect(variables).toContain('default     = "10.1.4.0/23"');
    // A network of the app's own needs none of it.
    const own = files(design(["postgres", "redis"]))["network.tf"] ?? "";
    expect(own).not.toMatch(/precondition|data "/);
    expect(own).toContain('"snet-app"');
  });

  it("refuses a range that is none", () => {
    expect(() => files(pinned(["network.dbSubnetCidr=10.1.4.0"]))).toThrow(
      /network\.dbSubnetCidr.*10\.1\.4\.0/,
    );
  });
});

describe("the deploy of an app on Azure (#540)", () => {
  const secretNames = ["DATABASE_URL", "SESSION_KEY"];

  it("names each secret and never a value", () => {
    const app = workflow(design([], ON_CONTAINER_APPS), {
      secretNames,
      appEnv: { APP_MODE: "a$(id)`b`" },
    });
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

  it("signs in with the GitHub variables of its own environment, everywhere it names them", () => {
    const own = {
      clientIdVar: "OPSCREW_STAGING_AZURE_CLIENT_ID",
      tenantIdVar: "OPSCREW_STAGING_AZURE_TENANT_ID",
      subscriptionIdVar: "OPSCREW_STAGING_AZURE_SUBSCRIPTION_ID",
    };
    for (const compute of ["container-apps", "app-service", "vm-compose"]) {
      const target = design([], [`compute=${compute}`]);
      const read = workflow(target, { secretNames, ...own }).matchAll(/vars\.(\w+)/g);
      expect(new Set([...read].map(([, name]) => name)), compute).toEqual(
        new Set(Object.values(own)),
      );
      expect(() => workflow(target, { ...own, tenantIdVar: "X }} evil" })).toThrow(
        /GitHub variable/,
      );
    }
  });

  it("sets no secret for an app without any", () => {
    expect(workflow(design([], ON_CONTAINER_APPS))).not.toMatch(/secret set|secretref|keyvaultref/);
  });

  it("refuses two variables that Azure can't tell apart, before anything is made", () => {
    const names = ["API_KEY", "api_key"];
    expect(() => workflow(design([]), { secretNames: names })).toThrow(/API_KEY.*Rename one/);
  });
});

const SERVER =
  "/subscriptions/sub-1/resourceGroups/rg-opscrew-shop-prod/providers/Microsoft.DBforMySQL/flexibleServers/opscrew-shop-prod-0a1b2c3d-db?api-version=2024-12-30";
const INSTANCE = "rg-opscrew-shop-prod/mysql/opscrew-shop-prod-0a1b2c3d-db";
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
    const { vault } = azureUniqueNames("shop", "prod", azureUniquePart("SUB-1", "shop", "prod"));
    expect(asked[0]?.url).toContain(`/providers/Microsoft.KeyVault/vaults/${vault}?`);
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

describe("the variables of an app that runs at Azure (#540)", () => {
  const app = { region: "westeurope", appName: "shop", environment: "prod" };
  const none = { settings: {}, former: {} };
  const GROUP =
    "https://management.azure.com/subscriptions/sub-1/resourceGroups/rg-opscrew-shop-prod/providers";
  const CONTAINER_APP = `${GROUP}/Microsoft.App/containerApps/opscrew-shop-prod`;
  const TEAM = "https://kv-team.vault.azure.net";
  const names = azureUniqueNames("shop", "prod", azureUniquePart("sub-1", "shop", "prod"));
  /** The web app's address; OpsCrew 0.2.17 gave it a name without a part of its own. */
  const site = (name: string) => `${GROUP}/Microsoft.Web/sites/${name}/config`;

  /** An Azure that has `there` at its addresses, a value or an answer each, and nothing else. */
  const holding = (there: Record<string, unknown>, env?: Record<string, string>) =>
    connect(({ url }) => {
      const found = there[url.split("?")[0] ?? ""];
      if (found instanceof Response) return found.clone();
      return found === undefined
        ? answer({ error: { code: "ResourceNotFound" } }, 404)
        : answer(found);
    }, env);
  /** A Key Vault with `secrets`, for {@link holding}. */
  const vault = (at: string, secrets: Record<string, string>) => ({
    [`${at}/secrets`]: {
      value: Object.keys(secrets).map((name) => ({ id: `${at}/secrets/${name}` })),
    },
    ...Object.fromEntries(
      Object.entries(secrets).map(([name, value]) => [`${at}/secrets/${name}`, { value }]),
    ),
  });
  const denied = (action: string) =>
    answer(
      {
        error: {
          code: "AuthorizationFailed",
          message: `The client 'c' with object id 'o' does not have authorization to perform action '${action}' over scope '/subscriptions/sub-1/resourceGroups/rg-opscrew-shop-prod'.`,
        },
      },
      403,
    );

  const containerApp = (container: object, configuration: object = {}, template: object = {}) => ({
    properties: {
      configuration,
      template: {
        containers: [{ name: "app", image: "shop.azurecr.io/shop:1", ...container }],
        ...template,
      },
    },
  });

  it("are compared on Container Apps with the Key Vault, and only names come back", async () => {
    const env = [
      { name: "DATABASE_URL", secretRef: "database-url" },
      { name: "MAIL_KEY", value: "mail-by-hand" },
      { name: "SMTP_KEY", secretRef: "smtp" },
      { name: "SAME", value: "same-by-hand" },
      { name: "SHARED", secretRef: "shared" },
      { name: "APP_ENV", value: "staging" },
      { name: "LOG_CHANNEL", value: "stderr" },
      { name: "OCTANE_SERVER", value: "swoole" },
      { name: "EMPTY", value: "" },
    ];
    const secrets = [
      { name: "database-url", keyVaultUrl: `${VAULT}/secrets/DATABASE-URL`, identity: "i" },
      { name: "shared", keyVaultUrl: `${TEAM}/secrets/shared/7`, identity: "i" },
      { name: "smtp" },
    ];
    const { connector, asked, hidden } = holding({
      [CONTAINER_APP]: containerApp({ env }, { secrets }),
      [`${CONTAINER_APP}/listSecrets`]: { value: [{ name: "smtp", value: "smtp-by-hand" }] },
      ...vault(VAULT, {
        "DATABASE-URL": "stored",
        "SMTP-KEY": "stored-smtp",
        SAME: "same-by-hand",
      }),
      [`${TEAM}/secrets/shared/7`]: { value: "the-team's" },
    });
    const input = { ...app, computeKind: "container-apps" };
    const settings = { APP_ENV: "production", LOG_CHANNEL: "stderr" };
    const former = { OCTANE_SERVER: ["swoole"] };
    const running = await connector.runningVariables?.({ ...input, settings, former });
    expect(running).toEqual([
      { name: "MAIL_KEY", state: "only-there" },
      { name: "SMTP_KEY", state: "differs" },
      { name: "SAME", state: "stored" },
      { name: "SHARED", state: "only-there" },
      { name: "APP_ENV", state: "differs" },
      { name: "OCTANE_SERVER", state: "former" },
    ]);
    expect(
      await connector.earlierSecrets?.({
        ...input,
        names: ["DATABASE_URL", "MAIL_KEY", "SMTP_KEY", "SHARED", "EMPTY"],
      }),
    ).toEqual([
      { name: "MAIL_KEY", value: "mail-by-hand" },
      { name: "SMTP_KEY", value: "smtp-by-hand" },
      { name: "SHARED", value: "the-team's" },
    ]);
    for (const value of [
      "mail-by-hand",
      "smtp-by-hand",
      "same-by-hand",
      "stored-smtp",
      "the-team's",
    ]) {
      expect(hidden).toContain(value);
      expect(JSON.stringify([running, asked])).not.toContain(value);
    }
  });

  it("aren't the port of what Azure shows until the first deploy", async () => {
    const env = [{ name: "ASPNETCORE_HTTP_PORTS", value: "3000" }];
    const input = { ...app, ...none, computeKind: "container-apps" };
    const at = (image: string) =>
      holding({
        ...vault(VAULT, {}),
        [CONTAINER_APP]: containerApp({ image, env }),
      }).connector.runningVariables?.(input);
    expect(await at("mcr.microsoft.com/dotnet/samples:aspnetapp")).toEqual([]);
    expect(await at("shop.azurecr.io/shop:1")).toEqual([
      { name: "ASPNETCORE_HTTP_PORTS", state: "only-there" },
    ]);
  });

  it("can't be read when a connected service gives the Container App them", async () => {
    const template = { serviceBinds: [{ name: "redis", serviceId: "/x" }] };
    const { connector } = holding({ [CONTAINER_APP]: containerApp({}, {}, template) });
    await expect(
      connector.runningVariables?.({ ...app, ...none, computeKind: "container-apps" }),
    ).rejects.toMatchObject({
      message: expect.stringMatching(/service connect.*redis.*can't read/is),
      hint: expect.stringMatching(/app\.env.*disconnect/is),
    });
  });

  it.each([
    ["now", names.webApp],
    ["by OpsCrew 0.2.17", "opscrew-shop-prod"],
  ])("are read on App Service, named as %s, with its connection strings", async (_by, name) => {
    const { connector } = holding({
      ...vault(VAULT, { "DATABASE-URL": "stored" }),
      [`${TEAM}/secrets/shared`]: { value: "the-team's" },
      [`${site(name)}/appsettings/list`]: {
        properties: {
          ASPNETCORE_HTTP_PORTS: "3000",
          WEBSITES_PORT: "3000",
          DOCKER_REGISTRY_SERVER_URL: "https://shop.azurecr.io",
          DATABASE_URL: `@Microsoft.KeyVault(SecretUri=${VAULT}/secrets/DATABASE-URL)`,
          MAIL_KEY: "mail-by-hand",
          SHARED: "@Microsoft.KeyVault(VaultName=kv-team;SecretName=shared)",
        },
      },
      [`${site(name)}/connectionstrings/list`]: {
        properties: {
          main: { value: "Server=db", type: "SQLAzure" },
          old: { value: "x", type: "SQLServer" },
        },
      },
    });
    const input = { ...app, computeKind: "app-service" };
    expect(await connector.runningVariables?.({ ...input, ...none })).toEqual(
      ["MAIL_KEY", "SHARED", "SQLAZURECONNSTR_main", "SQLCONNSTR_old"].map((one) => ({
        name: one,
        state: "only-there",
      })),
    );
    expect(
      await connector.earlierSecrets?.({ ...input, names: ["SHARED", "SQLAZURECONNSTR_main"] }),
    ).toEqual([
      { name: "SHARED", value: "the-team's" },
      { name: "SQLAZURECONNSTR_main", value: "Server=db" },
    ]);
  });

  it("are unknown, not none, when Azure doesn't have the app", async () => {
    for (const computeKind of ["container-apps", "app-service"]) {
      const input = { ...app, ...none, computeKind };
      expect(await holding({}).connector.runningVariables?.(input)).toBeUndefined();
      expect(await holding({}).connector.earlierSecrets?.({ ...input, names: ["A"] })).toEqual([]);
    }
  });

  it.each([
    ["container-apps", CONTAINER_APP, "Microsoft.App/containerApps/read"],
    [
      "container-apps",
      `${CONTAINER_APP}/listSecrets`,
      "Microsoft.App/containerApps/listSecrets/action",
    ],
    [
      "app-service",
      `${site(names.webApp)}/appsettings/list`,
      "Microsoft.Web/sites/config/list/action",
    ],
  ])(
    "say which permission is missing on %s, and where to give it: %s",
    async (computeKind, at, action) => {
      const input = { ...app, ...none, computeKind };
      const env = [{ name: "SMTP_KEY", secretRef: "smtp" }];
      const there = { [CONTAINER_APP]: containerApp({ env }, { secrets: [{ name: "smtp" }] }) };
      const refused = holding({ ...there, [at]: denied(action) }).connector;
      await expect(refused.runningVariables?.(input)).rejects.toMatchObject({
        message: expect.stringContaining("HTTP 403"),
        hint: expect.stringMatching(
          new RegExp(`${action}.*Access control \\(IAM\\).*rg-opscrew-shop-prod`, "s"),
        ),
      });
      // Another reason for a 403 isn't a missing role.
      const off = holding({
        ...there,
        [at]: answer({ error: { code: "RequestDisallowedByPolicy" } }, 403),
      });
      await expect(off.connector.runningVariables?.(input)).rejects.not.toMatchObject({
        hint: expect.anything(),
      });
    },
  );

  it("say so when the identity may not read a Key Vault's values", async () => {
    const { connector } = holding({
      ...vault(VAULT, { MAIL: "stored" }),
      [`${VAULT}/secrets/MAIL`]: answer({ error: { code: "Forbidden" } }, 403),
      [CONTAINER_APP]: containerApp({ env: [{ name: "MAIL", value: "by-hand" }] }),
    });
    await expect(
      connector.runningVariables?.({ ...app, ...none, computeKind: "container-apps" }),
    ).rejects.toMatchObject({ hint: expect.stringContaining("Key Vault Secrets Officer") });
  });

  it("are looked for in the app's own vault, not the one OpsCrew 0.2.17 made", async () => {
    const suffix = createHash("sha256").update("shop:prod").digest("hex").slice(0, 6);
    const before = `https://kv-shop-prod-${suffix}.vault.azure.net`;
    const { connector } = holding(
      {
        ...vault(before, { MAIL: "old" }),
        [CONTAINER_APP]: containerApp({ env: [{ name: "MAIL", value: "by-hand" }] }),
      },
      { AZURE_KEY_VAULT_URL: `${before}/` },
    );
    expect(await connector.storedSecrets?.({ ...app, names: ["MAIL"] })).toEqual([]);
    expect(
      await connector.runningVariables?.({ ...app, ...none, computeKind: "container-apps" }),
    ).toEqual([{ name: "MAIL", state: "only-there" }]);
  });
});
