import { OpsCrewError } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import { LinodeClient } from "./client";
import { linodeServerApi } from "./servers";

const TEST_TOKEN = "synthetic-linode-servers-token";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("linodeServerApi", () => {
  it("finds app servers by tag, captures/polls private images, lists, rebuilds, shuts down, and deletes images", async () => {
    const calls: string[] = [];
    let imagePolls = 0;
    let instanceStatus = "running";

    const fetchStub: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      calls.push(`${method} ${url.pathname}`);

      if (method === "GET" && url.pathname === "/v4/linode/instances") {
        return json({
          data: [
            { id: 123456, label: "shop", status: "running", tags: ["opscrew-app:shop"] },
            { id: 999999, label: "other", status: "running", tags: ["opscrew-app:other"] },
          ],
          page: 1,
          pages: 1,
        });
      }
      if (method === "GET" && url.pathname === "/v4/linode/instances/123456/disks") {
        return json({
          data: [
            { id: 10, label: "Swap", status: "ready", size: 512, filesystem: "swap" },
            { id: 11, label: "Ubuntu 24.04", status: "ready", size: 50688, filesystem: "ext4" },
          ],
          page: 1,
          pages: 1,
        });
      }
      if (method === "GET" && url.pathname === "/v4/linode/instances/123456/configs") {
        return json({
          data: [
            {
              id: 500,
              label: "Ubuntu 24.04 Profile",
              root_device: "/dev/sda",
              devices: {
                sda: { disk_id: 11 },
                sdb: { disk_id: 10 },
                sdc: null,
              },
            },
          ],
          page: 1,
          pages: 1,
        });
      }
      if (method === "POST" && url.pathname === "/v4/images") {
        const body = JSON.parse(String(init?.body)) as { disk_id: number; tags: string[] };
        expect(body.disk_id).toBe(11);
        expect(body.tags).toContain("opscrew-server:123456");
        return json({
          id: "private/77777",
          label: "opscrew-shop",
          status: "creating",
          size: 0,
          created: "2026-11-29T10:00:00Z",
          tags: body.tags,
        });
      }
      if (method === "GET" && url.pathname === "/v4/images/private%2F77777") {
        imagePolls += 1;
        return json({
          id: "private/77777",
          label: "opscrew-shop",
          status: imagePolls >= 2 ? "available" : "creating",
          size: 2500,
          created: "2026-11-29T10:00:00Z",
          tags: ["managed-by:opscrew", "opscrew-server:123456"],
        });
      }
      if (method === "GET" && url.pathname === "/v4/images") {
        return json({
          data: [
            {
              id: "private/77777",
              label: "opscrew-shop",
              status: "available",
              size: 2500,
              created: "2026-11-29T10:00:00Z",
              tags: ["managed-by:opscrew", "opscrew-server:123456"],
            },
          ],
          page: 1,
          pages: 1,
        });
      }
      if (method === "POST" && url.pathname === "/v4/linode/instances/123456/rebuild") {
        instanceStatus = "running";
        return json({ id: 123456, label: "shop", status: "rebuilding" });
      }
      if (method === "POST" && url.pathname === "/v4/linode/instances/123456/shutdown") {
        instanceStatus = "offline";
        return json({});
      }
      if (method === "POST" && url.pathname === "/v4/linode/instances/123456/boot") {
        instanceStatus = "running";
        return json({});
      }
      if (method === "GET" && url.pathname === "/v4/linode/instances/123456") {
        return json({ id: 123456, label: "shop", status: instanceStatus });
      }
      if (method === "DELETE" && url.pathname === "/v4/images/private%2F77777") {
        return json({});
      }
      throw new Error(`Unexpected call: ${method} ${url.pathname}`);
    };

    const api = linodeServerApi(
      new LinodeClient({ token: TEST_TOKEN, fetch: fetchStub, sleep: async () => {} }),
      { sleep: async () => {} },
    );

    expect(await api.findAppServers("shop")).toEqual([
      { id: "123456", name: "shop", status: "running" },
    ]);

    const snap = await api.snapshotServer("123456", {
      name: "opscrew-shop",
      description: "before destroy",
      labels: {},
    });
    expect(snap).toEqual({ snapshotId: "private/77777" });
    expect(imagePolls).toBe(2);

    expect(await api.listSnapshots("123456")).toEqual([
      { id: "private/77777", createdAt: "2026-11-29T10:00:00Z", sizeGb: 3 },
    ]);

    await api.rebuild("123456", "private/77777");
    await api.powerOff("123456");
    await api.powerOff("123456");
    await api.powerOn("123456");
    await api.powerOn("123456");
    // A server that is off or on already is left alone.
    expect(calls.filter((call) => /(?:shutdown|boot)$/.test(call))).toHaveLength(2);
    await api.deleteSnapshot("private/77777");
    expect(calls).toContain("POST /v4/linode/instances/123456/shutdown");
    expect(calls).toContain("POST /v4/linode/instances/123456/boot");
    expect(calls).toContain("DELETE /v4/images/private%2F77777");
  });

  it("refuses to snapshot a multi-disk instance (e.g. 10 GiB boot disk + 40 GiB data disk) without calling POST /images", async () => {
    const mutations: string[] = [];
    const fetchStub: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      if (method !== "GET") mutations.push(`${method} ${url.pathname}`);

      if (url.pathname === "/v4/linode/instances/123456/disks") {
        return json({
          data: [
            {
              id: 11,
              label: "Ubuntu 24.04 Boot",
              status: "ready",
              size: 10240,
              filesystem: "ext4",
            },
            { id: 12, label: "Data Disk", status: "ready", size: 40960, filesystem: "ext4" },
            { id: 10, label: "Swap", status: "ready", size: 512, filesystem: "swap" },
          ],
          page: 1,
          pages: 1,
        });
      }
      if (url.pathname === "/v4/linode/instances/123456/configs") {
        return json({
          data: [
            {
              id: 500,
              root_device: "/dev/sda",
              devices: { sda: { disk_id: 11 }, sdb: { disk_id: 12 }, sdc: { disk_id: 10 } },
            },
          ],
          page: 1,
          pages: 1,
        });
      }
      throw new Error(`Unexpected call: ${method} ${url.pathname}`);
    };

    const api = linodeServerApi(
      new LinodeClient({ token: TEST_TOKEN, fetch: fetchStub, sleep: async () => {} }),
      { sleep: async () => {} },
    );

    const err = await api
      .snapshotServer("123456", { name: "opscrew-shop", description: "test", labels: {} })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OpsCrewError);
    expect((err as OpsCrewError).code).toBe("PROVIDER_ERROR");
    expect((err as OpsCrewError).message).toContain("2 non-swap local disks");
    expect(mutations).toEqual([]);
  });

  it("refuses to rebuild when an extra local disk was added after capture without calling POST /rebuild", async () => {
    const mutations: string[] = [];
    let extraDiskAdded = false;

    const fetchStub: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      if (method !== "GET") mutations.push(`${method} ${url.pathname}`);

      if (url.pathname === "/v4/linode/instances/123456/disks") {
        return json({
          data: [
            { id: 11, label: "Ubuntu 24.04", status: "ready", size: 25600, filesystem: "ext4" },
            ...(extraDiskAdded
              ? [{ id: 12, label: "Extra Data", status: "ready", size: 20480, filesystem: "ext4" }]
              : []),
          ],
          page: 1,
          pages: 1,
        });
      }
      if (url.pathname === "/v4/linode/instances/123456/configs") {
        return json({
          data: [
            {
              id: 500,
              root_device: "/dev/sda",
              devices: {
                sda: { disk_id: 11 },
                ...(extraDiskAdded ? { sdb: { disk_id: 12 } } : {}),
              },
            },
          ],
          page: 1,
          pages: 1,
        });
      }
      if (method === "POST" && url.pathname === "/v4/images") {
        return json({
          id: "private/88888",
          label: "opscrew-shop",
          status: "available",
          size: 2000,
        });
      }
      if (method === "GET" && url.pathname === "/v4/images/private%2F88888") {
        return json({
          id: "private/88888",
          label: "opscrew-shop",
          status: "available",
          size: 2000,
        });
      }
      throw new Error(`Unexpected call: ${method} ${url.pathname}`);
    };

    const api = linodeServerApi(
      new LinodeClient({ token: TEST_TOKEN, fetch: fetchStub, sleep: async () => {} }),
      { sleep: async () => {} },
    );

    const snap = await api.snapshotServer("123456", {
      name: "opscrew-shop",
      description: "clean layout",
      labels: {},
    });
    expect(snap).toEqual({ snapshotId: "private/88888" });

    extraDiskAdded = true;
    const err = await api.rebuild("123456", "private/88888").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OpsCrewError);
    expect((err as OpsCrewError).code).toBe("PROVIDER_ERROR");
    expect((err as OpsCrewError).message).toContain("refusing to rebuild");
    expect(mutations).toEqual(["POST /v4/images"]);
  });

  it("refuses to snapshot when no ready boot disk exists (unready disk or missing config profile)", async () => {
    const mutations: string[] = [];
    let bootStatus = "not ready";
    let includeConfig = true;

    const fetchStub: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      if (method !== "GET") mutations.push(`${method} ${url.pathname}`);

      if (url.pathname === "/v4/linode/instances/123456/disks") {
        return json({
          data: [
            { id: 10, label: "Swap", status: "ready", size: 512, filesystem: "swap" },
            { id: 11, label: "Ubuntu 24.04", status: bootStatus, size: 25600, filesystem: "ext4" },
          ],
          page: 1,
          pages: 1,
        });
      }
      if (url.pathname === "/v4/linode/instances/123456/configs") {
        return json({
          data: includeConfig
            ? [{ id: 500, root_device: "/dev/sda", devices: { sda: { disk_id: 11 } } }]
            : [],
          page: 1,
          pages: 1,
        });
      }
      throw new Error(`Unexpected call: ${method} ${url.pathname}`);
    };

    const api = linodeServerApi(
      new LinodeClient({ token: TEST_TOKEN, fetch: fetchStub, sleep: async () => {} }),
      { sleep: async () => {} },
    );

    const unreadyErr = await api
      .snapshotServer("123456", { name: "opscrew-shop", description: "test", labels: {} })
      .catch((e: unknown) => e);
    expect(unreadyErr).toBeInstanceOf(OpsCrewError);
    expect((unreadyErr as OpsCrewError).message).toContain("no ready boot disk");

    bootStatus = "ready";
    includeConfig = false;
    const noConfigErr = await api
      .snapshotServer("123456", { name: "opscrew-shop", description: "test", labels: {} })
      .catch((e: unknown) => e);
    expect(noConfigErr).toBeInstanceOf(OpsCrewError);
    expect((noConfigErr as OpsCrewError).message).toContain("no configuration profile");

    expect(mutations).toEqual([]);
  });
});
