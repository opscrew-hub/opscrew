// Feature 123, T12312: `opscrew rollback --sign` with real Git and ssh-keygen (FR-12313).
import { rm } from "node:fs/promises";
import { OpsCrewError } from "@opscrew/core";
import { parseReleaseTagMessage } from "@opscrew/iac-templates";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  releasedPlan,
  type ScriptedApprovalHandler,
  signedPlan,
  signedWorld,
  signingKeys,
} from "../testing";
import { type RollbackOptions, rollback } from "./index";

let keys: Awaited<ReturnType<typeof signingKeys>>;
const made: (() => Promise<void>)[] = [];
beforeAll(async () => {
  keys = await signingKeys(["laptop"]);
}, 60_000);
afterAll(() => rm(keys.folder.outside, { recursive: true, force: true, maxRetries: 5 }));
afterEach(async () => {
  for (const remove of made.splice(0)) await remove();
});

/** Two releases, the second one running; the first one's image is gone. */
async function world(plan = signedPlan(keys.keys)) {
  const [laptop] = keys.keys;
  if (laptop === undefined) throw new Error("no key");
  const w = await signedWorld([laptop], plan);
  made.push(w.remove);
  const second = await w.folder.commit("Show prices", { "src/a.js": "2\n" });
  w.fakes.files = { commit: second, script: "5".repeat(64) };
  w.fakes.versions = [
    { digit: "c", commit: second, subject: "Show prices" },
    { digit: "b", commit: w.first, subject: "The app", gone: true },
  ];
  w.fakes.runs("c", second);
  const { requests } = w.deps.approvalHandler as ScriptedApprovalHandler;
  const back = (options: RollbackOptions = {}) =>
    rollback(w.deps, { sign: true, services: { sleep: async () => {} }, ...options });
  const failure = async (options: RollbackOptions = {}) => {
    const error = await back(options).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(OpsCrewError);
    return error as OpsCrewError;
  };
  return { ...w, second, requests, back, failure };
}

describe("opscrew rollback --sign (123)", { timeout: 120_000 }, () => {
  it("signs the version before as a rollback, also when its image is gone, and follows it", async () => {
    const w = await world();
    w.takes("released", { what: "rollback" });
    expect(await w.back()).toMatchObject({
      kind: "rolled-back",
      status: "deployed",
      target: { commit: w.first },
      signedRelease: 1,
      paused: false,
    });
    const [request] = w.requests;
    expect(request?.title).toContain("again, as a rollback, signed as number 1");
    expect(request?.details).toMatch(/GO AWAY with this release \(1\):\n.*Show prices/);
    expect(request?.details).toContain("the database stays as it is");
    const [tag] = await w.tags();
    expect(tag?.commit).toBe(w.first);
    const text = await w.folder.git(["cat-file", "tag", tag?.id ?? ""], w.host);
    expect(parseReleaseTagMessage(text.split("\n")[5] ?? "")?.action).toBe("rollback");
    expect(w.fakes.started).toEqual([]);
  });

  it("goes by the commit alone without a way to the server", async () => {
    const w = await world();
    w.fakes.before = () => {
      throw new OpsCrewError("COMMAND_FAILED", "The server did not answer.");
    };
    expect((await w.failure()).hint).toContain("--sign --to <commit>");
    const result = await w.back({ to: w.first.slice(0, 10), withoutHistory: true });
    expect(result).toMatchObject({ status: "waiting", target: { commit: w.first } });
    expect((await w.tags())[0]?.commit).toBe(w.first);
  });

  it("refuses what a tag can't say, before it asks for anything", async () => {
    const w = await world();
    expect((await w.failure({ database: "snapshot" })).message).toContain(
      "leaves the database as it is",
    );
    expect((await w.failure({ keepQueues: true })).hint).toContain("--keep-queues");
    expect((await w.failure({ list: true })).message).toContain("--list signs nothing");
    w.fakes.versions = [
      { digit: "c", commit: w.second },
      { digit: "b", kind: "before" },
    ];
    expect((await w.failure()).message).toContain("doesn't say its commit");
    const plain = await world(releasedPlan());
    expect((await plain.failure()).message).toContain("doesn't release what you sign yet");
    expect([...w.requests, ...plain.requests]).toEqual([]);
  });
});
