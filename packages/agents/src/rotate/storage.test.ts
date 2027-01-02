import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { HostPlan, StorageFacts } from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { exists, type OpsCrewError } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { CREATED_ENV_SECRETS, copyServerEnvSecrets } from "@opscrew/iac-templates";
import {
  type DeployPlan,
  DeployPlanSchema,
  workflowPathFor,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { environmentPaths } from "../environments/paths";
import { inEnvironment } from "../promote/__fixtures__/world";
import type { ExtraOwnServerRun } from "../provision/own";
import { runProvision } from "../provision/run";
import { updateServerAddresses } from "../shared";
import { generatedValuesFile } from "../shared/app-secrets";
import { writePoolRecord } from "../shared/pool-record";
import { ensureDeployKey } from "../shared/ssh-keys";
import { FILES_HOST, FILES_KNOWN_HOSTS, linksPlan } from "../storage-server/__fixtures__/plans";
import { ensureStorageValues } from "../storage-server/values";
import { poolRecordFor } from "../testing/created-servers";
import { createTestPhaseDeps } from "../testing/deps";
import { withCreatedCopies } from "../testing/on-demand";
import { DEPLOY_PAUSES, PromotedWorkflow } from "../testing/registry";
import { SiteGitHub } from "../testing/site-move";
import { withBucket } from "../testing/storage";
import { readAppValues, writeAppValues } from "../values/record";
import { FakePipelines } from "./__fixtures__/pipelines";
import {
  dropExpiredLinkKeys,
  nextStorageLinksFile,
  nextStorageSftpFile,
  pushStorageEnvAndRedeploy,
  pushStorageEnvToPlatform,
  readPendingStorageRotation,
  requireStorageProof,
  rotateStorageLinks,
  rotateStorageSftp,
  STORAGE_LINKS_GRACE_SECONDS,
} from "./storage";

function deterministicRandom(seedByte: number): (size: number) => Buffer {
  return (size) => Buffer.alloc(size, seedByte);
}

function fakeRemote(
  writes: { command: string; input?: string }[],
  failOnWriteNumber?: number,
): RemoteExec {
  let count = 0;
  return {
    host: FILES_HOST,
    run: async (command, options) => {
      count += 1;
      writes.push({ command, ...(options?.input !== undefined ? { input: options.input } : {}) });
      if (failOnWriteNumber !== undefined && count === failOnWriteNumber) {
        return { exitCode: 1, stdout: "", stderr: "injected remote failure", timedOut: false };
      }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
    },
  };
}

function storageFacts(): StorageFacts {
  return {
    owner: "shop",
    user: true,
    edge: true,
    group: { gid: 987, exists: true },
    deploy: { uid: 1001, gid: 1001 },
    allowUsers: [],
    allowGroups: [],
  };
}

function fakeOwnRun(remote: RemoteExec, appliedPlans: HostPlan[]): ExtraOwnServerRun {
  return {
    name: "files",
    session: {
      remote,
      connection: {
        host: FILES_HOST,
        port: 22,
        user: "root",
        agent: false,
        hostKey: FILES_KNOWN_HOSTS,
      },
    } as unknown as ExtraOwnServerRun["session"],
    facts: {} as ExtraOwnServerRun["facts"],
    host: {
      inspect: async () => ({ listeners: [], apps: [], sshd: { ports: [22] } }) as never,
      apply: async (_r, hostPlan) => {
        appliedPlans.push(hostPlan);
        return { applied: hostPlan.steps.map((s) => s.id), skipped: [] };
      },
    },
    verifyLogin: async () => true,
  };
}

describe("rotateStorageLinks (T7613)", () => {
  it("stages next key, writes <new>/<old>, redeploys, writes <new>/<old> <until> (health + 930s), drops expired lines, and leaks zero secrets", async () => {
    const deps = await createTestPhaseDeps();
    const plan = linksPlan();
    await updateServerAddresses(deps.paths, (r) => ({
      ...r,
      servers: { files: { ipv4: FILES_HOST } },
      ownServers: {
        files: {
          host: FILES_HOST,
          port: 22,
          user: "deploy",
          agent: true,
        },
      },
    }));
    const initial = await ensureStorageValues(deps, deterministicRandom(0x11));

    const reports: string[] = [];
    deps.reporter.info = (msg) => reports.push(msg);
    deps.reporter.success = (msg) => reports.push(msg);
    deps.reporter.warn = (msg) => reports.push(msg);

    const healthDate = new Date("2026-12-11T12:00:00.000Z");
    const healthSeconds = Math.floor(healthDate.getTime() / 1000);
    const writes: { command: string; input?: string }[] = [];
    const deployed: { keyId: string; secret: string }[] = [];

    const result = await rotateStorageLinks(deps, plan, {
      remote: () => fakeRemote(writes),
      clock: { now: () => healthDate },
      randomBytes: deterministicRandom(0x22),
      deploy: async (next) => {
        deployed.push(next);
        return healthDate;
      },
    });

    const expectedSecret = Buffer.alloc(32, 0x22).toString("hex");
    expect(result.rotated).toBe(true);
    expect(result.keyId).toBe("k2");
    expect(result.previousKeyId).toBe("k1");
    expect(result.until).toBe(healthSeconds + STORAGE_LINKS_GRACE_SECONDS);
    expect(STORAGE_LINKS_GRACE_SECONDS).toBe(930);

    // 2 writes to links.keys: first <new>, <old>; second <new>, <old> <until>.
    expect(writes).toHaveLength(2);
    expect(writes[0]?.input).toBe(`k2 ${expectedSecret}\nk1 ${initial.secret}\n`);
    expect(writes[1]?.input).toBe(
      `k2 ${expectedSecret}\nk1 ${initial.secret} ${healthSeconds + 930}\n`,
    );
    expect(deployed).toEqual([{ keyId: "k2", secret: expectedSecret }]);

    // Generated values persisted with k2.
    const saved = JSON.parse(await readFile(generatedValuesFile(deps), "utf8")) as {
      storage: { key: number; secret: string };
    };
    expect(saved.storage.key).toBe(2);
    expect(saved.storage.secret).toBe(expectedSecret);

    // Secrets never appear in reporter output, audit log, or remote command text.
    const auditText = JSON.stringify(deps.audit.entries);
    const allText = [...reports, auditText, ...writes.map((w) => w.command), result.planHash].join(
      "\n",
    );
    expect(allText).not.toContain(initial.secret);
    expect(allText).not.toContain(expectedSecret);
  });

  it("resumes from each step after a stop and computes the exact same plan hash", async () => {
    const deps = await createTestPhaseDeps();
    const plan = linksPlan();
    await updateServerAddresses(deps.paths, (r) => ({
      ...r,
      servers: { files: { ipv4: FILES_HOST } },
      ownServers: {
        files: {
          host: FILES_HOST,
          port: 22,
          user: "deploy",
          agent: true,
        },
      },
    }));
    await ensureStorageValues(deps, deterministicRandom(0x11));

    const clock = { now: () => new Date("2026-12-11T15:00:00.000Z") };

    // 1. Plan-only stages the next key and computes hash H.
    const planned = await rotateStorageLinks(deps, plan, {
      planOnly: true,
      clock,
      randomBytes: deterministicRandom(0x33),
      deploy: async () => clock.now(),
    });
    expect(planned.rotated).toBe(false);
    expect(await readFile(nextStorageLinksFile(deps), "utf8")).toContain('"step":"staged"');

    // 2. Stop during deploy (after dual-write succeeds).
    const writes1: { command: string; input?: string }[] = [];
    await expect(
      rotateStorageLinks(deps, plan, {
        remote: () => fakeRemote(writes1),
        clock,
        randomBytes: deterministicRandom(0x44), // ignored because staged file exists
        deploy: async () => {
          throw new Error("deploy stopped");
        },
      }),
    ).rejects.toThrow("deploy stopped");
    expect(writes1).toHaveLength(1);
    expect(await readFile(nextStorageLinksFile(deps), "utf8")).toContain('"step":"dual-written"');

    // 3. Resume: re-writes <new>,<old> idempotently (L2), runs deploy, stops on grace-write.
    const writes2: { command: string; input?: string }[] = [];
    const remote2 = fakeRemote(writes2, 2);
    let deployRuns = 0;
    await expect(
      rotateStorageLinks(deps, plan, {
        remote: () => remote2,
        clock,
        deploy: async () => {
          deployRuns += 1;
          return clock.now();
        },
      }),
    ).rejects.toThrow();
    expect(deployRuns).toBe(1);
    expect(writes2).toHaveLength(2);
    expect(writes2[0]?.input).toContain("k2 ");
    expect(writes2[0]?.input).toContain("k1 ");
    expect(await readFile(nextStorageLinksFile(deps), "utf8")).toContain('"step":"deployed"');

    // 4. Final resume: skips dual-write AND deploy, writes grace line with the same planHash.
    const writes3: { command: string; input?: string }[] = [];
    const resumed = await rotateStorageLinks(deps, plan, {
      remote: () => fakeRemote(writes3),
      clock,
      deploy: async () => {
        deployRuns += 1;
        return clock.now();
      },
    });
    expect(resumed.rotated).toBe(true);
    expect(resumed.planHash).toBe(planned.planHash);
    expect(deployRuns).toBe(1); // deploy was NOT re-run
    expect(writes3).toHaveLength(1);
  });

  it("dropExpiredLinkKeys drops expired lines and keeps active/unbounded lines", () => {
    const kept = dropExpiredLinkKeys(
      [
        { id: "k3", secret: "3".repeat(64) },
        { id: "k2", secret: "2".repeat(64), until: 1001 },
        { id: "k1", secret: "1".repeat(64), until: 1000 },
        { id: "k0", secret: "0".repeat(64), until: 900 },
      ],
      1000,
    );
    expect(kept.map((l) => l.id)).toEqual(["k3", "k2"]);
  });

  it("carries unexpired previous expiring keys forward across two rotations within 15 minutes (L1)", async () => {
    const deps = await createTestPhaseDeps();
    const plan = linksPlan();
    await updateServerAddresses(deps.paths, (r) => ({
      ...r,
      servers: { files: { ipv4: FILES_HOST } },
      ownServers: { files: { host: FILES_HOST, port: 22, user: "deploy", agent: true } },
    }));
    await ensureStorageValues(deps, deterministicRandom(0x11));

    const t1 = new Date("2026-12-11T15:00:00.000Z");
    const writes1: { command: string; input?: string }[] = [];
    await rotateStorageLinks(deps, plan, {
      remote: () => fakeRemote(writes1),
      clock: { now: () => t1 },
      randomBytes: deterministicRandom(0x22),
      deploy: async () => t1,
    });

    // Second rotation 5 minutes later (k1 still has >10 minutes left in its 930s window).
    const t2 = new Date("2026-12-11T15:05:00.000Z");
    const writes2: { command: string; input?: string }[] = [];
    await rotateStorageLinks(deps, plan, {
      remote: () => fakeRemote(writes2),
      clock: { now: () => t2 },
      randomBytes: deterministicRandom(0x33),
      deploy: async () => t2,
    });
    expect(writes2).toHaveLength(2);
    const k1Until = Math.floor(t1.getTime() / 1000) + STORAGE_LINKS_GRACE_SECONDS;
    // Both dual-write and grace-write keep k1's unexpired line alongside k3 and k2.
    expect(writes2[0]?.input).toContain(`k1 `);
    expect(writes2[0]?.input).toContain(` ${k1Until}`);
    expect(writes2[1]?.input).toContain(`k1 `);
    expect(writes2[1]?.input).toContain(` ${k1Until}`);
  });

  it("pushStorageEnvAndRedeploy pushes only the rotated STORAGE_* keys to OPSCREW_APP_ENV without touching other secrets (B1, B2)", async () => {
    const deps = await createTestPhaseDeps();
    const plan = linksPlan();
    await mkdir(dirname(generatedValuesFile(deps)), { recursive: true });
    await writeFile(
      generatedValuesFile(deps),
      `${JSON.stringify({ dbPassword: fakeSecret("generic-password", "copy-db") })}\n`,
    );
    await writeAppValues(deps, plan, {
      app: {
        SESSION_SECRET: "existing-session-secret",
        STORAGE_SIGNING_KEY_ID: "k1",
        STORAGE_SIGNING_SECRET: "1".repeat(64),
        STORAGE_SFTP_PRIVATE_KEY: "old-sftp-key",
      },
      build: {},
    });

    const secrets = new Map<string, string>();
    let dispatched = 0;
    const github = {
      owner: "acme",
      repo: "shop",
      api: {
        setActionsSecret: async (_o: string, _r: string, name: string, value: string) => {
          secrets.set(name, value);
        },
        setEnvironmentSecret: async (
          _o: string,
          _r: string,
          _e: string,
          name: string,
          value: string,
        ) => {
          secrets.set(name, value);
        },
        dispatchWorkflow: async () => {
          dispatched += 1;
          return {
            runId: 42,
            url: "https://github.com/acme/shop/actions/runs/42",
          };
        },
        waitForWorkflowRun: async () => ({
          runId: 42,
          status: "completed",
          conclusion: "success",
          url: "https://github.com/acme/shop/actions/runs/42",
          updatedAt: "2026-12-11T15:00:01.000Z",
        }),
        getRepoVariable: async () => undefined,
        runAttemptJobs: async () => [{ name: "Deploy to the server", conclusion: "success" }],
      },
    } as unknown as Parameters<typeof pushStorageEnvAndRedeploy>[2];

    await pushStorageEnvAndRedeploy(
      deps,
      plan,
      github,
      { STORAGE_SIGNING_KEY_ID: "k2", STORAGE_SIGNING_SECRET: "2".repeat(64) },
      { command: "opscrew rotate storage-links", detail: "rotate storage-links (k2)" },
    );
    expect(dispatched).toBe(1);
    const pushed = secrets.get("OPSCREW_APP_ENV") ?? "";
    expect(pushed).toContain("SESSION_SECRET=existing-session-secret");
    expect(pushed).toContain("STORAGE_SIGNING_KEY_ID=k2");
    expect(pushed).toContain(`STORAGE_SIGNING_SECRET=${"2".repeat(64)}`);

    await pushStorageEnvAndRedeploy(
      deps,
      plan,
      github,
      { STORAGE_SFTP_PRIVATE_KEY: "new-sftp-key" },
      { command: "opscrew rotate storage-sftp", detail: "rotate storage-sftp" },
    );
    expect(dispatched).toBe(2);
    const pushedSftp = secrets.get("OPSCREW_APP_ENV") ?? "";
    expect(pushedSftp).toContain("SESSION_SECRET=existing-session-secret");
    expect(pushedSftp).toContain("STORAGE_SFTP_PRIVATE_KEY=new-sftp-key");
  });

  it("preserves provider bucket keys in OPSCREW_APP_ENV without saving them to app_values and updates app copy server env secrets (F1, F2)", async () => {
    const bucketKey = {
      accessKeyId: fakeSecret("aws-access-key-id", "r2-rotate"),
      secretAccessKey: fakeSecret("generic-password", "r2-rotate"),
    };
    const deps = await createTestPhaseDeps({
      env: {
        ...process.env,
        OPSCREW_STORAGE_ACCESS_KEY_ID: bucketKey.accessKeyId,
        OPSCREW_STORAGE_SECRET_ACCESS_KEY: bucketKey.secretAccessKey,
      },
    });
    const base = linksPlan();
    const withR2 = withBucket(base, "r2");
    const plan = {
      ...withR2,
      app: { ...withR2.app, servers: ["app", "app2"] },
      servers: [
        ...(withR2.servers ?? []),
        {
          name: "app2",
          target: {
            provider: "own" as const,
            mode: "vps-compose" as const,
            arch: "amd64" as const,
          },
        },
      ],
    };
    await mkdir(dirname(generatedValuesFile(deps)), { recursive: true });
    await writeFile(
      generatedValuesFile(deps),
      `${JSON.stringify({ dbPassword: fakeSecret("generic-password", "copy-db") })}\n`,
    );
    await writeAppValues(deps, plan, {
      app: {
        SESSION_SECRET: "existing-session-secret",
        STORAGE_SIGNING_KEY_ID: "k1",
        STORAGE_SIGNING_SECRET: "1".repeat(64),
      },
      build: {},
    });

    const secrets = new Map<string, string>();
    const github = {
      owner: "acme",
      repo: "shop",
      api: {
        setActionsSecret: async (_o: string, _r: string, name: string, value: string) => {
          secrets.set(name, value);
        },
        setEnvironmentSecret: async (
          _o: string,
          _r: string,
          _e: string,
          name: string,
          value: string,
        ) => {
          secrets.set(name, value);
        },
        dispatchWorkflow: async () => ({
          runId: 99,
          url: "https://github.com/acme/shop/actions/runs/99",
        }),
        waitForWorkflowRun: async () => ({
          runId: 99,
          status: "completed",
          conclusion: "success",
          url: "https://github.com/acme/shop/actions/runs/99",
          updatedAt: "2026-12-11T15:00:01.000Z",
        }),
        getRepoVariable: async () => undefined,
        runAttemptJobs: async () => [{ name: "Deploy to the server", conclusion: "success" }],
      },
    } as unknown as Parameters<typeof pushStorageEnvAndRedeploy>[2];

    await pushStorageEnvAndRedeploy(
      deps,
      plan,
      github,
      { STORAGE_SIGNING_KEY_ID: "k2", STORAGE_SIGNING_SECRET: "2".repeat(64) },
      {
        command: "opscrew rotate storage-links",
        detail: "rotate storage-links (k2)",
        services: {
          askStorageKey: async () => bucketKey,
        },
      },
    );

    const appEnv = secrets.get("OPSCREW_APP_ENV") ?? "";
    expect(appEnv).toContain("STORAGE_SIGNING_KEY_ID=k2");
    expect(appEnv).toContain(`AWS_ACCESS_KEY_ID=${bucketKey.accessKeyId}`);
    expect(appEnv).toContain(`AWS_SECRET_ACCESS_KEY=${bucketKey.secretAccessKey}`);

    // Bucket key must NOT be written into local app_values.json (F1).
    const recorded = await readAppValues(deps);
    expect(recorded?.app.AWS_ACCESS_KEY_ID).toBeUndefined();
    expect(recorded?.app.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(recorded?.app.STORAGE_SIGNING_KEY_ID).toBe("k2");

    // App copy server's env secret is updated alongside OPSCREW_APP_ENV (F2).
    const copySecretName = copyServerEnvSecrets("app2").appEnv;
    const copyEnv = secrets.get(copySecretName) ?? "";
    expect(copyEnv).toContain("STORAGE_SIGNING_KEY_ID=k2");
    expect(copyEnv).toContain(`STORAGE_SIGNING_SECRET=${"2".repeat(64)}`);
    expect(copyEnv).toContain(`AWS_ACCESS_KEY_ID=${bucketKey.accessKeyId}`);
  });

  it("deploys the image an environment that takes only promotions runs, and stores nothing when it can't tell which", async () => {
    const base = linksPlan();
    const plan = DeployPlanSchema.parse({
      ...base,
      environment: { deploySource: { from: "promote", source: "staging" } },
      cicd: { ...base.cicd, branch: "release" },
      deployment: { lastApplyAt: "2026-10-12T08:00:00.000Z" },
    });
    const deps = await createTestPhaseDeps();
    await writeArtifact(
      "plan",
      environmentPaths(deps.paths, "staging").files.plan,
      inEnvironment(base, "staging"),
    );
    await updateServerAddresses(deps.paths, (current) => ({
      ...current,
      deployment: { ipv4: "203.0.113.10" },
    }));
    await ensureDeployKey(deps.paths, deps.redactor);
    await writeAppValues(deps, plan, { app: { STORAGE_SIGNING_KEY_ID: "k1" }, build: {} });
    const running = `sha256:${"c".repeat(64)}`;
    const commit = "1".repeat(40);
    const github = new SiteGitHub();
    github.promoted = new PromotedWorkflow("shop/prod");
    let image = "";
    const push = () =>
      pushStorageEnvAndRedeploy(
        deps,
        plan,
        { api: github, owner: "acme", repo: "shop", defaultBranch: "main" },
        { STORAGE_SIGNING_KEY_ID: "k2" },
        {
          command: "opscrew rotate storage-links",
          detail: "rotate storage-links (k2)",
          services: {
            remote: (host) => ({
              host,
              run: async () => ({
                exitCode: 0,
                stdout: `image=${image}\nmarker=none\n`,
                stderr: "",
              }),
            }),
          },
        },
      );
    await expect(push()).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("Nothing in GitHub was changed."),
      hint: expect.stringContaining("`opscrew promote --to prod`"),
    });
    expect(github.secrets.size).toBe(0);
    expect((await readAppValues(deps))?.app).toEqual({ STORAGE_SIGNING_KEY_ID: "k1" });

    image = `ghcr.io/acme/shop@${running}`;
    github.registry.build(running, { runId: 501, commit });
    await push();
    expect(github.dispatches).toEqual([{ workflowFile: "opscrew-deploy.yml", ref: "main" }]);
    expect(github.inputs).toEqual([{ digest: running, tag: `${commit}-staging` }]);
    expect(github.secrets.get("OPSCREW_APP_ENV")).toContain("STORAGE_SIGNING_KEY_ID=k2");
  });

  it("stores nothing while the deploys are paused, and takes no skipped deploy for the app's", async () => {
    const plan = DeployPlanSchema.parse({
      ...linksPlan(),
      deployment: { lastApplyAt: "2026-10-12T08:00:00.000Z" },
    });
    const deps = await createTestPhaseDeps();
    await writeAppValues(deps, plan, { app: { STORAGE_SIGNING_KEY_ID: "k1" }, build: {} });
    const github = new SiteGitHub();
    const push = () =>
      pushStorageEnvAndRedeploy(
        deps,
        plan,
        { api: github, owner: "acme", repo: "shop", defaultBranch: "main" },
        { STORAGE_SIGNING_KEY_ID: "k2" },
        { command: "opscrew rotate storage-links", detail: "rotate storage-links (k2)" },
      );
    for (const [entry, command] of DEPLOY_PAUSES) {
      github.variables.set("OPSCREW_DEPLOY_PAUSED", JSON.stringify({ "shop/prod": entry }));
      const refused = await push().catch((error: unknown) => error as OpsCrewError);
      expect(refused).toMatchObject({ code: "PHASE_PRECONDITION" });
      const { message, hint } = refused as OpsCrewError;
      expect(`${message} ${hint}`).toContain(command);
      expect(hint).toContain("`opscrew rotate storage-links`");
    }
    expect(github.secrets.size).toBe(0);
    expect(github.dispatches).toEqual([]);

    // A pause that came after the check: GitHub calls the run a success.
    github.variables.clear();
    github.skipsDeploy = true;
    await expect(push()).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringMatching(/skipped its deploy job .*the old one still works/),
      hint: expect.stringContaining("`opscrew rotate storage-links`"),
    });
    github.skipsDeploy = false;
    expect(await push()).toEqual(deps.clock.now());
  });

  it("asks about the deploys before either key is staged, and no more once the deploy is done", async () => {
    const deps = await createTestPhaseDeps();
    const plan = linksPlan();
    await ensureStorageValues(deps, deterministicRandom(0x11));
    const paused = async () => {
      throw new Error("the deploys are paused");
    };
    const deploy = async () => {
      throw new Error("deployed");
    };
    for (const planOnly of [false, true]) {
      await expect(
        rotateStorageLinks(deps, plan, { planOnly, checkDeploys: paused, deploy }),
      ).rejects.toThrow("the deploys are paused");
      await expect(
        rotateStorageSftp(deps, plan, { services: {}, planOnly, checkDeploys: paused, deploy }),
      ).rejects.toThrow("the deploys are paused");
    }
    for (const file of [nextStorageLinksFile(deps), nextStorageSftpFile(deps)]) {
      await expect(readFile(file, "utf8")).rejects.toThrow();
    }
    // A run that stopped after its deploy only has the old key to retire.
    await writeFile(
      nextStorageLinksFile(deps),
      JSON.stringify({
        key: 2,
        secret: "2".repeat(64),
        previousKey: 1,
        previousSecret: "1".repeat(64),
        expiring: [],
        step: "deployed",
        until: 1_800_000_000,
      }),
    );
    const done = await rotateStorageLinks(deps, plan, {
      planOnly: true,
      checkDeploys: paused,
      deploy,
    });
    expect(done.keyId).toBe("k2");
  });

  it("readPendingStorageRotation ignores staged-only files and refuses mid-rotation past staged (F6, R4)", async () => {
    const deps = await createTestPhaseDeps();
    expect(await readPendingStorageRotation(deps)).toBeUndefined();

    const linksFile = nextStorageLinksFile(deps);
    await mkdir(dirname(linksFile), { recursive: true });
    // A staged-only file (from --plan-only or a refused approval) must NOT block provision (R4).
    await writeFile(
      linksFile,
      `${JSON.stringify({
        key: 2,
        secret: "2".repeat(64),
        previousKey: 1,
        previousSecret: "1".repeat(64),
        expiring: [],
        step: "staged",
      })}\n`,
      { mode: 0o600 },
    );
    expect(await readPendingStorageRotation(deps)).toBeUndefined();

    // Once dual-written, provision must refuse.
    await writeFile(
      linksFile,
      `${JSON.stringify({
        key: 2,
        secret: "2".repeat(64),
        previousKey: 1,
        previousSecret: "1".repeat(64),
        expiring: [],
        step: "dual-written",
      })}\n`,
      { mode: 0o600 },
    );
    expect(await readPendingStorageRotation(deps)).toBe("storage-links");
    await expect(runProvision(deps)).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("storage-links"),
    });

    const deps2 = await createTestPhaseDeps();
    const sftpFile = nextStorageSftpFile(deps2);
    await mkdir(dirname(sftpFile), { recursive: true });
    const fakePriv =
      "-----BEGIN OPENSSH PRIVATE KEY-----\nfake\n-----END OPENSSH PRIVATE KEY-----\n";
    await writeFile(
      sftpFile,
      `${JSON.stringify({
        sftpPrivateKey: fakePriv,
        sftpPublicKey: "ssh-ed25519 AAAAnew opscrew-sftp@test",
        previousPublicKey: "ssh-ed25519 AAAAold opscrew-sftp@test",
        step: "staged",
      })}\n`,
      { mode: 0o600 },
    );
    expect(await readPendingStorageRotation(deps2)).toBeUndefined();

    await writeFile(
      sftpFile,
      `${JSON.stringify({
        sftpPrivateKey: fakePriv,
        sftpPublicKey: "ssh-ed25519 AAAAnew opscrew-sftp@test",
        previousPublicKey: "ssh-ed25519 AAAAold opscrew-sftp@test",
        step: "both-applied",
      })}\n`,
      { mode: 0o600 },
    );
    expect(await readPendingStorageRotation(deps2)).toBe("storage-sftp");
    await expect(runProvision(deps2)).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("storage-sftp"),
    });
  });
});

describe("the new key's deploy on Forgejo and Gitea (#775)", () => {
  const next = { STORAGE_SIGNING_KEY_ID: "k2", STORAGE_SIGNING_SECRET: "2".repeat(64) };
  const command = "opscrew rotate storage-links";

  async function onHost(id: "forgejo" | "gitea", provider: DeployPlan["cicd"]["provider"]) {
    const plan = DeployPlanSchema.parse({
      ...linksPlan(),
      cicd: {
        provider,
        branch: "main",
        workflowPath: workflowPathFor(undefined, undefined, provider),
        deployTags: { enabled: false },
      },
      supplyChain: { ...linksPlan().supplyChain, sign: false },
    });
    const deps = await createTestPhaseDeps();
    await ensureStorageValues(deps);
    await writeAppValues(deps, plan, {
      app: { SESSION_SECRET: "kept", STORAGE_SIGNING_KEY_ID: "k1" },
      build: {},
    });
    const host = new FakePipelines(id);
    const push = () =>
      pushStorageEnvToPlatform(deps, plan, host.setup(), next, { command, sleep: async () => {} });
    return { deps, plan, host, push };
  }

  it.each([
    ["forgejo", "forgejo-actions"],
    ["gitea", "gitea-actions"],
  ] as const)("stores the app's values on %s and follows the deploy", async (id, provider) => {
    const { deps, plan, host, push } = await onHost(id, provider);
    await push();
    expect(host.calls).toEqual(["secret OPSCREW_APP_ENV", `run ${plan.cicd.workflowPath} main`]);
    const pushed = host.secrets.get("OPSCREW_APP_ENV");
    expect(pushed).toContain("SESSION_SECRET=kept");
    expect(pushed).toContain("STORAGE_SIGNING_KEY_ID=k2");
    expect((await readAppValues(deps))?.app).toMatchObject(next);
    expect(JSON.stringify(deps.audit.entries)).not.toContain("2".repeat(64));
  });

  it("stores nothing while a deploy runs, which would bring the old key back", async () => {
    const { host, push } = await onHost("forgejo", "forgejo-actions");
    host.listed = ["running"];
    await expect(push()).rejects.toThrow(
      "Nothing in Forgejo was changed. The old storage key still works.",
    );
    expect(host.calls).toEqual([]);
  });

  it("leaves the old key working when the deploy doesn't prove the new one, or another runs on", async () => {
    const { deps, host, push } = await onHost("forgejo", "forgejo-actions");
    const error = async () =>
      push().then(
        () => "",
        (e: unknown) => String(e),
      );
    host.reads = ["failure"];
    expect(await error()).toContain("the old one still works");
    host.reads = ["success"];
    host.jobs = [{ name: "Deploy to the server", status: "skipped" }];
    expect(await error()).toContain("nothing shows that it deployed");
    // One that started with the old secrets ends after the one that proved the new key.
    host.jobs = [{ name: "Deploy to the server", status: "success" }];
    host.onTrigger = async () => {
      host.listed = ["running"];
    };
    expect(await error()).toContain("The new storage key works. The old storage key still works.");
    host.onTrigger = async () => {};
    host.listed = ["success"];
    await push();
    expect((await readAppValues(deps))?.app).toMatchObject(next);
  });

  it("refuses before any key is made when no deploy there could prove it, or this computer lacks the values", async () => {
    const { deps, plan, host } = await onHost("gitea", "gitea-actions");
    const deployed = { ...plan, deployment: { lastApplyAt: "2026-12-11T00:00:00.000Z" } };
    const check = () => requireStorageProof(deps, deployed, host.setup(), command);
    await expect(check()).rejects.toMatchObject({ code: "PHASE_PRECONDITION" });
    host.version = "1.20.0";
    await expect(check()).rejects.toThrow("can't say how the deploy job of a run ended");
    host.version = "1.99.0";
    host.listed = ["queued"];
    await expect(check()).rejects.toThrow("A deploy is queued or runs on Gitea");
    expect(host.calls).toEqual([]);
  });
});

describe("rotateStorageSftp (T7613)", () => {
  it("applies storage host plan with both keys, redeploys app with new private key, then narrows to new key only without leaking private keys", async () => {
    const deps = await createTestPhaseDeps();
    const plan = linksPlan();
    const initial = await ensureStorageValues(deps, deterministicRandom(0x11));

    const appliedPlans: HostPlan[] = [];
    const writes: { command: string; input?: string }[] = [];
    const remote = fakeRemote(writes);
    const ownRun = fakeOwnRun(remote, appliedPlans);
    const deployedKeys: string[] = [];

    const result = await rotateStorageSftp(deps, plan, {
      services: { remote: () => remote },
      extraOwn: [ownRun],
      randomBytes: deterministicRandom(0x55),
      inspectStorageServer: async () => storageFacts(),
      deploy: async ({ sftpPrivateKey }) => {
        deployedKeys.push(sftpPrivateKey);
      },
    });

    expect(result.rotated).toBe(true);
    expect(appliedPlans).toHaveLength(2);
    // Plan 1: both keys (new keyLine + previousKeyLine).
    expect(appliedPlans[0]?.steps[0]?.params.keyLine).toBeTruthy();
    expect(appliedPlans[0]?.steps[0]?.params.previousKeyLine).toContain(
      initial.sftpPublicKey.split(" ").slice(0, 2).join(" "),
    );
    // Plan 2: new key only (no previousKeyLine).
    expect(appliedPlans[1]?.steps[0]?.params.keyLine).toBe(
      appliedPlans[0]?.steps[0]?.params.keyLine,
    );
    expect(appliedPlans[1]?.steps[0]?.params.previousKeyLine).toBeUndefined();

    expect(deployedKeys).toHaveLength(1);
    expect(deployedKeys[0]).toContain("BEGIN OPENSSH PRIVATE KEY");
    expect(deployedKeys[0]).not.toBe(initial.sftpPrivateKey);

    // Private keys never appear in reporter output, audit log, remote commands, or host plans (L4).
    const reporterText = JSON.stringify(deps.reporter.lines);
    const auditText = JSON.stringify(deps.audit.entries);
    const commandsText = writes.map((w) => w.command).join("\n");
    const serialized = `${reporterText}\n${auditText}\n${commandsText}\n${JSON.stringify(appliedPlans)}`;
    expect(serialized).not.toContain(initial.sftpPrivateKey);
    expect(serialized).not.toContain(deployedKeys[0] ?? "");
  });
});

describe("with copies on servers created on demand (100, T10020)", () => {
  it("gives them the new key with the deploy, whose last step brings those servers to it", async () => {
    const deps = await createTestPhaseDeps();
    const plan: DeployPlan = {
      ...withCreatedCopies(linksPlan()),
      deployment: { lastApplyAt: "2026-10-12T08:00:00.000Z" },
    };
    await mkdir(dirname(generatedValuesFile(deps)), { recursive: true });
    await writeFile(
      generatedValuesFile(deps),
      `${JSON.stringify({ dbPassword: fakeSecret("generic-password", "copy-db") })}\n`,
    );
    await writeAppValues(deps, plan, { app: { STORAGE_SIGNING_KEY_ID: "k1" }, build: {} });
    const github = new SiteGitHub();
    await pushStorageEnvAndRedeploy(
      deps,
      plan,
      { api: github, owner: "acme", repo: "shop", defaultBranch: "main" },
      { STORAGE_SIGNING_KEY_ID: "k2" },
      { command: "opscrew rotate storage-links", detail: "rotate storage-links (k2)" },
    );
    const settings = github.secrets.get(CREATED_ENV_SECRETS.appEnv);
    expect(settings).toContain("STORAGE_SIGNING_KEY_ID=k2");
    // Theirs, not app's own: they reach the database at app's private address.
    expect(settings).not.toBe(github.secrets.get("OPSCREW_APP_ENV"));
    expect(github.dispatches).toHaveLength(1);
  });

  it("stages neither while a pool that left the plan is half way through its removal", async () => {
    const deps = await createTestPhaseDeps();
    await ensureStorageValues(deps, deterministicRandom(0x11));
    const plan = linksPlan();
    await writePoolRecord(deps.paths, poolRecordFor(plan));
    const deploy = async () => {
      throw new Error("deployed");
    };
    for (const rotate of [
      () => rotateStorageLinks(deps, plan, { deploy, planOnly: true }),
      () => rotateStorageSftp(deps, plan, { services: {}, deploy, planOnly: true }),
    ]) {
      await expect(rotate()).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringContaining("copies there would keep the old one. Nothing was"),
      });
    }
    expect(await exists(nextStorageLinksFile(deps))).toBe(false);
  });

  it("stages either key as for any other app", async () => {
    const deps = await createTestPhaseDeps();
    await ensureStorageValues(deps, deterministicRandom(0x11));
    const never = async () => {
      throw new Error("deployed");
    };
    const { keyId } = await rotateStorageLinks(deps, withCreatedCopies(linksPlan()), {
      deploy: never,
      planOnly: true,
    });
    expect(keyId).toBe("k2");
    expect(await readFile(nextStorageLinksFile(deps), "utf8")).toContain('"staged"');
  });
});
