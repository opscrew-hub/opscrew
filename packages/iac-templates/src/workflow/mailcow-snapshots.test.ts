// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell syntax, not JavaScript templates.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAILCOW_BACKUP_SCRIPT as INSTALLED,
  MAILCOW_SETS as MADE,
} from "@opscrew/connector-ssh-host";
import { fakeSecret } from "@opscrew/core/testing";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { setMailServerEnabledForTests } from "@opscrew/plan-schema/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mailServerPlan } from "../__fixtures__/plans";
import { FAKE_DF, FAKE_FLOCK, fakeBin, runSh, shWorks, write } from "./__fixtures__/sh";
import { MAILCOW_BACKUP_SCRIPT, MAILCOW_SETS } from "./mailcow-snapshots";
import { snapshotScript } from "./snapshot-script";
import { partRestore, snapshotParts } from "./snapshots";

/**
 * Stands for the root container: writes what root's script would, unless told to fail. The upload's
 * one-off "encrypts" each file it is given, then `about.json`, into $WORK/bucket.
 */
const FAKE_DOCKER = [
  "#!/bin/sh",
  'echo "docker $*" >> "$WORK/docker.log"',
  'case " $* " in *" --env-file "*)',
  '  if [ -f "$WORK/upload-fails" ]; then echo "2026/12/23 10:00:00 ERROR : access denied"; exit 1; fi',
  '  n=0; p=""; to=""; snap=""; files=""',
  '  for arg in "$@"; do',
  '    if [ "$n" -gt 0 ]; then n=$((n + 1)); fi',
  '    if [ "$n" -eq 3 ]; then to="$arg"; elif [ "$n" -gt 3 ]; then files="$files $arg"; fi',
  '    if [ "$p" = -c ]; then n=1; fi',
  '    case "$arg" in *:/snapshot:ro) snap="${arg%:/snapshot:ro}" ;; esac',
  '    p="$arg"',
  "  done",
  '  mkdir -p "$WORK/bucket/$to"',
  '  for f in $files about.json; do { echo age:; cat "$snap/$f"; } > "$WORK/bucket/$to/$f.age"; done',
  "  exit 0 ;;",
  "esac",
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
  /** The app's snapshots on the server. */
  let snapshots: string;
  beforeEach(() => {
    closeGate = setMailServerEnabledForTests(true);
    work = mkdtempSync(join(tmpdir(), "opscrew-mailcow-snapshots-")).replaceAll("\\", "/");
    fakeBin(work, { docker: FAKE_DOCKER, df: FAKE_DF, flock: FAKE_FLOCK });
    write(`${work}/apps/post/.keep`, "");
    snapshots = `${work}/apps/post/.snapshots`;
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

    it("keeps only as many scheduled snapshots as the plan says, and every one by hand", () => {
      const plan = withSnapshots({ schedule: { every: "1h", keep: 2 } });
      for (const [id, kind] of [
        ["20251101T000000Z", "manual"],
        ["20251102T000000Z", "scheduled"],
        ["20251103T000000Z", "scheduled"],
      ] as const) {
        write(`${snapshots}/${id}/mailcow-vmail.tar.zst`, "mail");
        write(`${snapshots}/${id}/about.json`, `{"id":"${id}","kind":"${kind}"}\n`);
      }
      const result = snap(["take", "scheduled"], plan);
      expect(result.status, result.output).toBe(0);
      const ids = snap(["list"], plan)
        .stdout.split("\n")
        .map((line) => JSON.parse(line).id);
      expect(ids).toHaveLength(3);
      expect(ids.slice(0, 2)).toEqual(["20251101T000000Z", "20251103T000000Z"]);
      expect(existsSync(`${snapshots}/20251102T000000Z`)).toBe(false);
    });

    describe("with the copy off the server", () => {
      const offsite = () =>
        withSnapshots({
          offsite: {
            provider: "s3",
            endpoint: "https://s3.eu-central-1.wasabisys.com",
            bucket: "post-backups",
            region: "eu-central-1",
            days: 14,
          },
        });
      const key = fakeSecret("aws-secret-access-key", "mail-offsite");
      beforeEach(() => {
        write(
          `${work}/apps/post/offsite.env`,
          `OPSCREW_OFFSITE_SECRET_ACCESS_KEY=${key}\nOPSCREW_OFFSITE_RECIPIENT=age1example\n`,
        );
      });

      it("copies every part with the record, and deletes the copies older than the plan's days", () => {
        const plan = offsite();
        const result = snap(["take", "manual"], plan);
        expect(result.status, result.output).toBe(0);
        const id = result.stdout;
        const files = [...snapshotParts(plan).map((part) => part.file as string), "about.json"];
        for (const file of files) {
          expect(readFileSync(`${work}/bucket/${id}/${file}.age`, "utf8")).toBe(
            `age:\n${readFileSync(`${snapshots}/${id}/${file}`, "utf8")}`,
          );
        }
        expect(readdirSync(`${work}/bucket/${id}`)).toHaveLength(files.length);
        expect(existsSync(`${snapshots}/${id}/offsite.done`)).toBe(true);
        expect(calls()).toContain("rclone delete --min-age 14d 'offsite:post-backups/");
        // The bucket's key is only in the env file, which root's copy never gets.
        expect(calls() + result.output).not.toContain(key);
        expect(calls().match(/nsenter/g)).toHaveLength(1);
      });

      it("keeps the snapshot on the server when its copy fails, and says so", () => {
        write(`${work}/upload-fails`, "");
        const result = snap(["take", "manual"], offsite());
        expect(result.status, result.output).toBe(0);
        const id = result.stdout;
        expect(result.stderr).toContain(`Copying the snapshot ${id} off the server failed`);
        expect(result.stderr).toContain("the snapshot itself stays on the app's server");
        expect(existsSync(`${snapshots}/${id}/about.json`)).toBe(true);
        expect(existsSync(`${snapshots}/${id}/offsite.done`)).toBe(false);
        // It is copied once the bucket answers.
        rmSync(`${work}/upload-fails`);
        expect(snap(["offsite", id], offsite()).status).toBe(0);
        expect(existsSync(`${snapshots}/${id}/offsite.done`)).toBe(true);
      });
    });

    it("refuses a restore, which only opscrew restore's host plan does", () => {
      const result = snap(["restore", "20261223T100000Z"]);
      expect(result.status).toBe(1);
      expect(result.output).toContain("Usage:");
    });
  });
});
