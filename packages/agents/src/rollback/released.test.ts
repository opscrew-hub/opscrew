// Feature 123: `opscrew rollback` where the user releases the app (T12305, FR-12306).
import { OpsCrewError } from "@opscrew/core";
import { VALUES_END } from "@opscrew/iac-templates";
import { DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { selfHostedServices } from "../design/sizing";
import {
  releasedPlan,
  releaseWorld,
  type ScriptedApprovalHandler,
  versionId,
  versionImage,
} from "../testing";
import { type RollbackOptions, rollback } from "./index";

const made: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const remove of made.splice(0)) await remove();
});

/** Two releases, the second one running, and a third image that a cleanup removed. */
async function world(o: Parameters<typeof releaseWorld>[0] = {}) {
  const w = await releaseWorld(o);
  made.push(w.remove);
  const second = await w.folder.commit("Show prices", { "src/a.js": "2\n" });
  w.fakes.files = { commit: second, script: "5".repeat(64) };
  w.fakes.versions = [
    { digit: "c", commit: second, subject: "Show prices" },
    { digit: "b", commit: w.first, subject: "The app" },
    { digit: "a", commit: "a".repeat(40), subject: "The start", gone: true },
  ];
  w.fakes.runs("c", second);
  const handler = w.deps.approvalHandler as ScriptedApprovalHandler;
  const failure = async (options: RollbackOptions = {}) => {
    const error = await rollback(w.deps, options).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(OpsCrewError);
    return error as OpsCrewError;
  };
  return { ...w, second, requests: handler.requests, failure };
}

describe("opscrew rollback where the user releases the app (123)", () => {
  it("starts the version before, by its image on the server, with the files that run now", async () => {
    const w = await world();
    const result = await rollback(w.deps, {});
    expect(result).toMatchObject({
      kind: "rolled-back",
      status: "deployed",
      target: { digest: versionId("b"), commit: w.first },
      from: { digest: versionId("c"), commit: w.second },
      paused: false,
    });
    const [request] = w.requests;
    expect(request?.kind).toBe("promote");
    expect(request?.details).toContain(`Back to: ${w.first.slice(0, 12)} "The app"`);
    expect(request?.details).toContain("nothing is built");
    expect(request?.details).toContain("nothing is paused");
    const [started] = w.fakes.started;
    expect(started?.script).toContain(`git read-tree ${w.second} && `);
    expect(started?.script).toContain(`IMAGE_ID=${versionId("b")}`);
    expect(started?.script).toContain('release.sh\' rollback "$IMAGE_ID"');
    expect(started?.rest).toBe(`${VALUES_END}\n`);
    expect(w.fakes.facts.image).toBe(versionImage("b"));
    // The commit is not needed here, and nobody pushes one.
    expect(w.fakes.pushes).toEqual([]);
  });

  it("lists the versions, with the ones whose image is gone apart", async () => {
    const w = await world();
    const list = await rollback(w.deps, { list: true });
    expect(list).toMatchObject({
      kind: "list",
      versions: [
        { commit: w.second, marks: ["running"] },
        { commit: w.first, marks: ["previous"] },
      ],
      leftOut: [{ commit: "a".repeat(40) }],
    });
    expect(list.kind === "list" && list.leftOut[0]?.reason).toContain(
      "opscrew release aaaaaaaaaaaa",
    );
    expect(w.requests).toEqual([]);
  });

  it("says that the version before is gone before it asks or changes anything", async () => {
    const w = await world();
    for (const version of w.fakes.versions) if (version.digit === "b") version.gone = true;
    const error = await w.failure();
    expect(error.message).toContain("The server no longer has the image of");
    expect(error.message).toContain("Nothing was changed");
    expect(error.hint).toContain(`opscrew release ${w.first.slice(0, 12)}`);
    expect(w.requests).toEqual([]);
    expect(w.fakes.started).toEqual([]);
  });

  it("goes to the version --to names, by commit or image, and refuses what it can't", async () => {
    const w = await world();
    for (const [to, says] of [
      ["main", "is not a commit"],
      ["a".repeat(8), "no longer has the image"],
      ["e".repeat(8), "is not among the versions"],
      [w.second.slice(0, 7), "already"],
    ] as const) {
      expect((await w.failure({ to })).message).toContain(says);
    }
    expect(w.requests).toEqual([]);
    await rollback(w.deps, { to: versionId("b").slice(0, 20) });
    expect(w.fakes.facts.image).toBe(versionImage("b"));
  });

  it("goes back from a rollback to the version before that one, not forward again", async () => {
    const w = await world();
    w.fakes.versions = w.fakes.versions.map((version) => ({ ...version, gone: false }));
    w.fakes.runs("b", w.first);
    const result = await rollback(w.deps, {});
    expect(result).toMatchObject({ target: { digest: versionId("a") } });
  });

  it("follows a rollback whose connection was lost, and doesn't go back once more", async () => {
    const w = await world();
    w.fakes.drops = 1;
    const lost = await w.failure();
    expect(lost.message).toContain("The rollback goes on there without it");
    expect(lost.hint).toContain("opscrew rollback");
    const result = await rollback(w.deps, {});
    expect(result).toMatchObject({ target: { digest: versionId("b"), commit: w.first } });
    expect(w.fakes.started).toHaveLength(1);
    expect(w.requests).toHaveLength(1);
  });

  it("binds the version, the server and its last run, so the hash works once", async () => {
    const w = await world();
    await rollback(w.deps, {});
    const hash = w.requests[0]?.planHash ?? "";
    w.fakes.runs("c", w.second);
    expect((await w.failure({ approveHash: hash })).code).toBe("PLAN_NOT_APPROVED");
  });

  it("says that the earlier version didn't start, and what runs", async () => {
    const w = await world();
    w.fakes.outcome = "1";
    w.fakes.log = ["The earlier version did not pass its health check"];
    const error = await w.failure();
    expect(error.message).toContain(`The rollback to ${w.first.slice(0, 12)} failed`);
    expect(error.message).toContain(`The server runs ${w.second.slice(0, 12)}`);
  });

  it("refuses a version that ran with a service the app no longer has", async () => {
    const withCache = DeployPlanSchema.parse({
      ...releasedPlan(),
      services: selfHostedServices({ postgres: true, redis: true }),
    });
    const w = await world({ plan: withCache });
    await writeArtifact("plan", w.deps.paths.files.plan, releasedPlan());
    const third = await w.folder.commit("No cache", {});
    w.fakes.files = { commit: third, script: "5".repeat(64) };
    w.fakes.versions.unshift({ digit: "d", commit: third });
    w.fakes.runs("d", third);
    const error = await w.failure();
    expect(error.message).toContain("ran with the service redis");
    expect(w.requests).toEqual([]);
  });

  it("has nothing to resume, and says so", async () => {
    const w = await world();
    expect(await rollback(w.deps, { resume: true })).toEqual({ kind: "resumed", wasPaused: false });
    expect(w.deps.reporter.text()).toContain("leaves nothing to resume");
  });
});
