import type { FetchLike } from "@opscrew/contracts";
import type { AzureTarget } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { DATA_TASK } from "./__fixtures__/data-task";
import { AZURE_MANAGED_PROVIDER, applyAzureOverrides, createAzureConnector } from "./index";

const target = (sets: string[], services = [{ kind: "postgres", evidence: ["pg"] }]) =>
  AZURE_MANAGED_PROVIDER.applyOverrides?.({
    target: AZURE_MANAGED_PROVIDER.designTarget?.({
      facts: { appKind: "fullstack", services },
      requirements: { region: "us-east", dnsProvider: "none" },
      preset: "lean",
    }).target,
    setFlags: sets,
  }).target;

const IMAGE = `docker.io/library/node@sha256:${"c".repeat(64)}`;

const render = (design: unknown, dataTask?: typeof DATA_TASK, filesImage?: string) =>
  new Map(
    AZURE_MANAGED_PROVIDER.renderHcl?.({
      appName: "shop",
      environment: "prod",
      target: design,
      githubRepo: "acme/shop",
      containerPort: 8080,
      ...(dataTask === undefined ? {} : { dataTask }),
      ...(filesImage === undefined ? {} : { filesImage }),
    }).map(({ path, content }) => [path, content]),
  );

/** The names of the files that the data task adds or changes. */
const changed = (design: unknown) => {
  const without = render(design);
  return [...render(design, DATA_TASK)]
    .filter(([name, content]) => without.get(name) !== content)
    .map(([name]) => name)
    .sort();
};

/** The resource or output `header` of `hcl`, whole. */
const block = (hcl: string, header: string) => {
  const from = hcl.indexOf(`${header} {`);
  expect(from, header).toBeGreaterThanOrEqual(0);
  return hcl.slice(from, hcl.indexOf("\n}\n", from));
};

const OWN = "network.dataSubnetCidr=10.42.14.0/27";

describe("the data task's infrastructure on Azure (feature 104)", () => {
  it("changes nothing for an app without a database of OpsCrew's", () => {
    for (const compute of ["container-apps", "app-service", "vm-compose"]) {
      expect(changed(target([`compute=${compute}`, OWN], []))).toEqual([]);
    }
  });

  it("is one job in the app's own environment on Container Apps", () => {
    const design = target(["compute=container-apps"]);
    expect(changed(design)).toEqual(["data-task.sh", "data-task.tf"]);
    const files = render(design, DATA_TASK);
    expect(files.get("data-task.sh")).toBe(DATA_TASK.script);
    const hcl = files.get("data-task.tf") ?? "";
    const job = block(hcl, 'resource "azurerm_container_app_job" "data_task"');
    expect(job).toContain("azurerm_container_app_environment.app.id");
    expect(job).toContain(DATA_TASK.image);
    expect(job).toMatch(/replica_retry_limit\s+= 0/);
    expect(hcl).not.toContain('"azurerm_container_app_environment"');
  });

  it.each(["app-service", "vm-compose"])(
    "needs an environment of its own on %s, which costs money, so it is asked for",
    (compute) => {
      expect(changed(target([`compute=${compute}`]))).toEqual([]);
      const design = target([`compute=${compute}`, OWN]);
      expect(changed(design)).toEqual([
        "data-task.sh",
        "data-task.tf",
        "network.tf",
        "variables.tf",
        "versions.tf",
      ]);
      const files = render(design, DATA_TASK);
      const hcl = files.get("data-task.tf") ?? "";
      const environment = block(hcl, 'resource "azurerm_container_app_environment" "data_task"');
      expect(environment).toMatch(/internal_load_balancer_enabled = true/);
      expect(environment).toContain("azurerm_subnet.data_task.id");
      expect(files.get("network.tf")).toContain('"snet-data"');
      expect(files.get("versions.tf")).toContain('"Microsoft.App"');
      const price = (one: unknown) =>
        (one as AzureTarget).components.network?.monthlyCostUsd ?? Number.NaN;
      expect(price(design) - price(target([`compute=${compute}`]))).toBeCloseTo(21.9);
      // On Container Apps it isn't needed any more.
      const moved = applyAzureOverrides(design as AzureTarget, ["compute=container-apps"]).target;
      expect(price(moved)).toBe(0);
      expect(moved.components.network?.config).not.toHaveProperty("dataSubnetCidr");
    },
  );

  it("checks its range in a network that is there already", () => {
    const vnet =
      "/subscriptions/00000000-0000-4000-8000-000000000001/resourceGroups/rg-net/providers/Microsoft.Network/virtualNetworks/core";
    const files = render(
      target([
        "compute=app-service",
        `pins.existingVnetId=${vnet}`,
        "network.dataSubnetCidr=10.1.14.0/28",
      ]),
      DATA_TASK,
    );
    expect(files.get("variables.tf")).toContain('default     = "10.1.14.0/28"');
    const network = files.get("network.tf") ?? "";
    expect(network).toContain('"snet-data-shop-prod"');
    expect(network).toContain(
      "network.dataSubnetCidr (${var.data_subnet_cidr}) is too small: Container Apps needs a /27",
    );
  });

  it("reads one login, by reference and never as a value", () => {
    const files = render(target(["compute=container-apps"]), DATA_TASK);
    const hcl = files.get("data-task.tf") ?? "";
    expect(hcl.match(/scope\s+= .*/g)).toEqual([
      "scope                = azurerm_key_vault.data_task.id",
      "scope                = azurerm_key_vault.data_task.id",
    ]);
    const login = block(hcl, 'resource "azurerm_role_assignment" "data_task_login"');
    expect(login).toContain('"Key Vault Secrets User"');
    expect(login).toContain("azurerm_user_assigned_identity.data_task.principal_id");
    // The reference comes with a run, and a plan between two runs leaves it.
    expect(hcl).not.toContain("DATA_PASSWORD");
    expect(hcl).toContain("ignore_changes = [secret, template[0].container[0].env]");
    // The deploy's role on the app's resource group has nothing of jobs.
    expect([...files.values()].join("\n")).not.toMatch(/Container Apps Jobs|"Contributor"/);
  });

  it("reads the app's registry, for the copy of a move, where the app has one", () => {
    const hcl = (compute: string) =>
      render(target([`compute=${compute}`, OWN]), DATA_TASK, IMAGE).get("data-task.tf") ?? "";
    const own = hcl("container-apps");
    const role = block(own, 'resource "azurerm_role_assignment" "data_task_registry"');
    expect(role).toContain("azurerm_container_registry.app.id");
    expect(role).toContain('"AcrPull"');
    expect(role).toContain("azurerm_user_assigned_identity.data_task.principal_id");
    const output = block(own, 'output "data_task"');
    expect(output).toContain("azurerm_container_registry.app.login_server");
    expect(output).toContain(IMAGE);
    // No move goes to the others, and one from there needs no right of the task's.
    const other = hcl("app-service");
    expect(other).not.toContain("AcrPull");
    expect(block(other, 'output "data_task"')).toContain(
      "azurerm_container_registry.app.login_server",
    );
  });
});

const JOB =
  "/subscriptions/00000000-0000-4000-8000-000000000001/resourceGroups/rg-opscrew-shop-prod/providers/Microsoft.App/jobs/opscrew-shop-prod-data";
const VAULT = "https://kd-shop-prod-0a1b2c3d.vault.azure.net";
const PLACE = {
  job: JOB,
  identity: "/subscriptions/x/id-opscrew-data-shop-prod",
  vault: `${VAULT}/`,
  workspace: "00000000-0000-4000-8000-00000000000a",
};
const RUN = "opscrew-shop-prod-data-x7k2p";
const execution = (status: string, job = "copy", run = "snap-1", name = RUN) => ({
  name,
  properties: {
    status,
    template: {
      containers: [
        {
          env: [
            { name: "DATA_JOB", value: job },
            { name: "DATA_RUN", value: run },
          ],
        },
      ],
    },
  },
});

type Call = { method: string; url: URL; token: string; body: Record<string, unknown> };

/** Azure with one data task, whose execution answers `states` one after another. */
function cloud(input: {
  states: string[];
  /** What Log Analytics has, for each time it is asked. */
  logs?: (string[] | undefined)[];
  there?: unknown[];
  /** The job that its own run has; a copy by default. */
  job?: string;
  answers?: (call: Call) => Response | undefined;
}) {
  const password = `made-${Math.random().toString(36).slice(2)}`;
  const calls: Call[] = [];
  const warnings: string[] = [];
  const literals: string[] = [];
  const versions: { id: string; enabled: boolean }[] = [];
  let [state, asked, started] = [0, 0, false];
  let properties: Record<string, unknown> = {
    configuration: { triggerType: "Manual", replicaTimeout: 86400 },
    template: { containers: [{ name: "data", image: "x", args: ["-c", "script"] }] },
  };
  const seen: Record<string, unknown>[] = [];
  const answer = ({ method, url, body }: Call): Response | undefined => {
    const ok = (json: unknown, status = 200, headers = {}) =>
      new Response(JSON.stringify(json), { status, headers });
    const { pathname: path } = url;
    if (path === JOB && method === "GET") return ok({ id: JOB, properties });
    if (path === JOB) {
      properties = { ...properties, ...(body.properties as object) };
      seen.push(properties);
      return new Response(null, {
        status: 202,
        headers: { "azure-asyncoperation": "https://management.azure.com/operations/1" },
      });
    }
    if (path === "/operations/1") return ok({ status: "Succeeded" });
    if (path === `${JOB}/start`) {
      started = true;
      return ok({ name: RUN, id: `${JOB}/executions/${RUN}` });
    }
    if (path === `${JOB}/executions`) {
      const own = execution(
        input.states[Math.min(state, input.states.length - 1)] ?? "Running",
        input.job,
      );
      if (started) state++;
      return ok({ value: [...(input.there ?? []), ...(started ? [own] : [])] });
    }
    if (path === "/secrets/database-password" && method === "PUT") {
      const id = `${VAULT}/secrets/database-password/v${versions.length + 1}`;
      versions.push({ id, enabled: true });
      return ok({ id, value: body.value });
    }
    if (path === "/secrets/database-password/versions") {
      return ok({ value: versions.map(({ id, enabled }) => ({ id, attributes: { enabled } })) });
    }
    const version = versions.find(({ id }) => id === `${VAULT}${path}`);
    if (version !== undefined && method === "PATCH") {
      version.enabled = (body.attributes as { enabled: boolean }).enabled;
      return ok({});
    }
    if (url.hostname === "api.loganalytics.io") {
      const lines = input.logs?.[Math.min(asked++, input.logs.length - 1)];
      return lines === undefined
        ? ok({ error: { code: "BadArgumentError" } }, 400)
        : ok({ tables: [{ columns: [{ name: "Log_s" }], rows: lines.map((one) => [one]) }] });
    }
    return undefined;
  };
  const fetch: FetchLike = async (url, init) => {
    const call = {
      method: String(init?.method),
      url: new URL(String(url)),
      token: String(new Headers(init?.headers).get("authorization")),
      body: String(init?.body ?? "").startsWith("{") ? JSON.parse(String(init?.body)) : {},
    };
    calls.push(call);
    return input.answers?.(call) ?? answer(call) ?? new Response("{}", { status: 404 });
  };
  const connector = createAzureConnector({
    fetch,
    env: {
      AZURE_SUBSCRIPTION_ID: "00000000-0000-4000-8000-000000000001",
      AZURE_ACCESS_TOKEN: "arm",
      AZURE_KEY_VAULT_ACCESS_TOKEN: "vault",
      AZURE_LOG_ANALYTICS_ACCESS_TOKEN: "logs",
    },
    redactor: {
      addLiteral: (value) => literals.push(value),
      redact: (text) => literals.reduce((all, one) => all.replaceAll(one, "[hidden]"), text),
      redactDeep: (value) => value,
    },
    sleep: async () => {},
    warn: (message) => warnings.push(message),
  });
  const run = (extra: Record<string, unknown> = {}) =>
    connector.runDataTask?.({
      region: "eastus2",
      appName: "shop",
      environment: "prod",
      task: PLACE,
      run: "snap-1",
      variables: { DATA_JOB: "copy", DATA_HOST: "db.internal" },
      password,
      ...extra,
    });
  const did = (method: string, part: string) =>
    calls.filter((one) => one.method === method && one.url.pathname.endsWith(part));
  return { run, calls, did, warnings, password, versions, seen };
}

const SAID = ["opscrew-data start job=copy", "opscrew-data done job=copy"];

describe("a run of the data task on Azure (feature 104)", () => {
  it("starts it, waits for it and reads what it printed, also when that comes late", async () => {
    const azure = cloud({
      states: ["Processing", "Running", "Succeeded"],
      logs: [undefined, [], [], SAID.slice(0, 1), SAID],
    });
    expect(await azure.run()).toEqual({ lines: SAID });
    expect(azure.did("POST", "/start")).toHaveLength(1);
    expect(azure.did("POST", "/start")[0]?.body).toEqual({});
    const query = String(azure.did("POST", "/query")[0]?.body.query);
    expect(query).toContain(`ContainerGroupName_s startswith "${RUN}"`);
    // The job has the run's settings beside its own, and none after it.
    const [during, after] = azure.seen;
    expect(during).toEqual({
      configuration: {
        triggerType: "Manual",
        replicaTimeout: 86400,
        secrets: [
          {
            name: "database-password",
            keyVaultUrl: `${VAULT}/secrets/database-password/v1`,
            identity: PLACE.identity,
          },
        ],
      },
      template: {
        containers: [
          {
            name: "data",
            image: "x",
            args: ["-c", "script"],
            env: [
              { name: "DATA_JOB", value: "copy" },
              { name: "DATA_HOST", value: "db.internal" },
              { name: "DATA_RUN", value: "snap-1" },
              { name: "DATA_PASSWORD", secretRef: "database-password" },
            ],
          },
        ],
      },
    });
    expect(after).toMatchObject({
      configuration: { triggerType: "Manual", secrets: [] },
      template: { containers: [{ args: ["-c", "script"], env: [] }] },
    });
  });

  it("has the login in its Key Vault only for the run, and nowhere else", async () => {
    const azure = cloud({ states: ["Succeeded"], logs: [SAID] });
    await azure.run();
    const holds = azure.calls.filter(({ body }) => JSON.stringify(body).includes(azure.password));
    expect(holds.map(({ method, url, token }) => [method, url.hostname, token])).toEqual([
      ["PUT", new URL(VAULT).hostname, "Bearer vault"],
    ]);
    expect(azure.versions.map(({ enabled }) => enabled)).toEqual([false]);
  });

  it("turns the login off as soon as the task says that it runs", async () => {
    const azure = cloud({
      states: ["Processing", "Processing", "Running", "Running", "Succeeded"],
      logs: [[], SAID.slice(0, 1), SAID],
    });
    await azure.run();
    const order = azure.calls.map(({ method, url }) => `${method} ${url.pathname}`);
    const at = order.findIndex((one) => one.startsWith("PATCH /secrets/"));
    const ended = order.findLastIndex((one) => one.endsWith("/executions"));
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThan(ended);
    // The job keeps its settings while it runs.
    expect(order.lastIndexOf(`PATCH ${JOB}`)).toBeGreaterThan(ended);
  });

  it("stops what it started when another command's settings were in the job", async () => {
    let started = false;
    const theirs = execution("Running", "check", "drill-9");
    const azure = cloud({
      states: [],
      logs: [SAID],
      answers: ({ url }) => {
        if (url.pathname.endsWith("/start")) started = true;
        if (url.pathname.endsWith("/stop")) return new Response("{}");
        return url.pathname.endsWith("/executions")
          ? new Response(JSON.stringify({ value: started ? [theirs] : [] }))
          : undefined;
      },
    });
    await expect(azure.run()).rejects.toMatchObject({
      message: expect.stringContaining("Another command started the data task at the same moment"),
      hint: expect.stringContaining("run this command again"),
    });
    expect(azure.did("POST", `/executions/${RUN}/stop`)).toHaveLength(1);
    // Its own login goes; the job's settings are the other's.
    expect(azure.versions.map(({ enabled }) => enabled)).toEqual([false]);
    expect(azure.did("PATCH", JOB)).toHaveLength(1);
  });

  it("doesn't wait two hours for a run that Azure no longer shows", async () => {
    let lists = 0;
    const azure = cloud({
      states: ["Running"],
      answers: ({ url }) =>
        url.pathname.endsWith("/executions") && ++lists > 3
          ? new Response(JSON.stringify({ value: [] }))
          : undefined,
    });
    await expect(azure.run()).rejects.toThrow("Azure no longer shows the run of the data task");
    expect(lists).toBeLessThan(15);
  });

  it("goes on with the same run, and starts none beside another", async () => {
    const answers = [execution("Running"), execution("Succeeded")];
    const same = cloud({
      states: [],
      logs: [SAID],
      answers: ({ url }) =>
        url.pathname.endsWith("/executions")
          ? new Response(JSON.stringify({ value: [answers.shift()] }))
          : undefined,
    });
    expect((await same.run())?.lines).toEqual(SAID);
    expect(same.did("POST", "/start")).toEqual([]);
    const other = cloud({ states: [], there: [execution("Running", "copy", "snap-2", "other")] });
    await expect(other.run()).rejects.toThrow("still runs at Azure, so nothing was started");
    // The other one's login stays for it.
    expect(other.calls).toHaveLength(1);
    const again = cloud({
      states: ["Succeeded"],
      logs: [SAID],
      there: [execution("Failed", "copy", "snap-1", "earlier")],
    });
    await again.run();
    expect(again.did("POST", "/start")).toHaveLength(1);
  });

  it("says why a job failed or never started, without the password", async () => {
    const line = "opscrew-data failed job=copy step=load reason=error";
    const failed = cloud({ states: ["Failed"], logs: [[line]] });
    expect(await failed.run()).toEqual({ lines: [line], stopped: "it failed at Azure" });
    const never = cloud({ states: ["Failed"], logs: [[]] });
    expect((await never.run())?.lines).toEqual([]);
    const refused: ReturnType<typeof cloud> = cloud({
      states: [],
      answers: ({ url }) =>
        url.pathname.endsWith("/start")
          ? new Response(
              `not authorization to perform action 'Microsoft.App/jobs/start/action' ${refused.password}`,
              { status: 403 },
            )
          : undefined,
    });
    await expect(refused.run()).rejects.toMatchObject({
      message: expect.stringMatching(/didn't start the data task \(HTTP 403\): .*\[hidden\]/),
      hint: expect.stringContaining("Microsoft.App/jobs/start/action"),
    });
    expect(refused.versions.map(({ enabled }) => enabled)).toEqual([false]);
  });

  it("says so when the login still works in the Key Vault", async () => {
    const azure = cloud({
      states: ["Succeeded"],
      logs: [SAID],
      answers: ({ method, url }) =>
        method === "PATCH" && url.hostname.startsWith("kd-")
          ? new Response("{}", { status: 403 })
          : undefined,
    });
    expect(await azure.run()).toEqual({ lines: SAID });
    expect(azure.warnings).toEqual([expect.stringContaining("kd-shop-prod-0a1b2c3d")]);
    expect(azure.warnings[0]).not.toContain(azure.password);
    // The job's reference goes all the same, and the other way round.
    expect(azure.seen.at(-1)).toMatchObject({ configuration: { secrets: [] } });
    let patches = 0;
    const stays = cloud({
      states: ["Succeeded"],
      logs: [SAID],
      answers: ({ method, url }) =>
        method === "PATCH" && url.pathname === JOB && patches++ > 0
          ? new Response("{}", { status: 500 })
          : undefined,
    });
    expect(await stays.run()).toEqual({ lines: SAID });
    expect(stays.versions.map(({ enabled }) => enabled)).toEqual([false]);
    expect(stays.warnings).toEqual([expect.stringContaining("opscrew-shop-prod-data")]);
  });

  it("outlasts a lost answer, and stops waiting while the job goes on", async () => {
    let lost = 0;
    const one = cloud({
      states: ["Succeeded"],
      logs: [SAID],
      answers: ({ url }) =>
        url.pathname.endsWith("/executions") && lost++ > 0 && lost < 5
          ? new Response("", { status: 503 })
          : undefined,
    });
    expect((await one.run())?.lines).toEqual(SAID);
    const long = cloud({ states: ["Running"] });
    await expect(long.run()).rejects.toThrow("The data task still runs at Azure");
    expect(long.did("GET", "/executions")).toHaveLength(482);
  });

  it("only looks when it is asked to, and refuses beside another run", async () => {
    const free = cloud({ states: [] });
    expect(await free.run({ lookOnly: true })).toEqual({ lines: [] });
    expect(free.calls.map(({ method }) => method)).toEqual(["GET"]);
    const busy = cloud({ states: [], there: [execution("Running", "copy", "snap-2", "other")] });
    await expect(busy.run({ lookOnly: true })).rejects.toThrow("still runs at Azure");
  });

  it("waits no longer once it is stopped, and takes the login back", async () => {
    const azure = cloud({ states: ["Running"] });
    await expect(azure.run({ stop: AbortSignal.abort() })).rejects.toThrow("stopped waiting");
    expect(azure.versions.length).toBeGreaterThan(0);
    expect(azure.versions.every(({ enabled }) => !enabled)).toBe(true);
  });

  /** A load of the file that a move sent, whose key is `key` in the Key Vault. */
  const LOAD = {
    task: { ...PLACE, registry: "crshopprod0a1b2c3d.azurecr.io", fetch_image: "node@sha256:0" },
    variables: { DATA_JOB: "load", DATA_FILE: "move-trial.dump", DATA_SHA256: "0".repeat(64) },
  };
  const keys =
    (...versions: { id: string; attributes: Record<string, unknown> }[]) =>
    ({ url }: Call) =>
      url.pathname === "/secrets/dump-key/versions"
        ? new Response(JSON.stringify({ value: versions }))
        : undefined;

  it("brings a load's file in a container before the database's, for that run alone", async () => {
    const key = (n: number) => `${VAULT}/secrets/dump-key/v${n}`;
    const azure = cloud({
      states: ["Succeeded"],
      job: "load",
      logs: [["opscrew-data start job=load", "opscrew-data done job=load"]],
      answers: keys(
        { id: key(1), attributes: { enabled: false, created: 3 } },
        { id: key(3), attributes: { enabled: true, created: 2 } },
        { id: key(2), attributes: { enabled: true, created: 1 } },
      ),
    });
    await azure.run(LOAD);
    const [during, after] = azure.seen as {
      configuration: { secrets: unknown[] };
      template: Record<string, Record<string, unknown>[]>;
    }[];
    expect(during?.configuration.secrets).toEqual([
      expect.objectContaining({ name: "database-password" }),
      { name: "dump-key", keyVaultUrl: key(3), identity: PLACE.identity },
    ]);
    const mounts = [{ volumeName: "dump", mountPath: "/data" }];
    const [brings] = during?.template.initContainers ?? [];
    expect(brings).toMatchObject({ image: "node@sha256:0", volumeMounts: mounts });
    expect(brings?.env).toEqual(
      expect.arrayContaining([
        { name: "DUMP_REGISTRY", value: "https://crshopprod0a1b2c3d.azurecr.io" },
        { name: "DATA_FILE", value: "move-trial.dump" },
        { name: "DUMP_KEY", secretRef: "dump-key" },
      ]),
    );
    // What talks to the internet doesn't have the database's login, and the other not the key.
    expect(JSON.stringify(brings?.env)).not.toContain("database-password");
    expect(JSON.stringify(during?.template.containers)).not.toContain("dump-key");
    expect(during?.template.volumes).toEqual([{ name: "dump", storageType: "EmptyDir" }]);
    expect(during?.template.containers?.[0]).toMatchObject({
      resources: { cpu: 2, memory: "4Gi" },
      volumeMounts: mounts,
    });
    expect(after).toMatchObject({
      configuration: { secrets: [] },
      template: {
        initContainers: [],
        volumes: [],
        containers: [{ env: [], volumeMounts: [], resources: { cpu: 1, memory: "2Gi" } }],
      },
    });
  });

  it("starts no load whose file or registry isn't there", async () => {
    const azure = cloud({ states: [], answers: keys() });
    await expect(azure.run(LOAD)).rejects.toMatchObject({
      message: expect.stringContaining("no longer at Azure"),
      hint: expect.stringContaining("sends the copy again"),
    });
    await expect(azure.run({ ...LOAD, task: PLACE })).rejects.toThrow("no container registry");
    expect(azure.did("POST", "/start")).toEqual([]);
  });

  /** A dump for a move away from Azure, with a registry and a Key Vault that keep what they get. */
  function dumping(input: Partial<Parameters<typeof cloud>[0]> = {}) {
    const kept = new Map<string, string>();
    const off: string[] = [];
    const azure = cloud({
      states: ["Succeeded"],
      job: "dump",
      logs: [["opscrew-data start job=dump", "opscrew-data done job=dump"]],
      ...input,
      answers: (call) => {
        const { method, url, body } = call;
        const own = input.answers?.(call);
        if (own !== undefined) return own;
        const json = (value: unknown) => new Response(JSON.stringify(value));
        if (url.pathname === "/oauth2/exchange") return json({ refresh_token: "refresh" });
        if (url.pathname === "/oauth2/token") return json({ access_token: "may push" });
        const [, , name = "", version] = url.pathname.split("/");
        if (!["dump-key", "dump-sign-in"].includes(name)) return undefined;
        if (method === "PUT") {
          kept.set(name, String(body.value));
          return json({ id: `${VAULT}/secrets/${name}/v1` });
        }
        if (method === "PATCH") off.push(name);
        return version === "versions"
          ? json({
              value: kept.has(name)
                ? [{ id: `${VAULT}/secrets/${name}/v1`, attributes: { enabled: true } }]
                : [],
            })
          : json({});
      },
    });
    const run = () =>
      azure.run({
        task: LOAD.task,
        run: "snap-1",
        variables: { DATA_JOB: "dump", DATA_FILE: "move-trial.dump" },
      });
    return { ...azure, run, kept, off };
  }

  it("sends a dump's file in a container after the database's, sealed, for that run alone", async () => {
    const azure = dumping();
    await azure.run();
    const key = azure.kept.get("dump-key") ?? "";
    expect(Buffer.from(key, "base64")).toHaveLength(32);
    expect(azure.kept.get("dump-sign-in")).toBe("may push");
    const [during, after] = azure.seen as {
      configuration: { secrets: unknown[] };
      template: Record<string, Record<string, unknown>[]>;
    }[];
    expect(during?.configuration.secrets).toEqual([
      expect.objectContaining({ name: "database-password" }),
      expect.objectContaining({ name: "dump-key", keyVaultUrl: `${VAULT}/secrets/dump-key/v1` }),
      expect.objectContaining({ name: "dump-sign-in" }),
    ]);
    const [data] = during?.template.initContainers ?? [];
    const sends = during?.template.containers ?? [];
    expect(data).toMatchObject({ name: "data", image: "x", args: ["-c", "script"] });
    expect(sends).toHaveLength(1);
    expect(sends[0]).toMatchObject({ image: "node@sha256:0", resources: { cpu: 2 } });
    for (const one of [data, sends[0]]) {
      expect(one?.volumeMounts).toEqual([{ volumeName: "dump", mountPath: "/data" }]);
    }
    // What talks to the internet doesn't have the database's login, and the other not the key.
    expect(JSON.stringify(sends)).not.toContain("database-password");
    expect(JSON.stringify(data)).not.toMatch(/dump-key|dump-sign-in/);
    // Neither is anywhere but in the Key Vault.
    const holds = azure.calls.filter(({ body }) =>
      [key, "may push"].some((secret) => JSON.stringify(body).includes(secret)),
    );
    expect(holds.map(({ method, url }) => `${method} ${url.hostname}`)).toEqual([
      `PUT ${new URL(VAULT).hostname}`,
      `PUT ${new URL(VAULT).hostname}`,
    ]);
    // The new server still needs the key, and nobody the sign-in.
    expect(azure.off).toEqual(["dump-sign-in"]);
    expect(after).toEqual({
      configuration: { triggerType: "Manual", replicaTimeout: 86400, secrets: [] },
      template: {
        initContainers: [],
        volumes: [],
        containers: [
          {
            name: "data",
            image: "x",
            args: ["-c", "script"],
            env: [],
            volumeMounts: [],
            resources: { cpu: 1, memory: "2Gi" },
          },
        ],
      },
    });
  });

  it("follows a dump that still runs, and puts the job right after one that was cut", async () => {
    // The settings of a run whose command was killed: they can't be taken out while it is.
    let cut = true;
    const azure: ReturnType<typeof dumping> = dumping({
      answers: ({ method, url }) =>
        cut && method === "PATCH" && url.pathname === JOB && azure.seen.length > 0
          ? new Response("{}", { status: 500 })
          : undefined,
    });
    await azure.run();
    cut = false;
    expect(azure.seen).toHaveLength(1);
    await azure.run();
    const [, during, after] = azure.seen as { template: Record<string, { name: string }[]> }[];
    const names = (list?: { name: string }[]) => list?.map(({ name }) => name);
    expect(names(during?.template.initContainers)).toEqual(["data"]);
    expect(names(during?.template.containers)).toEqual(["store"]);
    expect(names(after?.template.containers)).toEqual(["data"]);
    const execution = {
      name: RUN,
      properties: { status: "Running", template: during?.template },
    };
    const answers = [execution, { ...execution, properties: { status: "Succeeded" } }];
    const again = dumping({
      answers: ({ url }) =>
        url.pathname.endsWith("/executions")
          ? new Response(JSON.stringify({ value: [answers.shift()] }))
          : undefined,
    });
    await again.run();
    expect(again.did("POST", "/start")).toEqual([]);
    // Its file has the key that is there already.
    expect(again.kept.size).toBe(0);
  });

  it("starts nothing without its infrastructure, or with a file for another job", async () => {
    const azure = cloud({ states: [] });
    await expect(azure.run({ task: undefined })).rejects.toMatchObject({
      message: expect.stringContaining("has no data task yet"),
      hint: expect.stringMatching(/opscrew provision.*App Service.*dataSubnetCidr.*22 USD/s),
    });
    await expect(azure.run({ run: "a b" })).rejects.toThrow("no valid name");
    await expect(
      azure.run({ variables: { DATA_JOB: "copy", DATA_FILE: "a.dump" } }),
    ).rejects.toThrow("Only a load and a dump have a file");
    await expect(
      azure.run({ variables: { DATA_JOB: "dump", DATA_FILE: "a.dump" } }),
    ).rejects.toThrow("no container registry");
    await expect(azure.run({ task: { ...PLACE, vault: "https://other.example" } })).rejects.toThrow(
      "has no data task yet",
    );
    expect(azure.calls).toEqual([]);
  });
});
