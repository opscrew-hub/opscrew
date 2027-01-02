// Feature 123, T12312: what `status` shows of the releases a server picks up by itself (FR-12312).

import { rm } from "node:fs/promises";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { parseSignedRecord, signedRecordScript } from "../release/signed/record";
import { signedAt, signedWorld, signingKeys } from "../testing";
import { deployStateReport } from "./deploys";

let keys: Awaited<ReturnType<typeof signingKeys>>;
const made: (() => Promise<void>)[] = [];
beforeAll(async () => {
  keys = await signingKeys(["laptop"]);
}, 60_000);
afterAll(() => rm(keys.folder.outside, { recursive: true, force: true, maxRetries: 5 }));
afterEach(async () => {
  for (const remove of made.splice(0)) await remove();
});

const COMMIT = "c".repeat(40);
const UNKNOWN = `SHA256:${"k".repeat(43)}`;

async function world() {
  const [laptop] = keys.keys;
  if (laptop === undefined) throw new Error("no key");
  const w = await signedWorld([laptop]);
  made.push(w.remove);
  w.fakes.versions = [{ digit: "b", commit: w.first }];
  w.fakes.runs("b", w.first);
  const report = async () => {
    const { lines, deploys } = await deployStateReport(w.deps, w.plan);
    return { text: lines.join("\n"), signed: deploys?.signed };
  };
  return { ...w, report };
}

describe("signed releases in status (123)", { timeout: 60_000 }, () => {
  it("shows the last look, the last release, and what was refused since with its key and why", async () => {
    const w = await world();
    w.fakes.signed = {
      now: signedAt(300),
      looked: `${signedAt(290)} Nothing new to release.`,
      releases: [
        `${signedAt(0)} 3 started deploy ${COMMIT} laptop -`,
        `${signedAt(60)} 3 released deploy ${COMMIT} laptop -`,
      ],
      refusals: [
        `${signedAt(-60)} 2 laptop It expired at ${signedAt(-90)}.`,
        `${signedAt(120)} 4 ${UNKNOWN} It is signed with a key that is not in the approved plan.`,
        `${signedAt(180)} 5 - It is not signed.`,
      ],
    };
    const { text, signed } = await w.report();
    expect(text).toContain("Last look 2026-10-11 12:04 UTC: Nothing new to release.");
    expect(text).toContain(
      `The last signed release, number 3 (${COMMIT.slice(0, 12)}, signed with laptop), went live 2026-10-11 12:01 UTC.`,
    );
    expect(text).toContain(
      `Refused release 4 (signed with the unknown key ${UNKNOWN}) 2026-10-11 12:02 UTC. It is signed with a key that is not in the approved plan.`,
    );
    expect(text).toContain("Refused release 5 (without a good signature)");
    expect(text).not.toContain("release 2");
    expect(text).toContain("or signed with `opscrew release --sign`");
    expect(signed).toMatchObject({
      lookedAt: signedAt(290),
      last: { number: 3, outcome: "released", key: "laptop" },
      refused: [{ number: 5 }, { number: 4, key: UNKNOWN }],
    });
  });

  it("says when the server stopped looking, why a release failed, and that none is set up", async () => {
    const w = await world();
    w.fakes.signed = {
      now: signedAt(7200),
      looked: `${signedAt(60)} The Git host refused this server's read-only key, so nothing was read.`,
      releases: [`${signedAt(0)} 1 failed deploy ${COMMIT} laptop It could not be built.`],
      refusals: [],
    };
    const { text } = await w.report();
    expect(text).toContain("refused this server's read-only key");
    expect(text).toContain("systemctl status opscrew-signed-release@shop.timer");
    expect(text).toContain("failed 2026-10-11 12:00 UTC. It could not be built.");
    w.fakes.signed = undefined;
    expect((await w.report()).text).toContain("the server isn't set up for them yet");
  });
});

describe("the server's record (123)", () => {
  it("is read by its own lines only", () => {
    expect(signedRecordScript("shop")).toContain("/var/lib/opscrew/releases/shop");
    expect(parseSignedRecord(`now=${signedAt(0)}\n`)).toBeUndefined();
    expect(
      parseSignedRecord(
        [
          `now=${signedAt(0)}`,
          "set=yes",
          `try=${signedAt(0)} 7 interrupted - - - The server went off.`,
          "try=something else",
          `refusal=${signedAt(0)} x laptop It is not signed.`,
        ].join("\n"),
      ),
    ).toEqual({
      now: signedAt(0),
      tries: [{ at: signedAt(0), number: 7, outcome: "interrupted", text: "The server went off." }],
      refusals: [],
    });
  });
});
