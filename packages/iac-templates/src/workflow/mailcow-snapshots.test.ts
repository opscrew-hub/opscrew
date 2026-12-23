// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell syntax, not JavaScript templates.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAILCOW_BACKUP_SCRIPT as INSTALLED,
  MAILCOW_SETS as MADE,
} from "@opscrew/connector-ssh-host";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { setMailServerEnabledForTests } from "@opscrew/plan-schema/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mailServerPlan } from "../__fixtures__/plans";
import { FAKE_DF, FAKE_FLOCK, fakeBin, runSh, shWorks, write } from "./__fixtures__/sh";
import { MAILCOW_BACKUP_SCRIPT, MAILCOW_SETS } from "./mailcow-snapshots";
import { snapshotScript } from "./snapshot-script";
import { partRestore, snapshotParts } from "./snapshots";

/** Stands for the root container: writes what root's script would, unless told to fail. */
const FAKE_DOCKER = [
  "#!/bin/sh",
  'echo "docker $*" >> "$WORK/docker.log"',
  'case "$*" in *nsenter*) ;; *) exit 1 ;; esac',
  'for folder in "$@"; do :; done',
  'if [ -f "$WORK/fail" ]; then echo "mailcow does not run, so its data can\'t be copied." >&2; exit 3; fi',
  'cd "$WORK/apps/post/.snapshots/$folder" || exit 9',
  "for set in vmail crypt redis rspamd postfix mariadb; do echo $set > mailcow-$set.tar.zst; done",
  'if [ -f "$WORK/half" ]; then rm mailcow-mariadb.tar.zst; fi',
  "echo settings > mailcow-settings.tar",
  'printf \',"release":"2026-12a","commit":"abc","hostname":"mail.example.com","maildir":""\' > mailcow-settings.meta',
  'echo "all of the tool\'s output"',
].join("\n");

describe("a mail server's snapshots (103)", () => {
  let closeGate: () => void;
  let work: string;
  beforeEach(() => {
    closeGate = setMailServerEnabledForTests(true);
    work = mkdtempSync(join(tmpdir(), "opscrew-mailcow-snapshots-")).replaceAll("\\", "/");
    fakeBin(work, { docker: FAKE_DOCKER, df: FAKE_DF, flock: FAKE_FLOCK });
    write(`${work}/apps/post/.keep`, "");
  });
  afterEach(() => {
    rmSync(work, { recursive: true, force: true });
    closeGate();
  });

  const withSnapshots = (snapshots: Record<string, unknown>): DeployPlan =>
    DeployPlanSchema.parse({ ...mailServerPlan(), snapshots });
  const snap = (args: string[], plan = mailServerPlan()) =>
    runSh(snapshotScript(plan), args, { WORK: work, OPSCREW_APPS_DIR: `${work}/apps` });
  const calls = () => {
    const log = `${work}/docker.log`;
    return existsSync(log) ? readFileSync(log, "utf8") : "";
  };

  it("names what the server's own script makes", () => {
    expect(MAILCOW_SETS).toEqual(MADE);
    expect(MAILCOW_BACKUP_SCRIPT).toBe(INSTALLED);
    const parts = snapshotParts(mailServerPlan());
    expect(parts.map((part) => part.file)).toEqual([
      "mailcow-settings.tar",
      ...MADE.map((set) => `mailcow-${set}.tar.zst`),
    ]);
    for (const part of parts) expect(() => partRestore(part)).toThrow(/host plan/);
  });

  it("offers no restore, hold or drill of its own", () => {
    const script = snapshotScript(mailServerPlan()).join("\n");
    expect(script).not.toContain("snapshot_cmd_restore");
    expect(script).not.toContain("snapshot_cmd_hold");
    expect(script).not.toContain("snapshot_cmd_drill");
    expect(script).not.toMatch(/deploy again|each deploy/);
  });

  describe.skipIf(!shWorks())("snapshot.sh", { timeout: 120_000 }, () => {
    it("has root make the whole copy once, and records which mailcow it is of", () => {
      const result = snap(["take", "manual"]);
      expect(result.status, result.output).toBe(0);
      const id = result.stdout;
      expect(id).toMatch(/^\d{8}T\d{6}Z$/);
      expect(calls().match(/nsenter/g)).toHaveLength(1);
      expect(calls()).toContain(`sh ${MAILCOW_BACKUP_SCRIPT} ${id}.taking`);
      const folder = `${work}/apps/post/.snapshots/${id}`;
      const about = JSON.parse(readFileSync(`${folder}/about.json`, "utf8"));
      expect(about).toMatchObject({ id, kind: "manual", version: "" });
      expect(about.services).toHaveLength(MADE.length + 1);
      expect(about.services[0]).toMatchObject({
        name: "mailcow-settings",
        kind: "mailcow",
        release: "2026-12a",
        hostname: "mail.example.com",
      });
      expect(about.services[1]).toEqual({
        name: "mailcow-vmail",
        kind: "mailcow",
        file: "mailcow-vmail.tar.zst",
        size: 6,
      });
      expect(existsSync(`${folder}/mailcow-settings.meta`)).toBe(false);
      expect(result.output).not.toContain("the tool's output");
    });

    it.each([
      ["fail", "mailcow does not run"],
      ["half", "The copy of mailcow-mariadb failed"],
    ])("leaves no snapshot when the copy ends as %s", (state, said) => {
      write(`${work}/${state}`, "");
      const result = snap(["take", "manual"]);
      expect(result.status).toBe(1);
      expect(result.output).toContain(said);
      expect(snap(["list"]).stdout).toBe("");
    });

    it("takes the schedule's snapshot in its hour", () => {
      const plan = withSnapshots({ schedule: { every: "1h", keep: 2 } });
      expect(snap(["take", "scheduled"], plan).status).toBe(0);
      expect(snap(["list"], plan).stdout).toContain('"kind":"scheduled"');
    });

    it("refuses a restore, which only opscrew restore's host plan does", () => {
      const result = snap(["restore", "20261223T100000Z"]);
      expect(result.status).toBe(1);
      expect(result.output).toContain("Usage:");
    });
  });
});
