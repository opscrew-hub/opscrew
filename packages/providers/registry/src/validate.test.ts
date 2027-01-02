import {
  CLOUD_PROVIDER_DECLARATIONS,
  type ProviderLoadBalancerDeclaration,
} from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { definition as contabo } from "@opscrew/provider-contabo";
import { definition as hetzner } from "@opscrew/provider-hetzner";
import { describe, expect, it } from "vitest";
import { CLOUD_PROVIDERS } from "./index";
import { validateCloudProvider } from "./validate";

const { credentials, regions, terraform } = hetzner;
const { resizeOffline: _resizeOffline, ...withoutResize } = hetzner.texts;

/** The message `validateCloudProvider` throws for `candidate`, read against `declarations`. */
function failure(
  candidate: unknown,
  declarations: typeof CLOUD_PROVIDER_DECLARATIONS = CLOUD_PROVIDER_DECLARATIONS,
): string {
  try {
    validateCloudProvider(candidate, declarations);
  } catch (error) {
    expect(error).toBeInstanceOf(OpsCrewError);
    expect((error as OpsCrewError).code).toBe("INTERNAL");
    return (error as OpsCrewError).message;
  }
  throw new Error("the definition passed validation");
}

describe("validateCloudProvider", () => {
  it("returns a valid definition itself", () => {
    expect(validateCloudProvider(hetzner)).toBe(hetzner);
  });

  it("accepts the optional branches a provider such as Contabo uses", () => {
    const base = CLOUD_PROVIDERS.find((p) => p.id === "contabo") ?? hetzner;
    const { livePricesVar: _livePricesVar, ...design } = base.texts.design;
    const { resizeOffline: _baseResizeOffline, ...baseWithoutResize } = base.texts;
    const contabo = {
      ...base,
      credentials: { ...base.credentials, mode: "all", tokenRules: [] },
      offering: {
        ...base.offering,
        billing: { model: "monthly", setupFee: true },
        snapshots: { kind: "included" },
        removal: { kind: "cancel-at-term-end", minimumTermMonths: 1 },
        resize: false,
      },
      texts: { ...baseWithoutResize, design },
    };
    expect(validateCloudProvider(contabo)).toBe(contabo);
  });

  it("accepts confirm-by-email removal and rejects it with controllerToken", () => {
    const base = CLOUD_PROVIDERS.find((p) => p.id === "contabo") ?? hetzner;
    const emailConfirm = {
      ...base,
      offering: { ...base.offering, removal: { kind: "confirm-by-email" } },
    };
    expect(validateCloudProvider(emailConfirm)).toBe(emailConfirm);
    expect(
      failure({
        ...hetzner,
        offering: { ...hetzner.offering, removal: { kind: "confirm-by-email" } },
      }),
    ).toContain("controllerToken requires immediate deletion");
  });

  it("enforces ADR 0042 v2 invariants when declaration.json declares controllerToken", () => {
    expect(
      failure({
        ...hetzner,
        offering: { ...hetzner.offering, billing: { model: "monthly", setupFee: false } },
      }),
    ).toContain("controllerToken requires hourly billing");
    expect(
      failure({
        ...hetzner,
        offering: {
          ...hetzner.offering,
          billing: { model: "hourly", counts: "started-hour", setupFee: true },
        },
      }),
    ).toContain("controllerToken requires hourly billing");
    expect(
      failure({
        ...hetzner,
        offering: {
          ...hetzner.offering,
          removal: { kind: "cancel-at-term-end", minimumTermMonths: 1 },
        },
      }),
    ).toContain("controllerToken requires immediate deletion");
    expect(failure({ ...hetzner, serverPool: undefined })).toContain("serverPool");
  });

  it("accepts both first-boot kinds, and refuses any other", () => {
    const cloudInit = { ...hetzner, terraform: { ...terraform, firstBoot: "cloud-init" } };
    expect(validateCloudProvider(cloudInit)).toBe(cloudInit);
    const script = { ...hetzner, terraform: { ...terraform, firstBoot: "script" } };
    expect(validateCloudProvider(script)).toBe(script);
    expect(failure({ ...hetzner, terraform: { ...terraform, firstBoot: "startup" } })).toContain(
      "terraform.firstBoot",
    );
  });

  it("wants the resize downtime exactly when the provider resizes in place", () => {
    expect(failure({ ...hetzner, texts: withoutResize })).toContain(
      "texts.resizeOffline: is needed exactly when offering.resize is true",
    );
    expect(failure({ ...hetzner, offering: { ...hetzner.offering, resize: false } })).toContain(
      "texts.resizeOffline: is needed exactly when offering.resize is true",
    );
  });

  it("wants the id, default image and prefixes of its declaration in the generated list", () => {
    const offering = { ...hetzner.offering, defaultImage: "debian-12" };
    expect(failure({ ...hetzner, offering })).toContain(
      'The cloud provider definition "hetzner" is not valid: offering.defaultImage: must be "ubuntu-24.04", as its declaration says',
    );
    const envPrefixes = [...credentials.envPrefixes, "EXTRA"];
    expect(failure({ ...hetzner, credentials: { ...credentials, envPrefixes } })).toContain(
      'credentials.envPrefixes: must be ["HCLOUD","HETZNER"], as its declaration says',
    );
    expect(
      failure({ ...hetzner, credentials: { ...credentials, envPrefixes: ["HCLOUD"] } }),
    ).toContain("credentials.envPrefixes:");
  });

  it("refuses a definition the generated list doesn't declare", () => {
    expect(failure({ ...hetzner, id: "nosuchcloud" })).toBe(
      'The cloud provider definition "nosuchcloud" is not valid: id: has no declaration in the generated list; add the package\'s declaration.json and run `pnpm gen:providers`.',
    );
  });

  it("refuses another contract version", () => {
    const message = failure({ ...hetzner, contractVersion: 2 });
    expect(message).toContain('The cloud provider definition "hetzner" is not valid');
    expect(message).toContain("contractVersion");
  });

  it("names a missing part", () => {
    const { texts: _texts, ...rest } = hetzner;
    expect(failure(rest)).toContain("texts:");
  });

  it("names a missing field within a part", () => {
    const { apiPattern: _apiPattern, ...rest } = credentials;
    expect(failure({ ...hetzner, credentials: rest })).toContain("credentials.apiPattern:");
  });

  it("names a definition without an id", () => {
    const { id: _id, ...rest } = hetzner;
    const message = failure(rest);
    expect(message).toContain("A cloud provider definition without an id is not valid");
    expect(message).toContain("id:");
  });

  it("wants functions as functions", () => {
    expect(failure({ ...hetzner, connector: "hetzner" })).toContain(
      "connector: must be a function",
    );
  });

  it("wants the billing facts: the model, how an hourly one counts, the setup fee", () => {
    const { billing: _billing, ...withoutBilling } = hetzner.offering;
    expect(failure({ ...hetzner, offering: withoutBilling })).toContain("offering.billing:");
    const hourlyUncounted = { ...hetzner.offering, billing: { model: "hourly", setupFee: false } };
    expect(failure({ ...hetzner, offering: hourlyUncounted })).toContain(
      "offering.billing.counts:",
    );
    const noSetupFee = { ...hetzner.offering, billing: { model: "monthly" } };
    expect(failure({ ...hetzner, offering: noSetupFee })).toContain("offering.billing.setupFee:");
  });

  it("wants a per-GB snapshot price a month and an hour, the hour's not above the month's", () => {
    const priced = (snapshots: unknown) => ({
      ...hetzner,
      offering: { ...hetzner.offering, snapshots },
    });
    expect(failure(priced({ kind: "per-gb" }))).toContain("offering.snapshots.perGbMonth:");
    expect(failure(priced({ kind: "per-gb", perGbMonth: 0.06 }))).toContain(
      "offering.snapshots.perGbHour:",
    );
    expect(failure(priced({ kind: "per-gb", perGbMonth: 0.06, perGbHour: 0.07 }))).toContain(
      "offering.snapshots.perGbHour: must not be more than perGbMonth",
    );
    expect(failure(priced({ kind: "per-gb", perGbMonth: -1, perGbHour: 0 }))).toContain(
      "offering.snapshots.perGbMonth:",
    );
  });

  it("wants regular expressions as RegExps", () => {
    const offering = { ...hetzner.offering, unavailable: "out of stock" };
    expect(failure({ ...hetzner, offering })).toContain("offering.unavailable:");
  });

  it("refuses a region OpsCrew does not have", () => {
    const locations = { ...regions.locations, "mars-north": ["nbg1"] };
    const message = failure({ ...hetzner, regions: { ...regions, locations } });
    expect(message).toContain("regions.locations:");
    expect(message).toContain("mars-north");
  });

  it("wants every OpsCrew region mapped", () => {
    const { "us-west": _usWest, ...locations } = regions.locations;
    const message = failure({ ...hetzner, regions: { ...regions, locations } });
    expect(message).toContain("regions.locations.us-west: maps no location");
  });

  it("refuses a region mapped to no location", () => {
    const locations = { ...regions.locations, "us-west": [] };
    const message = failure({ ...hetzner, regions: { ...regions, locations } });
    expect(message).toContain("regions.locations.us-west: maps no location");
  });

  it("wants the samples, with exactly their fields", () => {
    const { samples, ...rest } = hetzner;
    expect(failure(rest)).toContain("samples:");
    const { snapshotId: _snapshotId, ...withoutSnapshot } = samples;
    expect(failure({ ...hetzner, samples: withoutSnapshot })).toContain("samples.snapshotId:");
    expect(failure({ ...hetzner, samples: { ...samples, extra: 1 } })).toContain("samples:");
    const newServer = { ...samples.newServer, name: "x" };
    expect(failure({ ...hetzner, samples: { ...samples, newServer } })).toContain(
      "samples.newServer:",
    );
  });

  it("wants a sample for every token rule", () => {
    const [rule] = credentials.tokenRules;
    const { sample: _sample, ...withoutSample } = rule ?? {};
    const tokenRules = [withoutSample];
    expect(failure({ ...hetzner, credentials: { ...credentials, tokenRules } })).toContain(
      "credentials.tokenRules.0.sample:",
    );
  });

  it("wants token patterns global", () => {
    const [rule] = credentials.tokenRules;
    const tokenRules = [{ ...rule, pattern: new RegExp(rule?.pattern.source ?? "") }];
    const message = failure({ ...hetzner, credentials: { ...credentials, tokenRules } });
    expect(message).toContain(
      "credentials.tokenRules.0.pattern: must be a global regular expression",
    );
  });

  it("wants a name and coordinates for every location it maps", () => {
    const locations = { ...regions.locations, "eu-central": ["nbg1", "xyz1"] };
    const message = failure({ ...hetzner, regions: { ...regions, locations } });
    expect(message).toContain("regions.locationNames.xyz1: names no location xyz1");
    expect(message).toContain("regions.coordinates.xyz1: has no coordinates for xyz1");
  });

  it("wants module files", () => {
    const module = { ...terraform.module, files: {} };
    const message = failure({ ...hetzner, terraform: { ...terraform, module } });
    expect(message).toContain("terraform.module.files: has no files");
  });

  it("refuses a module's own cloud-init", () => {
    const files = { ...terraform.module.files, "cloud-init.yaml.tftpl": "#cloud-config\n" };
    const module = { ...terraform.module, files };
    const message = failure({ ...hetzner, terraform: { ...terraform, module } });
    expect(message).toContain("terraform.module.files.cloud-init.yaml.tftpl:");
  });

  it.each(["signupUrl", "pricingUrl"] as const)(
    "wants a plain https %s, never one with a referral id, when it has one",
    (field) => {
      const { [field]: _url, ...without } = hetzner;
      expect(validateCloudProvider(without)).toBe(without);
      expect(failure({ ...hetzner, [field]: "http://example.com/page" })).toContain(
        `${field}: must be an https:// URL`,
      );
      for (const url of [
        "https://example.com/page?ref=abc",
        "https://example.com/page?aff=1",
        "https://example.com/page#ref=abc",
      ]) {
        expect(failure({ ...hetzner, [field]: url })).toContain(
          `${field}: must have no query string or fragment`,
        );
      }
    },
  );

  it("wants at least one credential variable", () => {
    const message = failure({ ...hetzner, credentials: { ...credentials, envVars: [] } });
    expect(message).toContain("credentials.envVars:");
  });

  it("wants a firewall the connector applies described as terraform_data.firewall", () => {
    const wanted = { ...terraform, connectorFirewall: true };
    expect(failure({ ...hetzner, terraform: wanted })).toContain(
      "terraform.firewallResourceType: must be terraform_data.firewall with connectorFirewall",
    );
    const described = { ...wanted, firewallResourceType: "terraform_data.firewall" };
    expect(validateCloudProvider({ ...hetzner, terraform: described })).toBeDefined();
  });

  it("wants connectorServerAdoption paired with terraform_data.server and connectorRemoval (ADR 0029 D14)", () => {
    const missingBoth = { ...terraform, connectorServerAdoption: true, connectorRemoval: false };
    const message = failure({ ...hetzner, terraform: missingBoth });
    expect(message).toContain(
      "terraform.serverResourceType: must be terraform_data.server with connectorServerAdoption",
    );
    expect(message).toContain(
      "terraform.connectorRemoval: must be true with connectorServerAdoption",
    );
    const valid = {
      ...terraform,
      connectorServerAdoption: true,
      builtinOnly: true,
      serverResourceType: "terraform_data.server",
      connectorRemoval: true,
    };
    expect(validateCloudProvider({ ...hetzner, terraform: valid })).toBeDefined();
  });

  it("wants login caches within the home folder", () => {
    for (const path of ["", "/etc/token", "C:/token", "..\\token", ".cache/../../token"]) {
      const homeCacheFiles = [path];
      expect(failure({ ...hetzner, terraform: { ...terraform, homeCacheFiles } })).toContain(
        "terraform.homeCacheFiles.0: must be a path within the home folder, without ..",
      );
    }
  });

  it("wants the shared resources readable and the deploy key among them", () => {
    const shared = (extraShared: Partial<typeof terraform.extraShared>) => ({
      ...hetzner,
      terraform: { ...terraform, extraShared: { ...terraform.extraShared, ...extraShared } },
    });
    expect(failure(shared({ resources: ['resource "hcloud_ssh_key" "deploy"  {'] }))).toContain(
      "terraform.extraShared.resources: has a resource line OpsCrew can't read",
    );
    expect(failure(shared({ resources: ["# nothing here"] }))).toContain(
      "terraform.extraShared.resources: declares no resource",
    );
    // No shared resource is fine only when each server takes the deploy key's text itself.
    expect(() =>
      validateCloudProvider(shared({ resources: [], sshKeyId: "var.deploy_ssh_public_key" })),
    ).not.toThrow();
    expect(
      failure(shared({ resources: ["# anything"], sshKeyId: "var.deploy_ssh_public_key" })),
    ).toContain("terraform.extraShared.resources: declares no resource");
    expect(failure(shared({ resources: [], sshKeyId: "var.other" }))).toContain(
      "terraform.extraShared.resources: declares no resource",
    );
    expect(failure(shared({ sshKeyId: "coalesce(hcloud_ssh_key.other.id)" }))).toContain(
      "terraform.extraShared.sshKeyId: names none of the resources declared",
    );
  });
  describe("root variables", () => {
    const [envVar] = credentials.envVars;
    const variable = { name: "hetzner_project", description: "The project.", fromEnv: envVar };
    const withRoot = (...rootVariables: unknown[]) => ({
      ...hetzner,
      terraform: { ...terraform, rootVariables },
    });

    it("accepts a definition without them, and well-formed ones", () => {
      expect(terraform).not.toHaveProperty("rootVariables");
      const valid = withRoot(variable);
      expect(validateCloudProvider(valid)).toBe(valid);
    });

    it("wants each name an HCL identifier", () => {
      for (const name of ["Project", "1project", "project-id", "_project", ""]) {
        expect(failure(withRoot({ ...variable, name }))).toContain(
          `terraform.rootVariables.0.name: "${name}" must be an HCL identifier (^[a-z][a-z0-9_]*$)`,
        );
      }
    });

    it("refuses a name that is or ends like a server variable", () => {
      for (const [name, server] of [
        ["location", "location"],
        ["server_type", "server_type"],
        ["image", "image"],
        ["backups", "backups"],
        ["delete_protection", "delete_protection"],
        ["db_location", "location"],
        ["previous_image", "image"],
        ["web_delete_protection", "delete_protection"],
        ["server_ipv4", "server_ipv4"],
        ["previous_server_ipv6", "server_ipv6"],
      ]) {
        expect(failure(withRoot({ ...variable, name }))).toContain(
          `terraform.rootVariables.0.name: "${name}" collides with the server variable ${server}`,
        );
      }
      const near = withRoot({ ...variable, name: "imageset" }, { ...variable, name: "locations" });
      expect(validateCloudProvider(near)).toBe(near);
    });

    it("refuses a name repeated within the definition", () => {
      expect(failure(withRoot(variable, { ...variable }))).toContain(
        'terraform.rootVariables.1.name: "hetzner_project" is declared twice',
      );
    });

    it("wants it fed from one of the provider's credential variables", () => {
      expect(failure(withRoot({ ...variable, fromEnv: "OTHER_VAR" }))).toContain(
        'terraform.rootVariables.0.fromEnv: "hetzner_project" reads OTHER_VAR, which is not one of credentials.envVars',
      );
    });

    it("wants a description", () => {
      for (const description of ["", "   "]) {
        const message = failure(withRoot({ ...variable, description }));
        expect(message).toContain('The cloud provider definition "hetzner" is not valid');
        expect(message).toContain(
          'terraform.rootVariables.0.description: "hetzner_project" has no description',
        );
      }
    });

    it("wants the import id a function, when there is one", () => {
      expect(failure({ ...hetzner, terraform: { ...terraform, importId: "x" } })).toContain(
        "terraform.importId: must be a function",
      );
      const importing = { ...hetzner, terraform: { ...terraform, importId: (id: string) => id } };
      expect(validateCloudProvider(importing)).toBe(importing);
    });

    it("are declared by no two built-in providers under the same name", () => {
      const owners = new Map<string, string>();
      for (const provider of CLOUD_PROVIDERS) {
        for (const { name } of provider.terraform.rootVariables ?? []) {
          expect(owners.get(name), `${name} of ${provider.id}`).toBeUndefined();
          owners.set(name, provider.id);
        }
      }
    });
  });

  it("requires declaration.json loadBalancer and terraform.loadBalancerModule to appear together", () => {
    const { loadBalancerModule: _removed, ...withoutLbModule } = terraform;
    expect(failure({ ...hetzner, terraform: withoutLbModule })).toContain(
      "terraform.loadBalancerModule: is required when declaration.json declares loadBalancer.",
    );
  });

  describe("the private network behind a balancer (126)", () => {
    const joining = (join: Partial<ProviderLoadBalancerDeclaration["join"]>) =>
      CLOUD_PROVIDER_DECLARATIONS.map((declared) =>
        declared.id === hetzner.id && declared.loadBalancer !== undefined
          ? {
              ...declared,
              loadBalancer: {
                ...declared.loadBalancer,
                join: { ...declared.loadBalancer.join, ...join },
              },
            }
          : declared,
      );
    const network = {
      name: "hetzner-private-network",
      files: { "main.tf": "x", "variables.tf": "x", "outputs.tf": "x", "versions.tf": "x" },
      range: "10.0.0.0/24",
      arguments: () => [],
    };
    const withNetwork = (edit: Record<string, unknown> = {}, lb: Record<string, unknown> = {}) => ({
      ...hetzner,
      terraform: {
        ...terraform,
        loadBalancerModule: {
          ...terraform.loadBalancerModule,
          network: { ...network, ...edit },
          ...lb,
        },
      },
    });

    it("is accepted as a module of its own", () => {
      const own = withNetwork();
      expect(validateCloudProvider(own, joining({}))).toBe(own);
    });

    it("is required when joining restarts a server or takes a host plan", () => {
      for (const join of [{ restart: "stop" }, { interface: "host-plan" }] as const) {
        expect(failure(hetzner, joining(join))).toContain(
          "terraform.loadBalancerModule.network: is required when declaration.json says that joining restarts a server or takes a host plan",
        );
      }
    });

    it("takes the addresses the provider hands out instead, and how a server finds its own", () => {
      const assignedNetwork = {
        range: "192.168.128.0/17",
        serverArguments: [["private_ip", "true"]],
        address: () => "x",
      };
      const hostPrivateIp = { command: "true", from: "its network" };
      const assigned = (edit: Record<string, unknown> = {}) => ({
        ...hetzner,
        terraform: {
          ...terraform,
          loadBalancerModule: {
            ...terraform.loadBalancerModule,
            privateNetwork: undefined,
            assignedNetwork,
            hostPrivateIp,
            ...edit,
          },
        },
      });
      const reboots = joining({ restart: "reboot", permanent: true });
      const own = assigned();
      expect(validateCloudProvider(own, reboots)).toBe(own);
      expect(failure(assigned({ hostPrivateIp: undefined }), reboots)).toContain(
        "terraform.loadBalancerModule.hostPrivateIp: is required without privateNetwork",
      );
      expect(failure(assigned({ network }), reboots)).toContain(
        "terraform.loadBalancerModule.assignedNetwork: goes only without privateNetwork and network",
      );
      expect(failure(assigned(), joining({ interface: "host-plan" }))).toContain(
        "terraform.loadBalancerModule.assignedNetwork: can't go with",
      );
      expect(failure(withNetwork({}, { hostPrivateIp }), joining({}))).toContain(
        "terraform.loadBalancerModule.hostPrivateIp: goes only without privateNetwork",
      );
    });

    it("wants the interface's MAC address exactly for a host plan", () => {
      expect(failure(withNetwork(), joining({ interface: "host-plan" }))).toContain(
        'terraform.loadBalancerModule.network.macAddress: is required when declaration.json says join.interface "host-plan"',
      );
      expect(failure(withNetwork({ macAddress: () => "x" }), joining({}))).toContain(
        'terraform.loadBalancerModule.network.macAddress: requires declaration.json to say join.interface "host-plan"',
      );
    });

    it("wants the servers' addresses, and an IPv4 network for the balancer's own", () => {
      expect(failure(withNetwork({}, { privateNetwork: undefined }), joining({}))).toContain(
        "terraform.loadBalancerModule.privateNetwork: is required with network",
      );
      const privateNetwork = { loadBalancerIp: "10.0.0.2", serverIp: () => "10.0.0.10" };
      expect(
        failure(withNetwork({}, { privateNetwork: { ...privateNetwork, trafficFrom: "any" } })),
      ).toContain("terraform.loadBalancerModule.privateNetwork.trafficFrom");
    });
  });

  describe("an attached volume (ADR 0029 D16)", () => {
    // Volume-free bases, whatever the real Hetzner package declares: the generated declarations
    // with no volume (`undeclared`) or with only this definition's (`declarations`), and Hetzner's
    // definition without a volume price or module (`bare`).
    const undeclared = CLOUD_PROVIDER_DECLARATIONS.map(({ volume: _, ...declared }) => declared);
    const declarations = undeclared.map((declared) =>
      declared.id === hetzner.id
        ? { ...declared, volume: { minGb: 10, maxGb: 10240, resize: "online" as const } }
        : declared,
    );
    const { volume: _price, ...bareOffering } = hetzner.offering;
    const { volumeModule: _module, ...bareTerraform } = terraform;
    const bare = { ...hetzner, offering: bareOffering, terraform: bareTerraform };
    const volumePricing = {
      perGbMonth: 0.044,
      pricesAsOf: "2026-12-10T00:00:00.000Z",
      pricingSource: "https://www.hetzner.com/cloud",
      billing: "hourly",
    };
    const volumeModule = {
      name: "hcloud-volume",
      files: { "main.tf": "x", "variables.tf": "x", "outputs.tf": "x", "versions.tf": "x" },
      arguments: () => [],
    };
    const withVolume = {
      ...bare,
      offering: { ...bareOffering, volume: volumePricing },
      terraform: { ...bareTerraform, volumeModule },
    };

    it("is accepted with its price and module when declared", () => {
      expect(validateCloudProvider(withVolume, declarations)).toBe(withVolume);
    });

    it("refuses a declared volume without offering.volume", () => {
      const unpriced = { ...withVolume, offering: bareOffering };
      expect(failure(unpriced, declarations)).toContain(
        "offering.volume: is required when declaration.json declares volume",
      );
    });

    it("refuses a declared volume without terraform.volumeModule", () => {
      const moduleless = { ...withVolume, terraform: bareTerraform };
      expect(failure(moduleless, declarations)).toContain(
        "terraform.volumeModule: is required when declaration.json declares volume",
      );
    });

    it("refuses offering.volume without the declaration", () => {
      const priced = { ...bare, offering: withVolume.offering };
      expect(failure(priced, undeclared)).toContain(
        "offering.volume: requires declaration.json to declare volume",
      );
    });

    it("refuses terraform.volumeModule without the declaration", () => {
      const moduled = { ...bare, terraform: withVolume.terraform };
      expect(failure(moduled, undeclared)).toContain(
        "terraform.volumeModule: requires declaration.json to declare volume",
      );
    });

    it("refuses a price that isn't positive, dated, from a plain https page and billed as known", () => {
      const priced = (edit: Record<string, unknown>) => ({
        ...withVolume,
        offering: { ...bareOffering, volume: { ...volumePricing, ...edit } },
      });
      expect(failure(priced({ perGbMonth: 0 }), declarations)).toContain(
        "offering.volume.perGbMonth",
      );
      expect(failure(priced({ pricesAsOf: "December 2026" }), declarations)).toContain(
        "offering.volume.pricesAsOf",
      );
      expect(
        failure(priced({ pricingSource: "http://www.hetzner.com/cloud" }), declarations),
      ).toContain("offering.volume.pricingSource");
      expect(
        failure(priced({ pricingSource: "https://www.hetzner.com/cloud?ref=x" }), declarations),
      ).toContain("offering.volume.pricingSource");
      expect(failure(priced({ billing: "yearly" }), declarations)).toContain(
        "offering.volume.billing",
      );
    });

    it("refuses a module that isn't a named folder of main, variables, outputs and versions", () => {
      const moduled = (edit: Record<string, unknown>) => ({
        ...withVolume,
        terraform: { ...bareTerraform, volumeModule: { ...volumeModule, ...edit } },
      });
      expect(failure(moduled({ name: "Volume" }), declarations)).toContain(
        "terraform.volumeModule.name",
      );
      expect(failure(moduled({ files: { "main.tf": "x" } }), declarations)).toContain(
        "terraform.volumeModule.files",
      );
      expect(failure(moduled({ arguments: [] }), declarations)).toContain(
        "terraform.volumeModule.arguments: must be a function",
      );
    });
  });

  describe("object storage (feature 119)", () => {
    const { objectStorage, ...without } = hetzner;
    if (objectStorage === undefined) throw new Error("Hetzner has no object storage");
    const { objectStorage: contaboStorage } = contabo;
    if (contaboStorage === undefined) throw new Error("Contabo has no object storage");
    const lists = { all: [hetzner.id], backups: [hetzner.id] };
    const none = { all: [], backups: [] };
    const refused = (candidate: unknown, storage: { all: string[]; backups: string[] }) => {
      try {
        validateCloudProvider(candidate, CLOUD_PROVIDER_DECLARATIONS, storage);
      } catch (error) {
        return (error as OpsCrewError).message;
      }
      throw new Error("the definition passed validation");
    };
    const withStorage = (change: Record<string, unknown>) => ({
      ...hetzner,
      objectStorage: { ...objectStorage, ...change },
    });

    it("is accepted when declared, and its absence when it isn't", () => {
      expect(validateCloudProvider(hetzner, CLOUD_PROVIDER_DECLARATIONS, lists)).toBe(hetzner);
      expect(validateCloudProvider(without, CLOUD_PROVIDER_DECLARATIONS, none)).toBe(without);
    });

    it("refuses a definition without it whose declaration has it, and the other way round", () => {
      expect(refused(without, lists)).toContain(
        "objectStorage: is required when declaration.json declares objectStorage",
      );
      expect(refused(hetzner, none)).toContain(
        "objectStorage: requires declaration.json to declare objectStorage",
      );
    });

    it("is read against the generated lists when none are given", () => {
      expect(() => validateCloudProvider(without)).toThrow("objectStorage: is required when");
      expect(validateCloudProvider(contabo)).toBe(contabo);
    });

    it("wants the facts on copies exactly when it may hold them", () => {
      expect(refused(withStorage({ backups: undefined }), lists)).toContain(
        "objectStorage.backups: is required when declaration.json declares objectStorage.backups",
      );
      expect(refused(hetzner, { ...lists, backups: [] })).toContain(
        "objectStorage.backups: requires declaration.json to declare objectStorage.backups",
      );
    });

    it("wants an endpoint and the copy's cost with a key the user makes", () => {
      expect(
        refused(
          withStorage({ endpoint: undefined, signing: { region: "us-east-1", note: "x" } }),
          lists,
        ),
      ).toContain("objectStorage.endpoint: is required with a key the user makes");
      expect(refused(withStorage({ egressText: undefined }), lists)).toContain(
        "objectStorage.egressText: is needed exactly with a key the user makes",
      );
      expect(refused(withStorage({ key: contaboStorage.key }), lists)).toContain(
        "objectStorage.egressText: is needed exactly with a key the user makes",
      );
    });

    it("wants the region requests are signed for when there is no endpoint", () => {
      expect(
        failure({ ...contabo, objectStorage: { ...contaboStorage, signing: undefined } }),
      ).toContain("objectStorage.signing: is required without an endpoint");
    });

    it("wants where a bucket is deleted by hand", () => {
      const { storageConsole: _console, ...destroy } = hetzner.texts.destroy;
      const texts = { ...hetzner.texts, destroy };
      expect(refused({ ...hetzner, texts }, lists)).toContain(
        "texts.destroy.storageConsole: is required with objectStorage",
      );
    });
  });

  describe("a provider whose servers are set up by host plans (ADR 0029 D15)", () => {
    /** The generated declarations, with the definition built here declared `host-plan`. */
    const declarations = CLOUD_PROVIDER_DECLARATIONS.map((declared) =>
      declared.id === hetzner.id ? { ...declared, serverSetup: "host-plan" as const } : declared,
    );
    const withTerraform = (edit: Record<string, unknown>) => ({
      ...hetzner,
      terraform: { ...terraform, ...edit },
    });

    it("is accepted with its locations without coordinates, which a first-boot one needs", () => {
      const placeless = { ...hetzner, regions: { ...regions, coordinates: {} } };
      expect(validateCloudProvider(placeless, declarations)).toBe(placeless);
      expect(validateCloudProvider(hetzner, declarations)).toBe(hetzner);
      expect(failure(placeless)).toContain("regions.coordinates.nbg1: has no coordinates for nbg1");
    });

    it("refuses removal through the connector", () => {
      const removed = withTerraform({ connectorRemoval: true });
      expect(failure(removed, declarations)).toContain(
        "terraform.connectorRemoval: must be false (unless connectorServerAdoption) with serverSetup host-plan",
      );
      expect(validateCloudProvider(removed)).toBe(removed);
    });

    it("takes removal through the connector and built-in resources only from an adopting provider (D14)", () => {
      const adopting = withTerraform({
        serverResourceType: "terraform_data.server",
        connectorServerAdoption: true,
        connectorRemoval: true,
        builtinOnly: true,
      });
      expect(validateCloudProvider(adopting, declarations)).toBe(adopting);
      const notAdopting = withTerraform({
        serverResourceType: "terraform_data.server",
        connectorServerAdoption: false,
        connectorRemoval: true,
        builtinOnly: true,
      });
      const message = failure(notAdopting, declarations);
      expect(message).toContain(
        "terraform.connectorRemoval: must be false (unless connectorServerAdoption) with serverSetup host-plan",
      );
      expect(message).toContain(
        "terraform.builtinOnly: must not be true (unless connectorServerAdoption) with serverSetup host-plan",
      );
    });

    it.each(["cloud-init", "script"])("refuses a first boot (%s)", (firstBoot) => {
      const booted = withTerraform({ firstBoot });
      expect(failure(booted, declarations)).toContain(
        "terraform.firstBoot: must be absent with serverSetup host-plan",
      );
      expect(validateCloudProvider(booted)).toBe(booted);
    });

    it("refuses a module of built-in resources only", () => {
      const builtin = withTerraform({ builtinOnly: true });
      expect(failure(builtin, declarations)).toContain(
        "terraform.builtinOnly: must not be true (unless connectorServerAdoption) with serverSetup host-plan",
      );
      expect(validateCloudProvider(builtin)).toBe(builtin);
      const thirdParty = withTerraform({ builtinOnly: false });
      expect(validateCloudProvider(thirdParty, declarations)).toBe(thirdParty);
    });
  });

  it("allows omitting texts.init.tokenSteps for external definitions, and refuses an empty string", () => {
    const { tokenSteps: _omitted, ...initWithoutSteps } = hetzner.texts.init;
    const external = { ...hetzner, texts: { ...hetzner.texts, init: initWithoutSteps } };
    expect(validateCloudProvider(external)).toBe(external);
    const empty = {
      ...hetzner,
      texts: { ...hetzner.texts, init: { ...hetzner.texts.init, tokenSteps: "" } },
    };
    expect(failure(empty)).toContain("texts.init.tokenSteps");
  });
});
