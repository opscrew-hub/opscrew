/**
 * `opscrew db promote` with copies on servers created on demand (100, T10020): the app's own server
 * gives them the new primary's address and brings each along, also while the old primary's server is
 * down; with the app's server itself gone, those servers leave the private network instead. A plan
 * without such copies is promoted as before.
 */
import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import type { ApprovalRequest } from "@opscrew/contracts";
import { releaseVariables, workerVariables } from "@opscrew/iac-templates";
import {
  type DeployPlan,
  DeployPlanSchema,
  type PlanService,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it, vi } from "vitest";
import { appEnvText, copyServerAppEnv, parseDotenv } from "../shared";
import { generatedValuesFile } from "../shared/app-secrets";
import { writePoolRecord } from "../shared/pool-record";
import { poolRecordFor } from "../testing/created-servers";
import { withCreatedCopies } from "../testing/on-demand";
import {
  appEnvOf,
  appPrimaryWorld,
  dbOf,
  type SwitchWorld,
  switchWorld,
} from "./__fixtures__/switch";
import { promoteReplica } from "./promote";

// A plan with a pool can't be saved until T10008 turns it on.
vi.mock("@opscrew/plan-schema", async (original) => {
  const { onDemandArtifacts } = await import("../testing/on-demand-artifacts");
  return onDemandArtifacts(await original<typeof import("@opscrew/plan-schema")>());
});

const SET = ".controllers/created/app.env";
const UPLOAD = "created/app.env";
const BRING =
  "OPSCREW_CREATED_HELD=runs sh /usr/local/lib/opscrew/created-copies.sh shop bring-all 900 out-first";

const planOnDisk = (w: SwitchWorld) => readArtifact("plan", w.deps.paths.files.plan);
const promote = (w: SwitchWorld) => promoteReplica(w.deps, { services: w.services });
const steps = (w: SwitchWorld) => w.log.filter((step) => !/: (hold|release)$/.test(step));
const audited = (w: SwitchWorld) => w.deps.audit.entries.map((entry) => entry.action);

/** The settings of a created copy, as the deploy writes them from `plan`. */
const createdEnv = (
  plan: DeployPlan,
  services: Record<string, Record<string, string>>,
  server = "web-9",
) =>
  copyServerAppEnv(
    plan,
    { values: { app: { SESSION_SECRET: "kept-as-it-is" }, build: {}, services } },
    server,
  );

/** `world` with copies on created servers, and what the last deploy left for them on `app`. */
async function created(
  world: SwitchWorld,
  options: Parameters<typeof withCreatedCopies>[1] = { worker: false },
): Promise<SwitchWorld> {
  const plan = withCreatedCopies(world.plan, { installed: true, ...options });
  await writeArtifact("plan", world.deps.paths.files.plan, plan);
  for (const file of [SET, UPLOAD]) {
    world.state.app.files.set(file, createdEnv(plan, world.secrets));
  }
  return { ...world, plan };
}

/** The first approval's text and hash of a promotion that is refused. */
async function asked(w: SwitchWorld): Promise<ApprovalRequest> {
  w.answers.approve = false;
  await promote(w).catch(() => undefined);
  const [request] = w.handler.requests;
  if (request === undefined) throw new Error("nothing was asked");
  return request;
}

describe("opscrew db promote with copies on created servers", () => {
  it("gives them the new address with the app's own and brings them along before the health check", async () => {
    const w = await created(await switchWorld());
    const plan = await promote(w);

    expect(steps(w)).toEqual([
      "github: pause",
      "data: fence",
      "standby: promote",
      "standby: proveWrite",
      "app: write app.env",
      `app: write ${SET}`,
      `app: write ${UPLOAD}`,
      "app: restart app",
      "app: bring created copies",
      "app: health",
    ]);
    // As the next deploy renders them: it changes nothing on the copies for this.
    const env = createdEnv(plan, w.secrets);
    expect(env).toContain(`@${w.standbyAddress}:5432/app`);
    expect(w.state.app.files.get(SET)).toBe(env);
    expect(w.state.app.files.get(UPLOAD)).toBe(env);

    const details = w.handler.requests[0]?.details ?? "";
    expect(details).toContain(
      "The copies on servers created on demand (web-9) follow the app's server.",
    );
    expect(details).toContain(`${SET} (DATABASE_URL) get db's address too`);
    expect(details).toContain(`the files the last deploy uploaded (${UPLOAD})`);
    expect(details).toContain(BRING);
    expect(w.servers.app.calls.map(({ command }) => command)).toContainEqual(
      expect.stringContaining(BRING),
    );
    expect(audited(w)).toEqual(
      expect.arrayContaining([
        "point the copies on created servers at db on standby",
        "bring the copies on created servers to db on standby",
      ]),
    );
    // Their servers stay on the network, with the keys the plan has.
    expect(w.log).not.toContain("standby: drop created servers");
    expect((await planOnDisk(w)).scaling?.pool).toEqual(w.plan.scaling?.pool);
    const shown = [
      w.deps.reporter.text(),
      JSON.stringify(w.deps.audit.entries),
      JSON.stringify(w.handler.requests),
    ].join("\n");
    expect(shown).not.toContain(w.secrets.db.password);
  });

  it("does the same while the old primary's server is down", async () => {
    const w = await created(await switchWorld());
    w.state.data.unreachable = true;
    const plan = await promote(w);
    expect(w.handler.requests.map((request) => request.confirmPhrase)).toEqual(["standby", "data"]);
    expect(steps(w)).toEqual([
      "github: pause",
      "standby: promote",
      "standby: proveWrite",
      "app: write app.env",
      `app: write ${SET}`,
      `app: write ${UPLOAD}`,
      "app: restart app",
      "app: bring created copies",
      "app: health",
    ]);
    expect(w.state.app.files.get(SET)).toBe(createdEnv(plan, w.secrets));
    expect(dbOf(await planOnDisk(w)).server).toBe("standby");
  });

  it("gives their workers the pooler's new address too", async () => {
    const w = await switchWorld();
    const pooled = DeployPlanSchema.parse({
      ...w.plan,
      services: w.plan.services.map((s) =>
        s.name === "db"
          ? { ...s, options: { ...s.options, pooler: "pgbouncer", logins: "separate" } }
          : s,
      ),
    });
    const services = {
      db: {
        ...w.secrets.db,
        "runtime-password": randomBytes(16).toString("hex"),
        "owner-password": randomBytes(16).toString("hex"),
      },
    };
    await writeFile(
      generatedValuesFile(w.deps),
      JSON.stringify({ dbPassword: services.db.password, services }),
    );
    const secret = (_s: PlanService, name: string) => services.db[name as "password"] ?? "";
    const plan = withCreatedCopies(pooled, { installed: true });
    await writeArtifact("plan", w.deps.paths.files.plan, plan);
    const files = (from: DeployPlan) => ({
      "app.env": createdEnv(from, services),
      "worker.db.env": appEnvText(workerVariables(from, secret, "job-9")),
    });
    for (const [name, text] of Object.entries(files(plan))) {
      w.state.app.files.set(`.controllers/created/${name}`, text);
      w.state.app.files.set(`created/${name}`, text);
    }
    w.state.app.files.set("app.env", appEnvOf(plan, services));
    w.state.app.files.set("release.db.env", appEnvText(releaseVariables(plan, secret)));
    w.state.app.files.set("worker.db.env", appEnvText(workerVariables(plan, secret)));

    const promoted = await promote(w);
    for (const [name, text] of Object.entries(files(promoted))) {
      expect(text).toContain(w.standbyAddress);
      for (const folder of [".controllers/created", "created"]) {
        const now = parseDotenv(w.state.app.files.get(`${folder}/${name}`) ?? "");
        expect(now, `${folder}/${name}`).toEqual(parseDotenv(text));
      }
    }
    expect(w.handler.requests[0]?.details).toContain("(web-9 and job-9) follow the app's server");
  });

  it("skips what no deploy wrote yet, and never makes those files", async () => {
    const w = await created(await switchWorld());
    w.state.app.files.delete(SET);
    w.state.app.files.delete(UPLOAD);
    await promote(w);
    expect(w.state.app.files.has(SET)).toBe(false);
    expect(w.state.app.files.has(UPLOAD)).toBe(false);
    expect(w.log).toContain("app: bring created copies");
    expect(dbOf(await planOnDisk(w)).server).toBe("standby");
  });

  it("goes on when a copy can't be brought along, and says so", async () => {
    const cases = [
      { exitCode: 1, stdout: "warning: web-9 doesn't answer.\n", stderr: "" },
      { exitCode: 255, stdout: "", stderr: "" },
    ];
    for (const [i, bring] of cases.entries()) {
      const w = await created(await switchWorld());
      w.state.app.bring = bring;
      await promote(w);
      expect(w.log).toContain("app: health");
      expect(dbOf(await planOnDisk(w)).server).toBe("standby");
      expect(w.deps.reporter.text()).toContain(
        i === 0
          ? "web-9 doesn't answer."
          : "OpsCrew doesn't know whether each copy on a created server runs on the new settings",
      );
      const entry = w.deps.audit.entries.find(({ action }) =>
        action.startsWith("bring the copies"),
      );
      expect(entry?.detail).toBe("not all of them");
    }
  });

  it("starts none for an app the user had stopped, and still gives them the address", async () => {
    const w = await created(await switchWorld());
    w.state.app.held.stopped = '{"stoppedAt":"2026-10-11T10:00:00Z","runId":"local-0a1b2c3d"}';
    w.servers.app.running.delete("app");
    const plan = await promote(w);
    expect(w.log).not.toContain("app: bring created copies");
    expect(w.state.app.files.get(SET)).toBe(createdEnv(plan, w.secrets));
  });

  it("changes nothing while a pool that left the plan is half way through its removal", async () => {
    const w = await switchWorld();
    await writePoolRecord(w.deps.paths, poolRecordFor(w.plan));
    await expect(promote(w)).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringMatching(
        /may still run on servers OpsCrew created on demand \(web-9 and job-9\).*it does not promote db: copies there would keep using the old primary\. Nothing was changed\.$/,
      ),
      hint: expect.stringMatching(
        /^Run `opscrew provision.*it deletes them.*db promote.* again\.$/,
      ),
    });
    expect(w.log).toEqual([]);
    expect(w.handler.requests).toEqual([]);
  });

  it("binds what happens to them to the approval, and leaves other apps' as it was", async () => {
    const plain = await asked(await switchWorld());
    expect(plain.details).not.toContain("on demand");
    const web = await asked(await created(await switchWorld()));
    const both = await asked(await created(await switchWorld(), {}));
    expect(new Set([plain, web, both].map((request) => request.planHash)).size).toBe(3);
  });
});

describe("opscrew db promote with created copies and the app's own server gone", () => {
  it("takes their servers off the network before the promotion, and gives up their keys", async () => {
    const w = await created(await appPrimaryWorld());
    const plan = await promote(w);
    expect(w.log).toEqual([
      "github: pause",
      "standby: hold",
      "standby: drop created servers",
      "standby: promote",
      "standby: proveWrite",
      "standby: release",
    ]);
    const slot = w.plan.scaling?.pool?.slots[0];
    const dropped = w.servers.standby.calls.find(({ command }) => command.includes("nsenter"));
    expect(dropped?.input).toContain("network.drop-peers");
    expect(dropped?.input).toContain(slot?.publicKey);

    const details = w.handler.requests[0]?.details ?? "";
    expect(details).toContain(
      "Only the app's server can update the copies on servers created on demand (web-9), so they stay as they are. Before db is promoted, OpsCrew takes their servers off the app's private network on server standby, as root",
    );
    expect(details).toContain("delete them in your provider's console");
    expect(details).not.toContain(BRING);

    // The next install makes new keys.
    const written = await planOnDisk(w);
    expect(written.scaling?.pool?.slots).toEqual([{ name: "web-9", address: slot?.address }]);
    expect(written.scaling).toEqual(plan.scaling);
    expect(audited(w)).toContain("take the servers created on demand off the private network");
    expect(w.deps.reporter.text()).toContain(
      "Servers OpsCrew created on demand (web-9) may still run and cost money",
    );
  });

  it("promotes also when they can't be taken off, and says what to delete", async () => {
    const w = await created(await appPrimaryWorld());
    w.servers.standby.fail = /nsenter/;
    await promote(w);
    expect(dbOf(await planOnDisk(w)).server).toBe("standby");
    expect(w.deps.reporter.text()).toContain(
      "OpsCrew could not change the app's private network on the server. Until the next `opscrew provision` with server standby up, a server created on demand that still runs may reach what runs there: delete web-9 in your provider's console.",
    );
    expect(audited(w)).not.toContain("take the servers created on demand off the private network");
  });

  it("has nothing to take off before the first install", async () => {
    const w = await created(await appPrimaryWorld(), { worker: false, installed: false });
    await promote(w);
    expect(w.log).not.toContain("standby: drop created servers");
    expect(w.handler.requests[0]?.details).toContain("so they stay as they are. Their servers may");
  });
});
