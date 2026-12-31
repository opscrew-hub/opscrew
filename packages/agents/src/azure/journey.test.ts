/**
 * An app chosen on Azure, from its design to the settings its container starts with (issue #540),
 * with Azure's own package: its infrastructure files, its connector against a fake of Azure's APIs,
 * and its deploy workflow, whose steps run in a shell with a fake `az`. On a virtual machine, what
 * the workflow sends to the server runs too, with a fake `docker` (Linux only). Nothing reaches
 * Azure.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import { CLIENT_ADDRESS_HEADERS, SITE_HEADERS } from "@opscrew/contracts";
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
import { runAzureDestroy, runAzureSnapshotList } from "./operations";

const run = promisify(execFile);

const SUBSCRIPTION = "ABCDEF01-0000-4000-8000-000000000001";
const CLIENT_SECRET = fakeSecret("gitea-token", "client");
/** Base64, as Azure's keys are. */
const CACHE_KEY = `${fakeSecret("gitea-token", "cache")}+/=`;
const APP_SECRET = "the-users-own-value";
const ARM = "https://management.azure.com";
const TENANT = "00000000-0000-4000-8000-00000000000b";
const RUNTIME_IDENTITY = `/subscriptions/${SUBSCRIPTION}/resourceGroups/rg-opscrew-shop-api-prod/providers/Microsoft.ManagedIdentity/userAssignedIdentities/id-opscrew-runtime-shop-api-prod`;
const REGISTRY_TOKEN = fakeSecret("gitea-token", "registry");
/** The part of the app's names that this subscription gives them. */
const UNIQUE = createHash("sha256")
  .update(`${SUBSCRIPTION.toLowerCase()}/shop-api/prod`)
  .digest("hex")
  .slice(0, 8);
/** What Azure runs until the first deploy. */
const SAMPLE = "mcr.microsoft.com/dotnet/samples:aspnetapp";
/** What somebody gave a setting of the web app in Azure's portal. */
const USERS_VALUE = "what-only-the-user-knows";
/** Another run of a bad version would only deploy it again. */
const AGAIN = /revert the commit and push, or run this workflow again if you cancelled it\./i;
/** The name Azure gives the server's public address. */
const SERVER_NAME = "shop-1.westeurope.cloudapp.azure.com";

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
        : [{ kind: engine, evidence: ["dependency:prisma"], variable: "DATABASE_URL" }]),
      ...(cache
        ? [{ kind: "redis" as const, evidence: ["dependency:ioredis"], variable: "REDIS_URL" }]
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
  /** The database server doesn't take a password. */
  passwordFails = false;
  /** What the app on the server answers with. */
  appStatus = 200;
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

  /** Azure as the app's own server sees it: its sign-in, the vault and the registry. */
  server(url: URL, method: string, headers: Headers, body: string): Response {
    this.asked.push(`${method} ${url} ${body}`);
    if (url.pathname.startsWith("/the-app/")) return json({}, this.appStatus);
    if (url.hostname === "169.254.169.254") {
      const identity = url.searchParams.get("msi_res_id");
      return headers.get("metadata") === "true" && identity === RUNTIME_IDENTITY
        ? json({ access_token: `server for ${url.searchParams.get("resource")}` })
        : json({ error: "invalid_request" }, 400);
    }
    if (url.pathname === "/oauth2/exchange") {
      const form = Object.fromEntries(new URLSearchParams(body));
      expect(form).toMatchObject({ grant_type: "access_token", service: url.hostname });
      return form.access_token === `server for ${ARM}/`
        ? json({ refresh_token: REGISTRY_TOKEN })
        : json({}, 401);
    }
    if (headers.get("authorization") !== "Bearer server for https://vault.azure.net") {
      return json({}, 401);
    }
    const value = this.secrets.get(url.pathname.replace("/secrets/", ""));
    if (url.origin !== this.vault || value === undefined) return json({}, 404);
    return json({ value });
  }

  private arm(url: URL, method: string, body: string): Response {
    const path = url.pathname.replace(`/subscriptions/${SUBSCRIPTION}`, "");
    if (path === "") return json({ subscriptionId: SUBSCRIPTION, displayName: "Shop" });
    if (path.includes("/Microsoft.KeyVault/vaults/")) {
      const [host] = new URL(this.vault ?? "https://none").hostname.split(".");
      return !path.endsWith(`/${host}`) ? json({ error: { code: "NotFound" } }, 404) : json({});
    }
    if (path.endsWith("/listKeys") && method === "POST") {
      return json({ primaryKey: CACHE_KEY, secondaryKey: "unused" });
    }
    if (path.includes("/operations/")) {
      return json({ status: ++this.polls % 2 === 1 ? "InProgress" : "Succeeded" });
    }
    if (path.endsWith("/flexibleServers")) return json({ value: [] });
    if (path.endsWith("/backups")) return json({ value: [] });
    const server = /flexibleServers\/([^/]+)$/.exec(path)?.[1];
    if (server !== undefined && method === "GET") {
      return json({ properties: { administratorLogin: "opscrew", state: "Ready" } });
    }
    if (server !== undefined && method === "PATCH" && this.passwordFails) {
      return json({ error: { code: "ServerIsBusy", message: "The server is busy." } }, 409);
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
  // As the engine fills in what the files work out.
  const read = async (file: string) =>
    (await readFile(join(dir, file), "utf8"))
      .replaceAll(["$", "{local.unique}"].join(""), UNIQUE)
      .replaceAll(["$", "{azurerm_resource_group.app.name}"].join(""), "rg-opscrew-shop-api-prod");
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
    runtime_client_id: "00000000-0000-4000-8000-00000000000f",
    static_ip: "192.0.2.10",
    storage_url: "https://stshopapiprod.blob.core.windows.net/",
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
    AZURE_TENANT_ID: TENANT,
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

/** A run of the deploy workflow: `az`'s calls, and what the server did, when there is one. */
interface Deployed {
  failed: boolean;
  /** What the run's log shows. */
  log: string;
  calls: string[][];
  /** `docker`'s arguments on the server, one line for each call. */
  docker: string[];
  /** The addresses the run asked. */
  asked: string[];
  /** What Docker Compose started the server's containers from, and the environment it had. */
  compose: string;
  env: Record<string, string>;
}

/** What an image does, by its tag: one that nothing says of starts. */
const BEHAVES = `behaves() { cat "$STATE/version-\${1##*:}" 2>/dev/null || echo starts; }`;

/**
 * The server's `docker`, which keeps what it is asked and fails at the command `FAILS` names. What
 * it says of the app's container: since when it runs, and its address.
 */
const FAKE_DOCKER = `#!/bin/sh
${BEHAVES}
if [ "$1" = inspect ]; then
  case "$*" in *Config.Env*) cat "$STATE/container-env" 2>/dev/null; exit ;; esac
  echo x >> "$FAKE/inspected"
  start=1
  # One that stops by itself is started again each time.
  if [ "$(behaves "$(cat "$STATE/container")")" = crashes ]; then start=$(wc -l < "$FAKE/inspected"); fi
  echo "2026-12-24T00:00:0$start 172.18.0.2"
  exit 0
fi
printf '%s\\n' "$*" >> "$FAKE/docker"
case "$*" in
  login*) cat > "$FAKE/registry-password" ;;
  *" up "*)
    env -0 > "$FAKE/env"; cp "$STATE/opscrew/compose.yml" "$FAKE/started.yml"
    printf %s "$OPSCREW_IMAGE" > "$STATE/container" ;;
  "tag "*) behaves "$2" > "$STATE/version-\${3##*:}" ;;
  "logs "*) echo "why it stopped" ;;
esac
case "$*" in *" $FAILS "*) echo "docker failed" >&2; exit 1 ;; esac
`;

/** The server's `python3`: every address it asks is at this test's own, and no wait takes time. */
const FAKE_PYTHON = `#!/bin/sh
exec "$(PATH="\${PATH#*:}" command -v python3)" "$FAKE/bin/run.py"
`;
const RUN_PY = `import os, sys, tempfile, time
from http import client
from urllib import request
class App(client.HTTPConnection):
    def __init__(self, address, *port, **named):
        # Without a port it is urllib's, which has this test's own address already.
        self.at = "/the-app" if port else ""
        if port:
            assert (address, *port) == ("172.18.0.2", 3000), (address, port)
            address = os.environ["AT"].split("//")[1]
        super().__init__(address, **named)
    def request(self, method, path, *rest, **named):
        super().request(method, self.at + path, *rest, **named)
client.HTTPConnection = App
real, folder = request.OpenerDirector.open, tempfile.TemporaryDirectory
def local(self, asked, *rest, **named):
    asked.full_url = os.environ["AT"] + "/" + asked.full_url.replace("://", "/", 1)
    return real(self, asked, *rest, **named)
request.OpenerDirector.open = local
tempfile.TemporaryDirectory = lambda dir: folder(dir=os.environ["FAKE"])
time.sleep = lambda seconds: None
exec(compile(sys.stdin.read(), "server", "exec"), {"__name__": "server"})
`;

/** Azure as {@link FakeAzure.server} answers it, at an address of this computer. */
async function listen(azure: FakeAzure) {
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const url = new URL((request.url ?? "").replace(/^\/(https?)\//, "$1://"), "http://server");
    const headers = new Headers(request.headers as Record<string, string>);
    const answer = azure.server(url, request.method ?? "GET", headers, body);
    response.writeHead(answer.status);
    response.end(await answer.text());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { at: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server };
}

/**
 * What a version of the app does: it starts, never does, stops by itself soon after, or listens and
 * answers only with errors.
 */
type Version = "starts" | "never starts" | "crashes" | "errors";

interface DeployOptions {
  /** The command of the server's `docker` that fails. */
  fails?: string;
  version?: Version;
  /** The commit, which is its image's tag. */
  sha?: string;
  /** Somebody cancels the run while the new version starts. */
  cancelled?: boolean;
  /** App Service answers with the old version after it was told to stop. */
  goesOn?: boolean;
  /** The words of `az` that fail while the version before is put back; `INT`: that step is ended. */
  refuses?: string;
  /** Azure doesn't finish what a cancelled run asked of it while this one waits. */
  busy?: boolean;
  /** How often Azure says that another script runs on the server. */
  holds?: number;
}

/** Runs the deploy workflow's steps in a shell, up to one that fails, and then those for that. */
async function deploy(
  root: string,
  workflow: string,
  azure: FakeAzure,
  options: DeployOptions = {},
): Promise<Deployed> {
  const { fails = "nothing", version = "starts", sha = "c0ffee" } = options;
  const { jobs } = parse(workflow) as {
    jobs: {
      deploy: {
        steps: { id?: string; if?: string; run?: string; env?: Record<string, string> }[];
      };
    };
  };
  const known: Record<string, string> = {
    "vars.AZURE_SUBSCRIPTION_ID": SUBSCRIPTION,
    "vars.AZURE_TENANT_ID": TENANT,
    "github.sha": sha,
    "github.repository": "Acme/Shop",
    "'${{'": "${{",
  };
  const fake = await mkdtemp(join(root, "run-"));
  await mkdir(join(fake, "bin"));
  // What Azure and the server keep from one deploy to the next.
  const state = join(root, "azure-state");
  if ((await readdir(state).catch(() => [])).length === 0) {
    await mkdir(state, { recursive: true });
    await writeFile(join(state, "revisions"), `${SAMPLE}\n`);
    await writeFile(join(state, "ready"), "1");
    for (const file of ["image", "serves"]) await writeFile(join(state, file), SAMPLE);
    await writeFile(join(state, "settings"), "USERS_OWN\n");
  }
  await writeFile(join(state, `version-${sha}`), version);
  for (const [name, content] of [
    ["docker", FAKE_DOCKER],
    ["python3", FAKE_PYTHON],
    ["run.py", RUN_PY],
    ["cloud-init", "#!/bin/sh\n"],
  ] as const) {
    await writeFile(join(fake, "bin", name), content, { mode: 0o755 });
  }
  const folder = fake.replaceAll("\\", "/");
  const { at, server } = await listen(azure);
  let failed = false;
  let log = "";
  for (const [index, step] of jobs.deploy.steps.entries()) {
    if (step.run === undefined) continue;
    expect([undefined, `\${{ failure() || cancelled() }}`]).toContain(step.if);
    if (failed === (step.if === undefined)) continue;
    const filled = (text: string) =>
      text.replace(/\$\{\{ (.+?) \}\}/g, (all, name: string) => {
        const value = known[name];
        if (value === undefined) throw new Error(`the workflow reads ${all}, which nothing sets`);
        return value;
      });
    const output = `${folder}/step-${index}`;
    await writeFile(output, "");
    // Azure answers alike for a script that failed on the server. A new version takes a while, and
    // until then Azure says so (Container Apps), or answers for it (App Service).
    const script = `${BEHAVES}
az() {
  { printf '%s\\037' "$@"; printf '\\036'; } >> "$FAKE/az"
  # The value of a flag.
  of() { local flag=$1; shift; while [ $# -gt 0 ]; do if [ "$1" = "$flag" ]; then echo "$2"; fi; shift; done; }
  settings() {
    sort -u "$STATE/settings" | while read -r name; do
      printf '%s{"name":"%s","value":"%s"}' "$comma" "$name" "${USERS_VALUE}"; comma=,
    done
  }
  if [ "$RESTORING" = true ]; then
    case "$*" in
      *"$REFUSES"*)
        # What it was given in a file may be in what it says.
        echo "az failed" >&2
        case "$*" in *@*) cat "$FAKE/opscrew-settings.json" >&2 ;; esac
        return 1 ;;
      "webapp config container"*)
        if [ "$REFUSES" = INT ] && [ ! -e "$FAKE/ended" ]; then touch "$FAKE/ended"; kill -INT $$; kill -TERM $$; fi ;;
      "webapp stop"*)
        # The run is cancelled before Azure has the stop.
        if [ "$REFUSES" = "INT before the stop" ]; then kill -INT $$; command sleep 3; fi
        if [ "$REFUSES" = "INT as the stop is asked" ]; then command sleep 3; fi ;;
    esac
  fi
  revision() { local name; name=$(of --"$1" "\${@:2}"); sed -n "\${name##*--}p" "$STATE/revisions"; }
  case "$1 $2 $3" in
    "containerapp show "*)
      local latest state=Succeeded
      if [ -e "$STATE/pending" ]; then
        state=InProgress
        echo x >> "$FAKE/looked"
        if [ "$BUSY" = false ] && [ "$(wc -l < "$FAKE/looked")" -gt 2 ]; then
          cat "$STATE/pending" >> "$STATE/revisions"; rm "$STATE/pending"; state=Succeeded
        fi
      fi
      latest=$(wc -l < "$STATE/revisions")
      if [ "$latest" -gt "$(cat "$STATE/ready")" ]; then
        echo x >> "$FAKE/waited"
        case "$(behaves "$(tail -n 1 "$STATE/revisions")")" in
          "never starts") ;;
          *) if [ "$(wc -l < "$FAKE/waited")" -gt 2 ]; then echo "$latest" > "$STATE/ready"; fi ;;
        esac
      fi
      echo "shop--$latest|shop--$(cat "$STATE/ready")|shop--$latest.example.azure|$state" ;;
    "containerapp update "*)
      if [ "$CANCELLED" = true ]; then of --image "$@" > "$STATE/pending"; exit 143; fi
      of --image "$@" >> "$STATE/revisions" ;;
    "containerapp revision copy") revision from-revision "$@" >> "$STATE/revisions" ;;
    "containerapp revision show")
      case "$(of --query "$@")" in
        *image*) revision revision "$@" ;;
        *) echo "Failed The container stopped with exit code 1" ;;
      esac ;;
    "webapp stop "*) if [ "$GOES_ON" = false ]; then rm -f "$STATE/serves"; fi ;;
    "webapp start "*)
      if [ "$CANCELLED" = true ] && [ ! -e "$FAKE/cancelled" ]; then touch "$FAKE/cancelled"; exit 143; fi
      cp "$STATE/image" "$STATE/serves" ;;
    "webapp show "*) echo shop.example.azure ;;
    "webapp config show") echo "DOCKER|$(cat "$STATE/image")" ;;
    "webapp config container") of --container-image-name "$@" > "$STATE/image" ;;
    "webapp config appsettings")
      case "$4 $(of --query "$@")" in
        "list [].name") cat "$STATE/settings" ;;
        "list "*) comma=""; echo "[$(settings)]" ;;
        "set "*)
          while [ "$1" != --settings ]; do shift; done
          case "$2" in
            @*) grep -o '"name":"[^"]*"' "\${2#@}" | cut -d '"' -f 4 >> "$STATE/settings" ;;
            *) shift; printf '%s\\n' "\${@%%=*}" >> "$STATE/settings" ;;
          esac
          sort -u -o "$STATE/settings" "$STATE/settings" ;;
        "delete "*)
          while [ "$1" != --setting-names ]; do shift; done
          shift
          printf '%s\\n' "$@" > "$FAKE/deleted"
          grep -vxF -f "$FAKE/deleted" "$STATE/settings" > "$FAKE/left" || true
          cp "$FAKE/left" "$STATE/settings" ;;
      esac ;;
  esac
  case "$1 $2" in
    "rest --method") echo Running ;;
    "network public-ip") echo "${SERVER_NAME}" ;;
    "vm run-command")
      echo x >> "$FAKE/invoked"
      if [ "$(wc -l < "$FAKE/invoked")" -le "$HOLDS" ]; then
        echo "ERROR: (Conflict) Run command extension execution is in progress. Please wait for completion before invoking a run command." >&2
        return 1
      fi
      while [ "$1" != --scripts ]; do shift; done
      sed "s#/opt/opscrew#$STATE/opscrew#g" "\${2#@}" > "$FAKE/server.sh"
      printf 'Enable succeeded: \\n%s\\n' "$(PATH="$FAKE/bin:$PATH" sh "$FAKE/server.sh" 2>&1)" ;;
  esac
}
docker() { :; }
# Nothing waits, and the time goes on as if it did.
sleep() { SECONDS=$((SECONDS + \${1%.*})); }
curl() {
  echo "$*" >> "$FAKE/curl"
  local url="\${@: -1}" image="" page status=503 asked
  while [ "$1" != --output ]; do shift; done
  page=$2
  case "$url" in
    https://shop--*) image=\${url#https://shop--}; image=$(sed -n "\${image%%.*}p" "$STATE/revisions") ;;
    *) if [ -e "$STATE/serves" ]; then image=$(cat "$STATE/serves"); fi ;;
  esac
  if [ "$image" = "" ]; then
    echo "Error 403 - This web app is stopped." > "$page"; printf 403; return
  fi
  echo x >> "$FAKE/asked"; asked=$(wc -l < "$FAKE/asked")
  echo hello > "$page"
  case "$(behaves "$image")" in
    starts) if [ "$asked" -gt 2 ] || [ "$GOES_ON" = true ]; then status=404; fi ;;
    crashes) if [ "$(( asked % 2 ))" = 0 ]; then status=200; fi ;;
    errors) status=500 ;;
  esac
  printf %s "$status"
}
if [ "$RESTORING $REFUSES" = "true INT as the stop is asked" ]; then
  # Before the shell's next command once it has put the stop in the background.
  set -T
  trap 'if [ "\${!:-}" != "" ] && [ "$BASHPID" = "$$" ] && [ ! -e "$FAKE/ended" ]; then touch "$FAKE/ended"; kill -INT $$; fi' DEBUG
fi
${filled(step.run)}`;
    const env = Object.entries(step.env ?? {}).map(([name, value]) => [
      name,
      filled(String(value)),
    ]);
    await writeFile(join(folder, "step.sh"), script);
    const ran = await run("bash", [join(folder, "step.sh").replaceAll("\\", "/")], {
      env: {
        ...process.env,
        ...Object.fromEntries(env),
        AT: at,
        FAKE: folder,
        STATE: state.replaceAll("\\", "/"),
        FAILS: fails,
        CANCELLED: String(options.cancelled ?? false),
        GOES_ON: String(options.goesOn ?? false),
        RESTORING: String(step.if !== undefined),
        REFUSES: options.refuses ?? "nothing",
        BUSY: String(options.busy ?? false),
        HOLDS: String(options.holds ?? 0),
        GITHUB_OUTPUT: output,
        GITHUB_RUN_ID: "77",
        GITHUB_RUN_ATTEMPT: "2",
        RUNNER_TEMP: folder,
      },
    }).catch((error: { stdout: string; stderr: string }) => {
      failed = true;
      return error;
    });
    log += ran.stdout + ran.stderr;
    for (const line of (await readFile(output, "utf8")).split("\n").filter(Boolean)) {
      const [name, value] = pairOf(line);
      known[`steps.${step.id}.outputs.${name}`] = value;
    }
  }
  server.close();
  const kept = (file: string) => readFile(join(fake, file), "utf8").catch(() => "");
  return {
    failed,
    log,
    calls: (await kept("az"))
      .split("\u001e")
      .filter((call) => call !== "")
      .map((call) => call.split("\u001f").slice(0, -1)),
    docker: (await kept("docker")).split("\n").filter(Boolean),
    asked: (await kept("curl"))
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split(" ").at(-1) ?? ""),
    compose: await kept("started.yml"),
    env: Object.fromEntries((await kept("env")).split("\0").filter(Boolean).map(pairOf)),
  };
}

/** The arguments after `flag`, up to the next one. */
function after(call: readonly string[], flag: string): string[] {
  const rest = call.slice(call.indexOf(flag) + 1);
  const end = rest.findIndex((arg) => arg.startsWith("--"));
  return end < 0 ? rest : rest.slice(0, end);
}

const pairOf = (text: string) =>
  [text.slice(0, text.indexOf("=")), text.slice(text.indexOf("=") + 1)] as const;

interface Compose {
  services: Record<
    "app" | "caddy",
    { image: string; environment: Record<string, string>; ports?: string[] }
  >;
}

/** What Docker Compose makes of its file on the server. */
function composed({ compose, env }: Deployed): Compose {
  const fill = (value: unknown): unknown =>
    typeof value === "string"
      ? value.replace(/\$(?:\$|\{(\w+)[^}]*\})/g, (_all, name?: string) => {
          if (name === undefined) return "$";
          const filled = env[name];
          if (filled === undefined) throw new Error(`the server has no ${name}`);
          return filled;
        })
      : Array.isArray(value)
        ? value.map(fill)
        : typeof value === "object" && value !== null
          ? Object.fromEntries(Object.entries(value).map(([key, one]) => [key, fill(one)]))
          : value;
  return fill(parse(compose)) as Compose;
}

/** The image and the settings the container starts with, each secret read from the vault. */
function running(compute: string, deployed: Deployed, azure: FakeAzure) {
  const { calls } = deployed;
  if (compute === "vm-compose") {
    const { image, environment, ports } = composed(deployed).services.app;
    expect(ports).toBeUndefined();
    return { image, env: environment };
  }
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
      expect(identity).toBe(RUNTIME_IDENTITY);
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

/** The server's part of a deploy runs only where a server's own tools are. */
const COMPUTES = [
  "container-apps",
  "app-service",
  ...(process.platform === "linux" ? (["vm-compose"] as const) : []),
] as const;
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
    const deployed = await deploy(deps.paths.root, await workflow(), azure);
    expect(deployed.failed, deployed.log).toBe(false);
    const { image, env } = running(compute, deployed, azure);

    expect(deployed.calls[0]).toEqual(["acr", "login", "--name", `crshopapiprod${UNIQUE}`]);
    expect(image).toBe(`crshopapiprod${UNIQUE}.azurecr.io/shop-api:c0ffee`);

    if (compute === "app-service") {
      const name = `opscrew-shop-api-prod-${UNIQUE}`;
      const named = deployed.calls.filter(([first]) => first === "webapp");
      expect(new Set(named.map((call) => after(call, "--name")[0]))).toEqual(new Set([name]));
    }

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
    const deployed = await deploy(deps.paths.root, await workflow(), azure);
    const { failed, log, calls, docker, compose } = deployed;
    expect(failed, log).toBe(false);
    const { requests } = deps.approvalHandler as ScriptedApprovalHandler;
    const texts = [
      ...Object.values(await files()),
      await workflow(),
      JSON.stringify([log, calls, docker, compose]),
      JSON.stringify([requests, deps.audit.entries, deps.reporter.text()]),
      ...azure.asked.map((one) => one.split(" ").slice(0, 2).join(" ")),
    ];
    const secrets = [
      APP_SECRET,
      CLIENT_SECRET,
      CACHE_KEY,
      REGISTRY_TOKEN,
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

  it("gives a database made after a destroy a password, also when that run stops halfway", async () => {
    const { deps, azure, engine, plan, provision } = await project({ engine: "postgres" });
    const pending = (action: "create" | "delete") => {
      const destroys = action === "delete";
      engine.pending = [
        { address: "example.app", type: "example", name: "app", action, destroys },
      ] as unknown as typeof engine.pending;
    };
    await provision();
    pending("delete");
    await runAzureDestroy(deps, { plan, engine });
    // Azure keeps a deleted vault, and the next one of that name has the old values.
    expect(azure.secrets.get("DATABASE-URL")).toContain(`:${azure.passwords[0]?.password}@`);
    pending("create");
    azure.passwordFails = true;
    await expect(provision()).rejects.toThrow();
    expect(azure.passwords).toHaveLength(1);
    // The next run has no infrastructure to change, and still finishes this one.
    engine.pending = [];
    await writeManagedState(deps, plan);
    azure.passwordFails = false;
    await provision();
    expect(azure.passwords).toHaveLength(2);
    expect(azure.secrets.get("DATABASE-URL")).toContain(`:${azure.passwords[1]?.password}@`);
  });

  describe("sets the database's password on every server that a plan makes", () => {
    const deployed = async () => {
      const made = await project({ engine: "postgres" });
      const { deps, azure, engine, provision } = made;
      await provision();
      expect(azure.passwords).toHaveLength(1);
      const { requests } = deps.approvalHandler as ScriptedApprovalHandler;
      requests.length = 0;
      const type = "azurerm_postgresql_flexible_server";
      const pending = (action: "replace" | "update") => {
        engine.pending = [
          { address: `${type}.app`, type, name: "app", provider: "azurerm", action },
        ];
      };
      const approval = () => requests.find(({ kind }) => kind === "iac-apply")?.details ?? "";
      /** What the app signs in with is what the database's server has. */
      const signsIn = () =>
        expect(azure.secrets.get("DATABASE-URL")).toContain(
          `:${azure.passwords.at(-1)?.password}@`,
        );
      return { ...made, pending, approval, signsIn };
    };

    it("also on one that replaces the app's", async () => {
      const { azure, provision, pending, approval, signsIn } = await deployed();
      pending("replace");
      await provision();
      expect(azure.passwords).toHaveLength(2);
      signsIn();
      expect(approval()).toMatch(/without its data.*sets a password of its own/);
      // Once is enough.
      expect((await provision()).applied).toBe(false);
      expect(azure.passwords).toHaveLength(2);
    });

    it("also when the run stops right after the server is replaced", async () => {
      const { azure, engine, provision, pending, signsIn } = await deployed();
      pending("replace");
      const { apply } = engine;
      engine.apply = async () => ({ ok: false, outputs: {}, log: "Error: the Container App" });
      await expect(provision()).rejects.toThrow();
      expect(azure.passwords).toHaveLength(1);
      // The new server is there, and the next plan has nothing to change.
      engine.apply = apply;
      engine.pending = [];
      await provision();
      expect(azure.passwords).toHaveLength(2);
      signsIn();
    });

    it("but not on a server that only changes", async () => {
      const { azure, provision, pending, approval } = await deployed();
      pending("update");
      expect((await provision()).applied).toBe(true);
      expect(azure.passwords).toHaveLength(1);
      expect(approval()).not.toMatch(/without its data|sets a password/);
    });
  });

  it("lists the backups of the server that the infrastructure made", async () => {
    const { deps, azure, engine, plan, provision } = await project({ engine: "mysql" });
    await provision();
    azure.asked.length = 0;
    expect(await runAzureSnapshotList(deps, { plan })).toEqual([]);
    const [group, , server] = String(engine.outputs.database_instance).split("/");
    expect(server).toContain(UNIQUE);
    expect(azure.asked.at(-1)).toContain(
      `/resourceGroups/${group}/providers/Microsoft.DBforMySQL/flexibleServers/${server}/backups`,
    );
  });

  it("finds its Key Vault without the infrastructure's state", async () => {
    const { deps, azure, plan, engine, provision } = await project();
    await provision();
    azure.asked.length = 0;
    engine.outputs = {};
    // The vault has the generated value already, so nothing new is generated.
    const before = azure.secrets.get("AUTH-SECRET");
    await provisionWithValues("azure", deps, { plan, engine, planOnly: true });
    expect(azure.asked.some((one) => one.includes(`/vaults/kv-shop-api-pro`))).toBe(true);
    expect(azure.asked.some((one) => one.startsWith(`GET ${azure.vault}/secrets`))).toBe(true);
    expect(azure.secrets.get("AUTH-SECRET")).toBe(before);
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

  it("stops before anything when two subscriptions are named", async () => {
    const other = { env: { ARM_SUBSCRIPTION_ID: "00000000-0000-4000-8000-00000000000e" } };
    const { azure, engine, provision } = await project(other);
    await expect(provision()).rejects.toThrow(/ARM_SUBSCRIPTION_ID and AZURE_SUBSCRIPTION_ID/);
    expect([azure.asked, engine.planned]).toEqual([[], []]);
    // The same one in other letters is the same.
    const same = await project({ env: { ARM_SUBSCRIPTION_ID: SUBSCRIPTION.toLowerCase() } });
    expect((await same.provision()).applied).toBe(true);
  });

  it("stops before anything when no token opens the Key Vault", async () => {
    const { engine, provision } = await project({
      env: { AZURE_CLIENT_SECRET: "", AZURE_ACCESS_TOKEN: `for ${ARM}/.default` },
    });
    await expect(provision()).rejects.toThrow(/AZURE_KEY_VAULT_ACCESS_TOKEN/);
    expect(engine.planned).toEqual([]);
  });
});

describe.skipIf(process.platform !== "linux")("an app on a virtual machine at Azure (#540)", () => {
  const vm = { setFlags: ["compute=vm-compose"], engine: "postgres" as const };

  it("is reached only through Caddy, which has a certificate for its names", async () => {
    const { deps, azure, plan, provision, files, workflow } = await project({
      ...vm,
      edit: (made) => ({ ...made, dns: { ...made.dns, domain: "shop.example.com" } }),
    });
    const { dnsRecords } = await provision();
    // An address record, so nobody can take the domain over by the server's old name.
    expect(plan.dns.domain).toBe("shop.example.com");
    expect(dnsRecords).toMatchObject([
      { type: "A", name: "shop.example.com", content: "192.0.2.10" },
    ]);
    const deployed = await deploy(deps.paths.root, await workflow(), azure);
    const { caddy } = composed(deployed).services;
    expect(caddy.ports).toEqual(["80:80", "443:443"]);
    expect(caddy.environment.OPSCREW_SITES).toBe(`${SERVER_NAME}, shop.example.com`);
    expect(caddy.environment.CADDYFILE).toMatch(
      /^\{\$OPSCREW_SITES\} \{[^}]+reverse_proxy app:3000 /,
    );
    expect(caddy.environment.CADDYFILE).toContain("    header_up X-Real-IP {client_ip}\n");
    for (const name of [...CLIENT_ADDRESS_HEADERS, ...SITE_HEADERS]) {
      expect(caddy.environment.CADDYFILE).toContain(`\n  request_header -${name}\n`);
    }
    expect((await files())["network.tf"]).toMatch(/destination_port_range\s+= "80"/);
  });

  it("pulls its image with the server's own identity", async () => {
    const { deps, azure, provision, workflow } = await project(vm);
    await provision();
    const { docker } = await deploy(deps.paths.root, await workflow(), azure);
    expect(docker.map((line) => line.replace(/^compose --file \S+/, "compose"))).toEqual([
      "compose version",
      expect.stringMatching(
        /^login crshopapiprod[0-9a-f]{8}\.azurecr\.io --username 0{8}-.* --password-stdin$/,
      ),
      "compose pull --quiet",
      "compose up --detach --remove-orphans --wait --wait-timeout 180",
      expect.stringMatching(/^tag crshopapiprod\S+:c0ffee opscrew-app:good$/),
      "image prune --all --force --filter until=168h",
    ]);
  });

  it("starts the version before it again when the new one doesn't answer", async () => {
    const { deps, azure, provision, workflow } = await project(vm);
    await provision();
    const { root } = deps.paths;
    const first = await workflow();
    const run = (sha: string, version: Version) => deploy(root, first, azure, { sha, version });
    const alone = await run("bad1", "crashes");
    expect(alone.failed).toBe(true);
    expect(alone.log).toMatch(/No version ran before it, so the app is down until a deploy works/);

    expect((await run("good", "starts")).failed).toBe(false);
    const second = await run("bad2", "crashes");
    expect(second.failed).toBe(true);
    expect(second.log).toMatch(
      /The version before it runs again\. What the new version changed in the database stays\./,
    );
    expect(second.log).toMatch(/cat \S*opscrew\/failed\.log/);
    expect(composed(second).services.app).toMatchObject({
      image: "opscrew-app:good",
      environment: { APP_SECRET, PORT: "3000" },
    });
    expect(await readFile(join(root, "azure-state/opscrew/failed.log"), "utf8")).toContain(
      "why it stopped",
    );
    // A bad one twice in a row changes nothing in what goes back. This one doesn't have a variable
    // that the version before it needs, so its value comes from the container that still runs.
    await writeFile(join(root, "azure-state/container-env"), '["APP_SECRET=the-container-has-it"]');
    const renamed = first.replaceAll('"APP_SECRET"', '"NEW_NAME"');
    expect(renamed).not.toBe(first);
    const third = await deploy(root, renamed, azure, { sha: "bad3", version: "crashes" });
    expect(third.log).toMatch(/The version before it runs again\./);
    expect(composed(third).services.app.environment).toMatchObject({
      APP_SECRET: "the-container-has-it",
    });
    expect(composed(third).services.app.environment).not.toHaveProperty("NEW_NAME");
    // Nothing on the server's disk has a value.
    const kept = await readFile(join(root, "azure-state/opscrew/good.json"), "utf8");
    for (const value of azure.secrets.values()) expect(kept).not.toContain(value);
    azure.appStatus = 500;
    expect((await run("bad4", "starts")).log).toMatch(
      /The version before it doesn't answer either, so the app is down until a deploy works/,
    );
  });

  it("is deployed only once it answers, and keeps running", async () => {
    const { deps, azure, provision, workflow } = await project(vm);
    await provision();
    const run = async (version: Version) =>
      deploy(deps.paths.root, await workflow(), azure, { version });
    azure.asked.length = 0;
    expect((await run("starts")).failed).toBe(false);
    expect(azure.asked.filter((one) => one.includes("/the-app"))).toEqual(
      Array(3).fill("GET http://server/the-app/api/health "),
    );
    // Its health route may want a sign-in or not be there: the app answers all the same.
    azure.appStatus = 404;
    expect((await run("starts")).failed).toBe(false);
    for (const [version, status] of [
      ["crashes", 200],
      ["starts", 500],
    ] as const) {
      azure.appStatus = status;
      const { failed, log } = await run(version);
      expect(failed).toBe(true);
      expect(log).toMatch(/didn't keep answering.*failed\.log/s);
      expect(log).toMatch(/^::error title=The deploy to the server failed::/m);
    }
  });

  it("waits for another script on the server, such as `opscrew logs`, 10 minutes at most", async () => {
    const { deps, azure, provision, workflow } = await project(vm);
    await provision();
    const run = async (holds: number) =>
      deploy(deps.paths.root, await workflow(), azure, { holds });
    const waited = await run(3);
    expect(waited.failed).toBe(false);
    expect(waited.log).toContain("opscrew-ready 77-2");
    expect(waited.log.match(/Another script runs on the server now/g)).toHaveLength(3);
    const never = await run(1_000);
    expect(never.failed).toBe(true);
    expect(never.log).toMatch(/::error title=The deploy to the server failed::.*Run this workflow/);
    expect(never.log.match(/Another script runs on the server now/g)).toHaveLength(40);
  });

  it("stays as it was when a value is gone from the vault, and the run says which", async () => {
    const { deps, azure, provision, workflow } = await project(vm);
    await provision();
    azure.secrets.delete("APP-SECRET");
    const { failed, log, docker } = await deploy(deps.paths.root, await workflow(), azure);
    expect(failed).toBe(true);
    expect(log).toMatch(/asked for APP_SECRET, answered HTTP 404.*opscrew provision/);
    expect(docker).toEqual(["compose version"]);
  });

  it.each(["pull", "up"])("fails the run when Docker's %s fails", async (command) => {
    const { deps, azure, provision, workflow } = await project(vm);
    await provision();
    const { failed, log } = await deploy(deps.paths.root, await workflow(), azure, {
      fails: command,
    });
    expect(failed).toBe(true);
    expect(log).toContain("docker failed");
    expect(log).toContain(
      command === "pull" ? "The app stays as it was" : "The new version didn't start",
    );
  });
});

/** What `az` was asked of the web app or the Container App: the words, without a flag. */
const askedOf = ({ calls }: Deployed, kind: string) =>
  calls
    .filter(([first]) => first === kind)
    .map((call) => {
      const flag = call.findIndex((word) => word.startsWith("--"));
      return call.slice(1, flag).join(" ");
    });

describe("a new version that doesn't start on Azure (#540)", () => {
  const app = async (compute: string) => {
    const { deps, azure, provision, workflow } = await project({
      setFlags: [`compute=${compute}`],
    });
    await provision();
    const { root } = deps.paths;
    const now = async (file: string) =>
      (await readFile(join(root, "azure-state", file), "utf8")).trim().split("\n");
    return {
      now,
      /** `change`: what is another in this version's workflow. */
      run: async (sha: string, options: DeployOptions = {}, change = (text: string) => text) =>
        deploy(root, change(await workflow()), azure, { sha, ...options }),
      /** Another behaviour of a version that was deployed. */
      behave: (sha: string, version: Version) =>
        writeFile(join(root, `azure-state/version-${sha}`), version),
    };
  };

  it.each([
    ["container-apps", "never starts", /shop--3 didn't get ready.*exit code 1/],
    ["container-apps", "errors", /with 500.*az containerapp logs show/],
    ["app-service", "never starts", /with 503.*Log stream/],
    ["app-service", "crashes", /Log stream/],
  ] as const)(
    "goes back on %s to the version before one that %s, and fails the run",
    async (compute, version, says) => {
      const { run, now } = await app(compute);
      expect((await run("good")).failed).toBe(false);
      const { failed, log } = await run("bad", { version });
      expect(failed).toBe(true);
      expect(log).toMatch(/^::error title=The new version didn't start::/m);
      expect(log).toMatch(says);
      expect(log).toMatch(
        /^::notice title=The version before it runs again::.*What the new version changed in the database stays\./m,
      );
      const runs =
        compute === "app-service"
          ? await now("serves")
          : (await now("revisions")).slice(Number((await now("ready"))[0]) - 1);
      expect(runs).toEqual([expect.stringMatching(/:good$/)]);
    },
  );

  it.each(["container-apps", "app-service"])(
    "has nothing to go back to when the first deploy on %s fails, and says so",
    async (compute) => {
      const { run, now } = await app(compute);
      const { failed, log } = await run("bad", { version: "never starts" });
      expect(failed).toBe(true);
      expect(log).toMatch(
        /::error title=No version ran before it::.*nothing to put back.*may be down until a deploy works/,
      );
      const kept = await now(compute === "app-service" ? "serves" : "revisions");
      expect(kept.at(-1)).toMatch(/:bad$/);
      // The next good one isn't in its way.
      expect((await run("good")).failed).toBe(false);
    },
  );

  it("says so when the version before it doesn't answer either", async () => {
    for (const compute of ["container-apps", "app-service"]) {
      const { run } = await app(compute);
      await run("bad1", { version: "errors" });
      const { log } = await run("bad2", { version: "errors" });
      expect(log, compute).toMatch(/::error title=The app is down::.*until a deploy works/);
    }
  });

  it("goes back too when the run is cancelled with the app stopped", async () => {
    const { run, now } = await app("app-service");
    await run("good");
    const { failed, log } = await run("next", { cancelled: true });
    expect(failed).toBe(true);
    expect(log).toMatch(/The version before it runs again/);
    expect(await now("serves")).toEqual([expect.stringMatching(/:good$/)]);
  });

  it.each([
    "webapp stop",
    "webapp config appsettings list",
    "webapp config appsettings set",
    "webapp config container set",
    "INT",
    "INT before the stop",
    "INT as the stop is asked",
  ])(
    "starts App Service also when putting the version back ends at %s, and says so",
    async (refuses) => {
      const { run, now } = await app("app-service");
      await run("good");
      const deployed = await run("bad", { version: "never starts", refuses });
      expect(deployed.failed).toBe(true);
      expect(deployed.log).toMatch(
        /^::error title=The app may be down::.*couldn't be put back.*may be down until a deploy works/m,
      );
      expect(deployed.log).not.toMatch(/runs again::/);
      expect(deployed.log).toMatch(AGAIN);
      // The settings can hold what somebody put there by hand.
      expect(deployed.log).not.toContain(USERS_VALUE);
      expect(askedOf(deployed, "webapp").at(-1)).toBe("start");
      expect(await now("serves")).toHaveLength(1);
    },
  );

  it("says so when App Service can't even be started again", async () => {
    const { run } = await app("app-service");
    await run("good");
    const { log } = await run("bad", { version: "never starts", refuses: "webapp start" });
    expect(log).toMatch(/^::error title=The app may be down::/m);
  });

  it("takes a setting away again that only the new version had on App Service", async () => {
    const { run, now } = await app("app-service");
    await run("good");
    const before = await now("settings");
    expect(before).toEqual(expect.arrayContaining(["USERS_OWN", "APP_SECRET", "PORT"]));
    const added = (text: string) =>
      text.replace(/( +)"APP_SECRET=/, '$1"ONLY_NEW=1" \\\n$1"AND_THIS=2" \\\n$&');
    const { calls, log } = await run("bad", { version: "never starts" }, added);
    expect(calls.flat()).toContain("ONLY_NEW=1");
    expect(log).toMatch(/runs again::/);
    expect(await now("settings")).toEqual(before);
  });

  it("waits on Container Apps for what a cancelled run asked, and then puts the version back", async () => {
    const { run, now } = await app("container-apps");
    await run("good");
    const { failed, log } = await run("next", { cancelled: true });
    expect(failed).toBe(true);
    expect(log).toMatch(/::notice title=The version before it runs again::/);
    expect((await now("revisions")).at(-1)).toMatch(/:good$/);
    expect(await now("ready")).toEqual(["4"]);
  });

  it("says so when Azure doesn't finish that in time, and claims nothing", async () => {
    const { run } = await app("container-apps");
    await run("good");
    const { log } = await run("next", { cancelled: true, busy: true });
    expect(log).toMatch(/^::warning title=Azure is still at work::/m);
    expect(log).toMatch(/still runs::.*may still replace it/);
    expect(log).toMatch(AGAIN);
    expect(log).not.toMatch(/Nothing changed|The app is down/);
  });

  it("calls Container Apps down only when the new version took the visitors", async () => {
    const refuses = "containerapp revision copy";
    for (const [version, says] of [
      ["never starts", /::warning title=The version before it still runs::.*refused/],
      ["errors", /::error title=The app may be down::.*refused.*the new version has the visitors/],
    ] as const) {
      const { run } = await app("container-apps");
      await run("good");
      const { failed, log } = await run("bad", { version, refuses });
      expect(failed).toBe(true);
      expect(log).toMatch(says);
      expect(log).not.toMatch(/The app is down|runs again/);
    }
    // The copy never gets ready either, and Azure leaves the visitors where they are.
    const { run, behave } = await app("container-apps");
    await run("good");
    await behave("good", "never starts");
    const { log } = await run("bad", { version: "never starts" });
    expect(log).toMatch(/::warning title=The version before it still runs::/);
    expect(log).not.toMatch(/The app is down/);
  });

  it("doesn't take the old version for the new one when it goes on after the stop", async () => {
    const { run, now } = await app("app-service");
    for (const before of [undefined, "good"]) {
      if (before !== undefined) expect((await run(before)).failed).toBe(false);
      const { failed, log, ...rest } = await run("next", { goesOn: true });
      expect(failed).toBe(true);
      expect(log).toMatch(/::error title=The old version didn't stop::/);
      // And the app isn't left stopped.
      expect(askedOf({ failed, log, ...rest }, "webapp").at(-1)).toBe("start");
      expect((await now("serves"))[0]).toMatch(before === undefined ? /:next$/ : /:good$/);
    }
  });

  it("passes on App Service only with an answer from after the old version was stopped", async () => {
    const { run } = await app("app-service");
    const deployed = await run("good");
    expect(deployed.failed, deployed.log).toBe(false);
    expect(askedOf(deployed, "webapp")).toEqual([
      "config appsettings list",
      "config appsettings list",
      "config show",
      "config appsettings set",
      "config container set",
      "show",
      "stop",
      "start",
    ]);
  });

  it("asks the new version itself on Container Apps, which also wakes one that sleeps", async () => {
    const { run } = await app("container-apps");
    const deployed = await run("good");
    expect(deployed.failed, deployed.log).toBe(false);
    expect(deployed.asked.length).toBeGreaterThan(0);
    for (const url of deployed.asked) expect(url).toBe("https://shop--2.example.azure/api/health");
  });

  it("reads its values from the Key Vault again on App Service, whatever was deployed before", async () => {
    const { deps, azure, provision, workflow } = await project({
      setFlags: ["compute=app-service"],
    });
    await provision();
    const deployed = await deploy(deps.paths.root, await workflow(), azure);
    // The run's own number: Azure keeps the values for a day while no setting changes.
    expect(running("app-service", deployed, azure).env.OPSCREW_DEPLOY).toBe("77-2");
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
