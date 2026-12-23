import { createPrivateKey, createPublicKey } from "node:crypto";
import { isOutsideMember, NetworkSchema, WireGuardKeySchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { testKeyMaker } from "../testing";
import { monitoredPlan, senderPlan, splitPlan, withNetwork } from "./__fixtures__/plans";
import { allocateNetwork, allocatePoolSlots, networkRange, nextDeviceAddress } from "./allocate";
import {
  generatePairPresharedKeys,
  presharedPairKey,
  serverPeerPresharedKeys,
  wireGuardPresharedKey,
  x25519KeyPair,
} from "./keys";

/** The number of an IPv4 address. */
function n(address: string): number {
  return address.split(".").reduce((sum, part) => sum * 256 + Number(part), 0);
}

const DATA_SERVER = {
  name: "data",
  target: {
    provider: "hetzner",
    mode: "vps-compose",
    location: "nbg1",
    serverType: "cx23",
    backups: true,
  },
} as const;

describe("x25519KeyPair", () => {
  it("makes a WireGuard pair: base64 of 32 bytes, the public key derived from the private one", () => {
    const pair = x25519KeyPair();
    expect(WireGuardKeySchema.safeParse(pair.publicKey).success).toBe(true);
    expect(WireGuardKeySchema.safeParse(pair.privateKey).success).toBe(true);
    const der = Buffer.concat([
      Buffer.from("302e020100300506032b656e04220420", "hex"),
      Buffer.from(pair.privateKey, "base64"),
    ]);
    const x = createPublicKey(createPrivateKey({ key: der, format: "der", type: "pkcs8" })).export({
      format: "jwk",
    }).x;
    expect(Buffer.from(x ?? "", "base64url").toString("base64")).toBe(pair.publicKey);
    expect(x25519KeyPair().privateKey).not.toBe(pair.privateKey);
  });
});

describe("preshared keys (#196)", () => {
  it("generates unique 256-bit base64 preshared keys and canonicalizes peer pairs symmetrically", () => {
    const a = wireGuardPresharedKey();
    const b = wireGuardPresharedKey();
    expect(WireGuardKeySchema.safeParse(a).success).toBe(true);
    expect(WireGuardKeySchema.safeParse(b).success).toBe(true);
    expect(a).not.toBe(b);
    expect(presharedPairKey("app", "data")).toBe("app:data");
    expect(presharedPairKey("data", "app")).toBe("app:data");
    let seq = 0;
    const makePsk = () => Buffer.alloc(32, ++seq).toString("base64");
    const pairs = generatePairPresharedKeys(
      ["app", "data", "cache"],
      new Set(["cache"]),
      {},
      makePsk,
    );
    expect(Object.keys(pairs).sort()).toEqual(["app:cache", "cache:data"]);
    expect(serverPeerPresharedKeys("app", ["data", "cache"], pairs)).toEqual({
      cache: pairs["app:cache"],
    });
    expect(serverPeerPresharedKeys("cache", ["app", "data"], pairs)).toEqual({
      app: pairs["app:cache"],
      data: pairs["cache:data"],
    });
  });

  it("allocateNetwork generates per-pair PSKs only for newly allocated server pairs and keeps them out of network", () => {
    const first = allocateNetwork(splitPlan(), {}, testKeyMaker("first"));
    expect(Object.keys(first.presharedKeys)).toEqual(["app:data"]);
    expect(WireGuardKeySchema.safeParse(first.presharedKeys["app:data"]).success).toBe(true);
    expect(JSON.stringify(first.network)).not.toContain(first.presharedKeys["app:data"] as string);

    // Re-allocating unchanged members generates no new PSKs.
    const unchanged = allocateNetwork(
      withNetwork(splitPlan(), first.network),
      {},
      testKeyMaker("again"),
    );
    expect(unchanged.presharedKeys).toEqual({});

    // Adding a third server generates PSKs only for pairs involving the new server.
    const expanded = allocateNetwork(
      {
        ...splitPlan(),
        servers: [...(splitPlan().servers ?? []), { ...DATA_SERVER, name: "queue" }],
        network: first.network,
      },
      {},
      testKeyMaker("third"),
    );
    expect(Object.keys(expanded.presharedKeys).sort()).toEqual(["app:queue", "data:queue"]);
    expect(expanded.presharedKeys["app:queue"]).not.toBe(expanded.presharedKeys["data:queue"]);
  });
});

describe("networkRange", () => {
  it("picks a /24 inside 10.200.0.0/13 from the app and environment, the same every time", () => {
    const plan = splitPlan();
    const range = networkRange(plan);
    expect(range).toMatch(/^10\.20[0-7]\.\d+\.0\/24$/);
    expect(networkRange(plan)).toBe(range);
    const staging = networkRange({
      app: { ...plan.app, name: "shop-staging" },
      environment: { name: "staging", deploySource: { from: "main" }, runner: "github" },
    });
    const other = networkRange({ app: { ...plan.app, key: "admin" }, environment: undefined });
    expect(new Set([range, staging, other]).size).toBe(3);
    // The environment alone, the app's name and key unchanged.
    const environmentOnly = networkRange({
      app: plan.app,
      environment: { name: "staging", deploySource: { from: "main" }, runner: "github" },
    });
    expect(environmentOnly).not.toBe(range);
    expect(environmentOnly).not.toBe(staging);
  });
});

describe("allocateNetwork", () => {
  it("makes the network: app at .1, servers from .2 in plan order, port 51820, a key each", () => {
    const keys = testKeyMaker();
    const plan = {
      ...splitPlan(),
      servers: [...(splitPlan().servers ?? []), { ...DATA_SERVER, name: "queue" }],
    };
    const { network, privateKeys } = allocateNetwork(plan, {}, keys);
    const base = n(network.range.split("/")[0] ?? "");
    expect(network.members.map((m) => [m.name, n(m.address) - base, m.port])).toEqual([
      ["app", 1, 51820],
      ["data", 2, 51820],
      ["queue", 3, 51820],
    ]);
    expect(network.members.map((m) => m.publicKey)).toEqual(keys.made.map((k) => k.publicKey));
    expect(privateKeys).toEqual({
      app: keys.made[0]?.privateKey,
      data: keys.made[1]?.privateKey,
      queue: keys.made[2]?.privateKey,
    });
    expect(network).toMatchObject({ devices: [], grants: [], publicSsh: true });
    expect(NetworkSchema.parse(network)).toEqual(network);
    // The plan carries only public keys.
    const text = JSON.stringify(network);
    for (const pair of keys.made) expect(text).not.toContain(pair.privateKey);
  });

  it("gives the user's own server the first port its facts show free", () => {
    const plan = splitPlan({ app: "own", data: "own" });
    const { network } = allocateNetwork(
      plan,
      {
        app: { udpPortsInUse: [51820, 51821], wireguardInterfaces: ["wg0", "wg-opscrew2"] },
        data: { udpPortsInUse: [53], wireguardInterfaces: [] },
      },
      testKeyMaker(),
    );
    expect(network.members.map((m) => [m.name, m.port])).toEqual([
      ["app", 51823],
      ["data", 51820],
    ]);
  });

  it("needs the facts of a new member on the user's own server", () => {
    expect(() => allocateNetwork(splitPlan({ data: "own" }), {}, testKeyMaker())).toThrow(
      "Server data is the user's own",
    );
  });

  it("keeps every existing address, port and key, and the devices, grants, public SSH and its allow-list", () => {
    const first = allocateNetwork(splitPlan(), {}, testKeyMaker("first"));
    const device = {
      name: "laptop",
      address: nextDeviceAddress(first.network),
      publicKey: testKeyMaker("device")().publicKey,
      addedAt: "2026-10-30T10:00:00.000Z",
    };
    const network = {
      ...first.network,
      members: first.network.members.map((m) => (m.name === "data" ? { ...m, port: 51822 } : m)),
      devices: [device],
      grants: [{ device: "laptop", service: "db", access: "read-only" as const }],
      publicSsh: false,
      publicSshAllowedCidrs: ["198.51.100.0/24"],
    };
    const plan = withNetwork(splitPlan(), network);
    const keys = testKeyMaker("again");
    const again = allocateNetwork(plan, {}, keys);
    expect(again.network).toEqual(network);
    expect(again.privateKeys).toEqual({});
    expect(keys.made).toEqual([]);
  });

  it("adds a new server at the first free address and drops a server the plan no longer has", () => {
    const first = allocateNetwork(
      {
        ...splitPlan(),
        servers: [
          ...(splitPlan().servers ?? []),
          { ...DATA_SERVER, name: "queue" },
          { ...DATA_SERVER, name: "search" },
        ],
      },
      {},
      testKeyMaker("first"),
    );
    // `queue` (.3) leaves; `logs` takes its address, `search` keeps .4.
    const plan = {
      ...splitPlan(),
      servers: [
        ...(splitPlan().servers ?? []),
        { ...DATA_SERVER, name: "search" },
        { ...DATA_SERVER, name: "logs" },
      ],
      network: first.network,
    };
    const keys = testKeyMaker("second");
    const { network, privateKeys } = allocateNetwork(plan, {}, keys);
    const base = n(network.range.split("/")[0] ?? "");
    expect(network.members.map((m) => [m.name, n(m.address) - base])).toEqual([
      ["app", 1],
      ["data", 2],
      ["search", 4],
      ["logs", 3],
    ]);
    expect(Object.keys(privateKeys)).toEqual(["logs"]);
    expect(network.members.find((m) => m.name === "search")).toEqual(
      first.network.members.find((m) => m.name === "search"),
    );
  });
});

describe("allocateNetwork: the monitoring server another environment owns", () => {
  /** The monitoring server's facts: its owner's network on wg-opscrew0, a stale wg-opscrew1. */
  const FACTS = {
    monitoring: {
      udpPortsInUse: [51820, 51822],
      wireguardInterfaces: ["wg-opscrew0", "wg-opscrew1"],
    },
  };

  /** The sender's network before it sends: the app and `data`. */
  function existing() {
    const { observability: _off, ...plan } = senderPlan();
    return allocateNetwork(plan, {}, testKeyMaker("before")).network;
  }

  it("adds it as the outside member: the first free address from .2, the first free port there, a key", () => {
    const before = existing();
    const keys = testKeyMaker();
    const { network, privateKeys } = allocateNetwork(
      { ...senderPlan(), network: before },
      FACTS,
      keys,
    );
    const base = n(network.range.split("/")[0] ?? "");
    expect(network.members.map((m) => [m.name, n(m.address) - base, m.port])).toEqual([
      ["app", 1, 51820],
      ["data", 2, 51820],
      // 51820 and 51822 listen there, and wg-opscrew1 holds 51821.
      ["monitoring", 3, 51823],
    ]);
    expect(network.members.slice(0, 2)).toEqual(before.members);
    expect(network.members[2]?.publicKey).toBe(keys.made[0]?.publicKey);
    // Its private half goes into the sender's generated values, as every new member's does.
    expect(privateKeys).toEqual({ monitoring: keys.made[0]?.privateKey });
    const plan = withNetwork(senderPlan(), network);
    const member = plan.network?.members[2];
    expect(member !== undefined && isOutsideMember(plan, member)).toBe(true);
    // The plan holds no private key and no public address.
    const text = JSON.stringify(plan);
    for (const pair of keys.made) expect(text).not.toContain(pair.privateKey);
    expect(text).not.toContain("203.0.113.");
  });

  it("keeps it, with its address, port and key, without the monitoring server's facts", () => {
    const first = allocateNetwork(senderPlan(), FACTS, testKeyMaker("first"));
    const keys = testKeyMaker("again");
    const again = allocateNetwork({ ...senderPlan(), network: first.network }, {}, keys);
    expect(again.network).toEqual(first.network);
    expect(again.privateKeys).toEqual({});
    expect(keys.made).toEqual([]);
  });

  it("needs the monitoring server's facts for a new outside member", () => {
    expect(() => allocateNetwork(senderPlan(), {}, testKeyMaker())).toThrow(
      "Server monitoring is the monitoring server of opscrew/plan.yaml, and its facts are needed for its port.",
    );
  });

  it("drops it once the plan no longer sends there, as any member that is not one of its servers", () => {
    const { network } = allocateNetwork(senderPlan(), FACTS, testKeyMaker());
    const { observability: _off, ...plan } = senderPlan();
    const keys = testKeyMaker("after");
    const after = allocateNetwork({ ...plan, network }, {}, keys);
    expect(after.network.members).toEqual(network.members.slice(0, 2));
    expect(keys.made).toEqual([]);
  });

  it("makes no outside member for the owner or the stack on the app's server", () => {
    for (const plan of [monitoredPlan(), monitoredPlan({ on: "app" })]) {
      const { network } = allocateNetwork(plan, {}, testKeyMaker());
      expect(network.members.map((m) => m.name)).toEqual([
        "app",
        ...(plan.servers ?? []).map((s) => s.name),
      ]);
    }
  });
});

describe("nextDeviceAddress", () => {
  it("gives the first free address from .100", () => {
    const { network } = allocateNetwork(splitPlan(), {}, testKeyMaker());
    const base = n(network.range.split("/")[0] ?? "");
    const at = (host: number) => ({
      name: `d${host}`,
      address: [24, 16, 8, 0].map((s) => Math.floor((base + host) / 2 ** s) % 256).join("."),
      publicKey: network.members[0]?.publicKey ?? "",
      addedAt: "2026-10-30T10:00:00.000Z",
    });
    expect(n(nextDeviceAddress(network)) - base).toBe(100);
    expect(n(nextDeviceAddress({ ...network, devices: [at(100), at(102)] })) - base).toBe(101);
    const full = Array.from({ length: 155 }, (_, i) => at(100 + i));
    expect(() => nextDeviceAddress({ ...network, devices: full })).toThrow(
      "has no free address for another device",
    );
  });
});

describe("the slots of the servers a pool creates (100, T10017)", () => {
  const key = testKeyMaker("slots")().publicKey;
  const network = () => allocateNetwork(splitPlan(), {}, testKeyMaker("pool")).network;
  const at = (host: number) => `${network().range?.split(".").slice(0, 3).join(".")}.${host}`;

  it("get the first free server addresses, and keep them with their keys", () => {
    const first = allocatePoolSlots(network(), ["job-2", "job-3"], []);
    expect(first).toEqual([
      { name: "job-2", address: at(3) },
      { name: "job-3", address: at(4) },
    ]);
    const installed = first.map((slot) => ({ ...slot, publicKey: key }));
    // job-2 left, but its server may still finish a job: job-4 doesn't get its address.
    expect(allocatePoolSlots(network(), ["job-4", "job-3"], installed)).toEqual([
      { name: "job-4", address: at(5) },
      { name: "job-3", address: at(4), publicKey: key },
    ]);
  });

  it("never get an address the network had before this design", () => {
    const { members } = network();
    const [data] = members.filter((m) => m.name === "data");
    if (data === undefined) throw new Error("no data server");
    const before = {
      members: [...members, { ...data, name: "old", address: at(3) }],
      devices: [
        { name: "tv", address: at(5), publicKey: key, addedAt: "2026-12-23T10:00:00.000Z" },
      ],
    };
    const slots = [{ name: "gone", address: at(4) }];
    expect(allocatePoolSlots(network(), ["job-2"], slots, before)).toEqual([
      { name: "job-2", address: at(6) },
    ]);
  });

  it("say to provision first when only addresses of servers that leave are left", () => {
    const names = (prefix: string, count: number) =>
      Array.from({ length: count }, (_, i) => `${prefix}-${i}`);
    const old = allocatePoolSlots(network(), names("old", 60), []);
    expect(() => allocatePoolSlots(network(), names("job", 60), old)).toThrow(
      expect.objectContaining({
        code: "PHASE_PRECONDITION",
        message: expect.stringMatching(/addresses of servers that leave/),
        hint: expect.stringMatching(/`opscrew provision`.*`opscrew design` again/),
      }),
    );
  });

  it("move away from a member's address, another range and the devices' addresses", () => {
    for (const address of [at(2), "10.9.9.9", at(100), at(1)]) {
      expect(allocatePoolSlots(network(), ["job-2"], [{ name: "job-2", address }])).toEqual([
        { name: "job-2", address: at(3) },
      ]);
    }
  });

  it("are never given to a new member", () => {
    const pool = { slots: [{ name: "job-2", address: at(2) }] };
    const { members } = allocateNetwork(
      { ...splitPlan(), scaling: { pool } },
      {},
      testKeyMaker("pool"),
    ).network;
    expect(members.find((m) => m.name === "data")?.address).toBe(at(3));
  });

  it("need OpsCrew's own network, and stop when its addresses are taken", () => {
    expect(() => allocatePoolSlots({ members: [] }, ["job-2"], [])).toThrow(/WireGuard network/);
    const names = Array.from({ length: 98 }, (_, i) => `job-${i + 2}`);
    expect(() => allocatePoolSlots(network(), names, [])).toThrow();
  });
});
