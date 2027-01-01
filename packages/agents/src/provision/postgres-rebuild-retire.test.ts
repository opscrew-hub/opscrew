import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ApprovalRequest, RemoteExec } from "@opscrew/contracts";
import { DEPLOY_PAUSED_VARIABLE, IMAGES } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema, postgresGenerationFolder } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { generatedValuesFile } from "../shared/app-secrets";
import { setDeployPause } from "../shared/deploy-pause";
import {
  createProject,
  createTestPhaseDeps,
  FakeGitHub,
  projectRunner,
  ScriptedApprovalHandler,
  testPlan,
} from "../testing";
import {
  buildRetirePlan,
  chooseMigratedPostgres,
  isAllowedRetainedName,
  parseRetireScan,
  retirePostgresSource,
  retireRemoveScript,
  retireScanScript,
} from "./postgres-rebuild-retire";
import { pendingPostgresFile } from "./postgres-rebuild-stage";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  }
});

const GENERATION = "a".repeat(64);
const WINDOW = "b".repeat(64);
const CONTAINER = "c".repeat(64);

function migratedPlan(generation = GENERATION): DeployPlan {
  const base = testPlan({ deployed: true });
  return DeployPlanSchema.parse({
    ...base,
    services: base.services.map((s) =>
      s.kind === "postgres"
        ? { ...s, version: "17", options: { logins: "separate", extensions: ["vector"] } }
        : s,
    ),
    deployment: {
      ...base.deployment,
      postgresDataGenerations: { db: generation },
    },
  });
}

function scanStdout(
  plan: DeployPlan,
  overrides: {
    containers?: number;
    container?: string;
    image?: string;
    dataMount?: string;
    ready?: "yes" | "no";
    activeMounts?: readonly string[];
    artifacts?: readonly { name: string; kind: "dir" | "file"; sizeBytes: number }[];
  } = {},
): string {
  const containers = overrides.containers ?? 1;
  if (containers !== 1) return `containers=${containers}\n`;
  const generation = plan.deployment.postgresDataGenerations?.db ?? GENERATION;
  const liveFolder = postgresGenerationFolder(plan.app.name, "db", generation);
  const lines = [
    "containers=1",
    `container=${overrides.container ?? CONTAINER}`,
    `image=${overrides.image ?? IMAGES.pgvector.ref}`,
    `dataMount=${overrides.dataMount ?? `bind:${liveFolder}`}`,
    `ready=${overrides.ready ?? "yes"}`,
    ...(overrides.activeMounts ?? [liveFolder]).map((m) => `activeMount=${m}`),
    ...(
      overrides.artifacts ?? [
        { name: `db.original-${WINDOW}`, kind: "dir", sizeBytes: 524_288_000 },
        { name: "db.pgvector-17", kind: "dir", sizeBytes: 104_857_600 },
        { name: ".opscrew-rebuild-db.dump", kind: "file", sizeBytes: 26_214_400 },
      ]
    ).map((a) => `artifact=${a.name}|${a.kind}|${a.sizeBytes}`),
  ];
  return `${lines.join("\n")}\n`;
}

async function setupProject(
  plan: DeployPlan,
  options: {
    answer?: (req: ApprovalRequest) => boolean;
    remote?: RemoteExec;
    github?: FakeGitHub;
    generatedGenerations?: Record<string, string> | null;
  } = {},
) {
  const created = await createProject(plan);
  tempDirs.push(created.root);
  const handler = new ScriptedApprovalHandler(options.answer ?? (() => true));
  const deps = await createTestPhaseDeps({
    root: created.root,
    env: { ...process.env, OPSCREW_HOME: join(created.root, ".home") },
    runner: projectRunner(),
    approvalHandler: handler,
  });
  const generations =
    options.generatedGenerations === undefined
      ? plan.deployment.postgresDataGenerations
      : options.generatedGenerations;
  if (generations !== null && generations !== undefined) {
    const valuesPath = generatedValuesFile(deps);
    await mkdir(dirname(valuesPath), { recursive: true });
    await writeFile(valuesPath, JSON.stringify({ postgresDataGenerations: generations }), "utf8");
  }
  const github = options.github ?? new FakeGitHub();
  return { ...created, deps, handler, github };
}

describe("opscrew db retire-source (045)", () => {
  it("strictly allowlists retained names and never matches the live generation or fence marker", () => {
    // Standard layout
    expect(isAllowedRetainedName("db", `db.original-${WINDOW}`, false)).toBe(true);
    expect(isAllowedRetainedName("db", "db.pgvector-17", false)).toBe(true);
    expect(isAllowedRetainedName("db", ".opscrew-rebuild-db.dump", false)).toBe(true);
    expect(isAllowedRetainedName("db", "db", false)).toBe(false);
    expect(isAllowedRetainedName("db", `db.pgvector-17-${GENERATION}`, false)).toBe(false);
    expect(isAllowedRetainedName("db", "../other", false)).toBe(false);

    // Private layout
    expect(isAllowedRetainedName("db", "data", true)).toBe(true);
    expect(isAllowedRetainedName("db", "source.dump", true)).toBe(true);
    expect(isAllowedRetainedName("db", `cutover-${WINDOW}`, true)).toBe(true);
    expect(isAllowedRetainedName("db", `window-${WINDOW}`, true)).toBe(true);
    expect(isAllowedRetainedName("db", `returned-${WINDOW}`, true)).toBe(true);
    expect(isAllowedRetainedName("db", `live-${GENERATION}`, true)).toBe(false);
    expect(isAllowedRetainedName("db", "live-anything", true)).toBe(false);
  });

  it("refuses when no migrated generation is recorded", () => {
    const plan = testPlan({ deployed: true });
    expect(() => chooseMigratedPostgres(plan, undefined)).toThrow(
      /no PostgreSQL service.*migrated data generation/i,
    );
    expect(() => chooseMigratedPostgres(plan, "db")).toThrow(/has no migrated PostgreSQL data/i);
  });

  it("lists exact folders, archives and sizes, requires allowDestroy + typed db name, and retires cleanly", async () => {
    const plan = migratedPlan();
    const commands: string[] = [];
    const remote: RemoteExec = {
      host: "198.51.100.10",
      async run(_cmd, opts) {
        const body = opts?.input ?? _cmd;
        commands.push(body);
        if (body.includes(".opscrew-postgres-release.json")) {
          return { exitCode: 0, stdout: "absent\n", stderr: "" };
        }
        if (body.includes("du -sb")) {
          return { exitCode: 0, stdout: scanStdout(plan), stderr: "" };
        }
        if (body.includes("rm -rf --")) {
          return { exitCode: 0, stdout: "retired 3\n", stderr: "" };
        }
        throw new Error(`Unexpected remote command: ${body.slice(0, 120)}`);
      },
    };
    const { deps, handler, github } = await setupProject(plan, { remote });

    const result = await retirePostgresSource(deps, {
      services: { github, postgresRebuildRemote: async () => remote },
    });

    expect(result.service).toBe("db");
    expect(result.retired).toHaveLength(3);
    expect(result.totalBytes).toBe(524_288_000 + 104_857_600 + 26_214_400);
    expect(result.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(handler.requests).toHaveLength(1);
    const req = handler.requests[0] as ApprovalRequest;
    expect(req.kind).toBe("remote-exec");
    expect(req.allowDestroy).toBe(true);
    expect(req.confirmPhrase).toBe("db");
    expect(req.planHash).toBe(result.hash);
    expect(req.details).toContain(`/srv/data/${plan.app.name}/db.original-${WINDOW}`);
    expect(req.details).toContain(`/srv/data/${plan.app.name}/db.pgvector-17`);
    expect(req.details).toContain(`/srv/data/${plan.app.name}/.opscrew-rebuild-db.dump`);
    expect(req.details).toContain("500.0 MiB");
    expect(req.details).toContain("100.0 MiB");
    expect(req.details).toContain("25.0 MiB");
    expect(req.details).toContain("Typing db approves it.");

    const removeCmd = commands.find((c) => c.includes("rm -rf --")) ?? "";
    expect(removeCmd).toContain(`db.original-${WINDOW}`);
    expect(removeCmd).toContain("db.pgvector-17");
    expect(removeCmd).toContain(".opscrew-rebuild-db.dump");
    expect(removeCmd).not.toContain(`rm -rf -- /srv/data/${plan.app.name}/db `);
  });

  it("refuses before approval if local checkpoint, host checkpoint, or deploy pause is still open", async () => {
    const plan = migratedPlan();
    const { deps, handler, github } = await setupProject(plan);
    const noHostCheckpoint: RemoteExec = {
      host: "198.51.100.10",
      async run() {
        return { exitCode: 0, stdout: "absent\n", stderr: "" };
      },
    };

    // 1. Deploy pause still open
    await setDeployPause(
      deps,
      { api: github, owner: "acme", repo: "shop" },
      plan,
      { reason: "postgres-rebuild", hash: GENERATION, since: "2026-12-03T00:00:00Z" },
      true,
    );
    await expect(
      retirePostgresSource(deps, {
        services: { github, postgresRebuildRemote: async () => noHostCheckpoint },
      }),
    ).rejects.toThrow(/deploy pause is still open/i);
    expect(handler.requests).toHaveLength(0);
    github.variables.delete(DEPLOY_PAUSED_VARIABLE);

    // 2. Host checkpoint still open
    const withHostCheckpoint: RemoteExec = {
      host: "198.51.100.10",
      async run() {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            app: plan.app.name,
            environment: "default",
            service: "db",
            branch: "main",
            stage: GENERATION,
            rehearsal: GENERATION,
            archive: GENERATION,
            sourceCompose: GENERATION,
            targetCompose: GENERATION,
            targetPlan: GENERATION,
            workflow: GENERATION,
            sourceWorkflow: GENERATION,
            snapshot: { source: GENERATION, target: GENERATION },
            workflowChanges: [],
            base: "a".repeat(40),
            source: {
              container: CONTAINER,
              image: `sha256:${GENERATION}`,
              digests: [`postgres@sha256:${GENERATION}`],
              arch: "amd64",
              mounts: [
                {
                  type: "bind",
                  source: `/srv/data/${plan.app.name}/db`,
                  destination: "/var/lib/postgresql/data",
                },
              ],
              dataVersion: "17",
              serverVersionNum: 170004,
              encoding: "UTF8",
              collate: "en_US.utf8",
              ctype: "en_US.utf8",
              localeProvider: "c",
              collationVersion: "",
              roles: ["app", "app_owner", "app_runtime"],
              otherRoles: 0,
              otherDatabases: 0,
              postgresObjects: 0,
              templateObjects: 0,
              roleSettings: 0,
              tablespaces: 0,
              slots: 0,
              senders: 0,
              prepared: 0,
              subscriptions: 0,
              publications: 0,
              eventTriggers: 0,
              extensions: ["plpgsql"],
              databaseOwner: "app_owner",
              publicOwner: "app_owner",
              sizeBytes: 1000,
              freeBytes: 10_000_000_000,
              candidate: "absent",
              dump: "absent",
              clients: {},
            },
          }),
          stderr: "",
        };
      },
    };
    await expect(
      retirePostgresSource(deps, {
        services: { github, postgresRebuildRemote: async () => withHostCheckpoint },
      }),
    ).rejects.toThrow(/checkpoint is still open on the server/i);
    expect(handler.requests).toHaveLength(0);

    // 3. Local pending checkpoint still exists
    const pendingPath = pendingPostgresFile(deps);
    await mkdir(dirname(pendingPath), { recursive: true });
    const hostResult = await withHostCheckpoint.run("sh -s");
    await writeFile(pendingPath, hostResult.stdout);
    await expect(
      retirePostgresSource(deps, {
        services: { github, postgresRebuildRemote: async () => noHostCheckpoint },
      }),
    ).rejects.toThrow(/checkpoint is still open on this machine/i);
    expect(handler.requests).toHaveLength(0);
  });

  it("refuses before approval if the new generation is not verified live (wrong mount, image, or pg_isready)", async () => {
    const plan = migratedPlan();
    for (const [overrides, expected] of [
      [{ containers: 0 }, /0 running containers/i],
      [{ image: IMAGES.postgres.ref }, /pinned pgvector image/i],
      [
        { image: `pgvector/pgvector:0.8.7-pg17-trixie@sha256:${"e".repeat(64)}` },
        /pinned pgvector image/i,
      ],
      [
        { dataMount: `bind:/srv/data/${plan.app.name}/db` },
        /does not mount its verified generation/i,
      ],
      [{ ready: "no" as const }, /pg_isready/i],
    ] as const) {
      const remote: RemoteExec = {
        host: "198.51.100.10",
        async run(_cmd, opts) {
          const body = opts?.input ?? _cmd;
          if (body.includes(".opscrew-postgres-release.json")) {
            return { exitCode: 0, stdout: "absent\n", stderr: "" };
          }
          return { exitCode: 0, stdout: scanStdout(plan, overrides), stderr: "" };
        },
      };
      const { deps, handler, github } = await setupProject(plan, { remote });
      await expect(
        retirePostgresSource(deps, {
          services: { github, postgresRebuildRemote: async () => remote },
        }),
      ).rejects.toThrow(expected);
      expect(handler.requests).toHaveLength(0);
    }
  });

  it("accepts the pgvector image of an earlier release, and checks for that same one before it removes (124)", async () => {
    const plan = migratedPlan();
    // As 0.2.17 and earlier releases pinned it, and this release's under another tag.
    for (const image of [
      "pgvector/pgvector:0.8.7-pg17-trixie@sha256:89947206f52eac3a9df9b663df7e76987cbdc623be6576b3a524953d568700d7",
      IMAGES.pgvector.ref.replace(/:[^:@]+@/, ":pg17@"),
    ]) {
      let removal = "";
      const remote: RemoteExec = {
        host: "198.51.100.10",
        async run(_cmd, opts) {
          const body = opts?.input ?? _cmd;
          if (body.includes(".opscrew-postgres-release.json"))
            return { exitCode: 0, stdout: "absent\n", stderr: "" };
          if (body.includes("rm -rf --")) {
            removal = body;
            return { exitCode: 0, stdout: "retired 3\n", stderr: "" };
          }
          return { exitCode: 0, stdout: scanStdout(plan, { image }), stderr: "" };
        },
      };
      const { deps, handler, github } = await setupProject(plan, { remote });
      const result = await retirePostgresSource(deps, {
        services: { github, postgresRebuildRemote: async () => remote },
      });
      expect(result.retired).toHaveLength(3);
      expect(handler.requests[0]?.details).toContain(`running ${image}, mounting`);
      expect(removal).toContain(`= '${image}' ] || exit 1`);
      expect(removal).not.toContain(IMAGES.pgvector.ref);
    }
  });

  it("returns alreadyClean cleanly when no retained artifacts remain", async () => {
    const plan = migratedPlan();
    const remote: RemoteExec = {
      host: "198.51.100.10",
      async run(_cmd, opts) {
        const body = opts?.input ?? _cmd;
        if (body.includes(".opscrew-postgres-release.json")) {
          return { exitCode: 0, stdout: "absent\n", stderr: "" };
        }
        return { exitCode: 0, stdout: scanStdout(plan, { artifacts: [] }), stderr: "" };
      },
    };
    const { deps, handler, github } = await setupProject(plan, { remote });
    const result = await retirePostgresSource(deps, {
      services: { github, postgresRebuildRemote: async () => remote },
    });
    expect(result.alreadyClean).toBe(true);
    expect(result.retired).toEqual([]);
    expect(handler.requests).toHaveLength(0);
  });

  it("protects live-<hash> on private layout and generates safe scan/remove scripts", () => {
    const privateGen = `private-${GENERATION}`;
    const plan = migratedPlan(privateGen);
    const scanScript = retireScanScript(plan.app.name, "db", privateGen);
    expect(scanScript).toContain("live-*) continue");
    const parsed = parseRetireScan(
      plan.app.name,
      "db",
      privateGen,
      scanStdout(plan, {
        artifacts: [
          { name: `live-${GENERATION}`, kind: "dir", sizeBytes: 999_999 },
          { name: "data", kind: "dir", sizeBytes: 100_000 },
          { name: "source.dump", kind: "file", sizeBytes: 50_000 },
        ],
      }),
    );
    expect(parsed.artifacts.map((a) => a.name)).toEqual(["data", "source.dump"]);

    const built = buildRetirePlan({
      plan,
      environment: "production",
      service: "db",
      generation: privateGen,
      liveFolder: postgresGenerationFolder(plan.app.name, "db", privateGen),
      container: CONTAINER,
      image: IMAGES.pgvector.ref,
      artifacts: parsed.artifacts,
      isPrivate: true,
    });
    expect(built.hash).toMatch(/^[0-9a-f]{64}$/);
    const remove = retireRemoveScript({
      plan,
      service: "db",
      generation: privateGen,
      container: CONTAINER,
      image: IMAGES.pgvector.ref,
      artifacts: parsed.artifacts,
    });
    expect(remove).toContain("live-*) exit 1");
    expect(remove).toContain("'data' 'source.dump'");
  });

  it("stops cleanly when approval is declined and deletes nothing", async () => {
    const plan = migratedPlan();
    let removed = false;
    const remote: RemoteExec = {
      host: "198.51.100.10",
      async run(_cmd, opts) {
        const body = opts?.input ?? _cmd;
        if (body.includes(".opscrew-postgres-release.json")) {
          return { exitCode: 0, stdout: "absent\n", stderr: "" };
        }
        if (body.includes("rm -rf --")) {
          removed = true;
          return { exitCode: 0, stdout: "retired 3\n", stderr: "" };
        }
        return { exitCode: 0, stdout: scanStdout(plan), stderr: "" };
      },
    };
    const { deps, github } = await setupProject(plan, { remote, answer: () => false });
    await expect(
      retirePostgresSource(deps, {
        services: { github, postgresRebuildRemote: async () => remote },
      }),
    ).rejects.toMatchObject({ code: "APPROVAL_REFUSED" });
    expect(removed).toBe(false);
  });

  it("refuses before scanning or approval when generated_values.postgresDataGenerations is missing or mismatched", async () => {
    const plan = migratedPlan();
    let remoteCalled = false;
    const remote: RemoteExec = {
      host: "198.51.100.10",
      async run() {
        remoteCalled = true;
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    };
    for (const generatedGenerations of [null, { db: "d".repeat(64) }] as const) {
      const { deps, handler, github } = await setupProject(plan, {
        remote,
        generatedGenerations: generatedGenerations === null ? null : { ...generatedGenerations },
      });
      await expect(
        retirePostgresSource(deps, {
          services: { github, postgresRebuildRemote: async () => remote },
        }),
      ).rejects.toThrow(/verified PostgreSQL data generation recorded/i);
      expect(handler.requests).toHaveLength(0);
      expect(remoteCalled).toBe(false);
    }
  });

  it("refuses before approval when a retained path is mounted by a running container", async () => {
    const plan = migratedPlan();
    const liveFolder = postgresGenerationFolder(plan.app.name, "db", GENERATION);
    const retainedMount = `/srv/data/${plan.app.name}/db.original-${WINDOW}`;
    const remote: RemoteExec = {
      host: "198.51.100.10",
      async run(_cmd, opts) {
        const body = opts?.input ?? _cmd;
        if (body.includes(".opscrew-postgres-release.json")) {
          return { exitCode: 0, stdout: "absent\n", stderr: "" };
        }
        return {
          exitCode: 0,
          stdout: scanStdout(plan, { activeMounts: [liveFolder, retainedMount] }),
          stderr: "",
        };
      },
    };
    const { deps, handler, github } = await setupProject(plan, { remote });
    await expect(
      retirePostgresSource(deps, {
        services: { github, postgresRebuildRemote: async () => remote },
      }),
    ).rejects.toThrow(/currently mounted by a running container/i);
    expect(handler.requests).toHaveLength(0);
  });

  it("refuses and deletes nothing when artifacts or live container drift between approval and removal", async () => {
    const plan = migratedPlan();
    let scans = 0;
    let removed = false;
    const remote: RemoteExec = {
      host: "198.51.100.10",
      async run(_cmd, opts) {
        const body = opts?.input ?? _cmd;
        if (body.includes(".opscrew-postgres-release.json")) {
          return { exitCode: 0, stdout: "absent\n", stderr: "" };
        }
        if (body.includes("rm -rf --")) {
          removed = true;
          return { exitCode: 0, stdout: "retired 3\n", stderr: "" };
        }
        scans++;
        return {
          exitCode: 0,
          stdout: scanStdout(
            plan,
            scans === 1
              ? {}
              : {
                  artifacts: [
                    { name: `db.original-${WINDOW}`, kind: "dir", sizeBytes: 524_288_001 },
                    { name: "db.pgvector-17", kind: "dir", sizeBytes: 104_857_600 },
                    { name: ".opscrew-rebuild-db.dump", kind: "file", sizeBytes: 26_214_400 },
                  ],
                },
          ),
          stderr: "",
        };
      },
    };
    const { deps, handler, github } = await setupProject(plan, { remote });
    await expect(
      retirePostgresSource(deps, {
        services: { github, postgresRebuildRemote: async () => remote },
      }),
    ).rejects.toThrow(/changed after approval/i);
    expect(handler.requests).toHaveLength(1);
    expect(scans).toBe(2);
    expect(removed).toBe(false);
  });

  it("surfaces the full plan-only details and hash without deleting anything", async () => {
    const plan = migratedPlan();
    const liveFolder = postgresGenerationFolder(plan.app.name, "db", GENERATION);
    let removed = false;
    const remote: RemoteExec = {
      host: "198.51.100.10",
      async run(_cmd, opts) {
        const body = opts?.input ?? _cmd;
        if (body.includes(".opscrew-postgres-release.json")) {
          return { exitCode: 0, stdout: "absent\n", stderr: "" };
        }
        if (body.includes("rm -rf --")) {
          removed = true;
          return { exitCode: 0, stdout: "retired 3\n", stderr: "" };
        }
        return { exitCode: 0, stdout: scanStdout(plan), stderr: "" };
      },
    };
    const captured: ApprovalRequest[] = [];
    const created = await createProject(plan);
    tempDirs.push(created.root);
    const deps = await createTestPhaseDeps({
      root: created.root,
      env: { ...process.env, OPSCREW_HOME: join(created.root, ".home") },
      runner: projectRunner(),
      approvalHandler: {
        async request(req) {
          captured.push(req);
          return {
            approved: false,
            approver: "user",
            decidedAt: "2026-12-03T00:00:00.000Z",
            reason: "Stopped before applying (--plan-only).",
          };
        },
      },
    });
    const valuesPath = generatedValuesFile(deps);
    await mkdir(dirname(valuesPath), { recursive: true });
    await writeFile(
      valuesPath,
      JSON.stringify({ postgresDataGenerations: plan.deployment.postgresDataGenerations }),
      "utf8",
    );
    const github = new FakeGitHub();

    await expect(
      retirePostgresSource(deps, {
        services: { github, postgresRebuildRemote: async () => remote },
      }),
    ).rejects.toMatchObject({ code: "APPROVAL_REFUSED" });
    expect(removed).toBe(false);
    expect(captured).toHaveLength(1);
    const planRequest = captured[0] as ApprovalRequest;
    expect(planRequest.details).toContain(`Retire retained PostgreSQL rebuild artifacts for db`);
    expect(planRequest.details).toContain(`Untouched: live generation ${liveFolder}`);
    expect(planRequest.details).toContain(`/srv/data/${plan.app.name}/db.original-${WINDOW}`);
    expect(planRequest.details).toContain(`Total disk space to reclaim: 625.0 MiB`);
    expect(planRequest.details).toContain(`Source retirement hash: ${planRequest.planHash}`);
    expect(planRequest.details).toContain("Typing db approves it.");
  });
});
