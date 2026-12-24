/**
 * Feature 081 (T8114): tests for provisioning, moving in/out, and destroying an encrypted
 * environment — key generation & reuse across interruption, SOPS copy inclusion, GitHub
 * environment secrets, `data-crypt` + `unlock-key` host plans with ADR 0044 D3–D6 bounds and
 * disclosure, local age-encrypted header backup, typed confirmations (`<app>-swap`,
 * `<app>-encrypt`, `<app>-encryption`), destroy listing & secret cleanup, and strict secret-leak
 * checks across plans, messages, approvals, and audit logs.
 */
import { readFile } from "node:fs/promises";
import {
  type ApplyOptions,
  type ApplyResult,
  type HostPlan,
  hostPlanHash,
} from "@opscrew/connector-ssh-host";
import type {
  ApprovalDecision,
  ApprovalHandler,
  ApprovalRequest,
  RemoteExec,
} from "@opscrew/contracts";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { removeDeploySecrets } from "../destroy/common";
import { isCopyPath, isPrivateKeyCopyPath, readLocalFiles } from "../secrets/files";
import { createTestPhaseDeps, testPlan } from "../testing";
import {
  DATA_ENCRYPTION_SOPS_KEPT_NOTE,
  DATA_KEY_SECRET_NAME,
  ensureDataKey,
  ensureUnlockKey,
  headerBackupPath,
  keepsUnlockKey,
  provisionDataEncryption,
  readDataKey,
  removeDataEncryption,
  requireCryptGitHubEnvName,
  requireValidDataEncryptionPolicies,
  UNLOCK_SSH_KEY_SECRET_NAME,
} from "./data-encryption";

const FIXED_KEY_BYTES = Buffer.alloc(32, 0x42);
/** What the workflow of the plan renders; the move only puts it in the app's folder. */
const SCRIPT = "# snapshot.sh\n";
const FIXED_KEY_B64 = FIXED_KEY_BYTES.toString("base64");
const FIXED_KEY_HEX = FIXED_KEY_BYTES.toString("hex");
const SAMPLE_HEADER_B64 = Buffer.from("LUKS2-HEADER-BACKUP-BYTES").toString("base64");

function makeFakeGitHub() {
  const environments = new Map<string, Map<string, string>>();
  const ensured: string[] = [];
  const deleted: Array<{ env: string; name: string }> = [];
  return {
    environments,
    ensured,
    deleted,
    api: {
      getEnvironment: async (_owner: string, _repo: string, env: string) =>
        environments.has(env)
          ? {
              name: env,
              reviewers: [],
              waitTimer: 0,
              preventSelfReview: false,
              branchPolicy: { protectedBranches: false, customBranchPolicies: false },
              canAdminsBypass: true,
            }
          : undefined,
      putEnvironment: async (_owner: string, _repo: string, env: string) => {
        ensured.push(env);
        if (!environments.has(env)) environments.set(env, new Map());
        return {
          name: env,
          reviewers: [],
          waitTimer: 0,
          preventSelfReview: false,
          branchPolicy: { protectedBranches: false, customBranchPolicies: false },
          canAdminsBypass: true,
        };
      },
      setEnvironmentSecret: async (
        _owner: string,
        _repo: string,
        env: string,
        name: string,
        value: string,
      ) => {
        const map = environments.get(env) ?? new Map<string, string>();
        map.set(name, value);
        environments.set(env, map);
      },
      deleteEnvironmentSecret: async (_owner: string, _repo: string, env: string, name: string) => {
        deleted.push({ env, name });
        environments.get(env)?.delete(name);
      },
      deleteActionsSecret: async () => {},
      deleteEnvironment: async (_owner: string, _repo: string, env: string) => {
        environments.delete(env);
      },
      getRepoVariable: async () => undefined,
      setRepoVariable: async () => {},
      deleteRepoVariable: async () => {},
    },
  };
}

function makeFakeRemote(inspectStdout: string): {
  remote: RemoteExec;
  commands: Array<{ command: string; input?: string }>;
} {
  const commands: Array<{ command: string; input?: string }> = [];
  const remote: RemoteExec = {
    host: "203.0.113.10",
    run: async (command, opts) => {
      commands.push({ command, ...(opts?.input === undefined ? {} : { input: opts.input }) });
      if (command.includes("sudo-password")) {
        return { exitCode: 0, stdout: "root\n", stderr: "" };
      }
      if (command.includes("data-crypt.inspect")) {
        return { exitCode: 0, stdout: inspectStdout, stderr: "" };
      }
      return { exitCode: 0, stdout: "ok\n", stderr: "" };
    },
  };
  return { remote, commands };
}

function makeApprover() {
  const requests: ApprovalRequest[] = [];
  const handler: ApprovalHandler = {
    request: async (request: ApprovalRequest): Promise<ApprovalDecision> => {
      requests.push(request);
      return {
        approved: true,
        approver: "user",
        decidedAt: "2026-12-13T04:00:00.000Z",
        ...(request.confirmPhrase === undefined ? {} : { confirmation: request.confirmPhrase }),
      };
    },
  };
  return { requests, handler };
}

function encryptedPlan(
  overrides: {
    provider?: "hetzner" | "own";
    backing?: "file" | "volume";
    sizeGb?: number;
    unencryptedSwap?: "accepted";
  } = {},
) {
  const base = testPlan({ postgres: true });
  const target =
    overrides.provider === "own"
      ? {
          provider: "own" as const,
          mode: "vps-compose" as const,
          arch: "amd64" as const,
          access: "public" as const,
        }
      : base.target;
  return DeployPlanSchema.parse({
    ...base,
    target,
    dataEncryption: {
      backing: overrides.backing ?? "file",
      sizeGb: overrides.sizeGb ?? 20,
      ...(overrides.unencryptedSwap === undefined
        ? {}
        : { unencryptedSwap: overrides.unencryptedSwap }),
    },
  });
}

describe("provision/data-encryption (081, T8114)", () => {
  it("provisions a new encrypted environment, stores SOPS & GitHub env secrets, writes age-encrypted header backup, and leaks no key", async () => {
    const approver = makeApprover();
    const deps = await createTestPhaseDeps({
      approvalHandler: approver.handler,
      clock: { now: () => new Date("2026-12-13T04:15:30.000Z") },
    });
    const plan = encryptedPlan();
    const { remote } = makeFakeRemote("backing=file\nbackingPresent=no\nmounted=no\n");
    const github = makeFakeGitHub();

    const appliedPlans: Array<{ plan: HostPlan; secrets?: ApplyOptions["secrets"] }> = [];
    const apply = async (
      _remote: RemoteExec,
      hostPlan: HostPlan,
      opts: ApplyOptions,
    ): Promise<ApplyResult> => {
      expect(opts.approvedHash).toBe(hostPlanHash(hostPlan));
      appliedPlans.push({ plan: hostPlan, secrets: opts.secrets });
      const isDataCrypt = hostPlan.steps.some((s) => s.id === "data-crypt");
      return {
        applied: hostPlan.steps.filter((s) => s.state === "change").map((s) => s.id),
        skipped: [],
        ...(isDataCrypt ? { cryptHeaderBackup: SAMPLE_HEADER_B64 } : {}),
      };
    };

    const encryptedPayloads: Array<{ plaintext: string; recipients: readonly string[] }> = [];
    const result = await provisionDataEncryption(deps, {
      plan,
      remote,
      apply,
      repository: "acme/shop",
      serverKind: "created",
      github: { owner: "acme", repo: "shop", api: github.api },
      command: "opscrew provision",
      phase: "provision",
      randomBytes: () => FIXED_KEY_BYTES,
      recipients: ["age1testrecipient0000000000000000000000000000000000000000000"],
      encryptHeader: async (plaintext, recipients) => {
        encryptedPayloads.push({ plaintext, recipients });
        return `AGE-ENCRYPTED:${Buffer.from(plaintext).toString("base64")}`;
      },
    });

    expect(result.keyCreated).toBe(true);
    expect(result.keyId).toMatch(/^[0-9a-f]{12}$/);
    expect(appliedPlans).toHaveLength(2);
    expect(appliedPlans[0]?.plan.steps[0]?.id).toBe("data-crypt");
    expect(appliedPlans[0]?.secrets?.cryptDataKey).toBe(FIXED_KEY_B64);
    expect(appliedPlans[1]?.plan.steps[0]?.id).toBe("unlock-key");

    // Host plan details carry the locked sentence, ADR 0044 D3 bounds, and ADR 0044 D6 disclosure.
    const dataCryptApproval = approver.requests[0];
    expect(dataCryptApproval?.details).toContain(
      "After a reboot, the data stays locked until the next deploy, the scheduled check (every 60 minutes) or `opscrew unlock` opens it; until then the site answers 503.",
    );
    expect(dataCryptApproval?.details).toContain("Standing approval bounds (ADR 0044 D3–D4)");
    expect(dataCryptApproval?.details).toContain("Who can exceed these bounds (ADR 0044 D6)");

    // Header backup encrypted to recipients and saved under <stateDir>/crypt/header-<UTC>.img.age (Finding 25).
    expect(result.headerBackupPath).toMatch(
      /\.opscrew[/\\]crypt[/\\]header-20261213T041530Z\.img\.age$/,
    );
    expect(encryptedPayloads).toHaveLength(1);
    expect(encryptedPayloads[0]?.plaintext).toContain(SAMPLE_HEADER_B64);
    const savedHeader = await readFile(result.headerBackupPath as string, "utf8");
    expect(savedHeader).toMatch(/^AGE-ENCRYPTED:/);

    // Keys live in the environment's local files picked up by the SOPS recovery copy.
    expect(isCopyPath(`home/${DATA_KEY_SECRET_NAME}`)).toBe(true);
    expect(isCopyPath(`home/${UNLOCK_SSH_KEY_SECRET_NAME}`)).toBe(true);
    expect(isPrivateKeyCopyPath(`home/${UNLOCK_SSH_KEY_SECRET_NAME}`)).toBe(true);
    const copyFiles = await readLocalFiles(deps.paths, deps.redactor);
    expect(copyFiles[`home/${DATA_KEY_SECRET_NAME}`]?.trim()).toBe(FIXED_KEY_B64);
    expect(copyFiles[`home/${UNLOCK_SSH_KEY_SECRET_NAME}`]).toContain("BEGIN OPENSSH PRIVATE KEY");

    // GitHub environment secrets set in production environment.
    expect(github.ensured).toEqual(["production"]);
    expect(github.environments.get("production")?.get(DATA_KEY_SECRET_NAME)).toBe(FIXED_KEY_B64);
    expect(github.environments.get("production")?.get(UNLOCK_SSH_KEY_SECRET_NAME)).toContain(
      "BEGIN OPENSSH PRIVATE KEY",
    );

    // Secret-leak check: raw base64, hex key, and unlock private key never appear in plans,
    // approval details, reporter output, or audit entries.
    const unlockPrivate = copyFiles[`home/${UNLOCK_SSH_KEY_SECRET_NAME}`] as string;
    const auditEntries = deps.audit.entries;
    const corpus = [
      JSON.stringify(appliedPlans.map((p) => p.plan)),
      JSON.stringify(approver.requests),
      deps.reporter.text(),
      JSON.stringify(auditEntries),
    ].join("\n");
    expect(corpus).not.toContain(FIXED_KEY_B64);
    expect(corpus).not.toContain(FIXED_KEY_HEX);
    expect(corpus).not.toContain(unlockPrivate.trim());
    // Redactor scrubs both base64 and hex forms.
    expect(deps.redactor.redact(`k=${FIXED_KEY_B64} h=${FIXED_KEY_HEX}`)).not.toContain(
      FIXED_KEY_B64,
    );
    expect(deps.redactor.redact(`k=${FIXED_KEY_B64} h=${FIXED_KEY_HEX}`)).not.toContain(
      FIXED_KEY_HEX,
    );
  });

  it("reuses the stored key when a provision was interrupted after storing the key and before formatting", async () => {
    const deps = await createTestPhaseDeps();
    const first = await ensureDataKey(deps, { randomBytes: () => FIXED_KEY_BYTES });
    expect(first.created).toBe(true);

    // A second run with different randomness reuses the stored key instead of making a second one.
    const second = await ensureDataKey(deps, { randomBytes: () => Buffer.alloc(32, 0x99) });
    expect(second.created).toBe(false);
    expect(second.key).toBe(first.key);
    expect(second.keyId).toBe(first.keyId);
  });

  it("requires <app>-swap typed confirmation on an own server with accepted unencrypted swap", async () => {
    const approver = makeApprover();
    const deps = await createTestPhaseDeps({ approvalHandler: approver.handler });
    const plan = encryptedPlan({ provider: "own", unencryptedSwap: "accepted" });
    const { remote } = makeFakeRemote(
      "backing=file\nbackingPresent=no\nmounted=no\nswap=/swapfile\tfile\tunsafe\n",
    );
    const apply = async (_r: RemoteExec, hostPlan: HostPlan): Promise<ApplyResult> => ({
      applied: hostPlan.steps.filter((s) => s.state === "change").map((s) => s.id),
      skipped: [],
    });

    await provisionDataEncryption(deps, {
      plan,
      remote,
      apply,
      repository: "acme/shop",
      serverKind: "own",
      command: "opscrew provision",
      phase: "provision",
      randomBytes: () => FIXED_KEY_BYTES,
    });

    expect(approver.requests[0]?.confirmPhrase).toBe(`${plan.app.name}-swap`);
    expect(approver.requests[0]?.allowDestroy).toBeUndefined();
  });

  it("runs move-in with <app>-encrypt typed confirmation when turning encryption on for a deployed environment", async () => {
    const approver = makeApprover();
    const deps = await createTestPhaseDeps({ approvalHandler: approver.handler });
    const plan = encryptedPlan();
    const { remote, commands } = makeFakeRemote("backing=file\nbackingPresent=no\nmounted=no\n");
    const apply = async (_r: RemoteExec, hostPlan: HostPlan): Promise<ApplyResult> => ({
      applied: hostPlan.steps.filter((s) => s.state === "change").map((s) => s.id),
      skipped: [],
    });

    const result = await provisionDataEncryption(deps, {
      plan,
      remote,
      apply,
      repository: "acme/shop",
      serverKind: "created",
      command: "opscrew provision",
      phase: "provision",
      randomBytes: () => FIXED_KEY_BYTES,
      moveIn: {
        items: [
          {
            kind: "data",
            name: "db",
            sourcePath: `/srv/data/${plan.app.name}/db`,
            destPath: `/srv/crypt/${plan.app.name}/data/db`,
            bytes: 50_000_000,
          },
        ],
        composeYaml: "services:\n  web:\n    image: ghcr.io/acme/shop:1\n",
        snapshotScript: SCRIPT,
      },
    });

    expect(result.moveIn?.applied).toBe(true);
    const moveApproval = approver.requests[2];
    expect(moveApproval?.confirmPhrase).toBe(`${plan.app.name}-encrypt`);
    expect(moveApproval?.allowDestroy).toBeUndefined();
    expect(commands.some((c) => c.command.includes("crypt-move-in"))).toBe(true);
  });

  it("runs move-out with allowDestroy + <app>-encryption, deletes GitHub secrets, and keeps OPSCREW_DATA_KEY in SOPS", async () => {
    const approver = makeApprover();
    const deps = await createTestPhaseDeps({ approvalHandler: approver.handler });
    const plan = encryptedPlan();
    await ensureDataKey(deps, { randomBytes: () => FIXED_KEY_BYTES });
    await ensureUnlockKey(deps);
    const { remote, commands } = makeFakeRemote("backing=file\nbackingPresent=yes\nmounted=yes\n");
    const github = makeFakeGitHub();
    github.environments.set(
      "production",
      new Map([
        [DATA_KEY_SECRET_NAME, FIXED_KEY_B64],
        [UNLOCK_SSH_KEY_SECRET_NAME, "private-key"],
      ]),
    );
    const apply = async (_r: RemoteExec, hostPlan: HostPlan): Promise<ApplyResult> => ({
      applied: hostPlan.steps.filter((s) => s.state === "change").map((s) => s.id),
      skipped: [],
    });

    const removed = await removeDataEncryption(deps, {
      plan,
      previousBacking: "file",
      remote,
      apply,
      repository: "acme/shop",
      serverKind: "created",
      github: { owner: "acme", repo: "shop", api: github.api },
      items: [
        {
          kind: "data",
          name: "db",
          sourcePath: `/srv/crypt/${plan.app.name}/data/db`,
          destPath: `/srv/data/${plan.app.name}/db`,
          bytes: 50_000_000,
        },
      ],
      composeYaml: "services:\n  web:\n    image: ghcr.io/acme/shop:1\n",
      snapshotScript: SCRIPT,
      command: "opscrew provision",
      phase: "provision",
    });

    expect(removed.moveOut.applied).toBe(true);
    expect(removed.sopsKeyKept).toBe(true);
    expect(removed.secretsDeleted).toEqual([DATA_KEY_SECRET_NAME, UNLOCK_SSH_KEY_SECRET_NAME]);
    expect(approver.requests[0]?.allowDestroy).toBe(true);
    expect(approver.requests[0]?.confirmPhrase).toBe(`${plan.app.name}-encryption`);
    expect(approver.requests[0]?.details).toContain(DATA_ENCRYPTION_SOPS_KEPT_NOTE);
    expect(commands.some((c) => c.command.includes("crypt-move-out"))).toBe(true);

    // GitHub environment secrets deleted, local SOPS key still intact.
    expect(github.environments.get("production")?.has(DATA_KEY_SECRET_NAME)).toBe(false);
    expect(github.environments.get("production")?.has(UNLOCK_SSH_KEY_SECRET_NAME)).toBe(false);
    expect((await readDataKey(deps))?.key).toBe(FIXED_KEY_B64);
    expect(await keepsUnlockKey(deps)).toBe(false);
  });

  it("lists the encrypted container and key on destroy and deletes both GitHub environment secrets", async () => {
    const approver = makeApprover();
    const deps = await createTestPhaseDeps({ approvalHandler: approver.handler });
    const plan = encryptedPlan();
    const stored = await ensureDataKey(deps, { randomBytes: () => FIXED_KEY_BYTES });
    const github = makeFakeGitHub();
    github.environments.set(
      "production",
      new Map([
        [DATA_KEY_SECRET_NAME, FIXED_KEY_B64],
        [UNLOCK_SSH_KEY_SECRET_NAME, "private-key"],
      ]),
    );

    const removed = await removeDeploySecrets(
      deps,
      { owner: "acme", repo: "shop", api: github.api },
      { plan, done: "The server was deleted.", reach: "the server" },
    );

    expect(removed).toContain(DATA_KEY_SECRET_NAME);
    expect(removed).toContain(UNLOCK_SSH_KEY_SECRET_NAME);
    expect(github.deleted).toContainEqual({ env: "production", name: DATA_KEY_SECRET_NAME });
    expect(github.deleted).toContainEqual({ env: "production", name: UNLOCK_SSH_KEY_SECRET_NAME });

    const details = approver.requests[0]?.details ?? "";
    expect(details).toContain(
      `Encrypted data container: LUKS2 (file, 20 GB, key id ${stored.keyId})`,
    );
    expect(details).toContain(DATA_ENCRYPTION_SOPS_KEPT_NOTE);
    expect(details).not.toContain(FIXED_KEY_B64);
    expect(details).not.toContain(FIXED_KEY_HEX);
  });

  it("refuses move-out when typed confirmation is rejected", async () => {
    const deps = await createTestPhaseDeps({
      approvalHandler: {
        request: async () => ({
          approved: true,
          approver: "user",
          decidedAt: "2026-12-13T00:00:00.000Z",
          confirmation: "wrong-phrase",
        }),
      },
    });
    const plan = encryptedPlan();
    const { remote, commands } = makeFakeRemote("backing=file\nbackingPresent=yes\nmounted=yes\n");
    const apply = async (_r: RemoteExec, hostPlan: HostPlan): Promise<ApplyResult> => ({
      applied: hostPlan.steps.filter((s) => s.state === "change").map((s) => s.id),
      skipped: [],
    });

    await expect(
      removeDataEncryption(deps, {
        plan,
        previousBacking: "file",
        remote,
        apply,
        repository: "acme/shop",
        serverKind: "created",
        items: [],
        composeYaml: "services:\n  web:\n    image: ghcr.io/acme/shop:1\n",
        snapshotScript: SCRIPT,
        command: "opscrew provision",
        phase: "provision",
      }),
    ).rejects.toThrow();
    expect(commands.some((c) => c.command.includes("crypt-move-out"))).toBe(false);
  });

  it("refuses encryption without a GitHub environment instead of falling back (Finding 4)", () => {
    const base = encryptedPlan();
    const repoSecretsPlan = DeployPlanSchema.parse({
      ...base,
      app: { ...base.app, name: "shop-staging" },
      environment: { name: "staging", secrets: "prefixed" },
    });
    expect(() => requireCryptGitHubEnvName(repoSecretsPlan)).toThrow(
      /opscrew env set staging --secrets environment|requires a GitHub environment/,
    );
  });

  it("stores GitHub environment secrets BEFORE applying data-crypt and aborts before formatting if secret write fails (Finding 7)", async () => {
    const approver = makeApprover();
    const deps = await createTestPhaseDeps({ approvalHandler: approver.handler });
    const plan = encryptedPlan();
    const { remote } = makeFakeRemote("backing=file\nbackingPresent=no\nmounted=no\n");
    const order: string[] = [];
    const github = makeFakeGitHub();
    const wrappedGitHub = {
      ...github.api,
      setEnvironmentSecret: async (
        owner: string,
        repo: string,
        env: string,
        name: string,
        value: string,
      ) => {
        order.push(`github:${name}`);
        await github.api.setEnvironmentSecret(owner, repo, env, name, value);
      },
    };
    const apply = async (_r: RemoteExec, hostPlan: HostPlan): Promise<ApplyResult> => {
      order.push(`apply:${hostPlan.steps[0]?.id ?? "unknown"}`);
      return {
        applied: hostPlan.steps.filter((s) => s.state === "change").map((s) => s.id),
        skipped: [],
      };
    };

    await provisionDataEncryption(deps, {
      plan,
      remote,
      apply,
      repository: "acme/shop",
      serverKind: "created",
      github: { owner: "acme", repo: "shop", api: wrappedGitHub },
      command: "opscrew provision",
      phase: "provision",
      randomBytes: () => FIXED_KEY_BYTES,
    });

    const ghIdx = order.indexOf(`github:${DATA_KEY_SECRET_NAME}`);
    const applyIdx = order.indexOf("apply:data-crypt");
    expect(ghIdx).toBeGreaterThanOrEqual(0);
    expect(applyIdx).toBeGreaterThan(ghIdx);

    // If writing the GitHub secret fails, data-crypt apply never runs (no unrecoverable LUKS format).
    let applyCalled = false;
    const failingGitHub = {
      ...github.api,
      setEnvironmentSecret: async () => {
        throw new Error("github secret write failed");
      },
    };
    await expect(
      provisionDataEncryption(deps, {
        plan,
        remote,
        apply: async (_r, hp) => {
          applyCalled = true;
          return { applied: hp.steps.map((s) => s.id), skipped: [] };
        },
        repository: "acme/shop",
        serverKind: "created",
        github: { owner: "acme", repo: "shop", api: failingGitHub },
        command: "opscrew provision",
        phase: "provision",
        randomBytes: () => FIXED_KEY_BYTES,
      }),
    ).rejects.toThrow("github secret write failed");
    expect(applyCalled).toBe(false);
  });

  it("blocks rendered artefacts that violate data-encryption SecOps policies without echoing the key (Finding 9)", () => {
    const plan = encryptedPlan();
    let caught: Error | undefined;
    try {
      requireValidDataEncryptionPolicies({
        plan,
        dataKey: FIXED_KEY_B64,
        renderedFiles: {
          ".github/workflows/opscrew-deploy.yml": `run: echo ${"$"}{{ secrets.OPSCREW_DATA_KEY }}`,
        },
      });
    } catch (err) {
      caught = err as Error;
    }
    expect(caught).toBeDefined();
    expect(caught?.message).toMatch(/data-encryption security polic/i);
    expect(caught?.message).not.toContain(FIXED_KEY_B64);
  });

  it("keys header backup paths by paths.stateDir so two apps do not collide (Finding 25)", () => {
    const now = new Date("2026-12-13T04:15:30.000Z");
    const a = headerBackupPath({ stateDir: "/repo/.opscrew/apps/api" }, now);
    const b = headerBackupPath({ stateDir: "/repo/.opscrew/apps/web" }, now);
    expect(a).not.toBe(b);
    expect(a).toMatch(/apps[/\\]api[/\\]crypt[/\\]header-20261213T041530Z\.img\.age$/);
    expect(b).toMatch(/apps[/\\]web[/\\]crypt[/\\]header-20261213T041530Z\.img\.age$/);
  });
});
