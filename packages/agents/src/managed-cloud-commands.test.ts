/**
 * The commands of a deployed app on AWS, Azure and Google Cloud (issue #531), each from its own
 * entry point: what it reads or changes there, and the plain refusal of what OpsCrew doesn't do.
 * `opscrew drift` has its own file (`drift/cloud.test.ts`).
 */
import type { ManagedCloudProviderId } from "@opscrew/contracts";
import { fakeSecret } from "@opscrew/core/testing";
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

describe("opscrew status on an AWS compute whose state isn't read", () => {
  it("doesn't call it healthy", async () => {
    const { deps, plan, services, cloud } = await managedCloudProject("aws", {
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
      setFlags: ["compute.service=lambda-web"],
    });
    await readLogs(deps, plan);
    expect(cloud.calls[0]?.input).toMatchObject({ logGroup: "/aws/lambda/opscrew-shop-api-prod" });
  });

  it("names Lightsail's own place", async () => {
    const { deps, plan, cloud } = await managedCloudProject("aws", {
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
    const { deps, cloud } = await managedCloudProject(id);
    const asked = asks(deps).length;
    const taken = await takeSnapshot(deps);
    const requests = asks(deps).slice(asked);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ kind: "remote-exec" });
    expect(requests[0]?.details).toContain(taken.id);
    expect(methods(cloud.calls)).toEqual(["verifyCredentials", "takeSnapshot"]);
    expect(cloud.calls[1]?.input).toMatchObject({ region, service: database });
    expect(taken.next).toContain("`opscrew snapshot list`");
    expect(taken.next).toContain("restore it in");
  });

  it("takes nothing when it isn't approved", async () => {
    let approve = true;
    const { deps, cloud } = await managedCloudProject(id, {
      approvalHandler: new ScriptedApprovalHandler(() => approve),
    });
    approve = false;
    await expect(takeSnapshot(deps)).rejects.toThrow(/No snapshot was taken/);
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

  it("says when the cloud can't be read, and that nothing is provisioned", async () => {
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
    await expect(runAdvise(none.deps, none.plan)).rejects.toThrow(/is not provisioned/);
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
  gcp: { store: "secret-manager", name: "APP_SECRET" },
};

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
    expect(methods(cloud.calls)).toEqual(["verifyCredentials", "writeSecrets"]);
    expect(cloud.calls[1]?.input).toMatchObject({ secrets: [{ ...SECRET_AT[id], value }] });
    expect(rotated.next).toContain("push to main");
    expect(cloudRotationLine(plan, "")).toContain("APP_SECRET");
    const shown = `${JSON.stringify(requests)}${JSON.stringify(rotated)}${deps.reporter.text()}${JSON.stringify(deps.audit.entries)}`;
    expect(shown).not.toContain(value);
  });

  it("binds the approval to the value", async () => {
    const hashes: string[] = [];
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
