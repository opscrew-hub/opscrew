import { findExecutable } from "@opscrew/core";
import { MAILCOW } from "@opscrew/iac-templates";
import { setMailServerEnabledForTests } from "@opscrew/plan-schema/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type MailProject, provisionedMailProject } from "../provision/__fixtures__/mail-server";
import { latestMailcow, mailServerStatusLines, newerMailcow } from "./mailcow";

let close: () => void;
beforeAll(() => {
  close = setMailServerEnabledForTests(true);
});
afterAll(() => close());

const release = (tag: string) => async () =>
  new Response(JSON.stringify({ tag_name: tag }), { status: 200 });

/** `status` of a mail server that was provisioned, whose mailcow is as `change` leaves it. */
async function lines(
  change: (s: MailProject) => void = () => undefined,
  tag: string = MAILCOW.tag,
) {
  const s = await provisionedMailProject();
  change(s);
  const deps = { ...s.deps, fetch: release(tag) as never };
  const mail = s.plan.mailServer;
  if (mail === undefined) throw new Error("no mail server");
  return (await mailServerStatusLines(deps, s.plan, mail, { services: s.services, flag: "" })).join(
    "\n",
  );
}

describe.skipIf(!findExecutable("git"))("a mail server's status (FR-10310, FR-10313)", () => {
  it("orders mailcow's releases and gives up on other names", () => {
    expect(newerMailcow("2026-12a", "2026-12")).toBe(true);
    expect(newerMailcow("2027-01", "2026-12b")).toBe(true);
    expect(newerMailcow("2026-12", "2026-12")).toBe(false);
    expect(newerMailcow("nightly", "2026-12")).toBeUndefined();
  });

  it("reads the newest release, and nothing from an answer that is not one", async () => {
    expect(await latestMailcow({ fetch: release("2027-01b") as never })).toBe("2027-01b");
    expect(await latestMailcow({ fetch: release("$(id)") as never })).toBeUndefined();
    const offline = async () => {
      throw new Error("offline");
    };
    expect(await latestMailcow({ fetch: offline as never })).toBeUndefined();
  });

  it("says that all is well in three lines", async () => {
    const text = await lines();
    expect(text).toContain(`Version: ${MAILCOW.tag}`);
    expect(text).toContain("Containers: 2 of 2 running");
    expect(text.split("\n")).toHaveLength(3);
  });

  it("says when the saved admin password was changed in mailcow, never that it is unsafe", async () => {
    const text = await lines((s) => {
      s.mailcow.saved = "refused";
    });
    expect(text).toContain("no longer accepts the admin password OpsCrew saved");
    expect(text).not.toContain("Anyone can sign in");
  });

  it("says when a newer mailcow is out, and which container is down", async () => {
    const text = await lines((s) => {
      s.mailcow.containers = ["nginx-mailcow running Up", "dovecot-mailcow exited Exited (1)"];
    }, "2099-01");
    expect(text).toContain("mailcow 2099-01 is out");
    expect(text).toContain("not well: dovecot-mailcow (exited)");
  });

  it("warns when the published password works, and says more when the ports are open", async () => {
    const closed = await lines((s) => {
      Object.assign(s.mailcow, { published: "accepted", ports: "closed" });
    });
    expect(closed).toContain("its ports are closed. Run `opscrew provision`");
    const open = await lines((s) => {
      s.mailcow.published = "accepted";
    });
    expect(open).toContain("Anyone can sign in");
  });
});
