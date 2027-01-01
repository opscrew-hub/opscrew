import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RemoteExec } from "@opscrew/contracts";
import { sha256Hex } from "@opscrew/core";
import { IMAGES } from "@opscrew/iac-templates";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it, onTestFinished } from "vitest";
import { stringify } from "yaml";
import { testPlan } from "../testing";
import { pinDigest, type RebuildInput } from "./postgres-rebuild";
import { cutoverScript, resumeWriters } from "./postgres-rebuild-cutover";
import { releaseImage } from "./postgres-rebuild-host";
import { postgresSnapshotScripts } from "./postgres-rebuild-release";
import type { PendingPostgresRelease } from "./postgres-rebuild-stage";
import { postgresWindow } from "./postgres-rebuild-window";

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

describe("a rebuild that another release of OpsCrew goes on with (124)", () => {
  /** pgvector as 0.2.17 and earlier releases pinned it. */
  const EARLIER =
    "pgvector/pgvector:0.8.7-pg17-trixie@sha256:89947206f52eac3a9df9b663df7e76987cbdc623be6576b3a524953d568700d7";
  const hex = (of: string) => sha256Hex(of);
  const commit = "c".repeat(40);

  /** A database whose release was staged with `image`, and the script that takes it live. */
  async function staged(image: string) {
    const base = testPlan({ deployed: true });
    const rehearsal = hex("rehearsal");
    const plan = DeployPlanSchema.parse({
      ...base,
      services: base.services.map((each) =>
        each.kind === "postgres"
          ? { ...each, version: "17", options: { logins: "separate", extensions: ["vector"] } }
          : each,
      ),
      deployment: { ...base.deployment, postgresDataGenerations: { db: rehearsal } },
    });
    const service = plan.services.find(({ kind }) => kind === "postgres");
    if (service === undefined) throw new Error("The plan has no PostgreSQL.");
    const source: PendingPostgresRelease["source"] = {
      container: hex("db"),
      image: `sha256:${hex("image")}`,
      digests: [`postgres@${pinDigest(IMAGES.postgres.ref)}`],
      arch: "amd64",
      mounts: [],
      dataVersion: "17",
      serverVersionNum: 170012,
      encoding: "UTF8",
      collate: "en_US.utf8",
      ctype: "en_US.utf8",
      localeProvider: "c",
      collationVersion: "",
      roles: ["app", "app_owner", "app_runtime"],
      otherRoles: 0,
      otherDatabases: 0,
      postgresObjects: 0,
      templateObjects: 0,
      roleSettings: 0,
      tablespaces: 0,
      slots: 0,
      senders: 0,
      prepared: 0,
      subscriptions: 0,
      publications: 0,
      eventTriggers: 0,
      extensions: ["plpgsql"],
      databaseOwner: "app_owner",
      publicOwner: "app_owner",
      sizeBytes: 1000,
      freeBytes: 10_000_000_000,
      candidate: "present",
      dump: "present",
      clients: {},
    };
    const input: RebuildInput = {
      plan,
      environment: "prod",
      change: { service, recorded: [], planned: ["vector"] },
      facts: source,
    };
    const compose = stringify({ services: { db: { image, restart: "unless-stopped" } } });
    const snapshot = postgresSnapshotScripts(plan, "db", []);
    const pending: PendingPostgresRelease = {
      app: plan.app.name,
      environment: "prod",
      service: "db",
      branch: "main",
      stage: hex("stage"),
      rehearsal,
      archive: hex("archive"),
      sourceCompose: hex("compose"),
      targetCompose: hex(compose),
      targetPlan: hex("plan"),
      workflow: hex("workflow"),
      sourceWorkflow: hex("source workflow"),
      workflowChanges: [],
      snapshot: { source: hex(snapshot.source), target: hex(snapshot.target) },
      base: commit,
      source,
    };
    const remote: RemoteExec = {
      host: "198.51.100.10",
      run: async () => ({
        exitCode: 0,
        stdout: `app ${hex("app")} unless-stopped 0\ndb ${hex("db")} unless-stopped 0\nspace 90000000 1000\n`,
        stderr: "",
      }),
    };
    const release = { commit, image: releaseImage(compose, "db") };
    const window = await postgresWindow(remote, input, pending, release);
    return {
      window,
      script: cutoverScript(input, pending, window, compose, { record: hex("record") }),
    };
  }

  it("restores into, starts and checks the image of the staged release, not its own", async () => {
    for (const [image, other] of [
      [EARLIER, IMAGES.pgvector.ref],
      [IMAGES.pgvector.ref, EARLIER],
    ] as const) {
      const { script } = await staged(image);
      expect(script).not.toContain(other);
      // The restore, the control file, the image's presence, and the container before and after its start.
      expect(script.split(image)).toHaveLength(6);
    }
    expect((await staged(EARLIER)).window.hash).not.toBe(
      (await staged(IMAGES.pgvector.ref)).window.hash,
    );
  });

  it("stops before it touches anything when it doesn't know the staged image", async () => {
    await expect(
      staged(`pgvector/pgvector:1.0.1-pg17-trixie@sha256:${hex("newer")}`),
    ).rejects.toMatchObject({
      message: expect.stringContaining("doesn't know. Keep deploys paused."),
      hint: expect.stringContaining("the OpsCrew version that staged the release"),
    });
  });
});
