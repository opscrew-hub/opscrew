import { spawnSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { signLink } from "@opscrew/server-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { splitPlan } from "../workflow/__fixtures__/plans";
import { fakeBin, shWorks, write } from "../workflow/__fixtures__/sh";
import { snapshotScript } from "../workflow/snapshot-script";
import { DRILL_APPROVAL_FILE, DRILL_RECORD_PREFIX, drillApprovalLine } from "./record";
import {
  renderStorageDrill,
  storageDrillCommand,
  storageDrillName,
  storageDrillPartName,
} from "./storage";

function storagePlan(kind: "sftp-links" | "s3") {
  const split = splitPlan();
  const baseServices = split.services.filter((s) => s.server !== "data");
  return DeployPlanSchema.parse({
    ...split,
    services:
      kind === "s3"
        ? [
            ...baseServices,
            {
              name: "garage",
              kind: "garage",
              enabled: true,
              server: "data",
              version: "1.0.1",
              memoryMb: 64,
              reason: "private files",
              licence: "AGPL-3.0",
            },
          ]
        : baseServices,
    storage:
      kind === "s3"
        ? {
            ...split.storage,
            objectStorage: {
              provider: "garage",
              bucket: "private-files",
              region: "garage",
              expected: { storageGb: 10, egressGbPerMonth: 10 },
              price: { monthly: 0, currency: "EUR", source: "included", checkedOn: "2026-12-13" },
            },
          }
        : split.storage,
    servers: [
      {
        name: "data",
        target: { provider: "own", mode: "vps-compose", arch: "amd64" },
        storage: {
          kind,
          hostname: "files.example.com",
          dir: "/srv/storage",
        },
      },
      ...(split.servers ?? []).filter((s) => s.name !== "data"),
    ],
  });
}

describe("storage server restore drill templates (076, T7618)", () => {
  it("renders sftp-links drill Compose on an internal network with no published ports", () => {
    const plan = storagePlan("sftp-links");
    const server = plan.servers?.find((s) => s.name === "data");
    if (server?.storage === undefined) throw new Error("missing storage server");
    const files = renderStorageDrill(
      plan,
      { ...server, storage: server.storage },
      "20261213T030000Z",
    );
    const compose = files.find((f) => f.path === "compose.yaml")?.content ?? "";
    const parsed = parse(compose) as {
      name: string;
      services: Record<string, { ports?: unknown; networks?: string[] }>;
      networks: Record<string, { internal?: boolean }>;
    };
    expect(parsed.name).toBe(storageDrillName(plan.app.name));
    expect(parsed.networks.drill?.internal).toBe(true);
    expect(parsed.services.caddy?.ports).toBeUndefined();
    expect(parsed.services.verifier?.ports).toBeUndefined();
    expect(files.some((f) => f.path === "Caddyfile")).toBe(true);
    expect(files.some((f) => f.path === "verifier.mjs")).toBe(true);
    expect(storageDrillPartName(plan, "data")).toBe("data");
  });

  it("renders s3 drill Compose with throwaway Garage on an internal network and no admin API", () => {
    const plan = storagePlan("s3");
    const server = plan.servers?.find((s) => s.name === "data");
    if (server?.storage === undefined) throw new Error("missing storage server");
    const files = renderStorageDrill(
      plan,
      { ...server, storage: server.storage },
      "20261213T030000Z",
    );
    const compose = files.find((f) => f.path === "compose.yaml")?.content ?? "";
    const toml = files.find((f) => f.path === "garage.toml")?.content ?? "";
    const parsed = parse(compose) as {
      name: string;
      services: Record<string, { ports?: unknown; volumes?: string[] }>;
      networks: Record<string, { internal?: boolean }>;
    };
    expect(parsed.name).toBe(storageDrillName(plan.app.name));
    expect(parsed.networks.drill?.internal).toBe(true);
    expect(parsed.services.garage?.ports).toBeUndefined();
    expect(parsed.services.garage?.volumes).toContain("./garage/var/lib/garage:/var/lib/garage");
    expect(toml).toContain('db_engine = "sqlite"');
    expect(toml).not.toContain("[admin]");
    expect(storageDrillPartName(plan, "data")).toBe("garage");
    const cmd = storageDrillCommand(plan, "data").join("\n");
    expect(cmd).toContain("/garage.tar");
    expect(cmd).not.toContain(".tar.gz");
  });

  it("sftp-links signed drill URL format matches signLink (B2)", () => {
    const plan = storagePlan("sftp-links");
    const cmd = storageDrillCommand(plan, "data").join("\n");
    expect(cmd).toContain("OPSCREW-STORAGE-1");
    expect(cmd).toContain("?exp=");
    expect(cmd).toContain("&kid=k1&sig=");
    const secretHex = "a".repeat(64);
    const exp = 1765595100;
    const filePath = "/nested/hello world.txt";
    const enc = `/${filePath
      .slice(1)
      .split("/")
      .map((s) =>
        encodeURIComponent(s).replace(
          /[!'()*]/g,
          (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
        ),
      )
      .join("/")}`;
    const sig = createHmac("sha256", Buffer.from(secretHex, "hex"))
      .update(["OPSCREW-STORAGE-1", "GET", enc, String(exp)].join("\n"), "utf8")
      .digest("hex");
    expect(`${enc}?exp=${exp}&kid=k1&sig=${sig}`).toBe(
      signLink({ path: enc, exp, kid: "k1", secret: secretHex }),
    );
  });

  describe.runIf(shWorks())("real-shell bounds and space check (FR-7632)", () => {
    let work = "";
    beforeEach(() => {
      work = mkdtempSync(join(tmpdir(), "opscrew-storage-drill-"));
    });
    afterEach(() => {
      rmSync(work, { recursive: true, force: true });
    });

    it("passes sh -n for both sftp-links and s3 storage server snapshot scripts", () => {
      for (const kind of ["sftp-links", "s3"] as const) {
        const plan = storagePlan(kind);
        const script = snapshotScript(plan, "data").join("\n");
        expect(script).toContain("snapshot_cmd_drill");
        expect(storageDrillCommand(plan, "data").length).toBeGreaterThan(10);
        const file = join(work, `${kind}.sh`);
        write(file, `${script}\n`);
        const res = spawnSync("sh", ["-n", file], { encoding: "utf8" });
        expect(res.status, res.stderr).toBe(0);
      }
    });

    it("skips when free space on the storage volume is less than archive size + 1 GiB (FR-7632)", () => {
      const plan = storagePlan("sftp-links");
      const posixWork = work.replaceAll("\\", "/");
      const storageRoot = `${posixWork}/srv/storage`;
      const snapId = "20261213T030000Z";
      const archiveContent = "fake-tar-bytes";
      const sha = createHash("sha256").update(archiveContent).digest("hex");
      write(`${work}/srv/storage/.opscrew-volume`, `opscrew-volume 1 ${plan.app.name} data\n`);
      write(`${work}/srv/storage/.snapshots/${snapId}/storage-files.tar`, archiveContent);
      write(
        `${work}/srv/storage/.snapshots/${snapId}/about.json`,
        `${JSON.stringify({ id: snapId, kind: "scheduled", services: [{ name: "data", file: "storage-files.tar", files: 0, bytes: 0, sha256: sha }] })}\n`,
      );
      write(`${work}/srv/storage/.snapshots/${snapId}/taken`, "1765594800\n");
      const appFolder = `${work}/srv/apps/${plan.app.name}`;
      write(
        `${appFolder}/${DRILL_APPROVAL_FILE}`,
        `${drillApprovalLine({ id: snapId, action: "drill", expiresAt: 9999999999, only: "data" })}\n`,
      );
      const script = snapshotScript(plan, "data")
        .join("\n")
        .replaceAll("/srv/storage", storageRoot);
      const scriptPath = `${appFolder}/snapshot.sh`;
      write(scriptPath, `${script}\n`);
      fakeBin(work, {
        flock: "#!/bin/sh\nexit 0\n",
        du: '#!/bin/sh\necho "200000\t$2"\n',
        df: '#!/bin/sh\necho "Filesystem 1024-blocks Used Available Capacity Mounted"\necho "/dev/sdb 2000000 1500000 500000 75% /srv/storage"\n',
        docker: "#!/bin/sh\nexit 0\n",
      });
      const res = spawnSync("sh", [scriptPath, "drill", snapId, "--only", "data"], {
        env: {
          ...process.env,
          PATH: `${work}/bin:${process.env.PATH ?? ""}`,
          OPSCREW_APPS_DIR: `${posixWork}/srv/apps`,
        },
        encoding: "utf8",
      });
      const out = `${res.stdout ?? ""}${res.stderr ?? ""}`;
      expect(res.status, out).toBe(0);
      expect(out).toContain(
        "needs 1248576 KiB free (the archive plus 1 GiB) for the drill, but only 500000 KiB is free.",
      );
      expect(out).toContain(`${DRILL_RECORD_PREFIX}`);
      expect(out).toContain("skipped");
      expect(out).toContain("reason=disk");
      const logText = readFileSync(`${work}/srv/storage/.snapshots/drills.log`, "utf8");
      expect(logText).toContain("skipped");
      expect(logText).toContain("reason=disk");
    });

    it("refuses without .opscrew-volume marker (SC-7603), refuses --keep (L4), and supports approved --remove (B1, L1)", () => {
      const plan = storagePlan("sftp-links");
      const posixWork = work.replaceAll("\\", "/");
      const storageRoot = `${posixWork}/srv/storage`;
      const appFolder = `${work}/srv/apps/${plan.app.name}`;
      const script = snapshotScript(plan, "data")
        .join("\n")
        .replaceAll("/srv/storage", storageRoot);
      const scriptPath = `${appFolder}/snapshot.sh`;
      write(scriptPath, `${script}\n`);
      fakeBin(work, {
        flock: "#!/bin/sh\nexit 0\n",
        docker: "#!/bin/sh\nexit 0\n",
      });
      const env = {
        ...process.env,
        PATH: `${work}/bin:${process.env.PATH ?? ""}`,
        OPSCREW_APPS_DIR: `${posixWork}/srv/apps`,
      };

      // Without .opscrew-volume marker: refuses before creating drills.log.
      const unmounted = spawnSync("sh", [scriptPath, "drill", "scheduled"], {
        env,
        encoding: "utf8",
      });
      expect(unmounted.status).toBe(1);
      expect(existsSync(`${work}/srv/storage/.snapshots/drills.log`)).toBe(false);

      // Write marker, test --keep refusal.
      write(`${work}/srv/storage/.opscrew-volume`, `opscrew-volume 1 ${plan.app.name} data\n`);
      const keepRes = spawnSync("sh", [scriptPath, "drill", "--keep"], { env, encoding: "utf8" });
      expect(keepRes.status).toBe(1);

      // Approved --remove removes leftover <root>/.drill and prints `drill-removal removed`.
      write(`${work}/srv/storage/.drill/20261213T030000Z/leftover`, "x\n");
      write(
        `${appFolder}/${DRILL_APPROVAL_FILE}`,
        `${drillApprovalLine({ action: "remove", expiresAt: 9999999999 })}\n`,
      );
      const rmRes = spawnSync("sh", [scriptPath, "drill", "--remove"], { env, encoding: "utf8" });
      expect(rmRes.status, `${rmRes.stdout}${rmRes.stderr}`).toBe(0);
      expect(rmRes.stdout).toContain("drill-removal removed");
      expect(existsSync(`${work}/srv/storage/.drill`)).toBe(false);
    });
  });
});
