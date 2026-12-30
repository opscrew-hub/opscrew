import { OpsCrewError, Redactor, UnusableServerError } from "@opscrew/core";
import { fakeToken } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import {
  LINODE_CONTROLLER_TOKEN_ENV,
  linodeFirewallLabel,
  linodeInstanceLabel,
  linodeServerPool,
  normalizeLinodeUtc,
} from "./pool";

const poolToken = fakeToken("{{hex:64}}", "linode pool token");
const ownToken = fakeToken("{{hex:64}}", "linode own token");
const POOL_USER = "pool-account-user";
const OWN_USER = "main-account-user";
const USER_DATA = "#cloud-config\n# first boot secret: wg-private-key-placeholder\n";
const HTTP_NOW = "2026-12-28T12:30:00.000Z";
const POOL_ID = "0a1b2c3d4e5f";
const POOL_TAG = `opscrew-pool-id:${POOL_ID}`;
const APP_TAGS = ["managed-by:opscrew", "opscrew-pool:shop", "opscrew-environment:prod"];

interface FakeInstance {
  id: number;
  label: string;
  status: string;
  created: string;
  type: string;
  region: string;
  ipv4: string[];
  tags: string[];
  firewallIds: number[];
  backups?: { enabled: boolean };
}

interface FakeFirewall {
  id: number;
  label: string;
  status: string;
  created: string;
  tags: string[];
  rules: {
    inbound_policy: string;
    outbound_policy: string;
    inbound: unknown[];
    outbound: unknown[];
  };
}

interface FakeAccount {
  username: string;
  restricted?: boolean;
  instances: FakeInstance[];
  firewalls: FakeFirewall[];
  placementGroups: { id: number; label: string }[];
  vlans: { label: string; region: string }[];
  /** Extra out-of-scope paths that return 200 instead of 401/403. */
  allowedNeedless: Set<string>;
}

const NEEDLESS_PATHS = [
  "/v4/account",
  "/v4/account/users",
  "/v4/profile/tokens",
  "/v4/profile/sshkeys",
  "/v4/volumes",
  "/v4/nodebalancers",
  "/v4/vpcs",
  "/v4/domains",
  "/v4/lke/clusters",
  "/v4/databases/instances",
  "/v4/object-storage/keys",
  "/v4/account/events",
  "/v4/longview/clients",
  "/v4/networking/ips",
];

class FakeLinode {
  readonly accounts: Record<string, FakeAccount> = {
    [poolToken]: {
      username: POOL_USER,
      restricted: false,
      instances: [],
      firewalls: [],
      placementGroups: [],
      vlans: [],
      allowedNeedless: new Set(),
    },
    [ownToken]: {
      username: OWN_USER,
      restricted: false,
      instances: [],
      firewalls: [],
      placementGroups: [],
      vlans: [],
      allowedNeedless: new Set(NEEDLESS_PATHS),
    },
  };
  /** When true, poolToken can read instances from ownToken's account (simulating same account). */
  sharedAccount = false;
  /** When true, POST /v4/linode/instances ignores firewall_id (simulating Linode Interfaces). */
  dropFirewallOnCreate = false;
  /** The account's own setting that puts backups on every new Linode, whatever the create says. */
  accountBackups = false;
  /** When true, a deleted Linode stays on the list as `deleting`, as it does for a while. */
  deletesSlowly = false;
  pageSize = 100;
  httpNow = HTTP_NOW;
  regions: Record<string, { id: string; capabilities: string[] }> = {
    "eu-central": { id: "eu-central", capabilities: ["Linodes", "Cloud Firewall", "Metadata"] },
    "us-old": { id: "us-old", capabilities: ["Linodes", "Cloud Firewall"] },
  };
  availability: Record<string, { region: string; plan: string; available: boolean }[]> = {
    "eu-central": [
      { region: "eu-central", plan: "g6-standard-1", available: true },
      { region: "eu-central", plan: "g8-dedicated-2", available: true },
      { region: "eu-central", plan: "g6-soldout-1", available: false },
    ],
    "us-old": [{ region: "us-old", plan: "g6-standard-1", available: true }],
  };
  types: {
    id: string;
    price: { hourly: number | null; monthly: number | null };
    region_prices?: { id: string; hourly: number | null; monthly: number | null }[];
  }[] = [
    {
      id: "g6-standard-1",
      price: { hourly: 0.018, monthly: 12 },
      region_prices: [{ id: "br-gru", hourly: 0.025, monthly: 17 }],
    },
    {
      id: "g8-dedicated-2",
      price: { hourly: 0.054, monthly: null },
      region_prices: [{ id: "eu-central", hourly: 0.06, monthly: null }],
    },
  ];
  #nextId = 1000;

  account(token = poolToken): FakeAccount {
    const acc = this.accounts[token];
    if (acc === undefined) throw new Error("unknown fake account");
    return acc;
  }

  addInstance(fields: Partial<FakeInstance> & { label: string }, token = poolToken): FakeInstance {
    this.#nextId += 1;
    const instance: FakeInstance = {
      id: this.#nextId,
      status: "running",
      created: "2026-12-28T10:00:00",
      type: "g6-standard-1",
      region: "eu-central",
      ipv4: ["192.168.128.10", "203.0.113.42"],
      tags: [],
      firewallIds: [],
      ...fields,
    };
    this.account(token).instances.push(instance);
    return instance;
  }

  addCopy(copy: string, fields: Partial<FakeInstance> = {}): FakeInstance {
    const fw = this.addFirewall({
      label: linodeFirewallLabel(POOL_ID, copy),
      created: "2026-12-28T09:59:50",
      tags: [...APP_TAGS, POOL_TAG, `opscrew-copy:${copy}`],
    });
    return this.addInstance({
      label: linodeInstanceLabel("shop", "prod", POOL_ID, copy),
      tags: [...APP_TAGS, POOL_TAG, `opscrew-copy:${copy}`],
      firewallIds: [fw.id],
      ...fields,
    });
  }

  addFirewall(fields: Partial<FakeFirewall> & { label: string }, token = poolToken): FakeFirewall {
    this.#nextId += 1;
    const fw: FakeFirewall = {
      id: this.#nextId,
      status: "enabled",
      created: "2026-12-28T12:25:00",
      tags: [...APP_TAGS, POOL_TAG],
      rules: {
        inbound_policy: "DROP",
        outbound_policy: "ACCEPT",
        inbound: [],
        outbound: [],
      },
      ...fields,
    };
    this.account(token).firewalls.push(fw);
    return fw;
  }

  answer(method: string, url: URL, token: string, body: unknown): Response {
    const acc = this.accounts[token];
    if (acc === undefined) {
      return this.#json(401, { errors: [{ reason: "Invalid Token" }] });
    }
    const path = url.pathname;

    if (path === "/v4/profile" && method === "GET") {
      const payload: Record<string, unknown> = { username: acc.username };
      if (acc.restricted !== undefined) payload.restricted = acc.restricted;
      return this.#json(200, payload);
    }

    if (path === "/v4/linode/types" && method === "GET") {
      return this.#page(this.types, url);
    }

    const regionAvail = path.match(/^\/v4\/regions\/([^/]+)\/availability$/);
    if (regionAvail && method === "GET") {
      const regionId = decodeURIComponent(regionAvail[1] ?? "");
      const rows = this.availability[regionId];
      if (rows === undefined) return this.#json(404, { errors: [{ reason: "Not found" }] });
      return this.#json(200, rows);
    }

    const regionOne = path.match(/^\/v4\/regions\/([^/]+)$/);
    if (regionOne && method === "GET") {
      const regionId = decodeURIComponent(regionOne[1] ?? "");
      const region = this.regions[regionId];
      if (region === undefined) return this.#json(404, { errors: [{ reason: "Not found" }] });
      return this.#json(200, region);
    }

    if (path === "/v4/placement/groups" && method === "GET") {
      return this.#page(acc.placementGroups, url);
    }
    if (path === "/v4/networking/vlans" && method === "GET") {
      return this.#page(acc.vlans, url);
    }

    if (NEEDLESS_PATHS.includes(path) && method === "GET") {
      if (acc.allowedNeedless.has(path)) return this.#json(200, { data: [] });
      return this.#json(401, {
        errors: [{ reason: "Your OAuth token is not authorized to use this endpoint." }],
      });
    }

    if (path === "/v4/networking/firewalls" && method === "GET") {
      return this.#page(acc.firewalls, url);
    }
    if (path === "/v4/networking/firewalls" && method === "POST") {
      const b = body as {
        label: string;
        rules: FakeFirewall["rules"];
        tags?: string[];
      };
      if (acc.firewalls.some((fw) => fw.label === b.label)) {
        return this.#json(400, {
          errors: [{ field: "label", reason: "Label must be unique among your firewalls" }],
        });
      }
      const fw = this.addFirewall(
        {
          label: b.label,
          created: this.httpNow.replace(/\.\d{3}Z$/, ""),
          tags: b.tags ?? [],
          rules: {
            inbound_policy: b.rules.inbound_policy,
            outbound_policy: b.rules.outbound_policy,
            inbound: b.rules.inbound ?? [],
            outbound: b.rules.outbound ?? [],
          },
        },
        token,
      );
      return this.#json(200, fw);
    }

    const fwOne = path.match(/^\/v4\/networking\/firewalls\/(\d+)$/);
    if (fwOne && method === "DELETE") {
      const id = Number(fwOne[1]);
      const idx = acc.firewalls.findIndex((fw) => fw.id === id);
      if (idx < 0) return this.#json(404, { errors: [{ reason: "Not found" }] });
      acc.firewalls.splice(idx, 1);
      return this.#json(200, {});
    }

    if (path === "/v4/linode/instances" && method === "GET") {
      const list = this.sharedAccount
        ? [...acc.instances, ...this.account(ownToken).instances]
        : acc.instances;
      return this.#page(list, url);
    }
    if (path === "/v4/linode/instances" && method === "POST") {
      const b = body as {
        label: string;
        type: string;
        region: string;
        tags?: string[];
        firewall_id?: number;
        backups_enabled?: boolean;
      };
      const firewallIds =
        !this.dropFirewallOnCreate && b.firewall_id !== undefined ? [b.firewall_id] : [];
      const inst = this.addInstance(
        {
          label: b.label,
          type: b.type,
          region: b.region,
          status: "provisioning",
          created: this.httpNow.replace(/\.\d{3}Z$/, ""),
          ipv4: ["203.0.113.99"],
          tags: b.tags ?? [],
          firewallIds,
          backups: { enabled: this.accountBackups || b.backups_enabled === true },
        },
        token,
      );
      return this.#json(200, inst);
    }

    const instFirewalls = path.match(/^\/v4\/linode\/instances\/(\d+)\/firewalls$/);
    if (instFirewalls && method === "GET") {
      const id = Number(instFirewalls[1]);
      const inst = acc.instances.find((i) => i.id === id);
      if (inst === undefined) return this.#json(404, { errors: [{ reason: "Not found" }] });
      const attached = acc.firewalls.filter((fw) => inst.firewallIds.includes(fw.id));
      return this.#page(attached, url);
    }

    const instOne = path.match(/^\/v4\/linode\/instances\/(\d+)$/);
    if (instOne) {
      const id = Number(instOne[1]);
      const pool = this.sharedAccount
        ? [...acc.instances, ...this.account(ownToken).instances]
        : acc.instances;
      const idx = acc.instances.findIndex((i) => i.id === id);
      const found = pool.find((i) => i.id === id);
      if (method === "GET") {
        if (found === undefined) return this.#json(404, { errors: [{ reason: "Not found" }] });
        return this.#json(200, found);
      }
      if (method === "DELETE") {
        if (idx < 0) return this.#json(404, { errors: [{ reason: "Not found" }] });
        const gone = acc.instances[idx] as FakeInstance;
        if (this.deletesSlowly) gone.status = "deleting";
        else acc.instances.splice(idx, 1);
        return this.#json(200, {});
      }
    }

    return this.#json(404, { errors: [{ reason: `Unhandled ${method} ${path}` }] });
  }

  #page<T>(items: T[], url: URL): Response {
    const page = Number(url.searchParams.get("page") ?? "1");
    const size = Math.min(Number(url.searchParams.get("page_size") ?? "100"), this.pageSize);
    const pages = items.length === 0 ? 1 : Math.ceil(items.length / size);
    const slice = items.slice((page - 1) * size, page * size);
    return this.#json(200, { data: slice, page, pages, results: items.length });
  }

  #json(status: number, body: unknown): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: {
        "content-type": "application/json",
        date: new Date(this.httpNow).toUTCString(),
      },
    });
  }
}

type Fault = "lost" | Response | ((token: string) => Response | undefined);

function setup(
  options: {
    linode?: FakeLinode;
    faults?: Record<string, Fault[]>;
    app?: string;
    environment?: string;
    location?: string;
    now?: () => Date;
  } = {},
) {
  const linode = options.linode ?? new FakeLinode();
  const faults = options.faults ?? {};
  const calls: { call: string; token: string; body: unknown }[] = [];
  const waits: number[] = [];
  const redactor = new Redactor();
  const pool = linodeServerPool({
    credentials: { [LINODE_CONTROLLER_TOKEN_ENV]: poolToken },
    app: options.app ?? "shop",
    environment: options.environment ?? "prod",
    poolId: POOL_ID,
    location: options.location ?? "eu-central",
    redactor,
    now: options.now ?? (() => new Date(HTTP_NOW)),
    sleep: async (ms) => {
      waits.push(ms);
    },
    fetch: async (input, init) => {
      const url = new URL(String(input));
      expect(url.origin).toBe("https://api.linode.com");
      const method = init?.method ?? "GET";
      const call = `${method} ${url.pathname}`;
      const token = (new Headers(init?.headers).get("authorization") ?? "").replace("Bearer ", "");
      const body = init?.body === undefined ? undefined : JSON.parse(String(init.body));
      calls.push({ call, token, body });
      const next = faults[call]?.shift();
      const fault = typeof next === "function" ? next(token) : next;
      if (fault instanceof Response) return fault;
      const response = linode.answer(method, url, token, body);
      if (fault === "lost") throw new TypeError("fetch failed");
      return response;
    },
  });
  return { pool, linode, calls, waits, redactor };
}

const refusal = (status: number, reason: string) =>
  new Response(JSON.stringify({ errors: [{ reason }] }), { status });
const failures = (count: number, status: number) =>
  Array.from({ length: count }, () => refusal(status, "Internal error"));

async function failure(promise: Promise<unknown>): Promise<OpsCrewError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(OpsCrewError);
  return error as OpsCrewError;
}

const web2 = { name: "web-2", serverType: "g6-standard-1", userData: USER_DATA };

describe("linodeServerPool helpers", () => {
  it("normalizes naive Akamai UTC timestamps by appending Z", () => {
    expect(normalizeLinodeUtc("2026-12-28T10:00:00")).toBe("2026-12-28T10:00:00.000Z");
    expect(normalizeLinodeUtc("2026-12-28T10:00:00Z")).toBe("2026-12-28T10:00:00.000Z");
    expect(normalizeLinodeUtc("2026-12-28T12:00:00+02:00")).toBe("2026-12-28T10:00:00.000Z");
    expect(() => normalizeLinodeUtc("not-a-date")).toThrow(OpsCrewError);
  });

  it("shortens long or double-dash instance labels deterministically without collisions", () => {
    expect(linodeInstanceLabel("shop", "prod", POOL_ID, "web-2")).toBe(
      `shop-prod-${POOL_ID}-web-2`,
    );
    const longApp = "very-long-application-name-for-production-workloads-extra";
    const shortened = linodeInstanceLabel(longApp, "production", POOL_ID, "web-2");
    expect(shortened.length).toBeLessThanOrEqual(64);
    expect(shortened).not.toContain("--");
    expect(linodeInstanceLabel(longApp, "production", POOL_ID, "web-2")).toBe(shortened);
    expect(linodeInstanceLabel(longApp, "production", POOL_ID, "web-3")).not.toBe(shortened);

    const a = linodeInstanceLabel("shop", "prod", POOL_ID, "web--2");
    const b = linodeInstanceLabel("shop", "prod", POOL_ID, "web-2");
    const c = linodeInstanceLabel("shop", "prod", POOL_ID, "web---2");
    expect(a).not.toContain("--");
    expect(c).not.toContain("--");
    expect(new Set([a, b, c]).size).toBe(3);
  });

  it("generates unique 3-32 char firewall labels with collision-free -- fallback", () => {
    expect(linodeFirewallLabel(POOL_ID, "web-2")).toBe(`op-${POOL_ID}-web-2`);
    const a = linodeFirewallLabel(POOL_ID, "web--2");
    const b = linodeFirewallLabel(POOL_ID, "web-2");
    const c = linodeFirewallLabel(POOL_ID, "web---2");
    for (const label of [a, b, c]) {
      expect(label.length).toBeGreaterThanOrEqual(3);
      expect(label.length).toBeLessThanOrEqual(32);
      expect(label).not.toContain("--");
    }
    expect(new Set([a, b, c]).size).toBe(3);
  });
});

describe("linodeServerPool credentials", () => {
  it("requires OPSCREW_CONTROLLER_LINODE_TOKEN and ignores LINODE_TOKEN", () => {
    expect(() =>
      linodeServerPool({
        credentials: { [LINODE_CONTROLLER_TOKEN_ENV]: " ", LINODE_TOKEN: ownToken },
        app: "shop",
        environment: "prod",
        poolId: POOL_ID,
        location: "eu-central",
      }),
    ).toThrow(`${LINODE_CONTROLLER_TOKEN_ENV} is not set`);
  });

  it("redacts the pool token and names its env var on 401", async () => {
    const { pool, linode, redactor } = setup();
    expect(redactor.redact(`secret=${poolToken}`)).not.toContain(poolToken);
    delete linode.accounts[poolToken];
    const error = await failure(pool.list());
    expect(error.code).toBe("CREDENTIALS_INVALID");
    expect(error.hint).toContain(LINODE_CONTROLLER_TOKEN_ENV);
    expect(error.message).not.toContain(poolToken);
  });
});

describe("list", () => {
  it("reads every page, filters by opscrew-pool-id, normalizes UTC, and extracts public IPv4", async () => {
    const { pool, linode } = setup();
    linode.pageSize = 1;
    const first = linode.addCopy("web-2");
    linode.addCopy("web-3", { status: "provisioning", ipv4: ["192.168.128.5"] });
    // Foreign instances without opscrew-pool-id:<poolId> must be excluded.
    linode.addInstance({
      label: "shop-prod-web-2",
      tags: [...APP_TAGS, "opscrew-copy:web-2"],
    });
    linode.addInstance({
      label: "shop-prod-ffffffffffff-web-2",
      tags: [...APP_TAGS, "opscrew-pool-id:ffffffffffff", "opscrew-copy:web-2"],
    });

    const { resources, readAt } = await pool.list();
    expect(resources).toEqual([
      {
        kind: "server",
        id: String(first.id),
        name: "web-2",
        serverType: "g6-standard-1",
        location: "eu-central",
        createdAt: "2026-12-28T10:00:00.000Z",
        ready: true,
        ipv4: "203.0.113.42",
      },
      expect.objectContaining({ name: "web-3", ready: false }),
    ]);
    expect(resources[1]).not.toHaveProperty("ipv4");
    expect(readAt).toBe(HTTP_NOW);
  });

  it("calls no server ready that lacks the pool's firewall, so none ever gets a copy", async () => {
    const { pool, linode } = setup();
    linode.addCopy("web-2");
    linode.addCopy("web-3", { firewallIds: [] });
    const foreign = linode.addFirewall({ label: "someone-elses", tags: [] });
    linode.addCopy("web-4", { firewallIds: [foreign.id] });
    const { resources } = await pool.list();
    expect(resources.map((r) => [r.name, r.kind === "server" && r.ready])).toEqual([
      ["web-2", true],
      ["web-3", false],
      ["web-4", false],
    ]);
  });

  it("says that a server with paid backups may get no copy", async () => {
    const { pool, linode } = setup();
    linode.addCopy("web-2");
    linode.addCopy("web-3").backups = { enabled: true };
    const { resources } = await pool.list();
    expect(resources.map((r) => [r.name, r.kind === "server" && r.unfit === true])).toEqual([
      ["web-2", false],
      ["web-3", true],
    ]);
  });

  it("gives no list at all when a server's firewall can't be read", async () => {
    const { pool, linode } = setup({
      faults: { "GET /v4/linode/instances/1002/firewalls": failures(3, 500) },
    });
    linode.addCopy("web-2");
    expect((await failure(pool.list())).code).toBe("PROVIDER_ERROR");
  });

  it("refuses corrupted pagination (wrong page number)", async () => {
    const { pool } = setup({
      faults: {
        "GET /v4/linode/instances": [
          new Response(JSON.stringify({ data: [], page: 2, pages: 2, results: 0 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        ],
      },
    });
    const error = await failure(pool.list());
    expect(error.code).toBe("PROVIDER_ERROR");
    expect(error.message).toContain("returned page 2");
  });
});

describe("create", () => {
  it("creates deny-all firewall, creates Linode with legacy_config + firewall_id, verifies attachment, and redacts secrets", async () => {
    const { pool, linode, calls, redactor } = setup();
    const created = await pool.create(web2);

    expect(created).toMatchObject({
      kind: "server",
      name: "web-2",
      serverType: "g6-standard-1",
      location: "eu-central",
      ready: false,
      ipv4: "203.0.113.99",
    });

    const fwCall = calls.find((c) => c.call === "POST /v4/networking/firewalls");
    expect(fwCall?.body).toMatchObject({
      label: linodeFirewallLabel(POOL_ID, "web-2"),
      rules: { inbound_policy: "DROP", outbound_policy: "ACCEPT", inbound: [] },
    });

    const createCall = calls.find((c) => c.call === "POST /v4/linode/instances");
    const createBody = createCall?.body as Record<string, unknown>;
    expect(createBody).toMatchObject({
      region: "eu-central",
      type: "g6-standard-1",
      image: "linode/ubuntu24.04",
      interface_generation: "legacy_config",
      backups_enabled: false,
      booted: true,
      private_ip: false,
    });
    expect(typeof createBody.firewall_id).toBe("number");
    const tags = createBody.tags as string[];
    expect(tags).toContain("managed-by:opscrew");
    expect(tags).toContain(POOL_TAG);
    expect(tags).toContain("opscrew-copy:web-2");
    expect(tags).toContain("opscrew-pool:shop");
    expect(tags).toContain("opscrew-environment:prod");
    expect(tags.some((t) => t.startsWith("opscrew-app:"))).toBe(false);

    const authKeys = createBody.authorized_keys as string[];
    expect(authKeys).toHaveLength(1);
    expect(authKeys[0]).toMatch(/^ssh-ed25519 /);

    const rootPass = createBody.root_pass as string;
    expect(rootPass.length).toBeGreaterThanOrEqual(24);
    expect(redactor.redact(`root_pass=${rootPass}`)).not.toContain(rootPass);

    const metadata = createBody.metadata as { user_data: string };
    expect(Buffer.from(metadata.user_data, "base64").toString("utf8")).toBe(USER_DATA);
    expect(redactor.redact(metadata.user_data)).not.toContain(metadata.user_data);

    // Verified post-create firewall attachment
    expect(calls.some((c) => c.call === `GET /v4/linode/instances/${created.id}/firewalls`)).toBe(
      true,
    );
    expect(linode.account().instances).toHaveLength(1);
  });

  it("deletes the newly created Linode and fails closed if post-create firewall check shows unattached", async () => {
    const linode = new FakeLinode();
    linode.dropFirewallOnCreate = true;
    const { pool, calls } = setup({ linode });

    const error = await failure(pool.create(web2));
    expect(error.code).toBe("PROVIDER_ERROR");
    expect(error.message).toContain("could not confirm its deny-all firewall");
    expect(error.message).toContain("server was deleted");
    expect(linode.account().instances).toHaveLength(0);
    expect(calls.some((c) => c.call.startsWith("DELETE /v4/linode/instances/"))).toBe(true);
  });

  it("looks for the firewall again before it gives a billed server up", async () => {
    const linode = new FakeLinode();
    // PoolClient repeats a GET twice on a 5xx, so three failures are one look.
    const { pool, calls } = setup({
      linode,
      faults: { "GET /v4/linode/instances/1002/firewalls": failures(6, 503) },
    });
    expect((await pool.create(web2)).id).toBe("1002");
    expect(linode.account().instances).toHaveLength(1);
    expect(calls.some((c) => c.call.startsWith("DELETE "))).toBe(false);
  });

  it("deletes the server when its firewall can't be read at all, frees the name, and says when it was made", async () => {
    const { pool, linode, calls } = setup({
      faults: { "GET /v4/linode/instances/1002/firewalls": failures(60, 500) },
    });
    const error = await failure(pool.create(web2));
    expect(error.message).toContain("could not confirm its deny-all firewall");
    expect(error.message).toContain("so the server was deleted");
    // The controller waits for the end of the hour that this server is billed for.
    expect(error).toBeInstanceOf(UnusableServerError);
    expect((error as UnusableServerError).madeAt).toBe(HTTP_NOW);
    expect(linode.account().instances).toHaveLength(0);
    expect(linode.account().firewalls).toHaveLength(0);
    expect(calls.some((c) => c.call === "DELETE /v4/linode/instances/1002")).toBe(true);
  });

  it("deletes a server that the account's own setting put paid backups on, and says which setting", async () => {
    const linode = new FakeLinode();
    linode.accountBackups = true;
    const { pool } = setup({ linode });
    const error = await failure(pool.create(web2));
    expect(error).toBeInstanceOf(UnusableServerError);
    expect(error.message).toContain("paid backups");
    expect(error.message).toContain("so the server was deleted");
    expect(error.hint).toContain("Account Settings");
    expect(linode.account().instances).toHaveLength(0);
    expect(linode.account().firewalls).toHaveLength(0);
  });

  it("never takes the firewall of another create at the same moment for its own", async () => {
    const linode = new FakeLinode();
    const { pool } = setup({
      linode,
      faults: {
        "POST /v4/networking/firewalls": [
          // The other create's firewall arrives first, and this one gets no answer.
          () => {
            linode.addFirewall({
              label: linodeFirewallLabel(POOL_ID, "web-2"),
              tags: [...APP_TAGS, POOL_TAG, "opscrew-copy:web-2", "opscrew-lock:0123456789abcdef"],
            });
            return refusal(504, "Gateway timeout");
          },
        ],
      },
    });
    const error = await failure(pool.create(web2));
    expect(error.message).toContain("may have made the server web-2 already");
    expect(linode.account().instances).toHaveLength(0);
  });

  it("goes on with its own firewall when only the answer to that was lost", async () => {
    const { pool, linode } = setup({ faults: { "POST /v4/networking/firewalls": ["lost"] } });
    expect((await pool.create(web2)).name).toBe("web-2");
    expect(linode.account().firewalls).toHaveLength(1);
  });

  it("checks a server that stands already: one without the firewall is deleted, not used", async () => {
    const linode = new FakeLinode();
    linode.addCopy("web-2", { firewallIds: [] });
    const { pool, calls } = setup({ linode });
    const error = await failure(pool.create(web2));
    expect(error.message).toContain("so the server was deleted");
    expect(linode.account().instances).toHaveLength(0);
    expect(calls.some((c) => c.call === "POST /v4/linode/instances")).toBe(false);
  });

  it("makes none, and takes none for its own, while Akamai still deletes the last one", async () => {
    const linode = new FakeLinode();
    linode.addCopy("web-2", { status: "deleting" });
    const { pool, calls } = setup({ linode });
    const error = await failure(pool.create(web2));
    expect(error.message).toContain("is still deleting the server web-2");
    expect(calls.every((c) => c.call.startsWith("GET "))).toBe(true);
  });

  describe("when the server without a confirmed firewall can't be deleted", () => {
    /** A create whose firewall is never attached, with these answers to the DELETE of the server. */
    const unattached = (answers: Fault[]) => {
      const linode = new FakeLinode();
      linode.dropFirewallOnCreate = true;
      return setup({ linode, faults: { "DELETE /v4/linode/instances/1002": answers } });
    };

    it("says that it still exists and costs money, never that it was deleted", async () => {
      const { pool, linode } = unattached([refusal(403, "Unauthorized")]);
      const error = await failure(pool.create(web2));
      expect(linode.account().instances).toHaveLength(1);
      expect(error.message).toContain("could not delete the server");
      expect(error.message).toContain("costs money");
      expect(error.message).toContain("Unauthorized");
      expect(error.message).not.toContain("was deleted");
      expect(error.hint).toContain("1002");
    });

    it("asks again while Akamai is still busy making it, or its answer was lost", async () => {
      const { pool, linode, calls } = unattached([
        refusal(400, "Linode busy."),
        refusal(400, "Linode busy."),
        "lost",
      ]);
      const error = await failure(pool.create(web2));
      expect(error.message).toContain("so the server was deleted");
      expect(linode.account().instances).toHaveLength(0);
      expect(
        calls.filter((c) => c.call === "DELETE /v4/linode/instances/1002").length,
      ).toBeGreaterThanOrEqual(3);
    });

    it("gives up on one that stays busy, and says so", async () => {
      const busy = Array.from({ length: 20 }, () => refusal(400, "Linode busy."));
      const { pool, linode } = unattached(busy);
      const error = await failure(pool.create(web2));
      expect(linode.account().instances).toHaveLength(1);
      expect(error.message).toContain("could not delete the server");
    });
  });

  it("is idempotent when the copy already exists and enforces type/location via requireAsked", async () => {
    const { pool, linode, calls } = setup();
    const existing = linode.addCopy("web-2");
    const got = await pool.create(web2);
    expect(got.id).toBe(String(existing.id));
    expect(calls.some((c) => c.call === "POST /v4/linode/instances")).toBe(false);

    const wrongType = await failure(pool.create({ ...web2, serverType: "g8-dedicated-2" }));
    expect(wrongType.code).toBe("PROVIDER_ERROR");
    expect(wrongType.message).toContain("already has a server web-2");
  });

  it("refuses user_data exceeding 65,535 base64 bytes before calling the API", async () => {
    const { pool, calls } = setup();
    const huge = "x".repeat(50_000); // > 65,535 bytes in base64
    const error = await failure(pool.create({ ...web2, userData: huge }));
    expect(error.code).toBe("PROVIDER_ERROR");
    expect(error.message).toContain("65535");
    expect(calls).toHaveLength(0);
  });

  it("releases the firewall lock immediately on a clean 4xx refusal", async () => {
    const { pool, linode } = setup({
      faults: {
        "POST /v4/linode/instances": [
          new Response(JSON.stringify({ errors: [{ reason: "Account limit reached" }] }), {
            status: 400,
            headers: { "content-type": "application/json" },
          }),
        ],
      },
    });
    const error = await failure(pool.create(web2));
    expect(error.message).toContain("Account limit reached");
    expect(linode.account().firewalls).toHaveLength(0);
  });

  it("recovers from a lost answer on create via createOnce, or holds the firewall lock when unseen", async () => {
    const { pool, linode } = setup({
      faults: { "POST /v4/linode/instances": ["lost"] },
    });
    const created = await pool.create(web2);
    expect(created.name).toBe("web-2");
    expect(linode.account().instances).toHaveLength(1);

    // Lost answer where server never appears: firewall lock stays in place.
    const { pool: pool2, linode: linode2 } = setup({
      faults: {
        "POST /v4/linode/instances": [
          new Response(JSON.stringify({ errors: [{ reason: "Gateway timeout" }] }), {
            status: 504,
          }),
        ],
      },
    });
    await failure(pool2.create(web2));
    expect(linode2.account().firewalls).toHaveLength(1);
    expect(linode2.account().instances).toHaveLength(0);
  });

  it("measures the 15-minute NAME_HELD_MS firewall lock against Akamai HTTP Date, not local wall clock", async () => {
    const linode = new FakeLinode();
    // Firewall created 5 minutes before HTTP_NOW (12:25 vs 12:30).
    linode.addFirewall({
      label: linodeFirewallLabel(POOL_ID, "web-2"),
      created: "2026-12-28T12:25:00",
    });
    // Local wall clock is skewed 2 hours ahead (14:30), yet lock MUST STILL HOLD because HTTP Date is 12:30!
    const { pool } = setup({
      linode,
      now: () => new Date("2026-12-28T14:30:00.000Z"),
    });
    const held = await failure(pool.create(web2));
    expect(held.message).toContain("may have made the server web-2 already");
    expect(linode.account().firewalls).toHaveLength(1);

    // Now advance HTTP Date past 15 minutes (12:46), while local wall clock is skewed 2 hours behind (10:30):
    // Lock MUST EXPIRE and delete the stale firewall!
    linode.httpNow = "2026-12-28T12:46:00.000Z";
    const { pool: pool2 } = setup({
      linode,
      now: () => new Date("2026-12-28T10:30:00.000Z"),
    });
    const expired = await failure(pool2.create(web2));
    expect(expired.message).toContain("left its firewall");
    expect(expired.message).toContain("OpsCrew deleted the firewall");
    expect(linode.account().firewalls).toHaveLength(0);
  });

  it("refuses a tampered or disabled firewall", async () => {
    const linode = new FakeLinode();
    linode.addFirewall({
      label: linodeFirewallLabel(POOL_ID, "web-2"),
      rules: { inbound_policy: "ACCEPT", outbound_policy: "ACCEPT", inbound: [], outbound: [] },
    });
    const { pool } = setup({ linode });
    const err1 = await failure(pool.create(web2));
    expect(err1.message).toContain("no longer drops all inbound traffic");

    const fw = linode.account().firewalls[0];
    if (fw === undefined) throw new Error("expected firewall");
    fw.rules.inbound_policy = "DROP";
    fw.status = "disabled";
    const err2 = await failure(pool.create(web2));
    expect(err2.message).toContain("is not enabled");
  });
});

describe("delete", () => {
  it("deletes only pool instances of the named copy and removes its firewall", async () => {
    const { pool, linode } = setup();
    linode.addCopy("web-2");
    linode.addCopy("web-3");
    linode.addInstance({
      label: "foreign-web-2",
      tags: [...APP_TAGS, "opscrew-copy:web-2"],
    });

    expect(await pool.delete("web-2")).toEqual([]);
    expect(linode.account().instances.map((i) => i.label)).toEqual([
      linodeInstanceLabel("shop", "prod", POOL_ID, "web-3"),
      "foreign-web-2",
    ]);
    expect(linode.account().firewalls.map((f) => f.label)).toEqual([
      linodeFirewallLabel(POOL_ID, "web-3"),
    ]);
  });

  it("ignores 404 and tolerates transient busy/cloning refusal via DeleteSteps", async () => {
    const { pool, linode } = setup({
      faults: {
        "DELETE /v4/linode/instances/1002": [
          new Response(
            JSON.stringify({ errors: [{ reason: "Linode is currently being cloned" }] }),
            {
              status: 400,
              headers: { "content-type": "application/json" },
            },
          ),
        ],
      },
    });
    linode.addCopy("web-2");
    const left = await pool.delete("web-2");
    expect(left).toHaveLength(1);
    expect(left[0]?.name).toBe("web-2");

    // 404 is ignored cleanly
    const { pool: pool404, linode: linode404 } = setup({
      faults: {
        "DELETE /v4/linode/instances/1002": [
          new Response(JSON.stringify({ errors: [{ reason: "Not found" }] }), {
            status: 404,
            headers: { "content-type": "application/json" },
          }),
        ],
      },
    });
    const inst = linode404.addCopy("web-2");
    // Remove from fake list before second list() so it's gone
    const delPromise = pool404.delete("web-2");
    expect(inst.id).toBe(1002);
    // The 404 on DELETE is ignored; instance still in fake list so returned in left without throwing.
    expect(await delPromise).toHaveLength(1);
  });

  it("frees the name as soon as the delete is accepted, though Akamai lists the server for a while", async () => {
    const linode = new FakeLinode();
    linode.deletesSlowly = true;
    linode.addCopy("web-2");
    const { pool, calls } = setup({ linode });
    expect(await pool.delete("web-2")).toMatchObject([{ name: "web-2", ready: false }]);
    expect(linode.account().firewalls).toHaveLength(0);
    // The next call doesn't ask again for what is on its way.
    await pool.delete("web-2");
    expect(calls.filter((c) => c.call === "DELETE /v4/linode/instances/1002")).toHaveLength(1);

    linode.account().instances.length = 0;
    expect((await pool.create(web2)).name).toBe("web-2");
  });

  it("keeps the firewall of a server it couldn't delete, and of a create that may still bring one", async () => {
    const linode = new FakeLinode();
    linode.addCopy("web-2");
    const { pool } = setup({
      linode,
      faults: { "DELETE /v4/linode/instances/1002": [refusal(403, "Unauthorized")] },
    });
    await failure(pool.delete("web-2"));
    expect(linode.account().firewalls).toHaveLength(1);

    // Made after the server that is deleted: a create without an answer has the name.
    const later = new FakeLinode();
    later.addCopy("web-2");
    const [firewall] = later.account().firewalls;
    if (firewall === undefined) throw new Error("expected firewall");
    firewall.created = "2026-12-28T12:25:00";
    expect(await setup({ linode: later }).pool.delete("web-2")).toEqual([]);
    expect(later.account().firewalls).toHaveLength(1);
  });

  it.each([
    ["at once", false],
    ["slowly", true],
  ])(
    "deletes the old firewalls of creates that never brought a server, with the last server (it goes %s)",
    async (_how, slowly) => {
      const linode = new FakeLinode();
      linode.deletesSlowly = slowly;
      linode.addCopy("web-2");
      linode.addCopy("web-3");
      const lost = (copy: string, created: string, tags = [...APP_TAGS, POOL_TAG]) =>
        linode.addFirewall({ label: linodeFirewallLabel(POOL_ID, copy), created, tags });
      lost("web-4", "2026-12-28T11:00:00");
      lost("web-5", "2026-12-28T12:25:00");
      lost("other", "2026-12-28T11:00:00", ["managed-by:someone"]);
      const { pool } = setup({ linode });
      const labels = () => linode.account().firewalls.map(({ label }) => label);

      await pool.delete("web-2");
      expect(labels()).toContain(linodeFirewallLabel(POOL_ID, "web-4"));
      await pool.delete("web-3");
      expect(labels()).toEqual(["web-5", "other"].map((c) => linodeFirewallLabel(POOL_ID, c)));
    },
  );

  it("respects NAME_HELD_MS via HTTP Date when cleaning up an orphan firewall", async () => {
    const linode = new FakeLinode();
    linode.addFirewall({
      label: linodeFirewallLabel(POOL_ID, "web-2"),
      created: "2026-12-28T12:25:00",
    });
    const { pool } = setup({ linode });
    // Young lock (< 15 min) with no seen instance: keep firewall.
    expect(await pool.delete("web-2")).toEqual([]);
    expect(linode.account().firewalls).toHaveLength(1);

    // Expired lock (> 15 min by HTTP Date): delete firewall.
    linode.httpNow = "2026-12-28T12:46:00.000Z";
    expect(await pool.delete("web-2")).toEqual([]);
    expect(linode.account().firewalls).toHaveLength(0);
  });
});

describe("hourlyPrice", () => {
  it("returns base hourly USD price and regional override (including monthly: null hourly-only plans)", async () => {
    const { pool } = setup();
    expect(await pool.hourlyPrice("g6-standard-1")).toEqual({ amount: 0.018, currency: "USD" });
    expect(await pool.hourlyPrice("g8-dedicated-2")).toEqual({ amount: 0.06, currency: "USD" });
  });

  it("never leaks base hourly price when regional override has hourly: null", async () => {
    const linode = new FakeLinode();
    linode.types.push({
      id: "g6-null-override",
      price: { hourly: 0.05, monthly: 30 },
      region_prices: [{ id: "eu-central", hourly: null, monthly: null }],
    });
    linode.availability["eu-central"]?.push({
      region: "eu-central",
      plan: "g6-null-override",
      available: true,
    });
    const { pool } = setup({ linode });
    const error = await failure(pool.hourlyPrice("g6-null-override"));
    expect(error.code).toBe("PROVIDER_ERROR");
    expect(error.message).toContain("has no hourly price");
  });

  it("refuses unavailable plans and regions without Metadata capability", async () => {
    const { pool } = setup();
    const soldOut = await failure(pool.hourlyPrice("g6-soldout-1"));
    expect(soldOut.code).toBe("PROVIDER_ERROR");
    expect(soldOut.message).toContain("doesn't offer g6-soldout-1");

    const { pool: noMeta } = setup({ location: "us-old" });
    const metaErr = await failure(noMeta.hourlyPrice("g6-standard-1"));
    expect(metaErr.code).toBe("PROVIDER_ERROR");
    expect(metaErr.message).toContain("does not support Metadata");
  });
});

describe("probe", () => {
  it("passes when pool token is isolated in a dedicated unrestricted second account", async () => {
    const { pool, linode } = setup();
    linode.addCopy("web-2");
    linode.addInstance({ label: "main-app-server" }, ownToken);

    expect(await pool.probe({ LINODE_TOKEN: ownToken })).toEqual({ ok: true });
  });

  it("throws CREDENTIALS_MISSING when LINODE_TOKEN is absent", async () => {
    const { pool } = setup();
    const error = await failure(pool.probe({}));
    expect(error.code).toBe("CREDENTIALS_MISSING");
  });

  it("refuses when pool token equals LINODE_TOKEN without leaking either token", async () => {
    const { pool } = setup();
    const res = await pool.probe({ LINODE_TOKEN: poolToken });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reason).toContain("LINODE_TOKEN");
      expect(res.reason).not.toContain(poolToken);
    }
  });

  it("refuses restricted: true sub-users and missing restricted field (fail closed)", async () => {
    const linode = new FakeLinode();
    linode.addInstance({ label: "main-app-server" }, ownToken);
    linode.account(poolToken).restricted = true;
    const { pool } = setup({ linode });
    const resTrue = await pool.probe({ LINODE_TOKEN: ownToken });
    expect(resTrue.ok).toBe(false);
    if (!resTrue.ok) expect(resTrue.reason).toContain("restricted Akamai sub-user");

    linode.account(poolToken).restricted = undefined;
    const resMissing = await pool.probe({ LINODE_TOKEN: ownToken });
    expect(resMissing.ok).toBe(false);
    if (!resMissing.ok)
      expect(resMissing.reason).toContain("could not be confirmed as an unrestricted user");
  });

  it("refuses when profile username matches LINODE_TOKEN profile username", async () => {
    const linode = new FakeLinode();
    linode.account(poolToken).username = OWN_USER;
    linode.addInstance({ label: "main-app-server" }, ownToken);
    const { pool } = setup({ linode });
    const res = await pool.probe({ LINODE_TOKEN: ownToken });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toContain(OWN_USER);
  });

  it("refuses foreign instances, namesake instances, foreign firewalls, placement groups, and VLANs", async () => {
    const linode = new FakeLinode();
    linode.addInstance({ label: "main-app-server" }, ownToken);
    linode.addInstance({ label: "other-server", tags: [] });
    linode.addInstance({ label: "shop-prod-ffffffffffff-web-2", tags: [...APP_TAGS] });
    linode.addFirewall({ label: "foreign-fw", tags: [] });
    linode.account(poolToken).placementGroups.push({ id: 55, label: "pg-1" });
    linode.account(poolToken).vlans.push({ label: "vlan-1", region: "eu-central" });

    const { pool } = setup({ linode });
    const res = await pool.probe({ LINODE_TOKEN: ownToken });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reason).toContain("other-server");
      expect(res.reason).toContain("shop-prod-ffffffffffff-web-2");
      expect(res.reason).toContain("without the id of this pool");
      expect(res.reason).toContain("foreign-fw");
      expect(res.reason).toContain("pg-1");
      expect(res.reason).toContain("vlan-1");
    }
  });

  it("refuses when pool token can read the outside Linode", async () => {
    const linode = new FakeLinode();
    linode.sharedAccount = true;
    linode.addInstance({ label: "main-app-server" }, ownToken);
    const { pool } = setup({ linode });
    const res = await pool.probe({ LINODE_TOKEN: ownToken });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toContain("main-app-server");
  });

  it("refuses when any out-of-scope product endpoint is readable", async () => {
    const linode = new FakeLinode();
    linode.addInstance({ label: "main-app-server" }, ownToken);
    linode.account(poolToken).allowedNeedless.add("/v4/profile/tokens");
    linode.account(poolToken).allowedNeedless.add("/v4/volumes");
    const { pool } = setup({ linode });
    const res = await pool.probe({ LINODE_TOKEN: ownToken });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reason).toContain("API tokens");
      expect(res.reason).toContain("volumes");
    }
  });

  it("throws PHASE_PRECONDITION when LINODE_TOKEN account has no outside Linode", async () => {
    const { pool } = setup();
    const error = await failure(pool.probe({ LINODE_TOKEN: ownToken }));
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain("no Linode outside this pool");
  });

  it("throws PROVIDER_ERROR on unexpected 500 from an out-of-scope endpoint and leaks zero secrets", async () => {
    const linode = new FakeLinode();
    linode.addInstance({ label: "main-app-server" }, ownToken);
    const { pool } = setup({
      linode,
      faults: {
        "GET /v4/volumes": [
          new Response(JSON.stringify({ errors: [{ reason: `oops ${poolToken} ${ownToken}` }] }), {
            status: 500,
            headers: { "content-type": "application/json" },
          }),
          new Response(JSON.stringify({ errors: [{ reason: `oops ${poolToken} ${ownToken}` }] }), {
            status: 500,
            headers: { "content-type": "application/json" },
          }),
          new Response(JSON.stringify({ errors: [{ reason: `oops ${poolToken} ${ownToken}` }] }), {
            status: 500,
            headers: { "content-type": "application/json" },
          }),
        ],
      },
    });
    const error = await failure(pool.probe({ LINODE_TOKEN: ownToken }));
    expect(error.code).toBe("PROVIDER_ERROR");
    expect(error.message).not.toContain(poolToken);
    expect(error.message).not.toContain(ownToken);
  });
});
