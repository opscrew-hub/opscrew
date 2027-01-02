// Feature 123: the running version started again, alone or after a change (T12305, FR-12307).
import { OpsCrewError } from "@opscrew/core";
import { VALUES_END } from "@opscrew/iac-templates";
import { afterEach, describe, expect, it } from "vitest";
import { releaseWorld, type ScriptedApprovalHandler, versionId, versionImage } from "../testing";
import { type AgainOptions, startAgain } from "./again";
import { isReleaseRequest } from "./approval";
import type { CoveredChange } from "./change";

const made: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const remove of made.splice(0)) await remove();
});

async function world() {
  const w = await releaseWorld();
  made.push(w.remove);
  w.fakes.files = { commit: w.first, script: "5".repeat(64) };
  w.fakes.versions = [{ digit: "b", commit: w.first, subject: "The app" }];
  w.fakes.runs("b", w.first);
  const handler = w.deps.approvalHandler as ScriptedApprovalHandler;
  const failure = async (options: AgainOptions = {}) => {
    const error = await startAgain(w.deps, options).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(OpsCrewError);
    return error as OpsCrewError;
  };
  /** What the user does when asked, before the answer; `refused.now` makes the answer a no. */
  const refused = { now: false };
  const asked = { after: () => {} };
  const ask = handler.request.bind(handler);
  handler.request = async (request) => {
    const answer = await ask(request);
    asked.after();
    return refused.now ? { ...answer, approved: false } : answer;
  };
  return { ...w, requests: handler.requests, failure, refused, asked };
}

describe("opscrew release --again (123)", () => {
  it("starts the running version's image with the files that run, and builds nothing", async () => {
    const w = await world();
    const result = await startAgain(w.deps);
    expect(result).toMatchObject({ changed: true, commit: w.first });
    const [request] = w.requests;
    expect(request && isReleaseRequest(request)).toBe(true);
    expect(request?.details).toContain(`Running now: ${w.first.slice(0, 12)} "The app"`);
    expect(request?.details).toContain("nothing is built");
    const [started] = w.fakes.started;
    expect(started?.rest).toBe(`${VALUES_END}\n`);
    expect(started?.script).toContain(`IMAGE_ID=${versionId("b")}`);
    expect(started?.script).toContain("5".repeat(64));
    expect(started?.script).toContain('release.sh\' deploy "$IMAGE_ID"');
    // Neither the repository here nor the Git host was asked for anything.
    expect(w.fakes.pushes).toEqual([]);
    expect(w.fakes.facts.image).toBe(versionImage("b"));
  });

  it("needs a release before it", async () => {
    const w = await world();
    w.fakes.files = undefined;
    const error = await w.failure();
    expect(error.message).toContain(
      "No release from your computer started the version that prod runs",
    );
    expect(error.hint).toContain("opscrew release");
    expect(w.requests).toEqual([]);
  });

  it("follows a start that goes on, and still does its own: the values may have changed", async () => {
    const w = await world();
    w.fakes.lastRun(w.first, "running");
    Object.assign(w.fakes.facts, { runWhat: "again", runImage: versionImage("b") });
    await startAgain(w.deps);
    expect(w.deps.reporter.text()).toContain(`A new start of ${w.first.slice(0, 12)} is running`);
    expect(w.requests).toHaveLength(1);
    expect(w.fakes.started).toHaveLength(1);
  });

  it("works once: the next start of the same version has another hash", async () => {
    const w = await world();
    await startAgain(w.deps);
    const hash = w.requests[0]?.planHash ?? "";
    expect((await w.failure({ approved: [hash] })).code).toBe("PLAN_HASH_MISMATCH");
  });

  it("says which command follows a start whose connection was lost", async () => {
    const w = await world();
    w.fakes.drops = 1;
    const error = await w.failure();
    expect(error.message).toContain("The new start goes on there without it");
    expect(error.hint).toContain("opscrew release --again");
  });
});

describe("a change and the start after it, under one approval (123)", () => {
  const change = (steps: string[]): CoveredChange => ({
    title: "Change STRIPE_KEY of prod",
    lines: ["STRIPE_KEY gets a new value on the server."],
    hash: "c".repeat(64),
    command: "opscrew values set STRIPE_KEY --redeploy",
    apply: async () => {
      steps.push("changed");
    },
    made: "STRIPE_KEY is stored on the server, and the app still runs with the value from before.",
    finish: "opscrew release --again",
  });

  it("asks once, of the kind a change of the server has, and changes just before the start", async () => {
    const w = await world();
    const steps: string[] = [];
    w.fakes.before = (script) => {
      if (script.includes("<< 'OPSCREW_RELEASE'")) steps.push("started");
    };
    await startAgain(w.deps, { change: change(steps) });
    expect(steps).toEqual(["changed", "started"]);
    expect(w.requests).toHaveLength(1);
    const [request] = w.requests;
    expect(request?.kind).toBe("host-apply");
    expect(request?.title).toBe("Change STRIPE_KEY of prod");
    expect(request?.details).toContain("under this same approval: Release");
    expect(request?.details.match(/Plan hash: /g)).toHaveLength(1);
    expect(request?.details).toContain(`Plan hash: ${request?.planHash}`);
  });

  it("changes nothing when it is refused, or when the running version moved on", async () => {
    const w = await world();
    const steps: string[] = [];
    w.refused.now = true;
    const error = await w.failure({ change: change(steps) });
    expect(error.code).toBe("APPROVAL_REFUSED");
    expect(error.hint).toContain("opscrew values set STRIPE_KEY --redeploy");
    w.refused.now = false;
    w.asked.after = () => w.fakes.runs("d", "d".repeat(40));
    expect((await w.failure({ change: change(steps) })).message).toContain("another version");
    expect(steps).toEqual([]);
    expect(w.fakes.started).toEqual([]);
  });

  it("says what is changed and the command that finishes it when the start fails", async () => {
    const w = await world();
    w.fakes.outcome = "1";
    const error = await w.failure({ change: change([]) });
    expect(error.message).toContain("the app still runs with the value from before");
    expect(error.hint).toContain("Then run `opscrew release --again`.");
  });
});
