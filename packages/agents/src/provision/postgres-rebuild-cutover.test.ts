import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { resumeWriters } from "./postgres-rebuild-cutover";

describe.skipIf(process.platform === "win32")("resume_writers", () => {
  /** Runs it in an app's folder; what it asked Docker to start. */
  const started = (closed: boolean) => {
    const dir = mkdtempSync(join(process.env.OPSCREW_TEST_TMP ?? tmpdir(), "opscrew-writers-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    if (closed) writeFileSync(join(dir, ".maintenance"), "{}\n");
    const writers = ["app", "mailer", "db-pooler"].map((service) => ({
      service,
      id: `${service}-id`,
      policy: "unless-stopped" as const,
      retries: 0,
    }));
    const script = [
      "set -eu",
      'docker() { echo "$*" >> calls; }',
      ...resumeWriters(writers, ["app", "mailer"]),
      "resume_writers",
      "cat calls",
    ].join("\n");
    const { status, stdout } = spawnSync("sh", ["-c", script], { cwd: dir, encoding: "utf8" });
    expect(status).toBe(0);
    expect(stdout.match(/update --restart unless-stopped/g)).toHaveLength(3);
    return [...stdout.matchAll(/^start (.+)$/gm)].map(([, id]) => id);
  };

  it("starts what the cutover stopped", () => {
    expect(started(false)).toEqual(["app-id", "mailer-id", "db-pooler-id"]);
  });

  it("leaves the web and workers of an app closed since stopped (107)", () => {
    expect(started(true)).toEqual(["db-pooler-id"]);
  });
});
