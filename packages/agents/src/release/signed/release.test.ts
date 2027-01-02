// Feature 123, T12312: `opscrew release --sign` with real Git and ssh-keygen (FR-12310, FR-12312, D9).
import { rename, rm } from "node:fs/promises";
import { OpsCrewError } from "@opscrew/core";
import {
  appDir,
  BUILD_VALUES,
  parseReleaseTagMessage,
  releaseTagMessage,
  releaseTagName,
  signedRunPath,
} from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { PhaseDeps } from "../../context";
import {
  releasedPlan,
  type ScriptedApprovalHandler,
  signedAt,
  signedPlan,
  signedWorld,
  signingKeys,
} from "../../testing";
import { isReleaseRequest } from "../approval";
import { releaseApp } from "../run";
import { releaseSigned, type SignedReleaseOptions } from "./release";
import { nextNumber, pushesElsewhere, pushTag, signTag } from "./tag";

type Keys = Awaited<ReturnType<typeof signingKeys>>;
let keys: Keys;
let [laptop, desk, thief] = [] as unknown as Keys["keys"];
const made: (() => Promise<void>)[] = [];
beforeAll(async () => {
  keys = await signingKeys(["laptop", "desk", "thief"]);
  [laptop, desk, thief] = keys.keys;
}, 60_000);
afterAll(() => rm(keys.folder.outside, { recursive: true, force: true, maxRetries: 5 }));
afterEach(async () => {
  for (const remove of made.splice(0)) await remove();
});

const sleep = async () => {};

async function world(plan?: DeployPlan) {
  if (laptop === undefined || desk === undefined) throw new Error("no keys");
  const w = await signedWorld([laptop, desk], plan);
  made.push(w.remove);
  w.fakes.runs("b", w.first);
  const { requests } = w.deps.approvalHandler as ScriptedApprovalHandler;
  /** Signs release `number` as `key` would on another computer, and leaves it at the Git host. */
  const signs = async (number: number, commit: string, key = laptop) => {
    await w.signWith(key as NonNullable<typeof key>);
    const message = releaseTagMessage({
      deployment: w.plan.deployment.signedReleases?.id ?? "",
      number,
      action: "deploy",
      expires: new Date(signedAt(3600)),
    });
    const name = releaseTagName(w.plan, number);
    await w.folder.git(["tag", "-s", "-m", message, name, commit]);
    await w.folder.git(["push", "-q", w.host, `refs/tags/${name}`]);
    await w.signWith(laptop as NonNullable<typeof laptop>);
    return name;
  };
  const audit = () =>
    w.deps.audit.entries.map(({ action, decision, detail }) => `${decision} ${action}: ${detail}`);
  return { ...w, requests, signs, audit };
}

async function failure(
  deps: PhaseDeps,
  options: SignedReleaseOptions & { commit?: string } = {},
): Promise<OpsCrewError> {
  const error = await releaseSigned(deps, { sleep, ...options }).then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(OpsCrewError);
  return error as OpsCrewError;
}

describe("opscrew release --sign (123)", { timeout: 120_000 }, () => {
  it("shows the same list, has Git sign the tag, pushes it and follows the release", async () => {
    const w = await world();
    const second = await w.folder.commit("Show prices", { "src/a.js": "2\n" });
    w.takes("released");
    const result = await releaseSigned(w.deps, { sleep });
    expect(result).toMatchObject({ changed: true, commit: second, number: 1, waiting: false });
    expect(result.summary).toBe(
      `${second.slice(0, 12)} was released to prod, from your signed release 1.`,
    );

    const [request] = w.requests;
    const details = request?.details ?? "";
    expect(request !== undefined && isReleaseRequest(request)).toBe(true);
    expect(details).toMatch(/Commits that come with this release \(1\):\n.*Show prices/);
    expect(details).toContain(`the tag ${releaseTagName(w.plan, 1)}`);
    expect(details).toContain(`laptop (${laptop?.fingerprint}) and desk (${desk?.fingerprint})`);
    expect(details).toContain("Good for:    24 hours after you sign it, once");
    expect(details).toContain("with at most 2048 MB of memory");

    // What is at the Git host is the tag that was approved, of that commit alone.
    const [tag, ...others] = await w.tags();
    expect(others).toEqual([]);
    expect(tag).toMatchObject({ name: releaseTagName(w.plan, 1), commit: second });
    const text = await w.atHost(["cat-file", "tag", tag?.id ?? ""]);
    expect(parseReleaseTagMessage(text.split("\n")[5] ?? "")).toEqual({
      deployment: w.plan.deployment.signedReleases?.id,
      number: 1,
      action: "deploy",
      expires: new Date(signedAt(24 * 3600)),
    });
    // The build's public values are there before the tag is.
    expect(w.fakes.scripts.some(({ script }) => script.includes(BUILD_VALUES))).toBe(true);
    expect(w.fakes.started).toEqual([]);

    const audit = w.audit();
    expect(audit).toContainEqual(
      expect.stringMatching(
        new RegExp(
          `^approved sign release: .*commit ${second}; tag \\S+/1; id ${tag?.id}; key laptop; expires 2026-10-12T12:00`,
        ),
      ),
    );
    expect(audit).toContainEqual(expect.stringMatching(/^approved signed release released/));
    expect(w.said()).toContain("Starting the new version.");
  });

  it("needs no way to the server, and says how to look", async () => {
    const w = await world();
    const second = await w.folder.commit("Show prices", { "src/a.js": "2\n" });
    w.fakes.before = () => {
      throw new OpsCrewError("COMMAND_FAILED", "The server did not answer.");
    };
    // Nothing here says what runs there.
    expect((await failure(w.deps)).message).toContain("has no signed release");
    const first = await releaseSigned(w.deps, { sleep, commit: w.first, withoutHistory: true });
    expect(first).toMatchObject({ number: 1, waiting: true, changed: true });
    expect(w.requests[0]?.details).toContain("Running now: not known");
    expect(w.requests[0]?.details).toContain("reach the server (The server did not answer)");
    expect(w.said()).toContain("`opscrew status` shows it where a computer reaches the server");
    expect(w.said()).toContain("/var/lib/opscrew/releases/shop/looked");

    // From then on the last signed release is what the list goes from.
    expect(await releaseSigned(w.deps, { sleep })).toMatchObject({ number: 2, commit: second });
    expect(w.requests[1]?.details).toContain("the commit of signed release 1, the last one");
    expect(w.requests[1]?.details).toMatch(/Commits that come with this release \(1\)/);
    expect((await w.tags()).map(({ number }) => number)).toEqual([2, 1]);
  });

  it("says why the server refused it, and by which key", async () => {
    const w = await world();
    w.fakes.onLook = async () => {
      const [tag] = await w.tags();
      if (tag === undefined) return;
      w.fakes.signed?.refusals.push(
        `${signedAt(60)} 1 laptop It expired at ${signedAt(30)}, and this server's clock says ${signedAt(60)}.`,
      );
    };
    const error = await failure(w.deps);
    expect(error.message).toContain("The server refused release 1. It expired at");
    expect(error.message).not.toContain("another one of the same name");
    expect(error.hint).toContain("`opscrew release --sign`: it takes the next number");
    expect(w.audit()).toContainEqual(
      expect.stringMatching(/^deny signed release refused: .*release 1; It expired/),
    );
  });

  it("tells a tag that the host put in the place of the signed one", async () => {
    const w = await world();
    w.fakes.onLook = async () => {
      if ((await w.tags()).length === 0) return;
      w.fakes.signed?.refusals.push(`${signedAt(60)} 1 - It is not signed.`);
    };
    expect((await failure(w.deps)).message).toContain(
      "It is not signed. That isn't the tag you signed: the Git host shows the server another one",
    );
  });

  it("gives the server's reason and the last lines of a release that failed", async () => {
    const w = await world();
    const second = await w.folder.commit("Broken", { "src/a.js": "2\n" });
    w.takes("failed", { text: "The server could not build or start it." });
    w.fakes.log = ["npm error: no such file"];
    const error = await failure(w.deps);
    expect(error.message).toContain("Release 1 failed. The server could not build or start it.");
    expect(error.message).toContain(`The server runs ${w.first.slice(0, 12)}.`);
    expect(error.message).toContain("npm error: no such file");
    // The number is used up.
    w.takes("released");
    expect(await releaseSigned(w.deps, { sleep })).toMatchObject({ number: 2, commit: second });
  });

  it("pushes the same tag again when the push failed, without a second signature", async () => {
    const w = await world();
    await rename(w.host, `${w.host}.away`);
    expect((await failure(w.deps)).message).toContain("couldn't read the release tags");
    await rename(`${w.host}.away`, w.host);
    const away = w.deps.approvalHandler as ScriptedApprovalHandler;
    const request = away.request.bind(away);
    away.request = async (asked) => {
      await rename(w.host, `${w.host}.away`);
      return request(asked);
    };
    const error = await failure(w.deps);
    expect(error.message).toContain("Release 1 is signed on this computer, but Git couldn't push");
    expect(error.hint).toContain("git tag -d opscrew/shop/prod/1");
    const id = await w.folder.git(["rev-parse", `refs/tags/${releaseTagName(w.plan, 1)}`]);

    await rename(`${w.host}.away`, w.host);
    away.request = request;
    w.takes("released");
    expect(await releaseSigned(w.deps, { sleep })).toMatchObject({ number: 1, waiting: false });
    expect(w.requests).toHaveLength(1);
    expect((await w.tags())[0]?.id).toBe(id);
  });

  it("takes the next number when somebody else took this one meanwhile", async () => {
    const w = await world();
    const tag = await signTag(w.deps, w.plan, { number: 1, action: "deploy", commit: w.first }, "");
    await w.folder.git(["tag", "-d", tag.name]);
    await w.signs(1, w.first, desk);
    await w.folder.git(["update-ref", `refs/tags/${tag.name}`, tag.id]);
    await expect(pushTag(w.deps, tag, "opscrew release --sign")).rejects.toMatchObject({
      message: expect.stringContaining("Somebody else pushed release 1"),
    });
    expect(await w.folder.git(["tag"])).toBe("");

    // The command itself sees the number at the Git host.
    w.takes("released");
    expect(await releaseSigned(w.deps, { sleep })).toMatchObject({ number: 2 });
  });

  it("goes by the number and the commit when another release comes first", async () => {
    const w = await world();
    const second = await w.folder.commit("Show prices", { "src/a.js": "2\n" });
    w.fakes.onLook = async () => {
      if ((await w.tags()).length === 0) return;
      w.fakes.signed?.releases.push(`${signedAt(60)} 1 started deploy ${w.first} desk -`);
    };
    const error = await failure(w.deps);
    expect(error.message).toContain("took another release 1 than yours");
    expect(error.message).toContain("signed with desk");
    w.fakes.onLook = async () => {
      if ((await w.tags())[0]?.number !== 2) return;
      w.fakes.signed?.releases.push(`${signedAt(90)} 3 released deploy ${second} desk -`);
    };
    expect((await failure(w.deps)).message).toContain("took release 3 first");
  });

  it("stops before it signs: a wrong key, no key, changed files, a commit from before", async () => {
    const w = await world();
    await w.signWith(thief as NonNullable<typeof thief>);
    const wrong = await failure(w.deps);
    expect(wrong.message).toContain(
      `signs with the key ${thief?.fingerprint}, and the app's server takes only laptop and desk`,
    );
    expect(await w.folder.git(["tag"])).toBe("");
    await w.folder.git(["config", "gpg.format", "openpgp"]);
    expect((await failure(w.deps)).message).toContain("doesn't sign with an SSH key");
    await w.folder.git(["config", "gpg.format", "ssh"]);

    await w.folder.write({ [signedRunPath(w.plan)]: "changed\n" });
    expect((await failure(w.deps)).message).toContain("changed since the commit");
    await w.folder.git(["checkout", "-q", "--", "."]);
    await w.folder.git(["rm", "-q", signedRunPath(w.plan)]);
    await w.folder.git(["commit", "-q", "-m", "Without the script"]);
    expect((await failure(w.deps)).message).toContain(`has no ${signedRunPath(w.plan)}`);
    expect(await w.tags()).toEqual([]);
  });

  it("refuses a server that isn't set up, or whose clock is wrong, with what to do", async () => {
    const plain = await world(releasedPlan());
    expect((await failure(plain.deps)).hint).toContain("opscrew release keys --add <name>");
    const w = await world();
    w.fakes.signed = undefined;
    expect((await failure(w.deps)).message).toContain("doesn't release what you sign yet");
    w.fakes.signed = { now: signedAt(-600), releases: [], refusals: [] };
    const clock = await failure(w.deps);
    expect(clock.message).toContain("10 minutes behind this computer's");
    expect(clock.hint).toContain("timedatectl set-ntp true");
  });

  it("plans without signing, and a script signs only what that plan said", async () => {
    const w = await world();
    const handler = w.deps.approvalHandler as ScriptedApprovalHandler;
    const request = handler.request.bind(handler);
    handler.request = async (asked) => ({ ...(await request(asked)), approved: false });
    const second = await w.folder.commit("Show prices", { "src/a.js": "2\n" });
    await failure(w.deps, { planOnly: true, commit: w.first });
    expect(await w.folder.git(["tag"])).toBe("");
    const hash = w.requests[0]?.planHash ?? "";
    // Another computer took the number that plan names.
    await w.signs(1, second, desk);
    expect((await failure(w.deps, { approved: [hash], commit: w.first })).code).toBe(
      "PLAN_HASH_MISMATCH",
    );
  });

  it("and a release over SSH leave each other's numbers alone", async () => {
    const w = await world();
    const second = await w.folder.commit("Show prices", { "src/a.js": "2\n" });
    await releaseApp(w.deps);
    w.takes("released");
    const third = await w.folder.commit("Sell", { "src/a.js": "3\n" });
    expect(await releaseSigned(w.deps, { sleep })).toMatchObject({ number: 1, commit: third });
    expect(await releaseApp(w.deps, { commit: second })).toMatchObject({ changed: true });
    w.takes("released");
    expect(await releaseSigned(w.deps, { sleep })).toMatchObject({ number: 2, commit: third });
    // The release over SSH leaves the build values for a later tag.
    const kept = w.fakes.scripts.filter(({ script }) =>
      script.includes(`${appDir(w.plan)}/${BUILD_VALUES}.new`),
    );
    expect(kept).toHaveLength(4);
  });
});

describe("a signed release's number and repository (123)", () => {
  it("is above every one that was tried or is taken, and no far-off tag can use them up", () => {
    expect(nextNumber(0, [])).toBe(1);
    expect(nextNumber(4, [1, 2, 7])).toBe(8);
    expect(nextNumber(9, [1, 2, 7])).toBe(10);
    expect(nextNumber(4, [5, 999_999_999])).toBe(6);
  });

  it("says when Git pushes somewhere else than the server reads", async () => {
    const w = await world();
    expect(await pushesElsewhere(w.deps, w.plan)).toContain("host");
    for (const url of ["git@github.com:acme/shop.git", "https://x:y@github.com/Acme/shop"]) {
      await w.folder.git(["remote", "set-url", "--push", "origin", url]);
      expect(await pushesElsewhere(w.deps, w.plan), url).toBeUndefined();
    }
  }, 60_000);
});
