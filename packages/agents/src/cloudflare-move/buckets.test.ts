import { readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { canonicalJson, findExecutable, OpsCrewError, sha256Hex } from "@opscrew/core";
import { DEPLOY_PAUSED_VARIABLE, IMAGES } from "@opscrew/iac-templates";
import { describe, expect, it } from "vitest";
import { namedPauseHash } from "../shared/deploy-pause";
import {
  bucketWindow,
  emptyBuckets,
  firstCopies,
  lastBackupsCopy,
  measureBuckets,
  recoverWindow,
  type WindowOptions,
} from "./buckets";
import { APP_BUCKET, BACKUPS_BUCKET, type BucketWorld, bucketWorld } from "./buckets.fakes";
import { moveFolder, recordedHash, recordHash } from "./paths";
import { appProgressFile, markWindow, readAppProgress, recordWindowStop } from "./progress";
import { asScript } from "./record.fakes";
import { FINISH_COMMAND, MOVE_COMMAND } from "./texts";

async function caught(promise: Promise<unknown>): Promise<OpsCrewError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof OpsCrewError) return error;
    throw error;
  }
  throw new Error("expected a failure");
}

/** The objects of a bucket in an account, by name. */
function objectsOf(w: BucketWorld, account: string, bucket: string): Record<string, string> {
  return Object.fromEntries(w.r2.objects(account, bucket));
}

/** rclone's runs as `<verb> <first bucket path>`. */
function verbs(w: BucketWorld): string[] {
  return w.r2.runs.map((run) => `${run.verb} ${run.args.find((arg) => /^[ab]:/.test(arg))}`);
}

/**
 * The window's options: step 1's two parts and its undo, each noted in the trail (step 1's with
 * whether the deploys were paused then); `fail` names the part that fails.
 */
function stepOne(w: BucketWorld, fail?: "secrets" | "deploy"): WindowOptions {
  const part = (name: "secrets" | "deploy") => async () => {
    w.trail.push(`${name}${w.paused().deploys ? " (deploys paused)" : ""}`);
    if (fail === name) throw new OpsCrewError("COMMAND_FAILED", `The ${name} step failed.`);
  };
  return {
    pointAtB: { secrets: part("secrets"), deploy: part("deploy") },
    backToA: async () => {
      w.trail.push(`back to A${w.paused().deploys ? " (deploys paused)" : ""}`);
    },
  };
}

/** The window's record in the app's file. */
async function windowOf(w: BucketWorld) {
  return (await readAppProgress(w.deps.paths)).window;
}

const TARGETS = ["cloud", "portainer"] as const;

describe.skipIf(!findExecutable("git"))("the move's R2 buckets", () => {
  describe("measureBuckets", () => {
    it("measures A's buckets on the app's server with A's keys only", async () => {
      const w = await bucketWorld("cloud");
      const sizes = await measureBuckets(w.session, w.environment);
      expect(sizes).toEqual([
        { environment: "prod", root: "storage", bucket: APP_BUCKET, bytes: 7, count: 3 },
        { environment: "prod", root: "backups", bucket: BACKUPS_BUCKET, bytes: 6, count: 2 },
      ]);
      const configs = w.r2.runs.map((run) => run.config).join("\n");
      expect(configs).toContain(w.keys.a.storage.secretAccessKey);
      expect(configs).not.toContain(w.keys.b.storage.secretAccessKey);
      expect(configs).not.toContain(w.keys.b.backups.secretAccessKey);
      expect(w.leaks()).toBe(false);
    });

    it("has nothing to measure without a bucket on R2", async () => {
      const w = await bucketWorld("cloud", { none: true });
      expect(await measureBuckets(w.session, w.environment)).toEqual([]);
      expect(w.r2.runs).toEqual([]);
    });
  });

  describe("firstCopies", () => {
    for (const target of TARGETS) {
      it(`copies both buckets after one approval listing them (${target})`, async () => {
        const w = await bucketWorld(target);
        expect(await firstCopies(w.session, w.environment)).toBeUndefined();
        const asked = w.handler.requests.filter((r) => r.kind === "remote-exec");
        expect(asked).toHaveLength(1);
        const [approval] = asked;
        expect(approval?.title).toBe(
          "Copy the R2 buckets of shop (prod) to the new Cloudflare account",
        );
        expect(approval?.planHash).toMatch(/^[0-9a-f]{64}$/);
        expect(approval?.details).toContain(
          "shop-uploads (the app's files): 7 bytes in 3 objects, about 4 minutes",
        );
        expect(approval?.details).toContain(
          "shop-backups (the snapshots' copies): 6 bytes in 2 objects, about 4 minutes",
        );
        expect(approval?.details).toContain("Nothing in the current account changes");
        expect(w.r2.runs.map((run) => run.verb)).toEqual(["size", "size", "copy", "copy"]);
        expect(
          w.r2.runs.every((run) => run.where === (target === "cloud" ? "ssh" : "docker")),
        ).toBe(true);
        const copy = w.r2.runs.find((run) => run.verb === "copy");
        expect(copy?.args).toEqual([
          "copy",
          `a:${APP_BUCKET}`,
          `b:${APP_BUCKET}`,
          "--checksum",
          "--metadata",
        ]);
        expect(objectsOf(w, w.fresh, APP_BUCKET)).toEqual(objectsOf(w, w.old, APP_BUCKET));
        expect(objectsOf(w, w.fresh, BACKUPS_BUCKET)).toEqual(objectsOf(w, w.old, BACKUPS_BUCKET));
        // A's buckets don't change.
        expect(Object.keys(objectsOf(w, w.old, APP_BUCKET))).toEqual(["a.png", "b.png", "c.pdf"]);
        const audited = w.deps.audit.entries.filter((e) => e.action === "copy bucket");
        expect(audited.map((e) => [e.phase, e.target, e.decision])).toEqual([
          ["cloudflare-move", "shop", "approved"],
          ["cloudflare-move", "shop", "approved"],
        ]);
        if (target === "portainer") {
          // The keys went in through the archive API only.
          expect(w.containers.map((c) => c.env)).toEqual([[], [], [], []]);
          expect(w.containers[2]?.cmd.slice(0, 2)).toEqual(["--config", "/tmp/r.conf"]);
          expect(w.docker.containers.size).toBe(4);
        } else {
          expect(w.commands.every((c) => c.command.includes(IMAGES.rclone.ref))).toBe(true);
          expect(w.commands[2]?.input).toContain(w.keys.b.storage.secretAccessKey);
        }
        expect(w.leaks()).toBe(false);
      });
    }

    it("stops a script with the step's hash, then copies with --approve", async () => {
      const w = await bucketWorld("cloud");
      const script = asScript(w);
      const stop = await firstCopies(script, w.environment);
      const hash = stop?.pendingPlanHash ?? "";
      expect(hash).toMatch(/^[0-9a-f]{64}$/);
      expect(stop?.next).toEqual([
        `Review the step above, then run \`${MOVE_COMMAND} --approve ${hash}\` to copy them and continue.`,
      ]);
      expect(w.deps.reporter.text()).toContain(
        "shop-uploads (the app's files): 7 bytes in 3 objects",
      );
      expect((await readAppProgress(w.deps.paths)).pending).toMatchObject({
        action: "copy",
        environment: "prod",
        planHash: hash,
      });
      expect(w.r2.runs.map((run) => run.verb)).toEqual(["size", "size"]);
      expect(w.handler.requests).toEqual([]);
      expect(objectsOf(w, w.fresh, APP_BUCKET)).toEqual({});

      expect(await firstCopies(asScript(w, hash), w.environment)).toBeUndefined();
      expect(w.handler.requests.map((r) => r.planHash)).toEqual([hash]);
      expect(objectsOf(w, w.fresh, APP_BUCKET)).toEqual(objectsOf(w, w.old, APP_BUCKET));
      expect((await readAppProgress(w.deps.paths)).pending).toBeUndefined();
    });

    it("an interrupted copy stops plainly, redacted, and the next run copies what is missing", async () => {
      const w = await bucketWorld("cloud");
      let failures = 1;
      w.r2.fail = (verb) =>
        verb === "copy" && failures-- > 0
          ? {
              exitCode: 1,
              stdout: "",
              stderr: `ERROR: lost the connection with ${w.keys.b.storage.secretAccessKey}`,
            }
          : undefined;
      const error = await caught(firstCopies(w.session, w.environment));
      expect(error.code).toBe("COMMAND_FAILED");
      expect(error.message).toBe(
        "Copying the bucket shop-uploads to the new Cloudflare account failed on the app's server: ERROR: lost the connection with [REDACTED:storage-key]",
      );
      expect(error.hint).toContain("it copies what is missing");
      expect(await firstCopies(w.session, w.environment)).toBeUndefined();
      expect(objectsOf(w, w.fresh, APP_BUCKET)).toEqual(objectsOf(w, w.old, APP_BUCKET));
      expect(w.leaks(error.message, error.hint ?? "")).toBe(false);
    });

    it("a run after the copies ended asks and copies nothing again", async () => {
      const w = await bucketWorld("cloud");
      expect(await firstCopies(w.session, w.environment)).toBeUndefined();
      const asked = w.handler.requests.length;
      w.r2.runs.length = 0;
      expect(await firstCopies(w.session, w.environment)).toBeUndefined();
      expect(await firstCopies(asScript(w), w.environment)).toBeUndefined();
      expect(w.handler.requests).toHaveLength(asked);
      expect(w.r2.runs).toEqual([]);
      expect((await readAppProgress(w.deps.paths)).pending).toBeUndefined();
    });

    it("asks the copy's approval again when the record of ended copies holds another bucket list's hash", async () => {
      const w = await bucketWorld("cloud");
      const { a, b } = w.session.accounts;
      // The hash the first copies of the app's bucket alone would have.
      const other = sha256Hex(
        canonicalJson({
          action: "copy",
          environment: "prod",
          app: "shop",
          from: a.accountId,
          to: b.accountId,
          buckets: [APP_BUCKET],
        }),
      );
      await recordHash(moveFolder(w.environment.paths, "first-copies.json"), other);
      expect(await firstCopies(w.session, w.environment)).toBeUndefined();
      const asked = w.handler.requests.filter((r) => r.kind === "remote-exec");
      expect(asked).toHaveLength(1);
      expect(asked[0]?.planHash).not.toBe(other);
      expect(w.r2.runs.map((run) => run.verb)).toEqual(["size", "size", "copy", "copy"]);
      expect(await recordedHash(moveFolder(w.environment.paths, "first-copies.json"))).toBe(
        asked[0]?.planHash,
      );
    });

    it("a refused approval copies nothing", async () => {
      const w = await bucketWorld("cloud");
      w.answers.approve = () => false;
      const error = await caught(firstCopies(w.session, w.environment));
      expect(error.code).toBe("APPROVAL_REFUSED");
      expect(error.message).toContain("Nothing was changed.");
      expect(w.r2.runs.map((run) => run.verb)).toEqual(["size", "size"]);
    });

    it("a script without B's keys stops before anything runs", async () => {
      const w = await bucketWorld("cloud");
      delete w.deps.env.OPSCREW_NEW_OFFSITE_ACCESS_KEY_ID;
      delete w.deps.env.OPSCREW_NEW_OFFSITE_SECRET_ACCESS_KEY;
      const error = await caught(firstCopies(asScript(w), w.environment));
      expect(error.code).toBe("CREDENTIALS_MISSING");
      expect(error.hint).toContain("OPSCREW_NEW_OFFSITE_ACCESS_KEY_ID");
      expect(w.r2.runs).toEqual([]);
    });
  });

  describe("lastBackupsCopy", () => {
    it("copies only the snapshots' copies, what A gained since the first copy", async () => {
      const w = await bucketWorld("cloud", { command: FINISH_COMMAND });
      await firstCopies(w.session, w.environment);
      w.r2.objects(w.old, BACKUPS_BUCKET).set("backups/3/db.age", "three");
      w.r2.runs.length = 0;
      expect(await lastBackupsCopy(w.session, w.environment)).toBeUndefined();
      expect(verbs(w)).toEqual([`size a:${BACKUPS_BUCKET}`, `copy a:${BACKUPS_BUCKET}`]);
      expect(Object.keys(objectsOf(w, w.fresh, BACKUPS_BUCKET))).toContain("backups/3/db.age");
      const last = w.handler.requests.at(-1);
      expect(last?.title).toBe(
        "Copy the snapshots' copies of shop (prod) made since the first copy to the new Cloudflare account",
      );
      expect(last?.details).toContain("3 objects, about 1 minutes");
      expect(w.leaks()).toBe(false);
    });

    it("has nothing to copy without the snapshots' copies on R2", async () => {
      const w = await bucketWorld("cloud", { appOnly: true });
      expect(await lastBackupsCopy(w.session, w.environment)).toBeUndefined();
      expect(w.r2.runs).toEqual([]);
      expect(w.handler.requests).toEqual([]);
    });
  });

  describe("bucketWindow", () => {
    for (const target of TARGETS) {
      it(`stops the app, syncs its bucket, writes B's settings while deploys are paused, then deploys (${target})`, async () => {
        const w = await bucketWorld(target, { command: FINISH_COMMAND });
        await firstCopies(w.session, w.environment);
        // Since the first copy, A's app wrote one file and deleted another.
        const a = w.r2.objects(w.old, APP_BUCKET);
        a.set("d.png", "dddd");
        a.delete("b.png");
        w.trail.length = 0;
        w.r2.runs.length = 0;
        w.handler.requests.length = 0;
        expect(await bucketWindow(w.session, w.environment, stepOne(w))).toBeUndefined();
        expect(w.trail).toEqual([
          "rclone size",
          "stop app",
          "stop worker",
          "rclone sync",
          "secrets (deploys paused)",
          "deploy",
        ]);
        // One approval: the window's, which covers the scheduled check's pause and resume.
        expect(w.handler.requests.map((r) => r.kind)).toEqual(["remote-exec"]);
        const [window] = w.handler.requests;
        expect(window?.title).toMatch(/^Maintenance window: stop shop \(prod\) on /);
        expect(window?.title).toContain("(about ");
        expect(window?.details).toContain("pause the app's deploys");
        expect(window?.details).toContain("pause the scheduled check");
        // The sync ran with the deploys and the check paused; both run again afterwards.
        expect(w.r2.runs.find((run) => run.verb === "sync")?.paused).toEqual({
          deploys: true,
          check: true,
        });
        expect(w.paused()).toEqual({ deploys: false, check: false });
        expect(objectsOf(w, w.fresh, APP_BUCKET)).toEqual(objectsOf(w, w.old, APP_BUCKET));
        expect(await windowOf(w)).toEqual({
          environment: "prod",
          stoppedAt: expect.any(String),
          pointingAt: expect.any(String),
          endedAt: expect.any(String),
        });
        const actions = w.deps.audit.entries
          .filter((e) => e.phase === "cloudflare-move" && e.action === "window")
          .map((e) => e.detail);
        expect(actions).toEqual([
          expect.stringContaining("maintenance window started"),
          expect.stringContaining("maintenance window ended"),
        ]);
        expect(w.leaks()).toBe(false);
      });
    }

    it("a run after a window that ended deletes nothing in B: only step 1 runs again", async () => {
      const w = await bucketWorld("cloud", { command: FINISH_COMMAND });
      await firstCopies(w.session, w.environment);
      await bucketWindow(w.session, w.environment, stepOne(w));
      // The app on B wrote a file; A's bucket no longer changes.
      w.r2.objects(w.fresh, APP_BUCKET).set("new.png", "written on B");
      w.trail.length = 0;
      const asked = w.handler.requests.length;
      expect(await bucketWindow(w.session, w.environment, stepOne(w))).toBeUndefined();
      expect(w.trail).toEqual(["secrets", "deploy"]);
      expect(w.handler.requests).toHaveLength(asked);
      expect(objectsOf(w, w.fresh, APP_BUCKET)["new.png"]).toBe("written on B");
      // The finish's recovery leaves an ended window alone.
      await recoverWindow(w.session, w.environment, stepOne(w).backToA);
      expect(w.trail).toEqual(["secrets", "deploy"]);
    });

    it("a run that died while pointing the app at B goes forward, never syncing again", async () => {
      const w = await bucketWorld("cloud", { command: FINISH_COMMAND });
      await firstCopies(w.session, w.environment);
      // The earlier run synced, began pointing at B, then died with the deploys paused.
      await recordWindowStop(w.deps, "prod");
      await markWindow(w.deps, "pointingAt");
      w.github.variables.set(
        DEPLOY_PAUSED_VARIABLE,
        JSON.stringify({ "shop/prod": { reason: "move", since: "2026-11-21T09:00:00.000Z" } }),
      );
      w.r2.objects(w.fresh, APP_BUCKET).set("new.png", "written on B");
      w.trail.length = 0;
      // recoverWindow doesn't take it back to A.
      await recoverWindow(w.session, w.environment, stepOne(w).backToA);
      expect(w.trail).toEqual([]);
      expect(await bucketWindow(w.session, w.environment, stepOne(w))).toBeUndefined();
      expect(w.trail).toEqual(["secrets (deploys paused)", "deploy"]);
      expect(w.deps.reporter.text()).toContain("OpsCrew goes on pointing it there");
      expect(objectsOf(w, w.fresh, APP_BUCKET)["new.png"]).toBe("written on B");
      expect((await windowOf(w))?.endedAt).toEqual(expect.any(String));
      expect(w.paused().deploys).toBe(false);
    });

    it("going forward that fails again keeps the record, to go on next time", async () => {
      const w = await bucketWorld("cloud", { command: FINISH_COMMAND });
      await recordWindowStop(w.deps, "prod");
      await markWindow(w.deps, "pointingAt");
      const error = await caught(bucketWindow(w.session, w.environment, stepOne(w, "deploy")));
      expect(error.message).toBe(
        "Pointing shop (prod) at the new Cloudflare account failed again: The deploy step failed. Its bucket's last changes are in the new account and its settings point there, so OpsCrew does not go back: the app runs on the new account's settings, or is down until its deploy succeeds. Don't start it with `opscrew start` until then: it would run on the old settings.",
      );
      expect(error.hint).toBe(`Then run \`${FINISH_COMMAND}\` again: it completes the switch.`);
      expect(w.trail).toEqual(["secrets", "deploy"]);
      expect(await windowOf(w)).toMatchObject({ pointingAt: expect.any(String) });
      expect((await windowOf(w))?.endedAt).toBeUndefined();
    });

    for (const target of TARGETS) {
      it(`a failed deploy never goes back to A: the rerun goes forward and B's files stay (${target})`, async () => {
        const w = await bucketWorld(target, { command: FINISH_COMMAND });
        await firstCopies(w.session, w.environment);
        w.trail.length = 0;
        const error = await caught(bucketWindow(w.session, w.environment, stepOne(w, "deploy")));
        expect(error.message).toBe(
          "Pointing shop (prod) at the new Cloudflare account failed: The deploy step failed. Its bucket's last changes are in the new account and its settings point there, so OpsCrew does not go back: the app runs on the new account's settings, or is down until its deploy succeeds. Don't start it with `opscrew start` until then: it would run on the old settings.",
        );
        expect(error.hint).toBe(`Then run \`${FINISH_COMMAND}\` again: it completes the switch.`);
        expect(w.trail).toEqual([
          "rclone size",
          "stop app",
          "stop worker",
          "rclone sync",
          "secrets (deploys paused)",
          "deploy",
        ]);
        expect(await windowOf(w)).toMatchObject({ pointingAt: expect.any(String) });
        expect(w.paused().deploys).toBe(false);
        expect(w.deps.audit.entries.some((e) => e.action === "window rollback")).toBe(false);
        // The app ran on B before the deploy failed, and wrote a file there.
        w.r2.objects(w.fresh, APP_BUCKET).set("new.png", "written on B");
        w.trail.length = 0;
        expect(await bucketWindow(w.session, w.environment, stepOne(w))).toBeUndefined();
        expect(w.trail).toEqual(["secrets", "deploy"]);
        expect(objectsOf(w, w.fresh, APP_BUCKET)["new.png"]).toBe("written on B");
        expect((await windowOf(w))?.endedAt).toEqual(expect.any(String));
        expect(w.paused()).toEqual({ deploys: false, check: false });
        expect(w.leaks(error.message, error.hint ?? "")).toBe(false);
      });
    }

    const failures = [
      { at: "the stop", fail: (w: BucketWorld) => w.failNextStop() },
      { at: "the sync", fail: (w: BucketWorld) => syncFails(w) },
      { at: "B's secrets", part: "secrets" as const },
    ];
    for (const target of TARGETS) {
      for (const failure of failures) {
        it(`a window failing at ${failure.at} puts A's settings back and starts the app on A (${target})`, async () => {
          const w = await bucketWorld(target, { command: FINISH_COMMAND });
          await firstCopies(w.session, w.environment);
          w.trail.length = 0;
          failure.fail?.(w);
          const error = await caught(
            bucketWindow(w.session, w.environment, stepOne(w, failure.part)),
          );
          expect(error.message).toMatch(/^The maintenance window failed: /);
          expect(error.message).toContain(
            "Shop (prod) runs again on the current Cloudflare account's bucket, and nothing else changed.",
          );
          expect(error.hint).toContain(`Then run \`${FINISH_COMMAND}\` again`);
          expect(w.trail.slice(-3)).toEqual([
            "back to A (deploys paused)",
            "start app",
            "start worker",
          ]);
          expect(await windowOf(w)).toBeUndefined();
          expect(w.paused()).toEqual({ deploys: false, check: false });
          expect(
            w.deps.audit.entries.some((e) => e.action === "window" && e.decision === "refused"),
          ).toBe(true);
          expect(w.leaks(error.message, error.hint ?? "")).toBe(false);
        });
      }
    }

    it("refuses in Portainer when the stack runs no app container", async () => {
      const w = await bucketWorld("portainer", { command: FINISH_COMMAND });
      w.docker.containers.delete("opscrew-shop-app".padEnd(64, "0"));
      const error = await caught(bucketWindow(w.session, w.environment, stepOne(w)));
      expect(error.message).toContain(
        "Your Portainer runs no app container of the stack opscrew-shop, so OpsCrew can't stop shop (prod) for the window",
      );
      expect(w.trail).not.toContain("stop worker");
      expect(w.trail).not.toContain("rclone sync");
    });

    it("a deploy that still runs keeps the window from starting, the app untouched", async () => {
      const w = await bucketWorld("cloud", { command: FINISH_COMMAND });
      w.github.workflowRuns = [
        { status: "in_progress", htmlUrl: "https://github.com/acme/shop/actions/runs/1" },
      ] as typeof w.github.workflowRuns;
      const error = await caught(bucketWindow(w.session, w.environment, stepOne(w)));
      expect(error.message).toContain("the maintenance window did not start");
      expect(w.trail).toEqual(["rclone size"]);
      expect(await windowOf(w)).toBeUndefined();
      expect(w.paused()).toEqual({ deploys: false, check: false });
    });

    it.each([
      ["web", "app"],
      ["worker", "worker"],
    ] as const)(
      "refuses while a %s copy runs on another server, stopping and copying nothing",
      async (copies, service) => {
        const w = await bucketWorld("cloud", { command: FINISH_COMMAND, copies });
        const error = await caught(bucketWindow(w.session, w.environment, stepOne(w)));
        expect(error.code).toBe("PHASE_PRECONDITION");
        expect(error.message).toContain(
          `shop still runs on other servers (${service} on server web-2).`,
        );
        expect(w.trail).toEqual(["rclone size"]);
        expect(await windowOf(w)).toBeUndefined();
        expect(w.paused()).toEqual({ deploys: false, check: false });

        // Stopped by hand: the window runs, though the plan still has the copy.
        w.copies.clear();
        expect(await bucketWindow(w.session, w.environment, stepOne(w))).toBeUndefined();
        expect(w.trail).toContain("rclone sync");
      },
    );

    it("goes back to A when a copy was started again while the bucket was copied", async () => {
      const w = await bucketWorld("cloud", { command: FINISH_COMMAND, copies: "web" });
      w.copies.clear();
      const rclone = w.r2.run.bind(w.r2);
      w.r2.run = (where, args, config) => {
        if (args[0] === "sync") w.copies.add("app");
        return rclone(where, args, config);
      };
      const error = await caught(bucketWindow(w.session, w.environment, stepOne(w)));
      expect(error.message).toContain(
        "The maintenance window failed: shop started again on other servers during the window (app on server web-2), so what it wrote there may be missing from the copy.",
      );
      expect(w.trail).toContain("rclone sync");
      expect(w.trail).toContain("back to A (deploys paused)");
      expect(w.trail.some((step) => step.startsWith("secrets"))).toBe(false);
      expect(w.trail.slice(-2)).toEqual(["start app", "start worker"]);
      expect(await windowOf(w)).toBeUndefined();
      expect(w.paused()).toEqual({ deploys: false, check: false });
      expect(w.deps.reporter.text()).toContain(
        "Copies you stopped by hand on other servers stay stopped until the finish deploys the app. To start them sooner, as deploy: on server web-2, run `cd /srv/apps/shop && docker compose start app`.",
      );
    });

    it("doesn't start while a database's promotion is being published, whose pause it would end", async () => {
      const w = await bucketWorld("cloud", { command: FINISH_COMMAND });
      const promoted = JSON.stringify({
        "shop/prod": { reason: "promote", since: "2026-10-11T11:00:00.000Z", db: "db" },
      });
      w.github.variables.set(DEPLOY_PAUSED_VARIABLE, promoted);
      const error = await caught(bucketWindow(w.session, w.environment, stepOne(w)));
      expect(error.code).toBe("PHASE_PRECONDITION");
      expect(error.message).toContain("Nothing was changed.");
      // The switch is over by the finish, so no abort is offered: provision publishes it.
      expect(error.hint).not.toContain("--abort");
      expect(error.hint).toContain("Run `opscrew provision` (during this move");
      expect(error.hint).toContain("then run `opscrew cloudflare move --finish` again");
      expect(error.hint).toContain("can start the database's old primary again");
      expect(w.github.variables.get(DEPLOY_PAUSED_VARIABLE)).toBe(promoted);
      expect(w.trail).toEqual([]);
    });

    const PINNED = JSON.stringify({
      "shop/prod": {
        reason: "rollback",
        since: "2026-10-11T11:00:00.000Z",
        image: `sha256:${"a".repeat(64)}`,
        commit: "b".repeat(40),
      },
    });

    it("doesn't start on a server while a rollback pins the app: the window's deploy would be skipped", async () => {
      const w = await bucketWorld("cloud", { command: FINISH_COMMAND });
      w.github.variables.set(DEPLOY_PAUSED_VARIABLE, PINNED);
      const error = await caught(bucketWindow(w.session, w.environment, stepOne(w)));
      expect(error.code).toBe("PHASE_PRECONDITION");
      expect(error.message).toContain("for a rollback, and the maintenance window needs them.");
      expect(error.message).toContain("Nothing was changed.");
      expect(error.hint).toBe(
        "End it with `opscrew rollback --resume`. Then run `opscrew cloudflare move --finish` again.",
      );
      expect(w.github.variables.get(DEPLOY_PAUSED_VARIABLE)).toBe(PINNED);
      expect(w.trail).toEqual([]);
      expect(w.handler.requests).toEqual([]);
    });

    it("names the app and the environment in the command that ends a rollback's pause", async () => {
      const w = await bucketWorld("cloud", { command: FINISH_COMMAND });
      await mkdir(join(w.deps.paths.root, "opscrew", "apps", "blog"), { recursive: true });
      w.github.variables.set(DEPLOY_PAUSED_VARIABLE, PINNED);
      const error = await caught(bucketWindow(w.session, w.environment, stepOne(w)));
      expect(error.hint).toBe(
        "End it with `opscrew rollback --resume --app .`. Then run `opscrew cloudflare move --finish --app .` again.",
      );
    });

    it("stops when a rollback paused the deploys while the user was deciding, and keeps its pause", async () => {
      const w = await bucketWorld("cloud", { command: FINISH_COMMAND });
      w.answers.approve = () => {
        w.github.variables.set(DEPLOY_PAUSED_VARIABLE, PINNED);
        return true;
      };
      const error = await caught(bucketWindow(w.session, w.environment, stepOne(w)));
      expect(error.message).toContain("for a rollback, and the maintenance window needs them.");
      expect(w.github.variables.get(DEPLOY_PAUSED_VARIABLE)).toBe(PINNED);
      expect(w.trail).toEqual(["rclone size"]);
      expect(await windowOf(w)).toBeUndefined();
    });

    it.each([
      ["rotation", "a credential rotation", "--undo"],
      ["postgres-rebuild", "PostgreSQL maintenance", "opscrew provision --cancel-postgres-rebuild"],
    ])(
      "after the switch, names the way out by hand of a %s that no command can end",
      async (reason, what, end) => {
        const w = await bucketWorld("cloud", { command: FINISH_COMMAND, step: "prepared" });
        const entry = { reason, since: "2026-10-11T11:00:00.000Z", hash: "a".repeat(64) };
        const paused = JSON.stringify({ "shop/prod": entry });
        w.github.variables.set(DEPLOY_PAUSED_VARIABLE, paused);
        const error = await caught(bucketWindow(w.session, w.environment, stepOne(w)));
        expect(error.code).toBe("PHASE_PRECONDITION");
        expect(error.message).toContain(what);
        expect(error.message).toMatch(/Nothing was changed\.$/);
        expect(error.hint).toContain("take the cloudflareMove block out of opscrew/plan.yaml");
        expect(error.hint).toContain(end);
        expect(error.hint).toContain("put the block back exactly as it was");
        expect(error.hint).toContain(
          "Until the block is back, run nothing else, above all no other `opscrew provision`, which would change the old account, and don't commit opscrew/plan.yaml.",
        );
        expect(error.hint).toMatch(/run `opscrew cloudflare move --finish` again\.$/);
        expect(w.github.variables.get(DEPLOY_PAUSED_VARIABLE)).toBe(paused);
        expect(w.trail).toEqual([]);
      },
    );

    it("after the switch, finishes a whole-server restore with its own command", async () => {
      const w = await bucketWorld("cloud", { command: FINISH_COMMAND, step: "prepared" });
      const entry = {
        reason: "rotation",
        since: "2026-10-11T11:00:00.000Z",
        hash: "a".repeat(64),
        restore: { server: "12345" },
      };
      w.github.variables.set(DEPLOY_PAUSED_VARIABLE, JSON.stringify({ "shop/prod": entry }));
      const error = await caught(bucketWindow(w.session, w.environment, stepOne(w)));
      expect(error.hint).toBe(
        "Finish it with `opscrew restore --server 12345`. Then run `opscrew cloudflare move --finish` again.",
      );
    });

    it("after the switch, ends the Access token's rotation in GitHub, and the finish then goes on", async () => {
      const w = await bucketWorld("cloud", { command: FINISH_COMMAND, step: "prepared" });
      const entry = {
        reason: "rotation",
        since: "2026-10-11T11:00:00.000Z",
        hash: namedPauseHash("access-token", "prod", "shop"),
      };
      w.github.variables.set(DEPLOY_PAUSED_VARIABLE, JSON.stringify({ "shop/prod": entry }));
      const error = await caught(bucketWindow(w.session, w.environment, stepOne(w)));
      expect(error.message).toContain("the Cloudflare Access token's rotation");
      expect(error.hint).toBe(
        "The deploy has the new account's Access token already, so nothing is left to rotate: remove shop/prod from the repository variable OPSCREW_DEPLOY_PAUSED (in GitHub: Settings → Secrets and variables → Actions → Variables; delete the variable when it holds nothing else). Then run `opscrew cloudflare move --finish` again.",
      );
      expect(error.hint).not.toMatch(/--undo|provision|cloudflareMove/);

      w.github.variables.delete(DEPLOY_PAUSED_VARIABLE);
      expect(await bucketWindow(w.session, w.environment, stepOne(w))).toBeUndefined();
      expect((await windowOf(w))?.endedAt).toEqual(expect.any(String));
    });

    it("keeps a rollback's pause through a window in Portainer, where no workflow deploys", async () => {
      const w = await bucketWorld("portainer", { command: FINISH_COMMAND });
      w.github.variables.set(DEPLOY_PAUSED_VARIABLE, PINNED);
      expect(await bucketWindow(w.session, w.environment, stepOne(w))).toBeUndefined();
      expect(w.trail.at(-1)).toMatch(/^deploy/);
      expect(w.github.variables.get(DEPLOY_PAUSED_VARIABLE)).toBe(PINNED);
      expect((await windowOf(w))?.endedAt).toEqual(expect.any(String));
    });

    it("says after a refused window that the copies stopped by hand stay stopped", async () => {
      const w = await bucketWorld("cloud", { command: FINISH_COMMAND, copies: "worker" });
      w.copies.clear();
      w.answers.approve = () => false;
      const error = await caught(bucketWindow(w.session, w.environment, stepOne(w)));
      expect(error.code).toBe("APPROVAL_REFUSED");
      expect(w.deps.reporter.text()).toContain("docker compose start worker`.");
    });

    it("stops nothing when Docker on the other server answers with an error", async () => {
      const w = await bucketWorld("cloud", { command: FINISH_COMMAND, copies: "web" });
      w.copies.clear();
      w.dockerFailure.on = true;
      const error = await caught(bucketWindow(w.session, w.environment, stepOne(w)));
      expect(error.code).toBe("COMMAND_FAILED");
      expect(error.message).toContain("could not see what of shop runs on server web-2");
      expect(w.trail).toEqual(["rclone size"]);
      expect(await windowOf(w)).toBeUndefined();
      expect(w.paused()).toEqual({ deploys: false, check: false });
    });

    it("names the app in the command to run again when the repository has several", async () => {
      const w = await bucketWorld("cloud", { command: FINISH_COMMAND, copies: "web" });
      await mkdir(join(w.deps.paths.root, "opscrew", "apps", "blog"), { recursive: true });
      const error = await caught(bucketWindow(w.session, w.environment, stepOne(w)));
      expect(error.hint).toContain("Then run `opscrew cloudflare move --finish --app .` again.");
    });

    it("with a copy elsewhere, a stopped window starts the app on A before it refuses, and a pointed one goes forward", async () => {
      const w = await bucketWorld("cloud", { command: FINISH_COMMAND, copies: "web" });
      await recordWindowStop(w.deps, "prod");
      const error = await caught(bucketWindow(w.session, w.environment, stepOne(w)));
      expect(error.message).toContain("shop still runs on other servers");
      expect(w.trail).toEqual(["back to A", "start app", "start worker", "rclone size"]);
      expect(await windowOf(w)).toBeUndefined();

      await recordWindowStop(w.deps, "prod");
      await markWindow(w.deps, "pointingAt");
      w.trail.length = 0;
      expect(await bucketWindow(w.session, w.environment, stepOne(w))).toBeUndefined();
      expect(w.trail).toEqual(["secrets", "deploy"]);
    });

    describe("its hold of the app (100)", () => {
      const HELD = "move cloudflare:2026-01-01T00:00:00.000Z";
      const scaled = { command: FINISH_COMMAND, copies: "worker", scaled: true } as const;

      it("holds the app from before it stops until its settings point at B, and stops what the autoscaler runs", async () => {
        const w = await bucketWorld("cloud", { ...scaled, trailHolds: true });
        const one = stepOne(w);
        const seen: unknown[] = [];
        const deploy = one.pointAtB.deploy;
        one.pointAtB.deploy = async () => {
          seen.push(w.holds.app.line, w.holds.copy.line, w.holds.app.stopped);
          await deploy();
        };
        expect(await bucketWindow(w.session, w.environment, one)).toBeUndefined();
        expect(w.trail).toEqual([
          "rclone size",
          "app: hold",
          "web-2: hold",
          "web-2: stop worker",
          "stop app",
          "stop worker",
          "rclone sync",
          "secrets (deploys paused)",
          "web-2: release",
          "app: release",
          "deploy",
        ]);
        // No hold refuses the deploy, and the app counts as stopped until it starts it.
        expect(seen).toEqual([
          undefined,
          undefined,
          expect.stringContaining('"runId":"move-cloudflare"'),
        ]);
        const details = w.handler.requests.at(-1)?.details;
        expect(details).toContain("hold the app (.snapshots/.held and .stopped in its folder)");
        expect(details).toContain("on server web-2: stop worker, where the autoscaler runs it");
        expect(w.leaks()).toBe(false);
      });

      it("ends with a window that rolls back, once the app and the copies it stopped run again", async () => {
        const w = await bucketWorld("cloud", { ...scaled, trailHolds: true });
        w.r2.fail = (verb) =>
          verb === "sync" ? { exitCode: 1, stdout: "", stderr: "timed out" } : undefined;
        const error = await caught(bucketWindow(w.session, w.environment, stepOne(w)));
        expect(error.message).toContain("runs again on the current Cloudflare account's bucket");
        expect(w.trail.slice(-5)).toEqual([
          "start app",
          "start worker",
          "web-2: start worker",
          "web-2: release",
          "app: release",
        ]);
        expect([w.holds.app.line, w.holds.copy.line, w.holds.app.stopped]).toEqual([
          undefined,
          undefined,
          undefined,
        ]);
        // Nothing was stopped by hand.
        expect(w.deps.reporter.text()).not.toContain("Copies you stopped by hand");
      });

      it("leaves what the autoscaler had stopped stopped, and ends the hold an interrupted run left", async () => {
        const w = await bucketWorld("cloud", scaled);
        w.copies.clear();
        w.holds.app.active = { workers: { worker: ["app"] } };
        w.holds.app.line = HELD;
        w.holds.copy.line = HELD;
        await recordWindowStop(w.deps, "prod");
        await recoverWindow(w.session, w.environment, async () => undefined);
        expect(w.trail).toEqual(["start app", "start worker"]);
        expect([w.holds.app.line, w.holds.copy.line]).toEqual([undefined, undefined]);
        expect(await windowOf(w)).toBeUndefined();

        // One that stopped after the settings pointed at B goes forward, without the hold.
        w.holds.app.line = HELD;
        await recordWindowStop(w.deps, "prod");
        await markWindow(w.deps, "pointingAt");
        expect(await bucketWindow(w.session, w.environment, stepOne(w))).toBeUndefined();
        expect(w.holds.app.line).toBeUndefined();
      });

      it("doesn't start while something else holds the app, whose hold stays", async () => {
        const w = await bucketWorld("cloud", { command: FINISH_COMMAND });
        w.holds.app.line = "";
        const error = await caught(bucketWindow(w.session, w.environment, stepOne(w)));
        expect(error.message).toContain("A restore holds the app on the app's server");
        expect(w.holds.app.line).toBe("");
        expect(w.trail).toEqual(["rclone size"]);
        expect(await windowOf(w)).toBeUndefined();
        expect(w.paused()).toEqual({ deploys: false, check: false });
      });

      it("records the window before it takes the hold, so an interruption meanwhile is recovered", async () => {
        const w = await bucketWorld("cloud", scaled);
        const at: unknown[] = [];
        const answer = w.holds.app.answer.bind(w.holds.app);
        let died = false;
        w.holds.app.answer = (command, input) => {
          const said = answer(command, input);
          if (!died && input?.includes("take the app's hold") === true) {
            died = true;
            at.push(readFileSync(appProgressFile(w.deps.paths), "utf8"));
          }
          return said;
        };
        await bucketWindow(w.session, w.environment, stepOne(w));
        expect(at).toEqual([expect.stringContaining("stoppedAt")]);

        // It died right after the record: something else may hold the app since, and keeps it.
        const again = await bucketWorld("cloud", scaled);
        await recordWindowStop(again.deps, "prod");
        again.holds.app.line = "";
        const error = await caught(
          recoverWindow(again.session, again.environment, async () => undefined),
        );
        expect(error.message).toContain("A restore holds the app on the app's server");
        expect(again.trail).toEqual([]);
        expect(await windowOf(again)).toBeDefined();
        again.holds.app.line = undefined;
        await recoverWindow(again.session, again.environment, async () => undefined);
        expect(again.trail).toEqual(["start app", "start worker"]);
        expect([again.holds.app.line, again.holds.app.stopped]).toEqual([undefined, undefined]);
        expect(await windowOf(again)).toBeUndefined();
      });

      it("keeps the record while the hold of a window that didn't start can't be ended", async () => {
        const w = await bucketWorld("cloud", scaled);
        w.holds.copy.line = "";
        const answer = w.holds.app.answer.bind(w.holds.app);
        w.holds.app.answer = (command, input) =>
          input?.includes("release the app's hold") === true
            ? { exitCode: 255, stdout: "", stderr: "" }
            : answer(command, input);
        await caught(bucketWindow(w.session, w.environment, stepOne(w)));
        expect(w.deps.reporter.text()).toContain("The app may stay held until");
        expect(await windowOf(w)).toBeDefined();
      });
    });

    it("a run that finds the app stopped before pointing at B starts it on A first, then repeats the window", async () => {
      const w = await bucketWorld("cloud", { command: FINISH_COMMAND });
      await firstCopies(w.session, w.environment);
      // The earlier run died during the window, its deploy pause left behind.
      await recordWindowStop(w.deps, "prod");
      w.github.variables.set(
        DEPLOY_PAUSED_VARIABLE,
        JSON.stringify({ "shop/prod": { reason: "move", since: "2026-11-21T09:00:00.000Z" } }),
      );
      w.trail.length = 0;
      expect(await bucketWindow(w.session, w.environment, stepOne(w))).toBeUndefined();
      expect(w.trail).toEqual([
        "back to A (deploys paused)",
        "start app",
        "start worker",
        "rclone size",
        "stop app",
        "stop worker",
        "rclone sync",
        "secrets (deploys paused)",
        "deploy",
      ]);
      expect(w.deps.reporter.text()).toContain(
        "An earlier run began the maintenance window of shop (prod)",
      );
      expect((await windowOf(w))?.endedAt).toEqual(expect.any(String));
    });

    it("refuses while another environment's window has not ended, and not once it has", async () => {
      const w = await bucketWorld("cloud", { command: FINISH_COMMAND });
      await recordWindowStop(w.deps, "staging");
      const error = await caught(bucketWindow(w.session, w.environment, stepOne(w)));
      expect(error.code).toBe("PHASE_PRECONDITION");
      expect(error.message).toMatch(
        /^The maintenance window of staging began at .+ and has not ended, so OpsCrew does not start shop \(prod\)'s\. Nothing was changed\.$/,
      );
      expect(error.hint).toBe(`Finish staging first: run \`${FINISH_COMMAND}\` again.`);
      expect(w.trail).toEqual([]);
      await markWindow(w.deps, "endedAt");
      expect(await bucketWindow(w.session, w.environment, stepOne(w))).toBeUndefined();
      expect(w.trail).toContain("rclone sync");
    });

    it("recoverWindow does nothing when no window was left", async () => {
      const w = await bucketWorld("cloud", { command: FINISH_COMMAND });
      await recoverWindow(w.session, w.environment, stepOne(w).backToA);
      expect(w.trail).toEqual([]);
    });

    it("a failed rollback keeps the deploys paused and the window's stop; the next run puts A's settings back first", async () => {
      const w = await bucketWorld("cloud", { command: FINISH_COMMAND });
      w.trail.length = 0;
      const options: WindowOptions = {
        ...stepOne(w, "secrets"),
        backToA: async () => {
          w.trail.push(`back to A refused${w.paused().deploys ? " (deploys paused)" : ""}`);
          throw new OpsCrewError("COMMAND_FAILED", "GitHub refused the secrets.");
        },
      };
      const error = await caught(bucketWindow(w.session, w.environment, options));
      expect(error.message).toBe(
        "OpsCrew could not put the current Cloudflare account's settings of shop (prod) back: GitHub refused the secrets. Its deploys stay paused, so none runs on the new account's settings, and the app stays stopped until they are back.",
      );
      expect(error.hint).toContain("it puts them back and starts the app first");
      expect(w.trail.at(-1)).toBe("back to A refused (deploys paused)");
      expect(w.trail).not.toContain("start app");
      expect(w.paused().deploys).toBe(true);
      expect(await windowOf(w)).toEqual({ environment: "prod", stoppedAt: expect.any(String) });

      // The next run: A's settings back while still paused, then the pause lifted, then the app.
      w.trail.length = 0;
      await recoverWindow(w.session, w.environment, stepOne(w).backToA);
      expect(w.trail).toEqual(["back to A (deploys paused)", "start app", "start worker"]);
      expect(w.paused()).toEqual({ deploys: false, check: false });
      expect(await windowOf(w)).toBeUndefined();
    });

    it("a resume of the deploys that fails once the settings point at B goes forward, never back", async () => {
      const w = await bucketWorld("cloud", { command: FINISH_COMMAND });
      const remove = w.github.deleteRepoVariable.bind(w.github);
      let refuse = true;
      w.github.deleteRepoVariable = async (owner, repo, name) => {
        if (name === DEPLOY_PAUSED_VARIABLE && refuse) {
          refuse = false;
          throw new OpsCrewError("PROVIDER_ERROR", "GitHub answered 502.");
        }
        return remove(owner, repo, name);
      };
      w.trail.length = 0;
      const error = await caught(bucketWindow(w.session, w.environment, stepOne(w)));
      expect(error.message).toMatch(
        /^Pointing shop \(prod\) at the new Cloudflare account failed: GitHub answered 502\. .*OpsCrew does not go back/,
      );
      expect(w.trail).not.toContain("deploy");
      expect(w.trail.some((step) => step.startsWith("back to A"))).toBe(false);
      expect(w.paused().deploys).toBe(true);
      expect(await windowOf(w)).toEqual({
        environment: "prod",
        stoppedAt: expect.any(String),
        pointingAt: expect.any(String),
      });
      w.trail.length = 0;
      expect(await bucketWindow(w.session, w.environment, stepOne(w))).toBeUndefined();
      expect(w.trail).toEqual(["secrets (deploys paused)", "deploy"]);
      expect(w.paused().deploys).toBe(false);
      expect((await windowOf(w))?.endedAt).toEqual(expect.any(String));
    });

    it("refuses once the finish adopted the environment in B", async () => {
      const w = await bucketWorld("cloud", { command: FINISH_COMMAND, step: "adopted" });
      const error = await caught(bucketWindow(w.session, w.environment, stepOne(w)));
      expect(error.code).toBe("PHASE_PRECONDITION");
      expect(error.message).toContain("since the finish adopted it there");
      expect(w.trail).toEqual([]);
      expect(w.r2.runs).toEqual([]);
    });

    it("a script without --allow-downtime stops before anything changes", async () => {
      const w = await bucketWorld("cloud", { command: FINISH_COMMAND });
      const stop = await bucketWindow(asScript(w), w.environment, stepOne(w));
      expect(stop?.next.at(-1)).toBe(
        `Run \`${FINISH_COMMAND} --allow-downtime\` when that is acceptable.`,
      );
      expect(stop?.next[0]).toMatch(
        /^The finish stops shop \(prod\) on the app's server for about \d+ minutes while the last changes of its bucket shop-uploads are copied/,
      );
      expect(w.trail).toEqual(["rclone size"]);
      expect(w.handler.requests).toEqual([]);

      const scripted = await bucketWindow(asScript(w), w.environment, {
        ...stepOne(w),
        allowDowntime: true,
      });
      expect(scripted).toBeUndefined();
      expect(w.trail).toContain("deploy");
    });

    it("a refused window changes nothing", async () => {
      const w = await bucketWorld("cloud", { command: FINISH_COMMAND });
      w.answers.approve = (request) => !request.title.startsWith("Maintenance window");
      const error = await caught(bucketWindow(w.session, w.environment, stepOne(w)));
      expect(error.code).toBe("APPROVAL_REFUSED");
      expect(error.message).toContain("Nothing was changed");
      expect(w.trail).toEqual(["rclone size"]);
    });

    it("without an app bucket on R2, step 1 runs as it is", async () => {
      const w = await bucketWorld("cloud", { none: true, command: FINISH_COMMAND });
      expect(await bucketWindow(w.session, w.environment, stepOne(w))).toBeUndefined();
      expect(w.trail).toEqual(["secrets", "deploy"]);
      expect(w.handler.requests).toEqual([]);
    });
  });

  describe("emptyBuckets", () => {
    for (const target of TARGETS) {
      it(`at the finish empties each of A's buckets after its name is typed, checked against B's right before (${target})`, async () => {
        const w = await bucketWorld(target, { command: FINISH_COMMAND, step: "adopted" });
        await firstCopies(w.session, w.environment);
        w.r2.runs.length = 0;
        let checked = -1;
        w.answers.approve = () => {
          checked = w.r2.runs.filter((run) => run.verb === "check").length;
          return true;
        };
        expect(await emptyBuckets(w.session, w.environment, "a")).toBeUndefined();
        expect(verbs(w)).toEqual([
          `size a:${APP_BUCKET}`,
          `check a:${APP_BUCKET}`,
          `delete a:${APP_BUCKET}`,
          `size a:${BACKUPS_BUCKET}`,
          `check a:${BACKUPS_BUCKET}`,
          `delete a:${BACKUPS_BUCKET}`,
        ]);
        // The check runs after each approval, right before its deletion.
        expect(checked).toBe(1);
        expect(w.r2.runs.find((run) => run.verb === "check")?.args).toEqual([
          "check",
          `a:${APP_BUCKET}`,
          `b:${APP_BUCKET}`,
          "--one-way",
          "--checksum",
        ]);
        const deletions = w.handler.requests.filter((r) => r.allowDestroy === true);
        expect(deletions.map((r) => [r.kind, r.confirmPhrase])).toEqual([
          ["remote-exec", APP_BUCKET],
          ["remote-exec", BACKUPS_BUCKET],
        ]);
        expect(deletions[0]?.title).toBe(
          "Empty the bucket shop-uploads in the current Cloudflare account Old",
        );
        expect(deletions[0]?.details).toContain("This cannot be undone.");
        expect(deletions[0]?.details).toContain("same size, and checksum where R2 has one");
        expect(objectsOf(w, w.old, APP_BUCKET)).toEqual({});
        expect(objectsOf(w, w.old, BACKUPS_BUCKET)).toEqual({});
        expect(Object.keys(objectsOf(w, w.fresh, APP_BUCKET))).toEqual(["a.png", "b.png", "c.pdf"]);
        expect(w.deps.audit.entries.filter((e) => e.action === "bucket emptied")).toHaveLength(2);
        // A run after the emptying asks nothing again.
        const asked = w.handler.requests.length;
        expect(await emptyBuckets(w.session, w.environment, "a")).toBeUndefined();
        expect(w.handler.requests).toHaveLength(asked);
        expect(w.leaks()).toBe(false);
      });
    }

    it("a file written to A between the approval and the deletion stops the deletion", async () => {
      const w = await bucketWorld("cloud", { command: FINISH_COMMAND, step: "adopted" });
      await firstCopies(w.session, w.environment);
      w.answers.approve = (request) => {
        if (request.title.startsWith("Empty the bucket")) {
          w.r2.objects(w.old, APP_BUCKET).set("late.png", "written after the approval");
        }
        return true;
      };
      const error = await caught(emptyBuckets(w.session, w.environment, "a"));
      expect(error.code).toBe("COMMAND_FAILED");
      expect(error.message).toContain(
        "Checking that the new Cloudflare account's bucket shop-uploads holds every file of the current one's failed on the app's server: ERROR : late.png: file not in the destination",
      );
      expect(error.hint).toContain("Nothing was deleted");
      expect(error.hint).toContain(
        "A file the app changed since the switch has its newer version in the new account's bucket: delete those files from shop-uploads in the current Cloudflare account Old in Cloudflare's dashboard",
      );
      expect(w.r2.runs.some((run) => run.verb === "delete")).toBe(false);
      expect(Object.keys(objectsOf(w, w.old, APP_BUCKET))).toContain("late.png");
    });

    it("refuses A's buckets before the finish adopted the app, and B's after", async () => {
      const before = await bucketWorld("cloud", { command: FINISH_COMMAND, step: "prepared" });
      const early = await caught(emptyBuckets(before.session, before.environment, "a"));
      expect(early.code).toBe("PHASE_PRECONDITION");
      expect(early.message).toBe(
        "Shop (prod) still uses its buckets in the current Cloudflare account Old: OpsCrew empties them only once the finish has moved the app to the new account. Nothing was changed.",
      );
      expect(before.r2.runs).toEqual([]);

      const after = await bucketWorld("cloud", { command: ABORT, step: "adopted" });
      const late = await caught(emptyBuckets(after.session, after.environment, "b"));
      expect(late.code).toBe("PHASE_PRECONDITION");
      expect(late.message).toContain("uses its buckets in the new Cloudflare account New");
      expect(after.r2.runs).toEqual([]);
    });

    it("at an abort empties B's buckets without a check; A's are never read", async () => {
      const w = await bucketWorld("portainer", { command: ABORT });
      await firstCopies(w.session, w.environment);
      w.r2.runs.length = 0;
      expect(await emptyBuckets(w.session, w.environment, "b")).toBeUndefined();
      expect(verbs(w)).toEqual([
        `size b:${APP_BUCKET}`,
        `delete b:${APP_BUCKET}`,
        `size b:${BACKUPS_BUCKET}`,
        `delete b:${BACKUPS_BUCKET}`,
      ]);
      expect(w.r2.runs.map((run) => run.config).join("\n")).not.toContain(
        w.keys.a.storage.accessKeyId,
      );
      expect(objectsOf(w, w.fresh, APP_BUCKET)).toEqual({});
      expect(Object.keys(objectsOf(w, w.old, APP_BUCKET))).toEqual(["a.png", "b.png", "c.pdf"]);
      const deletions = w.handler.requests.filter((r) => r.allowDestroy === true);
      expect(deletions.map((r) => r.confirmPhrase)).toEqual([APP_BUCKET, BACKUPS_BUCKET]);
      expect(w.leaks()).toBe(false);
    });

    it("an abort before any copy skips B's empty buckets", async () => {
      const w = await bucketWorld("cloud", { command: ABORT });
      expect(await emptyBuckets(w.session, w.environment, "b")).toBeUndefined();
      expect(w.handler.requests).toEqual([]);
      expect(w.deps.reporter.text()).toContain(
        "The bucket shop-uploads in the new Cloudflare account New is empty.",
      );
    });

    it("a script empties one bucket per run, with --confirm and --approve", async () => {
      const w = await bucketWorld("cloud", { command: FINISH_COMMAND, step: "adopted" });
      await firstCopies(w.session, w.environment);
      const first = await emptyBuckets(asScript(w), w.environment, "a");
      const hash = first?.pendingPlanHash ?? "";
      expect(first?.next).toEqual([
        `Review the step above, then run \`${FINISH_COMMAND} --confirm ${APP_BUCKET} --approve ${hash}\` to empty it and continue.`,
      ]);
      expect((await readAppProgress(w.deps.paths)).pending).toMatchObject({
        action: "a-empty",
        environment: "prod",
        root: "storage",
      });
      expect(Object.keys(objectsOf(w, w.old, APP_BUCKET))).toHaveLength(3);
      const second = await emptyBuckets(asScript(w, hash), w.environment, "a");
      expect(objectsOf(w, w.old, APP_BUCKET)).toEqual({});
      expect(second?.next[0]).toContain(`--confirm ${BACKUPS_BUCKET} --approve`);
      expect((await readAppProgress(w.deps.paths)).pending).toMatchObject({ root: "backups" });
      const third = await emptyBuckets(asScript(w, second?.pendingPlanHash), w.environment, "a");
      expect(third).toBeUndefined();
      expect(objectsOf(w, w.old, BACKUPS_BUCKET)).toEqual({});
      expect((await readAppProgress(w.deps.paths)).pending).toBeUndefined();
    });

    it("a refused typed name deletes nothing", async () => {
      const w = await bucketWorld("cloud", { command: FINISH_COMMAND, step: "adopted" });
      await firstCopies(w.session, w.environment);
      w.answers.approve = (request) => !request.title.startsWith("Empty the bucket");
      const error = await caught(emptyBuckets(w.session, w.environment, "a"));
      expect(error.code).toBe("APPROVAL_REFUSED");
      expect(error.message).toBe(
        "The bucket shop-uploads in the current Cloudflare account Old was not emptied. Nothing was deleted.",
      );
      expect(w.r2.runs.some((run) => run.verb === "check" || run.verb === "delete")).toBe(false);
      expect(Object.keys(objectsOf(w, w.old, APP_BUCKET))).toHaveLength(3);
    });
  });
});

const ABORT = `${MOVE_COMMAND} --abort`;

/** Makes the window's sync fail, its output naming A's key. */
function syncFails(w: BucketWorld): void {
  w.r2.fail = (verb) =>
    verb === "sync"
      ? { exitCode: 1, stdout: "", stderr: `ERROR: denied for ${w.keys.a.storage.secretAccessKey}` }
      : undefined;
}
