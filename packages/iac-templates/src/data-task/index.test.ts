import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { IMAGES } from "../pins";
import { fakeBin, shWorks } from "../workflow/__fixtures__/sh";
import { DATA_TASK_MARK, dataTask } from "./index";

const ENGINES = ["postgres", "mysql", "mongodb"] as const;

describe("dataTask", () => {
  it("runs the catalog's own images, by digest", () => {
    for (const engine of ENGINES) {
      const { image, transferImage } = dataTask(engine);
      const repo = engine === "mongodb" ? "mongo" : engine;
      expect(image).toBe(`docker.io/library/${repo}@${IMAGES[engine].ref.split("@")[1]}`);
      expect(transferImage).toBe(`docker.io/rclone/rclone@${IMAGES.rclone.ref.split("@")[1]}`);
    }
  });

  it("is small enough for every cloud's task definition, and plain ASCII", () => {
    const tasks = [
      ...ENGINES.map((engine) => dataTask(engine)),
      dataTask("postgres", { roles: true }),
    ];
    for (const { script, transferScript } of tasks) {
      // Amazon's is 64 KB as a whole; a line break or a quote takes two characters there.
      // Only Amazon runs the one with two logins, and its program is the longer one.
      const most = script.includes("apply_adr0037_grants") ? 48_000 : 32_000;
      expect(JSON.stringify(script).length).toBeLessThan(most);
      expect(`${script}${transferScript}`).toMatch(/^[\n -~]*$/);
    }
  });

  it.skipIf(!shWorks())("is a script that any sh reads", () => {
    const tasks = [
      ...ENGINES.map((engine) => dataTask(engine)),
      dataTask("postgres", { roles: true }),
    ];
    for (const { script, transferScript } of tasks) {
      for (const input of [script, transferScript]) {
        const { status, stderr } = spawnSync("sh", ["-n"], { input, encoding: "utf8" });
        expect(stderr).toBe("");
        expect(status).toBe(0);
      }
    }
  });

  it("enforces SCRAM-SHA-256 verifiers (no log_statement / no plaintext SQL), guards ownership locks, and reassigns routines/aggregates/types/domains (B2, B3, B1-R2, B2-R2)", () => {
    const { script } = dataTask("postgres", { roles: true });
    expect(script).not.toContain("log_statement");
    expect(script).toContain("'SCRAM-SHA-256$'*");
    expect(script).toContain('apply_adr0037_grants "$new"');
    expect(script).toContain("SET LOCAL lock_timeout = '15s';");
    expect(script).toContain("n.nspowner NOT IN ('app_owner'::regrole, 'app_runtime'::regrole)");
    expect(script).toContain("d.classid = 'pg_namespace'::regclass");
    expect(script).toContain("c.relowner NOT IN ('app_owner'::regrole, 'app_runtime'::regrole)");
    expect(script).toContain("ALTER TABLE %I.%I OWNER TO app_owner");
    expect(script).toContain("ALTER SEQUENCE %I.%I OWNER TO app_owner");
    expect(script).toContain(
      "SELECT format('ALTER ROUTINE %s OWNER TO app_owner', p.oid::regprocedure)",
    );
    expect(script).toContain("p.prokind IN ('f', 'p', 'w', 'a')");
    expect(script).toContain("p.proowner NOT IN ('app_owner'::regrole, 'app_runtime'::regrole)");
    expect(script).toContain("CASE WHEN t.typtype = 'd' THEN 'DOMAIN' ELSE 'TYPE' END");
    expect(script).toContain("t.typowner NOT IN ('app_owner'::regrole, 'app_runtime'::regrole)");
    expect(script).toContain("c.relkind = 'c'");
    expect(script).toContain(
      "GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA %I TO app_runtime",
    );
  });
});

describe.skipIf(!shWorks())("the transfer script", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "opscrew-data-task-")).replaceAll("\\", "/");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const run = (step: string, job: string, rclone: string, file = "a.dump") => {
    fakeBin(dir, { rclone: `#!/bin/sh\n${rclone}` });
    const { status, stdout } = spawnSync(
      "sh",
      [
        "-c",
        'PATH="$(cd "$WORK/bin" && pwd):$PATH"; export PATH; exec sh -c "$SCRIPT" - "$1"',
        "-",
        step,
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          WORK: dir,
          SCRIPT: dataTask("postgres").transferScript,
          DATA_JOB: job,
          DATA_FILE: file,
          DATA_DIR: "data",
          DATA_REMOTE: "bucket:name/dumps",
        },
      },
    );
    return { status, stdout: stdout.trim() };
  };

  it("brings a load's file and takes a dump's, and does nothing for another job", () => {
    const says = 'echo "$*" >> "$WORK/calls"; cat "$WORK/calls" >&2; echo AccessDenied; exit 1';
    const failed = (job: string) =>
      `${DATA_TASK_MARK} failed job=${job} step=bucket reason=bucket app=${job === "dump" ? "in" : "unknown"} answer=AccessDenied`;
    expect(run("fetch", "load", says)).toEqual({ status: 1, stdout: failed("load") });
    expect(run("store", "dump", says)).toEqual({ status: 1, stdout: failed("dump") });
    expect(run("store", "load", says)).toEqual({ status: 0, stdout: "" });
    expect(run("fetch", "check", says)).toEqual({ status: 0, stdout: "" });
    const sent =
      'case "$*" in "copyto --retries 3 bucket:name/dumps/a.dump data/a.dump") ;; *) exit 1 ;; esac';
    expect(run("fetch", "load", sent)).toEqual({ status: 0, stdout: "" });
    expect(run("fetch", "load", "exit 0", "../a").status).toBe(1);
  });
});
