import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CLIENT_ADDRESS_HEADERS,
  type FetchLike,
  type ManagedCloudProcesses,
  SITE_HEADERS,
  UNDERSCORED_ADDRESS_HEADERS,
  UNDERSCORED_SITE_HEADERS,
} from "@opscrew/contracts";
import type { GcpTarget, ProjectFacts, Requirements } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { deployProgram, serverCaddyfile } from "./compute-engine";
import {
  applyGcpOverrides,
  createGcpConnector,
  designGcpTarget,
  GCP_MANAGED_PROVIDER,
  renderGcpHcl,
} from "./index";

const PASSWORD = "Synthetic0Password0For0Tests0Only";

function design(
  services: string[],
  preset: "lean" | "balanced" | "production-ha" = "balanced",
  domain?: string,
) {
  return designGcpTarget({
    facts: {
      appKind: "fullstack",
      services: services.map((kind) => ({ kind, evidence: [kind] })),
    } as unknown as ProjectFacts,
    requirements: {
      region: "us-east",
      expectedMonthlyUsers: "1k-10k",
      uptime: "standard",
      budgetMonthly: { amount: 100, currency: "USD" },
      ...(domain === undefined ? {} : { domain }),
    } as unknown as Requirements,
    preset,
  });
}

function render(
  target: GcpTarget,
  extra: Partial<Parameters<typeof renderGcpHcl>[0]> = {},
): (name: string) => string | undefined {
  const files = renderGcpHcl({
    appName: "shop",
    environment: "prod",
    target,
    github: { owner: "acme", repo: "shop", environmentName: "prod" },
    ...extra,
  });
  return (name) => files.find((file) => file.path === name)?.content;
}

const workflow = (
  target: GcpTarget,
  extra: {
    secretNames?: string[];
    appEnv?: Record<string, string>;
    healthPath?: string;
    processes?: ManagedCloudProcesses;
    stopGraceSeconds?: number;
  } = {},
) =>
  GCP_MANAGED_PROVIDER.renderWorkflow?.({
    appName: "shop",
    environment: "prod",
    target,
    branch: "main",
    ...extra,
  }).content ?? "";

const onServer = (target: GcpTarget) =>
  applyGcpOverrides(target, ["compute=compute-engine"]).target;

describe("the database and cache OpsCrew makes on Google Cloud (#540)", () => {
  it("makes the database with the disk asked for, at its price, and leaves the disk alone since", () => {
    const { target } = design(["postgres"]);
    const sized = (gb: number | string, from = target) =>
      applyGcpOverrides(from, [`database.diskGb=${gb}`]).target;
    const usd = (one: GcpTarget) => one.components.database?.monthlyCostUsd ?? 0;
    expect(usd(sized(10))).toBe(usd(target));
    expect(usd(sized(110)) - usd(target)).toBeCloseTo(17, 1);
    const ha = design(["postgres"], "production-ha").target;
    expect(usd(sized(110, ha)) - usd(ha)).toBeCloseTo(34, 1);
    const file = render(sized(64))("database.tf") ?? "";
    expect(file).toMatch(/disk_size\s+= 64\n/);
    expect(file).toMatch(/ignore_changes = \[database_version, settings\[0\]\.disk_size\]/);
    expect(render(target)("database.tf")).toMatch(/disk_size\s+= 10\n/);
    for (const gb of ["9", "20.5", "70000", "big"]) {
      expect(() => sized(gb)).toThrow(/diskGb is .*whole number from 10 to 65536/);
    }
    // Google's smallest size takes no more.
    const lean = design(["postgres"], "lean").target;
    expect(() => sized(4000, lean)).toThrow(/whole number from 10 to 3054/);
  });

  it.each([
    ["postgres", 5432],
    ["mysql", 3306],
  ] as const)("makes Cloud SQL for %s, and no password is in its files", (engine, port) => {
    const { target } = design([engine]);
    expect(GCP_MANAGED_PROVIDER.appServices?.({ target })).toEqual({ database: { engine } });
    const file = render(target, { secretNames: ["DATABASE_URL"] });
    const outputs = file("outputs.tf") ?? "";
    for (const name of ["host", "port", "name", "user", "instance"]) {
      expect(outputs).toContain(`output "database_${name}"`);
    }
    expect(outputs).toMatch(new RegExp(`output "database_port" \\{\\n {2}value = ${port}`));
    // In the plan, so the approved hash covers it.
    expect(outputs).toMatch(/output "opscrew_after_apply"[\s\S]*sets a password of its own/);
    const names = ["database.tf", "outputs.tf", "secrets.tf", "compute.tf", "variables.tf"];
    expect(names.map(file).join("\n")).not.toMatch(
      /^\s*\w*(?:password|secret_data)\w*\s*=|google_secret_manager_secret_version/m,
    );
    // The app's own user is made by the API; a connected app must not block a destroy.
    expect(file("database.tf")).toContain('deletion_policy = "ABANDON"');
    expect(file("database.tf")?.match(/resource "google_sql_user"/g)).toHaveLength(1);
  });

  it.each([
    ["postgres", undefined, "POSTGRES_17"],
    ["postgres", { engine: "postgres", version: "POSTGRES_16" }, "POSTGRES_16"],
    ["mysql", undefined, "MYSQL_8_4"],
    ["mysql", { engine: "mysql", version: "MYSQL_8_0" }, "MYSQL_8_0"],
  ] as const)(
    "makes a new %s database with its version of today, and one that is there keeps its own (%o)",
    (engine, deployedDatabase, version) => {
      const { target } = design([engine]);
      for (const sets of [[], ["database.requireTls=true"], ["database.requireTls=false"]]) {
        const extra = deployedDatabase === undefined ? {} : { deployedDatabase };
        const file = render(applyGcpOverrides(target, sets).target, extra)("database.tf");
        expect(file).toContain(`database_version    = "${version}"`);
        // No later plan upgrades it, whatever the file says.
        expect(file).toContain("ignore_changes = [database_version, ");
        expect(file).toMatch(/edition\s+= "ENTERPRISE"/);
      }
    },
  );

  it("tells a move the versions that it makes (#664)", () => {
    expect(GCP_MANAGED_PROVIDER.newDatabaseVersions).toEqual({ postgres: "17", mysql: "8.4" });
    expect(GCP_MANAGED_PROVIDER.mostDumpBytes).toBeUndefined();
  });

  it("lets Google refuse to turn an instance into another engine's", () => {
    const deployedDatabase = { engine: "postgres", version: "POSTGRES_16" } as const;
    const file = render(design(["mysql"]).target, { deployedDatabase })("database.tf");
    expect(file).toContain('"MYSQL_8_4"');
    expect(file).toContain("ignore_changes = [settings[0].disk_size]");
  });

  it("asks for TLS as the plan says, and always from the internet", () => {
    const { target } = design(["mysql"]);
    const mode = (sets: string[], open = {}) =>
      /ssl_mode\s+= "(\w+)"/.exec(
        render({ ...applyGcpOverrides(target, sets).target, ...open })("database.tf") ?? "",
      )?.[1];
    expect(mode([])).toBe("ENCRYPTED_ONLY");
    expect(mode(["database.requireTls=true"])).toBe("ENCRYPTED_ONLY");
    const off = ["database.requireTls=false"];
    expect(mode(off)).toBe("ALLOW_UNENCRYPTED_AND_ENCRYPTED");
    const open = {
      guardrails: { ...target.guardrails, privateDatabase: false },
      exceptions: [{ guardrail: "privateDatabase" as const, reason: "a BI tool reads it" }],
    };
    expect(mode(off, open)).toBe("ENCRYPTED_ONLY");
    expect(() => applyGcpOverrides(target, ["database.requireTls=1"])).toThrow(/true or false/);
  });

  it("leaves the address of a database the user opened to the internet to the user", () => {
    const { target } = design(["postgres"]);
    const open = {
      ...target,
      guardrails: { ...target.guardrails, privateDatabase: false },
      exceptions: [{ guardrail: "privateDatabase" as const, reason: "a BI tool reads it" }],
    };
    expect(GCP_MANAGED_PROVIDER.appServices?.({ target: open })).toEqual({});
    expect(render(open)("outputs.tf")).not.toContain("database_");
  });

  it("makes one Valkey node that any Redis client reaches, and it drops no queued job", () => {
    const { target } = design(["queue"]);
    expect(GCP_MANAGED_PROVIDER.appServices?.({ target })).toEqual({ cache: { tls: false } });
    const file = render(target);
    const cache = file("cache.tf") ?? "";
    expect(cache).toContain('resource "google_memorystore_instance" "cache"');
    expect(cache).toContain('"cache-opscrew-shop-prod"');
    expect(cache).toContain('"CLUSTER_DISABLED"');
    expect(cache).toContain('"AUTH_DISABLED"');
    expect(cache).toContain('"maxmemory-policy" = "noeviction"');
    expect(file("outputs.tf")).toContain('output "cache_host"');
    expect(render(design(["redis"]).target)("cache.tf")).not.toContain("noeviction");
  });

  it("leaves an app without them as it was", () => {
    const file = render(design([]).target);
    for (const name of ["cache.tf", "database.tf", "secrets.tf", "earlier.tf", "storage.tf"]) {
      expect(file(name)).toBeUndefined();
    }
    expect(file("outputs.tf")).not.toMatch(/database_|cache_|opscrew_after_apply/);
  });

  it("designs nothing it doesn't make, and says what the user gives instead", () => {
    const { target, warnings } = design(["s3", "amqp"]);
    expect(Object.keys(target.components)).not.toEqual(
      expect.arrayContaining([expect.stringMatching(/storage|queues/)]),
    );
    expect(warnings.join("\n")).toMatch(/message broker/);
    // A load balancer serves a domain; without one there would be none to pay for.
    expect(design([], "production-ha").target.components.edge?.monthlyCostUsd).toBe(0);
    const withDomain = design([], "production-ha", "shop.example.com").target;
    expect(withDomain.components.edge?.service).toBe("global-alb-cloud-cdn");
  });

  it.each([
    ["database", "alloydb"],
    ["cache", "memorystore-memcached"],
    ["queues", "pub-sub"],
  ])("refuses a %s sold as %s before anything is planned", (component, service) => {
    const { target } = design(["postgres", "redis"]);
    const part = target.components[component] ?? {
      service,
      why: "x",
      alternatives: [],
      monthlyCostUsd: 4,
      config: {},
    };
    const components = { ...target.components, [component]: { ...part, service } };
    expect(() => render({ ...target, components })).toThrow(/doesn't set up on Google Cloud/);
  });

  it("prices each size it takes as it is made, and refuses the others", () => {
    const { target } = design(["postgres", "redis"], "lean");
    const price = (...sets: string[]) =>
      applyGcpOverrides(target, sets).target.components as Record<
        string,
        { monthlyCostUsd: number } | undefined
      >;
    expect(price("database.regionalHa=true").database?.monthlyCostUsd).toBe(104);
    expect(price("cache.replicaCount=1").cache?.monthlyCostUsd).toBe(46);
    expect(price("cache.nodeType=STANDARD_SMALL").cache?.monthlyCostUsd).toBe(104);
    expect(price("compute.minInstances=4").compute?.monthlyCostUsd).toBe(92);
    // The machine, its disk and its address.
    const server = (type: string) =>
      price("compute=compute-engine", `compute.machineType=${type}`).compute?.monthlyCostUsd;
    expect([server("e2-micro"), server("e2-medium")]).toEqual([10.96, 29.31]);
    for (const set of [
      ["database.tier=db-custom-8-32768"],
      ["cache.nodeType=HIGHMEM_XLARGE"],
      ["compute=compute-engine", "compute.machineType=n2-standard-8"],
    ]) {
      expect(() => applyGcpOverrides(target, set)).toThrow(/has no price for/);
    }
    expect(() => applyGcpOverrides(target, ["observability.logsRetentionDays=90"])).toThrow(
      /30 days in Cloud Logging/,
    );
  });
});

describe("a Compute Engine server's public address (#575)", () => {
  const { target } = design([]);

  it("is reserved, and the files name no address", () => {
    const file = render(onServer(target));
    expect(file("compute.tf")).toMatch(
      /"google_compute_address" "app" \{[^}]*address = var\.server_address/,
    );
    expect(file("compute.tf")).toContain("nat_ip = google_compute_address.app.address");
    expect(file("variables.tf")).toMatch(/variable "server_address" \{[^}]*default +=\s*null/);
    expect(render(target)("variables.tf")).not.toContain("server_address");
  });

  it("is left as it is when nobody could read it", () => {
    const file = render(onServer(target), { serverAddressUnknown: true });
    expect(file("compute.tf")).not.toContain("google_compute_address");
    expect(file("compute.tf")).toContain("access_config {}");
    expect(file("variables.tf")).not.toContain("server_address");
  });

  it.each([
    [
      { status: "RUNNING", networkInterfaces: [{ accessConfigs: [{ natIP: "203.0.113.7" }] }] },
      200,
    ],
    [{ status: "TERMINATED", networkInterfaces: [{ accessConfigs: [{}] }] }, 200],
    [{ status: "RUNNING", networkInterfaces: [{ accessConfigs: [{ natIP: "$(id)" }] }] }, 200],
    [{ error: { code: 404 } }, 404],
  ] as const)("is read from the server itself (%j)", async (answer, status) => {
    const connector = createGcpConnector({
      fetch: async () => new Response(JSON.stringify(answer), { status }),
      env: { GOOGLE_CLOUD_PROJECT: "acme-123", GOOGLE_OAUTH_ACCESS_TOKEN: "synthetic" },
      redactor: { redact: (text: string) => text, addLiteral: () => undefined } as never,
      sleep: async () => undefined,
    });
    const { compute } = await connector.readStatus({
      appName: "shop",
      environment: "prod",
      region: "us-east1",
      computeKind: "compute-engine",
    });
    const has = JSON.stringify(answer).includes("203.0.113.7");
    expect(compute.address).toBe(has ? "203.0.113.7" : undefined);
  });

  it.each([
    [
      "one that is reserved",
      { items: [{ name: "shop-ip", address: "203.0.113.7" }] },
      200,
      "shop-ip",
    ],
    ["one that is only lent", {}, 200, false],
    ["one nobody may ask about", { error: { code: 403 } }, 403, undefined],
  ])("says whose it is: %s", async (_name, reservations, status, says) => {
    const asked: string[] = [];
    const connector = createGcpConnector({
      fetch: async (input) => {
        const url = new URL(String(input));
        if (!url.pathname.endsWith("/addresses")) {
          const at = { networkInterfaces: [{ accessConfigs: [{ natIP: "203.0.113.7" }] }] };
          return new Response(JSON.stringify({ status: "RUNNING", ...at }));
        }
        asked.push(`${url.pathname} ${url.searchParams.get("filter")}`);
        return new Response(JSON.stringify(reservations), { status });
      },
      env: { GOOGLE_CLOUD_PROJECT: "acme-123", GOOGLE_OAUTH_ACCESS_TOKEN: "synthetic" },
      redactor: { redact: (text: string) => text, addLiteral: () => undefined } as never,
      sleep: async () => undefined,
    });
    const { compute } = await connector.readStatus({
      appName: "shop",
      environment: "prod",
      region: "us-east1",
      computeKind: "compute-engine",
    });
    expect(asked).toEqual([
      '/compute/v1/projects/acme-123/regions/us-east1/addresses address="203.0.113.7"',
    ]);
    expect(compute.addressReservedAs).toBe(says);
  });

  it.each([
    ["is still there", { items: [{ name: "shop-ip", address: "203.0.113.7" }] }, 200, "shop-ip"],
    ["is gone", {}, 200, false],
    ["can't be asked about", { error: { code: 403 } }, 403, undefined],
  ])(
    "says of a server it doesn't find whether the reservation %s",
    async (_n, list, code, says) => {
      const asked: (string | null)[] = [];
      const connector = createGcpConnector({
        fetch: async (input) => {
          const url = new URL(String(input));
          if (!url.pathname.endsWith("/addresses")) return new Response("{}", { status: 404 });
          asked.push(url.searchParams.get("filter"));
          return new Response(JSON.stringify(list), { status: code });
        },
        env: { GOOGLE_CLOUD_PROJECT: "acme-123", GOOGLE_OAUTH_ACCESS_TOKEN: "synthetic" },
        redactor: { redact: (text: string) => text, addLiteral: () => undefined } as never,
        sleep: async () => undefined,
      });
      const at = { appName: "shop", environment: "prod", region: "us-east1" };
      const read = async (reservedAs?: string) =>
        (
          await connector.readStatus({
            ...at,
            computeKind: "compute-engine",
            ...(reservedAs && { reservedAs }),
          })
        ).compute;
      expect(await read("shop-ip")).toMatchObject({ status: "HTTP 404" });
      expect((await read("shop-ip")).addressReservedAs).toBe(says);
      expect(asked).toEqual(['name="shop-ip"', 'name="shop-ip"']);
      // Nothing names a reservation, so there is nothing to ask.
      expect((await read()).addressReservedAs).toBeUndefined();
      expect(asked).toHaveLength(2);
    },
  );
});

describe("the app's variables on Google Cloud (#540)", () => {
  const { target } = design([]);

  it("names each secret with its app and environment, and Cloud Run gets them from the deploy", () => {
    const file = render(target, { secretNames: ["APP_SECRET"], appEnv: { APP_ENV: "prod" } });
    expect(file("secrets.tf")).toContain('secret_id = "opscrew_shop_prod_${each.value}"');
    expect(file("compute.tf")).not.toContain("secret_key_ref");
    expect(file("compute.tf")).toMatch(/ignore_changes = \[\s+scaling,\s+.*\.image,\s+.*\.env,/);
    const deploy = workflow(target, { secretNames: ["B", "A"], appEnv: { X: "1,2", Y: "a=b" } });
    expect(deploy).toContain(
      'APP_SECRETS: "A=opscrew_shop_prod_A:latest,B=opscrew_shop_prod_B:latest"',
    );
    expect(deploy).toContain('--set-secrets "$APP_SECRETS"');
    expect(deploy).toContain('APP_SETTINGS: "^@@^X=1,2@@Y=a=b"');
    expect(deploy).toContain('--set-env-vars "$APP_SETTINGS"');
    expect(workflow(target)).toMatch(/--clear-env-vars[\s\S]*--clear-secrets/);
  });

  it("splits the plain settings at a text none of them has", () => {
    expect(workflow(target, { appEnv: { X: "a@@b", Y: "c@" } })).toContain(
      'APP_SETTINGS: "^[@@]^X=a@@b[@@]Y=c@"',
    );
    expect(workflow(target, { appEnv: { X: "c@", Y: "d" } })).toContain('"^[@@]^X=c@[@@]Y=d"');
  });

  it("lets go of what an earlier OpsCrew made, without deleting it", () => {
    const stateResources = [
      'google_secret_manager_secret.app["DATABASE_URL"]',
      'google_secret_manager_secret_iam_member.runtime_accessor["DATABASE_URL"]',
      "google_memorystore_instance.app",
      "google_cloud_run_v2_service.app",
    ];
    const earlier = render(target, { stateResources })("earlier.tf") ?? "";
    expect(earlier.match(/from = .*/g)).toEqual([
      "from = google_secret_manager_secret.app",
      "from = google_secret_manager_secret_iam_member.runtime_accessor",
      "from = google_memorystore_instance.app",
    ]);
    expect(earlier.match(/destroy = false/g)).toHaveLength(3);
    const now = ['google_secret_manager_secret.env["DATABASE_URL"]'];
    expect(render(target, { stateResources: now })("earlier.tf")).toBeUndefined();
  });
});

const python = (() => {
  for (const name of ["python3", "python"]) {
    try {
      execFileSync(name, ["-c", "import sys; sys.exit(sys.version_info < (3, 8))"]);
      return name;
    } catch {}
  }
  return undefined;
})();

describe("the app on a Compute Engine server (#540)", () => {
  const target = onServer(design(["postgres"]).target);

  it("keeps an existing server, whose files its metadata brings", () => {
    const hcl = render(target, { domain: "shop.example.com", containerPort: 8080 })("compute.tf");
    expect(hcl).toContain("ignore_changes = [metadata_startup_script]");
    expect(hcl).toMatch(/opscrew-caddyfile = "shop\.example\.com \{/);
    expect(hcl).toMatch(/opscrew-compose = .*PORT: \\"8080\\"/);
    expect(target.components.edge?.service).toBe("caddy-tls");
  });

  it("gives the app the client's address in X-Real-IP, and no other header that names one", () => {
    const caddyfile = serverCaddyfile({ port: 8080, domain: "shop.example.com" });
    expect(caddyfile).toContain("    header_up X-Real-IP {client_ip}\n");
    for (const name of [
      ...CLIENT_ADDRESS_HEADERS,
      ...UNDERSCORED_ADDRESS_HEADERS,
      ...SITE_HEADERS,
      ...UNDERSCORED_SITE_HEADERS,
    ]) {
      expect(caddyfile).toContain(`\n  request_header -${name}\n`);
    }
    // The metadata and the first start's script hold the same file.
    const hcl = render(target, { domain: "shop.example.com", containerPort: 8080 })("compute.tf");
    expect(hcl?.split("request_header -True-Client-IP")).toHaveLength(3);
  });

  it("lets the deploy sign in to it, and gives it only the secrets' names", () => {
    const iam = render(target)("iam.tf") ?? "";
    expect(iam).toContain('role    = "roles/compute.viewer"');
    expect(iam).toContain('resource "google_service_account_iam_member" "deploy_act_as_runtime"');
    const deploy = workflow(target, { secretNames: ["DATABASE_URL"] });
    expect(deploy).toContain(`APP_SECRETS: '{"DATABASE_URL":"opscrew_shop_prod_DATABASE_URL"}'`);
    expect(deploy).toContain("--tunnel-through-iap");
    expect(() => workflow(target, { secretNames: ["A'; reboot; '"] })).toThrow(/can't name/);
  });

  it("asks the app's own health route there, which can't leave its quotes", () => {
    const deploy = workflow(target, { healthPath: "/up?full=1" });
    expect(deploy).toContain('HEALTH_PATH: "/up?full=1"');
    expect(deploy).toContain(`'$APP_SECRETS' '$HEALTH_PATH'"`);
    expect(workflow(target)).toContain('HEALTH_PATH: "/health"');
    for (const healthPath of ["/a'; reboot; '", "/${{ github.token }}", "no-slash", "/a b"]) {
      expect(() => workflow(target, { healthPath }), healthPath).toThrow(/health route/);
    }
  });

  /** What the new version does each time the deploy asks it: an HTTP status, or no answer. */
  type Answers = readonly (number | "none")[];

  /**
   * Runs the deploy's program on a stand-in server. The new version answers as `answers` says, the
   * last one from then on; with `restarts`, it stops and starts again each time it is looked at.
   */
  function deployOnServer(
    answers: Answers,
    server: {
      previous?: string;
      running?: string;
      restarts?: boolean;
      processes?: ManagedCloudProcesses;
      /** The worker or cron that starts again and again. */
      stops?: string;
      /** The app's web process never runs twice (`app.single`). */
      single?: boolean;
      /** Docker can't start the new version. */
      refuses?: boolean;
      /** Docker also fails each command that has one of these in it. */
      broken?: readonly string[];
      /** Whether an earlier deploy installed what sends the lines, and whether that works. */
      logs?: "sends" | "fails";
      /** The run is cancelled once the workers stopped: nothing reads what the program prints. */
      lost?: boolean;
    } = {},
  ) {
    const { previous, running, restarts = false, processes, stops = "", logs } = server;
    const { single = false, refuses = false, broken = [], lost = false } = server;
    const dir = mkdtempSync(path.join(process.env.OPSCREW_TEST_TMP ?? os.tmpdir(), "gce-"));
    try {
      const home = path.join(dir, "home").replaceAll("\\", "/");
      const log = path.join(dir, "commands.json").replaceAll("\\", "/");
      const value = "a$b\"c'd";
      if (previous !== undefined) {
        mkdirSync(home, { recursive: true });
        writeFileSync(path.join(home, "app.json"), previous);
      }
      if (running !== undefined) {
        mkdirSync(home, { recursive: true });
        writeFileSync(path.join(home, "compose.yml"), "of an earlier OpsCrew");
      }
      if (logs !== undefined) {
        mkdirSync(`${home}-units`, { recursive: true });
        writeFileSync(`${home}-units/opscrew-logs.service`, "of an earlier deploy");
      }
      const harness = `
import base64, http.server, io, json, os, socket, subprocess, sys, threading, time, urllib.request
calls = []
asked = []
replies = ${JSON.stringify(answers)}
looks = [0]
clock = [0.0]
class App(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        status = replies[min(len(asked), len(replies) - 1)]
        # The earlier version, once it is started again, is fine.
        if any("up" in one and "app.json" in " ".join(one) for one in calls): status = 200
        asked.append(self.path)
        if status == "none": return
        self.send_response(status)
        if status == 302: self.send_header("Location", "http://127.0.0.1:1/elsewhere")
        self.end_headers()
    def log_message(self, *_): pass
app = http.server.HTTPServer(("127.0.0.1", 0), App)
threading.Thread(target=app.serve_forever, daemon=True).start()
def urlopen(request, timeout):
    url = request.full_url
    if url.endswith("/token"): body = json.dumps({"access_token": "synthetic"})
    elif "/attributes/" in url: body = 'PORT: "8080" ' + url.rsplit("/", 1)[1]
    else:
        assert request.get_header("Authorization") == "Bearer synthetic"
        assert url.endswith("/projects/acme-1/secrets/opscrew_shop_prod_KEY/versions/latest:access")
        body = json.dumps({"payload": {"data": base64.b64encode(${JSON.stringify(value)}.encode()).decode()}})
    return io.BytesIO(body.encode())
def run(command, **options):
    calls.append(list(command))
    if list(command[:2]) == ["systemctl", "start"] and ${logs === "fails" ? "True" : "False"}:
        raise subprocess.CalledProcessError(1, command)
    text = b""
    if any(one in " ".join(command) for one in ${JSON.stringify(broken)}):
        return subprocess.CompletedProcess(command, 1, "", "")
    if options.get("stderr") == subprocess.STDOUT:
        refused = ${refuses ? "True" : "False"} and "up" in command and any("next.json" in one for one in command)
        return subprocess.CompletedProcess(command, 1 if refused else 0, "", None)
    if options.get("text"):
        text = "active"
        if list(command[:2]) == ["docker", "ps"]: text = "c1 app\\nc2 mailer\\nc3 caddy\\nc4 former\\n"
        elif "inspect" in command and "Config.Image" in " ".join(command): text = ${JSON.stringify(running ?? "")}
        elif "inspect" in command and "StartedAt" in " ".join(command):
            looks[0] += 1
            count = looks[0] if command[-1] == ${JSON.stringify(stops)} else 0
            text = f"true {count}"
        elif "inspect" in command:
            looks[0] += 1
            text = f"{looks[0] if ${restarts ? "True" : "False"} else 0} 172.18.0.2 "
        elif "ps" in command and not os.path.exists(${JSON.stringify(`${home}/next.json`)}): text = ${JSON.stringify(running === undefined ? "" : "old1")}
        elif "ps" in command and command[-1] != "app": text = command[-1]
    return subprocess.CompletedProcess(command, 0, text, "")
urllib.request.urlopen = urlopen
connect = socket.create_connection
def to_app(address, *rest, **options):
    assert address[0] == "172.18.0.2" and address[1] == 8080, address
    return connect(app.server_address)
subprocess.run = run
socket.create_connection = to_app
def sleep(seconds): clock[0] += seconds
time.sleep = sleep
time.monotonic = lambda: clock[0]
program = ${JSON.stringify(deployProgram(processes, single))}.replace("/opt/opscrew-logs", ${JSON.stringify(`${home}-logs`)}).replace("/etc/systemd/system", ${JSON.stringify(`${home}-units`)}).replace("/opt/opscrew", ${JSON.stringify(home)})
if ${lost ? "True" : "False"}:
    def print(*said, **options):
        if any(one[:2] == ["docker", "stop"] for one in calls): raise BrokenPipeError()
        sys.stdout.write(" ".join(said) + "\\n")
sys.argv = ["-", "europe-docker.pkg.dev/acme-1/shop/shop:abc", "acme-1", json.dumps({"KEY": "opscrew_shop_prod_KEY"}), "/up"]
said = ""
try: exec(program)
except SystemExit as stop: said = str(stop)
json.dump([said, calls, asked, clock[0]], open(${JSON.stringify(log)}, "w"))
`;
      const file = path.join(dir, "harness.py");
      writeFileSync(file, harness);
      const printed = execFileSync(python ?? "", [file], { encoding: "utf8" });
      if (logs === "fails") expect(printed).toContain("may be missing in opscrew logs");
      else expect(printed).toBe("");
      const [said, calls, asked, seconds] = JSON.parse(readFileSync(log, "utf8")) as [
        string,
        string[][],
        string[],
        number,
      ];
      const commands = calls.map((command) => command.join(" ").replaceAll(home, "~"));
      expect(`${said}\n${commands.join("\n")}`).not.toContain(value);
      const text = (name: string) =>
        existsSync(path.join(home, name)) ? readFileSync(path.join(home, name), "utf8") : undefined;
      return {
        said,
        commands,
        asked,
        seconds,
        app: text("app.json"),
        compose: text("compose.yml"),
        value,
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const LOGGING = { driver: "json-file", options: { "max-size": "10m", "max-file": "3" } };
  const up = (file: string) =>
    `docker compose -f ~/compose.yml -f ~/${file} up -d --remove-orphans`;

  it.skipIf(python === undefined)("runs the image with the values Secret Manager has", () => {
    const { said, commands, app, compose, value, asked } = deployOnServer([503, 200]);
    expect(said).toBe("");
    // Three good answers of its health route in a row, before anything of the old one goes.
    expect(asked).toEqual(["/up", "/up", "/up", "/up"]);
    expect(JSON.parse(app ?? "")).toEqual({
      services: {
        app: {
          image: "europe-docker.pkg.dev/acme-1/shop/shop:abc",
          environment: { KEY: value.replace("$", "$$$$") },
          logging: LOGGING,
        },
      },
    });
    expect(compose).toBe('PORT: "8080" opscrew-compose');
    expect(commands).toContain("systemctl disable google-startup-scripts.service");
    expect(commands).toContain(up("next.json"));
    expect(commands.at(-1)).toBe("docker image prune -af");
  });

  it.skipIf(python === undefined).each([
    ["never answers", ["none"], false],
    ["answers with an error of its own", [500], false],
    ["answers once and then no more", [200, "none"], false],
    ["stops right after it opened its port, again and again", [200], true],
  ] as const)("puts the earlier version back when the new one %s", (_what, answers, restarts) => {
    const previous = "the earlier version";
    const { said, commands, app, seconds } = deployOnServer(answers, { previous, restarts });
    expect(said).toMatch(
      /didn't answer \/up on port 8080.*The version before it runs again\. If the new version changed the database, that stays\./,
    );
    expect(app).toBe(previous);
    expect(commands.at(-1)).toBe(up("app.json"));
    expect(commands.join("\n")).not.toContain("prune");
    expect(seconds).toBeGreaterThanOrEqual(240);
    expect(seconds).toBeLessThan(260);
  });

  it.skipIf(python === undefined)(
    "puts it back with the settings it had, as a deploy kept it",
    () => {
      const image = "europe-docker.pkg.dev/acme-1/shop/shop:old";
      const kept = { services: { app: { image, environment: { MODE: "live" } } } };
      // After a deploy that worked, the server has compose.yml and app.json, and no next.json.
      const server = { previous: JSON.stringify(kept), running: image };
      const { said, commands, app } = deployOnServer(["none"], server);
      expect(said).toContain("The version before it runs again.");
      expect(JSON.parse(app ?? "")).toEqual(kept);
      expect(commands.at(-1)).toBe(up("app.json"));
    },
  );

  const PROCESSES: ManagedCloudProcesses = {
    services: {
      mailer: { command: ["node", "m.js"], stop_grace_period: "30s" },
      cron: { command: ["supercronic", "/crontab"], configs: ["crontab"] },
    },
    configs: { crontab: { content: '# report\n0 3 * * * echo "a\\b" $$HOME\n' } },
    imageLines: ["ADD supercronic"],
  };

  it.skipIf(python === undefined)(
    "starts the workers and jobs with the app's image and settings, once it answers",
    () => {
      const { said, commands, app, value } = deployOnServer([200], { processes: PROCESSES });
      expect(said).toBe("");
      const given = {
        image: "europe-docker.pkg.dev/acme-1/shop/shop:abc",
        environment: { KEY: value.replace("$", "$$$$") },
      };
      const beside = { ...given, environment: { PORT: "8080", ...given.environment } };
      expect(JSON.parse(app ?? "")).toEqual({
        services: {
          app: { ...given, logging: LOGGING },
          mailer: { ...PROCESSES.services.mailer, ...beside },
          cron: { ...PROCESSES.services.cron, ...beside },
        },
        configs: PROCESSES.configs,
      });
      const web = commands.indexOf(
        "docker compose -f ~/compose.yml -f ~/next.json up -d app caddy",
      );
      expect(web).toBeGreaterThan(0);
      expect(commands.indexOf(up("next.json"))).toBeGreaterThan(web);
      expect(commands.at(-1)).toBe("docker image prune -af");
    },
  );

  it.skipIf(python === undefined)(
    "sends the last lines of what it replaces, once an earlier deploy installed what does",
    () => {
      const last = "systemctl start opscrew-logs.service";
      expect(deployOnServer([200]).commands).not.toContain(last);
      for (const logs of ["sends", "fails"] as const) {
        const { said, commands } = deployOnServer([200], { logs });
        expect(said).toBe("");
        expect(commands.filter((command) => command === last)).toHaveLength(1);
        expect(commands.indexOf(last)).toBeLessThan(commands.indexOf(up("next.json")));
        const both = deployOnServer([200], { logs, processes: PROCESSES }).commands;
        const web = "docker compose -f ~/compose.yml -f ~/next.json up -d app caddy";
        const order = [last, web, last, up("next.json")];
        // The workers and jobs go minutes after the web process, so their lines go once more.
        expect(both.filter((command) => order.includes(command))).toEqual(order);
      }
    },
  );

  it.skipIf(python === undefined).each([
    ["mailer", "The worker mailer"],
    ["cron", "The program that starts the scheduled jobs (cron)"],
  ])("puts the earlier version back when %s doesn't keep running", (stops, what) => {
    const previous = "the earlier version";
    const server = { processes: PROCESSES, previous, stops };
    const { said, commands, app } = deployOnServer([200], server);
    expect(said).toContain(
      `${what} didn't run for 30 seconds with the new version. The version before it runs again.`,
    );
    expect(app).toBe(previous);
    expect(commands.at(-1)).toBe(up("app.json"));
    expect(commands.join("\n")).not.toContain("prune");
  });

  describe("for an app whose web process never runs twice (#623)", () => {
    const web = (file: string) => `docker compose -f ~/compose.yml -f ~/${file} up -d app caddy`;
    const STOP = "docker stop c2 c4";
    /** The commands that stop or start something, in their order. */
    const changes = (commands: readonly string[]) =>
      commands.filter((one) => /^docker stop| up -d/.test(one));
    const server = { processes: PROCESSES, single: true, previous: "the earlier version" };

    it.skipIf(python === undefined)("stops the workers and jobs before the new version", () => {
      const { said, commands } = deployOnServer([200], server);
      expect(said).toBe("");
      expect(changes(commands)).toEqual([STOP, web("next.json"), up("next.json")]);
    });

    it.skipIf(python === undefined).each([false, true])(
      "sends the last lines before it replaces them, and starts the workers either way (output lost: %s)",
      (lost) => {
        const last = "systemctl start opscrew-logs.service";
        const order = [last, STOP, web("next.json"), last, up("next.json")];
        for (const logs of ["sends", "fails"] as const) {
          const { said, commands } = deployOnServer([200], { ...server, logs, lost });
          expect(said).toBe("");
          expect(commands.filter((one) => order.includes(one))).toEqual(order);
          expect(commands.at(-1)).toBe("docker image prune -af");
        }
      },
    );

    it.skipIf(python === undefined).each([
      ["doesn't answer", ["none"], {}, [web("next.json")]],
      ["can't start", [200], { refuses: true }, [web("next.json")]],
      ["has a worker that ends", [200], { stops: "mailer" }, [web("next.json"), up("next.json")]],
    ] as const)(
      "starts them after the earlier version when the new one %s",
      (_what, answers, more, started) => {
        const { said, commands, app } = deployOnServer(answers, { ...server, ...more });
        expect(said).toContain("The version before it runs again.");
        expect(app).toBe("the earlier version");
        expect(changes(commands)).toEqual([
          ...[STOP, ...started],
          ...[STOP, web("app.json"), up("app.json")],
        ]);
      },
    );

    it.skipIf(python === undefined).each(["docker stop", "docker ps"])(
      "doesn't start the new version when %s fails",
      (command) => {
        const { said, commands, app } = deployOnServer([200], { ...server, broken: [command] });
        expect(said).toContain("Docker couldn't stop the workers and scheduled jobs");
        expect(app).toBe("the earlier version");
        expect(commands).not.toContain(web("next.json"));
        expect(commands.at(-1)).toBe(up("app.json"));
      },
    );

    it.skipIf(python === undefined).each([
      [
        "its workers",
        ["app.json up -d --remove-orphans"],
        "runs again, but Docker couldn't start its workers and scheduled jobs. A new deploy starts them.",
      ],
      [
        "it",
        ["app.json up -d app caddy"],
        "didn't start again or doesn't answer, so the app is down until a deploy works. If",
      ],
      [
        "either",
        ["app.json up"],
        "the app is down until a deploy works. Docker couldn't start its workers and scheduled jobs either.",
      ],
    ])("says of the earlier version when Docker can't start %s", (_what, broken, text) => {
      const { said } = deployOnServer([200], { ...server, refuses: true, broken });
      expect(said).toContain(text);
      expect(said).not.toContain("The version before it runs again.");
    });

    it("changes nothing without workers and jobs, or for an app that may run twice", () => {
      expect(deployProgram(undefined, true)).toBe(deployProgram());
      expect(deployProgram(PROCESSES)).not.toContain("stop_processes");
      const text = workflow(target, { processes: PROCESSES, stopGraceSeconds: 30 });
      expect(text).toContain("stop_processes()");
      expect(workflow(target, { stopGraceSeconds: 30 })).toBe(workflow(target));
    });
  });

  it("adds what runs the jobs to the image, and nothing on Cloud Run or without them", () => {
    const image = "- <<EOF\n          FROM $IMAGE_TAG\n          ADD supercronic\n          EOF";
    const web = design(["postgres"]).target;
    expect(workflow(target, { processes: PROCESSES })).toContain(image);
    expect(workflow(target)).not.toMatch(/PROCESSES|<<EOF/);
    expect(workflow(web, { processes: PROCESSES })).toBe(workflow(web));
  });

  it.skipIf(python === undefined)("says when there is no version to go back to", () => {
    const first = deployOnServer(["none"]);
    expect(first.said).toContain("No version ran before it.");
    expect(first.app).toBeUndefined();
    // The sample app of a new server is none.
    const sample = "us-docker.pkg.dev/cloudrun/container/hello";
    expect(deployOnServer(["none"], { running: sample }).said).toContain("No version ran before");
  });

  it.skipIf(python === undefined)("counts a redirect or a refusal, and follows neither", () => {
    expect(deployOnServer([302, 401, 404]).said).toBe("");
  });

  it.skipIf(python === undefined)("goes back to the version OpsCrew 0.2.17 ran there", () => {
    const running = "europe-docker.pkg.dev/acme-1/shop/shop:old";
    const { said, commands, app } = deployOnServer(["none"], { running });
    expect(said).toContain("The version before it runs again.");
    expect(JSON.parse(app ?? "")).toEqual({ services: { app: { image: running } } });
    expect(commands.at(-1)).toBe(up("app.json"));
  });
});

describe("Google Cloud's connector for the app's values (#540)", () => {
  type Answer = { status?: number; body?: unknown };
  function connect(answer: (method: string, url: string, body: string) => Answer) {
    const literals: string[] = [];
    const asked: { method: string; url: string; body: string }[] = [];
    const fetch: FetchLike = async (input, init) => {
      const [method, url, body] = [init?.method ?? "GET", String(input), String(init?.body ?? "")];
      asked.push({ method, url, body });
      const { status = 200, body: json = {} } = answer(method, url, body);
      return new Response(JSON.stringify(json), { status });
    };
    const connector = createGcpConnector({
      fetch,
      env: { GOOGLE_CLOUD_PROJECT: "acme-123", GOOGLE_OAUTH_ACCESS_TOKEN: "ya29.test" },
      redactor: {
        addLiteral: (value) => void literals.push(value),
        redact: (text) => literals.reduce((all, one) => all.replaceAll(one, "[REDACTED]"), text),
        redactDeep: (value) => value,
      },
      sleep: async () => undefined,
      maxPollAttempts: 3,
    });
    return { connector, asked, literals };
  }
  const app = { region: "us-central1", appName: "shop", environment: "prod" };

  it("says which of the app's variables have a value", async () => {
    const { connector } = connect((_method, url) =>
      url.includes("_A/versions/latest")
        ? { body: { state: "ENABLED" } }
        : url.includes("_B/")
          ? { body: { state: "DISABLED" } }
          : { status: 404 },
    );
    expect(await connector.storedSecrets?.({ ...app, names: ["A", "B", "C"] })).toEqual(["A"]);
    const denied = connect(() => ({ status: 403 })).connector;
    await expect(denied.storedSecrets?.({ ...app, names: ["A"] })).rejects.toThrow(/HTTP 403/);
  });

  it("says which permission is missing, and where to add it", async () => {
    const refusal = (message: string) =>
      connect(() => ({ status: 403, body: { error: { status: "PERMISSION_DENIED", message } } }));
    const where = { ...app, computeKind: "cloud-run", settings: {}, former: {} };
    const denied = refusal("Permission 'run.services.get' denied on resource");
    await expect(denied.connector.runningVariables?.(where)).rejects.toMatchObject({
      message: expect.stringMatching(/HTTP 403/),
      hint: expect.stringMatching(/run\.services\.get.*IAM.*acme-123/),
    });
    const off = refusal(
      "Cloud Run Admin API has not been used in project 1 before or it is disabled",
    );
    await expect(off.connector.runningVariables?.(where)).rejects.not.toMatchObject({
      hint: expect.stringContaining("run.services.get"),
    });
  });

  it("reads what the user set on the service, and says the names of the rest", async () => {
    // As `gcloud run services update --update-env-vars` and the console leave it.
    const env = [
      { name: "DATABASE_URL", value: PASSWORD },
      { name: "MAIL_KEY", value: "not-asked-for" },
      { name: "EMPTY", value: "" },
      { name: "MINE", valueSource: { secretKeyRef: { secret: "mine", version: "latest" } } },
      {
        name: "KEY",
        valueSource: { secretKeyRef: { secret: "opscrew_shop_prod_KEY", version: "latest" } },
      },
    ];
    const stored: Record<string, string> = {
      opscrew_shop_prod_MAIL_KEY: "another-one",
      opscrew_shop_prod_MINE: "of-mine",
      mine: "of-mine",
    };
    const { connector, literals } = connect((_method, url) => {
      if (url.includes("run.googleapis.com"))
        return { body: { template: { containers: [{ env }] } } };
      const value = stored[/secrets\/([^/]+)\//.exec(url)?.[1] ?? ""];
      if (value === undefined) return { status: 404 };
      return url.endsWith(":access")
        ? { body: { payload: { data: Buffer.from(value).toString("base64") } } }
        : { body: { state: "ENABLED" } };
    });
    expect(await connector.earlierSecrets?.({ ...app, names: ["EMPTY", "DATABASE_URL"] })).toEqual([
      { name: "DATABASE_URL", value: PASSWORD },
    ]);
    expect(literals).toContain(PASSWORD);
    expect(await connector.readSecret?.({ region: "us-central1", name: "mine" })).toBe("of-mine");
    expect(literals).toContain("of-mine");
    expect(await connector.readSecret?.({ region: "us-central1", name: "none" })).toBeUndefined();
    const running = { ...app, computeKind: "cloud-run", settings: {}, former: {} };
    // Neither an empty one, nor one that reads where OpsCrew keeps it now.
    expect(await connector.runningVariables?.(running)).toEqual([
      { name: "DATABASE_URL", state: "only-there" },
      { name: "MAIL_KEY", state: "differs" },
      { name: "MINE", state: "stored" },
    ]);
    expect(literals).toEqual(expect.arrayContaining(["another-one", "not-asked-for"]));
    const settings = { MAIL_KEY: "not-asked-for", MINE: "x" };
    const former = { DATABASE_URL: ["a", PASSWORD] };
    expect(await connector.runningVariables?.({ ...running, settings, former })).toEqual([
      { name: "DATABASE_URL", state: "former" },
      { name: "MINE", state: "differs" },
    ]);
    // The state says that it runs: the wrong region or project, say.
    const none = connect(() => ({ status: 404 })).connector;
    expect(await none.runningVariables?.(running)).toBeUndefined();
  });

  it("makes a server only after what tells it from an earlier OpsCrew's", () => {
    const { target } = design(["postgres"]);
    expect(render(onServer(target))("compute.tf")).toContain(
      "depends_on = [google_project_iam_member.deploy_reads_project]",
    );
  });

  it("reads what the running app still has under an earlier name, and hides it", async () => {
    const ref = (name: string, secret: string) => ({
      name,
      valueSource: { secretKeyRef: { secret, version: "latest" } },
    });
    const env = [
      { name: "PLAIN", value: "x" },
      ref("DATABASE_URL", "projects/1/secrets/DATABASE_URL"),
      ref("KEY", "opscrew_shop_prod_KEY"),
      ref("EMPTY", "EMPTY"),
      ref("OTHER", "OTHER"),
    ];
    const { connector, asked, literals } = connect((_method, url) =>
      url.includes("run.googleapis.com")
        ? { body: { template: { containers: [{ env }] } } }
        : url.endsWith("/secrets/DATABASE_URL/versions/latest:access")
          ? { body: { payload: { data: Buffer.from(PASSWORD).toString("base64") } } }
          : { status: 404 },
    );
    const names = ["PLAIN", "DATABASE_URL", "KEY", "EMPTY"];
    expect(await connector.earlierSecrets?.({ ...app, names })).toEqual([
      { name: "PLAIN", value: "x" },
      { name: "DATABASE_URL", value: PASSWORD },
    ]);
    expect(literals).toContain(PASSWORD);
    expect(asked.some(({ url }) => url.includes("OTHER"))).toBe(false);
    const none = connect(() => ({ status: 404 })).connector;
    expect(await none.earlierSecrets?.({ ...app, names })).toEqual([]);
  });

  const change = {
    region: "us-central1",
    instance: "shop-db",
    user: "opscrew",
    password: PASSWORD,
  };

  it("makes the database's user once, then changes its password, and waits for each", async () => {
    let items: unknown[] = [{ name: "run-shop@acme.iam", type: "CLOUD_IAM_SERVICE_ACCOUNT" }];
    let busy = 1;
    const { connector, asked } = connect((method, url) => {
      if (url.includes("/operations/")) return { body: { status: "DONE" } };
      if (method === "GET") return { body: { items } };
      if (busy-- > 0) return { status: 409 };
      return { body: { name: "op-1" } };
    });
    await connector.setDatabasePassword?.(change);
    expect(asked.map(({ method }) => method)).toEqual(["GET", "POST", "POST", "GET"]);
    items = [{ name: "opscrew", host: "%" }];
    asked.length = 0;
    await connector.setDatabasePassword?.(change);
    expect(asked[1]).toMatchObject({
      method: "PUT",
      url: expect.stringMatching(/\/instances\/shop-db\/users\?name=opscrew&host=%25$/),
      body: JSON.stringify({ name: "opscrew", password: PASSWORD }),
    });
  });

  it("stops without the password in its error", async () => {
    const failing = connect((method, url) =>
      url.includes("/operations/")
        ? { body: { status: "DONE", error: { message: `bad ${PASSWORD}` } } }
        : method === "GET"
          ? {}
          : { body: { name: "op-1" } },
    ).connector;
    const error = await failing.setDatabasePassword?.(change).catch((e: Error) => e.message);
    expect(error).toMatch(/didn't set the password of opscrew/);
    expect(error).not.toContain(PASSWORD);
    const endless = connect((method) => (method === "GET" ? {} : { body: { name: "op" } }));
    await expect(endless.connector.setDatabasePassword?.(change)).rejects.toThrow(/in time/);
  });
});
