import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { CloudProviderDefinition } from "@opscrew/contracts";
import { FAKE_SECRET_KINDS, fakeSecret } from "@opscrew/core/testing";
import { ProviderCatalogueSchema } from "@opscrew/plan-schema";
import { CLOUD_PROVIDERS, CLOUD_TARGET_PROVIDERS, setsUpByHostPlan } from "@opscrew/providers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { providerCatalogue } from "./catalogue";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const GUIDE = fileURLToPath(new URL("../../../../docs/guide/", import.meta.url));

describe("the provider catalogue", () => {
  it("parses with its schema and is the same every time", async () => {
    const catalogue = await providerCatalogue("1.2.3");
    expect(ProviderCatalogueSchema.parse(catalogue)).toEqual(catalogue);
    expect(catalogue).toMatchObject({ catalogueVersion: 2, opscrewVersion: "1.2.3" });
    expect(await providerCatalogue("1.2.3")).toEqual(catalogue);
  });

  it("reads no credential: secrets in the environment never reach it", async () => {
    const secrets = FAKE_SECRET_KINDS.map((kind) => fakeSecret(kind));
    const names = [
      ...CLOUD_PROVIDERS.flatMap(({ credentials }) => credentials.envVars),
      "CLOUDFLARE_API_TOKEN",
      "OPSCREW_CLOUDFLARE_DEPLOY_TOKEN",
      "PORKBUN_API_KEY",
      "PORKBUN_SECRET_API_KEY",
      "NAMECHEAP_API_USER",
      "NAMECHEAP_API_KEY",
      "GODADDY_API_TOKEN",
    ];
    names.forEach((name, i) => {
      vi.stubEnv(name, secrets[i % secrets.length] as string);
    });
    const text = JSON.stringify(await providerCatalogue("1.2.3"));
    for (const secret of secrets) expect(text).not.toContain(secret);
  });

  it("calls no network", async () => {
    const fetch = vi.fn(() => Promise.reject(new Error("no network in this test")));
    vi.stubGlobal("fetch", fetch);
    await providerCatalogue("1.2.3");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("has every cloud server provider of the registry, from its definition and price list", async () => {
    const { providers, suggestions } = await providerCatalogue("1.2.3");
    const clouds = providers.filter((provider) => provider.kind === "cloud-server");
    expect(clouds.map((provider) => provider.id)).toEqual(CLOUD_PROVIDERS.map(({ id }) => id));
    for (const definition of CLOUD_PROVIDERS) {
      const entry = clouds.find((provider) => provider.id === definition.id);
      expect(entry).toMatchObject({
        name: definition.displayName,
        consoleUrl: definition.consoleUrl,
        signupUrl: definition.signupUrl,
        pricingUrl: definition.pricingUrl,
        currency: definition.offering.currency,
        billing: definition.offering.billing,
        priceSource: { kind: "static" },
        credentials: {
          mode: definition.credentials.mode,
          createUrl: definition.credentials.createUrl,
        },
      });
      expect(entry?.credentials.variables.map((variable) => variable.name)).toEqual(
        definition.credentials.envVars,
      );
      // The words `opscrew init` gives when the credentials are missing.
      expect(entry?.credentials.steps.join(" ")).toBe(
        `${definition.texts.init.fix}${definition.texts.init.scopeNote}`,
      );
      // Design's recommended size is one the catalogue lists, where it lists it; a provider whose
      // servers are set up by host plans gets none, as design suggests a cloud target.
      const suggested = suggestions.serverWithDatabase.find((s) => s.provider === definition.id);
      if (setsUpByHostPlan(definition.id)) {
        expect(suggested, definition.id).toBeUndefined();
        continue;
      }
      expect(
        entry?.sizes.some(
          (size) =>
            size.id === suggested?.size && size.locations.includes(suggested?.location ?? ""),
        ),
        definition.id,
      ).toBe(true);
    }
  });

  it("lists each provider's sample size where it is offered, at its price", async () => {
    const { providers } = await providerCatalogue("1.2.3");
    for (const { id, samples } of CLOUD_PROVIDERS) {
      const entry = providers.find(
        (provider) => provider.kind === "cloud-server" && provider.id === id,
      );
      const sizes = entry?.kind === "cloud-server" ? entry.sizes : [];
      const sample = sizes.find(
        (size) => size.id === samples.serverType && size.locations.includes(samples.location),
      );
      expect(sample?.monthly, id).toBeCloseTo(samples.monthly, 2);
    }
  });

  it("gives each cloud server provider's capabilities, read from its definition", async () => {
    const { providers } = await providerCatalogue("1.2.3");
    for (const { id, offering, texts } of CLOUD_PROVIDERS) {
      const entry = providers.find(
        (provider) => provider.kind === "cloud-server" && provider.id === id,
      );
      expect(entry?.kind === "cloud-server" && entry.capabilities, id).toEqual({
        resize: offering.resize,
        deleteProtection: offering.deleteProtection,
        providerBackups: offering.providerBackups,
        snapshots: offering.snapshots.kind,
        serverSnapshotsOutliveServer: offering.serverSnapshotsOutliveServer,
        removal: offering.removal.kind,
        firewall: texts.secops.firewallCheck ?? "cloud",
        livePrices: texts.design.livePricesVar !== undefined || id === "kamatera",
      });
    }
  });

  it("gives each size's price where it holds and design's choice for a small app", async () => {
    const { providers, suggestions } = await providerCatalogue("1.2.3");
    const hetzner = providers.find((provider) => provider.id === "hetzner");
    if (hetzner?.kind !== "cloud-server") throw new Error("no Hetzner entry");
    // Hetzner prices a type per location group: one size per price.
    expect(hetzner.sizes.filter((size) => size.id === "cpx02")).toEqual([
      expect.objectContaining({ monthly: 5.99, locations: ["fsn1", "nbg1"] }),
      expect.objectContaining({ monthly: 4.99, locations: ["hel1"] }),
      expect.objectContaining({ monthly: 7.49, locations: ["sin"] }),
    ]);
    // Never an ARM type: design picks x86 only.
    expect(hetzner.sizes.some((size) => size.id.startsWith("cax"))).toBe(false);
    expect(hetzner.locations).toContainEqual({ id: "hel1", name: "Helsinki", region: "eu-north" });
    // One choice per provider, in central Europe, on a size with room for PostgreSQL's data (30
    // GB for a small app, FR-8001).
    expect(suggestions.serverWithDatabase.map(({ provider }) => provider)).toEqual(
      CLOUD_TARGET_PROVIDERS.map(({ id }) => id),
    );
    for (const { provider, size, location } of suggestions.serverWithDatabase) {
      const definition = CLOUD_PROVIDERS.find(({ id }) => id === provider);
      expect(definition?.regions.locations["eu-central"], provider).toContain(location);
      const entry = providers.find((p) => p.kind === "cloud-server" && p.id === provider);
      const listed = entry?.kind === "cloud-server" ? entry.sizes : [];
      const chosen = listed.find((s) => s.id === size && s.locations.includes(location));
      expect(chosen?.diskGb, provider).toBeGreaterThanOrEqual(30);
    }
    expect(suggestions.staticSite).toMatchObject({
      target: "cloudflare-workers",
      provider: "cloudflare",
      monthly: { amount: 0, currency: "USD" },
      priceSource: { kind: "static" },
    });
  });

  it("suggests each provider's cheapest size of at least 1 vCPU, 2 GB and 30 GB for a small app with PostgreSQL (FR-8003)", async () => {
    const { providers, suggestions } = await providerCatalogue("1.2.3");
    expect(
      suggestions.serverWithDatabase.map((s) => `${s.provider} ${s.size} ${s.location}`),
    ).toEqual([
      "hetzner cx23 nbg1",
      "digitalocean s-1vcpu-2gb fra1",
      "contabo V153 EU",
      "ovhcloud d2-4 DE1",
      "kamatera A-1-2 EU-FR",
      "linode g6-standard-1 eu-central",
      "vultr vc2-1c-2gb fra",
      "scaleway DEV1-M fr-par-1",
      "upcloud STARTER-2xCPU-2GB de-fra1",
      "ionos cube-xs de/fra/1",
    ]);
    // Each is the cheapest such size where it's suggested.
    for (const { provider, size, location } of suggestions.serverWithDatabase) {
      const entry = providers.find((p) => p.kind === "cloud-server" && p.id === provider);
      const there = (entry?.kind === "cloud-server" ? entry.sizes : []).filter(
        (s) =>
          s.locations.includes(location) && s.vcpu >= 1 && s.memoryMb >= 2048 && s.diskGb >= 30,
      );
      const chosen = there.find((s) => s.id === size);
      expect(chosen, provider).toBeDefined();
      for (const other of there) {
        expect(other.monthly, `${provider} ${other.id}`).toBeGreaterThanOrEqual(
          chosen?.monthly ?? 0,
        );
      }
    }
  });

  it("pins each priced cloud provider's cheapest small-app pick and price, including ovhcloudvps and plain apps without PostgreSQL (T8007, FR-8003)", async () => {
    const { providers } = await providerCatalogue("1.2.3");
    const priced = providers.filter(
      (p) => p.kind === "cloud-server" && p.sizes.some((s) => s.monthly > 0),
    );
    const cheapestLine = (entry: (typeof priced)[number], minDiskGb: number): string => {
      if (entry.kind !== "cloud-server") throw new Error("expected cloud-server");
      const definition = CLOUD_PROVIDERS.find(({ id }) => id === entry.id);
      const location = definition?.regions.locations["eu-central"]?.[0] ?? "";
      const eligible = entry.sizes
        .filter(
          (s) =>
            s.locations.includes(location) &&
            s.vcpu >= 1 &&
            s.memoryMb >= 2048 &&
            s.diskGb >= minDiskGb,
        )
        .sort((a, b) => a.monthly - b.monthly || a.id.localeCompare(b.id));
      const pick = eligible[0];
      if (pick === undefined) throw new Error(`no eligible size for ${entry.id} in ${location}`);
      return `${entry.id} ${pick.id} ${location} ${pick.monthly.toFixed(2)} ${entry.currency}`;
    };

    // With PostgreSQL (1 vCPU, 2 GB RAM, >= 30 GB disk) in central Europe:
    expect(priced.map((entry) => cheapestLine(entry, 30))).toEqual([
      "hetzner cx23 nbg1 5.49 EUR",
      "digitalocean s-1vcpu-2gb fra1 12.00 USD",
      "contabo V153 EU 6.40 EUR",
      "ovhcloud d2-4 DE1 15.04 EUR",
      "kamatera A-1-2 EU-FR 9.00 USD",
      "linode g6-standard-1 eu-central 12.00 USD",
      "vultr vc2-1c-2gb fra 10.00 USD",
      "scaleway DEV1-M fr-par-1 16.17 EUR",
      "upcloud STARTER-2xCPU-2GB de-fra1 8.00 EUR",
      "ionos cube-xs de/fra/1 10.18 EUR",
      "netcup vps-500-g12.5 NUE 8.68 EUR",
      "ovhcloudvps vps-2027-model1 DE 4.49 EUR",
    ]);

    // Without PostgreSQL (1 vCPU, 2 GB RAM, >= 20 GB disk) in central Europe:
    expect(priced.map((entry) => cheapestLine(entry, 20))).toEqual([
      "hetzner cx23 nbg1 5.49 EUR",
      "digitalocean s-1vcpu-2gb fra1 12.00 USD",
      "contabo V153 EU 6.40 EUR",
      "ovhcloud d2-2 DE1 7.59 EUR",
      "kamatera A-1-2 EU-FR 9.00 USD",
      "linode g6-standard-1 eu-central 12.00 USD",
      "vultr vc2-1c-2gb fra 10.00 USD",
      "scaleway DEV1-S fr-par-1 7.27 EUR",
      "upcloud STARTER-1xCPU-2GB de-fra1 6.00 EUR",
      "ionos cube-xs de/fra/1 10.18 EUR",
      "netcup vps-500-g12.5 NUE 8.68 EUR",
      "ovhcloudvps vps-2027-model1 DE 4.49 EUR",
    ]);
  });

  it("gives a size's setup fee where creating the server charges one", async () => {
    const { providers } = await providerCatalogue("1.2.3");
    const sizes = (id: string) => {
      const provider = providers.find((entry) => entry.id === id);
      return provider?.kind === "cloud-server" ? provider.sizes : [];
    };
    const v153 = sizes("contabo").find((size) => size.id === "V153");
    expect(v153?.setupFee).toEqual({ amount: 2, currency: "EUR" });
    expect(sizes("contabo").find((size) => size.id === "V154")?.setupFee).toBeUndefined();
    // Contabo's location fee makes the same plan dearer outside the EU.
    const v153In = (location: string) =>
      sizes("contabo").find((size) => size.id === "V153" && size.locations.includes(location));
    expect(["EU", "US-east", "US-west", "SIN"].map((at) => v153In(at)?.monthly)).toEqual([
      6.4, 7.95, 7.7, 8.9,
    ]);
    const cx23 = sizes("hetzner").find((size) => size.id === "cx23");
    expect(cx23).toBeDefined();
    expect(cx23?.setupFee).toBeUndefined();
    // OVHcloud bills by the hour, with no setup fee, at one price in every location.
    expect(sizes("ovhcloud").map((size) => size.id)).toEqual([
      "d2-2",
      "d2-4",
      "d2-8",
      "b3-8",
      "b3-16",
    ]);
    const d24 = sizes("ovhcloud").find((size) => size.id === "d2-4");
    expect(d24).toMatchObject({
      vcpu: 2,
      memoryMb: 4096,
      diskGb: 50,
      hourly: 0.0206,
      locations: ["DE1", "SBG5", "GRA11", "WAW1", "BHS5", "SGP1", "SYD1"],
    });
    expect(d24?.monthly).toBeCloseTo(15.04, 2);
    expect(sizes("ovhcloud").every((size) => size.setupFee === undefined)).toBe(true);
    // Kamatera bills by the hour (the monthly price over 730), with no setup fee, at one price in
    // every datacenter.
    expect(sizes("kamatera").map((size) => size.id)).toEqual([
      "A-1-2",
      "A-2-4",
      "A-4-8",
      "B-1-2",
      "B-2-4",
      "B-4-8",
    ]);
    const a24 = sizes("kamatera").find((size) => size.id === "A-2-4");
    expect(a24).toMatchObject({
      vcpu: 2,
      memoryMb: 4096,
      diskGb: 40,
      monthly: 19,
      locations: ["EU-FR", "EU", "EU-ST", "US-NY2", "US-SC", "AS-SG"],
    });
    expect(a24?.hourly).toBeCloseTo(19 / 730, 4);
    expect(sizes("kamatera").every((size) => size.setupFee === undefined)).toBe(true);
  });

  it("gives a token's format where the value alone has one, and marks the secrets", async () => {
    const { providers } = await providerCatalogue("1.2.3");
    const variables = Object.fromEntries(
      providers.flatMap((provider) =>
        provider.credentials.variables.map((variable) => [variable.name, variable]),
      ),
    );
    expect(variables.DIGITALOCEAN_TOKEN?.pattern).toBeDefined();
    const pattern = new RegExp(`^${variables.DIGITALOCEAN_TOKEN?.pattern}$`);
    expect(pattern.test(`dop_v1_${"a".repeat(64)}`)).toBe(true);
    // Hetzner's rule finds the token after its variable's name only: it says nothing of the value.
    expect(variables.HCLOUD_TOKEN).toEqual({
      name: "HCLOUD_TOKEN",
      label: "Hetzner Cloud API token",
      secret: true,
    });
    expect(variables.CNTB_OAUTH2_USER).toMatchObject({ secret: false });
    expect(variables.CNTB_OAUTH2_PASS).toMatchObject({ secret: true });
    expect(variables.NAMECHEAP_API_USER).toMatchObject({ secret: false });
  });

  it("labels each variable in words a person reads, with API and ID in capitals", async () => {
    const { providers } = await providerCatalogue("1.2.3");
    const labels = providers.flatMap((provider) =>
      provider.credentials.variables.map((variable) => variable.label),
    );
    expect(labels).toContain("Contabo API password");
    expect(labels).toContain("Contabo client ID");
    for (const label of labels) {
      expect(label).not.toMatch(/\b(api|id|oauth2|pass)\b/);
      expect(label).not.toMatch(/_/);
    }
  });

  it("has Cloudflare's token and the registrars, with init's words for each", async () => {
    const { providers } = await providerCatalogue("1.2.3");
    expect(
      providers
        .filter((provider) => provider.kind !== "cloud-server")
        .map(({ kind, id }) => `${kind} ${id}`),
    ).toEqual([
      "cloudflare cloudflare",
      "cloudflare cloudflare-workers",
      "registrar cloudflare",
      "registrar porkbun",
      "registrar namecheap",
      "registrar godaddy",
    ]);
    const cloudflare = providers.find(
      ({ kind, id }) => kind === "cloudflare" && id === "cloudflare",
    );
    expect(cloudflare?.credentials.variables.map((variable) => variable.name)).toEqual([
      "CLOUDFLARE_API_TOKEN",
    ]);
    const steps = cloudflare?.credentials.steps.join(" ") ?? "";
    for (const permission of ["Zone → DNS → Edit", "Zone → Config Rules → Edit", "Workers"]) {
      expect(steps).toContain(permission);
    }
    const porkbun = providers.find((provider) => provider.id === "porkbun");
    expect(porkbun?.credentials).toMatchObject({
      mode: "all",
      createUrl: "https://porkbun.com/account/api",
      steps: [
        "Create API credentials at https://porkbun.com/account/api and set PORKBUN_API_KEY and PORKBUN_SECRET_API_KEY.",
      ],
    });
  });

  it("has Cloudflare's hosting, which needs both tokens, with init's words for each", async () => {
    const { providers, suggestions } = await providerCatalogue("1.2.3");
    const hosting = providers.find(
      ({ kind, id }) => kind === "cloudflare" && id === "cloudflare-workers",
    );
    expect(hosting).toMatchObject({
      name: "Cloudflare hosting",
      consoleUrl: "https://dash.cloudflare.com/",
      signupUrl: "https://dash.cloudflare.com/sign-up",
      pricingUrl: "https://developers.cloudflare.com/workers/platform/pricing/",
      guideUrl: "https://docs.opscrew.dev/cloudflare-hosting/",
      credentials: {
        mode: "all",
        variables: [
          { name: "CLOUDFLARE_API_TOKEN", label: "Cloudflare API token", secret: true },
          {
            name: "OPSCREW_CLOUDFLARE_DEPLOY_TOKEN",
            label: "Cloudflare deploy token (Workers only)",
            secret: true,
          },
        ],
        createUrl: "https://dash.cloudflare.com/profile/api-tokens",
      },
    });
    const [token, hostingPermissions, deployToken] = hosting?.credentials.steps ?? [];
    expect(token).toContain("Zone → DNS → Edit");
    expect(hostingPermissions).toContain("Account → Workers Scripts → Edit");
    expect(deployToken).toBe(
      "Create a second token at https://dash.cloudflare.com/profile/api-tokens with only Account → Workers Scripts → Edit for your domain's account, and set OPSCREW_CLOUDFLARE_DEPLOY_TOKEN to it: `opscrew provision` stores it as a GitHub secret for the deploy workflow, which uploads each version with it.",
    );
    // Design's static site goes there.
    expect(suggestions.staticSite.target).toBe(hosting?.id);
  });

  it("links each provider's plain pricing page", async () => {
    const { providers } = await providerCatalogue("1.2.3");
    for (const provider of providers) {
      const url = new URL(provider.pricingUrl);
      expect(url.protocol, provider.id).toBe("https:");
      expect(url.search, provider.id).toBe("");
      expect(url.hash, provider.id).toBe("");
    }
    const pricing = Object.fromEntries(providers.map((p) => [`${p.kind} ${p.id}`, p.pricingUrl]));
    expect(pricing).toEqual({
      ...Object.fromEntries(
        CLOUD_PROVIDERS.map(({ id, pricingUrl }) => [`cloud-server ${id}`, pricingUrl]),
      ),
      "cloudflare cloudflare": "https://www.cloudflare.com/plans/",
      "cloudflare cloudflare-workers":
        "https://developers.cloudflare.com/workers/platform/pricing/",
      "registrar cloudflare": "https://www.cloudflare.com/domains/",
      "registrar porkbun": "https://porkbun.com/products/domains",
      "registrar namecheap": "https://www.namecheap.com/domains/",
      "registrar godaddy": "https://developer.godaddy.com/en/docs/api-users/domains/pricing",
    });
  });

  it("links plain sign-up pages, never one with a referral or affiliate id", async () => {
    const { providers } = await providerCatalogue("1.2.3");
    for (const provider of providers) {
      const url = new URL(provider.signupUrl ?? "");
      expect(url.protocol, provider.id).toBe("https:");
      expect(url.search, provider.id).toBe("");
      expect(url.hash, provider.id).toBe("");
      expect(provider.signupUrl, provider.id).not.toMatch(/ref|aff|partner|utm_/i);
    }
  });

  it("links each provider's guide page", async () => {
    const { providers } = await providerCatalogue("1.2.3");
    for (const { guideUrl } of providers) {
      const page = /^https:\/\/docs\.opscrew\.dev\/([a-z0-9-]+)\/$/.exec(guideUrl)?.[1];
      expect(existsSync(`${GUIDE}${page}.md`), guideUrl).toBe(true);
    }
  });

  it("lists a provider added to the registry, with no code of its own", async () => {
    const [hetzner] = CLOUD_PROVIDERS as [CloudProviderDefinition];
    const acme: CloudProviderDefinition = {
      ...hetzner,
      id: "acme",
      displayName: "Acme Cloud",
      signupUrl: "https://acme.example/signup",
    };
    const { providers, suggestions } = await providerCatalogue("1.2.3", [...CLOUD_PROVIDERS, acme]);
    const entry = providers.find((provider) => provider.id === "acme");
    expect(entry).toMatchObject({
      kind: "cloud-server",
      name: "Acme Cloud",
      signupUrl: "https://acme.example/signup",
      guideUrl: "https://docs.opscrew.dev/acme/",
      credentials: { variables: [{ name: "HCLOUD_TOKEN", label: "Hetzner Cloud API token" }] },
    });
    expect(entry?.kind === "cloud-server" && entry.sizes.length).toBeGreaterThan(0);
    // No plan can name it yet, so design suggests no size there.
    expect(suggestions.serverWithDatabase.map(({ provider }) => provider)).toEqual(
      CLOUD_TARGET_PROVIDERS.map(({ id }) => id),
    );
  });

  it("gives a provider's capabilities as its definition states them, whatever its id", async () => {
    const [hetzner] = CLOUD_PROVIDERS as [CloudProviderDefinition];
    const { livePricesVar: _livePricesVar, ...design } = hetzner.texts.design;
    const acme: CloudProviderDefinition = {
      ...hetzner,
      id: "acme",
      offering: {
        ...hetzner.offering,
        resize: false,
        deleteProtection: false,
        providerBackups: false,
        snapshots: { kind: "included" },
        serverSnapshotsOutliveServer: false,
        removal: { kind: "cancel-at-term-end", minimumTermMonths: 1 },
      },
      texts: {
        ...hetzner.texts,
        design,
        secops: { ...hetzner.texts.secops, firewallCheck: "server" },
      },
    };
    const { providers } = await providerCatalogue("1.2.3", [acme]);
    const [entry] = providers;
    expect(entry?.kind === "cloud-server" && entry.capabilities).toEqual({
      resize: false,
      deleteProtection: false,
      providerBackups: false,
      snapshots: "included",
      serverSnapshotsOutliveServer: false,
      removal: "cancel-at-term-end",
      firewall: "server",
      livePrices: false,
    });
  });
});
