// Feature 081: `dataEncryption` on plans, `encryptData` on requirements, and `OPSCREW_DATA_KEY` reservation (T8102, FR-8101-FR-8104).
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { CLOUD_PROVIDER_DECLARATIONS } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { previewPlanOf } from "./__fixtures__/preview-plan";
import { CICD_HOSTS, CICD_PROVIDERS, onGitHub } from "./cicd-hosts";
import { checkDataEncryption, DATA_KEY_ENV_VAR, UNLOCK_SSH_KEY_ENV_VAR } from "./data-encryption";
import {
  DataEncryptionSchema,
  DeclaredAppSchema,
  DeployPlanSchema,
  parseArtifact,
  RequirementsSchema,
  serializeArtifact,
} from "./index";
import { toJsonSchemas } from "./json-schema";

const FIXTURES = new URL("./__fixtures__/", import.meta.url);

/** A WireGuard public key, generated at runtime. */
const wgKey = () => randomBytes(32).toString("base64");

async function loadPlanFixture(name = "plan.yaml") {
  return parseArtifact("plan", await readFile(new URL(name, FIXTURES), "utf8"), name);
}

async function loadRequirementsFixture() {
  return parseArtifact(
    "requirements",
    await readFile(new URL("requirements.yaml", FIXTURES), "utf8"),
    "requirements.yaml",
  );
}

/** Provider declarations with a block volume declared for `ids` only. */
function declaringVolumes(ids: readonly string[]) {
  return CLOUD_PROVIDER_DECLARATIONS.map(({ volume: _, ...declared }) =>
    ids.includes(declared.id)
      ? { ...declared, volume: { minGb: 10, maxGb: 10240, resize: "online" as const } }
      : declared,
  );
}

/** Issues from `DeployPlanSchema.safeParse` formatted as `path: message`. */
function planIssues(plan: unknown): string[] {
  const result = DeployPlanSchema.safeParse(plan);
  return result.success
    ? []
    : result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
}

/** Issues from `checkDataEncryption` directly with controlled provider declarations. */
function checked(plan: unknown, declarations = declaringVolumes(["hetzner"])): string[] {
  const result = z
    .any()
    .superRefine((value, ctx) => checkDataEncryption(value, ctx, declarations))
    .safeParse(plan);
  return result.success
    ? []
    : result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
}

/** Asserts at least one issue at `path` containing every snippet in `parts`. */
function expectIssue(found: string[], path: string, ...parts: string[]) {
  const atPath = found.filter((line) => line.startsWith(`${path}: `));
  expect(atPath, found.join("\n")).toHaveLength(1);
  for (const part of parts) expect(atPath[0]).toContain(part);
}

describe("DataEncryptionSchema", () => {
  it("accepts file, volume, and own-server unencryptedSwap shapes", () => {
    expect(DataEncryptionSchema.parse({ backing: "file", sizeGb: 20 })).toEqual({
      backing: "file",
      sizeGb: 20,
    });
    expect(DataEncryptionSchema.parse({ backing: "volume", sizeGb: 50 })).toEqual({
      backing: "volume",
      sizeGb: 50,
    });
    expect(
      DataEncryptionSchema.parse({
        backing: "file",
        sizeGb: 10,
        unencryptedSwap: "accepted",
      }),
    ).toEqual({
      backing: "file",
      sizeGb: 10,
      unencryptedSwap: "accepted",
    });
  });

  it("is strict and refuses unknown keys, invalid backing, non-integer sizeGb, or bad unencryptedSwap", () => {
    expect(
      DataEncryptionSchema.safeParse({ backing: "file", sizeGb: 20, extra: true }).success,
    ).toBe(false);
    expect(DataEncryptionSchema.safeParse({ backing: "disk", sizeGb: 20 }).success).toBe(false);
    expect(DataEncryptionSchema.safeParse({ backing: "file", sizeGb: 20.5 }).success).toBe(false);
    expect(DataEncryptionSchema.safeParse({ backing: "file", sizeGb: 0 }).success).toBe(false);
    expect(DataEncryptionSchema.safeParse({ backing: "file", sizeGb: -10 }).success).toBe(false);
    expect(
      DataEncryptionSchema.safeParse({ backing: "file", sizeGb: 20, unencryptedSwap: true })
        .success,
    ).toBe(false);
  });
});

describe("DeployPlanSchema dataEncryption rules (081, FR-8101–FR-8104)", () => {
  it("is absent by default and every existing fixture plan serializes unchanged", async () => {
    const fixtureNames = [
      "plan.yaml",
      "plan-no-web.yaml",
      "before-placement/plan-hetzner.yaml",
      "before-placement/plan-digitalocean.yaml",
      "before-placement/plan-own.yaml",
      "before-placement/plan-portainer.yaml",
      "before-placement/plan-localhost.yaml",
      "before-placement/plan-cloudflare-workers.yaml",
      "before-placement/plan-github-pages.yaml",
    ];
    for (const name of fixtureNames) {
      const raw = await readFile(new URL(name, FIXTURES), "utf8");
      const parsed = parseArtifact("plan", raw, name);
      expect(parsed.dataEncryption, name).toBeUndefined();
      const serialized = serializeArtifact("plan", parsed);
      expect(serialized, name).not.toContain("dataEncryption");
      if (name === "plan.yaml") {
        expect(serialized, name).toBe(raw.replaceAll("\r\n", "\n"));
      } else {
        expect(serializeArtifact("plan", parseArtifact("plan", serialized, name)), name).toBe(
          serialized,
        );
      }
    }
  });

  it("accepts file backing on a created cloud server and on an own server", async () => {
    const cloud = await loadPlanFixture("plan.yaml");
    const parsedCloud = DeployPlanSchema.parse({
      ...cloud,
      dataEncryption: { backing: "file", sizeGb: 20 },
    });
    expect(parsedCloud.dataEncryption).toEqual({ backing: "file", sizeGb: 20 });

    const own = await loadPlanFixture("before-placement/plan-own.yaml");
    const parsedOwn = DeployPlanSchema.parse({
      ...own,
      dataEncryption: { backing: "file", sizeGb: 20, unencryptedSwap: "accepted" },
    });
    expect(parsedOwn.dataEncryption).toEqual({
      backing: "file",
      sizeGb: 20,
      unencryptedSwap: "accepted",
    });
  });

  it.each(CICD_PROVIDERS)(
    "takes it with %s only where the host's facts do (#775)",
    async (provider) => {
      const plan = await loadPlanFixture("plan.yaml");
      const encrypted = {
        ...plan,
        cicd: { ...plan.cicd, provider },
        dataEncryption: { backing: "file", sizeGb: 20 },
      };
      const said = planIssues(encrypted).filter((issue) => issue.startsWith("dataEncryption: "));
      if (onGitHub({ provider })) expect(said).toEqual([]);
      else {
        const { platform } = CICD_HOSTS[provider];
        expectIssue(said, "dataEncryption", `is on ${platform}`, "remove dataEncryption");
      }
    },
  );

  describe("refused targets", () => {
    it("refuses a Portainer target", async () => {
      const plan = await loadPlanFixture("before-placement/plan-portainer.yaml");
      const found = planIssues({ ...plan, dataEncryption: { backing: "file", sizeGb: 20 } });
      expectIssue(found, "dataEncryption", "Portainer", "remove dataEncryption");
    });

    it("refuses a Portainer Docker Swarm target", async () => {
      const plan = await loadPlanFixture("before-placement/plan-portainer.yaml");
      const swarmPlan = {
        ...plan,
        target: { ...plan.target, swarm: true },
        dataEncryption: { backing: "file", sizeGb: 20 },
      };
      const found = checked(swarmPlan);
      expectIssue(found, "dataEncryption", "Swarm", "remove dataEncryption");
    });

    it("refuses a hosting account target", async () => {
      const base = await loadPlanFixture("plan.yaml");
      const hostingPlan = {
        ...base,
        target: { provider: "hosting", panel: "cpanel", app: "php", webRoot: "public" },
        dataEncryption: { backing: "file", sizeGb: 20 },
      };
      const found = checked(hostingPlan);
      expectIssue(found, "dataEncryption", "hosting account", "remove dataEncryption");
    });

    it("refuses the localhost target", async () => {
      const plan = await loadPlanFixture("before-placement/plan-localhost.yaml");
      const found = planIssues({ ...plan, dataEncryption: { backing: "file", sizeGb: 20 } });
      expectIssue(found, "dataEncryption", "localhost", "remove dataEncryption");
    });

    it("refuses Cloudflare Workers (server-less target)", async () => {
      const plan = await loadPlanFixture("before-placement/plan-cloudflare-workers.yaml");
      const found = planIssues({ ...plan, dataEncryption: { backing: "file", sizeGb: 20 } });
      expectIssue(found, "dataEncryption", "Cloudflare", "remove dataEncryption");
    });

    it("refuses GitHub Pages (server-less target)", async () => {
      const plan = await loadPlanFixture("before-placement/plan-github-pages.yaml");
      const found = planIssues({ ...plan, dataEncryption: { backing: "file", sizeGb: 20 } });
      expectIssue(found, "dataEncryption", "GitHub Pages", "remove dataEncryption");
    });

    it("refuses a managed-cloud target that is not vps-compose (AWS, Azure, GCP)", async () => {
      const base = await loadPlanFixture("plan.yaml");
      const names = { aws: "an AWS", azure: "an Azure", gcp: "a Google Cloud" } as const;
      for (const provider of ["aws", "azure", "gcp"] as const) {
        const found = checked({
          ...base,
          target: { provider, compute: "ecs-fargate" },
          dataEncryption: { backing: "file", sizeGb: 20 },
        });
        expectIssue(found, "dataEncryption", "vps-compose", "remove dataEncryption");
        expectIssue(found, "dataEncryption", names[provider]);
      }
    });
  });

  it("refuses a preview environment's plan", async () => {
    const plan = previewPlanOf(await loadPlanFixture("plan.yaml"));
    const found = planIssues({ ...plan, dataEncryption: { backing: "file", sizeGb: 20 } });
    expectIssue(found, "dataEncryption", "preview", "remove dataEncryption");
  });

  describe("data on a server other than the app's", () => {
    it("refuses a data service placed on an extra server", async () => {
      const base = await loadPlanFixture("plan.yaml");
      const withDbOnExtra = {
        ...base,
        servers: [
          {
            name: "data",
            target: {
              provider: "hetzner",
              mode: "vps-compose",
              location: "nbg1",
              serverType: "cpx22",
              backups: false,
            },
          },
        ],
        services: base.services.map((service, i) =>
          i === 0 ? { ...service, server: "data" } : service,
        ),
        network: {
          range: "10.200.4.0/24",
          members: [
            { name: "app", address: "10.200.4.1", port: 51820, publicKey: wgKey() },
            { name: "data", address: "10.200.4.2", port: 51820, publicKey: wgKey() },
          ],
        },
        dataEncryption: { backing: "file", sizeGb: 20 },
      };
      const found = planIssues(withDbOnExtra);
      expectIssue(found, "dataEncryption", "data", "app's server");
    });

    it("refuses kept data on an extra storage server (servers[].storage)", async () => {
      const base = await loadPlanFixture("plan.yaml");
      const withStorageServer = {
        ...base,
        servers: [
          {
            name: "files",
            target: { provider: "own", mode: "vps-compose", arch: "amd64" },
            storage: {
              kind: "sftp-links",
              hostname: "storage.example.com",
              dir: "/mnt/files",
            },
          },
        ],
        network: {
          range: "10.200.4.0/24",
          members: [
            { name: "app", address: "10.200.4.1", port: 51820, publicKey: wgKey() },
            { name: "files", address: "10.200.4.2", port: 51820, publicKey: wgKey() },
          ],
        },
        dataEncryption: { backing: "file", sizeGb: 20 },
      };
      const found = planIssues(withStorageServer);
      expectIssue(found, "dataEncryption", "files", "storage");
    });

    it("refuses a database replica on another server", async () => {
      const base = await loadPlanFixture("plan.yaml");
      const withReplica = {
        ...base,
        servers: [
          {
            name: "standby",
            target: {
              provider: "hetzner",
              mode: "vps-compose",
              location: "nbg1",
              serverType: "cpx22",
              backups: false,
            },
          },
        ],
        services: base.services.map((service, i) =>
          i === 0 ? { ...service, replica: { server: "standby" } } : service,
        ),
        network: {
          range: "10.200.4.0/24",
          members: [
            { name: "app", address: "10.200.4.1", port: 51820, publicKey: wgKey() },
            { name: "standby", address: "10.200.4.2", port: 51820, publicKey: wgKey() },
          ],
        },
        dataEncryption: { backing: "file", sizeGb: 20 },
      };
      const found = planIssues(withReplica);
      expectIssue(found, "dataEncryption", "replica", "standby");
    });

    it("refuses a service recorded in deployment.placement on another server (even without services[].server)", async () => {
      const base = await loadPlanFixture("plan.yaml");
      const withPlacement = {
        ...base,
        deployment: { ...base.deployment, placement: { postgres: "data" } },
        dataEncryption: { backing: "file", sizeGb: 20 },
      };
      const found = planIssues(withPlacement);
      expectIssue(found, "dataEncryption", "postgres", "data");
    });

    it("refuses an in-progress move between servers (even moving back to app)", async () => {
      const base = await loadPlanFixture("plan.yaml");
      const withMove = {
        ...base,
        servers: [
          {
            name: "data",
            target: {
              provider: "hetzner",
              mode: "vps-compose",
              location: "nbg1",
              serverType: "cpx22",
              backups: false,
            },
          },
        ],
        network: {
          range: "10.200.4.0/24",
          members: [
            { name: "app", address: "10.200.4.1", port: 51820, publicKey: wgKey() },
            { name: "data", address: "10.200.4.2", port: 51820, publicKey: wgKey() },
          ],
        },
        move: { service: "db", from: "data", to: "app", step: "started", copy: "dump" },
        dataEncryption: { backing: "file", sizeGb: 20 },
      };
      const found = planIssues(withMove);
      expectIssue(found, "dataEncryption", "db", "data");
    });

    it("allows an extra server that holds only monitoring (no app data)", async () => {
      const base = await loadPlanFixture("plan.yaml");
      const withMonitor = {
        ...base,
        servers: [
          {
            name: "monitor",
            target: {
              provider: "hetzner",
              mode: "vps-compose",
              location: "nbg1",
              serverType: "cpx22",
              backups: false,
            },
          },
        ],
        observability: {
          ...base.observability,
          monitoring: {
            enabled: true,
            where: { kind: "server", server: "monitor" },
            versions: {
              grafana: "11.5.0",
              prometheus: "3.2.0",
              loki: "3.4.0",
              alloy: "1.7.0",
            },
            retention: { metricsDays: 14, metricsMaxGb: 5, logsDays: 14 },
          },
        },
        network: {
          range: "10.200.4.0/24",
          members: [
            { name: "app", address: "10.200.4.1", port: 51820, publicKey: wgKey() },
            { name: "monitor", address: "10.200.4.2", port: 51820, publicKey: wgKey() },
          ],
        },
        dataEncryption: { backing: "file", sizeGb: 20 },
      };
      expect(planIssues(withMonitor)).toEqual([]);
    });
  });

  describe("backing and sizeGb rules", () => {
    it("accepts backing: volume within the provider's declared volume.minGb..maxGb", async () => {
      const base = await loadPlanFixture("plan.yaml");
      for (const sizeGb of [10, 50, 10240]) {
        expect(
          checked({ ...base, dataEncryption: { backing: "volume", sizeGb } }),
          `sizeGb=${sizeGb}`,
        ).toEqual([]);
      }
    });

    it("refuses backing: volume at a provider without a volume declaration", async () => {
      const base = await loadPlanFixture("plan.yaml");
      const found = checked(
        { ...base, dataEncryption: { backing: "volume", sizeGb: 20 } },
        declaringVolumes([]),
      );
      expectIssue(found, "dataEncryption.backing", "hetzner", "file");
    });

    it("refuses backing: volume on an own server", async () => {
      const own = await loadPlanFixture("before-placement/plan-own.yaml");
      const found = planIssues({ ...own, dataEncryption: { backing: "volume", sizeGb: 20 } });
      expectIssue(found, "dataEncryption.backing", "own", "file");
    });

    it("refuses backing: volume with sizeGb outside volume.minGb..maxGb", async () => {
      const base = await loadPlanFixture("plan.yaml");
      const tooSmall = checked({ ...base, dataEncryption: { backing: "volume", sizeGb: 9 } });
      expectIssue(tooSmall, "dataEncryption.sizeGb", "10", "10240");

      const tooLarge = checked({ ...base, dataEncryption: { backing: "volume", sizeGb: 10241 } });
      expectIssue(tooLarge, "dataEncryption.sizeGb", "10", "10240");
    });

    it("accepts backing: file within 1..1024 GB and refuses outside it", async () => {
      const base = await loadPlanFixture("plan.yaml");
      expect(planIssues({ ...base, dataEncryption: { backing: "file", sizeGb: 1 } })).toEqual([]);
      expect(planIssues({ ...base, dataEncryption: { backing: "file", sizeGb: 1024 } })).toEqual(
        [],
      );
      const tooLarge = planIssues({ ...base, dataEncryption: { backing: "file", sizeGb: 1025 } });
      expectIssue(tooLarge, "dataEncryption.sizeGb", "1", "1024");
    });
  });

  describe("unencryptedSwap", () => {
    it("refuses unencryptedSwap off an own server", async () => {
      const base = await loadPlanFixture("plan.yaml");
      const found = planIssues({
        ...base,
        dataEncryption: { backing: "file", sizeGb: 20, unencryptedSwap: "accepted" },
      });
      expectIssue(found, "dataEncryption.unencryptedSwap", "own", "remove");
    });
  });
});

describe("RequirementsSchema encryptData (081, FR-8101–FR-8102)", () => {
  it("parses existing requirements unchanged with encryptData absent", async () => {
    const req = await loadRequirementsFixture();
    expect(req.encryptData).toBeUndefined();
    expect(RequirementsSchema.parse(req)).toEqual(req);
  });

  it("accepts boolean encryptData and refuses non-boolean values", async () => {
    const req = await loadRequirementsFixture();
    expect(RequirementsSchema.parse({ ...req, encryptData: true }).encryptData).toBe(true);
    expect(RequirementsSchema.parse({ ...req, encryptData: false }).encryptData).toBe(false);
    expect(RequirementsSchema.safeParse({ ...req, encryptData: "yes" }).success).toBe(false);
  });
});

describe("OPSCREW_DATA_KEY and OPSCREW_UNLOCK_SSH_KEY reservation", () => {
  for (const reserved of [DATA_KEY_ENV_VAR, UNLOCK_SSH_KEY_ENV_VAR]) {
    it(`refuses an app variable named ${reserved} in DeployPlanSchema`, async () => {
      const base = await loadPlanFixture("plan.yaml");
      const found = planIssues({
        ...base,
        app: {
          ...base.app,
          env: [...base.app.env, { name: reserved, secret: true, source: "user" }],
        },
      });
      expectIssue(found, `app.env.${base.app.env.length}.name`, reserved, "OpsCrew");
    });

    it(`refuses an app variable named ${reserved} in DeclaredAppSchema`, () => {
      const result = DeclaredAppSchema.safeParse({
        schemaVersion: 1,
        app: { env: [{ name: reserved, secret: true }] },
      });
      expect(result.success).toBe(false);
      const messages = result.success ? [] : result.error.issues.map((issue) => issue.message);
      expect(messages.some((m) => m.includes(reserved) && m.includes("OpsCrew"))).toBe(true);
    });
  }
});

describe("Generated JSON schemas diff for 081", () => {
  it("adds only the optional dataEncryption field on plan and encryptData on requirements", async () => {
    const schemas = toJsonSchemas();
    const planSchema = schemas.plan as {
      properties: Record<string, unknown>;
      required?: string[];
    };
    expect(planSchema.properties.dataEncryption).toEqual({
      type: "object",
      properties: {
        backing: { type: "string", enum: ["volume", "file"] },
        sizeGb: { type: "integer", minimum: 1, maximum: 9007199254740991 },
        unencryptedSwap: { type: "string", const: "accepted" },
      },
      required: ["backing", "sizeGb"],
      additionalProperties: false,
    });
    expect(planSchema.required ?? []).not.toContain("dataEncryption");

    const reqSchema = schemas.requirements as {
      properties: Record<string, unknown>;
      required?: string[];
    };
    expect(reqSchema.properties.encryptData).toEqual({ type: "boolean" });
    expect(reqSchema.required ?? []).not.toContain("encryptData");

    // Verify committed JSON schemas match the newly added optional fields.
    const committedPlan = JSON.parse(
      await readFile(new URL("../schemas/plan.schema.json", import.meta.url), "utf8"),
    ) as { properties: Record<string, unknown>; required?: string[] };
    expect(committedPlan.properties.dataEncryption).toEqual(planSchema.properties.dataEncryption);
    expect(committedPlan.required ?? []).not.toContain("dataEncryption");

    const committedReq = JSON.parse(
      await readFile(new URL("../schemas/requirements.schema.json", import.meta.url), "utf8"),
    ) as { properties: Record<string, unknown>; required?: string[] };
    expect(committedReq.properties.encryptData).toEqual(reqSchema.properties.encryptData);
    expect(committedReq.required ?? []).not.toContain("encryptData");
  });
});
