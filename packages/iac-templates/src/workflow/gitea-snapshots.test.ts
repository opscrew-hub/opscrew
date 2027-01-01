import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DeployPlanSchema, readArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { drillPlan, drillProject } from "../drill";
import { GITEA_PROJECT } from "../gitea";
import { shWorks } from "./__fixtures__/sh";
import { partRestore, restoreFunctions, snapshotFunctions, snapshotParts } from "./snapshots";

const PLAN_FIXTURE = path.resolve(
  import.meta.dirname,
  "../../../plan-schema/src/__fixtures__/plan.yaml",
);

async function planWithGitea(database: "sqlite" | "postgres") {
  const base = await readArtifact("plan", PLAN_FIXTURE);
  return DeployPlanSchema.parse({
    ...base,
    gitea: {
      enabled: true,
      version: "28.4.0",
      hostname: "git.example.com",
      database,
      adminEmail: "admin@example.com",
    },
  });
}

describe("self-hosted Gitea snapshots & restore drills", () => {
  it("includes gitea tar part in SQLite mode and renders stop-only take/restore + isolated drill commands", async () => {
    const plan = await planWithGitea("sqlite");
    const parts = snapshotParts(plan);
    const giteaPart = parts.find((p) => p.name === "gitea");
    if (giteaPart === undefined) throw new Error("expected gitea snapshot part");
    expect(giteaPart.kind).toBe("gitea");
    expect(giteaPart.file).toBe("gitea.tar");
    expect(giteaPart.online).toBe(false);
    expect(parts.find((p) => p.name === "gitea-db")).toBeUndefined();

    const restore = partRestore(giteaPart);
    expect(restore.stop).toBe(true);
    expect(restore.put?.("-")).toContain("/var/lib/gitea /etc/gitea");

    const script = snapshotFunctions(plan, "app", "/srv/apps/app").join("\n");
    expect(script).toContain(`docker compose -p ${GITEA_PROJECT} stop -t 120 gitea`);
    expect(script).toContain(`${GITEA_PROJECT}_gitea_data:/var/lib/gitea:ro`);
    expect(script).toContain(`${GITEA_PROJECT}_gitea_config:/etc/gitea:ro`);

    const drill = drillPlan(plan, { id: "20261128T090000Z", parts: ["gitea"] });
    expect(drill.app.name).toBe(`${plan.app.name}-drill`);
    const drillScript = restoreFunctions(
      plan,
      "app",
      "/srv/apps/app",
      drillProject(plan, "20261128T090000Z"),
    ).join("\n");
    expect(drillScript).toContain(`${plan.app.name}-drill_gitea_data:/var/lib/gitea`);
    expect(drillScript).toContain("--network none");
    expect(drillScript).toContain("/api/healthz");
    expect(drillScript).not.toContain(`docker compose -p ${GITEA_PROJECT} stop`);
  });

  it("includes both gitea tar and consistent stop-only gitea-db pg_dump in PostgreSQL mode with throwaway drill health probe", async () => {
    const plan = await planWithGitea("postgres");
    const parts = snapshotParts(plan);
    const giteaDb = parts.find((p) => p.name === "gitea-db");
    if (giteaDb === undefined) throw new Error("expected gitea-db snapshot part");
    expect(giteaDb.kind).toBe("gitea-db");
    expect(giteaDb.file).toBe("gitea-db.dump");
    expect(giteaDb.online).toBe(false);
    expect(partRestore(giteaDb).stop).toBe(true);

    const script = snapshotFunctions(plan, "app", "/srv/apps/app").join("\n");
    expect(script).toContain("pg_dump -U gitea -Fc gitea");
    expect(script).toContain("pg_restore -U gitea -d gitea");
    expect(script).toContain(`docker compose -p ${GITEA_PROJECT} stop -t 120 gitea`);

    const drill = drillPlan(plan, { id: "20261128T090000Z", parts: ["gitea", "gitea-db"] });
    expect(drill.app.name).toBe(`${plan.app.name}-drill`);
    const drillScript = restoreFunctions(
      plan,
      "app",
      "/srv/apps/app",
      drillProject(plan, "20261128T090000Z"),
    ).join("\n");
    expect(drillScript).toContain("docker network create --internal");
    expect(drillScript).toContain("pg_restore -U gitea -d gitea");
    expect(drillScript).toContain("/api/healthz");
    expect(drillScript).not.toContain(`docker compose -p ${GITEA_PROJECT} stop`);
  });
});

describe.skipIf(!shWorks())("Gitea, stopped for its copy (#786)", () => {
  /** `take` in the shell with the plan's functions, against a fake Docker; Gitea runs at first. */
  async function copying(take: string, env: Record<string, string>) {
    const plan = await planWithGitea("postgres");
    const root = mkdtempSync(path.join(tmpdir(), "opscrew-gitea-copy-"));
    try {
      const result = spawnSync("sh", ["-s"], {
        cwd: root,
        encoding: "utf8",
        env: { ...process.env, ...env },
        input: [
          ...snapshotFunctions(plan, "app", "/srv/apps/shop"),
          "docker() {",
          '  case "$*" in',
          '    *" stop -t 120 gitea") rm -f running ;;',
          '    *" start gitea")',
          "      ls .snapshots/*/gitea* >> at-start 2> /dev/null",
          '      [ -z "${START_FAIL:-}" ] || return 1',
          "      : > running ;;",
          '    *" ps -q gitea-db") echo c ;;',
          '    *"-cf - "* | *pg_dump*)',
          "      echo half",
          '      if [ -n "${CANCEL:-}" ]; then kill -s TERM "$$"; fi',
          "      : > full",
          "      return 1 ;;",
          "  esac",
          "}",
          "df() { echo; if [ -e full ]; then echo d 9000000 0 0; else echo d 9000000 0 9000000; fi; }",
          ": > running",
          take,
        ].join("\n"),
      });
      const list = path.join(root, "at-start");
      return {
        status: result.status,
        output: result.stderr,
        runs: existsSync(path.join(root, "running")),
        atStart: existsSync(list) ? readFileSync(list, "utf8") : undefined,
      };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  it.each(["gitea", "gitea-db"])(
    "starts again once the unfinished copy is gone, or the snapshot fails: %s",
    async (part) => {
      const take = `snapshot_take 20261128T090000Z manual "" ${part}`;
      // Too full, which a deploy may go on with: Gitea runs.
      const full = await copying(take, {});
      expect(full).toMatchObject({ status: 2, runs: true, atStart: "" });
      const down = await copying(take, { START_FAIL: "1" });
      expect(down).toMatchObject({ status: 1, runs: false });
      expect(down.output).toContain(
        `gitea did not start again after its copy. Its output is in /srv/apps/shop/.snapshots/snapshot.log; start it with docker compose -p ${GITEA_PROJECT} start gitea.`,
      );
      // A cancelled run.
      const cut = await copying(`mkdir -p .snapshots/v; part_take ${part} v`, { CANCEL: "1" });
      expect(cut).toMatchObject({ status: 143, runs: true, atStart: "" });
    },
  );
});
