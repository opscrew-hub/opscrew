import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DEPLOY_PAUSED_VARIABLE, releaseVariables, workerVariables } from "@opscrew/iac-templates";
import {
  type DeployPlan,
  DeployPlanSchema,
  type PlanService,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../../context";
import { appEnvOf, scaledWorld, switchWorld } from "../../replica/__fixtures__/switch";
import { promoteReplica } from "../../replica/promote";
import { appEnvText, copyServerAppEnv, parseDotenv, writeRenderedFiles } from "../../shared";
import { generatedValuesFile } from "../../shared/app-secrets";
import { updateServerAddresses } from "../../shared/server-record";
import { deploymentFiles, recordedRenderContext } from "../render";
import { type RunProvisionOptions, runProvision } from "../run";

/** The branch OpsCrew proposes its files on. */
export const SETUP = "opscrew/deploy-setup";
/** What the disk's edge files hold that a render without Cloudflare can't know. */
export const RANGE = "192.0.2.0/24";

/** Where the second database runs, then its standby. */
const SECOND_SERVERS = ["data-2", "standby-2"];

/** `db2`, as `db` but on servers of its own: one address takes one PostgreSQL. */
function secondDatabase(db: PlanService): PlanService {
  return {
    ...db,
    name: "db2",
    variable: "REPORTS_URL",
    server: "data-2",
    ...(db.replica === undefined ? {} : { replica: { ...db.replica, server: "standby-2" } }),
  };
}

/**
 * The app `shop` with `db`'s standby, whose zone is on its way to another Cloudflare account
 * (`step`), as its last provision left it: the files committed and on `main`, the deploy secrets
 * on GitHub. `scaled` adds copies on other servers, `pooled` a pooler and separate logins,
 * `second` another database (`db2`, `REPORTS_URL`) on `data-2` with its standby on `standby-2`.
 * `values` are further settings the app runs with, `env` further variables of the plan, `change`
 * the last word on the plan, and `generated` further values of the generated ones' file, with
 * `prepare` writing what else this computer holds before the files are rendered.
 */
export async function movingWorld(
  o: {
    step?: "prepared" | "adopted";
    scaled?: boolean;
    pooled?: boolean;
    second?: boolean;
    moving?: boolean;
    values?: Record<string, string>;
    env?: DeployPlan["app"]["env"];
    change?: (plan: DeployPlan) => DeployPlan;
    generated?: Record<string, unknown>;
    prepare?: (deps: PhaseDeps) => Promise<void>;
  } = {},
) {
  const scaled = o.scaled === true ? await scaledWorld() : undefined;
  const w = scaled ?? (await switchWorld());
  const { step = "prepared" } = o;
  const current = await readArtifact("plan", w.deps.paths.files.plan);
  const databases = (services: readonly PlanService[]) =>
    services.flatMap((s) =>
      s.name === "db" && o.second === true ? [s, secondDatabase(s)] : [s],
    );
  const { network, servers = [] } = current;
  const [target] = servers.map((server) => server.target);
  const { deployment } = current;
  const standby = deployment.replicas?.db;
  const parsed = DeployPlanSchema.parse({
    ...current,
    app: { ...current.app, env: [...current.app.env, ...(o.env ?? [])] },
    dns: {
      provider: "cloudflare",
      domain: "shop.example.com",
      proxied: true,
      www: false,
      zone: "example.com",
    },
    ...(o.second === true && standby !== undefined && network !== undefined
      ? {
          servers: [...servers, ...SECOND_SERVERS.map((name) => ({ name, target }))],
          network: {
            ...network,
            members: [
              ...network.members,
              ...SECOND_SERVERS.map((name, at) => ({
                name,
                address: (network.range ?? "").replace(/\.0\/\d+$/, `.${210 + at}`),
                port: 51820,
                publicKey: `${"XY"[at]?.repeat(42)}A=`,
              })),
            ],
          },
          deployment: {
            ...deployment,
            placement: { ...deployment.placement, db2: "data-2" },
            replicas: { db: standby, db2: { ...standby, server: "standby-2" } },
          },
        }
      : {}),
    services: databases(current.services).map((s) =>
      s.name === "db" && o.pooled === true
        ? { ...s, options: { ...s.options, pooler: "pgbouncer", logins: "separate" } }
        : s,
    ),
    ...(o.moving === false
      ? {}
      : {
          cloudflareMove: {
            zone: "example.com",
            from: { accountId: "a".repeat(32), zoneId: "b".repeat(32) },
            to: { accountId: "c".repeat(32), zoneId: "d".repeat(32) },
            dsAtStart: false,
            step,
            startedAt: "2026-10-10T10:00:00.000Z",
            preparedAt: "2026-10-10T10:40:00.000Z",
          },
        }),
  });
  const plan = o.change === undefined ? parsed : DeployPlanSchema.parse(o.change(parsed));
  await writeArtifact("plan", w.deps.paths.files.plan, plan);
  if (o.second === true) {
    await updateServerAddresses(w.deps.paths, (known) => ({
      ...known,
      servers: {
        ...known.servers,
        "data-2": { ipv4: "192.0.2.81" },
        "standby-2": { ipv4: "192.0.2.82" },
      },
    }));
  }
  const passwords = {
    ...w.secrets.db,
    "runtime-password": randomBytes(16).toString("hex"),
    "owner-password": randomBytes(16).toString("hex"),
  };
  const services = { db: passwords, ...(o.second === true ? { db2: passwords } : {}) };
  await writeFile(
    generatedValuesFile(w.deps),
    JSON.stringify({ ...o.generated, dbPassword: services.db.password, services }),
  );
  await o.prepare?.(w.deps);
  const secret = (_service: PlanService, name: string) => services.db[name as "password"] ?? "";
  const env = appEnvOf(plan, services, o.values);
  w.state.app.files.set("app.env", env);
  if (o.pooled === true) {
    w.state.app.files.set("release.db.env", appEnvText(releaseVariables(plan, secret)));
    w.state.app.files.set("worker.db.env", appEnvText(workerVariables(plan, secret)));
    for (const [server, copy] of [
      ["web-2", scaled?.web2],
      ["w-2", scaled?.w2],
    ] as const) {
      if (copy === undefined) continue;
      const app = Object.fromEntries(parseDotenv(env));
      const values = { app, build: {}, services };
      copy.files.set("app.env", copyServerAppEnv(plan, { values }, server));
      copy.files.set("worker.db.env", appEnvText(workerVariables(plan, secret, server)));
    }
  }
  w.github.secrets.set("OPSCREW_APP_ENV", env);

  // The files as provision wrote them, with Cloudflare's ranges in the edge's.
  const { context, values } = await recordedRenderContext(w.deps, plan, {
    github: { owner: "acme", repo: "shop" },
  });
  await writeRenderedFiles(
    w.root,
    deploymentFiles(
      plan,
      { ...context, cloudflare: { zoneId: "b".repeat(32) }, cloudflareRanges: [RANGE] },
      values,
    ),
    { version: w.deps.version },
  );
  await w.git(w.root, "add", "-A", "opscrew", ".github");
  await w.git(w.root, "commit", "-q", "-m", "deployment");
  await w.git(w.root, "push", "-q", "origin", "main");

  /** What `main` holds on GitHub, by path. */
  const onMain = new Map<string, string>();
  const readMain = async () => {
    onMain.clear();
    for (const path of (await w.git(w.root, "ls-files", "opscrew", ".github")).split("\n")) {
      onMain.set(path, await readFile(join(w.root, path), "utf8"));
    }
  };
  await readMain();
  const { github } = w;
  const create = github.createPullRequest.bind(github);
  Object.assign(github, {
    fileText: async (_owner: string, _repo: string, path: string, ref: string) =>
      ref === "main" ? onMain.get(path) : undefined,
    createPullRequest: async (input: Parameters<typeof create>[0]) => {
      const pull = await create(input);
      github.openPulls.set(input.head, pull);
      return pull;
    },
  });
  /** Merges the pull request, and pulls `main` here. */
  const merge = async () => {
    await w.git(w.root, "checkout", "-q", "main");
    await w.git(w.root, "merge", "-q", "--ff-only", SETUP);
    await w.git(w.root, "push", "-q", "origin", "main");
    github.openPulls.clear();
    await readMain();
  };
  const refused = (what: string) => async () => {
    throw new Error(`${what} was reached.`);
  };
  /** The primary's server is gone, and `db`'s standby there promoted. */
  const promote = async (db = "db") => {
    w.state.data.unreachable = true;
    w.state.standby.inRecovery = true;
    const promoted = await promoteReplica(w.deps, { db, services: w.services });
    w.handler.requests.length = 0;
    w.log.length = 0;
    w.deps.reporter.lines.length = 0;
    return promoted;
  };
  /** What a promotion of `db2` leaves, whose servers have no fakes: its plan and the app's settings. */
  const promoteSecond = async () => {
    const now = await readArtifact("plan", w.deps.paths.files.plan);
    const promoted = DeployPlanSchema.parse({
      ...now,
      services: now.services.map((s) =>
        s.name === "db2"
          ? { ...s, server: "standby-2", replica: { ...s.replica, server: "data-2" } }
          : s,
      ),
      deployment: {
        ...now.deployment,
        placement: { ...now.deployment.placement, db2: "standby-2" },
        replicas: {
          ...now.deployment.replicas,
          db2: { server: "data-2", major: 17, fencedAt: w.deps.clock.now().toISOString() },
        },
      },
    });
    await writeArtifact("plan", w.deps.paths.files.plan, promoted);
    w.state.app.files.set("app.env", appEnvOf(promoted, services, o.values));
    return promoted;
  };
  const provision = (options: RunProvisionOptions = {}) =>
    runProvision(w.deps, {
      ...options,
      services: {
        ...w.services,
        engine: refused("The engine"),
        provider: { configured: true, verify: refused("The server provider") },
        ...options.services,
      },
    });
  return {
    ...w,
    plan,
    /** The generated passwords, by service. */
    services,
    /** What the phases reach. */
    phaseServices: w.services,
    secret,
    onMain,
    merge,
    promote,
    promoteSecond,
    provision,
  };
}

export type MovingWorld = Awaited<ReturnType<typeof movingWorld>>;

/** The entry of `shop/prod` in the deploys' pause. */
export const pauseOf = (w: MovingWorld) =>
  (JSON.parse(w.github.variables.get(DEPLOY_PAUSED_VARIABLE) ?? "{}") as Record<string, unknown>)[
    "shop/prod"
  ];
