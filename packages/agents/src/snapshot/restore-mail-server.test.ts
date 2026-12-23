import { hostPlanHash } from "@opscrew/connector-ssh-host";
import { findExecutable, sha256Hex } from "@opscrew/core";
import { MAILCOW, snapshotParts } from "@opscrew/iac-templates";
import { setMailServerEnabledForTests } from "@opscrew/plan-schema/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mailcowDifferences } from "../drift/mail-server";
import {
  MAIL,
  type MailProject,
  mailPlan,
  type mailProject,
  provisionedMailProject,
} from "../provision/__fixtures__/mail-server";
import { readMailcowSecrets } from "../provision/mailcow-secrets";
import { mailServerStatusLines } from "../status/mailcow";
import { drillSnapshot } from "./drill";
import { restoreSnapshot } from "./restore";
import type { RestoreSnapshotOptions } from "./restore-checks";
import { beforeId } from "./restore-mail-server";
import { snapshotDrillScheduleOn } from "./schedule";
import { takeSnapshot } from "./take";

let close: () => void;
beforeAll(() => {
  close = setMailServerEnabledForTests(true);
});
afterAll(() => close());

const ID = "20261223T100000Z";
const BEFORE = `${ID}before1`;

/** The `about.json` of a mail server's snapshot, without `without`'s parts. */
function record(
  o: { id?: string; without?: string; settings?: Record<string, string> } = {},
): string {
  return JSON.stringify({
    id: o.id ?? ID,
    kind: "manual",
    taken: "2026-12-23T10:00:00Z",
    version: "",
    services: snapshotParts(mailPlan()).map(({ name, kind, file }) =>
      name === o.without
        ? { name, kind, skipped: true }
        : {
            name,
            kind,
            file,
            size: 10,
            ...(name === "mailcow-settings"
              ? {
                  release: MAILCOW.tag,
                  commit: MAILCOW.commit,
                  hostname: MAIL.hostname,
                  maildir: "",
                  ...o.settings,
                }
              : {}),
          },
    ),
  });
}

/** A mail server with the snapshot {@link ID}, and what changed since as `change` leaves it. */
async function project(
  change: (s: MailProject) => void = () => undefined,
  o: Parameters<typeof mailProject>[0] = {},
) {
  const s = await provisionedMailProject(o);
  s.mailcow.abouts = [record()];
  change(s);
  return { ...s, applies: s.host.applies.length };
}
type Project = Awaited<ReturnType<typeof project>>;

const restore = (s: Project, options: RestoreSnapshotOptions = {}, id = ID) =>
  restoreSnapshot(s.deps, id, { services: { serverHost: s.host }, ...options });

/** Nothing was asked, copied or changed. */
function untouched(s: Project): void {
  expect(s.host.applies).toHaveLength(s.applies);
  expect(s.mailcow.takes).toEqual([]);
  expect(s.mailcow.ports).toBe("open");
}

describe.skipIf(!findExecutable("git"))("opscrew restore of a mail server (FR-10312)", () => {
  it("names the snapshot of what was there by the one restored", () => {
    expect(beforeId(ID, new Set())).toBe(BEFORE);
    expect(beforeId(ID, new Set([BEFORE]))).toBe(`${ID}before2`);
    expect(beforeId(BEFORE, new Set([BEFORE]))).toBe(`${ID}before2`);
  });

  it("copies what is there, restores under a typed approval, and opens the ports last", async () => {
    const s = await project();
    const done = await restore(s);
    expect(done.saved).toEqual({ app: BEFORE });
    expect(s.mailcow.takes).toEqual([BEFORE]);
    expect(s.handler.requests).toHaveLength(1);
    const [request] = s.handler.requests;
    expect(request).toMatchObject({
      kind: "host-apply",
      allowDestroy: true,
      confirmPhrase: "post",
    });
    expect(request?.details).toContain("is lost");
    expect(request?.details).toContain(BEFORE);
    const applied = s.host.applies.at(-1);
    if (applied === undefined) throw new Error("nothing was applied");
    expect(request?.planHash).toBe(hostPlanHash(applied.plan));
    expect(applied.plan.steps.map((step) => step.id)).toEqual([
      "mailcow-restore",
      "mailcow-admin",
      "mailcow-open",
    ]);
    expect(applied.plan.steps[0]?.params).toMatchObject({
      about: sha256Hex(record()),
      safety: BEFORE,
    });
    const secrets = await readMailcowSecrets(s.deps);
    expect(applied.options.secrets).toEqual({ mailcowAdminPassword: secrets?.adminPassword });
    expect(JSON.stringify(applied.plan)).not.toContain(secrets?.adminPassword);
    expect(s.mailcow).toMatchObject({ ports: "open", published: "refused", secured: true });
  });

  it("copies and changes nothing without the approval", async () => {
    const s = await project();
    s.deps.approvals.request = async () => ({ approved: false }) as never;
    await expect(restore(s)).rejects.toMatchObject({ code: "APPROVAL_REFUSED" });
    untouched(s);
  });

  it.each<[string, (s: MailProject) => void, string]>([
    ["is not there", (s) => void (s.mailcow.abouts = []), "has no snapshot"],
    [
      "lacks a part",
      (s) => void (s.mailcow.abouts = [record({ without: "mailcow-crypt" })]),
      "mailcow-crypt",
    ],
    [
      "is of another mail server",
      (s) => void (s.mailcow.abouts = [record({ settings: { hostname: "mail.example.net" } })]),
      "mail.example.net",
    ],
    ["is of a newer mailcow", (s) => void (s.mailcow.release = "older"), "runs an older one"],
    ["keeps mails elsewhere", (s) => void (s.mailcow.maildir = "Maildir"), "MAILDIR_SUB"],
  ])("refuses a snapshot that %s before anything is asked", async (_what, change, said) => {
    const s = await project(change);
    await expect(restore(s)).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining(said),
    });
    expect(s.handler.requests).toEqual([]);
    untouched(s);
  });

  it.each<[RestoreSnapshotOptions, string]>([
    [{ only: "mailcow-vmail" }, "--only"],
    [{ allowOtherVersion: true }, "--allow-other-version"],
  ])("refuses %j, which has no meaning here", async (options, said) => {
    const s = await project();
    await expect(restore(s, options)).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: expect.stringContaining(said),
    });
    untouched(s);
  });

  it("changes nothing when what is there can't be copied first", async () => {
    const s = await project((p) => {
      p.mailcow.failTake = true;
    });
    await expect(restore(s)).rejects.toMatchObject({
      message: expect.stringContaining("Nothing was changed"),
    });
    expect(s.host.applies).toHaveLength(s.applies);
    expect(s.mailcow.ports).toBe("open");
  });

  it("says how to go on after a restore that stopped halfway, and goes on", async () => {
    const s = await project((p) => {
      p.mailcow.failAt = "mailcow-restore";
    });
    const error = await restore(s).catch((e) => e);
    expect(error.message).toContain("only on the server itself");
    expect(error.hint).toContain(`opscrew restore ${ID}`);
    expect(error.hint).toContain(`opscrew restore ${BEFORE}`);
    expect(s.mailcow).toMatchObject({ ports: "closed", secured: false });
    // `status` and `drift` say the same.
    const status = await mailServerStatusLines(s.deps, s.plan, MAIL, {
      services: s.services,
      flag: "",
    });
    expect(status.join("\n")).toContain(`opscrew restore ${ID}`);
    // Half a restore is never copied over the snapshot of what was there.
    await restore(s);
    expect(s.mailcow.takes).toEqual([BEFORE]);
    expect(s.host.applies.at(-1)?.plan.steps[0]?.params.safety).toBe(BEFORE);
    expect(s.mailcow).toMatchObject({ ports: "open", secured: true });
  });

  it("sends the user to provision when only the ports are left", async () => {
    const s = await project((p) => {
      p.mailcow.failAt = "mailcow-open";
    });
    const error = await restore(s).catch((e) => e);
    expect(error.message).toContain("ports are not open");
    expect(error.hint).toContain("opscrew provision");
    expect(s.mailcow.ports).toBe("closed");
  });

  it("says to set the DKIM record again when the snapshot brings another key", async () => {
    const s = await project();
    const run = s.mailcow.run.bind(s.mailcow);
    s.mailcow.run = (step, params, secrets) => {
      run(step, params, secrets);
      if (step === "mailcow-restore") s.mailcow.dkim = "v=DKIM1;k=rsa;p=MIIBother";
    };
    await restore(s);
    expect(s.deps.reporter.text()).toContain("DKIM key of example.com is the snapshot's now");
  });

  it("takes a snapshot of everything, and refuses to leave a part out or to drill one", async () => {
    const s = await project();
    await expect(takeSnapshot(s.deps, { skip: ["mailcow-vmail"] })).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
    for (const drill of [drillSnapshot(s.deps, ID), snapshotDrillScheduleOn(s.deps)]) {
      await expect(drill).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringContaining("a second mailcow"),
      });
    }
    untouched(s);
  });

  it("is a difference `drift` names while unfinished", () => {
    const facts = {
      problems: [],
      folder: "ours",
      installed: true,
      running: false,
      secured: false,
      published: "unasked",
      ports: "closed",
      domainReady: false,
      containers: [],
      restoring: { id: ID, safety: BEFORE },
    } as const;
    expect(mailcowDifferences({ ...facts, problems: [], containers: [] })).toMatchObject([
      { area: "mailcow-restore", restoredByProvision: false },
    ]);
  });
});
