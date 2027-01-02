/**
 * Rotating a database with a standby (057, T5712, the lead's answer 2): `replicator-password`
 * keeps its value, and `opscrew rotate` says so and why; the database's other secrets rotate as
 * before. Without `replica` nothing changes.
 */
import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { REPLICATOR_SECRET } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { generatedValuesFile } from "../shared/app-secrets";
import { splitStagingPlan } from "../snapshot/__fixtures__/world";
import { createTestPhaseDeps, type ScriptedApprovalHandler, type TestPhaseDeps } from "../testing";
import { credentialInventory } from "./inventory";
import { approveRotation, type RotationPlan, rotationHash, serverRuns, serviceSteps } from "./plan";
import { GITHUB_WORDS } from "./services-host";
import { completePendingRotation, newRotationValues, serviceValues } from "./values";

const value = () => randomBytes(32).toString("hex");

const KEPT_LINE =
  "db's replicator-password (its standby's replication login) is kept as it is: rotating it also needs the standby's primary_conninfo changed, which OpsCrew doesn't do yet.";

/** `db` on server `data` with its standby on the app's server, or without one. */
function plan(replica = true): DeployPlan {
  const base = splitStagingPlan();
  return DeployPlanSchema.parse({
    ...base,
    services: base.services.map((s) =>
      s.name === "db" && replica ? { ...s, replica: { server: "app" } } : s,
    ),
    // A standby on the app's server is recorded there.
    ...(replica
      ? { deployment: { ...base.deployment, replicas: { db: { server: "app", major: 17 } } } }
      : {}),
  });
}

/** The generated values provision keeps: the database's password and its replicator's. */
async function withValues(): Promise<{ deps: TestPhaseDeps; replicator: string }> {
  const deps = await createTestPhaseDeps({ environment: "staging" });
  const replicator = value();
  await mkdir(dirname(generatedValuesFile(deps)), { recursive: true });
  await writeFile(
    generatedValuesFile(deps),
    `${JSON.stringify({
      dbPassword: value(),
      services: {
        db: { [REPLICATOR_SECRET.name]: replicator },
        cache: { password: value() },
      },
    })}\n`,
  );
  return { deps, replicator };
}

const db = (p: DeployPlan) => p.services.filter((s) => s.name === "db");

describe("rotating a database with a standby", () => {
  it("makes a new password and keeps replicator-password's value through to the end", async () => {
    const { deps, replicator } = await withValues();
    const p = plan();
    const values = await newRotationValues(deps, db(p));
    expect(Object.keys(values.services.db ?? {})).toEqual(["password"]);
    const next = await serviceValues(deps, p, values, "new");
    expect(next.db?.[REPLICATOR_SECRET.name]).toBe(replicator);
    expect(next.db?.password).toBe(values.services.db?.password?.new);
    await completePendingRotation(deps, p, values);
    const kept = JSON.parse(await readFile(generatedValuesFile(deps), "utf8"));
    expect(kept.services.db[REPLICATOR_SECRET.name]).toBe(replicator);
    expect(kept.dbPassword).toBe(values.services.db?.password?.new);
  });

  it("says in the rotation's approval that replicator-password is kept, and why", async () => {
    for (const replica of [true, false]) {
      const { deps } = await withValues();
      const p = plan(replica);
      const rotation: RotationPlan = {
        services: db(p),
        values: await newRotationValues(deps, db(p)),
        runs: serverRuns(p, serviceSteps(p, db(p))),
        secrets: [{ name: "OPSCREW_STAGING_APP_ENV" }],
        host: GITHUB_WORDS,
      };
      await approveRotation(
        deps,
        p,
        rotation,
        rotationHash(deps, p, rotation),
        "opscrew rotate db",
      );
      const details = (deps.approvalHandler as ScriptedApprovalHandler).requests[0]?.details ?? "";
      expect(details).toContain("db (PostgreSQL) on server data, its password: a short swap");
      if (replica) expect(details).toContain(KEPT_LINE);
      else expect(details).not.toContain("replicator");
    }
  });

  it("writes the database's env file on the standby's server too, running nothing there", async () => {
    const p = plan();
    const steps = serviceSteps(p, db(p));
    const standby = steps.filter((step) => step.standby === true);
    expect(standby).toHaveLength(1);
    expect(standby[0]).toMatchObject({
      server: "app",
      step: {
        service: "db",
        envFile: "db.env",
        mode: "dual",
        secrets: [],
        begin: [],
        finish: [],
        recreate: false,
      },
    });
    // The primary's own steps are as before, on its server.
    expect(steps.filter((step) => step.standby !== true).map((step) => step.server)).toEqual([
      "data",
    ]);
    const app = serverRuns(p, steps).find((run) => run.server === "app");
    // rotate.sh writes db.env there.
    expect(app?.script).toContain("> db.env.new");
    // Nothing on the standby is created again: neither the database nor its pooler.
    expect(app?.script).not.toMatch(/up -d --no-deps --wait( --force-recreate)? db/);

    const { deps } = await withValues();
    const rotation: RotationPlan = {
      services: db(p),
      values: await newRotationValues(deps, db(p)),
      runs: serverRuns(p, steps),
      secrets: [{ name: "OPSCREW_STAGING_APP_ENV" }],
      host: GITHUB_WORDS,
    };
    await approveRotation(deps, p, rotation, rotationHash(deps, p, rotation), "opscrew rotate db");
    const details = (deps.approvalHandler as ScriptedApprovalHandler).requests[0]?.details ?? "";
    expect(details).toContain(
      "db's standby on the app's server: its env file db.env gets the new values too, so they are there if it becomes the primary; nothing restarts there.",
    );
    expect(details).not.toContain("db (PostgreSQL) on the app's server, its :");

    // Without a standby, no such step.
    expect(serviceSteps(plan(false), db(plan(false))).some((step) => step.standby)).toBe(false);
  });

  it("says in the list of credentials that replicator-password is kept, and why", async () => {
    const { deps } = await withValues();
    const listed = (p: DeployPlan) =>
      credentialInventory(deps, p).then((list) => list.find((c) => c.name === "db")?.changes);
    const without = await listed(plan(false));
    expect(without).not.toContain("replicator");
    expect(await listed(plan())).toBe(`${without} ${KEPT_LINE}`);
  });
});
