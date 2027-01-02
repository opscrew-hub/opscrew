import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { deploySecretNameOf } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { testPlan } from "../testing";
import {
  ENVIRONMENT_SECRETS,
  MANAGED_CLOUD_VARIABLES,
  REPOSITORY_SECRETS,
  REPOSITORY_VARIABLES,
  storedNames,
} from "./secret-names";

const PACKAGES = fileURLToPath(new URL("../../../", import.meta.url));

/**
 * The `OPSCREW_…` names in the code that OpsCrew never stores in a Git host: variables of the
 * user's computer or of a run, of containers and scripts, and markers in generated files. A new
 * name goes here, or, when a workflow reads it from the Git host, into `./secret-names`.
 */
const ELSEWHERE = new Set(
  `
   ACL_USERS ACME_DNS01_TOKEN ADMIN_SSH_PUBLIC_KEY APP_ENV_FILE APP_ENV_KEY_FILE APP_IMAGE APP_REPLICAS APP_URL BESZEL_TOKEN
   BUNNY_ACME_KEY CLOUDFLARE_DEPLOY_TOKEN CLOUD_ARGS CLOUD_JOB CLOUD_RUNNER COMPATIBLE_BASE_URL
   DB_NAME DB_PASSWORD DB_USER DEPLOY DEPLOY_GID DEPLOY_UID DNSSRV_ACME_TOKEN DNSSRV_TOKEN
   DNS_UPDATER_TOKEN EOF FILES FPM_MAX_CHILDREN GAME_STEAM_PASSWORD GAME_STEAM_USER GCORE_ACME_TOKEN
   GHCR_READ_TOKEN GRAFANA_CLOUD_TOKEN HOME HOST_KEY
   HOSTING_TOKEN HOSTING_URL HOSTING_USER IDENTITY IMAGE IMAGE_BASE INGRESS_ADDRESS K8S_CI_TOKEN K8S_IMAGE K8S_NAMESPACE LOAD_PASSWORD MODE NATIVE NEW
   NEW_CLOUDFLARE_API_TOKEN NEW_CLOUDFLARE_DEPLOY_TOKEN NEW_DNS_UPDATER_TOKEN
   NEW_OFFSITE_ACCESS_KEY_ID NEW_OFFSITE_SECRET_ACCESS_KEY NEW_STORAGE_ACCESS_KEY_ID
   NEW_STORAGE_SECRET_ACCESS_KEY OFFSITE_ACCESS_KEY_ID OFFSITE_ENDPOINT OFFSITE_RECIPIENT
   OFFSITE_SECRET_ACCESS_KEY OFFSITE_SFTP_KEY OFFSITE_SSH_KEY OIDC_AUDIENCE OIDC_TOKEN OLD OWNER_PASSWORD
   PHP_CPU_MULTIPLIER PHP_FALLBACK_CPUS PHP_FALLBACK_MEMORY_MB PHP_FIXED_WORKERS
   PHP_MEMORY_LIMIT PHP_PER_WORKER_MB PHP_RESERVE_MB PHP_TASK_WORKERS PHP_WORKERS PREVIEW_VALUES PUT_FILES
   PYTHON_CPU_MULTIPLIER PYTHON_DRAIN_SECONDS PYTHON_FALLBACK_CPUS PYTHON_FALLBACK_MEMORY_MB
   PYTHON_FIXED_WORKERS PYTHON_PER_WORKER_MB PYTHON_RESERVE_MB PYTHON_WORKERS REGISTRY
   REGISTRY_PULL_TOKEN REGISTRY_PULL_USER
   RELEASE REPLICATOR_PASSWORD REPO_READ_TOKEN ROLLBACK_TO RUBY_DRAIN_SECONDS
   RUBY_FALLBACK_CPUS RUBY_FALLBACK_MEMORY_MB RUBY_FIXED_WORKERS RUN RUNTIME_PASSWORD RUN_ID SFTP_HOST SFTP_KEY SFTP_USER SITES SNAPSHOT
   SOPS_BIN SOURCE_FENCE STATE_PASSPHRASE STOCK_CONFIG STORAGE_ACCESS_KEY_ID STORAGE_DRILL_EOF
   STORAGE_SECRET_ACCESS_KEY TARGET TENANT TERRAFORM_BIN TOFU_BIN TUNNEL_TOKEN VAULT
  `
    .trim()
    .split(/\s+/)
    .map((name) => `OPSCREW_${name}`),
);

/** The names made of another one, by what comes before it: `storedNames` has the stored ones. */
const FAMILIES = {
  /** A service's env file, an extra server's secrets, a site's variables. */
  stored: ["OPSCREW_SERVICE_", "OPSCREW_SERVER_", "OPSCREW_ENV_", "OPSCREW_PG_MAINTENANCE_"],
  /**
   * A Portainer stack's variables, a cloud's start script's, a Swarm autoscaler's worker replicas, and
   * a build secret on its way to the Docker of the user's computer.
   */
  elsewhere: ["OPSCREW_BUILD_SECRET_", "OPSCREW_SVC_", "OPSCREW_SECRET_", "OPSCREW_WORKER_"],
};

/**
 * The files that put a value right after `OPSCREW_`: `deploySecretNameOf`, which gives every name its
 * prefix, and a comparison with a managed cloud's variables.
 */
const PREFIXED = ["agents/src/provision/publish.ts", "plan-schema/src/apps.ts"];

const SKIP_DIRS = new Set(["node_modules", "dist", "generated", "testing", "__fixtures__"]);

/** Every source file but tests, their fixtures and fakes, and generated scripts. */
async function sources(): Promise<string[]> {
  const out: string[] = [];
  async function walk(dir: string, relPrefix: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        await walk(
          join(dir, entry.name),
          relPrefix === "" ? entry.name : `${relPrefix}/${entry.name}`,
        );
      } else if (entry.isFile()) {
        const file = relPrefix === "" ? entry.name : `${relPrefix}/${entry.name}`;
        if (/(^|\/)src\/.*\.ts$/.test(file) && !/\.(test|fakes|d)\.ts$/.test(file)) {
          out.push(file);
        }
      }
    }
  }
  await walk(PACKAGES, "");
  return out;
}

describe("the names OpsCrew may store in a Git host", () => {
  it("hold every one the code has: a new name is listed as stored or as used elsewhere", async () => {
    const stored = new Set([
      ...ENVIRONMENT_SECRETS,
      ...REPOSITORY_SECRETS,
      ...REPOSITORY_VARIABLES,
      ...Object.values(MANAGED_CLOUD_VARIABLES).flatMap((list) => list.map(({ name }) => name)),
    ]);
    const files = await sources();
    expect(files.length).toBeGreaterThan(500);
    const unlisted = new Set<string>();
    const families = new Set<string>();
    const seen = new Set<string>();
    const prefixed = new Set<string>();
    for (const file of files) {
      const text = (await readFile(join(PACKAGES, file), "utf8"))
        .split("\n")
        .filter((line) => !/^\s*(?:\*|\/[/*])/.test(line))
        .join("\n");
      for (const [, name] of text.matchAll(/"(OPSCREW_[A-Z0-9_]*[A-Z0-9])"/g)) {
        seen.add(name as string);
        if (!stored.has(name as string) && !ELSEWHERE.has(name as string)) {
          unlisted.add(`${name} (${file})`);
        }
      }
      for (const [, start] of text.matchAll(/["`](OPSCREW_(?:[A-Z0-9]+_)+)(?:\$\{|" \+)/g)) {
        families.add(start as string);
      }
      // Whole inside a workflow's expression, also a name that doesn't start with OPSCREW_.
      const expressions = text.split("\n").filter((line) => line.includes("{{"));
      for (const [, name] of expressions
        .join("\n")
        .matchAll(/\b(?:secrets|vars)\.([A-Z][A-Z0-9_]*[A-Z0-9])\b/g)) {
        if (name !== "GITHUB_TOKEN" && !stored.has(name as string)) {
          unlisted.add(`${name} (${file})`);
        }
      }
      if (/OPSCREW_\$\{/.test(text)) prefixed.add(file);
    }
    expect([...unlisted].sort()).toEqual([]);
    expect([...families].sort()).toEqual([...FAMILIES.stored, ...FAMILIES.elsewhere].sort());
    expect([...prefixed].sort()).toEqual(PREFIXED);
    // Nothing is excused that is stored, or that the code has no more.
    expect([...ELSEWHERE].filter((name) => stored.has(name) || !seen.has(name))).toEqual([]);
  });

  it("are named after the app's environment, but for those the repository has once", () => {
    const first = storedNames({ environment: "prod" });
    expect(first).toContain("the secret OPSCREW_GAME_AGENT_TOKEN");
    expect(first).toContain("the secret OPSCREW_CHECK_SSH_KEY");
    expect(first).toContain("the variable OPSCREW_DEPLOY_PAUSED");
    expect(first).toContain("the variable AZURE_CLIENT_ID");
    const docs = storedNames({ app: "docs", environment: "staging" });
    expect(docs).toContain("the secret OPSCREW_DOCS_STAGING_AGENT_TOKEN");
    expect(docs).toContain("the variable OPSCREW_DOCS_STAGING_AZURE_CLIENT_ID");
    expect(docs.filter((name) => !name.includes(" OPSCREW_DOCS_STAGING_"))).toEqual([]);
  });

  it("add a plan's services and extra servers, and a site's variables only", () => {
    const base = testPlan();
    const names = (plan: typeof base) => storedNames({ environment: "prod", plan });
    const [service] = base.services;
    const variable = base.app.env[0]?.name;
    expect(names(base)).toContain(
      `the secret OPSCREW_SERVICE_${service?.name.toUpperCase().replaceAll("-", "_")}_ENV`,
    );
    expect(names(base).some((name) => name.includes(" OPSCREW_ENV_"))).toBe(false);
    const site = {
      ...base,
      target: { provider: "github-pages" },
    } as unknown as typeof base;
    expect(names(site)).toContain(`the secret OPSCREW_ENV_${variable}`);
  });

  it("meet for the keys game and pool alone while no plan adds names, never by kind", () => {
    const first = new Set(storedNames({ environment: "prod" }));
    const parts = new Set(
      [...ENVIRONMENT_SECRETS].flatMap((name) => {
        const words = name.split("_").slice(1);
        return words.map((_, i) =>
          words
            .slice(0, i + 1)
            .join("-")
            .toLowerCase(),
        );
      }),
    );
    const clashing = [...parts].filter((key) =>
      storedNames({ app: key, environment: "prod" }).some((name) => first.has(name)),
    );
    expect(clashing.sort()).toEqual(["game", "pool"]);
    expect(deploySecretNameOf("game", undefined, "OPSCREW_AGENT_TOKEN")).toBe(
      "OPSCREW_GAME_AGENT_TOKEN",
    );
  });
});
