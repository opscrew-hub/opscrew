/**
 * An app that brings its own database (#617, T7012): what each command says of a folder whose copy
 * stops the app, of one no snapshot holds, and of a database copied while it writes.
 */
import { readFile } from "node:fs/promises";
import { COMPANION_FOLDERS_SERVICE, type DrillRecord, snapshotParts } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { readingsOf, validated } from "../advise/rules/__fixtures__/rule-readings";
import { reliabilityRules } from "../advise/rules/reliability";
import { snapshotDesignLines } from "../design/snapshots";
import {
  healthTimeoutSentence,
  keptHealthTimeout,
  keptReleaseTimeout,
  releaseTimeoutNote,
  releaseTimeoutSentence,
} from "../design/strategy";
import { deploySetupPullRequestBody } from "../provision/publish";
import { oneShotServices } from "../status/components";
import { createTestPhaseDeps, ownPlan, testPlan } from "../testing";
import { portainerPlan } from "../testing/portainer";
import { withOwnDatabase } from "./__fixtures__/own-database";
import { SH_AVAILABLE } from "./__fixtures__/server";
import { snapshotWorld, stagingPlan } from "./__fixtures__/world";
import { drillApprovalLines } from "./drill-core";
import { drillSummary } from "./drill-report";
import {
  appStopsText,
  liveDatabases,
  notCopiedText,
  planStopsText,
  stoppedVolumes,
} from "./folders";
import { snapshotScheduleOn } from "./schedule";
import { takeSnapshot } from "./take";

const SERVER = testPlan({ deployed: true });
const STAGING = stagingPlan([]);
const STOPS =
  'while OpsCrew copies pgdata (snapshot: "stopped"), so the app isn\'t reachable meanwhile';
const NOT_COPIED =
  'Not in any snapshot, as the plan says (storage.volumes[].snapshot: "none"): scratch. A restore leaves that folder as it is, and a restore drill starts with an empty one.';

describe.skipIf(!SH_AVAILABLE)("opscrew snapshot", () => {
  it("asks before it stops the app and its database, and says the app isn't reachable meanwhile", async () => {
    const world = await snapshotWorld(withOwnDatabase(STAGING));
    await takeSnapshot(world.deps, { services: world.services });

    const [request] = world.handler.requests;
    expect(world.handler.requests).toHaveLength(1);
    expect(request?.title).toBe(
      "Maintenance window: stop the app and its companion pg of staging for a copy of vol_pgdata in a snapshot",
    );
    expect(request?.details).toContain(`The app and its companion pg stop once ${STOPS}`);
    expect(request?.details).toContain("also when the copy fails or the server restarts");
    expect(request?.details).not.toContain("keep running");
    const text = world.deps.reporter.text();
    expect(text).toContain("the app and its companion pg stop for its copy");
    expect(text).toContain(NOT_COPIED);
  });

  it("stops nothing when that is refused", async () => {
    const world = await snapshotWorld(withOwnDatabase(STAGING), { answer: () => false });
    await expect(takeSnapshot(world.deps, { services: world.services })).rejects.toMatchObject({
      code: "APPROVAL_REFUSED",
    });
    expect(await world.servers.app?.calls()).toEqual([]);
  });

  it("asks nothing when the folder is copied live", async () => {
    const world = await snapshotWorld(withOwnDatabase(STAGING, { pgdata: "live" }));
    await takeSnapshot(world.deps, { services: world.services });
    expect(world.handler.requests).toEqual([]);
  });
});

describe("opscrew snapshot schedule on", () => {
  it("says the app stops at each scheduled snapshot, without leaving the folder out", async () => {
    const plan = withOwnDatabase(STAGING);
    const deps = await createTestPhaseDeps({ environment: "staging" });
    await writeArtifact("plan", deps.paths.files.plan, plan);
    const { lines } = await snapshotScheduleOn(deps);
    const text = lines.join("\n");
    expect(text).toContain("the app stopped for the copy of pgdata");
    expect(text).toContain(`The app and its companion pg stop at each scheduled snapshot ${STOPS}`);
    expect(text).toContain(NOT_COPIED);
    expect(text).not.toContain("left out");
    expect(await readFile(deps.paths.files.plan, "utf8")).not.toContain("stop:");
  });
});

describe("the pull request that installs it", () => {
  const schedule = { snapshots: { schedule: { every: "daily", keep: 4 } } };
  const body = (plan: DeployPlan) => deploySetupPullRequestBody(plan, "0.0.0");

  it("says when the app stops, before each release and on the schedule", () => {
    const plan = withOwnDatabase(SERVER, { fields: schedule });
    expect(planStopsText(plan)).toContain(
      `The app and its companion pg stop before each release and at each scheduled snapshot ${STOPS}`,
    );
    expect(body(plan)).toContain(`**${planStopsText(plan)}**`);
  });

  it("says nothing when no snapshot stops it", () => {
    const plan = withOwnDatabase(SERVER, { pgdata: "live", fields: schedule });
    expect(planStopsText(plan)).toBeUndefined();
    expect(body(plan)).not.toContain("isn't reachable meanwhile");
  });
});

describe("design and advise", () => {
  const rules = validated(reliabilityRules);
  const copies = (plan: DeployPlan) =>
    rules(readingsOf(plan)).filter((each) => each.id.startsWith("reliability.env.database-copy-"));

  it("name a companion's database whose folder is copied while it writes, and what to do", () => {
    const plan = withOwnDatabase(SERVER, { pgdata: "live" });
    expect(liveDatabases(plan)).toEqual([{ companion: "pg", volume: "pgdata" }]);
    const problem =
      "The companion pg is a database, and snapshots copy its folder pgdata while it writes there, so a restored copy may not open";
    expect(snapshotDesignLines(plan, "").join("\n")).toContain(
      `${problem}. Set snapshot: "stopped" on pgdata (storage.volumes in opscrew/plan.yaml)`,
    );
    expect(copies(plan)).toMatchObject([
      {
        id: "reliability.env.database-copy-pgdata",
        urgency: "soon",
        reasons: [{ text: problem }],
        apply: { kind: "manual", text: expect.stringContaining('Set snapshot: "stopped"') },
      },
    ]);
  });

  it("say in Portainer that OpsCrew can't stop the app there", () => {
    const plan = withOwnDatabase(portainerPlan({ deployed: true }), { pgdata: "live" });
    const [proposal] = copies(plan);
    expect(JSON.stringify(proposal?.apply)).toContain(
      "In your Portainer OpsCrew can't stop the app for a copy",
    );
  });

  it("propose nothing for a stopped or none folder, and design says what each means", () => {
    const plan = withOwnDatabase(SERVER);
    expect(copies(plan)).toEqual([]);
    const text = snapshotDesignLines(plan, "").join("\n");
    expect(text).toContain(`The app and its companion pg stop at each deploy ${STOPS}`);
    expect(text).toContain("`deploy.snapshots: false` in opscrew/plan.yaml");
    expect(text).toContain(NOT_COPIED);
  });
});

describe("the kept folder's own choice (storage.files.snapshot)", () => {
  const files = (snapshot?: "live" | "stopped" | "none", swarm = false) => {
    const base = swarm ? ownPlan() : SERVER;
    return DeployPlanSchema.parse({
      ...base,
      ...(swarm ? { target: { ...base.target, swarm } } : {}),
      storage: { files: { dir: "data", ...(snapshot === undefined ? {} : { snapshot }) } },
    });
  };
  const stops = (plan: DeployPlan) => appStopsText(plan, stoppedVolumes(plan), "at once");

  it("says the app stops for it, and which field asked for that", () => {
    expect(planStopsText(files())).toBeUndefined();
    expect(planStopsText(files("stopped"))).toContain(
      'The app stops before each release while OpsCrew copies files (snapshot: "stopped")',
    );
    expect(notCopiedText(files("none"))).toContain(
      '(storage.files.snapshot: "none"): files. A restore leaves that folder as it is',
    );
  });

  it("says on the user's own Swarm that it stops by default, and what a restarted server does", () => {
    const text = stops(files(undefined, true));
    expect(text).toContain("while OpsCrew copies files, so the app isn't reachable meanwhile");
    expect(text).toContain(
      "if the connection is lost or the server restarts during the copy, the next snapshot starts them",
    );
    // A deploy takes no snapshot on a Swarm.
    expect(planStopsText(files("stopped", true))).toBeUndefined();
  });

  it("says on a Swarm in Portainer that no snapshot copies a folder, a database's neither", () => {
    const base = portainerPlan({ deployed: true });
    const onSwarm = (plan: DeployPlan) =>
      ({ ...plan, target: { ...plan.target, swarm: true } }) as DeployPlan;
    const kept = { ...base, storage: { files: { dir: "data", snapshot: "live" as const } } };
    expect(notCopiedText(onSwarm(kept))).toBe(
      "Not in any snapshot: files. On a Docker Swarm in Portainer, OpsCrew's scheduled snapshots copy databases and no folder of the app, so back it up yourself.",
    );
    const own = onSwarm(withOwnDatabase(base, { pgdata: "live" }));
    expect(liveDatabases(own)).toEqual([]);
    expect(notCopiedText(own)).toMatch(
      /"none"\): scratch\. .* Not in any snapshot either: pgdata\./,
    );
    expect(notCopiedText(kept)).toBeUndefined();
  });

  it("starts a restore drill with an empty folder for none", () => {
    const plan = files("none");
    const lines = drillApprovalLines({
      plan,
      parts: snapshotParts(plan),
      checked: true,
      valueNames: [],
    });
    expect(JSON.stringify(lines)).toContain(
      "The copy starts with an empty folder for files: the snapshot holds none.",
    );
  });
});

describe("a restore drill", () => {
  const plan = withOwnDatabase(SERVER);

  it("says the companions start first, on the copy, and what the app needs in .env.preview", () => {
    const lines = drillApprovalLines({
      plan,
      parts: snapshotParts(plan),
      checked: true,
      valueNames: [],
    });
    const text = JSON.stringify(lines);
    expect(lines.health).toContain("pg and search first, each until it runs and is healthy; then");
    expect(text).toContain("pg opens the restored files, which keep production's logins");
    expect(text).toContain(
      "The copy starts with an empty folder for scratch: the snapshot holds none.",
    );
  });

  it("names the companion that kept the copy from starting", () => {
    const record: DrillRecord = {
      end: "2026-12-25T10:00:00Z",
      kind: "manual",
      result: "failed",
      id: "20261225T095900Z",
      start: "2026-12-25T09:59:30Z",
      parts: [],
      tables: [],
      removal: "removed",
      cleaned: false,
      reason: "start",
      companion: "pg",
    };
    expect(drillSummary(record, { flags: "", ownLogins: [], target: "server" })).toContain(
      "The companion pg did not start or did not get healthy on the restored data, so the app was not started and the drill failed.",
    );
  });
});

describe("deploy.healthTimeoutSeconds in the design", () => {
  const deploy = { ...SERVER.deploy, healthTimeoutSeconds: 300 };

  it("says how long visitors may wait on a recreate, longer than Cloudflare does", () => {
    expect(healthTimeoutSentence(SERVER.deploy)).toBeUndefined();
    expect(healthTimeoutSentence({ ...deploy, strategy: "rolling" })).toBe(
      "A new version has up to 300 seconds to pass its health check (deploy.healthTimeoutSeconds); the running version serves visitors until then.",
    );
    expect(healthTimeoutSentence({ ...deploy, strategy: "recreate" })).toContain(
      "Cloudflare shows an error after 100 seconds",
    );
  });

  it("speaks of no visitors for an app without a web process, and of both limits for LinuxGSM's game", () => {
    const recreate = { ...deploy, strategy: "recreate" as const };
    expect(healthTimeoutSentence(recreate, { kind: "command", command: "node health.js" })).toBe(
      "A new version has up to 300 seconds to pass its health check (deploy.healthTimeoutSeconds).",
    );
    const game = healthTimeoutSentence(recreate, { kind: "linuxgsm" });
    expect(game).toContain("down for up to 300 seconds in all while LinuxGSM does nothing");
    expect(game).toContain("1800 seconds in all (app.healthCheck.installSeconds)");
    expect(game).not.toMatch(/visitors|Cloudflare|pass its health check/);
    expect(healthTimeoutSentence(recreate, { kind: "linuxgsm", installSeconds: 900 })).toContain(
      "900 seconds in all",
    );
    expect(healthTimeoutSentence(SERVER.deploy, { kind: "linuxgsm" })).toBeUndefined();
  });

  it("is kept where OpsCrew waits for a container, and nowhere else", () => {
    for (const provider of ["hetzner", "own", "localhost", "portainer"] as const) {
      expect(keptHealthTimeout({ provider }, deploy)).toEqual({ healthTimeoutSeconds: 300 });
    }
    expect(keptHealthTimeout({ provider: "github-pages" }, deploy)).toEqual({});
    expect(keptHealthTimeout({ provider: "hetzner" }, SERVER.deploy)).toEqual({});
  });
});

describe("deploy.releaseTimeoutMinutes in the design (#664)", () => {
  const deploy = { ...SERVER.deploy, releaseTimeoutMinutes: 240 };
  const app = { ...SERVER.app, releaseCommand: "npm run migrate" };

  it("says how long the release command has, when there is one", () => {
    expect(releaseTimeoutSentence({ app, deploy })).toContain("up to 240 minutes");
    expect(releaseTimeoutSentence({ app, deploy: SERVER.deploy })).toBeUndefined();
    expect(
      releaseTimeoutSentence({ app: { ...app, releaseCommand: undefined }, deploy }),
    ).toBeUndefined();
  });

  it("says when another target lowers it or leaves it out", () => {
    const { cicd } = SERVER;
    const note = (provider: Parameters<typeof releaseTimeoutNote>[1]["target"]["provider"]) =>
      releaseTimeoutNote(deploy, { target: { provider }, cicd });
    expect(note("own")).toBeUndefined();
    expect(note("portainer")).toBe(
      "deploy.releaseTimeoutMinutes is 120 now, no longer 240: that is the most the release command can have in your Portainer, which deploys nothing else while the command runs.",
    );
    expect(note("aws")).toBe(
      "deploy.releaseTimeoutMinutes (240) is left out: it can't be set on Amazon Web Services (AWS). A release command always has 30 minutes there.",
    );
    expect(note("github-pages")).toMatch(/is left out: it can't be set on [^.]+\.$/);
    expect(
      releaseTimeoutNote(SERVER.deploy, { target: { provider: "aws" }, cicd }),
    ).toBeUndefined();
  });

  it("is kept on another target, no longer than that one holds", () => {
    const { cicd } = SERVER;
    const kept = (provider: Parameters<typeof keptReleaseTimeout>[0]["target"]["provider"]) =>
      keptReleaseTimeout({ target: { provider }, cicd }, deploy);
    expect(kept("own")).toEqual({ releaseTimeoutMinutes: 240 });
    expect(kept("hosting")).toEqual({ releaseTimeoutMinutes: 240 });
    expect(kept("portainer")).toEqual({ releaseTimeoutMinutes: 120 });
    expect(kept("aws")).toEqual({});
    expect(kept("github-pages")).toEqual({});
    expect(
      keptReleaseTimeout({ target: { provider: "own" }, cicd: { provider: "gitlab-ci" } }, deploy),
    ).toEqual({ releaseTimeoutMinutes: 120 });
  });
});

describe("opscrew status", () => {
  it("takes the step that gives new folders their owner for no stopped service", () => {
    expect(oneShotServices(withOwnDatabase(STAGING)).has(COMPANION_FOLDERS_SERVICE)).toBe(true);
    expect(oneShotServices(SERVER).has(COMPANION_FOLDERS_SERVICE)).toBe(false);
  });
});
