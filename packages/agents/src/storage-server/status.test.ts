import type { DataVolumeFacts } from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { serverDiskCheckPaths } from "../check/host";
import { linksPlan } from "./__fixtures__/plans";
import {
  readStorageServerStatus,
  storageCheckPaths,
  storageHostDrift,
  storageServerSecurityChecks,
  storageServerStatusLines,
  storageVolumeDrift,
} from "./status";

const GIB = 1024 * 1024 * 1024;

function s3Plan(): DeployPlan {
  const base = linksPlan();
  return {
    ...base,
    servers: [
      {
        name: "files",
        target: {
          provider: "hetzner",
          mode: "vps-compose",
          location: "fsn1",
          serverType: "cx22",
          backups: false,
        },
        storage: {
          kind: "s3",
          hostname: "storage.shop.example.com",
          volumeGb: 50,
        },
      },
    ],
  };
}

function fakeRemote(handler: (cmd: string) => { exitCode: number; stdout: string }): RemoteExec {
  return {
    host: "203.0.113.20",
    run: async (cmd) => {
      const res = handler(cmd);
      return { exitCode: res.exitCode, stdout: res.stdout, stderr: "", timedOut: false };
    },
  };
}

describe("storage server status (T7615)", () => {
  it("reads volume facts + edge probe and formats the Storage server block", async () => {
    const plan = linksPlan();
    const remote = fakeRemote((cmd) => {
      if (cmd.includes("curl")) return { exitCode: 0, stdout: "403" };
      return { exitCode: 0, stdout: "" };
    });
    const status = await readStorageServerStatus(plan, remote, {
      inspectVolume: async (): Promise<DataVolumeFacts> => ({
        mounted: true,
        marker: "opscrew-volume 1 shop files",
        diskBytes: 50 * GIB,
        filesystemBytes: 50 * GIB,
        sizeBytes: 50 * GIB,
        usedBytes: 12.5 * GIB,
      }),
      lastSnapshot: "2026-12-11T03:00:00Z",
      lastDrill: "2026-12-10T04:00:00Z",
    });

    expect(status).toBeDefined();
    if (status === undefined) throw new Error("expected status");
    const lines = storageServerStatusLines(status);
    expect(lines).toEqual([
      "Storage server (files):",
      "  Kind: sftp-links",
      "  Hostname: storage.shop.example.com",
      "  Volume: 50 GB (13 GB used, 25%)",
      "  Mounted: yes",
      "  Marked: yes",
      "  Edge answering: yes",
      "  Last snapshot: 2026-12-11T03:00:00Z",
      "  Last drill: 2026-12-10T04:00:00Z",
    ]);
  });
});

describe("storage server drift (T7615)", () => {
  it("reports console size change, detached volume, and renamed volume from plan JSON", () => {
    const plan = s3Plan();
    const drifted = storageVolumeDrift(plan, {
      resource_changes: [
        {
          address: "module.volume_files.hcloud_volume.this",
          type: "hcloud_volume",
          change: {
            actions: ["update"],
            before: { size_gb: 80, name: "shop-files-renamed" },
            after: { size_gb: 50, name: "shop-files-volume" },
          },
        },
        {
          address: "module.volume_files.hcloud_volume_attachment.this",
          type: "hcloud_volume_attachment",
          change: { actions: ["create"], before: null, after: { server_id: 123 } },
        },
      ],
    });
    expect(drifted.map((d) => d.kind)).toEqual([
      "volume-size",
      "volume-renamed",
      "volume-detached",
    ]);
    expect(drifted[0]?.message).toContain("80 GB");
    expect(drifted[0]?.fix).toContain("volumeGb");
  });

  it("reports missing mount and missing/mismatched marker from host DataVolumeFacts", () => {
    const plan = s3Plan();
    const drift = storageHostDrift(plan, "files", {
      mounted: false,
      marker: null,
      diskBytes: null,
      filesystemBytes: null,
      sizeBytes: null,
      usedBytes: null,
    });
    expect(drift.map((d) => d.kind)).toEqual(["volume-unmounted", "volume-marker"]);

    const clean = storageHostDrift(plan, "files", {
      mounted: true,
      marker: "opscrew-volume 1 shop files",
      diskBytes: 50 * GIB,
      filesystemBytes: 50 * GIB,
      sizeBytes: 50 * GIB,
      usedBytes: 1 * GIB,
    });
    expect(clean).toEqual([]);
  });
});

describe("storage server security checks (T7615)", () => {
  it("checks 403 without a link and sshd -T drop-in values for sftp-links (pass and fail)", async () => {
    const plan = linksPlan();
    const okRemote = fakeRemote((cmd) => {
      if (cmd.includes("curl")) return { exitCode: 0, stdout: "403" };
      if (cmd.includes("sshd -T")) {
        return {
          exitCode: 0,
          stdout: [
            "chrootdirectory /mnt/files/shop",
            "forcecommand internal-sftp -d /files -u 0027",
            "authorizedkeysfile /etc/ssh/opscrew-storage/authorized_keys",
          ].join("\n"),
        };
      }
      return { exitCode: 0, stdout: "" };
    });
    const ok = await storageServerSecurityChecks(plan, "files", okRemote);
    expect(ok.map((c) => [c.id, c.status])).toEqual([
      ["storage-files-unsigned-403", "pass"],
      ["storage-files-sftp-dropin", "pass"],
    ]);

    const badRemote = fakeRemote((cmd) => {
      if (cmd.includes("curl")) return { exitCode: 0, stdout: "200" };
      if (cmd.includes("sshd -T")) {
        return {
          exitCode: 0,
          stdout:
            "chrootdirectory none\nforcecommand none\nauthorizedkeysfile .ssh/authorized_keys\n",
        };
      }
      return { exitCode: 0, stdout: "" };
    });
    const bad = await storageServerSecurityChecks(plan, "files", badRemote);
    expect(bad.map((c) => [c.id, c.status])).toEqual([
      ["storage-files-unsigned-403", "fail"],
      ["storage-files-sftp-dropin", "fail"],
    ]);
    expect(bad[0]?.message).toContain("opscrew provision");
    expect(bad[1]?.message).toContain("opscrew provision");
  });

  it("checks that Garage admin port 3903 is not listening for s3 (pass and fail)", async () => {
    const plan = s3Plan();
    const closed = await storageServerSecurityChecks(
      plan,
      "files",
      fakeRemote(() => ({ exitCode: 0, stdout: "LISTEN 0 128 0.0.0.0:443 0.0.0.0:*\n" })),
    );
    expect(closed.map((c) => [c.id, c.status])).toEqual([
      ["storage-files-garage-admin-closed", "pass"],
    ]);

    const open = await storageServerSecurityChecks(
      plan,
      "files",
      fakeRemote(() => ({ exitCode: 0, stdout: "LISTEN 0 128 127.0.0.1:3903 0.0.0.0:*\n" })),
    );
    expect(open.map((c) => [c.id, c.status])).toEqual([
      ["storage-files-garage-admin-closed", "fail"],
    ]);
    expect(open[0]?.message).toContain("[admin]");
  });
});

describe("scheduled check disk paths (T7615)", () => {
  it("covers the storage folder's file system on storage servers only", () => {
    expect(storageCheckPaths(linksPlan(), "files")).toEqual(["/mnt/files"]);
    expect(serverDiskCheckPaths(linksPlan(), "files")).toEqual(["/", "/mnt/files"]);
    expect(serverDiskCheckPaths(s3Plan(), "files")).toEqual(["/", "/srv/storage"]);
    expect(serverDiskCheckPaths(s3Plan(), "app")).toEqual(["/"]);
  });
});
