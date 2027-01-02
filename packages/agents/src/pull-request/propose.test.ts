import type { GitPlatformChangeRequestText } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import { createTestPhaseDeps, ScriptedApprovalHandler } from "../testing";
import { type OpenRequest, proposeChangeRequest, type RequestPlace } from "./propose";

const HTML: GitPlatformChangeRequestText = { maxLength: 65_536, comments: "html", folds: true };
const URL = "https://github.com/acme/shop/pull/7";
const long = (name: string, n: number) =>
  Array.from({ length: n }, (_, i) => `- ${name} ${i}`).join("\n");

/** A host with one pull request or none, and what it is asked to do. */
async function world(
  o: {
    open?: OpenRequest;
    text?: GitPlatformChangeRequestText;
    approve?: boolean;
    max?: number;
  } = {},
) {
  const handler = new ScriptedApprovalHandler(() => o.approve !== false);
  const deps = await createTestPhaseDeps({ approvalHandler: handler });
  const sent: { title: string; body: string; update: boolean }[] = [];
  const tries: number[] = [];
  const take = (update: boolean) => async (input: { title: string; body: string }) => {
    tries.push(input.body.length);
    if (o.max !== undefined && input.body.length > o.max) {
      throw new OpsCrewError("COMMAND_FAILED", "GitHub answered 422: body is too long.");
    }
    sent.push({ ...input, update });
    return { number: 7, url: URL };
  };
  const place: RequestPlace = {
    head: "opscrew/deploy-setup",
    base: "main",
    noun: "pull request",
    text: o.text ?? HTML,
    find: async () => o.open,
    create: take(false),
    update: (_number, input) => take(true)(input),
  };
  return { deps, handler, sent, tries, place };
}

describe("proposeChangeRequest", () => {
  it("opens one with OpsCrew's part between markers, and asks with the part alone", async () => {
    const w = await world();
    const outcome = await proposeChangeRequest(w.deps, w.place, {
      title: "OpsCrew: add A",
      body: "**What changes**\n- A",
    });
    expect(outcome).toMatchObject({ created: true, approved: true, request: { url: URL } });
    expect(w.handler.requests[0]).toMatchObject({
      title: 'Open the pull request "OpsCrew: add A" into main',
      details: "**What changes**\n- A",
    });
    expect(w.sent[0]?.body).toMatch(
      /^<!-- opscrew:begin .*-->\n\n\*\*What changes\*\*\n- A\n\n<!-- opscrew:end -->$/,
    );
  });

  it("sends nothing when the user says no", async () => {
    for (const open of [undefined, { number: 7, url: URL, title: "OpsCrew: old", body: "" }]) {
      const w = await world({ approve: false, ...(open ? { open } : {}) });
      const outcome = await proposeChangeRequest(w.deps, w.place, { title: "T", body: "B" });
      expect(outcome).toMatchObject({ created: false, approved: false });
      expect(w.sent).toEqual([]);
    }
  });

  it("asks and sends nothing when title and text already say it", async () => {
    const first = await world();
    await proposeChangeRequest(first.deps, first.place, { title: "OpsCrew: a", body: "B" });
    const body = (first.sent[0]?.body ?? "").replaceAll("\n", "\r\n");
    const w = await world({ open: { number: 7, url: URL, title: "OpsCrew: a", body } });
    const outcome = await proposeChangeRequest(w.deps, w.place, { title: "OpsCrew: a", body: "B" });
    expect(outcome.request?.url).toBe(URL);
    expect(w.handler.requests).toEqual([]);
    expect(w.sent).toEqual([]);
  });

  it("never writes over a text the host didn't give whole, and names the pull request", async () => {
    const w = await world({ open: { number: 7, url: URL, title: "OpsCrew: a" } });
    await proposeChangeRequest(w.deps, w.place, { title: "OpsCrew: b", body: "B" });
    expect(w.sent).toEqual([]);
    expect(w.handler.requests).toEqual([]);
    expect(w.deps.reporter.text()).toContain(
      `Pushed to the open pull request ${URL}; its title and body stay as they were. OpsCrew couldn't read its whole text`,
    );
  });

  it("keeps a title the user gave it", async () => {
    const w = await world({ open: { number: 7, url: URL, title: "Sign-in", body: "" } });
    await proposeChangeRequest(w.deps, w.place, { title: "OpsCrew: b", body: "B" });
    expect(w.sent[0]?.title).toBe("Sign-in");
  });

  it("takes the longest form that fits beside the user's own words", async () => {
    const proposed = { title: "T", body: long("a", 400), shorter: [long("b", 100), "- c"] };
    const text: GitPlatformChangeRequestText = { maxLength: 4000, comments: "html", folds: false };
    const roomy = await world({ text });
    await proposeChangeRequest(roomy.deps, roomy.place, proposed);
    expect(roomy.sent[0]?.body).toContain("- b 99");
    const mine = "x".repeat(3500);
    const full = await world({ text, open: { number: 7, url: URL, body: mine } });
    await proposeChangeRequest(full.deps, full.place, proposed);
    expect(full.sent[0]?.body).toContain("- c");
    expect(full.sent[0]?.body).toContain(mine);
  });

  it("cuts after a line, and says so, when even the shortest doesn't fit", async () => {
    const text: GitPlatformChangeRequestText = { maxLength: 1000, comments: "html", folds: false };
    const w = await world({ text });
    await proposeChangeRequest(w.deps, w.place, { title: "T", body: long("a", 400) });
    const body = w.sent[0]?.body ?? "";
    expect(body.length).toBeLessThanOrEqual(1000);
    expect(body).toMatch(/\n- a \d+\n\n\*This text is cut here/);
    expect(body.endsWith("<!-- opscrew:end -->")).toBe(true);
  });

  it("leaves a text alone that has no room for OpsCrew's", async () => {
    const text: GitPlatformChangeRequestText = { maxLength: 1000, comments: "html", folds: false };
    const w = await world({ text, open: { number: 7, url: URL, body: "x".repeat(990) } });
    await proposeChangeRequest(w.deps, w.place, { title: "T", body: "- a" });
    expect(w.sent).toEqual([]);
    expect(w.deps.reporter.text()).toContain("leaves no room");
  });

  it("sends a shorter form once, then the shortest, when the host refuses it as too long", async () => {
    const proposed = {
      title: "T",
      body: long("a", 400),
      shorter: [long("b", 200), long("c", 100), "- d"],
    };
    const w = await world({ max: 300 });
    await proposeChangeRequest(w.deps, w.place, proposed);
    expect(w.tries).toHaveLength(3);
    expect(w.sent[0]?.body).toContain("- d");
    const none = await world({ max: 10 });
    await expect(proposeChangeRequest(none.deps, none.place, proposed)).rejects.toThrow("too long");
    expect(none.tries).toHaveLength(3);
  });

  it("passes on any other refusal at once", async () => {
    const w = await world();
    let calls = 0;
    w.place.create = async () => {
      calls++;
      throw new OpsCrewError("COMMAND_FAILED", "GitHub answered 403: forbidden.");
    };
    const proposed = { title: "T", body: long("a", 40), shorter: ["- b"] };
    await expect(proposeChangeRequest(w.deps, w.place, proposed)).rejects.toThrow("403");
    expect(calls).toBe(1);
  });

  it("keeps an open one's text when nobody can tell what changes, and describes the commit in a new one", async () => {
    const w = await world({ open: { number: 7, url: URL, body: "old" } });
    await proposeChangeRequest(w.deps, w.place, undefined, async () => ({ title: "T", body: "B" }));
    expect(w.sent).toEqual([]);
    const fresh = await world();
    await proposeChangeRequest(fresh.deps, fresh.place, undefined, async () => ({
      title: "T",
      body: "this commit",
    }));
    expect(fresh.sent[0]?.body).toContain("this commit");
  });
});
