import type { FetchLike } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { NETCUP_API_URL, NETCUP_TOKEN_URL, NetcupClient, type NetcupServer } from "./client";
import {
  adoptServer,
  decodeSnapshotId,
  encodeSnapshotId,
  listAdoptableServers,
  netcupServerApi,
  parseAppTagFromNickname,
  releaseServer,
} from "./servers";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("netcup server adoption, approved serverId authority (FR-6308), and snapshots", () => {
  it("parses OpsCrew app tags cleanly from SCP nicknames", () => {
    expect(parseAppTagFromNickname("opscrew-app:shop")).toBe("shop");
    expect(parseAppTagFromNickname("opscrew-app:shop db")).toBe("shop");
    expect(parseAppTagFromNickname("my-personal-server")).toBeUndefined();
    expect(parseAppTagFromNickname(null)).toBeUndefined();
  });

  it("refuses disabled servers and servers already claimed by another app; never formats disk by default", async () => {
    const servers: Record<number, NetcupServer> = {
      101: {
        id: 101,
        name: "v101",
        nickname: null,
        disabled: true,
        serverLiveInfo: { state: "SHUTOFF" },
      },
      102: {
        id: 102,
        name: "v102",
        nickname: "opscrew-app:billing",
        disabled: false,
        serverLiveInfo: { state: "RUNNING" },
      },
      103: {
        id: 103,
        name: "v103",
        nickname: null,
        disabled: false,
        site: { id: 1, city: "Nuremberg" },
        ipv4Addresses: ["198.51.100.103"],
        ipv6Addresses: ["2001:db8:103::/64"],
        serverLiveInfo: {
          state: "RUNNING",
          disks: [{ name: "vda" }],
          interfaces: [{ mac: "00:11:22:33:44:55", ipv4Addresses: ["198.51.100.103"] }],
        },
      },
    };
    const calledPaths: string[] = [];
    let nicknameSet: string | null | undefined;
    let imageSetupBody: Record<string, unknown> | undefined;

    const fakeFetch: FetchLike = async (url, init) => {
      const method = init?.method ?? "GET";
      const path = String(url).replace(NETCUP_API_URL, "");
      if (String(url) === NETCUP_TOKEN_URL) {
        return jsonResponse({ access_token: "access-tok", expires_in: 300 });
      }
      calledPaths.push(`${method} ${path}`);

      if (method === "GET" && path === "/api/v1/servers") {
        return jsonResponse(
          Object.values(servers).map((s) => ({
            id: s.id,
            name: s.name,
            nickname: s.nickname,
            disabled: s.disabled,
          })),
        );
      }
      const getMatch = /^\/api\/v1\/servers\/(\d+)(?:\?loadServerLiveInfo=true)?$/.exec(path);
      if (method === "GET" && getMatch) {
        return jsonResponse(servers[Number(getMatch[1])]);
      }
      if (method === "GET" && path === "/api/v1/users/5/ssh-keys") {
        return jsonResponse([]);
      }
      if (method === "POST" && path === "/api/v1/users/5/ssh-keys") {
        const body = JSON.parse(String(init?.body));
        return jsonResponse({ id: 900, name: body.name, key: body.key }, 201);
      }
      if (method === "PATCH" && path === "/api/v1/servers/103") {
        const body = JSON.parse(String(init?.body));
        nicknameSet = body.nickname;
        if (servers[103]) servers[103].nickname = body.nickname;
        return new Response(null, { status: 204 });
      }
      if (method === "GET" && path === "/api/v1/servers/103/imageflavours") {
        return jsonResponse([{ id: 44, name: "Ubuntu 24.04 LTS minimal", alias: "ubuntu-24.04" }]);
      }
      if (method === "POST" && path === "/api/v1/servers/103/image") {
        imageSetupBody = JSON.parse(String(init?.body));
        return jsonResponse({ uuid: "img-task", state: "PENDING" }, 202);
      }
      if (method === "GET" && path === "/api/v1/tasks/img-task") {
        return jsonResponse({ uuid: "img-task", state: "FINISHED" });
      }
      return jsonResponse({}, 404);
    };

    const client = new NetcupClient({
      credentials: { refreshToken: "tok-adopt", userId: 5 },
      fetch: fakeFetch,
      sleep: async () => {},
    });

    const list = await listAdoptableServers(client);
    expect(list.find((s) => s.id === "101")?.disabled).toBe(true);
    expect(list.find((s) => s.id === "102")?.claimedByApp).toBe("billing");
    expect(list.find((s) => s.id === "103")?.claimedByApp).toBeUndefined();

    // Disabled server refused
    await expect(
      adoptServer(client, {
        serverId: "101",
        app: "shop",
        deployKeyName: "shop-deploy",
        deployPublicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKey shop",
      }),
    ).rejects.toThrow(/disabled/i);

    // Server claimed by another app refused
    await expect(
      adoptServer(client, {
        serverId: "102",
        app: "shop",
        deployKeyName: "shop-deploy",
        deployPublicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKey shop",
      }),
    ).rejects.toThrow(/already managed by another OpsCrew app \(billing\)/i);

    // Default adoption NEVER calls POST /image (disk wipe)
    const adopted = await adoptServer(client, {
      serverId: "103",
      app: "shop",
      deployKeyName: "shop-deploy",
      deployPublicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKey shop",
    });
    expect(adopted).toEqual({
      serverId: "103",
      ipv4: "198.51.100.103",
      ipv6: "2001:db8:103::/64",
      sshKeyId: 900,
      reinstalled: false,
    });
    expect(nicknameSet).toBe("opscrew-app:shop");
    expect(calledPaths.some((p) => p.includes("/image"))).toBe(false);

    // Explicit opt-in reinstall calls POST /image with sshPasswordAuthentication: false
    const reinstalled = await adoptServer(client, {
      serverId: "103",
      app: "shop",
      deployKeyName: "shop-deploy",
      deployPublicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKey shop",
      reinstallUbuntu: true,
    });
    expect(reinstalled.reinstalled).toBe(true);
    expect(imageSetupBody).toMatchObject({
      imageFlavourId: 44,
      diskName: "vda",
      sshKeyIds: [900],
      sshPasswordAuthentication: false,
    });
  });

  it("targets ONLY the approved numeric serverId on release/snapshots/rebuild even if nicknames are spoofed (FR-6308)", async () => {
    const mutatedServerIds: number[] = [];
    let snapshotBody: Record<string, unknown> | undefined;

    const fakeFetch: FetchLike = async (url, init) => {
      const method = init?.method ?? "GET";
      const path = String(url).replace(NETCUP_API_URL, "");
      if (String(url) === NETCUP_TOKEN_URL) {
        return jsonResponse({ access_token: "access-tok", expires_in: 300 });
      }

      if (method === "GET" && path === "/api/v1/servers/200?loadServerLiveInfo=true") {
        return jsonResponse({
          id: 200,
          name: "v200",
          nickname: "opscrew-app:shop",
          snapshotAllowed: true,
          serverLiveInfo: { state: "RUNNING", disks: [{ name: "vda" }] },
        });
      }
      if (method === "POST" && path === "/api/v1/servers/200/snapshots") {
        mutatedServerIds.push(200);
        snapshotBody = JSON.parse(String(init?.body));
        return jsonResponse({ uuid: "snap-create-task", state: "PENDING" }, 202);
      }
      if (method === "GET" && path === "/api/v1/servers/200/snapshots") {
        return jsonResponse([
          { name: "snap-b", creationTime: "2026-12-06T02:00:00Z", exportedSizeInKiB: 2097152 },
          { name: "snap-a", creationTime: "2026-12-06T01:00:00Z", exportedSizeInKiB: 1048576 },
        ]);
      }
      if (method === "POST" && path === "/api/v1/servers/200/snapshots/snap-a/revert") {
        mutatedServerIds.push(200);
        return jsonResponse({ uuid: "snap-revert-task", state: "PENDING" }, 202);
      }
      if (method === "DELETE" && path === "/api/v1/servers/200/snapshots/snap-a") {
        mutatedServerIds.push(200);
        return jsonResponse({ uuid: "snap-del-task", state: "PENDING" }, 202);
      }
      if (method === "PATCH" && path === "/api/v1/servers/200") {
        mutatedServerIds.push(200);
        const body = JSON.parse(String(init?.body));
        if ("state" in body) {
          return jsonResponse({ uuid: "power-task", state: "PENDING" }, 202);
        }
        return new Response(null, { status: 204 });
      }
      if (method === "GET" && path === "/api/v1/users/9/ssh-keys") {
        return jsonResponse([{ id: 77, name: "shop-deploy", key: "ssh-ed25519 AAAA..." }]);
      }
      if (method === "DELETE" && path === "/api/v1/users/9/ssh-keys/77") {
        return new Response(null, { status: 204 });
      }
      if (method === "GET" && path.startsWith("/api/v1/tasks/")) {
        return jsonResponse({ uuid: path.split("/").pop(), state: "FINISHED" });
      }
      return jsonResponse({ message: `unexpected ${method} ${path}` }, 404);
    };

    const client = new NetcupClient({
      credentials: { refreshToken: "tok-srv", userId: 9 },
      fetch: fakeFetch,
      sleep: async () => {},
    });
    const api = netcupServerApi(client);

    // Snapshot create
    const created = await api.snapshotServer("200", {
      name: "pre-deploy",
      description: "Before release",
      labels: {},
    });
    expect(created.snapshotId).toBe(encodeSnapshotId(200, "pre-deploy"));
    expect(decodeSnapshotId(created.snapshotId)).toEqual({ serverId: 200, name: "pre-deploy" });
    expect(snapshotBody).toMatchObject({ name: "pre-deploy", onlineSnapshot: true });

    // List snapshots sorted oldest first
    const snaps = await api.listSnapshots("200");
    expect(snaps.map((s) => s.id)).toEqual(["200:snap-a", "200:snap-b"]);
    expect(snaps[0]?.sizeGb).toBe(1);

    // Cross-server snapshot revert is refused!
    await expect(api.rebuild("200", "999:snap-a")).rejects.toThrow(/belongs to netcup server 999/i);

    // Matching serverId revert + delete succeed
    await api.rebuild("200", "200:snap-a");
    await api.deleteSnapshot("200:snap-a");

    // Release clears nickname, removes deploy key, powers off, and reminds about CCP cancellation
    const released = await releaseServer(client, "200", { deleteDeployKeyName: "shop-deploy" });
    expect(released.manualCancellationNote).toContain("Customer Control Panel");
    expect(mutatedServerIds.every((id) => id === 200)).toBe(true);
  });

  it("refuses adoption if a concurrent run claims the server between nickname write and verify read (#219 review)", async () => {
    let nicknameReads = 0;
    const client = new NetcupClient({
      credentials: { refreshToken: "tok-race", userId: 5 },
      fetch: async (url, init) => {
        const method = init?.method ?? "GET";
        const path = String(url).replace(NETCUP_API_URL, "");
        if (String(url) === NETCUP_TOKEN_URL) {
          return jsonResponse({ access_token: "access-tok", expires_in: 300 });
        }
        if (method === "GET" && path.startsWith("/api/v1/servers/300")) {
          nicknameReads += 1;
          return jsonResponse({
            id: 300,
            name: "v300",
            nickname: nicknameReads === 1 ? null : "opscrew-app:other-app",
            disabled: false,
            serverLiveInfo: { state: "RUNNING" },
          });
        }
        if (method === "GET" && path === "/api/v1/users/5/ssh-keys") {
          return jsonResponse([{ id: 1, name: "shop-deploy", key: "ssh-ed25519 AAAA-key" }]);
        }
        if (method === "PATCH" && path === "/api/v1/servers/300") {
          return new Response(null, { status: 204 });
        }
        return jsonResponse({}, 404);
      },
      sleep: async () => {},
    });

    await expect(
      adoptServer(client, {
        serverId: "300",
        app: "shop",
        deployKeyName: "shop-deploy",
        deployPublicKey: "ssh-ed25519 AAAA-key",
      }),
    ).rejects.toThrow(/claimed concurrently by another app \(other-app\)/i);
  });
});
