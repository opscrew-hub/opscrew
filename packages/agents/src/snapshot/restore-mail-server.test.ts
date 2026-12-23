import { hostPlanHash } from "@opscrew/connector-ssh-host";
import { findExecutable, generateAgeIdentity, sha256Hex } from "@opscrew/core";
import { offsiteRoot, snapshotParts } from "@opscrew/iac-templates";
import { snapshotOffsiteOf } from "@opscrew/plan-schema";
import { setMailServerEnabledForTests } from "@opscrew/plan-schema/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mailcowDifferences } from "../drift/mail-server";
import {
  type FakeMailcow,
  MAIL,
  type MailProject,
  type mailProject,
  provisionedMailProject,
  snapshotRecord,
  turnOnOffsite,
} from "../provision/__fixtures__/mail-server";
import { readMailcowSecrets } from "../provision/mailcow-secrets";
import { mailServerStatusLines } from "../status/mailcow";
import { FakeBucket, OFFSITE_ENV, OFFSITE_KEY, snapshotsDocker } from "./__fixtures__/bucket";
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

/** The record of the snapshot {@link ID}. */
const record = (o: Omit<Parameters<typeof snapshotRecord>[0], "id"> = {}) =>
  snapshotRecord({ id: ID, ...o });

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
    const s = await project(undefined, { answer: (r) => !r.title.startsWith("Restore") });
    await expect(restore(s)).rejects.toMatchObject({ code: "APPROVAL_REFUSED" });
    untouched(s);
  });

  it.each<[string, () => Partial<FakeMailcow>, string]>([
    ["is not there", () => ({ abouts: [] }), "has no snapshot"],
    ["lacks a part", () => ({ abouts: [record({ without: "mailcow-crypt" })] }), "mailcow-crypt"],
    [
      "is of another mail server",
      () => ({ abouts: [record({ settings: { hostname: "mail.example.net" } })] }),
      "mail.example.net",
    ],
    ["is of a newer mailcow", () => ({ release: "older" }), "runs an older one"],
    ["keeps mails elsewhere", () => ({ maildir: "Maildir" }), "MAILDIR_SUB"],
  ])("refuses a snapshot that %s before anything is asked", async (_what, change, said) => {
    const s = await project((p) => {
      Object.assign(p.mailcow, change());
    });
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

  it("copies nothing when the server refuses the snapshot, however often it is tried", async () => {
    const s = await project((p) => {
      p.mailcow.refuses = `The snapshot ${ID} needs 65 GiB on this server, so nothing was changed.`;
    });
    for (let run = 0; run < 2; run++) {
      await expect(restore(s)).rejects.toMatchObject({
        message: expect.stringContaining("needs 65 GiB on this server, so nothing was changed"),
      });
    }
    untouched(s);
  });

  it("names the settings it leaves out, before the approval and after the restore", async () => {
    const s = await project((p) => {
      p.mailcow.abouts = [record({ settings: { leftOut: "TZ WATCHDOG_SUBJECT" } })];
      p.mailcow.leftOut = "WATCHDOG_SUBJECT";
    });
    await restore(s);
    expect(s.handler.requests[0]?.details).toMatch(/TZ and WATCHDOG_SUBJECT .*set them again/);
    expect(s.deps.reporter.text()).toMatch(/left out the setting WATCHDOG_SUBJECT .*set it again/);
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
    // One after the other: a refusal nobody awaits yet counts as unhandled.
    for (const drill of [() => drillSnapshot(s.deps, ID), () => snapshotDrillScheduleOn(s.deps)]) {
      await expect(drill()).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringContaining("a second mailcow"),
      });
    }
    untouched(s);
  });

  describe("approved by its hash in a second run", () => {
    /** Approves a restore only by the hash given, as `--approve <hash> --confirm post` does. */
    async function byHash() {
      const approve: { hash: string | undefined } = { hash: undefined };
      const s = await project(undefined, {
        answer: (r) =>
          !r.title.startsWith("Restore") ||
          (approve.hash !== undefined && r.planHash === approve.hash),
      });
      // `--plan-only` shows the restore and its hash, and is refused.
      await expect(restore(s)).rejects.toMatchObject({ code: "APPROVAL_REFUSED" });
      untouched(s);
      approve.hash = s.handler.requests.at(-1)?.planHash;
      expect(approve.hash).toMatch(/^[0-9a-f]{64}$/);
      return { s, hash: approve.hash };
    }

    it("restores exactly what the first run showed", async () => {
      const { s, hash } = await byHash();
      await restore(s);
      const applied = s.host.applies.at(-1);
      expect(applied?.options.approvedHash).toBe(hash);
      expect(applied?.plan.steps[0]?.params.about).toBe(sha256Hex(record()));
      expect(s.mailcow.takes).toEqual([BEFORE]);
      expect(s.mailcow).toMatchObject({ ports: "open", secured: true });
    });

    it.each<[string, () => string[]]>([
      ["the snapshot's record changed", () => [record({ taken: "2026-12-23T10:00:01Z" })]],
      [
        "the copy of what is there gets another name",
        () => [record(), snapshotRecord({ id: BEFORE })],
      ],
    ])("is refused once %s", async (_what, abouts) => {
      const { s, hash } = await byHash();
      s.mailcow.abouts = abouts();
      await expect(restore(s)).rejects.toMatchObject({ code: "APPROVAL_REFUSED" });
      expect(s.handler.requests.at(-1)?.planHash).not.toBe(hash);
      untouched(s);
    });
  });

  describe("--from offsite", () => {
    const FOLDER = "/srv/apps/post/.snapshots";
    const content = (file: string) => file.slice(-10);

    /** A mail server whose snapshot {@link ID} is only in the bucket, encrypted to a new key. */
    async function offsite(o: Parameters<typeof mailProject>[0] = {}) {
      const s = await project((p) => {
        p.mailcow.abouts = [];
      }, o);
      const plan = await turnOnOffsite(s);
      const copies = snapshotOffsiteOf(plan);
      if (copies === undefined) throw new Error("the plan has no copy off the server");
      const root = offsiteRoot(plan, copies);
      const bucket = new FakeBucket(root.replace(/^offsite:/, "").replace(/\/backups$/, ""));
      const key = generateAgeIdentity();
      const files = snapshotParts(plan).map(({ file }) => file as string);
      for (const file of files) bucket.put(`${ID}/${file}.age`, content(file), key.recipient);
      bucket.put(`${ID}/about.json.age`, `${record()}\n`, key.recipient);
      Object.assign(s.deps.env, OFFSITE_ENV);
      const runner = bucket.runner(s.runner);
      Object.assign(s.deps, { runner, streams: bucket.streams() });
      const docker = snapshotsDocker(FOLDER);
      const run = (options: RestoreSnapshotOptions = {}, id = ID) =>
        restore(
          s,
          {
            services: { serverHost: s.host, docker: () => docker },
            from: "offsite",
            identity: key.identity,
            ...options,
          },
          id,
        );
      const read = () => bucket.calls.filter((call) => call.args[0] === "cat").length;
      return { s, bucket, docker, files, key, read, run };
    }

    it("puts the copy on the server whole, once approved, and restores exactly it", async () => {
      const { s, bucket, docker, files, key, run } = await offsite();
      const done = await run();
      expect(done).toMatchObject({ id: ID, saved: { app: BEFORE } });
      expect(done.services).toHaveLength(files.length);
      const there = docker.folders.get(FOLDER)?.files;
      for (const file of files) {
        expect(there?.get(`${ID}/${file}`)).toMatchObject({ mode: 0o600, uid: 1000, gid: 1000 });
        expect(there?.get(`${ID}/${file}`)?.data?.toString()).toBe(content(file));
      }
      expect(there?.has(`${ID}/offsite.done`)).toBe(true);
      expect([...(there?.keys() ?? [])].some((path) => path.includes(".taking"))).toBe(false);
      // The server restores it only when its record there is the approved one.
      const about = there?.get(`${ID}/about.json`)?.data?.toString() ?? "";
      expect(s.host.applies.at(-1)?.plan.steps[0]?.params.about).toBe(sha256Hex(about.trimEnd()));
      expect(s.mailcow.takes).toEqual([BEFORE]);
      expect(s.mailcow).toMatchObject({ ports: "open", secured: true });
      const [request] = s.handler.requests;
      expect(request?.details).toContain("downloads the copy from the off-server bucket");
      expect(request?.details).toContain("the key never leaves this computer");
      const shown = [
        s.deps.reporter.text(),
        JSON.stringify(s.deps.audit.entries),
        JSON.stringify(s.handler.requests),
        JSON.stringify(s.host.applies.map(({ plan }) => plan)),
        JSON.stringify(s.runner.calls.map(({ command, args }) => [command, args])),
        JSON.stringify(bucket.calls.map(({ line }) => line)),
      ].join("\n");
      for (const secret of [key.identity, OFFSITE_KEY.accessKeyId, OFFSITE_KEY.secretAccessKey]) {
        expect(shown).not.toContain(secret);
      }
    });

    it("reads only the copy's record before the approval", async () => {
      const { s, docker, read, run } = await offsite({
        answer: (r) => !r.title.startsWith("Restore"),
      });
      await expect(run()).rejects.toMatchObject({ code: "APPROVAL_REFUSED" });
      expect(read()).toBe(1);
      expect(docker.calls).toEqual([]);
      untouched(s);
    });

    it("refuses another key, or a copy that isn't there, before anything is asked", async () => {
      const { s, docker, run } = await offsite();
      await expect(run({ identity: generateAgeIdentity().identity })).rejects.toMatchObject({
        code: "SECRETS_KEY_REJECTED",
      });
      await expect(run({}, "20261222T100000Z")).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringContaining("on the server or in its off-server bucket"),
      });
      expect(s.handler.requests).toEqual([]);
      expect(docker.calls).toEqual([]);
      untouched(s);
    });

    it("replaces nothing when the copy can't be put on the server", async () => {
      const { s, docker, run } = await offsite();
      docker.fail("PUT", /\/archive/, 500, "no space left on device");
      await expect(run()).rejects.toThrow();
      expect(docker.folders.get(FOLDER)?.files.has(`${ID}/about.json`)).toBe(false);
      untouched(s);
    });

    it("uses the snapshot the server still has", async () => {
      const { s, read, run } = await offsite();
      s.mailcow.abouts = [record()];
      await run();
      expect(read()).toBe(0);
      expect(s.mailcow).toMatchObject({ ports: "open", secured: true });
    });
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

describe.skipIf(!findExecutable("git"))("opscrew snapshot of a mail server (FR-10311)", () => {
  const TAKEN = "20261223T120000Z";

  it("takes every part while mailcow runs, asking for nothing, and records it", async () => {
    const s = await project();
    const taken = await takeSnapshot(s.deps);
    const names = snapshotParts(s.plan).map(({ name }) => name);
    expect(taken).toMatchObject({ id: TAKEN, where: "on the app's server" });
    expect(taken.services.map(({ name }) => name)).toEqual(names);
    expect(taken.services.every(({ size }) => size === 10)).toBe(true);
    expect(s.handler.requests).toEqual([]);
    expect(s.deps.audit.entries.at(-1)).toMatchObject({
      action: "take a snapshot",
      detail: `${TAKEN}: ${names.join(", ")}`,
    });
    const said = s.deps.reporter.text();
    expect(said).toContain(`Took the snapshot ${TAKEN} of prod on the app's server.`);
    expect(said).not.toContain("off the server");
    // The snapshot is one `opscrew restore` takes.
    await restore(s, {}, TAKEN);
    expect(s.host.applies.at(-1)?.plan.steps[0]?.params).toMatchObject({
      id: TAKEN,
      safety: `${TAKEN}before1`,
    });
  });

  it.each([
    ["TZ", /would leave out the setting TZ .*single quotes/],
    ["DBPASS TZ", /can't be restored: .*DBPASS/],
  ])("says early what a restore would do with %s", async (leftOut, said) => {
    const s = await project((p) => {
      p.mailcow.settings = { leftOut };
    });
    await takeSnapshot(s.deps);
    expect(s.deps.reporter.text()).toMatch(said);
  });

  it.each<[string, Partial<FakeMailcow>, string | undefined]>([
    ["nothing more once it is copied off the server", { offsite: [TAKEN] }, undefined],
    [
      "why its copy off the server failed",
      { offsiteSaid: `Copying the snapshot ${TAKEN} off the server failed.\n` },
      `Copying the snapshot ${TAKEN} off the server failed.`,
    ],
    [
      "to run provision when the server's script makes no copies",
      {},
      "Run `opscrew provision`, so that its snapshot.sh copies each snapshot off the server",
    ],
  ])("says %s", async (_what, change, said) => {
    const s = await project((p) => {
      Object.assign(p.mailcow, change);
    });
    await turnOnOffsite(s);
    const before = s.deps.reporter.lines.length;
    expect((await takeSnapshot(s.deps)).id).toBe(TAKEN);
    const warned = s.deps.reporter.lines.slice(before).filter(({ level }) => level === "warn");
    expect(warned.map(({ message }) => message)).toEqual(
      said === undefined ? [] : [expect.stringContaining(said)],
    );
  });

  it("fails with what mailcow's backup said, and records nothing", async () => {
    const s = await project((p) => {
      p.mailcow.failTake = true;
    });
    await expect(takeSnapshot(s.deps)).rejects.toMatchObject({
      code: "COMMAND_FAILED",
      message: expect.stringContaining("mailcow does not run"),
    });
    expect(s.mailcow.abouts).toEqual([record()]);
    expect(s.deps.audit.entries.some(({ action }) => action === "take a snapshot")).toBe(false);
  });
});
