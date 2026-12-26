/**
 * A move from a server to a cloud for the journey tests (feature 104): the old side is `moveHarness`'s
 * server, the new one a fake cloud whose database holds what its data task loaded, with an engine
 * that applies what the rendered files say. Nothing reaches a cloud.
 */
import { createHash } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { CloudflareClient, OPSCREW_MANAGED_COMMENT } from "@opscrew/connector-cloudflare";
import { fakeCloudflareAccounts } from "@opscrew/connector-cloudflare/testing";
import type { FakeContainer, FakeRun } from "@opscrew/connector-docker/testing";
import type { IacEngine, ManagedCloudConnector, ManagedCloudDataTaskRun, ResourceChange } from "@opscrew/contracts";
import { registerBundledManagedProvider } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { DATA_TASK_MARK, IMAGES } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema, readArtifact, writeArtifact } from "@opscrew/plan-schema";
import { expect } from "vitest";
import { generatedValuesFile } from "../../shared/app-secrets";
import { loadAwsPlugin } from "../../aws/loader";
import { loadAzurePlugin } from "../../azure/loader";
import { loadGcpPlugin } from "../../gcp/loader";
import { writeRenderedFiles } from "../../shared";
import {
  cliAnswer,
  DOMAIN,
  deployedResources,
  ScriptedDestroyEngine,
  type MoveHarness,
  type MoveHarnessOptions,
  makeFacts,
  moveHarness,
  SERVER_IPV4,
  SERVER_IPV6,
} from "../../testing";
import {
  DATA_TASK_OUTPUTS,
  fakeCloud,
  fakeCloudEngine,
  fakeDatabaseServers,
  writeManagedState,
} from "../../testing/managed-cloud";
import { abortRetarget, finishRetarget } from "../index";
import type { CloudProbeInput } from "../managed-probe";
import { openSession, renderFiles } from "../session";
import type { RetargetOptions, RetargetResult } from "../types";
import { run } from "./assert";

const ROLE_ARN = "arn:aws:iam::123456789012:role/opscrew-shop-prod-deploy";
const POOL = "projects/1/locations/global/workloadIdentityPools/opscrew/providers/github";
const DEPLOYER = "deploy@shop-project.iam.gserviceaccount.com";

const AZURE_APP = "opscrew-shop-prod.blueriver-1a2b3c.westeurope.azurecontainerapps.io";
const AZURE_CLIENT = "00000000-0000-4000-8000-000000000001";

/** What each fake cloud says of itself. */
export const CLOUDS = {
  aws: {
    /** Where it serves the app. */
    address: "opscrew-shop-prod-1.eu-central-1.elb.amazonaws.com",
    record: "CNAME",
    proof: { name: `_abc.${DOMAIN}.`, value: "_xyz.acm-validations.aws." },
    outputs: { app_endpoint: "opscrew-shop-prod-1.eu-central-1.elb.amazonaws.com", deploy_role_arn: ROLE_ARN },
    proves: "acm_validation_records",
    variables: { OPSCREW_AWS_DEPLOY_ROLE_ARN: ROLE_ARN },
    load: loadAwsPlugin,
  },
  azure: {
    address: AZURE_APP,
    record: "CNAME",
    // A TXT record, and nothing of the certificate, which Azure makes after the switch.
    proof: { name: `asuid.${DOMAIN}`, value: "VERIFICATION-ID" },
    outputs: {
      app_fqdn: AZURE_APP,
      static_ip: "203.0.113.90",
      deploy_client_id: AZURE_CLIENT,
      data_task: { task: "data", registry: "shop.azurecr.io" },
    },
    proves: "asuid_validation_records",
    variables: {
      AZURE_CLIENT_ID: AZURE_CLIENT,
      AZURE_TENANT_ID: "tenant",
      AZURE_SUBSCRIPTION_ID: "subscription",
    },
    load: loadAzurePlugin,
  },
  gcp: {
    address: "203.0.113.80",
    record: "A",
    proof: { name: `_acme-challenge.${DOMAIN}.`, value: "abc.1.authorize.certificatemanager.goog." },
    outputs: {
      alb_ip: "203.0.113.80",
      app_endpoint: "https://opscrew-shop-prod-1.a.run.app",
      wif_provider: POOL,
      deploy_service_account: DEPLOYER,
      artifact_registry_repository: "europe-west1-docker.pkg.dev/shop-project/images",
    },
    proves: "acme_validation_records",
    variables: {
      GCP_WIF_PROVIDER: POOL,
      GCP_DEPLOY_SERVICE_ACCOUNT: DEPLOYER,
      GCP_PROJECT_ID: "shop-project",
    },
    load: loadGcpPlugin,
  },
} as const;
export const CLOUD_ADDRESS = CLOUDS.aws.address;

export interface CloudHarnessOptions extends MoveHarnessOptions {
  /** The cloud the app moves to; AWS by default. */
  cloud?: keyof typeof CLOUDS;
  kind?: "postgres" | "mysql";
  /** The app's workers: ones the analysis found and one named only in the plan. */
  workers?: { found?: string; own?: string };
  /** The app's bucket there, for a move away from the cloud. */
  fileStore?: ManagedCloudConnector["fileStore"];
  /** The app's scheduled commands, by name. */
  jobs?: readonly string[];
}

/** The database at the cloud, as its data task leaves it. */
interface CloudData {
  /** What the app has there. */
  app: string;
  run: string | undefined;
  at: "none" | "loaded";
}

/** The harness's app with MySQL in the place of PostgreSQL. */
async function onMysql(h: MoveHarness): Promise<MoveHarness> {
  const service = { kind: "mysql", version: "8.4", memoryMb: 512, reason: "mysql2" };
  const plan = DeployPlanSchema.parse({
    ...h.plan,
    services: [{ ...service, licence: "GPL-2.0" }],
    app: { ...h.plan.app, env: h.plan.app.env.filter(({ name }) => name !== "DATABASE_URL") },
  });
  await writeArtifact("plan", h.paths.files.plan, plan);
  const password = fakeSecret("generic-password", "mysql root");
  await writeFile(
    generatedValuesFile(h),
    `${JSON.stringify({ env: { SESSION_SECRET: "a".repeat(64) }, services: { mysql: { "root-password": password } } })}\n`,
  );
  const { containers } = h.hosts.docker(SERVER_IPV4);
  for (const [id, { labels }] of containers) {
    if (labels["com.docker.compose.service"] === "db") containers.delete(id);
  }
  h.hosts.services = ["mysql"];
  const own = { type: "file", mode: 0o640, uid: 999, gid: 999 } as const;
  h.hosts.seed(SERVER_IPV4, { "app/orders.ibd": { ...own, data: Buffer.alloc(4096, "o") } });
  return { ...h, plan };
}

/** The harness's app with the workers of `names` and with `jobs` in its plan. */
async function withProcesses(
  h: MoveHarness,
  names: NonNullable<CloudHarnessOptions["workers"]>,
  jobs: readonly string[],
): Promise<MoveHarness> {
  const worker = (name: string, source: string) => ({
    name,
    command: `node ${name}.js`,
    source,
    count: 2,
    single: false,
    stopGraceSeconds: 30,
    memoryMb: 256,
    enabled: true,
  });
  const plan = DeployPlanSchema.parse({
    ...h.plan,
    processes: {
      workers: [
        ...(names.found === undefined ? [] : [worker(names.found, "procfile")]),
        ...(names.own === undefined ? [] : [worker(names.own, "user")]),
      ],
      cron: jobs.map((name) => ({ name, schedule: "0 5 * * *", command: `node ${name}.js` })),
    },
  });
  await writeArtifact("plan", h.paths.files.plan, plan);
  return { ...h, plan };
}

export async function cloudHarness(options: CloudHarnessOptions = {}) {
  const provisioned = await moveHarness(options);
  const based = options.kind === "mysql" ? await onMysql(provisioned) : provisioned;
  const { workers = {}, jobs: scheduled = [] } = options;
  const h =
    Object.keys(workers).length + scheduled.length === 0
      ? based
      : await withProcesses(based, workers, scheduled);
  const dns = options.dns ?? "cloudflare";
  const { kind = "postgres", cloud: id = "aws" } = options;
  const there = CLOUDS[id];
  const holdsData = options.postgres !== false;
  await writeArtifact("architecture", h.paths.files.architecture, {
    schemaVersion: 1,
    generatedAt: "2026-10-11T09:00:00.000Z",
    generator: { tool: "opscrew", version: "0.0.0-test" },
    facts: makeFacts({
      name: "shop",
      port: 3000,
      healthEndpoint: "/healthz",
      services: holdsData
        ? [{ kind, evidence: ["DATABASE_URL"], variable: "DATABASE_URL" }]
        : [],
      ...(workers.found === undefined
        ? {}
        : {
            workers: [
              {
                name: workers.found,
                command: `node ${workers.found}.js`,
                evidence: ["Procfile"],
                source: "procfile" as const,
                single: false,
              },
            ],
          }),
    }),
    summary: "A shop.",
    risks: [],
    aiEnriched: false,
  });
  // The branch on GitHub, with everything that the server's provision published.
  const workflow = h.plan.cicd.workflowPath;
  const from = { target: h.plan.target, deploy: h.plan.deploy };
  const retarget = { from, step: "started" as const, empty: [], startedAt: "2026-10-13T12:00:00.000Z" };
  const session = await openSession(
    h.deps,
    { ...h.plan, retarget },
    {
      command: "opscrew retarget",
      services: h.services,
      servers: { from: { ipv4: SERVER_IPV4 } },
      providers: [h.from],
    },
  );
  const files = await renderFiles(session, undefined, h.plan);
  await writeRenderedFiles(h.root, files, { version: h.deps.version });
  await h.git(h.root, "add", "opscrew", ".github");
  await h.git(h.root, "commit", "-m", "deploy");
  await h.git(h.root, "push", h.bare, "HEAD:refs/heads/main");

  const data: CloudData = { app: "empty", run: undefined, at: "none" };
  /** Whether the app's release runs at the cloud, and what its database had at each deploy. */
  const app = { deployed: false, saw: [] as string[] };
  /** What each stop there was told of the one before it in the same run. */
  const stops: boolean[] = [];
  /** The copies that run there: the web process's, and each worker's; and the jobs whose times count. */
  const runs = {
    web: 0,
    workers: {} as Record<string, number>,
    jobs: {} as Record<string, number>,
  };
  const works = () => app.deployed && runs.web > 0;
  /** The workers and jobs that a deploy gave the app; the others run a placeholder. */
  const filled = new Set<string>();
  /** The workers on Google Cloud that `stopApp` marked: a deploy gives them no copy. */
  const held = new Set<string>();
  const besideWorks = () =>
    Object.entries({ ...runs.workers, ...runs.jobs }).some(
      ([name, count]) => count > 0 && filled.has(name),
    );

  /**
   * Kills a run at its `at`-th change of anything outside this computer, before it or right after it:
   * from there on nothing answers, so no way back of the run's own works either.
   */
  const kill = {
    at: Number.POSITIVE_INFINITY,
    /** Or at the first change whose name begins with this. */
    on: undefined as string | undefined,
    after: false,
    dead: false,
    seen: [] as string[],
  };
  /** Whether the old app's workers and jobs run: they stop and start with a command of their own. */
  const oldBeside = { run: Object.keys(workers).length + scheduled.length > 0 };
  /** The same at the cloud, from the app's first deploy there on: until then a placeholder runs. */
  const cloudBeside = () =>
    app.deployed && Object.values({ ...runs.workers, ...runs.jobs }).some((count) => count > 0);
  /**
   * Each change after which the app worked on the copied data at both sides, or a side's workers or
   * jobs ran beside the other side's.
   */
  const clashes: string[] = [];
  /** Whether it does now; a move away from the cloud says it of its own server. */
  const both = {
    work: () =>
      h.hosts.host(SERVER_IPV4).app && (works() || besideWorks()) && data.app !== "empty",
  };
  const die = (): never => {
    kill.dead = true;
    throw new Error("killed");
  };
  const alive = () => {
    if (kill.dead) die();
  };
  const effect = async <T>(name: string, run: () => Promise<T>): Promise<T> => {
    alive();
    const nth = kill.seen.push(name);
    const mine = nth === kill.at || (kill.on !== undefined && name.startsWith(kill.on));
    if (mine && !kill.after) die();
    const result = await run();
    if (both.work()) clashes.push(name);
    if (oldBeside.run && cloudBeside()) clashes.push(`${name}: the workers and jobs of both run`);
    if (mine) die();
    return result;
  };
  /** The parts the old server sent, and the runs of the data task, in order. */
  const sent: string[] = [];
  const jobs: string[] = [];
  /** The dumps in the task's bucket, by name. */
  const bucket = new Map<string, string>();
  const fail: {
    job?: (job: string, run: string) => string | undefined;
    send?: boolean;
    stop?: boolean;
    /** Nobody can look at the app there. */
    status?: boolean;
    /** The app there starts and the answer is lost, or it never starts. */
    start?: "lost" | "never";
    /** The server's calls that get no answer, by the start of their Docker command. */
    server?: string;
    /** No write at Cloudflare gets through. */
    dns?: boolean;
    deleteDump?: boolean;
  } = {};
  let sending = "";

  const runDataTask = async ({ run, variables, lookOnly }: ManagedCloudDataTaskRun) => {
    if (lookOnly === true) return { lines: [] };
    const job = variables.DATA_JOB ?? "";
    jobs.push(job === "look" ? "look" : `${job} ${run}`);
    const says = (...lines: string[]) => ({
      lines: lines.map((line) => `${DATA_TASK_MARK} ${line}`),
    });
    const failed = fail.job?.(job, run);
    if (failed !== undefined) return says(`failed reason=${failed} app=in`);
    switch (job) {
      case "look":
        return says(
          `done job=look run=${data.run ?? "-"} at=${data.at === "none" ? "-" : data.at} app=in back=${data.at === "loaded" ? "yes" : "no"} free=yes bytes=8000000 others=8000000${kind === "postgres" ? " extensions=-" : ""}`,
        );
      case "load": {
        const dump = bucket.get(variables.DATA_FILE ?? "");
        if (dump === undefined) return says("failed reason=no-file app=in");
        Object.assign(data, {
          app: dump.includes("Database: app") ? "empty" : dump,
          run,
          at: "loaded",
        });
        return says("done tables=3 rows=40");
      }
      case "dump": {
        const dump = Buffer.from(data.app);
        bucket.set(variables.DATA_FILE ?? "", data.app);
        return says(
          `file bytes=${dump.length} sha256=${createHash("sha256").update(dump).digest("hex")}`,
          `done job=dump tables=3 rows=40 bytes=${dump.length}`,
        );
      }
      case "undo":
        Object.assign(data, { app: "empty", run: undefined, at: "none" });
        return says("done back=yes");
      case "finish":
        Object.assign(data, { run: undefined, at: "none" });
        return says("done");
      default:
        return says("failed reason=unknown app=in");
    }
  };
  const { readStatus } = fakeCloud(id);
  /** What the cloud's secret store has, by the app's own names for it. */
  const store = new Map<string, string>();
  const cloud = fakeCloud(id, {
    ...fakeDatabaseServers().cloud,
    writeSecrets: async ({ secrets }) => {
      for (const { name, value } of secrets) {
        store.set(name.replace(/^(?:\/opscrew\/shop\/prod\/|opscrew_shop_prod_)/, ""), value);
      }
      return { written: secrets.map(({ name }) => name) };
    },
    storedSecrets: async ({ names }) => names.filter((name) => store.has(name)),
    readStatus: async (input) => {
      if (fail.status === true) throw new Error("the sign-in ended");
      return readStatus(input);
    },
    runDataTask,
    listDatabaseCopies: async () => [],
    readDatabase: async () => ({
      size: "small",
      storageGb: 20,
      keepsDays: 7,
      version: kind === "mysql" ? "8.4" : "17.5",
    }),
    openDump: async ({ file }) => ({
      url: `https://bucket.example/${file}`,
      headers: {},
      ...(id === "azure"
        ? { sealed: { name: file, key: Buffer.alloc(32, "k").toString("base64") } }
        : {}),
    }),
    ...(options.fileStore === undefined ? {} : { fileStore: options.fileStore }),
    startDumpUpload: async ({ file, bytes }) => {
      sending = file;
      const url = `https://bucket.example/${file}?X-Signature=0123`;
      return {
        parts: id === "azure" ? [] : [{ url, headers: {}, offset: 0, bytes }],
        ...(id === "azure"
          ? {
              sealed: {
                registry: "https://shop.azurecr.io",
                repository: "opscrew_move_dump",
                name: file,
                key: Buffer.alloc(32, "k").toString("base64"),
                token: async () => "X-Signature",
              },
            }
          : {}),
        finish: async () => void sent.push(file),
        cancel: async () => undefined,
      };
    },
    deleteDump: async ({ file }) => {
      if (fail.deleteDump === true) throw new Error("the bucket is closed");
      bucket.delete(file);
    },
    stopApp: async ({ again, keepWeb, note }) => {
      stops.push(again === true);
      if (fail.stop === true) throw new Error("the cloud doesn't answer");
      const counts = Object.entries(runs.workers).filter(
        ([name, count]) => count > 0 || (id === "gcp" && !held.has(name)),
      );
      const timed = Object.entries(runs.jobs).filter(([, count]) => count > 0);
      const web = keepWeb === true ? 0 : runs.web;
      if (web + counts.length + timed.length > 0) {
        await note({
          ...(web > 0 ? { web: { count: web } } : {}),
          ...(counts.length > 0
            ? {
                workers: Object.fromEntries(
                  counts.map(([name, count]): [string, Record<string, number>] => [
                    name,
                    count > 0 ? { count } : {},
                  ]),
                ),
              }
            : {}),
          ...(timed.length > 0
            ? { jobs: Object.fromEntries(timed.map(([name]) => [name, {}])) }
            : {}),
        });
      }
      if (keepWeb !== true) runs.web = 0;
      for (const name of Object.keys(runs.workers)) {
        runs.workers[name] = 0;
        held.add(name);
      }
      for (const name of Object.keys(runs.jobs)) runs.jobs[name] = 0;
    },
    startApp: async ({ stopped }) => {
      if (fail.start === "never") throw new Error("the cloud has no room for it");
      if (stopped.web !== undefined) runs.web = Number(stopped.web.count);
      for (const [name, part] of Object.entries(stopped.workers ?? {})) {
        runs.workers[name] = Number(part.count ?? part.copies);
        held.delete(name);
      }
      for (const name of Object.keys(stopped.jobs ?? {})) runs.jobs[name] = 1;
      if (fail.start === "lost") throw new Error("the cloud's answer was lost");
    },
  });
  const changes = ["stopApp", "startApp", "deleteDump", "writeSecrets", "setDatabasePassword"];
  const wired = Object.fromEntries(
    Object.entries(cloud).map(([name, call]) => [
      name,
      // `fileStore` answers at once: it only makes the store.
      typeof call !== "function" || name === "fileStore"
        ? call
        : async (input: never) => {
            alive();
            const job = (input as { variables?: { DATA_JOB?: string } } | undefined)?.variables
              ?.DATA_JOB;
            const changing = changes.includes(name) || (job !== undefined && job !== "look");
            const run = async () => (call as (input: never) => unknown)(input);
            return changing ? effect(`${name}${job === undefined ? "" : ` ${job}`}`, run) : run();
          },
    ]),
  ) as unknown as typeof cloud;
  const plugin = await there.load(h.deps, { allowWorkspaceFallback: true });
  registerBundledManagedProvider({ ...plugin, createConnector: () => wired });
  const onHost = h.hosts.run.bind(h.hosts);
  h.hosts.run = async (ip, command) => {
    alive();
    const what = /docker compose (stop|up -d)\b.*$/.exec(command)?.[0];
    if (what === undefined) return onHost(ip, command);
    if (fail.server !== undefined && what.startsWith(fail.server)) {
      throw new Error("the server doesn't answer");
    }
    return effect(what, async () => {
      const result = await onHost(ip, command);
      const beside = [...Object.values(workers), ...(scheduled.length > 0 ? ["cron"] : [])];
      if (result.exitCode === 0 && beside.some((name) => what.split(" ").includes(name ?? ""))) {
        oldBeside.run = what.includes(" up -d");
      }
      return result;
    });
  };

  // The old server's Docker also runs the program that sends the dump.
  const docker = h.hosts.docker(SERVER_IPV4);
  docker.images.add(IMAGES.nodeAlpine.ref);
  docker.images.add(IMAGES.mysql.ref);
  const start = docker.onStart;
  docker.onStart = (container: FakeContainer): FakeRun | undefined => {
    if (container.image !== IMAGES.nodeAlpine.ref) return start?.(container);
    const mount = container.mounts.find(({ target }) => target === "/dump");
    const files = docker.volumes.get(mount?.source ?? "")?.files;
    const memory = container.mounts.find((one) => one.memory === true);
    const dump =
      docker.volumes.get(memory?.source ?? "")?.files.get("send.dump")?.data ??
      files?.get("app.dump")?.data ??
      files?.get("all.sql")?.data ??
      Buffer.from("");
    if (container.cmd[0] === "stat") return { exitCode: 0, stdout: `${dump.length}\n` };
    if (fail.send === true) {
      return { exitCode: 1, stdout: '{"failed":0,"why":"ECONNREFUSED"}\n' };
    }
    bucket.set(sending, dump.toString());
    return { exitCode: 0, stdout: '{"part":0,"etag":"\\"a\\""}\n' };
  };

  // The new side's engine: each configuration is one plan, which changes nothing once applied.
  const outputs = {
    ...(holdsData ? DATA_TASK_OUTPUTS : {}),
    ...there.outputs,
    ...(options.fileStore === undefined ? {} : { files: { bucket: "shop-files" } }),
    ...(dns === "none" ? {} : { [there.proves]: [{ domain: DOMAIN, ...there.proof }] }),
  };
  const made = fakeCloudEngine(outputs);
  const applied: string[] = [];
  let current: string | undefined;
  /** The cloud's infrastructure is there. */
  const infra = { up: false, bound: false };
  const failApply: { log?: string } = {};
  const textOf = async (dir: string) => {
    const names = (await readdir(dir)).filter((name) => name.endsWith(".tf")).sort();
    return (await Promise.all(names.map((name) => readFile(join(dir, name), "utf8")))).join("\n");
  };
  const change = (action: ResourceChange["action"]): ResourceChange => ({
    address: "aws_ecs_service.app",
    type: "aws_ecs_service",
    name: "app",
    provider: "registry.opentofu.org/hashicorp/aws",
    action,
  });
  const engine: IacEngine = {
    ...made,
    plan: async (dir, file, how) => {
      const destroy = how?.destroy === true;
      const text = destroy ? `destroy ${current}` : await textOf(dir);
      await writeFile(file, text);
      const planHash = createHash("sha256").update(text).digest("hex");
      const changes = destroy
        ? infra.up
          ? [change("delete")]
          : []
        : planHash === current
          ? []
          : [change(infra.up ? "update" : "create")];
      return {
        ...(await made.plan(dir, file, how)),
        planHash,
        changes,
        counts: { create: 0, update: 0, delete: destroy ? changes.length : 0, replace: 0 },
        hasDestroy: destroy && changes.length > 0,
      };
    },
    apply: async (dir, _file, approval) => {
      const hash = approval.approvedPlanHash;
      if (failApply.log !== undefined) return { ok: false, outputs: {}, log: failApply.log };
      applied.push(hash);
      if (approval.allowDestroy === true) {
        infra.up = false;
        made.resources = [];
        Object.assign(runs, { web: 0, workers: {}, jobs: {} });
        current = undefined;
        await writeManagedState(h.deps, { infra: { dir: relativeDir(dir) } } as never, {
          resources: [],
        });
        return { ok: true, outputs: {}, log: "Destroy complete!" };
      }
      if (!infra.up) {
        const names = Object.values(workers).filter((name) => name !== undefined);
        // Google Cloud gives a worker its first copies with the first deploy.
        const copies = id === "gcp" ? 0 : 2;
        Object.assign(runs, {
          web: 1,
          workers: Object.fromEntries(names.map((n) => [n, copies])),
          jobs: Object.fromEntries(scheduled.map((n) => [n, 1])),
        });
      }
      infra.up = true;
      infra.bound = (await textOf(dir)).includes('"azurerm_container_app_custom_domain"');
      if (id === "azure") made.resources = ["azurerm_container_app.app"];
      current = hash;
      await writeManagedState(h.deps, { infra: { dir: relativeDir(dir) } } as never);
      return { ok: true, outputs, log: "Apply complete!" };
    },
    output: async () => (infra.up ? outputs : {}),
  };
  const relativeDir = (dir: string) => join("opscrew", "infra", basename(dir));

  // One engine for both sides, told apart by the folder. `--finish` deletes the old one whole.
  const oldId = h.engine.state.servers.server?.id;
  const destroyer = new ScriptedDestroyEngine({
    resources: deployedResources({ dns: dns === "cloudflare", provider: h.from }),
    ...(oldId === undefined ? {} : { serverId: oldId }),
  });
  const ending = { on: false };
  const moving = (dir: unknown) => typeof dir === "string" && dir.includes("-moving");
  const sides = new Proxy(h.engine as unknown as IacEngine, {
    get: (server, name) => {
      const target = ending.on ? destroyer : server;
      const old = Reflect.get(target, name, target) as unknown;
      const theirs = (engine as unknown as Record<PropertyKey, unknown>)[name];
      if (typeof old !== "function" || typeof theirs !== "function") return old;
      return (...args: unknown[]) => {
        const at = moving(args[0]);
        const run = async () =>
          at ? theirs(...args) : (old as (...a: unknown[]) => unknown).apply(target, args);
        const changing = ["apply", "stateRemove", "importResource"].includes(String(name));
        return changing ? effect(`${String(name)} ${at ? "there" : "here"}`, run) : run();
      };
    },
  });

  const token = fakeSecret("cloudflare-token", "cloud-move");
  const accounts = fakeCloudflareAccounts({
    accounts: [{ name: "Main", token }],
    zones: [{ name: "example.com", account: "Main" }],
  });
  const zone = accounts.zone("example.com", "Main");
  if (dns === "cloudflare") {
    const own = { name: DOMAIN, proxied: true, comment: OPSCREW_MANAGED_COMMENT };
    accounts.addRecord(zone, { ...own, type: "A", content: SERVER_IPV4 });
    accounts.addRecord(zone, { ...own, type: "AAAA", content: SERVER_IPV6 });
  }
  /**
   * Where the user's own DNS sends the domain, and whether it proves the domain to the cloud; `hidden`
   * when a proxy's addresses are all that is seen of it.
   */
  const byHand = { proved: false, moved: false, hidden: false };
  /** Cloudflare answers no question. */
  const lost: { reads?: boolean } = {};
  const atCloud = () =>
    dns === "cloudflare"
      ? zone.records.some(({ type, content }) => type === there.record && content === there.address)
      : byHand.moved;
  const atCloudflare: typeof accounts.fetch = async (input, init) => {
    const { method = "GET" } = init ?? {};
    if (method !== "GET") {
      if (fail.dns === true) throw new Error("Cloudflare doesn't answer");
      return effect(`Cloudflare ${method}`, () => accounts.fetch(input, init));
    }
    alive();
    if (lost.reads === true) throw new Error("Cloudflare doesn't answer");
    return accounts.fetch(input, init);
  };
  const { sleep, now } = h.services;
  const provedHere = () =>
    dns === "cloudflare"
      ? zone.records.some((one) => normal(one.name) === normal(there.proof.name))
      : byHand.proved;
  const normal = (name: string) => name.replace(/\.$/, "").toLowerCase();
  const probes: CloudProbeInput[] = [];
  Object.assign(h.services, {
    engine: async () => sides,
    sharedCloudflare: new CloudflareClient({ token, fetch: atCloudflare, sleep: async () => {} }),
    resolve: async (name: string) =>
      name === there.address
        ? ["198.51.100.77"]
        : byHand.hidden
          ? ["104.16.0.9"]
          : atCloud() ? ["198.51.100.77"] : dns === "cloudflare" ? ["104.16.0.1"] : [SERVER_IPV4],
    resolveCname: async (name: string) => {
      if (id === "azure" && name === DOMAIN && atCloud()) return [there.address];
      if (id !== "azure" && provedHere() && normal(name) === normal(there.proof.name)) {
        return [there.proof.value];
      }
      throw new Error("queryCname ENOTFOUND");
    },
    resolveTxt: async (name: string) => {
      if (id === "azure" && provedHere() && normal(name) === normal(there.proof.name)) {
        return [["VERIFICATION", "-ID"]];
      }
      throw new Error("queryTxt ENOTFOUND");
    },
    cloudProbe: async (input: CloudProbeInput) => {
      probes.push(input);
      return works() ? 200 : 503;
    },
    sleep,
    now,
  });
  h.env.CLOUDFLARE_API_TOKEN = token;
  h.deps.redactor.addLiteral(token, "CLOUDFLARE_API_TOKEN");
  const outside = h.deps.fetch;
  h.deps.fetch = async (input, init) => {
    const { hostname } = new URL(String(input));
    if (hostname === "api.cloudflare.com") return atCloudflare(input, init);
    if (id === "azure" && hostname === DOMAIN && atCloud() && !infra.bound) {
      throw new Error("no certificate for this name");
    }
    if (hostname === there.address || (hostname === DOMAIN && atCloud())) {
      return new Response("ok", { status: works() ? 200 : 503 });
    }
    return outside(input, init);
  };

  // The workflow of the cloud, once merged, deploys there; the server's own one deploys nothing here.
  const deploys = { conclusion: "success" };
  h.github.waitForWorkflowRun = async (_owner, _repo, { runId }) => {
    if (deploys.conclusion === "success") {
      app.deployed = true;
      app.saw.push(data.app);
      for (const [name, count] of Object.entries({ ...runs.workers, ...runs.jobs })) {
        // Azure's deploy leaves a stopped one as it is.
        if (count > 0 || id !== "azure") filled.add(name);
        if (id === "gcp" && name in runs.workers && !held.has(name)) runs.workers[name] = 2;
      }
    }
    return { id: runId, conclusion: deploys.conclusion, htmlUrl: "https://github.com/acme/shop/runs/99" };
  };

  if (h.deps.interactive === false) {
    const usual = cliAnswer(() => h.cli);
    h.handler.answer = (request) => {
      const { approve, confirm } = h.cli;
      if (request.kind === "repo-write") return true;
      if (request.kind !== "cloudflare-apply" && request.kind !== "host-apply") {
        return usual(request);
      }
      if (approve === undefined || approve !== request.planHash) return false;
      if (request.confirmPhrase === undefined) return true;
      return confirm === request.confirmPhrase
        ? { approved: true, confirmation: confirm }
        : false;
    };
  }

  return {
    ...h,
    accounts,
    app,
    applied,
    atCloud,
    besideWorks,
    both,
    bucket,
    byHand,
    clashes,
    cloud,
    data,
    deploys,
    destroyer,
    effect,
    ending,
    engineThere: engine,
    fail,
    failApply,
    filled,
    infra,
    jobs,
    kill,
    lost,
    oldBeside,
    runs,
    stops,
    probes,
    sent,
    store,
    workflow,
    zone,
    /** Merges OpsCrew's pull request, as the user does on GitHub. */
    merge: async () => {
      await h.git(h.bare, "update-ref", "refs/heads/main", "refs/heads/opscrew/deploy-setup");
      for (const [name, value] of Object.entries(there.variables)) {
        h.github.variables.set(name, value);
      }
      await h.git(h.root, "fetch", h.bare, "main");
      await h.git(h.root, "checkout", "-B", "main", "FETCH_HEAD");
    },
  };
}

export type CloudHarness = Awaited<ReturnType<typeof cloudHarness>>;

/** Runs the move until it is switched, merging the workflow's pull request on the way. */
export async function toSwitch(
  h: CloudHarness,
  options: RetargetOptions = {},
): Promise<RetargetResult> {
  const first = await run(h, { to: "aws", ...options });
  expect(first).toMatchObject({ step: "created", done: false });
  await h.merge();
  return run(h);
}

export const planOf = (h: CloudHarness): Promise<DeployPlan> =>
  readArtifact("plan", h.paths.files.plan);

/** The old server. */
export const old = (h: CloudHarness) => h.hosts.host(SERVER_IPV4);

/** The domain's records that send visitors somewhere. */
export const visits = (h: CloudHarness) =>
  h.zone.records
    .filter(({ name, type }) => name === DOMAIN && type !== "CAA")
    .map(({ type, content }) => `${type} ${content}`);

export const finish = (h: CloudHarness, options = {}) => {
  h.ending.on = true;
  return finishRetarget(h.deps, { services: h.services, confirm: h.confirm, ...options }).finally(
    () => {
      h.ending.on = false;
    },
  );
};

export const abort = (h: CloudHarness, options = {}) =>
  abortRetarget(h.deps, { services: h.services, confirm: h.confirm, ...options });
