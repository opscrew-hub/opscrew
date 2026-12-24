import type { ServerPoolApi } from "@opscrew/contracts";
import { OpsCrewError, Redactor } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { hetznerServerPool } from "./pool";

const poolToken = fakeSecret("hcloud-token", "pool");
const ownToken = fakeSecret("hcloud-token", "own");
const rootPassword = fakeSecret("hcloud-token", "root password");
const USER_DATA = "#!/bin/sh\necho first boot\n";

const POOL_ID = "0a1b2c3d4e5f";
/** What another project of the user can have too: its app has the same name and environment. */
const NAMESAKE = {
  "managed-by": "opscrew",
  "opscrew-pool": "shop",
  "opscrew-environment": "prod",
};
const POOLS = { ...NAMESAKE, "opscrew-pool-id": POOL_ID };
/** The labels of a server that isn't this pool's, with the same app, environment and copy. */
const FOREIGN: [string, Record<string, string>][] = [
  ["no pool id", { ...NAMESAKE, "opscrew-copy": "web-2" }],
  [
    "another pool's id",
    { ...NAMESAKE, "opscrew-pool-id": "ffffffffffff", "opscrew-copy": "web-2" },
  ],
];

interface Item {
  id: number;
  name: string;
  labels: Record<string, string>;
  [field: string]: unknown;
}

const NOT_ITS_OWN: typeof FOREIGN = [["no labels", {}], ...FOREIGN];

/** A Hetzner project, as far as a pool's calls see it. Both APIs' hosts read the same lists. */
class FakeProject {
  readonly lists: Record<string, Item[]> = {
    servers: [],
    primary_ips: [],
    volumes: [],
    networks: [],
    firewalls: [],
    ssh_keys: [],
    images: [],
    load_balancers: [],
    floating_ips: [],
    certificates: [],
    placement_groups: [],
    zones: [],
    isos: [{ id: 1, name: "debian.iso", labels: {}, type: "public" }],
    storage_boxes: [],
    inference_tokens: [],
  };
  pageSize = 50;
  pricing: unknown = {
    currency: "EUR",
    server_types: [
      {
        name: "cpx22",
        prices: [
          { location: "fsn1", price_hourly: { net: "0.0900000000", gross: "0.1000000000" } },
          { location: "nbg1", price_hourly: { net: "0.0120000000", gross: "0.0142800000" } },
        ],
      },
    ],
    primary_ips: [
      { type: "ipv6", prices: [{ location: "nbg1", price_hourly: { net: "0", gross: "0" } }] },
      {
        type: "ipv4",
        prices: [
          { location: "nbg1", price_hourly: { net: "0.0008000000", gross: "0.0009520000" } },
        ],
      },
    ],
  };
  #id: number;

  /** Ids are unique at Hetzner, so two projects start at different ones. */
  constructor(firstId = 101) {
    this.#id = firstId - 1;
  }

  add(list: string, name: string, fields: Partial<Item> = {}): Item {
    const id = ++this.#id;
    const more: Record<string, unknown> =
      list === "servers"
        ? {
            status: "running",
            created: "2026-12-23T10:00:00+00:00",
            server_type: { name: "cpx22" },
            location: { name: "nbg1" },
            public_net: { ipv4: { id: 1, ip: "192.0.2.7" }, ipv6: null },
          }
        : list === "primary_ips"
          ? { location: { name: "nbg1" }, assignee_id: null, auto_delete: true, ip: "192.0.2.7" }
          : {};
    const item: Item = { id, name, labels: {}, ...more, ...fields };
    this.lists[list]?.push(item);
    return item;
  }

  /** A server of the pool with its address, as an earlier create left them. */
  addCopy(name: string): Item {
    const labels = { ...POOLS, "opscrew-copy": name };
    const server = this.add("servers", `shop-${name}`, { labels });
    this.add("primary_ips", `shop-${name}`, { labels, assignee_id: server.id });
    return server;
  }

  names(list: string): string[] {
    return (this.lists[list] ?? []).map((item) => item.name);
  }

  answer(method: string, url: URL, body: Record<string, unknown> | undefined): Response {
    const [list = "", id] = url.pathname.replace("/v1/", "").split("/");
    if (list === "pricing") return json(200, { pricing: this.pricing });
    const items = this.lists[list];
    if (items === undefined) return refusal(404, "not_found");
    if (method === "POST") return this.#create(list, items, body ?? {});
    if (id !== undefined) {
      const index = items.findIndex((item) => item.id === Number(id));
      const item = items[index];
      if (item === undefined) return refusal(404, "not_found");
      if (method !== "DELETE") return json(200, { [list.slice(0, -1)]: item });
      if (list === "primary_ips" && item.assignee_id !== null)
        return refusal(422, "must_be_unassigned");
      items.splice(index, 1);
      if (list !== "servers") return new Response(null, { status: 204 });
      const ips = this.lists.primary_ips ?? [];
      this.lists.primary_ips = ips.filter((ip) => ip.assignee_id !== item.id || !ip.auto_delete);
      return json(200, { action: { id: 1, status: "running" } });
    }
    return this.#page(list, items, url.searchParams);
  }

  #page(list: string, items: Item[], query: URLSearchParams): Response {
    const wanted = (query.get("label_selector") ?? "").split(",").filter((part) => part !== "");
    const type = query.get("type");
    const found = items.filter(
      (item) =>
        wanted.every((part) => {
          const [key = "", value] = part.split("=");
          return item.labels[key] === value;
        }) &&
        (type === null || item.type === type),
    );
    const page = Number(query.get("page"));
    const last = Math.max(1, Math.ceil(found.length / this.pageSize));
    return json(200, {
      [list]: found.slice((page - 1) * this.pageSize, page * this.pageSize),
      meta: {
        pagination: {
          page,
          per_page: this.pageSize,
          previous_page: page > 1 ? page - 1 : null,
          next_page: page < last ? page + 1 : null,
          last_page: last,
          total_entries: found.length,
        },
      },
    });
  }

  #create(list: string, items: Item[], body: Record<string, unknown>): Response {
    const name = String(body.name);
    if (items.some((item) => item.name === name)) return refusal(409, "uniqueness_error");
    const labels = body.labels as Record<string, string>;
    if (list === "primary_ips") {
      return json(201, { primary_ip: this.add(list, name, { labels }) });
    }
    const ip = (body.public_net as { ipv4: number }).ipv4;
    const address = this.lists.primary_ips?.find((one) => one.id === ip);
    const server = this.add(list, name, {
      labels,
      status: "initializing",
      server_type: { name: body.server_type },
    });
    if (address !== undefined) address.assignee_id = server.id;
    return json(201, { server, action: { id: 2 }, root_password: rootPassword });
  }
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", date: "Wed, 23 Dec 2026 12:30:00 GMT" },
  });
}

function refusal(status: number, code: string, message = `refused: ${code}`): Response {
  return json(status, { error: { code, message } });
}

/**
 * What happens to a request: `lost` is carried out and its answer lost; a response replaces it; a
 * function runs just before it, and may answer it.
 */
type Fault = "lost" | Response | (() => Response | undefined);

interface Setup {
  project?: FakeProject;
  /** The project of OpsCrew's own token. */
  own?: FakeProject;
  /** By `<METHOD> <path>`: the fault of each such request in turn, then none. */
  faults?: Record<string, Fault[]>;
}

function setup({
  project = new FakeProject(),
  own = new FakeProject(5001),
  faults = {},
}: Setup = {}) {
  const calls: { call: string; host: string; body: Record<string, unknown> | undefined }[] = [];
  const waits: number[] = [];
  const redactor = new Redactor();
  const pool: ServerPoolApi = hetznerServerPool({
    credentials: { OPSCREW_CONTROLLER_HCLOUD_TOKEN: poolToken },
    app: "shop",
    environment: "prod",
    poolId: POOL_ID,
    location: "nbg1",
    redactor,
    sleep: async (ms) => void waits.push(ms),
    fetch: async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      const call = `${method} ${url.pathname.replace("/v1", "")}`;
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ call, host: url.host, body });
      const secret = new Headers(init?.headers).get("authorization");
      const seen = secret === `Bearer ${poolToken}` ? project : own;
      const next = faults[call]?.shift();
      const fault = typeof next === "function" ? next() : next;
      if (fault instanceof Response) return fault;
      const response = seen.answer(method, url, body);
      if (fault === "lost") throw new TypeError("fetch failed");
      return response;
    },
  });
  const made = (call: string) => calls.filter((one) => one.call === call);
  return { pool, project, own, calls, made, waits, redactor };
}

async function failure(promise: Promise<unknown>): Promise<OpsCrewError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(OpsCrewError);
  return error as OpsCrewError;
}

const web2 = { name: "web-2", serverType: "cpx22", userData: USER_DATA };

describe("hetznerServerPool", () => {
  it("needs the pool's own token", () => {
    const make = () =>
      hetznerServerPool({
        credentials: { HCLOUD_TOKEN: ownToken },
        app: "shop",
        environment: "prod",
        poolId: POOL_ID,
        location: "nbg1",
      });
    expect(make).toThrow("OPSCREW_CONTROLLER_HCLOUD_TOKEN is not set");
  });

  it("registers the token with the redactor", () => {
    const { redactor } = setup();
    expect(redactor.redact(`token ${poolToken}`)).not.toContain(poolToken);
  });
});

describe("list", () => {
  it("reads every page, and only what has the pool's id", async () => {
    const { pool, project } = setup();
    project.pageSize = 1;
    const first = project.addCopy("web-2");
    project.addCopy("web-3");
    project.add("servers", "shop-web-4");
    for (const [, labels] of FOREIGN) {
      project.add("servers", "shop-web-5", { labels });
      project.add("primary_ips", "shop-web-5", { labels });
    }

    const { resources, readAt } = await pool.list();

    expect(resources.map(({ kind, name }) => `${kind} ${name}`)).toEqual([
      "server web-2",
      "server web-3",
      "address web-2",
      "address web-3",
    ]);
    expect(resources[0]).toEqual({
      kind: "server",
      id: String(first.id),
      name: "web-2",
      serverType: "cpx22",
      location: "nbg1",
      createdAt: "2026-12-23T10:00:00.000Z",
      ready: true,
      ipv4: "192.0.2.7",
    });
    expect(readAt).toBe("2026-12-23T12:30:00.000Z");
  });

  it("leaves out what Hetzner lists without the labels, whatever the filter says", async () => {
    const stray = { id: 9, name: "db", labels: NAMESAKE, assignee_id: null };
    const page = { pagination: { next_page: null, total_entries: 1 } };
    const { pool } = setup({
      faults: {
        "GET /primary_ips": [
          json(200, { primary_ips: [{ ...stray, location: { name: "nbg1" } }], meta: page }),
        ],
      },
    });
    expect((await pool.list()).resources).toEqual([]);
  });

  it.each([
    ["doesn't say whether another page follows", { servers: [] }],
    ["has no next_page", { servers: [], meta: { pagination: { page: 1 } } }],
    ["has fewer entries than Hetzner counts", page([], { next_page: null, total_entries: 3 })],
    ["skips a page", page([], { next_page: 3, total_entries: 0 })],
    ["has a server without labels", page([{ id: 1, name: "x" }], { next_page: null })],
    ["isn't a list", { servers: null, meta: { pagination: { next_page: null } } }],
  ])("is an error, not empty, when the answer %s", async (_what, body) => {
    const { pool } = setup({ faults: { "GET /servers": [json(200, body)] } });
    expect((await failure(pool.list())).code).toBe("PROVIDER_ERROR");
  });

  it("is an error when a later page can't be read", async () => {
    const project = new FakeProject();
    project.pageSize = 1;
    project.addCopy("web-2");
    project.addCopy("web-3");
    const { pool, made } = setup({
      project,
      faults: {
        "GET /servers": [
          project.answer("GET", new URL("https://api.hetzner.cloud/v1/servers?page=1"), undefined),
          refusal(503, "unavailable"),
          refusal(503, "unavailable"),
          refusal(503, "unavailable"),
        ],
      },
    });
    await failure(pool.list());
    // A read is tried again a bounded number of times.
    expect(made("GET /servers")).toHaveLength(4);
  });

  it("is an error when a server goes between two pages, which hides another", async () => {
    // The first page has web-2 and web-3. Without web-2, web-4 moves up to it, and the second page
    // has web-5 alone: three servers read of the three that are left, and web-4 not among them.
    const losingOne = () => {
      const project = new FakeProject();
      project.pageSize = 2;
      for (const name of ["web-2", "web-3", "web-4", "web-5"]) project.addCopy(name);
      const answer = project.answer.bind(project);
      project.answer = (method, url, body) => {
        const response = answer(method, url, body);
        if (url.pathname === "/v1/servers") {
          const { servers = [] } = project.lists;
          project.lists.servers = servers.filter((server) => server.name !== "shop-web-2");
        }
        return response;
      };
      return setup({ project }).pool;
    };
    expect((await failure(losingOne().list())).message).toContain("changed while");
    expect((await failure(losingOne().delete("web-4"))).message).toContain("changed while");
  });

  it("waits out the rate limit", async () => {
    const { pool, waits } = setup({
      faults: { "GET /servers": [refusal(429, "rate_limit_exceeded")] },
    });
    expect((await pool.list()).resources).toEqual([]);
    expect(waits).toHaveLength(1);
  });
});

function page(servers: unknown[], pagination: Record<string, unknown>) {
  return { servers, meta: { pagination } };
}

describe("create", () => {
  it("makes one labelled server on a labelled address, and keeps nothing of its password", async () => {
    const { pool, project, made } = setup();
    const server = await pool.create(web2);

    expect(server).toMatchObject({ kind: "server", name: "web-2", serverType: "cpx22" });
    expect(server.ready).toBe(false);
    expect(JSON.stringify(server)).not.toContain(rootPassword);
    const labels = { ...POOLS, "opscrew-copy": "web-2" };
    expect(made("POST /primary_ips").map((call) => call.body)).toEqual([
      { name: "shop-web-2", type: "ipv4", location: "nbg1", labels, auto_delete: true },
    ]);
    const [address] = project.lists.primary_ips ?? [];
    expect(made("POST /servers").map((call) => call.body)).toEqual([
      {
        name: "shop-web-2",
        server_type: "cpx22",
        image: "ubuntu-24.04",
        location: "nbg1",
        labels,
        user_data: USER_DATA,
        public_net: { enable_ipv4: true, enable_ipv6: false, ipv4: address?.id },
        start_after_create: true,
      },
    ]);
    // The app's own server lookup goes by an `app` label.
    expect(labels).not.toHaveProperty("app");
  });

  it("returns the server that has the name already", async () => {
    const { pool, project, calls } = setup();
    const standing = project.addCopy("web-2");
    expect((await pool.create(web2)).id).toBe(String(standing.id));
    expect(calls.filter(({ call }) => call.startsWith("POST"))).toEqual([]);
  });

  it("refuses a standing server of another type, and one Hetzner is deleting", async () => {
    const { pool, project } = setup();
    const standing = project.addCopy("web-2");
    const error = await failure(pool.create({ ...web2, serverType: "cpx32" }));
    expect(error.message).toContain("a cpx22 in nbg1, not a cpx32 in nbg1");
    standing.status = "deleting";
    expect((await failure(pool.create(web2))).message).toContain("still deleting");
    expect(project.names("servers")).toEqual(["shop-web-2"]);
  });

  it("finds the server a lost answer made, and never asks for a second", async () => {
    const { pool, project, made, waits } = setup({ faults: { "POST /servers": ["lost"] } });
    expect((await pool.create(web2)).name).toBe("web-2");
    expect(made("POST /servers")).toHaveLength(1);
    expect(project.names("servers")).toEqual(["shop-web-2"]);
    expect(waits).toEqual([5000]);
  });

  it("finds the address a lost answer made", async () => {
    const { pool, project, made } = setup({ faults: { "POST /primary_ips": ["lost"] } });
    await pool.create(web2);
    expect(made("POST /primary_ips")).toHaveLength(1);
    expect(project.names("primary_ips")).toEqual(["shop-web-2"]);
  });

  it("sends a create once when Hetzner fails, and leaves the address in the list", async () => {
    const { pool, made, waits } = setup({
      faults: { "POST /servers": [refusal(500, "server_error")] },
    });
    await failure(pool.create(web2));
    expect(made("POST /servers")).toHaveLength(1);
    expect(waits).toEqual([5000, 5000, 5000]);
    expect((await pool.list()).resources.map((r) => `${r.kind} ${r.name}`)).toEqual([
      "address web-2",
    ]);

    // The next create takes that address.
    await pool.create(web2);
    expect(made("POST /primary_ips")).toHaveLength(1);
  });

  it("keeps the address of a server Hetzner refused, for the next create", async () => {
    const { pool, calls, made, waits } = setup({
      faults: { "POST /servers": [refusal(412, "resource_unavailable")] },
    });
    expect((await failure(pool.create(web2))).message).toContain("resource_unavailable");
    expect(waits).toEqual([]);
    expect((await pool.list()).resources).toEqual([{ kind: "address", id: "101", name: "web-2" }]);

    await pool.create(web2);
    expect(made("POST /primary_ips")).toHaveLength(1);
    expect(calls.filter(({ call }) => call.startsWith("DELETE"))).toEqual([]);
  });

  it("lets a delete remove the address of a server that was refused", async () => {
    const { pool } = setup({
      faults: { "POST /servers": [refusal(412, "resource_unavailable")] },
    });
    await failure(pool.create(web2));
    expect(await pool.delete("web-2")).toEqual([]);
    expect((await pool.list()).resources).toEqual([]);
  });

  it.each([
    ["the name is taken", undefined],
    ["the address is in use", refusal(422, "primary_ip_assigned")],
  ])("returns the server another run made just before its own request: %s", async (_why, reply) => {
    const project = new FakeProject();
    let theirs: Item | undefined;
    const { pool, calls, made } = setup({
      project,
      faults: {
        "POST /servers": [
          () => {
            // It found the same address in the list and used it.
            const labels = { ...POOLS, "opscrew-copy": "web-2" };
            theirs = project.add("servers", "shop-web-2", { labels });
            for (const ip of project.lists.primary_ips ?? []) ip.assignee_id = theirs.id;
            return reply;
          },
        ],
      },
    });
    expect((await pool.create(web2)).id).toBe(String(theirs?.id));
    expect(made("POST /servers")).toHaveLength(1);
    expect(calls.filter(({ call }) => call.startsWith("DELETE"))).toEqual([]);
    expect(project.names("servers")).toEqual(["shop-web-2"]);
    expect(project.names("primary_ips")).toEqual(["shop-web-2"]);
  });

  it("uses the address another run made just before its own request", async () => {
    const project = new FakeProject();
    let theirs: Item | undefined;
    const { pool, calls, made } = setup({
      project,
      faults: {
        "POST /primary_ips": [
          () => {
            const labels = { ...POOLS, "opscrew-copy": "web-2" };
            theirs = project.add("primary_ips", "shop-web-2", { labels });
            return undefined;
          },
        ],
      },
    });
    await pool.create(web2);
    expect(made("POST /primary_ips")).toHaveLength(1);
    expect(made("POST /servers").map((call) => call.body?.public_net)).toEqual([
      { enable_ipv4: true, enable_ipv6: false, ipv4: theirs?.id },
    ]);
    expect(calls.filter(({ call }) => call.startsWith("DELETE"))).toEqual([]);
    expect(project.names("primary_ips")).toEqual(["shop-web-2"]);
  });

  it("says where to raise a limit of the project", async () => {
    const { pool } = setup({
      faults: { "POST /primary_ips": [refusal(403, "resource_limit_exceeded")] },
    });
    const { hint } = await failure(pool.create(web2));
    expect(hint).toContain("Limits");
    expect(hint).toContain("primary IPs");
    expect(hint).not.toContain("token");
  });

  it.each(NOT_ITS_OWN)(
    "never takes a server with %s for its own, nor deletes it",
    async (_what, labels) => {
      const { pool, project, calls } = setup();
      project.add("servers", "shop-web-2", { labels });
      const error = await failure(pool.create(web2));
      expect(error.hint).toContain("isn't the pool's");
      expect(project.names("servers")).toEqual(["shop-web-2"]);
      // Only the address it made for its own server.
      expect(await pool.delete("web-2")).toEqual([]);
      expect(calls.filter(({ call }) => call.startsWith("DELETE /servers"))).toEqual([]);
      expect(project.names("servers")).toEqual(["shop-web-2"]);
      expect(project.names("primary_ips")).toEqual([]);
    },
  );

  it.each(["servers", "primary_ips"])(
    "doesn't say whose the name is when it couldn't look at the %s",
    async (list) => {
      const taken = () => {
        const { pool } = setup({
          faults: {
            [`GET /${list}`]: [() => undefined, refusal(403, "forbidden")],
            [`POST /${list}`]: [refusal(409, "uniqueness_error")],
          },
        });
        return failure(pool.create(web2));
      };
      const { message, hint } = await taken();
      expect(message).toContain("uniqueness_error");
      expect(hint).not.toContain("isn't the pool's");
      expect(hint).toContain("couldn't look");
      expect(hint).toContain("again in a minute");
    },
  );

  it.each(FOREIGN)(
    "doesn't take a server or an address with %s after a lost answer",
    async (_what, labels) => {
      const project = new FakeProject();
      // Made at the same time, under other names: the pool's own request never arrived.
      const lost = (list: string) => () => {
        project.add(list, "web-2 of another project", { labels });
        return refusal(500, "server_error");
      };
      const { pool, waits } = setup({
        project,
        faults: {
          "POST /primary_ips": [lost("primary_ips")],
          "POST /servers": [lost("servers")],
        },
      });
      await failure(pool.create(web2));
      expect(waits).toEqual([5000, 5000, 5000]);
      await failure(pool.create(web2));
      expect(waits).toHaveLength(6);
      expect((await pool.list()).resources.map((r) => `${r.kind} ${r.name}`)).toEqual([
        "address web-2",
      ]);
      expect(await pool.delete("web-2")).toEqual([]);
      expect(project.names("servers")).toEqual(["web-2 of another project"]);
      expect(project.names("primary_ips")).toEqual(["web-2 of another project"]);
    },
  );

  it("refuses a leftover address that is in use", async () => {
    const { pool, project, made } = setup();
    const labels = { ...POOLS, "opscrew-copy": "web-2" };
    project.add("primary_ips", "shop-web-2", { labels, assignee_id: 7 });
    expect((await failure(pool.create(web2))).message).toContain("another server uses");
    expect(made("POST /servers")).toEqual([]);
  });

  it("says nothing of the token or the first-boot data in an error", async () => {
    const { pool } = setup({
      faults: { "POST /servers": [refusal(403, "forbidden", `token ${poolToken} may not`)] },
    });
    const error = await failure(pool.create(web2));
    const text = JSON.stringify([error.message, error.hint, error.stack, String(error.cause)]);
    expect(text).not.toContain(poolToken);
    expect(text).not.toContain("first boot");
  });
});

describe("delete", () => {
  it("deletes the server and its address, and nothing of another copy", async () => {
    const { pool, project } = setup();
    project.addCopy("web-2");
    project.addCopy("web-22");
    expect(await pool.delete("web-2")).toEqual([]);
    expect(project.names("servers")).toEqual(["shop-web-22"]);
    expect(project.names("primary_ips")).toEqual(["shop-web-22"]);
  });

  it("deletes an address that outlived its server", async () => {
    const { pool, project } = setup();
    project.addCopy("web-2");
    for (const ip of project.lists.primary_ips ?? []) ip.auto_delete = false;
    const server = project.lists.servers?.[0];
    const waiting = await pool.delete("web-2");
    // Hetzner still has it assigned to the server: the next call finishes it.
    expect(waiting).toMatchObject([{ kind: "address", name: "web-2" }]);
    for (const ip of project.lists.primary_ips ?? []) {
      if (ip.assignee_id === server?.id) ip.assignee_id = null;
    }
    expect(await pool.delete("web-2")).toEqual([]);
  });

  it("takes a 404 as gone, and never touches a similar name without the labels", async () => {
    const project = new FakeProject();
    const server = project.addCopy("web-2");
    project.add("servers", "shop-web-2-old");
    project.add("servers", "web-2", { labels: { "managed-by": "opscrew", app: "shop" } });
    const { pool, calls } = setup({
      project,
      faults: { [`DELETE /servers/${server.id}`]: [refusal(404, "not_found")] },
    });
    // Still listed: not gone, whatever the delete answered.
    expect((await pool.delete("web-2")).map((r) => r.kind)).toEqual(["server", "address"]);
    project.lists.servers = (project.lists.servers ?? []).filter((one) => one !== server);
    project.lists.primary_ips = [];
    expect(await pool.delete("web-2")).toEqual([]);
    expect(await pool.delete("web-2-old")).toEqual([]);
    expect(project.names("servers")).toEqual(["shop-web-2-old", "web-2"]);
    expect(calls.filter(({ call }) => call.startsWith("DELETE"))).toHaveLength(1);
  });

  it("believes the list, not a lost answer", async () => {
    const project = new FakeProject();
    const server = project.addCopy("web-2");
    const { pool } = setup({ project, faults: { [`DELETE /servers/${server.id}`]: ["lost"] } });
    expect(await pool.delete("web-2")).toEqual([]);
  });

  it("throws a failure that left the server, and a refusal that waiting won't change", async () => {
    const project = new FakeProject();
    const { id } = project.addCopy("web-2");
    const failing = (...faults: Response[]) =>
      setup({ project, faults: { [`DELETE /servers/${id}`]: faults } }).pool.delete("web-2");
    expect((await failure(failing(refusal(500, "server_error")))).message).toContain("HTTP 500");
    expect((await failure(failing(refusal(423, "protected")))).message).toContain("protected");
    expect(await failing(refusal(423, "locked"))).toHaveLength(2);
    expect(project.names("servers")).toEqual(["shop-web-2"]);
  });

  it("is an error when the list after it can't be read", async () => {
    const project = new FakeProject();
    project.addCopy("web-2");
    const listed = project.answer(
      "GET",
      new URL("https://api.hetzner.cloud/v1/servers?page=1"),
      undefined,
    );
    const { pool } = setup({
      project,
      faults: { "GET /servers": [listed, json(200, { servers: [] })] },
    });
    await failure(pool.delete("web-2"));
    expect(await pool.delete("web-2")).toEqual([]);
  });
});

describe("hourlyPrice", () => {
  it("adds the server's and the address's net price in the pool's location", async () => {
    expect(await setup().pool.hourlyPrice("cpx22")).toEqual({ amount: 0.0128, currency: "EUR" });
  });

  it.each([
    ["an unknown type", "cx99", undefined],
    ["no address price", "cpx22", { primary_ips: [] }],
    ["an odd currency", "cpx22", { currency: "CHF" }],
    ["no price list", "cpx22", { server_types: undefined }],
  ])("is an error with %s", async (_what, serverType, change) => {
    const project = new FakeProject();
    project.pricing = { ...(project.pricing as object), ...change };
    await failure(setup({ project }).pool.hourlyPrice(serverType));
  });
});

describe("probe", () => {
  const PROVISIONING = { HCLOUD_TOKEN: ownToken };

  it("passes when the project holds the pool alone and a server outside it is refused", async () => {
    const { pool, project, own, calls } = setup();
    project.addCopy("web-2");
    const outside = own.add("servers", "shop");
    expect(await pool.probe(PROVISIONING)).toEqual({ ok: true });
    expect(calls.at(-1)?.call).toBe(`GET /servers/${outside.id}`);
    expect(calls.every(({ call }) => call.startsWith("GET "))).toBe(true);
  });

  it("asks both of Hetzner's APIs for every kind of thing a project holds", async () => {
    const { pool, calls } = setup();
    expect(await pool.probe({})).toEqual({ ok: true });
    const asked = (host: string) =>
      calls.filter((call) => call.host === host).map(({ call }) => call.replace("GET /", ""));
    expect(asked("api.hetzner.cloud")).toEqual([
      "servers",
      "primary_ips",
      "volumes",
      "networks",
      "firewalls",
      "ssh_keys",
      "images",
      "images",
      "load_balancers",
      "floating_ips",
      "certificates",
      "placement_groups",
      "zones",
      "isos",
    ]);
    expect(asked("api.hetzner.com")).toEqual(["storage_boxes", "inference_tokens"]);
  });

  it("passes without a server outside the pool to try, since Hetzner binds the token", async () => {
    const { pool, own } = setup();
    own.addCopy("web-2");
    expect(await pool.probe(PROVISIONING)).toEqual({ ok: true });
  });

  it.each([
    ["servers", {}, "server thing"],
    ["servers", { labels: { ...NAMESAKE, "opscrew-pool": "blog" } }, "server thing"],
    ["servers", { labels: { ...NAMESAKE, "opscrew-environment": "staging" } }, "server thing"],
    ["primary_ips", {}, "primary IP thing"],
    ["volumes", {}, "volume thing"],
    // Nothing the pool makes: its labels don't excuse it.
    ["volumes", { labels: POOLS }, "volume thing"],
    ["networks", {}, "network thing"],
    ["firewalls", {}, "firewall thing"],
    ["ssh_keys", {}, "SSH key thing"],
    ["images", { type: "snapshot", name: null, description: "before 2" }, "snapshot before 2"],
    ["images", { type: "backup" }, "backup thing"],
    ["load_balancers", {}, "load balancer thing"],
    ["floating_ips", {}, "floating IP thing"],
    ["certificates", {}, "certificate thing"],
    ["placement_groups", {}, "placement group thing"],
    ["zones", { name: "example.com" }, "DNS zone example.com"],
    ["isos", { type: "private" }, "private ISO thing"],
    ["storage_boxes", {}, "Storage Box thing"],
    ["inference_tokens", { id: undefined }, "inference token thing"],
  ])("refuses a project with something else in %s", async (list, fields, named) => {
    const { pool, project } = setup();
    project.add(list, "thing", fields as unknown as Partial<Item>);
    const result = await pool.probe({});
    expect(result).toMatchObject({ ok: false });
    const id = "id" in fields ? "" : " (id 101)";
    expect(result.ok ? "" : result.reason).toContain(`: ${named}${id}. `);
  });

  it("names no more than ten of them", async () => {
    const { pool, project } = setup();
    for (let i = 0; i < 12; i += 1) project.add("volumes", `disk-${i}`);
    const result = await pool.probe({});
    expect(result.ok ? "" : result.reason).toContain("volume disk-9 (id 110) and 2 more. ");
  });

  it.each(FOREIGN)(
    "names each server and address of this app with %s, with its id",
    async (_what, labels) => {
      const { pool, project } = setup();
      project.addCopy("web-3");
      const { id } = project.add("servers", "shop-web-2", { labels });
      const ip = project.add("primary_ips", "shop-web-2", { labels });
      const result = await pool.probe({});
      const reason = result.ok ? "" : result.reason;
      expect(reason).toContain(
        `has server shop-web-2 (id ${id}) and primary IP shop-web-2 (id ${ip.id}) with the labels of shop (prod), but without the id of this pool (${POOL_ID})`,
      );
      expect(reason).not.toContain("web-3");
      expect(reason).not.toContain("holds more than");
    },
  );

  it("names them all, whatever else the project holds", async () => {
    const { pool, project } = setup();
    for (let i = 0; i < 12; i += 1) project.add("servers", `other-${i}`);
    const [, labels = {}] = FOREIGN[0] ?? [];
    for (let i = 0; i < 12; i += 1) project.add("servers", `shop-old-${i}`, { labels });
    const result = await pool.probe({});
    const reason = result.ok ? "" : result.reason;
    expect(reason).toContain("server other-9 (id 110) and 2 more. ");
    expect(reason).toContain("server shop-old-11 (id 124) with the labels of shop (prod)");
  });

  it("refuses OpsCrew's own token without asking Hetzner", async () => {
    const { pool, calls } = setup();
    const result = await pool.probe({ HCLOUD_TOKEN: ` ${poolToken} ` });
    expect(result.ok ? "" : result.reason).toContain("the token OpsCrew itself uses");
    expect(result.ok ? "" : result.reason).not.toContain(poolToken);
    expect(calls).toEqual([]);
  });

  it("refuses a token that reads a server outside the pool its lists don't show", async () => {
    const own = new FakeProject(5001);
    const { id } = own.add("servers", "shop");
    const { pool } = setup({
      own,
      faults: { [`GET /servers/${id}`]: [json(200, { server: { id, name: "shop" } })] },
    });
    const result = await pool.probe(PROVISIONING);
    expect(result.ok ? "" : result.reason).toContain("can read the server shop");
  });

  it("takes only a documented refusal of the server outside the pool", async () => {
    const own = new FakeProject(5001);
    const { id } = own.add("servers", "shop");
    const probed = (answer: Response) =>
      setup({ own, faults: { [`GET /servers/${id}`]: [answer] } }).pool.probe(PROVISIONING);
    expect(await probed(refusal(403, "forbidden"))).toEqual({ ok: true });
    await failure(probed(refusal(403, "maintenance")));
    await failure(probed(refusal(423, "locked")));
    await failure(probed(new Response("<html>", { status: 404 })));
  });

  it.each([
    "GET /servers",
    "GET /zones",
    "GET /isos",
    "GET /storage_boxes",
    "GET /inference_tokens",
  ])("throws when %s isn't answered with a list", async (call) => {
    for (const answer of [refusal(403, "forbidden"), refusal(404, "not_found"), json(200, {})]) {
      await failure(setup({ faults: { [call]: [answer] } }).pool.probe({}));
    }
  });

  it("names the pool's variable when Hetzner rejects the token", async () => {
    const { pool } = setup({ faults: { "GET /servers": [refusal(401, "unauthorized")] } });
    const error = await failure(pool.probe(PROVISIONING));
    expect(error.code).toBe("CREDENTIALS_INVALID");
    expect(error.hint).toContain("OPSCREW_CONTROLLER_HCLOUD_TOKEN");
  });
});
