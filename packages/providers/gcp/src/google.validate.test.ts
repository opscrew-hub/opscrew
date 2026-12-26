/**
 * Real OpenTofu schema validation against `hashicorp/google ~> 8.0` (Feature 039, T3908).
 * Skipped during offline unit tests unless `OPSCREW_IT=1` is set.
 */
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { ProjectFacts, Requirements } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { DATA_TASK } from "./__fixtures__/data-task";
import { RELEASE } from "./__fixtures__/release";
import { applyGcpOverrides, designGcpTarget, renderGcpHcl } from "./index";

const execFileAsync = promisify(execFile);
const IT_ENABLED = process.env.OPSCREW_IT === "1";
const TOFU_BIN = process.env.OPSCREW_TOFU_BIN || "tofu";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  }
});

function sampleFacts(dbKind: "postgres" | "mysql" = "postgres"): ProjectFacts {
  return {
    schemaVersion: 1,
    name: "acme-gcp",
    language: "typescript",
    packageManager: "pnpm",
    appKind: "fullstack",
    platformExport: "none",
    port: 3000,
    healthEndpoint: "/health",
    services: [
      { kind: dbKind, confidence: "high", evidence: [dbKind] },
      { kind: "redis", confidence: "high", evidence: ["ioredis"] },
      { kind: "queue", confidence: "high", evidence: ["bullmq"] },
    ],
    envVars: [],
    hasDockerfile: true,
    hasDockerignore: true,
    warnings: [],
  } as unknown as ProjectFacts;
}

function sampleRequirements(): Requirements {
  return {
    schemaVersion: 1,
    expectedMonthlyUsers: "10k-100k",
    budgetMonthly: { amount: 250, currency: "USD" },
    provider: "gcp",
    region: "us-east",
    uptime: "standard",
    dataCriticality: "important",
    domain: "app.example.com",
    dnsProvider: "cloudflare",
  } as unknown as Requirements;
}

async function runTofuValidate(files: readonly { path: string; content: string }[]) {
  const baseTmp = process.env.OPSCREW_TEST_TMP || os.tmpdir();
  const dir = await mkdtemp(path.join(baseTmp, "opscrew-google-validate-"));
  tempDirs.push(dir);
  for (const file of files) {
    await writeFile(path.join(dir, file.path), file.content, "utf8");
  }
  await execFileAsync(TOFU_BIN, ["init", "-backend=false", "-no-color"], {
    cwd: dir,
    timeout: 480_000,
    env: process.env,
  });
  try {
    const { stdout } = await execFileAsync(TOFU_BIN, ["validate", "-json", "-no-color"], {
      cwd: dir,
      timeout: 120_000,
      env: process.env,
    });
    return JSON.parse(stdout) as { valid: boolean; diagnostics: unknown[] };
  } catch (err) {
    const out = (err as { stdout?: string }).stdout;
    if (typeof out === "string" && out.trim().startsWith("{")) {
      return JSON.parse(out) as { valid: boolean; diagnostics: unknown[] };
    }
    throw err;
  }
}

type Attributes = Record<string, unknown>;
interface Change {
  address: string;
  type: string;
  name: string;
  index?: string | number;
  change: {
    actions: string[];
    before: Attributes | null;
    after: Attributes | null;
    after_unknown: Attributes;
    after_sensitive?: unknown;
    replace_paths?: unknown[];
  };
}
interface PlanJson {
  resource_changes: Change[];
  output_changes: Record<string, { after?: unknown }>;
}
interface Held {
  type: string;
  name: string;
  key?: string | number;
  attributes: Attributes;
  /** Where the attributes hold what a state marks as sensitive. */
  sensitive?: Step[][];
}
/** One step of the way to a value, as a state writes it. */
type Step =
  | { type: "get_attr"; value: string }
  | { type: "index"; value: { value: number; type: "number" } };

/** The ways to each value that the engine shows as sensitive. */
function sensitiveIn(shown: unknown, at: Step[] = []): Step[][] {
  if (shown === true) return [at];
  if (Array.isArray(shown)) {
    return shown.flatMap((one, value) =>
      sensitiveIn(one, [...at, { type: "index", value: { value, type: "number" } }]),
    );
  }
  if (typeof shown !== "object" || shown === null) return [];
  return Object.entries(shown).flatMap(([value, one]) =>
    sensitiveIn(one, [...at, { type: "get_attr", value }]),
  );
}

/** The provider's versions of the resources that aren't on their first. */
const SCHEMA_VERSIONS: Readonly<Record<string, number>> = {
  google_compute_instance: 6,
  google_project_service: 0,
};

/** Where Google keeps the resources whose references the provider checks. */
const COLLECTIONS: Readonly<Record<string, string>> = {
  google_service_account: "serviceAccounts",
  google_compute_subnetwork: "regions/us-central1/subnetworks",
};

/** What an apply of `plan` leaves in the state: what it plans, with a value for what Google sets. */
function applied(plan: PlanJson): Held[] {
  return plan.resource_changes
    .filter(({ change }) => change.after !== null)
    .map(({ type, name, index, address, change }) => {
      const made: Attributes = {};
      const own = address.replace(/[^a-z]+/g, "-").slice(-40);
      const collection = COLLECTIONS[type] ?? "global/networks";
      for (const [field, unknown] of Object.entries(change.after_unknown)) {
        if (unknown === true && /^(id|name|email|self_link|private_ip_address|uri)$/.test(field)) {
          made[field] = `projects/acme-dev-1234/${collection}/${own}`;
          if (field === "email") made[field] = `${own}@acme-dev-1234.iam.gserviceaccount.com`;
          if (field === "uri") made[field] = "https://shop-prod-abc.run.app";
        }
      }
      if (type === "google_compute_address") {
        if (change.after_unknown.address === true) made.address = "203.0.113.5";
        made.users = ["projects/acme-dev-1234/zones/us-central1-a/instances/opscrew-shop-prod"];
      }
      return {
        type,
        name,
        ...(index === undefined ? {} : { key: index }),
        attributes: { ...change.after, ...made },
        // Without them the engine sees a change in each: the state had them as no secret.
        sensitive: sensitiveIn(change.after_sensitive),
      };
    });
}

const block = (value: unknown) => (value as Attributes[] | undefined)?.[0] ?? {};

/** `terraform_data` takes any type, so a state names each value's own. */
const withTypes = (attributes: Attributes): Attributes =>
  Object.fromEntries(
    Object.entries(attributes).map(([field, value]) => [
      field,
      field === "id" || typeof value !== "string" ? value : { value, type: "string" },
    ]),
  );

/** The plan of `files` as JSON, on a state that holds `held`; nothing reaches Google Cloud. */
async function tofuPlan(
  files: readonly { path: string; content: string }[],
  held: readonly Held[],
  variables: Readonly<Record<string, string>> = {},
): Promise<PlanJson> {
  const dir = await mkdtemp(path.join(process.env.OPSCREW_TEST_TMP || os.tmpdir(), "opscrew-gp-"));
  tempDirs.push(dir);
  for (const file of files) await writeFile(path.join(dir, file.path), file.content, "utf8");
  const named = new Map<string, Held[]>();
  for (const one of held) {
    const address = `${one.type}.${one.name}`;
    named.set(address, [...(named.get(address) ?? []), one]);
  }
  const state = {
    version: 4,
    terraform_version: "1.11.0",
    serial: 1,
    lineage: "00000000-0000-0000-0000-000000000000",
    outputs: {},
    resources: [...named.values()].map((all) => ({
      mode: "managed",
      type: all[0]?.type,
      name: all[0]?.name,
      provider:
        all[0]?.type === "terraform_data"
          ? 'provider["terraform.io/builtin/terraform"]'
          : 'provider["registry.opentofu.org/hashicorp/google"]',
      instances: all.map(({ key, attributes, sensitive = [] }) => ({
        ...(key === undefined ? {} : { index_key: key }),
        schema_version: SCHEMA_VERSIONS[all[0]?.type ?? ""] ?? 0,
        attributes: all[0]?.type === "terraform_data" ? withTypes(attributes) : attributes,
        sensitive_attributes: sensitive,
      })),
    })),
  };
  await writeFile(path.join(dir, "terraform.tfstate"), JSON.stringify(state), "utf8");
  const env = {
    ...process.env,
    GOOGLE_OAUTH_ACCESS_TOKEN: "synthetic",
    TF_VAR_project_id: "acme-dev-1234",
    ...variables,
  };
  const tofu = (...args: string[]) =>
    execFileAsync(TOFU_BIN, args, { cwd: dir, timeout: 480_000, env, maxBuffer: 64 * 1024 * 1024 });
  await tofu("init", "-no-color");
  await tofu("plan", "-refresh=false", "-no-color", "-out=plan.tfplan");
  return JSON.parse((await tofu("show", "-json", "plan.tfplan")).stdout) as PlanJson;
}

describe.skipIf(!IT_ENABLED)("what a plan on Google Cloud does (#540)", () => {
  it("deletes nothing an earlier OpsCrew made, and has no value of the app in it", async () => {
    const { target } = designGcpTarget({
      facts: sampleFacts("postgres"),
      requirements: sampleRequirements(),
      preset: "balanced",
    });
    const secret = "projects/acme-dev-1234/secrets/DATABASE_URL";
    const held = [
      {
        type: "google_secret_manager_secret",
        name: "app",
        key: "DATABASE_URL",
        attributes: { id: secret },
      },
      {
        type: "google_secret_manager_secret_iam_member",
        name: "runtime_accessor",
        key: "DATABASE_URL",
        attributes: { id: `${secret}/roles/secretmanager.secretAccessor/x` },
      },
      {
        type: "google_memorystore_instance",
        name: "app",
        attributes: { id: "projects/acme-dev-1234/locations/us-central1/instances/valkey-shop" },
      },
    ];
    const files = renderGcpHcl({
      appName: "shop",
      environment: "prod",
      target,
      domain: "app.example.com",
      secretNames: ["DATABASE_URL"],
      stateResources: held.map(
        ({ type, name, key }) => `${type}.${name}${key === undefined ? "" : `["${key}"]`}`,
      ),
      github: { owner: "acme", repo: "web", environmentName: "prod" },
    });
    const plan = await tofuPlan(files, held);
    const done = plan.resource_changes.map(({ address, change }) => [address, ...change.actions]);
    expect(done.filter(([, action]) => action !== "create")).toEqual([
      ["google_memorystore_instance.app", "forget"],
      ['google_secret_manager_secret.app["DATABASE_URL"]', "forget"],
      ['google_secret_manager_secret_iam_member.runtime_accessor["DATABASE_URL"]', "forget"],
    ]);
    // OpsCrew makes the app's database user after the apply: its name is known, no password is.
    expect(plan.output_changes.database_user?.after).toBe("opscrew");
    const passwords: string[] = [];
    JSON.stringify(plan.resource_changes, (key, value: unknown) => {
      if (/password|secret_data/.test(key) && typeof value === "string") passwords.push(key);
      return value;
    });
    expect(passwords).toEqual([]);
  }, 600_000);

  it("is valid with an address that the user reserved (#575)", async () => {
    const { target } = designGcpTarget({
      facts: sampleFacts("postgres"),
      requirements: sampleRequirements(),
      preset: "lean",
    });
    const files = renderGcpHcl({
      appName: "shop",
      environment: "prod",
      target: applyGcpOverrides(target, ["compute=compute-engine"]).target,
      github: { owner: "acme", repo: "web", environmentName: "prod" },
      serverAddressReservedAs: "shop-ip",
    });
    expect(await runTofuValidate(files)).toMatchObject({ valid: true, diagnostics: [] });
  }, 600_000);

  it("reserves the address a server has, and changes nothing of the server (#575)", async () => {
    const { target } = designGcpTarget({
      facts: sampleFacts("postgres"),
      requirements: sampleRequirements(),
      preset: "lean",
    });
    const files = (size: string, serverAddressUnknown: boolean) =>
      renderGcpHcl({
        appName: "shop",
        environment: "prod",
        target: applyGcpOverrides(target, ["compute=compute-engine", `compute.machineType=${size}`])
          .target,
        github: { owner: "acme", repo: "web", environmentName: "prod" },
        ...(serverAddressUnknown ? { serverAddressUnknown } : {}),
      });
    const lent = "203.0.113.7";
    let state: Held[] = [];
    for (let round = 0; round < 4; round += 1) {
      state = applied(await tofuPlan(files("e2-small", true), state));
      const server = state.find(({ type }) => type === "google_compute_instance");
      const network = block(server?.attributes.network_interface);
      Object.assign(network, { subnetwork_project: "acme-dev-1234" });
      Object.assign(block(network.access_config), { nat_ip: lent });
    }
    const does = (plan: PlanJson, name: string) => {
      const found = plan.resource_changes.find(({ address }) => address === name)?.change;
      const { before, after, after_unknown: unknown = {} } = found ?? {};
      // Also one that the plan drops, or that only the apply will know.
      const fields = Object.keys({ ...before, ...after, ...unknown }).filter(
        (field) =>
          JSON.stringify(after?.[field]) !== JSON.stringify(before?.[field]) ||
          /true/.test(JSON.stringify(unknown[field] ?? {})),
      );
      return { actions: found?.actions, fields, after, before };
    };
    // Google's provider can name an update in which nothing differs, on a state that Google didn't write.
    const stays = ({ actions }: ReturnType<typeof does>) =>
      ["no-op", "update"].includes(actions?.join() ?? "");
    for (const [size, differs] of [
      ["e2-small", []],
      ["e2-medium", ["machine_type"]],
    ] as const) {
      const plan = await tofuPlan(files(size, false), state, { TF_VAR_server_address: lent });
      const server = does(plan, "google_compute_instance.app");
      expect(server.fields).toEqual(differs);
      expect(stays(server)).toBe(true);
      const address = does(plan, "google_compute_address.app");
      expect([address.actions, address.after?.address]).toEqual([["create"], lent]);
      // The next plan doesn't name the address again, and keeps it.
      const next = await tofuPlan(files(size, false), applied(plan));
      for (const name of ["google_compute_instance.app", "google_compute_address.app"]) {
        const one = does(next, name);
        expect([name, one.fields, stays(one)]).toEqual([name, [], true]);
      }
    }
  }, 600_000);

  it.each(["cloud-run", "compute-engine"])(
    "changes nothing again of what it made, whatever Google and the deploys set (%s)",
    async (compute) => {
      const { target } = designGcpTarget({
        facts: sampleFacts("postgres"),
        requirements: sampleRequirements(),
        preset: "balanced",
      });
      const files = renderGcpHcl({
        appName: "shop",
        environment: "prod",
        target: applyGcpOverrides(target, [`compute=${compute}`]).target,
        domain: "app.example.com",
        dnsProvider: "cloudflare",
        secretNames: ["DATABASE_URL"],
        ...(compute === "cloud-run" ? { appEnv: { APP_ENV: "prod" } } : {}),
        github: { owner: "acme", repo: "web", environmentName: "prod" },
      });
      // Each plan fills in what the one before couldn't know of the other resources.
      let state: Held[] = [];
      for (let round = 0; round < 4; round += 1) {
        state = applied(await tofuPlan(files, state));
        const server = state.find(({ type }) => type === "google_compute_instance");
        const network = block(server?.attributes.network_interface);
        Object.assign(network, { subnetwork_project: "acme-dev-1234" });
      }
      for (const { type, attributes } of state) {
        if (type === "google_cloud_run_v2_service") {
          Object.assign(attributes, { client: "gcloud", client_version: "545.0.0" });
          const template = block(attributes.template);
          template.labels = { "client.knative.dev/nonce": "abcdefghij" };
          Object.assign(block(template.containers), { name: "shop-1", image: "deployed:1" });
        }
        if (type === "google_sql_database_instance") {
          Object.assign(block(attributes.settings), { disk_size: 37 });
        }
        if (type === "google_compute_global_forwarding_rule") {
          Object.assign(attributes, { ip_address: "203.0.113.10", ip_addresses: [] });
        }
        if (type === "google_memorystore_instance") {
          attributes.maintenance_version = "20261101_01_00";
        }
        if (type === "google_compute_instance") {
          const image = "projects/ubuntu-os-cloud/global/images/ubuntu-2404-noble-amd64-v20261201";
          const disk = block(block(attributes.boot_disk).initialize_params);
          disk.image = `https://www.googleapis.com/compute/v1/${image}`;
        }
      }
      const again = await tofuPlan(files, state);
      // What only Google knows isn't in this state, so a plan may still name such an attribute.
      const differences = again.resource_changes.flatMap(({ address, change }) => {
        const differs = Object.entries(change.after ?? {}).filter(
          ([field, value]) => JSON.stringify(value) !== JSON.stringify(change.before?.[field]),
        );
        const replaced = change.replace_paths ?? [];
        return differs.length + replaced.length === 0 ? [] : [[address, differs, replaced]];
      });
      expect(again.resource_changes.length).toBeGreaterThan(20);
      expect(differences).toEqual([]);
    },
    600_000,
  );
});

describe.skipIf(!IT_ENABLED)("connecting the bucket of an earlier OpsCrew (109)", () => {
  it.each([{ signsLinks: true }, { s3Key: true }])(
    "changes it in place and replaces nothing (%o)",
    async (bucket) => {
      const { target } = designGcpTarget({
        facts: sampleFacts(),
        requirements: sampleRequirements(),
        preset: "lean",
        appBucket: {
          browserUploads: true,
          storageGb: 50,
          egressGbPerMonth: 250,
          existing: true,
          ...bucket,
        },
      });
      const storage = target.components.storage;
      if (storage === undefined) throw new Error("no bucket");
      const before = { ...target.components, storage: { ...storage, config: {} } };
      const files = (components: typeof target.components) =>
        renderGcpHcl({
          appName: "shop",
          environment: "prod",
          target: { ...target, components },
          github: { owner: "acme", repo: "web", environmentName: "prod" },
        });
      let state: Held[] = [];
      for (let round = 0; round < 3; round += 1) {
        state = applied(await tofuPlan(files(before), state));
      }
      const plan = await tofuPlan(files(target.components), state);
      const of = (address: string) =>
        plan.resource_changes.find((one) => one.address === address)?.change.actions;
      expect(of("google_storage_bucket.app")).toEqual(["update"]);
      expect(of("google_storage_bucket_iam_member.runtime_object_user")).toEqual(["no-op"]);
      expect(
        plan.resource_changes.filter(({ change }) => change.actions.includes("delete")),
      ).toEqual([]);
    },
    600_000,
  );
});

describe.skipIf(!IT_ENABLED)("GCP HCL OpenTofu validation against hashicorp/google (T3908)", () => {
  it("validates full Cloud Run v2 + Artifact Registry + Secrets + Cloud SQL Postgres + Memorystore Valkey + PSC + Global ALB HCL, and what an earlier OpsCrew made", async () => {
    const { target } = designGcpTarget({
      facts: sampleFacts("postgres"),
      requirements: sampleRequirements(),
      preset: "production-ha",
    });
    // The bucket of an app that an earlier OpsCrew designed.
    target.components.storage = {
      service: "cloud-storage",
      why: "fixture",
      monthlyCostUsd: 0.5,
      config: {},
      alternatives: [],
    };
    for (const fileRules of [undefined, { yours: true, days: 30 }]) {
      const files = renderGcpHcl({
        appName: "acme-gcp",
        environment: "prod",
        target,
        domain: "app.example.com",
        dnsProvider: "cloudflare",
        secretNames: ["APP_SECRET", "DATABASE_URL"],
        appEnv: { APP_ENV: "prod" },
        stateResources: [
          'google_secret_manager_secret.app["APP_SECRET"]',
          'google_secret_manager_secret_iam_member.runtime_accessor["APP_SECRET"]',
          "google_memorystore_instance.app",
          "terraform_data.files_since",
        ],
        ...(fileRules === undefined ? { keptBucket: "opscrew-files-0a1b" } : { fileRules }),
        dataTask: DATA_TASK,
        release: RELEASE,
        workers: [
          { name: "mailer", command: "node m.js", count: 2, single: false },
          { name: "beat", command: "node b.js", count: 1, single: true },
        ],
        jobs: [
          {
            ...{ name: "tick", schedule: "*/5 * * * *", start: ["node", "t.js"] },
            ...{ memoryMb: 512, timeoutSeconds: 300, callsApp: true },
          },
        ],
        github: { owner: "acme", repo: "web", environmentName: "prod" },
      });
      const result = await runTofuValidate(files);
      expect(result.valid, JSON.stringify(result.diagnostics, null, 2)).toBe(true);
    }
  }, 600_000);

  it.each([
    ["Google's client on Cloud Run", { signsLinks: true }, "cloud-run"],
    ["an S3 client on Cloud Run", { s3Key: true }, "cloud-run"],
    ["an S3 client on a server", { s3Key: true }, "compute-engine"],
  ])(
    "validates the app's bucket for %s (109)",
    async (_what, bucket, compute) => {
      const { target } = designGcpTarget({
        facts: sampleFacts(),
        requirements: sampleRequirements(),
        preset: "lean",
        appBucket: { browserUploads: true, storageGb: 50, egressGbPerMonth: 250, ...bucket },
      });
      const result = await runTofuValidate(
        renderGcpHcl({
          appName: "acme-gcp",
          environment: "prod",
          target: applyGcpOverrides(target, [`compute=${compute}`]).target,
          secretNames: ["S3_BUCKET"],
          github: { owner: "acme", repo: "web", environmentName: "prod" },
        }),
      );
      expect(result.valid, JSON.stringify(result.diagnostics, null, 2)).toBe(true);
    },
    600_000,
  );

  it("validates Compute Engine + Compose + Caddy + IAP + instance-scoped IAM + existingVpcId + MySQL + branch-mode WIF HCL", async () => {
    const base = designGcpTarget({
      facts: sampleFacts("mysql"),
      requirements: sampleRequirements(),
      preset: "lean",
      pins: {
        projectId: "acme-dev-1234",
        existingVpcId: "projects/acme-dev-1234/global/networks/shared-vpc",
      },
    }).target;
    const gce = applyGcpOverrides(base, ["compute=compute-engine"]).target;
    const result = await runTofuValidate(
      renderGcpHcl({
        appName: "acme-gcp",
        environment: "dev",
        target: gce,
        domain: "dev.example.com",
        secretNames: ["DATABASE_URL"],
        dataTask: DATA_TASK,
        github: { owner: "acme", repo: "web", branch: "main" },
      }),
    );
    expect(result.valid, JSON.stringify(result.diagnostics, null, 2)).toBe(true);
  }, 600_000);
});
