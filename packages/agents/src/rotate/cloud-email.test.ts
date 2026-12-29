/**
 * Wave 2 `opscrew rotate email` tests (Feature 114, T11407):
 * - Zero-downtime dual-key swap for `ses-smtp` (create key #2 -> SigV4 derive -> store -> deploy -> health check -> delete key #1)
 * - Clean auto-rotation report for `ses-api`
 * - Failure recovery tested at every intermediate step (store fail, deploy fail, waiting deploy, health fail, delete fail)
 * - Crash-resumable rerun when 2 active keys already exist and store holds key #2
 * - Stale inactive key cleanup under AWS IAM's 2-key ceiling
 * - Refusal when 2 unknown active keys exist or when app has no managed SES
 */
import type { ManagedCloudEmailSmtpKey, ManagedCloudSecretWrite } from "@opscrew/contracts";
import { fakeSecret } from "@opscrew/core/testing";
import type { ProjectFacts } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { managedCloudProject } from "../testing/managed-cloud";
import { cloudRotationLine, rotateCloudAppSecrets } from "./cloud";

const EMAIL_FACTS: Partial<ProjectFacts> = {
  services: [{ kind: "email", evidence: ["dependency:nodemailer"] }],
  envVars: [],
};

interface FakeSesState {
  keys: ManagedCloudEmailSmtpKey[];
  store: Map<string, string>;
  events: string[];
  failAt?: "writeSecrets" | "deploy" | "deployWaiting" | "health" | "removeOld";
  nextKeySeq: number;
}

async function setupSesApp(
  options: {
    mode?: "ses-smtp" | "ses-api";
    initialKeys?: ManagedCloudEmailSmtpKey[];
    initialStore?: Record<string, string>;
    failAt?: FakeSesState["failAt"];
  } = {},
) {
  const mode = options.mode ?? "ses-smtp";
  const key1Id = fakeSecret("aws-access-key-id", "ses-key-1");
  const state: FakeSesState = {
    keys: options.initialKeys ?? [
      { accessKeyId: key1Id, status: "Active", createdAt: "2026-12-01T00:00:00Z" },
    ],
    store: new Map(
      Object.entries(options.initialStore ?? { SMTP_USER: key1Id, SMTP_PASS: "Bold-pass-value" }),
    ),
    events: [],
    ...(options.failAt === undefined ? {} : { failAt: options.failAt }),
    nextKeySeq: 2,
  };

  const outputs =
    mode === "ses-smtp"
      ? {
          ses_mode: "smtp",
          ses_domain: "shop.example.com",
          ses_smtp_host: "email-smtp.us-east-1.amazonaws.com",
          ses_smtp_port: 587,
          ses_smtp_user_name: "opscrew-shop-prod-ses-smtp",
        }
      : {
          ses_mode: "api",
          ses_domain: "shop.example.com",
          ses_region: "us-east-1",
        };

  const made = await managedCloudProject("aws", {
    outputs,
    facts: EMAIL_FACTS,
    edit: (plan) => ({ ...plan, dns: { ...plan.dns, domain: "shop.example.com" } }),
    ...(mode === "ses-api" ? { setFlags: ["email.service=ses-api"] } : {}),
    cloud: {
      readStatus: async () => {
        state.events.push("health-check");
        return {
          healthy: state.failAt !== "health",
          region: "us-east-1",
          compute: {
            kind: "ecs-fargate",
            status: state.failAt === "health" ? "DEGRADED" : "ACTIVE",
          },
          services: [],
        };
      },
      writeSecrets: async ({ secrets }: { secrets: readonly ManagedCloudSecretWrite[] }) => {
        state.events.push(`write:${secrets.map((s) => s.name.split("/").pop()).join(",")}`);
        if (state.failAt === "writeSecrets") {
          throw new Error("Simulated SSM PutParameter failure");
        }
        for (const s of secrets) {
          const shortName = s.name.split("/").pop() ?? s.name;
          state.store.set(shortName, s.value);
        }
        return { written: secrets.map((s) => s.name) };
      },
      readSecret: async ({ name }: { name: string }) => {
        const shortName = name.split("/").pop() ?? name;
        return state.store.get(shortName);
      },
      storedValues: async () =>
        [...state.store.entries()].map(([name, value]) => ({ name, value })),
      emailSmtpKeys: () => ({
        list: async () => [...state.keys],
        create: async () => {
          if (state.keys.length >= 2) {
            throw new Error("LimitExceeded: Cannot exceed quota for AccessKeysPerUser: 2");
          }
          const newId = fakeSecret("aws-access-key-id", `ses-key-${state.nextKeySeq}`);
          const newPass = `B${fakeSecret("aws-secret-access-key", `ses-pass-${state.nextKeySeq}`).slice(0, 43)}`;
          state.nextKeySeq += 1;
          state.keys.push({
            accessKeyId: newId,
            status: "Active",
            createdAt: "2026-12-29T00:00:00Z",
          });
          state.events.push(`create:${newId}`);
          return { accessKeyId: newId, smtpPassword: newPass };
        },
        deactivate: async (accessKeyId: string) => {
          state.events.push(`deactivate:${accessKeyId}`);
          const found = state.keys.find((k) => k.accessKeyId === accessKeyId);
          if (found) (found as { status: "Active" | "Inactive" }).status = "Inactive";
        },
        remove: async (accessKeyId: string) => {
          state.events.push(`remove:${accessKeyId}`);
          if (state.failAt === "removeOld" && accessKeyId === key1Id) {
            throw new Error("Simulated IAM DeleteAccessKey failure");
          }
          state.keys = state.keys.filter((k) => k.accessKeyId !== accessKeyId);
        },
      }),
    },
  });

  // Mark AWS service resources in state so `requireAwsStoreInUse` knows the app is deployed in SSM.
  made.engine.resources = ["aws_ecs_service.app", "aws_iam_user.ses_smtp"];

  const run = { id: 11, runId: 11, htmlUrl: "https://github.com/acme/shop/actions/runs/11" };
  const github = async () => ({
    owner: "acme",
    repo: "shop",
    defaultBranch: "main",
    api: {
      dispatchWorkflow: async (
        _owner: string,
        _repo: string,
        _file: string,
        _ref: string,
        _inputs: Record<string, string>,
        accepted?: () => Promise<void>,
      ) => {
        await accepted?.();
        state.events.push("deploy");
        return { runId: 11, url: run.htmlUrl };
      },
      waitForWorkflowRun: async () => ({
        ...run,
        headSha: "d".repeat(40),
        status: state.failAt === "deployWaiting" ? "waiting" : "completed",
        conclusion: state.failAt === "deploy" ? "failure" : "success",
      }),
    },
  });

  const rotate = () =>
    rotateCloudAppSecrets(made.deps, made.plan, ["email"], {
      engine: made.engine,
      github: github as never,
      sleep: async () => undefined,
    });

  return { ...made, state, key1Id, rotate };
}

describe("114 Wave 2 `opscrew rotate email` (T11407)", () => {
  it("performs zero-downtime dual-key swap for ses-smtp: create #2 -> store -> deploy -> health -> delete #1", async () => {
    const { rotate, state, key1Id, plan } = await setupSesApp();

    expect(cloudRotationLine(plan, "")).toContain("opscrew rotate email");

    const result = await rotate();
    expect(result.names).toEqual(["SMTP_USER", "SMTP_PASS"]);
    expect(result.hash).toBeDefined();

    // Only the new key remains active; old key #1 was deleted AFTER deploy + health check.
    expect(state.keys).toHaveLength(1);
    const newKeyId = state.keys[0]?.accessKeyId ?? "";
    expect(newKeyId).not.toBe(key1Id);
    expect(state.store.get("SMTP_USER")).toBe(newKeyId);
    expect(state.store.get("SMTP_PASS")?.startsWith("B")).toBe(true);

    expect(state.events).toEqual([
      `create:${newKeyId}`,
      "write:SMTP_USER,SMTP_PASS",
      "deploy",
      "health-check",
      `deactivate:${key1Id}`,
      `remove:${key1Id}`,
    ]);
  });

  it("cleanly reports automatic IAM role credential rotation for ses-api without creating keys or deploying", async () => {
    const { rotate, state, plan } = await setupSesApp({ mode: "ses-api" });

    expect(cloudRotationLine(plan, "")).toContain("ses-api");
    const result = await rotate();
    expect(result.names).toEqual([]);
    expect(result.summary).toContain("ses-api");
    expect(result.summary).toContain("zero static SMTP keys");
    expect(state.events).toEqual([]);
  });

  it("cleans up stale inactive key first when AWS IAM's 2-key ceiling is full (1 active + 1 inactive)", async () => {
    const activeId = fakeSecret("aws-access-key-id", "ses-active");
    const staleId = fakeSecret("aws-access-key-id", "ses-stale");
    const { rotate, state } = await setupSesApp({
      initialKeys: [
        { accessKeyId: activeId, status: "Active", createdAt: "2026-12-01T00:00:00Z" },
        { accessKeyId: staleId, status: "Inactive", createdAt: "2026-11-01T00:00:00Z" },
      ],
      initialStore: { SMTP_USER: activeId, SMTP_PASS: "Bold-pass" },
    });

    await rotate();
    expect(state.events[0]).toBe(`remove:${staleId}`);
    expect(state.keys).toHaveLength(1);
    expect(state.keys[0]?.accessKeyId).not.toBe(activeId);
    expect(state.keys[0]?.accessKeyId).not.toBe(staleId);
  });

  it("recovers cleanly at every failure step (writeSecrets, deploy, waiting deploy, health check, old key delete) and resumes on rerun", async () => {
    // 1. Failure writing to secret store -> cleans up unstored key #2, keeps key #1 active
    const failWrite = await setupSesApp({ failAt: "writeSecrets" });
    await expect(failWrite.rotate()).rejects.toThrow(/still active/i);
    expect(failWrite.state.keys.map((k) => k.accessKeyId)).toEqual([failWrite.key1Id]);

    // 2. Failure during deploy -> keeps key #1 active, stores key #2 so rerun resumes without creating key #3
    const failDeploy = await setupSesApp({ failAt: "deploy" });
    await expect(failDeploy.rotate()).rejects.toThrow(/still active/i);
    expect(failDeploy.state.keys).toHaveLength(2);
    const key2Id = failDeploy.state.keys.find(
      (k) => k.accessKeyId !== failDeploy.key1Id,
    )?.accessKeyId;
    expect(failDeploy.state.store.get("SMTP_USER")).toBe(key2Id);

    // Resume after fixing deploy! Should NOT call create(), should deploy + health check + delete key #1
    failDeploy.state.failAt = undefined;
    failDeploy.state.events.length = 0;
    await failDeploy.rotate();
    expect(failDeploy.state.events).toEqual([
      "deploy",
      "health-check",
      `deactivate:${failDeploy.key1Id}`,
      `remove:${failDeploy.key1Id}`,
    ]);
    expect(failDeploy.state.keys.map((k) => k.accessKeyId)).toEqual([key2Id]);

    // 3. Deploy waiting on approval -> keeps key #1 active, stores key #2 so rerun resumes
    const failWaiting = await setupSesApp({ failAt: "deployWaiting" });
    await expect(failWaiting.rotate()).rejects.toThrow(/waits for a reviewer.*still active/i);
    expect(failWaiting.state.keys).toHaveLength(2);

    // 4. Failure during health check -> keeps key #1 active
    const failHealth = await setupSesApp({ failAt: "health" });
    await expect(failHealth.rotate()).rejects.toThrow(/isn't healthy.*still active/i);
    expect(failHealth.state.keys).toHaveLength(2);

    // 5. Failure deleting old key -> reports app already runs with new key
    const failRemove = await setupSesApp({ failAt: "removeOld" });
    await expect(failRemove.rotate()).rejects.toThrow(/already runs with the new SES SMTP/i);
  });

  it("refuses when 2 active keys exist and neither matches the stored SMTP_USER", async () => {
    const k1 = fakeSecret("aws-access-key-id", "ses-unknown-1");
    const k2 = fakeSecret("aws-access-key-id", "ses-unknown-2");
    const { rotate } = await setupSesApp({
      initialKeys: [
        { accessKeyId: k1, status: "Active", createdAt: "2026-12-01T00:00:00Z" },
        { accessKeyId: k2, status: "Active", createdAt: "2026-12-10T00:00:00Z" },
      ],
      initialStore: { SMTP_USER: "UNKNOWN_KEY_ID", SMTP_PASS: "Bunknown" },
    });

    await expect(rotate()).rejects.toThrow(/already has 2 active access keys/i);
  });

  it("refuses `opscrew rotate email` on an app without Amazon SES", async () => {
    const made = await managedCloudProject("aws", {
      facts: { services: [{ kind: "postgres", evidence: ["dependency:pg"] }], envVars: [] },
    });
    await expect(
      rotateCloudAppSecrets(made.deps, made.plan, ["email"], { engine: made.engine }),
    ).rejects.toThrow(/no managed email setup/i);
  });
});
