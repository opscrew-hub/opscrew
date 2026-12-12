import type { DataVolumeFacts, HostPlan, StorageFacts } from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { sha256Hex } from "@opscrew/core";
import { type DeployPlan, networkMemberAddress } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import {
  provisionedStorage,
  readStorageServers,
  requireStorageKept,
} from "../design/storage-server";
import type { ExtraOwnServerRun } from "../provision/own";
import { updateServerAddresses } from "../shared";
import { createTestPhaseDeps } from "../testing/deps";
import { FILES_KNOWN_HOSTS, linksPlan } from "./__fixtures__/plans";
import { LINK_KEYS_FILE, linkKeysText } from "./keys-file";
import {
  recordAppliedStorageServer,
  refuseVolumeShrink,
  setOwnStorageServerAddress,
  storageServerHostPlans,
  storageVolumeOutput,
} from "./provision";
import { ensureStorageValues } from "./values";

const GIB = 1024 * 1024 * 1024;
const KNOWN_HOSTS = FILES_KNOWN_HOSTS;

function storagePlan(
  overrides: {
    kind?: "sftp-links" | "s3";
    own?: boolean;
    dnsProvider?: "cloudflare" | "none";
    volumeGb?: number;
  } = {},
): DeployPlan {
  const kind = overrides.kind ?? "sftp-links";
  const own = overrides.own ?? false;
  const volumeGb = overrides.volumeGb ?? 50;
  const base = linksPlan();
  const storage = own
    ? {
        kind,
        hostname: "storage.example.com",
        dir: "/srv/storage",
        mount: true,
      }
    : {
        kind,
        hostname: "storage.example.com",
        volumeGb,
      };
  const target = own
    ? { provider: "own" as const, mode: "vps-compose" as const, arch: "amd64" as const }
    : {
        provider: "hetzner" as const,
        mode: "vps-compose" as const,
        location: "fsn1",
        serverType: "cx22",
        backups: false,
      };
  return {
    ...base,
    dns: { ...base.dns, provider: overrides.dnsProvider ?? "cloudflare" },
    servers: [{ name: "files", target, storage }],
    services:
      kind === "s3"
        ? [
            {
              name: "garage",
              kind: "garage",
              version: "2.3.0",
              enabled: true,
              memoryMb: 256,
              reason: "object storage",
              licence: "AGPL-3.0",
              options: {},
              server: "files",
            },
          ]
        : [],
  };
}

function fakeRemote(
  onRun?: (cmd: string, input?: string) => { exitCode: number; stdout: string },
): RemoteExec {
  return {
    host: "203.0.113.40",
    run: async (command, options) => {
      const res = onRun?.(command, options?.input) ?? { exitCode: 0, stdout: "" };
      return { exitCode: res.exitCode, stdout: res.stdout, stderr: "", timedOut: false };
    },
  };
}

function storageFacts(overrides: Partial<StorageFacts> = {}): StorageFacts {
  return {
    owner: null,
    user: false,
    edge: false,
    group: { gid: 987, exists: false },
    deploy: { uid: 1001, gid: 1001 },
    allowUsers: [],
    allowGroups: [],
    ...overrides,
  };
}

function volumeFacts(overrides: Partial<DataVolumeFacts> = {}): DataVolumeFacts {
  return {
    mounted: false,
    marker: null,
    diskBytes: null,
    filesystemBytes: null,
    sizeBytes: null,
    usedBytes: null,
    ...overrides,
  };
}

function fakeOwnRun(remote: RemoteExec, appliedPlans: HostPlan[]): ExtraOwnServerRun {
  return {
    name: "files",
    session: {
      remote,
      connection: {
        host: "203.0.113.40",
        port: 22,
        user: "root",
        agent: false,
        hostKey: KNOWN_HOSTS,
      },
    } as unknown as ExtraOwnServerRun["session"],
    facts: {
      os: { id: "ubuntu", version: "24.04" },
      arch: "amd64",
      memoryMb: 4096,
      diskFreeGb: 40,
      sshd: {
        port: 22,
        passwordAuth: false,
        rootLogin: "prohibit-password",
        permitEmptyPasswords: false,
      },
      ufw: { installed: true, active: true, rules: [] },
      docker: { installed: true, compose: true, running: true },
      deployUser: { exists: true, inDockerGroup: true, authorizedKeys: [] },
      apps: [],
      edge: { exists: false, running: false },
    } as unknown as ExtraOwnServerRun["facts"],
    host: {
      inspect: async () => ({ listeners: [], apps: [], sshd: { ports: [22] } }) as never,
      apply: async (_r, hostPlan) => {
        appliedPlans.push(hostPlan);
        return { applied: hostPlan.steps.map((s) => s.id), skipped: [] };
      },
    },
    verifyLogin: async () => true,
  };
}

describe("storage-server provision helpers (T7612)", () => {
  it("parses storage_volume outputs cleanly", () => {
    expect(storageVolumeOutput({})).toBeUndefined();
    expect(
      storageVolumeOutput({
        storage_volume: { volume_id: "vol-1", device_path: "/dev/sdb", size_gb: 50 },
      }),
    ).toEqual({ volumeId: "vol-1", devicePath: "/dev/sdb", sizeGb: 50 });
  });

  it("refuses an infrastructure plan that shrinks size_gb on any module.volume_* resource and fails closed on unreadable planJson", () => {
    expect(() =>
      refuseVolumeShrink({
        planJson: {
          resource_changes: [
            {
              address: "module.volume_files.hcloud_volume.this",
              change: { actions: ["update"], before: { size_gb: 80 }, after: { size_gb: 50 } },
            },
          ],
        },
      }),
    ).toThrow(/shrink server files's volume from 80 GB to 50 GB/i);

    try {
      refuseVolumeShrink({
        planJson: {
          resource_changes: [
            {
              address: "module.volume_files.hcloud_volume.this",
              change: { actions: ["update"], before: { size_gb: 80 }, after: { size_gb: 50 } },
            },
          ],
        },
      });
    } catch (err) {
      expect((err as { hint?: string }).hint).toMatch(/raise `volumeGb` to at least 80/i);
    }

    // Fails closed when planJson cannot be parsed (L2).
    expect(() =>
      refuseVolumeShrink({
        planJson: { resource_changes: "not-an-array" },
      }),
    ).toThrow(
      /couldn't read the infrastructure plan's changes to check the storage volume's size/i,
    );

    // Growing is allowed.
    expect(() =>
      refuseVolumeShrink({
        planJson: {
          resource_changes: [
            {
              address: "module.volume_files.hcloud_volume.this",
              change: { actions: ["update"], before: { size_gb: 50 }, after: { size_gb: 80 } },
            },
          ],
        },
      }),
    ).not.toThrow();
  });

  it("passes an own storage server's recorded IPv4 and IPv6 to the engine for Cloudflare DNS, and refuses when only a hostname is recorded", async () => {
    const deps = await createTestPhaseDeps();
    const plan = storagePlan({ own: true, dnsProvider: "cloudflare" });

    // Refuses before rendering when host is a DNS name rather than a recorded IPv4 (L3).
    await updateServerAddresses(deps.paths, (r) => ({
      ...r,
      ownServers: {
        files: { host: "files.internal.example", port: 22, user: "deploy", agent: true },
      },
    }));
    await expect(setOwnStorageServerAddress(deps.paths, plan, {})).rejects.toMatchObject({
      message: expect.stringMatching(/Server files's public IPv4 address is not recorded yet/),
      hint: "Remove `ownServers.files` from .opscrew/server.json, run `opscrew design` again and give the server's IPv4 address as its host, then run `opscrew provision`.",
    });

    await updateServerAddresses(deps.paths, (r) => ({
      ...r,
      servers: { files: { ipv4: "203.0.113.40", ipv6: "2001:db8::40" } },
    }));
    const env: Record<string, string | undefined> = {};
    await setOwnStorageServerAddress(deps.paths, plan, env);
    expect(env.TF_VAR_files_server_ipv4).toBe("203.0.113.40");
    expect(env.TF_VAR_files_server_ipv6).toBe("2001:db8::40");
  });

  it("persists the grown volumeGb in .opscrew/storage-servers.json as soon as recordAppliedStorageServer runs, even if a later host plan fails", async () => {
    const deps = await createTestPhaseDeps();
    const initial = storagePlan({ volumeGb: 50 });
    await recordAppliedStorageServer(deps, initial);
    const grown = storagePlan({ volumeGb: 80 });
    await recordAppliedStorageServer(deps, grown);
    const afterGrow = await provisionedStorage(deps.paths, "files");
    expect(afterGrow.volumeGb).toBe(80);
    // Subsequent design check refuses shrinking back to 50 even if a later host plan failed.
    const nextStorage = initial.servers?.[0]?.storage;
    const nextTarget = initial.servers?.[0]?.target;
    if (nextStorage === undefined || nextTarget === undefined) throw new Error("missing server");
    expect(() =>
      requireStorageKept("files", afterGrow, { storage: nextStorage, target: nextTarget }),
    ).toThrow(/volume is 80 GB, and opscrew\/plan\.yaml makes it 50 GB/);
  });

  it("waits on --plan-only when the server or volume device path is not yet known", async () => {
    const deps = await createTestPhaseDeps();
    const plan = storagePlan({ kind: "sftp-links" });
    const infos: string[] = [];
    deps.reporter.info = (msg) => {
      infos.push(msg);
    };
    const res = await storageServerHostPlans(deps, plan, {
      services: {},
      ownRun: undefined,
      extraOwn: [],
      outputs: {},
      planOnly: true,
      command: "opscrew provision",
      phase: "provision",
    });
    expect(res.outcomes).toEqual([]);
    expect(
      infos.some((m) => m.includes("storage server's host plans follow once every server exists")),
    ).toBe(true);
  });

  it("applies data-volume then storage in order, renders edge from same facts, writes links.keys once, records storage-servers.json, and returns STORAGE_* values", async () => {
    const deps = await createTestPhaseDeps();
    const plan = storagePlan({ kind: "sftp-links", own: false, dnsProvider: "none", volumeGb: 50 });
    await updateServerAddresses(deps.paths, (r) => ({
      ...r,
      servers: { files: { ipv4: "203.0.113.40", ipv6: "2001:db8::40" } },
    }));

    const appliedPlans: HostPlan[] = [];
    const writtenFiles = new Map<string, string>();
    const infos: string[] = [];
    deps.reporter.info = (msg) => {
      infos.push(msg);
    };

    const remote = fakeRemote((cmd, input) => {
      if (cmd.includes("sha256sum") && cmd.includes(LINK_KEYS_FILE)) {
        const existing = writtenFiles.get(LINK_KEYS_FILE);
        return { exitCode: 0, stdout: existing === undefined ? "" : `${sha256Hex(existing)}\n` };
      }
      if (cmd.includes("flock") && cmd.includes(LINK_KEYS_FILE) && input !== undefined) {
        writtenFiles.set(LINK_KEYS_FILE, input);
        return { exitCode: 0, stdout: "" };
      }
      return { exitCode: 0, stdout: "" };
    });

    const ownRun = fakeOwnRun(remote, appliedPlans);
    const run = () =>
      storageServerHostPlans(deps, plan, {
        services: { remote: () => remote },
        ownRun: undefined,
        extraOwn: [ownRun],
        outputs: {
          storage_volume: {
            volume_id: "vol-1",
            device_path: "/dev/disk/by-id/scsi-0HC_Volume_1",
            size_gb: 50,
          },
        },
        serverReach: [{ name: "files", host: "10.200.4.2", knownHosts: KNOWN_HOSTS }],
        planOnly: false,
        command: "opscrew provision",
        phase: "provision",
        inspectDataVolume: async () => volumeFacts(),
        inspectStorageServer: async () =>
          storageFacts({ group: { gid: 987, exists: false }, deploy: { uid: 1001, gid: 1001 } }),
      });

    // First run: applies data-volume, then storage, writes links.keys, records storage-servers.json.
    const first = await run();
    expect(appliedPlans.map((p) => p.steps[0]?.id)).toEqual(["data-volume", "storage"]);
    expect(first.keysWritten).toBe(true);

    // Edge files match the exact inspectStorageServer facts (gid 987, deploy 1001:1001).
    const storageStep = appliedPlans[1]?.steps[0];
    expect(storageStep?.params.gid).toBe(987);
    const compose = String(storageStep?.params["file:compose.yaml"] ?? "");
    expect(compose).toContain('"987"');
    expect(compose).toContain("1001:1001");

    // All 8 STORAGE_* values returned.
    expect(first.storageServerEnv).toMatchObject({
      STORAGE_URL: "https://storage.example.com",
      STORAGE_SIGNING_KEY_ID: "k1",
      STORAGE_SFTP_HOST: networkMemberAddress(plan.network, "files"),
      STORAGE_SFTP_PORT: "22",
      STORAGE_SFTP_USER: "opscrew-sftp",
    });
    expect(first.storageServerEnv?.STORAGE_SIGNING_SECRET).toMatch(/^[0-9a-f]{64}$/);
    expect(first.storageServerEnv?.STORAGE_SFTP_PRIVATE_KEY).toContain("BEGIN OPENSSH PRIVATE KEY");

    // Manual DNS records shown when dns.provider is "none".
    expect(
      infos.some(
        (m) =>
          m.includes("A storage.example.com -> 203.0.113.40") &&
          m.includes("AAAA storage.example.com -> 2001:db8::40"),
      ),
    ).toBe(true);

    // `.opscrew/storage-servers.json` recorded kind, provider, location, volumeGb.
    const rec = await readStorageServers(deps.paths);
    expect(rec?.servers.files).toEqual({
      kind: "sftp-links",
      provider: "hetzner",
      location: "fsn1",
      volumeGb: 50,
    });

    // A later design refuses changing kind, provider, location, or shrinking volumeGb.
    const prov = await provisionedStorage(deps.paths, "files");
    expect(() =>
      requireStorageKept("files", prov, {
        storage: { kind: "s3", hostname: "storage.example.com", volumeGb: 50 },
        target: {
          provider: "hetzner",
          mode: "vps-compose",
          location: "fsn1",
          serverType: "cx22",
          backups: false,
        },
      }),
    ).toThrow(/kind/);
    expect(() =>
      requireStorageKept("files", prov, {
        storage: { kind: "sftp-links", hostname: "storage.example.com", volumeGb: 30 },
        target: {
          provider: "hetzner",
          mode: "vps-compose",
          location: "fsn1",
          serverType: "cx22",
          backups: false,
        },
      }),
    ).toThrow(/only grow/);

    // Second run with unchanged keys skips rewriting links.keys.
    const values = await ensureStorageValues(deps);
    expect(writtenFiles.get(LINK_KEYS_FILE)).toBe(
      linkKeysText([{ id: `k${values.key}`, secret: values.secret }]),
    );
    const second = await run();
    expect(second.keysWritten).toBe(false);
  });

  it("plans a resize2fs grow when the mounted volume disk is larger than its filesystem", async () => {
    const deps = await createTestPhaseDeps();
    const plan = storagePlan({ kind: "s3", volumeGb: 100 });
    const appliedPlans: HostPlan[] = [];
    const remote = fakeRemote();
    const ownRun = fakeOwnRun(remote, appliedPlans);

    await storageServerHostPlans(deps, plan, {
      services: { remote: () => remote },
      ownRun: undefined,
      extraOwn: [ownRun],
      outputs: {
        storage_volume: {
          volume_id: "vol-1",
          device_path: "/dev/disk/by-id/scsi-0HC_Volume_1",
          size_gb: 100,
        },
      },
      planOnly: false,
      command: "opscrew provision",
      phase: "provision",
      inspectDataVolume: async () =>
        volumeFacts({
          mounted: true,
          marker: "opscrew-volume 1 shop files",
          diskBytes: 100 * GIB,
          filesystemBytes: 50 * GIB,
        }),
      inspectStorageServer: async () => storageFacts(),
    });

    expect(appliedPlans[0]?.steps[0]?.id).toBe("data-volume");
    expect(appliedPlans[0]?.steps[0]?.title).toContain(
      "Grow the storage volume's file system to 100 GB",
    );
  });

  it("checks dir on an own storage server without requiring a volume output", async () => {
    const deps = await createTestPhaseDeps();
    const plan = storagePlan({ kind: "s3", own: true });
    const appliedPlans: HostPlan[] = [];
    const remote = fakeRemote();
    const ownRun = fakeOwnRun(remote, appliedPlans);

    const res = await storageServerHostPlans(deps, plan, {
      services: { remote: () => remote },
      ownRun: undefined,
      extraOwn: [ownRun],
      outputs: {},
      planOnly: false,
      command: "opscrew provision",
      phase: "provision",
      inspectDataVolume: async () => volumeFacts(),
      inspectStorageServer: async () => storageFacts(),
    });

    expect(appliedPlans.map((p) => p.steps[0]?.id)).toEqual(["data-volume", "storage"]);
    expect(appliedPlans[0]?.steps[0]?.params.dir).toBe("/srv/storage");
    expect(res.keysWritten).toBe(false);
    expect(res.storageServerEnv).toBeUndefined();
  });
});
