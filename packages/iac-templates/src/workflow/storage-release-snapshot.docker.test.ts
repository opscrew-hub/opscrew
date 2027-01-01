// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell syntax, not JavaScript templates.
/**
 * A release's snapshot on a storage server without services (076, `sftp-links`, #778) on Docker,
 * with the real scripts: the deploy job's own step for that server, its `snapshot.sh` and the
 * rollback's script there. A release copies the files of the version it replaces; they change; a
 * rollback with the data puts each back as it was, and undoing that rollback brings the changed
 * ones back. A disk too full for a copy lets the release go on without one.
 *
 * It pulls busybox, so it runs only with OPSCREW_DOCKER_TESTS=1. Its containers remove themselves.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testContext } from "../__fixtures__/plans";
import { workflowWithScripts } from "./__fixtures__/deploy-scripts";
import { linksPlan } from "./__fixtures__/plans";
import {
  FAKE_DF,
  FAKE_FLOCK,
  FAKE_SSH,
  fakeBin,
  runSh,
  skipReason,
  write,
} from "./__fixtures__/sh";
import { ROLLBACK_APPROVAL_FILE } from "./snapshots";
import { serverRollbackCommands } from "./switch";

const reason = skipReason();
if (reason)
  console.warn(`[iac-templates] skipping a storage server's release on Docker: ${reason}`);

const hex = (digit: string) => digit.repeat(64);
const image = (digit: string) => `ghcr.io/acme/shop@sha256:${hex(digit)}`;
const [OLD, NEW, NEXT] = ["a", "b", "c"] as const;

describe.skipIf(reason !== undefined)(
  "a storage server's files across a release and a rollback",
  { timeout: 300_000 },
  () => {
    const plan = linksPlan();
    let work = "";
    const files = () => `${work}/mnt/files/${plan.app.name}/files`;
    const snapshot = (digit: string) => `${work}/mnt/files/.snapshots/${hex(digit)}`;

    beforeAll(() => {
      work = mkdtempSync(join(tmpdir(), "opscrew-storage-rollback-")).replaceAll("\\", "/");
      fakeBin(work, {
        crontab: ["#!/bin/sh", "exit 1"].join("\n"),
        df: FAKE_DF,
        flock: FAKE_FLOCK,
      });
      write(`${work}/mnt/files/.opscrew-volume`, `opscrew-volume 1 ${plan.app.name} files\n`);
      write(`${files()}/invoices/first of May.txt`, "as the old version left it");
      write(`${files()}/logo.txt`, "the logo");
    });
    afterAll(() => {
      if (work !== "") rmSync(work, { recursive: true, force: true });
    });

    /** The storage server's step of a deploy of `to` while `from` runs. */
    function release(from: string, to: string) {
      const { jobs } = parse(workflowWithScripts(plan, testContext()).content) as {
        jobs: { deploy: { steps: { name?: string; run?: string }[] } };
      };
      const step = jobs.deploy.steps.find(
        (s) => s.name === "Update snapshots on the storage server files",
      );
      writeFileSync(
        `${work}/step.sh`,
        `export PATH="$(cd "$WORK/bin" && pwd):$PATH"\n${FAKE_SSH}\n${step?.run}`,
      );
      const result = spawnSync("bash", [`${work}/step.sh`], {
        env: {
          ...process.env,
          WORK: work,
          HOST: "203.0.113.20",
          RUNNER_TEMP: `${work}/tmp`,
          IMAGE: image(to),
          MODE: "deploy",
          RUNNING: image(from),
        },
        encoding: "utf8",
      });
      return { status: result.status, output: `${result.stdout}${result.stderr}` };
    }

    /** The rollback's script on the storage server, with `args`. */
    const rollBack = (...args: string[]) =>
      runSh(
        serverRollbackCommands(plan, "files").map((line) =>
          line.replaceAll("/srv/", `${work}/srv/`).replaceAll("/mnt/", `${work}/mnt/`),
        ),
        args,
        { WORK: work },
      );

    it("puts the files back as they were when the version it goes back to stopped", () => {
      const released = release(OLD, NEW);
      expect(released.status, released.output).toBe(0);
      expect(JSON.parse(readFileSync(`${snapshot(OLD)}/about.json`, "utf8"))).toMatchObject({
        kind: "release",
        version: `sha256:${hex(OLD)}`,
        services: [{ name: "files", kind: "storage-files", files: 2 }],
      });

      write(`${files()}/invoices/first of May.txt`, "changed by the new version");
      write(`${files()}/added.txt`, "new");
      rmSync(`${files()}/logo.txt`);

      // What `opscrew rollback` leaves on the server once the user approved the restore.
      const expiry = Math.floor(Date.now() / 1000) + 1800;
      write(
        `${work}/srv/apps/${plan.app.name}/${ROLLBACK_APPROVAL_FILE}`,
        `${hex(OLD)} snapshot ${expiry}\n`,
      );
      const check = rollBack("check", image(OLD));
      expect(check.status, check.output).toBe(0);
      expect(check.stdout).toBe("snapshot");
      const change = rollBack("change", "snapshot", image(OLD), image(NEW));
      expect(change.status, change.output).toBe(0);
      const at = readFileSync(`${snapshot(OLD)}/taken`, "utf8").trim();
      expect(change.output).toContain(
        `OpsCrew restored the data on the server files from the snapshot taken ${at}.`,
      );
      expect(readFileSync(`${files()}/invoices/first of May.txt`, "utf8")).toBe(
        "as the old version left it",
      );
      expect(readFileSync(`${files()}/logo.txt`, "utf8")).toBe("the logo");
      expect(readdirSync(files()).sort()).toEqual(["invoices", "logo.txt"]);

      // The app didn't start on its old version: the rollback's own undo.
      const back = rollBack("back", image(OLD), image(NEW));
      expect(back.status, back.output).toBe(0);
      expect(readFileSync(`${files()}/invoices/first of May.txt`, "utf8")).toBe(
        "changed by the new version",
      );
      expect(readdirSync(files()).sort()).toEqual(["added.txt", "invoices"]);
    });

    it("lets a release go on without a copy when the disk is too full, and a rollback then refuses it", () => {
      write(`${work}/disk-full`, "");
      const released = release(NEXT, OLD);
      expect(released.status, released.output).toBe(0);
      expect(released.output).toContain("so OpsCrew takes no snapshot of the data there this time");
      expect(existsSync(snapshot(NEXT))).toBe(false);
      const expiry = Math.floor(Date.now() / 1000) + 1800;
      write(
        `${work}/srv/apps/${plan.app.name}/${ROLLBACK_APPROVAL_FILE}`,
        `${hex(NEXT)} snapshot ${expiry}\n`,
      );
      const check = rollBack("check", image(NEXT));
      expect(check.status).toBe(1);
      expect(check.output).toContain("is no longer complete on the server files");
    });
  },
);
