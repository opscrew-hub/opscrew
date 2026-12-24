/**
 * An app chosen on Azure, from its design to the settings its container starts with (issue #540),
 * with Azure's own package: its infrastructure files, its connector against a fake of Azure's APIs,
 * and its deploy workflow, whose steps run in a shell with a fake `az`. Nothing reaches Azure.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  loadManagedProviderPlugin,
  registerBundledManagedProvider,
  resolveProjectPaths,
} from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { type DeployPlan, readArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { rotateCloudAppSecrets } from "../rotate/cloud";
import type { ScriptedApprovalHandler } from "../testing/deps";
import {
  type ManagedCloudProjectOptions,
  managedCloudProject,
  provisionWithValues,
  writeManagedState,
} from "../testing/managed-cloud";
import { azureEngineEnv } from "./loader";

const run = promisify(execFile);

const SUBSCRIPTION = "ABCDEF01-0000-4000-8000-000000000001";
const CLIENT_SECRET = fakeSecret("gitea-token", "client");
/** Base64, as Azure's keys are. */
const CACHE_KEY = `${fakeSecret("gitea-token", "cache")}+/=`;
const APP_SECRET = "the-users-own-value";
const ARM = "https://management.azure.com";

type Facts = NonNullable<ManagedCloudProjectOptions["facts"]>;

function facts(engine: "postgres" | "mysql" | undefined, cache: boolean): Facts {
  const secret = (name: string) => ({
    name,
    files: ["src/app.ts"],
    clientExposed: false,
    secretLikely: true,
  });
  return {
    envVars: [
      secret("APP_SECRET"),
      secret("AUTH_SECRET"),
      ...(engine === undefined ? [] : [secret("DATABASE_URL")]),
      ...(cache ? [secret("REDIS_URL")] : []),
    ],
    services: [
      ...(engine === undefined
        ? []
        : [{ kind: engine, evidence: ["dependency:prisma"], variable: "DATABASE_URL" } as const]),
      ...(cache
        ? [{ kind: "redis", evidence: ["dependency:ioredis"], variable: "REDIS_URL" } as const]
        : []),
    ],
  };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers });

/** Azure's APIs as far as OpsCrew calls them, with what they were asked. */
class FakeAzure {
  /** The Key Vault's address once the infrastructure is there, and its secrets. */
  vault: string | undefined;
  readonly secrets = new Map<string, string>();
  readonly passwords: { server: string; password: string }[] = [];
  readonly asked: string[] = [];
  /** How often the vault still refuses the role that the apply gave a moment ago. */
  roleDelay = 1;
  private polls = 0;

  readonly fetch = async (input: unknown, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    const body = String(init.body ?? "");
    this.asked.push(`${method} ${url} ${body}`);
    if (url.hostname === "login.microsoftonline.com") {
      const form = new URLSearchParams(body);
      return form.get("client_secret") === CLIENT_SECRET
        ? json({ access_token: `for ${form.get("scope")}`, expires_in: 3599 })
        : json({ error: "invalid_client" }, 401);
    }
    const wanted = url.hostname.endsWith(".vault.azure.net") ? "https://vault.azure.net" : ARM;
    const token = new Headers(init.headers).get("authorization");
    if (token !== `Bearer for ${wanted}/.default`) return json({ error: { code: "401" } }, 401);
    return url.origin === ARM ? this.arm(url, method, body) : this.keyVault(url, method, body);
  };

  private arm(url: URL, method: string, body: string): Response {
    const path = url.pathname.replace(`/subscriptions/${SUBSCRIPTION}`, "");
    if (path === "") return json({ subscriptionId: SUBSCRIPTION, displayName: "Shop" });
    if (path.includes("/Microsoft.KeyVault/vaults/")) {
      return this.vault === undefined ? json({ error: { code: "NotFound" } }, 404) : json({});
    }
    if (path.endsWith("/listKeys") && method === "POST") {
      return json({ primaryKey: CACHE_KEY, secondaryKey: "unused" });
    }
    if (path.includes("/operations/")) {
      return json({ status: ++this.polls % 2 === 1 ? "InProgress" : "Succeeded" });
    }
    const server = /flexibleServers\/([^/]+)$/.exec(path)?.[1];
    if (server !== undefined && method === "GET") {
      return json({ properties: { administratorLogin: "opscrew", state: "Ready" } });
    }
    if (server !== undefined && method === "PATCH") {
      const { properties } = JSON.parse(body) as {
        properties: { administratorLoginPassword: string };
      };
      this.passwords.push({ server: path, password: properties.administratorLoginPassword });
      const operation = `${ARM}/subscriptions/${SUBSCRIPTION}/operations/1?api-version=2024-08-01`;
      return json({}, 202, { "Azure-AsyncOperation": operation });
    }
    return json({ error: { code: "NotFound" } }, 404);
  }

  private keyVault(url: URL, method: string, body: string): Response {
    if (url.origin !== this.vault) throw new TypeError("fetch failed");
    const name = url.pathname.replace("/secrets", "").slice(1);
    if (method === "PUT") {
      if (this.roleDelay-- > 0) {
        return json({ error: { code: "Forbidden", innererror: { code: "ForbiddenByRbac" } } }, 403);
      }
      this.secrets.set(name, (JSON.parse(body) as { value: string }).value);
      return json({ id: `${this.vault}/secrets/${name}/1` });
    }
    // One name on each page, with the port Azure's own links have.
    const names = [...this.secrets.keys()];
    const at = Number(url.searchParams.get("$skiptoken") ?? 0);
    const value = names.slice(at, at + 1).map((one) => ({
      id: `${this.vault}/secrets/${one}`,
      attributes: { enabled: true },
    }));
    const next = `${this.vault}:443/secrets?api-version=7.4&$skiptoken=${at + 1}`;
    return json({ value, nextLink: at + 1 < names.length ? next : null });
  }
}

/** What an apply of the rendered files puts out: every output they declare, and no other. */
async function outputsOf(dir: string): Promise<Record<string, unknown>> {
  const read = (file: string) => readFile(join(dir, file), "utf8");
  const declared = await read("outputs.tf");
  const vault = /resource "azurerm_key_vault" "app" \{\s+name\s+= "([^"]+)"/.exec(
    await read("secrets.tf"),
  )?.[1];
  const instance = /output "database_instance" \{\s+value = "([^"]+)"/.exec(declared)?.[1];
  const port = /output "database_port" \{\s+value = (\d+)/.exec(declared)?.[1];
  const known: Record<string, unknown> = {
    app_fqdn: "shop.example.azure",
    asuid_validation_records: [],
    cache_host: "shop.westeurope.redis.azure.net",
    cache_instance: "rg-opscrew-shop-api-prod/amr-shop-api-prod-1",
    cache_port: 10000,
    container_registry: "crshopapiprod00000000.azurecr.io",
    database_host: "shop.database.azure.com",
    database_instance: instance,
    database_name: "app",
    database_port: Number(port),
    database_user: "opscrew",
    deploy_client_id: "00000000-0000-4000-8000-00000000000d",
    key_vault_uri: `https://${vault}.vault.azure.net/`,
    log_analytics_workspace_id: "00000000-0000-4000-8000-00000000000e",
    opscrew_after_apply: "OpsCrew sets a password of its own.",
    resource_group_name: "rg-opscrew-shop-api-prod",
    static_ip: "192.0.2.10",
  };
  const names = [...declared.matchAll(/^output "(\w+)"/gm)].map((match) => match[1] ?? "");
  for (const name of names) expect(known, name).toHaveProperty(name);
  return Object.fromEntries(names.map((name) => [name, known[name]]));
}

async function project(
  options: ManagedCloudProjectOptions & { engine?: "postgres" | "mysql"; cache?: boolean } = {},
) {
  const { engine: database, cache = false, env: given, ...rest } = options;
  const azure = new FakeAzure();
  const env = {
    APP_SECRET,
    AZURE_SUBSCRIPTION_ID: SUBSCRIPTION,
    AZURE_TENANT_ID: "00000000-0000-4000-8000-00000000000b",
    AZURE_CLIENT_ID: "00000000-0000-4000-8000-00000000000c",
    AZURE_CLIENT_SECRET: CLIENT_SECRET,
    ...given,
  };
  const made = await managedCloudProject("azure", {
    deployed: false,
    facts: facts(database, cache),
    ...rest,
    env,
  });
  const { deps, engine } = made;
  const real = await loadManagedProviderPlugin("azure", {
    homeDir: resolveProjectPaths(deps.paths.root).homeDir,
    allowBundled: false,
    allowWorkspaceFallback: true,
  });
  registerBundledManagedProvider({
    ...real,
    createConnector: (input) =>
      real.createConnector({ ...input, fetch: azure.fetch, sleep: async () => undefined }),
  });
  engine.pending = [
    { address: "example.app", type: "example", name: "app", action: "create", destroys: false },
  ] as unknown as typeof engine.pending;
  const plan = await readArtifact("plan", deps.paths.files.plan);
  const dir = join(deps.paths.root, plan.infra.dir);
  const engineEnvs: Readonly<Record<string, string | undefined>>[] = [];
  const { apply } = engine;
  engine.apply = async (...input) => {
    engineEnvs.push(input[3]?.env ?? {});
    engine.outputs = await outputsOf(dir);
    azure.vault = String(engine.outputs.key_vault_uri).replace(/\/$/, "");
    return apply(...input);
  };
  const provision = async (input: { planOnly?: boolean } = {}) => {
    const result = await provisionWithValues("azure", deps, { plan, engine, ...input });
    if (result.applied) {
      engine.pending = [];
      await writeManagedState(deps, plan);
    }
    return result;
  };
  const files = async () =>
    Object.fromEntries(
      await Promise.all(
        (await readdir(dir))
          .filter((file) => file.endsWith(".tf"))
          .map(async (file) => [file, await readFile(join(dir, file), "utf8")] as const),
      ),
    ) as Record<string, string>;
  const workflow = () => readFile(join(deps.paths.root, plan.cicd.workflowPath), "utf8");
  return { ...made, azure, plan, provision, files, workflow, engineEnvs };
}

/** What a run of the deploy workflow does at Azure: `az`'s calls, from its steps run in a shell. */
async function deploy(root: string, workflow: string): Promise<string[][]> {
  const { jobs } = parse(workflow) as {
    jobs: { deploy: { steps: { id?: string; run?: string; env?: Record<string, string> }[] } };
  };
  const known: Record<string, string> = {
    "vars.AZURE_SUBSCRIPTION_ID": SUBSCRIPTION,
    "github.sha": "c0ffee",
    "github.repository": "Acme/Shop",
    "'${{'": "${{",
  };
  const calls: string[][] = [];
  for (const [index, step] of jobs.deploy.steps.entries()) {
    if (step.run === undefined) continue;
    const filled = (text: string) =>
      text.replace(/\$\{\{ (.+?) \}\}/g, (all, name: string) => {
        const value = known[name];
        if (value === undefined) throw new Error(`the workflow reads ${all}, which nothing sets`);
        return value;
      });
    const output = join(root, `step-${index}`);
    await writeFile(output, "");
    const script = `az() { printf '%s\\037' "$@"; printf '\\036'; }
docker() { :; }
${filled(step.run)}`;
    const env = Object.entries(step.env ?? {}).map(([name, value]) => [
      name,
      filled(String(value)),
    ]);
    const { stdout } = await run("bash", ["-c", script], {
      env: {
        ...process.env,
        ...Object.fromEntries(env),
        GITHUB_OUTPUT: output.replaceAll("\\", "/"),
        GITHUB_RUN_ID: "77",
        GITHUB_RUN_ATTEMPT: "2",
      },
    });
    calls.push(
      ...stdout
        .split("\u001e")
        .filter((call) => call !== "")
        .map((call) => call.split("\u001f").slice(0, -1)),
    );
    for (const line of (await readFile(output, "utf8")).split("\n").filter(Boolean)) {
      const at = line.indexOf("=");
      known[`steps.${step.id}.outputs.${line.slice(0, at)}`] = line.slice(at + 1);
    }
  }
  return calls;
}

/** The arguments after `flag`, up to the next one. */
function after(call: readonly string[], flag: string): string[] {
  const rest = call.slice(call.indexOf(flag) + 1);
  const end = rest.findIndex((arg) => arg.startsWith("--"));
  return end < 0 ? rest : rest.slice(0, end);
}

const pairOf = (text: string) =>
  [text.slice(0, text.indexOf("=")), text.slice(text.indexOf("=") + 1)] as const;

/** The image and the settings the container starts with, each secret read from the vault. */
function running(compute: string, calls: readonly string[][], azure: FakeAzure) {
  const secret = (url: string) => {
    const name = url.replace(`${azure.vault}/secrets/`, "");
    const value = azure.secrets.get(name);
    if (value === undefined) throw new Error(`the vault has no ${url}`);
    return value;
  };
  const named = (...words: string[]) =>
    calls.find((call) => words.every((word, index) => call[index] === word)) ?? [];
  if (compute === "app-service") {
    const settings = after(named("webapp", "config", "appsettings", "set"), "--settings");
    return {
      image: after(named("webapp", "config", "container", "set"), "--container-image-name")[0],
      env: Object.fromEntries(
        settings.map(pairOf).map(([name, value]) => {
          const url = /^@Microsoft\.KeyVault\(SecretUri=(.+)\)$/.exec(value)?.[1];
          return [name, url === undefined ? value : secret(url)];
        }),
      ),
    };
  }
  const references = Object.fromEntries(
    after(named("containerapp", "secret", "set"), "--secrets").map((text) => {
      const [, name = "", url = "", identity] =
        /^([a-z0-9-]+)=keyvaultref:([^,]+),identityref:(.+)$/.exec(text) ?? [];
      expect(identity).toBe(
        `/subscriptions/${SUBSCRIPTION}/resourceGroups/rg-opscrew-shop-api-prod/providers/Microsoft.ManagedIdentity/userAssignedIdentities/id-opscrew-runtime-shop-api-prod`,
      );
      return [name, url];
    }),
  );
  const update = named("containerapp", "update");
  return {
    image: after(update, "--image")[0],
    env: Object.fromEntries(
      after(update, "--replace-env-vars")
        .map(pairOf)
        .map(([name, value]) => {
          const reference = /^secretref:(.+)$/.exec(value)?.[1];
          if (reference === undefined) return [name, value];
          const url = references[reference];
          if (url === undefined) throw new Error(`the app has no secret ${reference}`);
          return [name, secret(url)];
        }),
    ),
  };
}

const COMPUTES = ["container-apps", "app-service"] as const;
const SERVICES = [
  { title: "no database", engine: undefined, cache: false },
  { title: "Postgres and a cache", engine: "postgres", cache: true },
  { title: "MySQL", engine: "mysql", cache: false },
] as const;
const CASES = COMPUTES.flatMap((compute) => SERVICES.map((services) => ({ compute, ...services })));

const with_ = (engine: "postgres" | "mysql" | undefined) =>
  engine === undefined ? {} : { engine };

describe.each(CASES)("an app on Azure's $compute with $title (#540)", (services) => {
  const { compute, engine: database, cache } = services;
  const options = { ...with_(database), cache, setFlags: [`compute=${compute}`] };

  it("starts from its own registry with every value it needs", async () => {
    const { deps, azure, provision, workflow } = await project(options);
    expect((await provision()).applied).toBe(true);
    const calls = await deploy(deps.paths.root, await workflow());
    const { image, env } = running(compute, calls, azure);

    const suffix = createHash("sha256")
      .update(`${SUBSCRIPTION.toLowerCase()}/shop-api/prod`)
      .digest("hex")
      .slice(0, 8);
    expect(calls[0]).toEqual(["acr", "login", "--name", `crshopapiprod${suffix}`]);
    expect(image).toBe(`crshopapiprod${suffix}.azurecr.io/shop-api:c0ffee`);

    const [set] = azure.passwords;
    expect(azure.passwords).toHaveLength(database === undefined ? 0 : 1);
    const at = `opscrew:${set?.password}@shop.database.azure.com`;
    expect(env).toMatchObject({
      APP_SECRET,
      AUTH_SECRET: expect.stringMatching(/\S{32,}/),
      PORT: "3000",
      ...(database === "postgres"
        ? { DATABASE_URL: `postgresql://${at}:5432/app?sslmode=require` }
        : database === "mysql"
          ? { DATABASE_URL: expect.stringContaining(`mysql://${at}:3306/app`) }
          : {}),
      ...(cache
        ? {
            REDIS_URL: `rediss://:${encodeURIComponent(CACHE_KEY)}@shop.westeurope.redis.azure.net:10000`,
          }
        : {}),
    });
    if (database === undefined) expect(env).not.toHaveProperty("DATABASE_URL");
    if (!cache) expect(env).not.toHaveProperty("REDIS_URL");
  });

  it("keeps every value out of the files, the approval, the log and the addresses asked", async () => {
    const { deps, azure, provision, files, workflow } = await project(options);
    await provision();
    const { requests } = deps.approvalHandler as ScriptedApprovalHandler;
    const texts = [
      ...Object.values(await files()),
      await workflow(),
      JSON.stringify([requests, deps.audit.entries, deps.reporter.text()]),
      ...azure.asked.map((one) => one.split(" ").slice(0, 2).join(" ")),
    ];
    const secrets = [
      APP_SECRET,
      CLIENT_SECRET,
      CACHE_KEY,
      ...azure.passwords.map(({ password }) => password),
      ...azure.secrets.values(),
    ];
    for (const text of texts) for (const secret of secrets) expect(text).not.toContain(secret);
  });

  it("asks and writes nothing when nothing changed", async () => {
    const { azure, engine, provision, workflow } = await project(options);
    await provision();
    const before = { applied: engine.applied, workflow: await workflow() };
    azure.asked.length = 0;
    expect((await provision()).applied).toBe(false);
    expect({ applied: engine.applied, workflow: await workflow() }).toEqual(before);
    expect(azure.asked.filter((one) => /^(PUT|PATCH) /.test(one))).toEqual([]);
  });
});

describe("an app on Azure (#540)", () => {
  it("gets a new database password at a rotation, first at the database, then in the vault", async () => {
    const { deps, azure, engine, plan, provision } = await project({ engine: "postgres" });
    await provision();
    azure.asked.length = 0;
    await rotateCloudAppSecrets(deps, plan, ["database"], { engine });
    const [before, now] = azure.passwords;
    expect(now?.server).toBe(before?.server);
    expect(now?.server).toContain("/Microsoft.DBforPostgreSQL/flexibleServers/");
    expect(now?.password).not.toBe(before?.password);
    expect(azure.secrets.get("DATABASE-URL")).toContain(`:${now?.password}@`);
    const changes = azure.asked.filter((one) => /^(PUT|PATCH) /.test(one));
    expect(changes.map((one) => one.split(" ")[0])).toEqual(["PATCH", "PUT"]);
  });

  it("gives the engine the credentials the user set for OpsCrew", async () => {
    const { provision, engineEnvs } = await project();
    await provision();
    expect(engineEnvs[0]).toMatchObject({
      ARM_SUBSCRIPTION_ID: SUBSCRIPTION,
      ARM_CLIENT_SECRET: CLIENT_SECRET,
    });
    // The user's own sign-in for the engine stays whole.
    const own = { ARM_CLIENT_ID: "mine", AZURE_CLIENT_SECRET: "other", AZURE_SUBSCRIPTION_ID: "s" };
    expect(azureEngineEnv(own)).toEqual({ ...own, ARM_SUBSCRIPTION_ID: "s" });
  });

  it("stops before anything when no token opens the Key Vault", async () => {
    const { engine, provision } = await project({
      env: { AZURE_CLIENT_SECRET: "", AZURE_ACCESS_TOKEN: `for ${ARM}/.default` },
    });
    await expect(provision()).rejects.toThrow(/AZURE_KEY_VAULT_ACCESS_TOKEN/);
    expect(engine.planned).toEqual([]);
  });
});

/** `plan` as OpsCrew designed it before an app had a registry of its own. */
function asBefore(plan: DeployPlan): DeployPlan {
  const before = structuredClone(plan);
  if (before.target.provider !== "azure") throw new Error("not Azure's plan");
  delete before.target.components.registry;
  return before;
}

describe("a plan for Azure from before an app had its own registry (#540)", () => {
  it("stays on GitHub's, and says what that takes", async () => {
    const { deps, provision, files, workflow } = await project({
      setFlags: ["compute=app-service"],
      edit: asBefore,
    });
    await provision();
    expect(Object.values(await files()).join("\n")).not.toContain("azurerm_container_registry");
    expect(await workflow()).toContain("ghcr.io/");
    expect(deps.reporter.text()).toMatch(
      /warn: .*only when that package is public.*opscrew design/,
    );
  });
});
