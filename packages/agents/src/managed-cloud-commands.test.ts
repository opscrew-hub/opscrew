/**
 * The commands of a deployed app on AWS, Azure and Google Cloud (issue #531), each from its own
 * entry point: what it reads or changes there, and the plain refusal of what OpsCrew doesn't do.
 * `opscrew drift` has its own file (`drift/cloud.test.ts`).
 */
import type { IacEngine, ManagedCloudProviderId } from "@opscrew/contracts";
import { fakeSecret } from "@opscrew/core/testing";
import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { renderAdviceReport, runAdvise } from "./advise";
import { type LogOptions, readLogs } from "./logs";
import { startMove } from "./retarget/start";
import { rollback } from "./rollback";
import { cloudRotationLine, rotateCloudAppSecrets } from "./rotate/cloud";
import { runSecure } from "./secure";
import { imageStatusLines } from "./shared/phase-status";
import {
  deleteSnapshot,
  drillSnapshot,
  listSnapshots,
  restoreSnapshot,
  snapshotDrillScheduleOn,
  snapshotListLines,
  snapshotScheduleOn,
  takeServerSnapshot,
  takeSnapshot,
} from "./snapshot";
import { componentStatusReport, tlsStatusReport } from "./status";
import {
  CLOUD_FACTS,
  MANAGED_CLOUDS,
  managedCloudProject,
  provisionManagedCloud,
  ScriptedApprovalHandler,
  type TestPhaseDeps,
  withAppSecret,
} from "./testing";

/** Each cloud's output that holds the app's address. */
const ADDRESS: Record<ManagedCloudProviderId, string> = {
  aws: "app_endpoint",
  azure: "app_fqdn",
  gcp: "alb_ip",
};

/** The log store each cloud's lines come from. */
const STORE: Record<ManagedCloudProviderId, { group: string; label: string }> = {
  aws: { group: "/opscrew/shop-api/prod/app", label: "CloudWatch Logs" },
  azure: { group: "workspace-1", label: "Azure Log Analytics" },
  gcp: { group: "opscrew-shop-api-prod", label: "Google Cloud Logging" },
};

/** The approvals asked so far. */
const asks = (deps: TestPhaseDeps) => (deps.approvalHandler as ScriptedApprovalHandler).requests;

const methods = (calls: readonly { method: string }[]) => calls.map((call) => call.method);

/** Each cloud's design with autoscaling, its most copies and the setting that raises them. */
const SCALING: Record<
  ManagedCloudProviderId,
  { setFlags: readonly string[]; most: number; setting: string }
> = {
  aws: {
    setFlags: [
      "compute.minCopies=1",
      "compute.maxCopies=4",
      "compute.cpuTargetPercent=70",
      "compute.allowScaleInRemoval=true",
      "pins.budgetCapUsd=400",
    ],
    most: 4,
    setting: "compute.maxCopies",
  },
  azure: { setFlags: [], most: 6, setting: "compute.maxReplicas" },
  gcp: { setFlags: [], most: 8, setting: "compute.maxInstances" },
};

describe.each(MANAGED_CLOUDS)("opscrew status on %s", (id) => {
  const { compute, name } = CLOUD_FACTS[id];

  it("shows the compute, the address and the services, and nothing of a server", async () => {
    const { deps, plan, services, cloud } = await managedCloudProject(id, {
      outputs: { [ADDRESS[id]]: "app.example.net" },
    });
    const report = await componentStatusReport(deps, plan, { services });
    const text = report.lines.join("\n");
    expect(text).toContain(compute);
    expect(text).toContain(": healthy");
    expect(text).toContain("App address: app.example.net");
    expect(text).toContain("Service postgres");
    expect(report.cloud?.compute.kind).toBe(compute);
    expect(methods(cloud.calls)).toEqual(["readStatus"]);
    expect(text).not.toMatch(/server|SSH|Docker/i);
    expect(imageStatusLines(plan)).toEqual([]);
    expect((await tlsStatusReport(deps, plan)).lines.join("\n")).not.toContain("Proxy:");
  });

  it("says what to do before anything is deployed, and reads nothing", async () => {
    const { deps, plan, cloud } = await managedCloudProject(id, { deployed: false });
    const report = await componentStatusReport(deps, plan);
    expect(report.lines[0]).toContain(`${name}: this computer holds no state`);
    expect(report.lines[0]).toContain("`opscrew provision`");
    expect(cloud.calls).toEqual([]);
  });

  it("shows why the cloud could not be read instead of failing", async () => {
    const { deps, plan, services } = await managedCloudProject(id, {
      cloud: {
        readStatus: async () => {
          throw Object.assign(new Error("The token expired."), {
            code: "CREDENTIALS_INVALID",
            hint: "Sign in again.",
          });
        },
      },
    });
    const report = await componentStatusReport(deps, plan, { services });
    expect(report.lines).toContain(
      `OpsCrew could not read the app on ${name}. The token expired. Sign in again.`,
    );
  });
});

describe.each(MANAGED_CLOUDS)("a lost connection to %s", (id) => {
  const { name } = CLOUD_FACTS[id];
  const lost = async () => {
    throw new TypeError("fetch failed");
  };

  it("is one line of status and of advise, never the end of either", async () => {
    const { deps, plan, services } = await managedCloudProject(id, {
      setFlags: SCALING[id].setFlags,
      cloud: { readStatus: lost, readScaling: lost },
    });
    const { lines: shown } = await componentStatusReport(deps, plan, { services });
    const own = shown.filter((line) =>
      line.startsWith(`OpsCrew could not read the app on ${name}`),
    );
    expect(own).toHaveLength(1);
    expect(own[0]).toContain("fetch failed");
    expect(own[0]).toContain("Check your connection");
    const report = await runAdvise(deps, plan);
    expect(report.notRead.join()).toContain("fetch failed");
    expect(report.checked.join()).not.toContain("autoscaling");
  });
});

describe("opscrew status on ECS with workers", () => {
  const worker = (name: string, enabled: boolean) => ({
    name,
    command: `node ${name}.js`,
    source: "user" as const,
    count: 1,
    single: false,
    stopGraceSeconds: 30,
    memoryMb: 256,
    enabled,
  });

  it("reads each enabled worker's own service", async () => {
    const { deps, plan, services, cloud } = await managedCloudProject("aws", {
      edit: (made) => ({
        ...made,
        processes: {
          ...made.processes,
          workers: [worker("mail", true), worker("off", false)],
        },
      }),
    });
    await componentStatusReport(deps, plan, { services });
    expect(cloud.calls[0]?.input).toMatchObject({ workers: ["mail"] });
  });
});

describe("opscrew status on an AWS compute whose state isn't read", () => {
  it("doesn't call it healthy", async () => {
    const { deps, plan, services, cloud } = await managedCloudProject("aws", {
      facts: { services: [] },
      setFlags: ["compute.service=lambda-web"],
    });
    expect(plan.target).toMatchObject({ compute: "lambda-web" });
    const report = await componentStatusReport(deps, plan, { services });
    expect(report.cloud).toBeUndefined();
    expect(report.lines[0]).toContain("`opscrew verify` checks that the app answers");
    expect(report.lines.join("\n")).not.toContain("healthy");
    expect(methods(cloud.calls)).toEqual(["verifyCredentials"]);
  });
});

async function lines(read: Awaited<ReturnType<typeof readLogs>>): Promise<string[]> {
  const all: string[] = [];
  for await (const line of read) all.push(`${line.time} ${line.text}`);
  return all;
}

describe("a cloud variable of the terminal that differs from the environment's own output", () => {
  const outputs = {
    log_analytics_workspace_id: "workspace-1",
    key_vault_uri: "https://kv-shop.vault.azure.net/",
    artifact_registry_repository: "europe-west1-docker.pkg.dev/shop-project/images",
  };

  it("loses to the output, which logs says in one line, and stands in without one", async () => {
    const env = { AZURE_LOG_ANALYTICS_WORKSPACE_ID: "another-workspace" };
    const both = await managedCloudProject("azure", { env, outputs });
    await readLogs(both.deps, both.plan, { services: both.services });
    expect(both.cloud.calls[0]?.input).toMatchObject({ logGroup: "workspace-1" });
    const notes = both.deps.reporter.lines.filter((line) =>
      line.message.includes("AZURE_LOG_ANALYTICS_WORKSPACE_ID"),
    );
    expect(notes).toHaveLength(1);
    expect(notes[0]?.message).toContain("another-workspace");

    const alone = await managedCloudProject("azure", { env, outputs: {} });
    await readLogs(alone.deps, alone.plan, { services: alone.services });
    expect(alone.cloud.calls[0]?.input).toMatchObject({ logGroup: "another-workspace" });
    // It may be another environment's, so logs says which one it reads.
    expect(alone.deps.reporter.text()).toContain(
      "it uses AZURE_LOG_ANALYTICS_WORKSPACE_ID from this terminal: another-workspace",
    );
  });

  it("is said when the outputs can't be read, and never used for a change", async () => {
    const env = {
      APP_SECRET: "a-new-value",
      AZURE_LOG_ANALYTICS_WORKSPACE_ID: "another-workspace",
      AZURE_KEY_VAULT_URL: "https://kv-other.vault.azure.net",
      GOOGLE_CLOUD_PROJECT: "another-project",
    };
    for (const [id, variable] of [
      ["azure", "AZURE_LOG_ANALYTICS_WORKSPACE_ID"],
      ["gcp", "GOOGLE_CLOUD_PROJECT"],
    ] as const) {
      const project = await managedCloudProject(id, {
        env,
        outputs,
        // Designed in another terminal, whose project the plan would name.
        edit: (made) => {
          const plan = withAppSecret(made);
          if (plan.target.provider !== "gcp") return plan;
          const { projectId: _named, ...pins } = plan.target.pins;
          return { ...plan, target: { ...plan.target, pins } };
        },
      });
      const { deps, plan, cloud, engine, services } = project;
      engine.output = async () => {
        throw Object.assign(new Error("No OpenTofu here."), { code: "ENGINE_NOT_FOUND" });
      };
      await readLogs(deps, plan, { services });
      const said = deps.reporter.lines.filter((line) => line.message.includes(variable));
      expect(said).toHaveLength(1);
      expect(said[0]?.message).toContain(`it uses ${variable} from this terminal: another-`);

      const before = cloud.calls.length;
      const asked = asks(deps).length;
      const changes: (() => Promise<unknown>)[] = [
        () => rotateCloudAppSecrets(deps, plan, ["app:APP_SECRET"], { engine }),
      ];
      if (id === "gcp") changes.push(() => takeSnapshot(deps, { services }));
      for (const change of changes) {
        await expect(change()).rejects.toMatchObject({
          code: "PHASE_PRECONDITION",
          message: expect.stringMatching(/No OpenTofu here\..*Nothing was changed\./),
          hint: expect.stringContaining("OpenTofu or Terraform"),
        });
      }
      expect(cloud.calls).toHaveLength(before);
      expect(asks(deps)).toHaveLength(asked);
    }
  });

  it("is never used for a change after a provision that stopped before the output was there", async () => {
    const env = {
      APP_SECRET: "a-new-value",
      AZURE_KEY_VAULT_URL: "https://kv-other.vault.azure.net",
      GOOGLE_CLOUD_PROJECT: "another-project",
    };
    for (const id of ["azure", "gcp"] as const) {
      const { deps, plan, cloud, engine, services } = await managedCloudProject(id, {
        env,
        edit: withAppSecret,
      });
      engine.outputs = {};
      const asked = asks(deps).length;
      const changes: (() => Promise<unknown>)[] = [
        () => rotateCloudAppSecrets(deps, plan, ["app:APP_SECRET"], { engine }),
      ];
      if (id === "gcp") changes.push(() => takeSnapshot(deps, { services }));
      for (const change of changes) {
        await expect(change()).rejects.toMatchObject({
          code: "PHASE_PRECONDITION",
          message: expect.stringContaining("Nothing was changed."),
          hint: expect.stringContaining("Finish `opscrew provision"),
        });
      }
      expect(cloud.calls).toHaveLength(0);
      expect(asks(deps)).toHaveLength(asked);
    }
  });

  it("loses to the project the plan names when the outputs name none", async () => {
    const { deps, plan, cloud, engine, services } = await managedCloudProject("gcp", {
      env: { GOOGLE_CLOUD_PROJECT: "another-project" },
      edit: (made) =>
        made.target.provider === "gcp"
          ? {
              ...made,
              target: {
                ...made.target,
                pins: { ...made.target.pins, projectId: "planned-project" },
              },
            }
          : made,
    });
    engine.outputs = {};
    await readLogs(deps, plan, { services });
    expect(cloud.envs.map((read) => read.GOOGLE_CLOUD_PROJECT)).toEqual(["planned-project"]);
    expect(deps.reporter.text()).toContain("another-project");
  });

  it("gives a rotation the environment's own Key Vault, named in the approval and bound to it", async () => {
    const rotate = async (vault: string) => {
      const { deps, plan, cloud, engine } = await managedCloudProject("azure", {
        env: { APP_SECRET: "a-new-value", AZURE_KEY_VAULT_URL: "https://kv-other.vault.azure.net" },
        outputs: { ...outputs, key_vault_uri: vault },
        edit: withAppSecret,
      });
      const { hash } = await rotateCloudAppSecrets(deps, plan, ["app:APP_SECRET"], { engine });
      return { hash, details: asks(deps).at(-1)?.details, env: cloud.envs.at(-1) };
    };
    const one = await rotate("https://kv-shop.vault.azure.net/");
    expect(one.details).toContain("https://kv-shop.vault.azure.net");
    expect(one.details).not.toContain("kv-other");
    expect(one.env?.AZURE_KEY_VAULT_URL).toContain("kv-shop");
    expect((await rotate("https://kv-new.vault.azure.net/")).hash).not.toBe(one.hash);
  });

  it("gives every Google Cloud command the project of the environment's own resources", async () => {
    const { deps, plan, cloud, engine, services } = await managedCloudProject("gcp", {
      env: { APP_SECRET: "a-new-value", GOOGLE_CLOUD_PROJECT: "another-project" },
      outputs,
      edit: withAppSecret,
    });
    await componentStatusReport(deps, plan, { services });
    await readLogs(deps, plan, { services });
    await listSnapshots(deps, { services });
    await takeSnapshot(deps, { services });
    await rotateCloudAppSecrets(deps, plan, ["app:APP_SECRET"], { engine });
    await runAdvise(deps, plan, { services });
    expect(cloud.envs.length).toBeGreaterThanOrEqual(6);
    expect(new Set(cloud.envs.map((env) => env.GOOGLE_CLOUD_PROJECT))).toEqual(
      new Set(["shop-project"]),
    );
    expect(deps.reporter.text()).toContain("another-project");
  });
});

describe.each(MANAGED_CLOUDS)("opscrew logs on %s", (id) => {
  const { name } = CLOUD_FACTS[id];
  const { group, label } = STORE[id];

  it("reads the cloud's log store, oldest first, from --since", async () => {
    const { deps, plan, services, cloud } = await managedCloudProject(id, {
      outputs: { log_analytics_workspace_id: "workspace-1" },
      cloud: {
        readLogs: async () => [
          { timestamp: "2026-10-11T11:59:00.000Z", stream: "app", message: "newer" },
          { timestamp: "2026-10-11T11:58:00.000Z", stream: "app", message: "older" },
        ],
      },
    });
    const read = await readLogs(deps, plan, { since: "15m", tail: 50, services });
    expect(read.first).toBe(`${label} (${group}): 2 lines`);
    expect(await lines(read)).toEqual([
      "2026-10-11T11:58:00.000Z older",
      "2026-10-11T11:59:00.000Z newer",
    ]);
    expect(cloud.calls).toEqual([
      {
        method: "readLogs",
        input: expect.objectContaining({
          logGroup: group,
          limit: 50,
          since: new Date("2026-10-11T11:45:00.000Z"),
        }),
      },
    ]);
  });

  it.each([
    ["--follow", { follow: true }],
    ["--service", { service: "worker" }],
    ["--failed", { failed: true }],
  ] satisfies [string, LogOptions][])("refuses %s plainly", async (option, flags) => {
    const { deps, plan, cloud } = await managedCloudProject(id);
    await expect(readLogs(deps, plan, flags)).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: expect.stringContaining(`on ${name}.`),
      hint: expect.stringContaining(`without ${option}`),
    });
    expect(cloud.calls).toEqual([]);
  });
});

describe("opscrew logs on AWS's other computes", () => {
  it("reads Lambda's own log group", async () => {
    const { deps, plan, cloud } = await managedCloudProject("aws", {
      facts: { services: [] },
      setFlags: ["compute.service=lambda-web"],
    });
    await readLogs(deps, plan);
    expect(cloud.calls[0]?.input).toMatchObject({ logGroup: "/aws/lambda/opscrew-shop-api-prod" });
  });

  it("names Lightsail's own place", async () => {
    const { deps, plan, cloud } = await managedCloudProject("aws", {
      facts: { services: [] },
      setFlags: ["compute.service=lightsail-containers"],
    });
    await expect(readLogs(deps, plan)).rejects.toMatchObject({
      hint: expect.stringContaining("aws lightsail get-container-log"),
    });
    expect(cloud.calls).toEqual([]);
  });
});

/** A snapshot id of the form OpsCrew's own snapshots have. */
const SNAPSHOT = "20261011T110000Z";

describe.each(MANAGED_CLOUDS)("opscrew snapshot on %s", (id) => {
  const { database, region, name } = CLOUD_FACTS[id];

  it("lists the cloud's backups of the database, the newest first", async () => {
    const backup = (backupId: string, createdAt: string) => ({
      id: backupId,
      service: database,
      engine: "postgres",
      createdAt,
      status: "available",
    });
    const { deps, cloud } = await managedCloudProject(id, {
      cloud: {
        listSnapshots: async () => [
          backup("older", "2026-10-09T03:00:00.000Z"),
          { ...backup("newer", "2026-10-10T03:00:00.000Z"), automatic: true },
        ],
      },
    });
    const asked = asks(deps).length;
    const found = await listSnapshots(deps);
    expect(found.map((entry) => [entry.id, entry.kind])).toEqual([
      ["newer", "scheduled"],
      ["older", "manual"],
    ]);
    expect(snapshotListLines(found)[0]).toContain(`on ${name}`);
    expect(methods(cloud.calls)).toEqual(["listSnapshots"]);
    expect(asks(deps).length).toBe(asked);
  });

  it("takes one only once its hash is approved, and says where it is restored", async () => {
    const { deps, cloud, services } = await managedCloudProject(id);
    const asked = asks(deps).length;
    const taken = await takeSnapshot(deps, { services });
    const requests = asks(deps).slice(asked);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ kind: "remote-exec" });
    expect(requests[0]?.details).toContain(taken.id);
    expect(requests[0]?.details).toContain("account-1");
    // The account is checked again right before the change.
    expect(methods(cloud.calls)).toEqual([
      "verifyCredentials",
      "verifyCredentials",
      "takeSnapshot",
    ]);
    expect(cloud.calls[2]?.input).toMatchObject({ region, service: database });
    expect(taken.next).toContain("`opscrew snapshot list`");
    expect(taken.next).toContain("restore it in");
  });

  it("binds the approval to the account and the backup's id", async () => {
    const hash = async (accountId: string, at: string) => {
      const { deps, services } = await managedCloudProject(id, {
        clock: { now: () => new Date(at) },
        cloud: { verifyCredentials: async () => ({ ok: true, accountId }) },
      });
      await takeSnapshot(deps, { services });
      return asks(deps).at(-1)?.planHash;
    };
    const at = "2026-10-11T12:00:00.000Z";
    const first = await hash("account-1", at);
    expect(await hash("account-1", at)).toBe(first);
    expect(await hash("account-2", at)).not.toBe(first);
    expect(await hash("account-1", "2026-10-11T13:00:00.000Z")).not.toBe(first);
  });

  it("takes nothing once the credentials are another account's, or without a known account", async () => {
    let accountId = "account-1";
    let switching = false;
    const changed = await managedCloudProject(id, {
      cloud: { verifyCredentials: async () => ({ ok: true, accountId }) },
      approvalHandler: new ScriptedApprovalHandler(() => {
        if (switching) accountId = "account-2";
        return true;
      }),
    });
    switching = true;
    const { services } = changed;
    await expect(takeSnapshot(changed.deps, { services })).rejects.toThrow(/account-2.*account-1/);
    expect(methods(changed.cloud.calls)).not.toContain("takeSnapshot");

    let known = true;
    const unknown = await managedCloudProject(id, {
      cloud: {
        verifyCredentials: async () => ({ ok: true, ...(known ? { accountId: "account-1" } : {}) }),
      },
    });
    known = false;
    const asked = asks(unknown.deps).length;
    await expect(takeSnapshot(unknown.deps, { services: unknown.services })).rejects.toMatchObject({
      code: "CREDENTIALS_INVALID",
    });
    expect(asks(unknown.deps)).toHaveLength(asked);
  });

  it("takes nothing when it isn't approved", async () => {
    let approve = true;
    const { deps, cloud, services } = await managedCloudProject(id, {
      approvalHandler: new ScriptedApprovalHandler(() => approve),
    });
    approve = false;
    await expect(takeSnapshot(deps, { services })).rejects.toThrow(/No snapshot was taken/);
    expect(methods(cloud.calls)).not.toContain("takeSnapshot");
  });

  it("has nothing to read before the first provision", async () => {
    const { deps, cloud } = await managedCloudProject(id, { deployed: false });
    await expect(listSnapshots(deps)).rejects.toMatchObject({ code: "PHASE_PRECONDITION" });
    await expect(takeSnapshot(deps)).rejects.toMatchObject({ code: "PHASE_PRECONDITION" });
    expect(cloud.calls).toEqual([]);
  });

  it("refuses to restore, delete, drill and schedule plainly, and says where that is done", async () => {
    const { deps, cloud } = await managedCloudProject(id);
    const asked = asks(deps).length;
    for (const command of [
      () => restoreSnapshot(deps, SNAPSHOT),
      () => deleteSnapshot(deps, SNAPSHOT),
      () => drillSnapshot(deps, undefined),
      () => snapshotScheduleOn(deps, { every: "daily" }),
      () => snapshotDrillScheduleOn(deps),
    ]) {
      await expect(command()).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringContaining(`on ${name}. Nothing was changed.`),
        hint: expect.stringContaining("opscrew snapshot list"),
      });
    }
    await expect(takeServerSnapshot(deps)).rejects.toMatchObject({ code: "PHASE_PRECONDITION" });
    expect(cloud.calls).toEqual([]);
    expect(asks(deps).length).toBe(asked);
  });
});

describe.each(MANAGED_CLOUDS)("opscrew rollback on %s", (id) => {
  it("is refused with how to go back instead, reading nothing", async () => {
    const { deps, cloud } = await managedCloudProject(id);
    await expect(rollback(deps, {})).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: `OpsCrew can't roll back an app on ${CLOUD_FACTS[id].name}. Nothing was changed.`,
      hint: expect.stringContaining("git revert"),
    });
    expect(cloud.calls).toEqual([]);
  });
});

describe.each(MANAGED_CLOUDS)("opscrew retarget from %s", (id) => {
  it("is refused with how to move instead, changing nothing", async () => {
    const { deps, plan, cloud } = await managedCloudProject(id);
    await expect(startMove(deps, plan, {})).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining(`to or away from ${CLOUD_FACTS[id].name}`),
      hint: expect.stringContaining("opscrew destroy"),
    });
    expect(cloud.calls).toEqual([]);
  });
});

describe.each(MANAGED_CLOUDS)("opscrew secure on %s", (id) => {
  it("scans the repository and says who runs the servers, never that one is unknown", async () => {
    const { deps } = await managedCloudProject(id);
    const { name } = CLOUD_FACTS[id];
    const { report, hostChecks, probes } = await runSecure(deps, { scanners: [] });
    expect(report).toContain(`## The site on ${name}`);
    expect(report).toContain(`${name} runs the app's servers`);
    expect(report).toContain("`opscrew drift` shows what was changed there since");
    expect(report).toContain("`opscrew verify` checks that it answers");
    expect(report).not.toMatch(/address is not known|does not know the server/i);
    expect([...hostChecks, ...probes]).toEqual([]);
  });
});

describe.each(MANAGED_CLOUDS)("opscrew advise on %s", (id) => {
  const { compute, region } = CLOUD_FACTS[id];
  const { setFlags, most, setting } = SCALING[id];
  const advise = async (hoursAtMost: number | undefined) => {
    const project = await managedCloudProject(id, {
      setFlags,
      cloud: {
        readScaling: async () =>
          hoursAtMost === undefined
            ? {}
            : {
                atMostSince: new Date(
                  Date.parse("2026-10-11T12:00:00.000Z") - hoursAtMost * 3_600_000,
                ).toISOString(),
              },
      },
    });
    const { deps, plan } = project;
    return { ...project, report: await runAdvise(deps, plan) };
  };

  it("proposes more copies once autoscaling ran every copy it may for a day", async () => {
    const { report, cloud } = await advise(30);
    const found = report.proposals.find((p) => p.id === "size.app.autoscale-at-most");
    expect(found?.title).toBe(`Let autoscaling run more than ${most} copies of the app`);
    expect(found?.reasons[0]?.figure).toBe("for 30 hours");
    expect(found?.apply).toMatchObject({ text: expect.stringContaining(`--set ${setting}=`) });
    expect(renderAdviceReport(report, "")).toContain("Price: `opscrew design` shows it");
    expect(cloud.calls).toEqual([
      {
        method: "readScaling",
        input: {
          appName: "shop-api",
          environment: "prod",
          region,
          computeKind: compute,
          most,
        },
      },
    ]);
  });

  it("proposes nothing of it below a day or below the most", async () => {
    for (const hours of [23, undefined]) {
      const { report } = await advise(hours);
      expect(report.proposals.map((p) => p.id)).not.toContain("size.app.autoscale-at-most");
      expect(report.checked.join()).toContain("autoscaling");
      expect(report.notRead).toEqual([]);
    }
  });

  it("doesn't count autoscaling as checked when the cloud found none", async () => {
    const { deps, plan } = await managedCloudProject(id, {
      setFlags,
      cloud: { readScaling: async () => undefined },
    });
    const report = await runAdvise(deps, plan);
    expect(report.checked.join()).not.toContain("autoscaling");
    expect(report.notRead.join()).toContain("autoscaling");
  });

  it("says when the cloud can't be read, and that this computer has no state", async () => {
    const refused = await managedCloudProject(id, {
      setFlags,
      cloud: {
        readScaling: async () => {
          throw Object.assign(new Error("HTTP 403."), { code: "PROVIDER_ERROR" });
        },
      },
    });
    const report = await runAdvise(refused.deps, refused.plan);
    expect(report.notRead.join()).toContain("HTTP 403");
    const none = await managedCloudProject(id, { deployed: false });
    await expect(runAdvise(none.deps, none.plan)).rejects.toThrow(
      /This computer holds no state of prod's resources/,
    );
  });
});

describe("opscrew advise on AWS with scale-in off", () => {
  it("proposes to let autoscaling stop copies, not to add more", async () => {
    const { deps, plan } = await managedCloudProject("aws", {
      setFlags: SCALING.aws.setFlags.filter((flag) => !flag.includes("allowScaleInRemoval")),
      cloud: { readScaling: async () => ({ atMostSince: "2026-10-01T00:00:00.000Z" }) },
    });
    const { proposals } = await runAdvise(deps, plan);
    expect(proposals.find((p) => p.id === "size.app.autoscale-at-most")).toMatchObject({
      title: "Let autoscaling stop copies of the app again",
      apply: { text: expect.stringContaining("compute.allowScaleInRemoval=true") },
    });
  });
});

describe("opscrew advise with a cloud's own advice on the plan", () => {
  it("proposes it with its price and the settings that follow it", async () => {
    const azure = await managedCloudProject("azure", {
      setFlags: ["pins.noNat=false", "network.natGateway=true"],
    });
    const nat = (await runAdvise(azure.deps, azure.plan)).proposals.find(
      (p) => p.id === "cost.env.avoid-nat-gateway",
    );
    expect(nat?.price?.after).toBeLessThan(nat?.price?.before ?? 0);
    expect(nat?.apply).toMatchObject({
      text: expect.stringContaining("--set pins.noNat=true --set network.natGateway=false"),
    });

    const gcp = await managedCloudProject("gcp", { setFlags: ["database.tier=db-f1-micro"] });
    const sla = (await runAdvise(gcp.deps, gcp.plan)).proposals.find(
      (p) => p.id === "reliability.env.cloudsql-sla",
    );
    expect(sla?.apply).toMatchObject({
      text: expect.stringContaining("--set database.tier=db-custom-1-3840"),
    });
  });
});

/** Where each cloud keeps `APP_SECRET`. */
const SECRET_AT: Record<ManagedCloudProviderId, { store: string; name: string }> = {
  aws: { store: "ssm-parameter", name: "/opscrew/shop-api/prod/APP_SECRET" },
  azure: { store: "key-vault", name: "APP_SECRET" },
  gcp: { store: "secret-manager", name: "opscrew_shop-api_prod_APP_SECRET" },
};

/** `plan` with `APP_SECRET` and the secrets `more`. */
function withSecrets(plan: DeployPlan, more: readonly string[]): DeployPlan {
  const { app, ...rest } = withAppSecret(plan);
  const added = more.map((name) => ({ name, secret: true, source: "user" as const }));
  const env = app.env.filter((one) => one.name === "APP_SECRET" || !one.secret);
  return { ...rest, app: { ...app, env: [...env, ...added] } };
}

/** The first provision, with values for the two secrets of {@link withSecrets}. */
async function provisionWithSecrets(
  id: ManagedCloudProviderId,
  deps: TestPhaseDeps,
  input: { plan: DeployPlan; engine: IacEngine; value: string },
) {
  const { value, ...rest } = input;
  const secrets = ["APP_SECRET", "OTHER_KEY"].map((name) => ({ name, value }));
  return provisionManagedCloud(id, deps, { ...rest, secrets });
}

describe.each(MANAGED_CLOUDS)("opscrew rotate on %s", (id) => {
  const value = fakeSecret("stripe-live-key", id);
  const outputs = { key_vault_uri: "https://kv-shop.vault.azure.net/" };

  it("writes the new value to the cloud's store once its hash is approved, never showing it", async () => {
    const { deps, plan, cloud, engine } = await managedCloudProject(id, {
      outputs,
      env: { APP_SECRET: value },
      edit: withAppSecret,
    });
    const asked = asks(deps).length;
    const rotated = await rotateCloudAppSecrets(deps, plan, ["app:APP_SECRET"], { engine });
    const requests = asks(deps).slice(asked);
    expect(requests.map((r) => [r.kind, r.planHash])).toEqual([["remote-exec", rotated.hash]]);
    expect(requests[0]?.details).toContain("account-1");
    // The account is checked again right before the write.
    expect(methods(cloud.calls)).toEqual([
      "verifyCredentials",
      "verifyCredentials",
      "writeSecrets",
    ]);
    expect(cloud.calls[2]?.input).toMatchObject({ secrets: [{ ...SECRET_AT[id], value }] });
    expect(rotated.next).toContain("push to main");
    expect(cloudRotationLine(plan, "")).toContain("APP_SECRET");
    const shown = `${JSON.stringify(requests)}${JSON.stringify(rotated)}${deps.reporter.text()}${JSON.stringify(deps.audit.entries)}`;
    expect(shown).not.toContain(value);
  });

  it("reports and records what was written when it stops halfway", async () => {
    const second = `${value}2`;
    const { deps, plan, cloud, engine } = await managedCloudProject(id, {
      outputs,
      env: { APP_SECRET: value, OTHER_KEY: second },
      edit: (made) => withSecrets(made, ["OTHER_KEY"]),
      cloud: {
        writeSecrets: async ({ secrets }) => {
          throw Object.assign(new Error(`HTTP 500 for ${secrets[1]?.value}`), {
            code: "PROVIDER_ERROR",
            written: [secrets[0]?.name],
          });
        },
      },
    });
    const error = await rotateCloudAppSecrets(deps, plan, ["app:APP_SECRET", "app:OTHER_KEY"], {
      engine,
    }).then(
      () => undefined,
      (reason: unknown) => reason as Error & { hint?: string },
    );
    expect(error?.message).toContain("Written: APP_SECRET.");
    expect(error?.message).toContain("Not confirmed as written: OTHER_KEY.");
    expect(error?.hint).toContain("opscrew rotate app:APP_SECRET app:OTHER_KEY");
    expect(error?.hint).toContain("safe");
    const entry = deps.audit.entries.find((one) => one.kind === "secret-set");
    expect(entry).toMatchObject({
      target: asks(deps).at(-1)?.planHash,
      detail: expect.stringMatching(/^Partial: .*APP_SECRET.*OTHER_KEY/),
    });
    const shown = `${error?.message}${error?.hint}${deps.reporter.text()}${JSON.stringify(deps.audit.entries)}`;
    expect(shown).not.toContain(value);
    expect(cloud.calls.at(-1)?.method).toBe("writeSecrets");
  });

  it("says that it isn't known what was written when the cloud's package doesn't tell", async () => {
    const { deps, plan, cloud, engine } = await managedCloudProject(id, {
      outputs,
      env: { APP_SECRET: value },
      edit: withAppSecret,
      cloud: {
        writeSecrets: async () => {
          throw Object.assign(new Error("HTTP 500"), { code: "PROVIDER_ERROR" });
        },
      },
    });
    const text = "Written: not known. Not confirmed as written: APP_SECRET.";
    await expect(
      rotateCloudAppSecrets(deps, plan, ["app:APP_SECRET"], { engine }),
    ).rejects.toMatchObject({ message: expect.stringContaining(text) });
    const entry = deps.audit.entries.find((one) => one.kind === "secret-set");
    expect(entry?.detail).toContain(text);
    expect(cloud.calls.at(-1)?.method).toBe("writeSecrets");
  });

  it("reports what provision wrote when its own write stops halfway", async () => {
    const { deps, plan, engine, cloud } = await managedCloudProject(id, {
      outputs,
      deployed: false,
      edit: (made) => withSecrets(made, ["OTHER_KEY"]),
      cloud: {
        writeSecrets: async () => {
          throw Object.assign(new Error("HTTP 500"), {
            code: "PROVIDER_ERROR",
            written: ["first"],
          });
        },
      },
    });
    await expect(provisionWithSecrets(id, deps, { plan, engine, value })).rejects.toMatchObject({
      message: expect.stringMatching(/Written: \w+\. Not confirmed as written: \w+/),
      hint: expect.stringContaining("`opscrew provision`"),
    });
    expect(methods(cloud.calls)).toContain("writeSecrets");
    expect(deps.audit.entries.filter((entry) => entry.kind === "secret-set")).toEqual([
      expect.objectContaining({ detail: expect.stringMatching(/^Partial: /) }),
    ]);
  });

  it("writes nothing once the credentials are another account's", async () => {
    let accountId = "account-1";
    let switching = false;
    const { deps, plan, cloud, engine } = await managedCloudProject(id, {
      outputs,
      env: { APP_SECRET: value },
      edit: withAppSecret,
      cloud: { verifyCredentials: async () => ({ ok: true, accountId }) },
      approvalHandler: new ScriptedApprovalHandler(() => {
        if (switching) accountId = "account-2";
        return true;
      }),
    });
    switching = true;
    await expect(rotateCloudAppSecrets(deps, plan, ["app:APP_SECRET"], { engine })).rejects.toThrow(
      /account-2.*account-1/,
    );
    expect(methods(cloud.calls)).not.toContain("writeSecrets");
  });

  it("binds the approval to the account", async () => {
    const hashes: (string | undefined)[] = [];
    for (const accountId of ["account-1", "account-2"]) {
      const { deps, plan, engine } = await managedCloudProject(id, {
        outputs,
        env: { APP_SECRET: value },
        edit: withAppSecret,
        cloud: { verifyCredentials: async () => ({ ok: true, accountId }) },
      });
      hashes.push((await rotateCloudAppSecrets(deps, plan, ["app:APP_SECRET"], { engine })).hash);
    }
    expect(new Set(hashes).size).toBe(2);
  });

  it("binds the approval to the value", async () => {
    const hashes: (string | undefined)[] = [];
    for (const secret of [value, `${value}2`]) {
      const { deps, plan, engine } = await managedCloudProject(id, {
        outputs,
        env: { APP_SECRET: secret },
        edit: withAppSecret,
      });
      hashes.push((await rotateCloudAppSecrets(deps, plan, ["app:APP_SECRET"], { engine })).hash);
    }
    expect(new Set(hashes).size).toBe(2);
  });

  it("writes nothing when it isn't approved", async () => {
    let approve = true;
    const { deps, plan, cloud, engine } = await managedCloudProject(id, {
      outputs,
      env: { APP_SECRET: value },
      edit: withAppSecret,
      approvalHandler: new ScriptedApprovalHandler(() => approve),
    });
    approve = false;
    await expect(
      rotateCloudAppSecrets(deps, plan, ["app:APP_SECRET"], { engine }),
    ).rejects.toMatchObject({ code: "APPROVAL_REFUSED" });
    expect(methods(cloud.calls)).not.toContain("writeSecrets");
  });

  it("refuses a value it doesn't have, another name, an undo and an app not provisioned", async () => {
    const { deps, plan, cloud } = await managedCloudProject(id, { env: {}, edit: withAppSecret });
    const refusals = [
      [["app:APP_SECRET"], {}, /APP_SECRET has no value in this terminal/],
      [["db"], {}, /db is not among the secrets of shop-api/],
      [["app:PORT"], {}, /PORT is not among the secrets/],
      [["app"], { undo: true }, /can't undo a rotation/],
      [["app"], { dropPrevious: true }, /can't drop previous values/],
    ] as const;
    for (const [names, options, message] of refusals) {
      await expect(rotateCloudAppSecrets(deps, plan, names, options)).rejects.toThrow(message);
    }
    expect(cloud.calls).toEqual([]);
    const none = await managedCloudProject(id, {
      deployed: false,
      env: { APP_SECRET: value },
      edit: withAppSecret,
    });
    await expect(rotateCloudAppSecrets(none.deps, none.plan, ["app"])).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
    });
  });

  it("says where to list a secret when the plan has none", async () => {
    const { deps, plan } = await managedCloudProject(id, {
      edit: (made) => ({ ...made, app: { ...made.app, env: [] } }),
    });
    await expect(rotateCloudAppSecrets(deps, plan, ["app"])).rejects.toMatchObject({
      message: expect.stringContaining("shop-api has no secret variable in its plan"),
      hint: expect.stringContaining("`app.env` in opscrew/plan.yaml"),
    });
  });
});

describe("opscrew rotate on Google Cloud", () => {
  it("writes nothing to a secret that isn't in this environment's own state", async () => {
    const { deps, plan, cloud, engine } = await managedCloudProject("gcp", {
      env: { APP_SECRET: "a-new-value" },
      edit: withAppSecret,
    });
    const asked = asks(deps).length;
    const rotate = () => rotateCloudAppSecrets(deps, plan, ["app:APP_SECRET"], { engine });
    engine.resources = ['google_secret_manager_secret.env["OTHER_KEY"]'];
    await expect(rotate()).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringMatching(/no secret for APP_SECRET yet.*Nothing was changed\./),
      hint: expect.stringContaining("opscrew provision"),
    });
    engine.stateResources = async () => {
      throw Object.assign(new Error("The state is damaged."), { code: "ENGINE_FAILED" });
    };
    await expect(rotate()).rejects.toThrow(/The state is damaged\..*Nothing was changed\./);
    expect(cloud.calls).toEqual([]);
    expect(asks(deps)).toHaveLength(asked);
  });
});

describe("opscrew rotate on an EC2 server of AWS", () => {
  it("names provision, which gives the deploy its values", async () => {
    const { deps, plan, cloud } = await managedCloudProject("aws", {
      setFlags: ["compute.service=ec2-compose"],
      deployed: false,
    });
    await expect(rotateCloudAppSecrets(deps, plan, ["app"])).rejects.toMatchObject({
      hint: expect.stringContaining("opscrew provision"),
    });
    expect(cloud.calls).toEqual([]);
  });
});
