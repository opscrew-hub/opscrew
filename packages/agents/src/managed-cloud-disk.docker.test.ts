/**
 * What the clouds change of a database by themselves, or its user in the cloud's console (issue
 * #540): a larger disk, its automatic growth, another zone after the standby took over, a newer
 * minor version. A later plan of the real AWS and Google providers must leave the database alone. The
 * same for Azure is in `azure/plan.docker.test.ts`: its provider signs in before it plans anything.
 *
 * Runs only with `OPSCREW_DOCKER_TESTS=1` and OpenTofu (`OPSCREW_TOFU_BIN` or `tofu` on PATH), which
 * downloads the providers. They sign in with made-up credentials: a plan that doesn't refresh asks
 * the clouds nothing.
 */
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { DeployPlan } from "@opscrew/plan-schema";
import { afterAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { managedCloudProject, provisionWithValues } from "./testing/managed-cloud";

const run = promisify(execFile);
const RUN = process.env.OPSCREW_DOCKER_TESTS === "1";
const TMP = process.env.OPSCREW_TEST_TMP ?? os.tmpdir();
const TOFU = process.env.OPSCREW_TOFU_BIN ?? "tofu";

const DATABASES = {
  aws: {
    type: "aws_db_instance",
    provider: `provider "aws" {
  region                      = "eu-central-1"
  skip_credentials_validation = true
  skip_metadata_api_check     = true
  skip_requesting_account_id  = true
}`,
    /** What the database's own block takes from the files beside it. */
    literals: [
      ["aws_db_parameter_group.app.name", '"opscrew-shop-api-prod-db"'],
      ["aws_db_subnet_group.app.name", '"opscrew-shop-api-prod"'],
      ["aws_security_group.db.id", '"sg-0123456789abcdef0"'],
    ],
    now: (mysql: boolean) => ({
      id: "db-ABCDEFGHIJKLMNOPQRSTUVWXYZ",
      allocated_storage: 64,
      // Automatic growth, turned on in the RDS console.
      max_allocated_storage: 100,
      availability_zone: "eu-central-1c",
      engine_version: mysql ? "8.4.9" : "17.9",
      engine_version_actual: mysql ? "8.4.9" : "17.9",
    }),
    resized: { instance_class: "db.t4g.large" },
  },
  gcp: {
    type: "google_sql_database_instance",
    provider: `provider "google" {
  project = "acme-dev-1234"
  region  = "europe-west1"
}`,
    literals: [
      ["local.active_vpc_id", '"projects/acme-dev-1234/global/networks/app"'],
      ["var.region", '"europe-west1"'],
      ["  depends_on = [google_service_networking_connection.private_vpc]\n", ""],
    ],
    now: () => ({ id: "opscrew-shop-api-prod" }),
    resized: { deletion_protection: true },
  },
} as const;

const PlanSchema = z.object({
  resource_changes: z.array(
    z.object({
      change: z.object({
        before: z.unknown(),
        after: z.record(z.string(), z.unknown()),
        after_unknown: z.record(z.string(), z.unknown()),
      }),
    }),
  ),
});

/** The paths that differ between two values of a plan's JSON, or aren't known before the apply. */
function differing(before: unknown, after: unknown, unknown: unknown, at = ""): string[] {
  if (unknown === true) return [`${at} (known after apply)`];
  const fields = (value: unknown): Record<string, unknown> =>
    typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  const keys = new Set([before, after, unknown].flatMap((value) => Object.keys(fields(value))));
  if (keys.size === 0) {
    return before === after || JSON.stringify(before) === JSON.stringify(after)
      ? []
      : [`${at}: ${JSON.stringify(before)} to ${JSON.stringify(after)}`];
  }
  return [...keys].flatMap((key) =>
    differing(
      fields(before)[key],
      fields(after)[key],
      fields(unknown)[key],
      at === "" ? key : `${at}.${key}`,
    ),
  );
}

/** The database of a plan of an earlier OpsCrew, which didn't say whether it takes TLS only. */
function withoutTls(plan: DeployPlan): DeployPlan {
  const { target } = plan;
  if (target.provider !== "aws") throw new Error("a plan for AWS");
  const { database } = target.components;
  if (database === undefined) throw new Error("a plan with a database");
  const { requireTls: _left, ...config } = database.config;
  const components = { ...target.components, database: { ...database, config } };
  return { ...plan, target: { ...target, components } };
}

describe.skipIf(!RUN)("a later plan for a database that its cloud or user changed (#540)", () => {
  const folders: string[] = [];
  afterAll(async () => {
    await Promise.all(folders.map((one) => rm(one, { recursive: true, force: true })));
  });

  it.each([
    ["aws", "postgres", {}],
    ["aws", "mysql", {}],
    ["aws", "postgres", { edit: withoutTls }],
    ["gcp", "postgres", {}],
    // Its design asks for more than the deployed one has.
    ["gcp", "mysql", { setFlags: ["database.diskGb=100"] }],
  ] as const)(
    "on %s leaves %s alone (%o)",
    async (id, kind, options) => {
      const { type, provider, literals, now, resized } = DATABASES[id];
      const project = await managedCloudProject(id, {
        deployed: false,
        facts: { services: [{ kind, evidence: ["DATABASE_URL"], variable: "DATABASE_URL" }] },
        env: { APP_SECRET: "the-users-own-value" },
        ...options,
        setFlags: [
          `database.${id === "aws" ? "multiAz" : "regionalHa"}=true`,
          ...("setFlags" in options ? options.setFlags : []),
        ],
      });
      const { deps, engine, plan } = project;
      folders.push(deps.paths.root);
      await provisionWithValues(id, deps, { plan, engine, planOnly: true });
      const infra = path.join(deps.paths.root, plan.infra.dir);
      const files = await Promise.all(
        ["main.tf", "providers.tf", "versions.tf", "database.tf"].map((name) =>
          readFile(path.join(infra, name), "utf8").catch(() => ""),
        ),
      );
      const text = files.join("\n");
      const needs = /required_providers \{.*?\n {2}\}\n/s.exec(text)?.[0];
      const block = new RegExp(`resource "${type}" "app" \\{.*?\\n\\}\\n`, "s").exec(text)?.[0];
      expect([needs, block]).not.toContain(undefined);
      const database = literals.reduce((hcl, [from, to]) => hcl.replaceAll(from, to), block ?? "");
      const dir = await mkdtemp(path.join(TMP, "opscrew-database-disk-"));
      folders.push(dir);
      await writeFile(
        path.join(dir, "main.tf"),
        `terraform {\n  ${needs}}\n\n${provider}\n
variable "app_name" {\n  default = "shop-api"\n}\n
variable "environment" {\n  default = "prod"\n}\n\n${database}`,
      );
      const cache = process.env.TF_PLUGIN_CACHE_DIR ?? path.join(TMP, "tofu-plugin-cache");
      await mkdir(cache, { recursive: true });
      const env = {
        ...process.env,
        AWS_ACCESS_KEY_ID: "test",
        AWS_SECRET_ACCESS_KEY: "test",
        GOOGLE_OAUTH_ACCESS_TOKEN: "synthetic",
        TF_PLUGIN_CACHE_DIR: cache,
      };
      const tofu = async (...args: string[]) =>
        (await run(TOFU, args, { cwd: dir, env, maxBuffer: 64 * 1024 * 1024 })).stdout;
      const change = async () => {
        await tofu("plan", "-refresh=false", "-input=false", "-no-color", "-out=tfplan");
        const { resource_changes } = PlanSchema.parse(
          JSON.parse(await tofu("show", "-json", "tfplan")),
        );
        const [first] = resource_changes;
        if (first === undefined) throw new Error("the plan has no database");
        return first.change;
      };
      await tofu("init", "-input=false", "-no-color");
      /** What the next plan makes of a state that has `attributes`. */
      const planned = async (attributes: Record<string, unknown>) => {
        const instances = [{ schema_version: id === "aws" ? 2 : 0, attributes }];
        const source = `registry.opentofu.org/hashicorp/${id === "aws" ? "aws" : "google"}`;
        const state = {
          version: 4,
          terraform_version: "1.11.0",
          serial: 1,
          lineage: "opscrew-test",
          outputs: {},
          resources: [
            { mode: "managed", type, name: "app", provider: `provider["${source}"]`, instances },
          ],
        };
        await writeFile(path.join(dir, "terraform.tfstate"), JSON.stringify(state));
        return change();
      };
      // What the provider fills in itself, as the state has it after the first apply.
      let made: Record<string, unknown> = { ...(await change()).after, ...now(kind === "mysql") };
      for (let round = 0; round < 2; round += 1) {
        const { after, after_unknown } = await planned(made);
        const open = Object.entries(after_unknown).filter(([, value]) => value === true);
        made = {
          ...after,
          ...Object.fromEntries(open.map(([name]) => [name, name === "tags_all" ? {} : []])),
        };
      }
      const changedBy = async (changed: Record<string, unknown>) => {
        const next = await planned({ ...made, ...now(kind === "mysql"), ...changed });
        return differing(next.before, next.after, next.after_unknown);
      };
      const [settings] = Array.isArray(made.settings) ? made.settings : [];
      const larger = id === "aws" ? {} : { settings: [{ ...settings, disk_size: 64 }] };
      expect(await changedBy(larger)).toEqual([]);
      // Nor does it upgrade an older one, whatever version the files have (feature 104).
      const mysql = kind === "mysql";
      const older =
        id === "gcp"
          ? { database_version: mysql ? "MYSQL_8_0" : "POSTGRES_16" }
          : {
              engine_version: mysql ? "8.0.39" : "16.4",
              engine_version_actual: mysql ? "8.0.39" : "16.4",
            };
      expect(await changedBy({ ...larger, ...older })).toEqual([]);
      // The plan does compare: something else that differs is a change.
      expect(await changedBy({ ...larger, ...resized })).toHaveLength(1);
    },
    600_000,
  );
});
