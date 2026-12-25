import type { FetchLike } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { DATA_TASK } from "./__fixtures__/data-task";
import { createGcpConnector } from "./connector";
import { GCP_MANAGED_PROVIDER } from "./index";

const target = (sets: string[], services = [{ kind: "postgres" as const, evidence: ["pg"] }]) =>
  GCP_MANAGED_PROVIDER.applyOverrides?.({
    target: GCP_MANAGED_PROVIDER.designTarget?.({
      facts: { appKind: "fullstack", languages: ["typescript"], services, cronJobs: [] },
      requirements: {
        region: "us-east",
        expectedMonthlyUsers: "1k-10k",
        uptime: "standard",
        dataCriticality: "important",
        budgetMonthly: { amount: 200, currency: "USD" },
      },
      preset: "balanced",
    }).target,
    setFlags: sets,
  }).target;

const render = (design: unknown, dataTask?: typeof DATA_TASK) =>
  new Map(
    GCP_MANAGED_PROVIDER.renderHcl?.({
      appName: "shop",
      environment: "prod",
      target: design,
      githubRepo: "acme/shop",
      ...(dataTask === undefined ? {} : { dataTask }),
    }).map(({ path, content }) => [path, content]),
  );

/** The resource or output `header` of `hcl`, whole. */
const block = (hcl: string, header: string) => {
  const from = hcl.indexOf(`${header} {`);
  expect(from, header).toBeGreaterThanOrEqual(0);
  return hcl.slice(from, hcl.indexOf("\n}\n", from));
};

describe("the data task's infrastructure on Google Cloud (feature 104)", () => {
  it("changes nothing for an app without a database of OpsCrew's", () => {
    for (const compute of ["cloud-run", "compute-engine"]) {
      const design = target([`compute=${compute}`], []);
      expect(render(design, DATA_TASK)).toEqual(render(design));
    }
  });

  it.each(["cloud-run", "compute-engine"])("is one Cloud Run job on %s", (compute) => {
    const design = target([`compute=${compute}`]);
    const [without, files] = [render(design), render(design, DATA_TASK)];
    const added = [...files].filter(([name, content]) => without.get(name) !== content);
    expect(added.map(([name]) => name).sort()).toEqual(["data-task.sh", "data-task.tf"]);
    expect(files.get("data-task.sh")).toBe(DATA_TASK.script);
    const hcl = files.get("data-task.tf") ?? "";
    const job = block(hcl, 'resource "google_cloud_run_v2_job" "data_task"');
    expect(job).toContain(DATA_TASK.image);
    expect(job).toMatch(/max_retries\s+= 0/);
    expect(job).toContain('egress = "PRIVATE_RANGES_ONLY"');
    // The API that Cloud Run needs, only where the app itself doesn't use it already.
    expect(hcl.includes('"google_project_service"')).toBe(compute === "compute-engine");
  });

  it("reads one login and its own bucket, by reference and never as a value", () => {
    const hcl = render(target([]), DATA_TASK).get("data-task.tf") ?? "";
    // No project-wide role, and no value of the login in the state.
    expect(hcl.match(/resource "google_\w+"/g)?.sort()).toEqual([
      'resource "google_cloud_run_v2_job"',
      'resource "google_secret_manager_secret"',
      'resource "google_secret_manager_secret_iam_member"',
      'resource "google_service_account"',
      'resource "google_storage_bucket"',
      'resource "google_storage_bucket_iam_member"',
    ]);
    expect(hcl.match(/role\s+= .*/g)).toEqual([
      'role      = "roles/secretmanager.secretAccessor"',
      'role   = "roles/storage.objectUser"',
    ]);
    const bucket = block(hcl, 'resource "google_storage_bucket" "data_task"');
    expect(bucket).toMatch(/uniform_bucket_level_access = true/);
    expect(bucket).toMatch(/public_access_prevention\s+= "enforced"/);
    // The reference comes with the first run, and a later plan leaves it.
    expect(hcl).not.toContain("DATA_PASSWORD");
    expect(hcl).toContain("template[0].template[0].containers[0].env,");
  });
});

const PLACE = { job: "opscrew-data-shop-prod-1a2b3c", secret: "opscrew-data_shop_prod_password" };
const JOB = `projects/acme-dev-1234/locations/us-east1/jobs/${PLACE.job}`;
const SECRET = `projects/42/secrets/${PLACE.secret}`;
const RUN = `${JOB}/executions/${PLACE.job}-x7k2p`;
const NAMED = {
  name: "DATA_PASSWORD",
  valueSource: { secretKeyRef: { secret: PLACE.secret, version: "1" } },
};
const env = (job: string, run: string) => ({
  containers: [
    {
      env: [
        { name: "DATA_JOB", value: job },
        { name: "DATA_RUN", value: run },
      ],
    },
  ],
});

type Call = { method: string; path: string; body: Record<string, unknown> };

/** Google Cloud with one data task, whose execution answers `states` one after another. */
function cloud(input: {
  states: Record<string, unknown>[];
  /** What it printed, a page for each list. */
  logs?: string[][];
  there?: Record<string, unknown>[];
  /** The job's variables before the run. */
  env?: Record<string, unknown>[];
  answers?: (call: Call) => Response | undefined;
}) {
  const password = `made-${Math.random().toString(36).slice(2)}`;
  const calls: Call[] = [];
  const warnings: string[] = [];
  const literals: string[] = [];
  const versions: { name: string; value: string }[] = [];
  let state = 0;
  let variables = input.env ?? [];
  const answer = ({ method, path, body }: Call): unknown => {
    if (path === `/v2/${JOB}/executions`) return { executions: input.there ?? [] };
    if (path === `/v2/${JOB}` && method === "GET") {
      const container = { image: "x", args: ["-c", "script"], env: variables };
      return { name: JOB, template: { taskCount: 1, template: { containers: [container] } } };
    }
    if (path === `/v2/${JOB}`) {
      variables = (
        body as { template: { template: { containers: { env: Record<string, unknown>[] }[] } } }
      ).template.template.containers[0]?.env as Record<string, unknown>[];
      return { name: "projects/42/locations/us-east1/operations/1", done: false };
    }
    if (path.includes("/operations/")) return { name: "operations/1", done: true };
    if (path === `/v2/${JOB}:run`) return { name: "operations/2", metadata: { name: RUN } };
    if (path.includes("/executions/")) {
      return input.states[Math.min(state++, input.states.length - 1)];
    }
    if (path.endsWith(":addVersion")) {
      const value = String((body.payload as { data: string }).data);
      const name = `${SECRET}/versions/${versions.length + 1}`;
      versions.push({ name, value: Buffer.from(value, "base64").toString("utf8") });
      return { name };
    }
    if (path.endsWith("/versions")) {
      return {
        versions: versions.filter(({ value }) => value !== "").map(({ name }) => ({ name })),
      };
    }
    if (path.endsWith(":destroy")) {
      const its = versions.find(({ name }) => path === `/v1/${name}:destroy`);
      if (its !== undefined) its.value = "";
      return {};
    }
    if (path === "/v2/entries:list") {
      const page = Number(body.pageToken ?? 0);
      const pages = input.logs ?? [];
      return {
        entries: (pages[page] ?? []).map((textPayload) => ({ textPayload })),
        ...(page + 1 < pages.length ? { nextPageToken: String(page + 1) } : {}),
      };
    }
    return undefined;
  };
  const fetch: FetchLike = async (url, init) => {
    const call = {
      method: String(init?.method),
      path: decodeURIComponent(new URL(String(url)).pathname),
      body: init?.body === undefined ? {} : JSON.parse(String(init.body)),
    };
    calls.push(call);
    const given = input.answers?.(call);
    if (given !== undefined) return given;
    const json = answer(call);
    return json === undefined
      ? new Response("{}", { status: 404 })
      : new Response(JSON.stringify(json));
  };
  const connector = createGcpConnector({
    fetch,
    env: { GOOGLE_CLOUD_PROJECT: "acme-dev-1234", GOOGLE_OAUTH_ACCESS_TOKEN: "synthetic" },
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
      region: "us-east1",
      appName: "shop",
      environment: "prod",
      task: PLACE,
      run: "snap-1",
      variables: { DATA_JOB: "copy", DATA_HOST: "db.internal" },
      password,
      ...extra,
    });
  const did = (part: string) => calls.filter(({ path }) => path.includes(part));
  return { run, calls, did, warnings, password, versions, variables: () => variables };
}

const DONE = { name: RUN, completionTime: "2026-12-25T10:00:00Z", succeededCount: 1 };
const SAID = ["opscrew-data start job=copy", "opscrew-data done job=copy"];

describe("a run of the data task on Google Cloud (feature 104)", () => {
  it("starts it, waits for it and reads what it printed", async () => {
    const gcp = cloud({
      states: [{ name: RUN }, { name: RUN, runningCount: 1 }, DONE],
      logs: SAID.map((line) => [line]),
    });
    expect(await gcp.run()).toEqual({ lines: SAID });
    expect(gcp.did(":run")[0]?.body).toEqual({
      overrides: {
        taskCount: 1,
        containerOverrides: [
          {
            env: [
              { name: "DATA_JOB", value: "copy" },
              { name: "DATA_HOST", value: "db.internal" },
              { name: "DATA_RUN", value: "snap-1" },
            ],
          },
        ],
      },
    });
    const { filter, resourceNames } = gcp.did("entries:list")[0]?.body ?? {};
    expect(resourceNames).toEqual(["projects/acme-dev-1234"]);
    expect(filter).toContain(`labels."run.googleapis.com/execution_name"="${PLACE.job}-x7k2p"`);
  });

  it("has the login in Secret Manager only for the run, and nowhere else", async () => {
    const gcp = cloud({ states: [DONE], logs: [SAID] });
    await gcp.run();
    const data = Buffer.from(gcp.password, "utf8").toString("base64");
    const holds = gcp.calls.filter(({ body }) =>
      [gcp.password, data].some((one) => JSON.stringify(body).includes(one)),
    );
    expect(holds.map(({ path }) => path.split(":").at(-1))).toEqual(["addVersion"]);
    expect(gcp.versions.map(({ value }) => value)).toEqual([""]);
  });

  it("destroys the login as soon as the task says that it runs", async () => {
    const gcp = cloud({
      states: [{ name: RUN }, { name: RUN, runningCount: 1 }, { name: RUN, runningCount: 1 }, DONE],
      // Nothing yet, then its first line, then all of it.
      logs: [SAID.slice(0, 1)],
      answers: ({ path }) =>
        path === "/v2/entries:list" && gcp.did("entries:list").length === 1
          ? new Response("{}")
          : undefined,
    });
    await gcp.run();
    const order = gcp.calls.map(({ path }) => path);
    const at = order.findIndex((path) => path.endsWith(":destroy"));
    expect(order.slice(0, at).filter((path) => path.includes("/executions/"))).toHaveLength(2);
    expect(order.slice(at).filter((path) => path.includes("/executions/"))).toHaveLength(2);
  });

  it("takes the login out of the job before it destroys it, also while the task still runs", async () => {
    // OpsCrew may be stopped at any moment after it, and a provision comes before the next run.
    const gcp = cloud({
      states: [{ name: RUN }, { name: RUN, runningCount: 1 }, DONE],
      logs: [SAID.slice(0, 1)],
    });
    await gcp.run();
    const order = gcp.calls.map(({ method, path }) => `${method} ${path}`);
    const destroyed = order.findIndex((one) => one.endsWith(":destroy"));
    const patches = order.flatMap((one, at) => (one === `PATCH /v2/${JOB}` ? [at] : []));
    expect(patches).toHaveLength(2);
    expect(patches[1]).toBeLessThan(destroyed);
    expect(order.slice(destroyed).some((one) => one.includes("/executions/"))).toBe(true);
    // The login goes also when Cloud Run doesn't take the change.
    const stuck = cloud({
      states: [DONE],
      logs: [SAID],
      answers: ({ method, path, body }) =>
        method === "PATCH" && !JSON.stringify(body).includes("DATA_PASSWORD") && path.includes(JOB)
          ? new Response("{}", { status: 403 })
          : undefined,
    });
    await stuck.run();
    expect(stuck.versions.map(({ value }) => value)).toEqual([""]);
    expect(stuck.warnings.join()).toContain("The next run does it");
  });

  it("names the login by its version for each run, and keeps what else the job has", async () => {
    const first = cloud({ states: [DONE], logs: [SAID], env: [{ name: "X", value: "1" }] });
    await first.run();
    const named = first.calls.flatMap(({ method, body }) =>
      method === "PATCH"
        ? [(body as { template: { template: { containers: { env: unknown[] }[] } } }).template]
        : [],
    );
    expect(named.map(({ template }) => template.containers[0]?.env)).toEqual([
      [{ name: "X", value: "1" }, NAMED],
      // A version that is destroyed is no reference Cloud Run would take at the next provision.
      [{ name: "X", value: "1" }],
    ]);
    const order = first.calls.map(({ method, path }) => `${method} ${path}`);
    expect(order.findIndex((one) => one.endsWith(":addVersion"))).toBeLessThan(
      order.indexOf(`PATCH /v2/${JOB}`),
    );
    const patched = first.calls.find(({ method }) => method === "PATCH")?.body;
    expect(patched).toMatchObject({
      template: { taskCount: 1, template: { containers: [{ args: ["-c", "script"] }] } },
    });
    // Never the newest there happens to be: Google may still have an earlier one under that name.
    expect(JSON.stringify(first.calls)).not.toContain("latest");
  });

  it("goes on with the same run, and starts none beside another", async () => {
    const same = cloud({
      states: [DONE],
      logs: [SAID],
      there: [{ name: RUN, template: env("copy", "snap-1") }],
    });
    expect((await same.run())?.lines).toEqual(SAID);
    expect(same.did(":run")).toEqual([]);
    const other = cloud({ states: [], there: [{ name: RUN, template: env("copy", "snap-2") }] });
    await expect(other.run()).rejects.toThrow("still runs at Google Cloud, so nothing was started");
    // The other one's login stays for it.
    expect(other.did("/secrets/")).toEqual([]);
    const ended = { ...DONE, template: env("copy", "snap-1") };
    const again = cloud({ states: [DONE], logs: [SAID], there: [ended] });
    await again.run();
    expect(again.did(":run")).toHaveLength(1);
  });

  it("says why a job failed or never ran, without the password", async () => {
    const condition = (message: string) => ({
      name: RUN,
      completionTime: "2026-12-25T10:00:00Z",
      failedCount: 1,
      conditions: [{ type: "Completed", state: "CONDITION_FAILED", message }],
    });
    const line = "opscrew-data failed job=copy step=load reason=error";
    const failed = cloud({
      states: [condition("The container exited with an error.")],
      logs: [[line]],
    });
    expect(await failed.run()).toEqual({
      lines: [line],
      stopped: "The container exited with an error.",
    });
    const never = cloud({ states: [condition("Image not found.")] });
    expect(await never.run()).toEqual({ lines: [], stopped: "Image not found." });
    expect(never.did("entries:list")).toHaveLength(1);
    const refused = cloud({
      states: [],
      answers: ({ path, body }) =>
        path.endsWith(":run")
          ? new Response(`no ${JSON.stringify(body).length} ${refusedPassword()}`, { status: 403 })
          : undefined,
    });
    function refusedPassword(): string {
      return refused.password;
    }
    await expect(refused.run()).rejects.toMatchObject({
      message: expect.stringMatching(/didn't start the data task \(HTTP 403\): no \d+ \[hidden\]/),
      hint: expect.stringContaining("run.jobs.runWithOverrides"),
    });
    expect(refused.versions.map(({ value }) => value)).toEqual([""]);
    expect(refused.variables()).toEqual([]);
  });

  it("says so when the login stays in Secret Manager", async () => {
    const gcp = cloud({
      states: [DONE],
      logs: [SAID],
      answers: ({ path }) =>
        path.endsWith(":destroy") ? new Response("{}", { status: 403 }) : undefined,
    });
    expect(await gcp.run()).toEqual({ lines: SAID });
    expect(gcp.warnings).toEqual([expect.stringContaining(PLACE.secret)]);
    expect(gcp.warnings[0]).not.toContain(gcp.password);
    // The job's reference goes all the same, and the other way round.
    expect(gcp.variables()).toEqual([]);
    let patches = 0;
    const stays = cloud({
      states: [DONE],
      logs: [SAID],
      answers: ({ method }) =>
        method === "PATCH" && patches++ > 0 ? new Response("{}", { status: 500 }) : undefined,
    });
    expect(await stays.run()).toEqual({ lines: SAID });
    expect(stays.versions.map(({ value }) => value)).toEqual([""]);
    expect(stays.warnings).toEqual([expect.stringContaining(PLACE.job)]);
  });

  it("outlasts a lost answer, and stops waiting while the job goes on", async () => {
    let lost = 0;
    const one = cloud({
      states: [DONE],
      logs: [SAID],
      answers: ({ path }) =>
        path.includes("/executions/") && lost++ < 3 ? new Response("", { status: 503 }) : undefined,
    });
    expect((await one.run())?.lines).toEqual(SAID);
    const long = cloud({ states: [{ name: RUN, runningCount: 1 }] });
    await expect(long.run()).rejects.toThrow("The data task still runs at Google Cloud");
    expect(long.did("/executions/")).toHaveLength(480);
  });

  it("only looks when it is asked to, and refuses beside another run", async () => {
    const free = cloud({ states: [] });
    expect(await free.run({ lookOnly: true })).toEqual({ lines: [] });
    expect(free.calls.map(({ method }) => method)).toEqual(["GET"]);
    const busy = cloud({ states: [], there: [{ name: RUN, template: env("copy", "snap-2") }] });
    await expect(busy.run({ lookOnly: true })).rejects.toThrow("still runs at Google Cloud");
  });

  it("waits no longer once it is stopped, and takes the login back", async () => {
    const gcp = cloud({ states: [{ name: RUN, runningCount: 1 }] });
    await expect(gcp.run({ stop: AbortSignal.abort() })).rejects.toThrow("stopped waiting");
    expect(gcp.versions[0]?.value).toBe("");
  });

  it("asks for a provision when the infrastructure has no data task", async () => {
    const gcp = cloud({ states: [DONE] });
    await expect(gcp.run({ task: undefined })).rejects.toMatchObject({
      message: expect.stringContaining("has no data task yet"),
      hint: expect.stringContaining("opscrew provision"),
    });
    await expect(gcp.run({ run: "a b" })).rejects.toThrow("no valid name");
    expect(gcp.calls).toEqual([]);
  });
});
