/**
 * A fake of Azure's Resource Manager for tests: it keeps what the infrastructure engine's providers
 * make and gives it back as Azure does, with the values that Azure fills in by itself (a database
 * server's zone, a server's trusted launch, the service endpoint it adds to a database's subnet).
 * The next plan reads those too, so a plan that would undo one of them shows as a change.
 *
 * What Azure fills in is from Microsoft's REST reference and from what azurerm 5.16 reads.
 */
import { createHash } from "node:crypto";

type Json = Record<string, unknown>;

/** A resource by its path in small letters: Azure takes a path in any case. */
interface Resource {
  readonly path: string;
  body: Json;
}

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** `given` over `defaults`: Azure takes a null, and what isn't given, as its own default. */
function filled(defaults: unknown, given: unknown): unknown {
  if (given === null || given === undefined) return defaults;
  if (!isObject(given) || !isObject(defaults)) return given;
  const merged: Json = { ...defaults };
  for (const [key, value] of Object.entries(given)) merged[key] = filled(defaults[key], value);
  return merged;
}

const at = (value: unknown, ...keys: string[]): unknown =>
  keys.reduce<unknown>((one, key) => (isObject(one) ? one[key] : undefined), value);

/** The same id for the same thing, so a value that Azure makes once stays the same. */
function guid(of: string): string {
  const hex = createHash("sha256").update(of.toLowerCase()).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** `/…/providers/Microsoft.X/type/name/sub/name` as its type (small letters) and its names. */
function kindOf(path: string): { type: string; names: string[] } {
  if (!path.toLowerCase().includes("/providers/")) {
    return { type: "microsoft.resources/resourcegroups", names: [path.split("/").at(-1) ?? ""] };
  }
  const after = path.slice(path.toLowerCase().lastIndexOf("/providers/") + "/providers/".length);
  const [namespace = "", ...rest] = after.split("/");
  return {
    type: [namespace, ...rest.filter((_, index) => index % 2 === 0)].join("/").toLowerCase(),
    names: rest.filter((_, index) => index % 2 === 1),
  };
}

const parentOf = (path: string) => path.split("/").slice(0, -2).join("/");

const OFF = { level: "Off" };
/** What a web app has for each part of its settings that nobody gave. */
const SITE_PARTS: Record<string, Json | undefined> = {
  appsettings: {},
  authsettings: { enabled: false, configVersion: null, unauthenticatedClientAction: null },
  azurestorageaccounts: {},
  connectionstrings: {},
  slotconfignames: { appSettingNames: null, connectionStringNames: null },
  logs: {
    applicationLogs: {
      fileSystem: OFF,
      azureTableStorage: { ...OFF, sasUrl: null },
      azureBlobStorage: { ...OFF, sasUrl: null, retentionInDays: null },
    },
    httpLogs: {
      fileSystem: { retentionInMb: 35, retentionInDays: null, enabled: false },
      azureBlobStorage: { sasUrl: null, retentionInDays: null, enabled: false },
    },
    failedRequestsTracing: { enabled: false },
    detailedErrorMessages: { enabled: false },
  },
};

export class FakeResourceManager {
  readonly #resources = new Map<string, Resource>();
  readonly #roles = new Map<string, string>();
  /** What each Key Vault answers at: azurerm asks a new one until it does. */
  vault = "";
  /** The type (`microsoft.x/type`) that Azure makes none of now. */
  refuses = "";

  /** The one resource of `type` (`Microsoft.X/type`), as Azure has it. */
  one(type: string): Json {
    const found = [...this.#resources.values()].filter(
      ({ path }) => kindOf(path).type === type.toLowerCase(),
    );
    if (found[0] === undefined || found.length > 1) {
      throw new Error(`The fake Azure has ${found.length} of ${type}.`);
    }
    return found[0].body;
  }

  /** Azure's answer, or undefined for a path or an action this fake doesn't know. */
  answer(method: string, url: URL, body: Json): { status: number; body: Json } | undefined {
    const path = decodeURIComponent(url.pathname).replace(/\/+$/, "").replace(/^\/+/, "/");
    const low = path.toLowerCase();
    if (`https://${url.host}${low}/` === this.vault) return { status: 200, body: {} };
    const found = (value: Json | undefined) =>
      value === undefined
        ? { status: 404, body: { error: { code: "ResourceNotFound", message: `no ${path}` } } }
        : { status: 200, body: value };
    if (low.includes("/microsoft.authorization/roledefinitions")) return found(this.#role(url, path));
    if (method === "GET") {
      const listed = this.#list(low);
      return found(listed ?? this.#read(path));
    }
    // azurerm takes only 202 for PostgreSQL, and asks then whether it is done.
    const status = low.includes("/microsoft.dbforpostgresql/flexibleservers/") ? 202 : 200;
    if (method === "PUT") {
      if (kindOf(path).type === this.refuses) {
        return { status: 400, body: { error: { code: "Refused", message: `no ${path}` } } };
      }
      return { status, body: this.#put(path, body) };
    }
    if (method === "PATCH") {
      const had = this.#resources.get(low);
      // A server has all its settings from the start.
      if (had === undefined && !low.includes("/configurations/")) return found(undefined);
      return { status, body: this.#put(path, filled(had?.body ?? {}, body) as Json) };
    }
    if (method === "DELETE") {
      for (const one of [...this.#resources.keys()]) {
        if (one === low || one.startsWith(`${low}/`)) this.#resources.delete(one);
      }
      return { status: 200, body: {} };
    }
    if (method !== "POST") return undefined;
    // An app that has no backups.
    if (low.endsWith("/config/backup/list")) return found(undefined);
    const done = this.#act(path, low);
    return done === undefined ? undefined : found(done);
  }

  /** The kinds of checks that the Container App has. */
  probes(): string[] {
    return [...this.#resources.values()]
      .filter(({ path }) => kindOf(path).type === "microsoft.app/containerapps")
      .flatMap(({ body }) => at(body, "properties", "template", "containers") as Json[])
      .flatMap(({ probes }) => (probes ?? []) as { type: string }[])
      .map(({ type }) => type)
      .sort();
  }

  /** The app's first deploy, as its workflow changes what the plan made. */
  deploy(image: string): void {
    for (const { path, body } of this.#resources.values()) {
      const { type } = kindOf(path);
      if (type === "microsoft.app/containerapps") {
        const [container] = at(body, "properties", "template", "containers") as Json[];
        Object.assign(container ?? {}, {
          image,
          env: [{ name: "APP_SECRET", secretRef: "app-secret" }],
        });
        const [identity] = Object.keys(at(body, "identity", "userAssignedIdentities") as Json);
        Object.assign(at(body, "properties", "configuration") as Json, {
          secrets: [
            { name: "app-secret", keyVaultUrl: `${this.vault}secrets/APP-SECRET`, identity },
          ],
        });
      }
      if (type === "microsoft.web/sites/config" && path.endsWith("/web")) {
        Object.assign(body.properties as Json, { linuxFxVersion: `DOCKER|${image}` });
      }
      if (type === "microsoft.web/sites/config" && path.endsWith("/appsettings")) {
        Object.assign(body.properties as Json, { OPSCREW_DEPLOY: "1-1", PORT: "3000" });
      }
    }
  }

  /** Another schedule and command of a job, which the app's deploy gives it. */
  reschedule(cronExpression: string): void {
    // Beside the one that runs the release command, which has no schedule.
    const [properties] = [...this.#resources.values()]
      .filter(({ path }) => kindOf(path).type === "microsoft.app/jobs")
      .map(({ body }) => body.properties)
      .filter((one) => (at(one, "configuration") as Json).scheduleTriggerConfig !== undefined);
    if (properties === undefined) throw new Error("The fake Azure has no scheduled job.");
    const configuration = at(properties, "configuration") as Json;
    configuration.replicaTimeout = 300;
    Object.assign(configuration.scheduleTriggerConfig as Json, { cronExpression });
    const [container] = at(properties, "template", "containers") as Json[];
    Object.assign(container ?? {}, { image: "shop.azurecr.io/shop:1", args: ["node", "r.js"] });
  }

  /** What somebody adds to the deployed app in Azure's portal. */
  setByHand(): void {
    for (const { path, body } of [...this.#resources.values()]) {
      const { type } = kindOf(path);
      if (type === "microsoft.app/containerapps") {
        const [container] = at(body, "properties", "template", "containers") as Json[];
        const env = (container?.env ?? []) as Json[];
        env.push({ name: "MAIL_KEY", value: "by-hand" }, { name: "SMTP_KEY", secretRef: "smtp" });
        const secrets = at(body, "properties", "configuration", "secrets") as Json[];
        secrets.push({ name: "smtp", value: "by-hand" });
      }
      if (type === "microsoft.web/sites/config" && path.endsWith("/appsettings")) {
        Object.assign(body.properties as Json, { MAIL_KEY: "by-hand" });
      }
      if (type === "microsoft.web/sites") {
        const properties = { main: { value: "Server=by-hand", type: "SQLAzure" } };
        this.#put(`${path}/config/connectionstrings`, { properties });
      }
    }
  }

  /**
   * What a database's server is after a while, by Azure's doing or its user's: its disk has grown to
   * 128 GB, it runs in its standby's zone since a failure, on a newer version, and with settings of
   * the user's own.
   */
  ageDatabase(engine: "postgres" | "mysql"): void {
    const mysql = engine === "mysql";
    const server = this.one(`Microsoft.DBfor${mysql ? "MySQL" : "PostgreSQL"}/flexibleServers`);
    const properties = server.properties as Json;
    const standby = properties.highAvailability as Json;
    [properties.availabilityZone, standby.standbyAvailabilityZone] = [
      standby.standbyAvailabilityZone,
      properties.availabilityZone,
    ];
    properties.version = mysql ? "9.5" : "17";
    properties.maintenanceWindow = {
      customWindow: "Enabled",
      dayOfWeek: 3,
      startHour: 2,
      startMinute: 0,
    };
    Object.assign(
      properties.storage as Json,
      { storageSizeGB: 128 },
      mysql ? { autoIoScaling: "Enabled", iops: 684 } : { autoGrow: "Enabled", iops: 500, tier: "P10" },
    );
  }

  #role(url: URL, path: string): Json | undefined {
    const wanted = /roleName eq '([^']+)'/.exec(url.searchParams.get("$filter") ?? "")?.[1];
    const role = (name: string) => ({
      id: `/providers/Microsoft.Authorization/roleDefinitions/${guid(name)}`,
      name: guid(name),
      type: "Microsoft.Authorization/roleDefinitions",
      properties: { roleName: name, type: "BuiltInRole", permissions: [], assignableScopes: ["/"] },
    });
    if (wanted !== undefined) {
      this.#roles.set(guid(wanted), wanted);
      return { value: [role(wanted)] };
    }
    const name = this.#roles.get(path.split("/").at(-1) ?? "");
    return name === undefined ? undefined : role(name);
  }

  #list(low: string): Json | undefined {
    const last = low.split("/").at(-1) ?? "";
    const lists = ["workspaces", "deletedworkspaces", "privatednszonegroups", "replications"];
    if (!lists.includes(last)) return undefined;
    const value = [...this.#resources.values()]
      .filter(({ path }) => kindOf(path).type === `microsoft.operationalinsights/${last}`)
      .map(({ body }) => body);
    return { value };
  }

  #read(path: string): Json | undefined {
    const low = path.toLowerCase();
    const known = this.#resources.get(low)?.body;
    const parent = this.#resources.get(parentOf(low));
    if (known === undefined) {
      return parent === undefined ? undefined : this.#part(path, parent.body);
    }
    if (kindOf(path).type !== "microsoft.network/virtualnetworks") return known;
    const subnets = [...this.#resources.values()]
      .filter((one) => one.path.toLowerCase().startsWith(`${low}/subnets/`))
      .map(({ body }) => body);
    return { ...known, properties: { ...(known.properties as Json), subnets } };
  }

  /** What Azure makes with a resource, and has under it. */
  #part(path: string, parent: Json): Json | undefined {
    const { type, names } = kindOf(path);
    const name = names.at(-1) ?? "";
    const part = (properties: Json) => ({ id: path, name, type, properties });
    if (type === "microsoft.web/sites/config") {
      const properties = SITE_PARTS[name.toLowerCase()];
      return properties === undefined ? undefined : part(structuredClone(properties));
    }
    if (type === "microsoft.web/sites/basicpublishingcredentialspolicies") {
      return part({ allow: true });
    }
    if (type === "microsoft.storage/storageaccounts/blobservices") {
      return part({ cors: { corsRules: [] }, deleteRetentionPolicy: { enabled: false } });
    }
    if (type === "microsoft.storage/storageaccounts/fileservices") {
      return part({
        cors: { corsRules: [] },
        protocolSettings: { smb: {} },
        shareDeleteRetentionPolicy: { enabled: true, days: 7 },
      });
    }
    if (type === "microsoft.storage/storageaccounts/accountmigrations") {
      return part({ migrationStatus: "None", targetSkuName: "" });
    }
    if (type === "microsoft.network/privatednszones/soa") {
      return part({
        fqdn: `${String(parent.name)}.`,
        ttl: 3600,
        soaRecord: {
          email: "azureprivatedns-host.microsoft.com",
          expireTime: 2419200,
          host: "azureprivatedns.net",
          minimumTtl: 10,
          refreshTime: 3600,
          retryTime: 300,
          serialNumber: 1,
        },
      });
    }
    return undefined;
  }

  #act(path: string, low: string): Json | undefined {
    const parts = low.split("/");
    const last = parts.at(-1);
    if (last === "checknameavailability") return { nameAvailable: true };
    const parent = path.split("/").slice(0, -1).join("/");
    const had = this.#resources.get(parent.toLowerCase());
    if (last === "sharedkeys" && had !== undefined) return { primarySharedKey: guid(parent) };
    if (last === "listkeys" && had !== undefined) {
      const value = Buffer.from(guid(parent)).toString("base64");
      return { keys: ["key1", "key2"].map((keyName) => ({ keyName, permissions: "FULL", value })) };
    }
    if (last === "listsecrets" && had !== undefined) {
      return { value: at(had.body, "properties", "configuration", "secrets") ?? [] };
    }
    if (last !== "list" || !low.includes("/microsoft.web/sites/")) return undefined;
    if (parts.at(-2) !== "publishingcredentials") return this.#read(parent);
    const site = kindOf(parent).names[0];
    return {
      id: parent,
      name: site,
      type: "Microsoft.Web/sites/publishingcredentials",
      properties: {
        publishingUserName: `$${site}`,
        publishingPassword: guid(`${site}-publishing`),
        scmUri: `https://${site}.scm.azurewebsites.net`,
      },
    };
  }

  #put(path: string, given: Json): Json {
    const { type, names } = kindOf(path);
    const name = names.at(-1) ?? "";
    const body = filled(this.#fills(path, type, name, given), given) as Json;
    Object.assign(body, { id: path, name, type: body.type ?? type });
    if (!isObject(body.properties)) body.properties = {};
    const properties = body.properties as Json;
    const inWeb = type.startsWith("microsoft.web/sites");
    if (!inWeb) properties.provisioningState = "Succeeded";
    const identities = at(given, "identity", "userAssignedIdentities");
    if (isObject(identities)) {
      const filledIn = Object.keys(identities).map((id) => [
        id,
        { principalId: guid(`${id}/principal`), clientId: guid(`${id}/client`) },
      ]);
      (body.identity as Json).userAssignedIdentities = Object.fromEntries(filledIn);
    }
    // azurerm sends an empty one when the server has no such ability; Azure keeps none.
    if (Object.keys((properties.additionalCapabilities ?? {}) as Json).length === 0) {
      delete properties.additionalCapabilities;
    }
    // Azure gives no password or key back.
    delete properties.administratorLoginPassword;
    delete (at(properties, "appLogsConfiguration", "logAnalyticsConfiguration") as Json | undefined)
      ?.sharedKey;
    this.#resources.set(path.toLowerCase(), { path, body });
    this.#beside(path, type, body);
    return body;
  }

  /** What Azure makes or changes beside the resource it was asked for. */
  #beside(path: string, type: string, body: Json): void {
    const properties = body.properties as Json;
    if (type === "microsoft.web/sites") {
      const { appSettings, ...web } = (properties.siteConfig ?? {}) as Json & {
        appSettings?: { name: string; value: string }[];
      };
      this.#put(`${path}/config/web`, { properties: web });
      if (appSettings !== undefined) {
        const settings = Object.fromEntries(appSettings.map((one) => [one.name, one.value]));
        this.#put(`${path}/config/appsettings`, { properties: settings });
      }
      // Azure says nothing of the settings where it answers for the site itself.
      properties.siteConfig = null;
    }
    if (type.endsWith("/flexibleservers")) {
      const id = at(properties, "network", "delegatedSubnetResourceId");
      const subnet = this.#resources.get(String(id).toLowerCase());
      // The server's own backups go to Azure's storage through it.
      if (subnet !== undefined) {
        Object.assign(subnet.body.properties as Json, {
          serviceEndpoints: [
            {
              provisioningState: "Succeeded",
              service: "Microsoft.Storage",
              locations: [body.location],
            },
          ],
        });
      }
    }
    if (type === "microsoft.network/privateendpoints") {
      this.#put(String(at((properties.networkInterfaces as Json[])[0], "id")), {
        location: body.location,
        properties: {
          ipConfigurations: [
            {
              name: "privateEndpointIpConfig",
              properties: { privateIPAddress: "10.42.12.4", subnet: properties.subnet },
            },
          ],
        },
      });
    }
    if (type === "microsoft.compute/virtualmachines") {
      const disk = at(properties, "storageProfile", "osDisk") as Json;
      this.#put(String(at(disk, "managedDisk", "id")), {
        location: body.location,
        sku: { name: at(disk, "managedDisk", "storageAccountType"), tier: "Standard" },
        properties: { diskSizeGB: 30, osType: "Linux", diskState: "Attached", createOption: "FromImage" },
      });
    }
  }

  /** The values that Azure gives a resource of `type` where `given` has none. */
  #fills(path: string, type: string, name: string, given: Json): Json {
    const location = String(given.location ?? "westeurope");
    const group = path.split("/").slice(0, 5).join("/");
    const known: Record<string, () => Json> = {
      "microsoft.network/virtualnetworks": () => ({
        properties: { enableDdosProtection: false, resourceGuid: guid(path) },
      }),
      "microsoft.network/virtualnetworks/subnets": () => ({
        properties: {
          delegations: [],
          privateEndpointNetworkPolicies: "Disabled",
          privateLinkServiceNetworkPolicies: "Enabled",
          serviceEndpoints: [],
        },
      }),
      "microsoft.network/publicipaddresses": () => {
        const label = at(given, "properties", "dnsSettings", "domainNameLabel");
        const fqdn = `${String(label)}.${location}.cloudapp.azure.com`;
        return {
          sku: { tier: "Regional" },
          properties: {
            ddosSettings: { protectionMode: "VirtualNetworkInherited" },
            idleTimeoutInMinutes: 4,
            ipAddress: "192.0.2.10",
            ipTags: [],
            publicIPAddressVersion: "IPv4",
            ...(label === undefined ? {} : { dnsSettings: { fqdn } }),
          },
        };
      },
      "microsoft.network/networkinterfaces": () => ({
        properties: {
          auxiliaryMode: "None",
          dnsSettings: { dnsServers: [], appliedDnsServers: [] },
          enableAcceleratedNetworking: false,
          enableIPForwarding: false,
          macAddress: "00-0D-3A-00-00-01",
        },
      }),
      "microsoft.network/privateendpoints": () => ({
        properties: {
          customDnsConfigs: [],
          customNetworkInterfaceName: "",
          ipConfigurations: [],
          manualPrivateLinkServiceConnections: [],
          networkInterfaces: [
            { id: `${group}/providers/Microsoft.Network/networkInterfaces/${name}.nic.${guid(path)}` },
          ],
        },
      }),
      "microsoft.network/privatednszones": () => ({
        location: "global",
        properties: {
          maxNumberOfRecordSets: 25000,
          maxNumberOfVirtualNetworkLinks: 1000,
          maxNumberOfVirtualNetworkLinksWithRegistration: 100,
          numberOfRecordSets: 1,
        },
      }),
      "microsoft.network/privatednszones/virtualnetworklinks": () => ({
        location: "global",
        properties: {
          registrationEnabled: false,
          resolutionPolicy: "Default",
          virtualNetworkLinkState: "Completed",
        },
      }),
      "microsoft.network/privatednszones/a": () => ({
        properties: { fqdn: `${path.split("/")[8]}.`, isAutoRegistered: false },
      }),
      "microsoft.managedidentity/userassignedidentities": () => ({
        properties: {
          clientId: guid(`${path}/client`),
          principalId: guid(`${path}/principal`),
          tenantId: guid("tenant"),
        },
      }),
      "microsoft.authorization/roleassignments": () => ({
        properties: {
          principalType: "ServicePrincipal",
          scope: path.slice(0, path.toLowerCase().indexOf("/providers/microsoft.authorization/")),
        },
      }),
      "microsoft.operationalinsights/workspaces": () => ({
        properties: {
          customerId: guid(path),
          features: { enableLogAccessUsingOnlyResourcePermissions: true, legacy: 0 },
          publicNetworkAccessForIngestion: "Enabled",
          publicNetworkAccessForQuery: "Enabled",
          workspaceCapping: { dailyQuotaGb: -1 },
        },
      }),
      "microsoft.keyvault/vaults": () => ({ properties: { vaultUri: this.vault } }),
      "microsoft.containerregistry/registries": () => ({
        sku: { tier: at(given, "sku", "name") },
        properties: {
          adminUserEnabled: false,
          anonymousPullEnabled: false,
          dataEndpointEnabled: false,
          dataEndpointHostNames: [],
          encryption: { status: "disabled" },
          loginServer: `${name}.azurecr.io`,
          networkRuleBypassOptions: "AzureServices",
          policies: {
            exportPolicy: { status: "enabled" },
            quarantinePolicy: { status: "disabled" },
            retentionPolicy: { days: 7, status: "disabled" },
            trustPolicy: { status: "disabled", type: "Notary" },
          },
          publicNetworkAccess: "Enabled",
          roleAssignmentMode: "LegacyRegistryPermissions",
          zoneRedundancy: "Disabled",
        },
      }),
      "microsoft.storage/storageaccounts": () => ({
        sku: { tier: "Standard" },
        properties: {
          accessTier: "Hot",
          encryption: {
            keySource: "Microsoft.Storage",
            services: {
              blob: { enabled: true, keyType: "Account" },
              file: { enabled: true, keyType: "Account" },
            },
          },
          networkAcls: {
            bypass: "AzureServices",
            defaultAction: "Allow",
            ipRules: [],
            virtualNetworkRules: [],
          },
          primaryEndpoints: Object.fromEntries(
            ["blob", "dfs", "file", "queue", "table", "web"].map((one) => [
              one,
              `https://${name}.${one}.core.windows.net/`,
            ]),
          ),
          primaryLocation: location,
          statusOfPrimary: "available",
        },
      }),
      "microsoft.app/managedenvironments": () => ({
        properties: {
          customDomainConfiguration: { customDomainVerificationId: guid("domains") },
          defaultDomain: `kind-${guid(path).slice(0, 8)}.${location}.azurecontainerapps.io`,
          infrastructureResourceGroup: `ME_${name}_${location}`,
          kedaConfiguration: { version: "2.17.2" },
          peerAuthentication: { mtls: { enabled: false } },
          peerTrafficConfiguration: { encryption: { enabled: false } },
          publicNetworkAccess: "Enabled",
          staticIp: "192.0.2.20",
          vnetConfiguration: { internal: false },
          zoneRedundant: false,
        },
      }),
      "microsoft.app/containerapps": () => ({
        properties: {
          configuration: {
            activeRevisionsMode: "Single",
            identitySettings: [],
            // A worker has none.
            ...(at(given, "properties", "configuration", "ingress") === undefined
              ? {}
              : {
                  ingress: {
                    allowInsecure: false,
                    clientCertificateMode: null,
                    exposedPort: 0,
                    fqdn: `${name}.kind-1.${location}.azurecontainerapps.io`,
                    transport: "Auto",
                  },
                }),
            // Of the versions that serve nothing.
            maxInactiveRevisions: 100,
          },
          customDomainVerificationId: guid("domains"),
          latestReadyRevisionName: `${name}--0000001`,
          latestRevisionFqdn: `${name}--0000001.kind-1.${location}.azurecontainerapps.io`,
          latestRevisionName: `${name}--0000001`,
          outboundIpAddresses: ["192.0.2.21"],
          runningStatus: "Running",
          template: {
            revisionSuffix: "",
            scale: { cooldownPeriod: 300, maxReplicas: 10, minReplicas: 0, pollingInterval: 30 },
          },
        },
      }),
      "microsoft.app/jobs": () => ({
        properties: {
          configuration: { identitySettings: [] },
          eventStreamEndpoint: `https://${location}.azurecontainerapps.dev${path}/eventstream`,
          outboundIpAddresses: ["192.0.2.21"],
          runningStatus: "Ready",
        },
      }),
      "microsoft.web/serverfarms": () => ({
        kind: "linux",
        sku: { capacity: 1, family: "B", size: at(given, "sku", "name"), tier: "Basic" },
        properties: {
          elasticScaleEnabled: false,
          maximumElasticWorkerCount: 1,
          maximumNumberOfWorkers: 3,
          numberOfWorkers: 1,
          perSiteScaling: false,
          status: "Ready",
          targetWorkerCount: 0,
          zoneRedundant: false,
        },
      }),
      "microsoft.web/sites": () => ({
        kind: "app,linux",
        properties: {
          clientCertMode: "Required",
          customDomainVerificationId: guid("domains"),
          defaultHostName: `${name}.azurewebsites.net`,
          outboundIpAddresses: "192.0.2.30,192.0.2.31",
          possibleOutboundIpAddresses: "192.0.2.30,192.0.2.31",
          redundancyMode: "None",
          state: "Running",
        },
      }),
      "microsoft.web/sites/config": () =>
        name !== "web"
          ? {}
          : {
              properties: {
                alwaysOn: false,
                detailedErrorLoggingEnabled: false,
                elasticWebAppScaleLimit: 0,
                functionAppScaleLimit: 0,
                httpLoggingEnabled: false,
                ipSecurityRestrictions: [
                  { action: "Allow", ipAddress: "Any", name: "Allow all", priority: 2147483647 },
                ],
                logsDirectorySizeLimit: 35,
                minimumElasticInstanceCount: 1,
                numberOfWorkers: 1,
                preWarmedInstanceCount: 0,
                remoteDebuggingVersion: "VS2022",
                scmIpSecurityRestrictions: [
                  { action: "Allow", ipAddress: "Any", name: "Allow all", priority: 2147483647 },
                ],
                scmType: "None",
              },
            },
      "microsoft.compute/virtualmachines": () => ({
        properties: {
          osProfile: {
            allowExtensionOperations: true,
            linuxConfiguration: { enableVMAgentPlatformUpdates: false },
            requireGuestProvisionSignal: true,
            secrets: [],
          },
          // The default of a subscription for a server that can have it.
          securityProfile: {
            securityType: "TrustedLaunch",
            uefiSettings: { secureBootEnabled: true, vTpmEnabled: true },
          },
          storageProfile: {
            diskControllerType: "SCSI",
            osDisk: {
              diskSizeGB: 30,
              managedDisk: { id: `${group}/providers/Microsoft.Compute/disks/${name}_OsDisk_1` },
              name: `${name}_OsDisk_1`,
              osType: "Linux",
            },
          },
          vmId: guid(path),
        },
      }),
      "microsoft.dbforpostgresql/flexibleservers": () => ({
        properties: {
          // Azure puts a server in a zone of its choice.
          availabilityZone: "1",
          backup: { earliestRestoreDate: "2026-12-24T00:00:00+00:00" },
          dataEncryption: { type: "SystemManaged" },
          fullyQualifiedDomainName: `${name}.postgres.database.azure.com`,
          highAvailability:
            at(given, "properties", "highAvailability", "mode") === "ZoneRedundant"
              ? { standbyAvailabilityZone: "2", state: "Healthy" }
              : { mode: "Disabled", state: "NotEnabled" },
          maintenanceWindow: { customWindow: "Disabled", dayOfWeek: 0, startHour: 0, startMinute: 0 },
          minorVersion: "10",
          replica: { capacity: 5, role: "Primary" },
          replicationRole: "Primary",
          state: "Ready",
          storage: { autoGrow: "Disabled", iops: 120, tier: "P4", type: "" },
        },
      }),
      "microsoft.dbformysql/flexibleservers": () => ({
        properties: {
          availabilityZone: "1",
          backup: { backupIntervalHours: 24, earliestRestoreDate: "2026-12-24T00:00:00+00:00" },
          databasePort: 3306,
          fullyQualifiedDomainName: `${name}.mysql.database.azure.com`,
          highAvailability:
            at(given, "properties", "highAvailability", "mode") === "ZoneRedundant"
              ? { standbyAvailabilityZone: "2", state: "Healthy" }
              : { mode: "Disabled", standbyAvailabilityZone: "", state: "NotEnabled" },
          maintenanceWindow: { customWindow: "Disabled", dayOfWeek: 0, startHour: 0, startMinute: 0 },
          replicaCapacity: 10,
          replicationRole: "None",
          state: "Ready",
          storage: {
            autoGrow: "Enabled",
            autoIoScaling: "Disabled",
            iops: 360,
            logOnDisk: "Disabled",
            storageSku: "Premium_LRS",
          },
        },
      }),
      "microsoft.dbforpostgresql/flexibleservers/administrators": () => ({
        properties: { objectId: name },
      }),
      "microsoft.dbforpostgresql/flexibleservers/configurations": () => ({
        properties: { dataType: "Set", isDynamicConfig: true, isReadOnly: false },
      }),
      "microsoft.cache/redisenterprise": () => ({
        kind: "v2",
        properties: {
          hostName: `${name}.${location}.redis.azure.net`,
          redisVersion: "7.4",
          redundancyMode: "NR",
          resourceState: "Running",
        },
      }),
      "microsoft.cache/redisenterprise/databases": () => ({
        properties: {
          deferUpgrade: "NotDeferred",
          modules: [],
          persistence: { aofEnabled: false, rdbEnabled: false },
          redisVersion: "7.4",
          resourceState: "Running",
        },
      }),
    };
    return known[type]?.() ?? {};
  }
}
