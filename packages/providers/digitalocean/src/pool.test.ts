import { OpsCrewError, publicKeyOfName, Redactor } from "@opscrew/core";
import { fakeToken } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { digitaloceanServerPool } from "./pool";

const poolToken = fakeToken("dop_v1_{{hex:64}}", "pool token");
const ownToken = fakeToken("dop_v1_{{hex:64}}", "own token");
const POOL_TEAM = "team-of-the-pool";
const OWN_TEAM = "team-of-the-app";
const USER_DATA = "#cloud-config\n# first boot: ž\n";
const NOW = "2026-12-24T12:30:00.000Z";

const POOL_ID = "0a1b2c3d4e5f";
const PREFIX = `shop-prod-${POOL_ID}`;
const POOL_TAG = `opscrew-pool-id:${POOL_ID}`;
/** The tags that say whose a server is, without the pool's id. */
const APP_TAGS = ["managed-by:opscrew", "opscrew-pool:shop", "opscrew-environment:prod"];
/** Droplets of the same app, environment and copy that aren't this pool's. */
const FOREIGN: [string, string, string[]][] = [
  ["no pool id", "shop-prod-web-2", [...APP_TAGS, "opscrew-copy:web-2"]],
  [
    "another pool's id",
    "shop-prod-ffffffffffff-web-2",
    [...APP_TAGS, "opscrew-pool-id:ffffffffffff", "opscrew-copy:web-2"],
  ],
];

interface Item {
  id?: number | string;
  name?: string;
  [field: string]: unknown;
}
interface Droplet extends Item {
  id: number;
  name: string;
  status: string;
  tags: string[];
}

/** What DigitalOcean lists: the name of the list in the answer, and the scope that it needs. */
const LISTS: Record<string, [string, string]> = {
  "/v2/droplets": ["droplets", "droplet:read"],
  "/v2/droplets?type=gpus": ["droplets", "droplet:read"],
  "/v2/droplets/autoscale": ["autoscale_pools", "droplet:read"],
  "/v2/snapshots": ["snapshots", "snapshot:read"],
  "/v2/images?private=true": ["images", "image:read"],
  "/v2/volumes": ["volumes", "block_storage:read"],
  "/v2/account/keys": ["ssh_keys", "ssh_key:read"],
  "/v2/firewalls": ["firewalls", "firewall:read"],
  "/v2/tags": ["tags", "tag:read"],
  "/v2/reserved_ips": ["reserved_ips", "reserved_ip:read"],
  "/v2/reserved_ipv6": ["reserved_ipv6s", "reserved_ip:read"],
  "/v2/load_balancers": ["load_balancers", "load_balancer:read"],
  "/v2/certificates": ["certificates", "certificate:read"],
  "/v2/vpcs": ["vpcs", "vpc:read"],
  "/v2/sizes": ["sizes", "sizes:read"],
  "/v2/databases": ["databases", "database:read"],
  "/v2/spaces/keys": ["keys", "spaces_key:read"],
  "/v2/domains": ["domains", "domain:read"],
};
/** What a pool has no use for: the scope that reads it, the path, and what OpsCrew calls it. */
const NEEDLESS: [string, string, string][] = [
  ["project:read", "/v2/projects", "projects"],
  ["nfs:read", "/v2/nfs", "NFS shares"],
  ["microvm:read", "/v2/microvms", "MicroVMs"],
  ["sandbox:read", "/v2/sandboxes", "sandboxes"],
  ["sandbox_templates:read", "/v2/sandboxes/templates", "sandbox templates"],
  ["sandbox_workspaces:read", "/v2/sandboxes/workspaces", "sandbox workspaces"],
  ["agent_harness_session:read", "/v2/harness-runtime/sessions", "AI agent sessions"],
  ["action_gateway:read", "/v2/action-gateway/endpoints", "Action Gateway endpoints"],
  ["dedicated_inference:read", "/v2/dedicated-inferences", "AI model deployments"],
  ["addon:read", "/v2/add-ons/saas", "marketplace add-ons"],
  ["byoip_prefix:read", "/v2/byoip_prefixes", "IP prefixes"],
  [
    "partner_network_connect:read",
    "/v2/partner_network_connect/attachments",
    "partner network connections",
  ],
  ["security:read", "/v2/security/secrets", "security products"],
  ["insights:read", "/v2/insights/dashboards", "Insights dashboards"],
];
for (const [scope, path] of NEEDLESS) LISTS[path] = ["things", scope];

/** The scopes that the guide asks for. */
const SCOPES = [
  "account:read",
  "actions:read",
  "regions:read",
  "sizes:read",
  "image:read",
  "snapshot:read",
  "vpc:read",
  ...["create", "read", "delete"].flatMap((action) =>
    ["droplet", "ssh_key", "firewall", "tag"].map((what) => `${what}:${action}`),
  ),
];

/** DigitalOcean, as far as a pool's calls see it: two teams with a token each. */
class FakeDigitalOcean {
  /** Its documentation doesn't say what comes of a key that the team has already. */
  takesKeysTwice = false;
  /** What each team has, by the team and the path that lists it. */
  readonly lists = new Map<string, Item[]>();
  /** The team and the scopes of each token. `all` is Full Access. */
  readonly tokens: Record<string, { team: string; scopes: string[] }> = {
    [poolToken]: { team: POOL_TEAM, scopes: SCOPES },
    [ownToken]: { team: OWN_TEAM, scopes: ["all"] },
  };
  pageSize = 200;
  sizes: Item[] = [
    { slug: "s-1vcpu-1gb", price_hourly: 0.00893, regions: ["fra1"] },
    { slug: "s-1vcpu-2gb", price_hourly: 0.01786, regions: ["fra1", "nyc3"] },
  ];
  #id = 100;

  list(path: string, team = POOL_TEAM): Item[] {
    const key = `${team} ${path}`;
    const items = this.lists.get(key) ?? [];
    this.lists.set(key, items);
    return items;
  }

  add(path: string, fields: Item, team = POOL_TEAM): Item {
    this.#id += 1;
    // A firewall's id is a string there, where a Droplet's and a key's are numbers.
    const item = { id: path === "/v2/firewalls" ? `firewall-${this.#id}` : this.#id, ...fields };
    this.list(path, team).push(item);
    return item;
  }

  addDroplet(name: string, fields: Partial<Droplet> = {}, team = POOL_TEAM): Droplet {
    const droplet = {
      name,
      created_at: "2026-12-24T10:00:00Z",
      status: "active",
      size_slug: "s-1vcpu-2gb",
      region: { slug: "fra1" },
      tags: [],
      networks: {
        v4: [
          { ip_address: "10.114.0.7", type: "private" },
          { ip_address: "192.0.2.7", type: "public" },
        ],
        v6: [],
      },
      ...fields,
    };
    return this.add("/v2/droplets", droplet, team) as Droplet;
  }

  /** A server of the pool with its key, as an earlier create left them. */
  addCopy(copy: string, fields: Partial<Droplet> = {}): Droplet {
    this.addKey(copy);
    const tags = [...APP_TAGS, POOL_TAG, `opscrew-copy:${copy}`];
    return this.addDroplet(`${PREFIX}-${copy}`, { tags, ...fields });
  }

  addKey(copy: string, madeAt = "2026-12-24T09:59:00.000Z"): Item {
    const name = `${PREFIX}-${copy}`;
    return this.add("/v2/account/keys", {
      name: `${name} ${madeAt} 01234567`,
      public_key: publicKeyOfName(name),
    });
  }

  addFirewall(fields: Item = {}): Item {
    const firewall = { name: PREFIX, status: "succeeded", inbound_rules: [], tags: [POOL_TAG] };
    return this.add("/v2/firewalls", { ...firewall, ...fields });
  }

  names(path: string): unknown[] {
    return this.list(path).map(({ name }) => name);
  }

  answer(method: string, url: URL, token: string, body: unknown): Response {
    const known = this.tokens[token];
    if (known === undefined) return refusal(401, "unauthorized", "Unable to authenticate you.");
    const { team, scopes } = known;
    const may = (scope: string) => scopes.includes("all") || scopes.includes(scope);
    const { pathname: path, searchParams: query } = url;
    if (path === "/v2/account" && method === "GET") {
      return may("account:read")
        ? json(200, { account: { status: "active", team: { uuid: team, name: `The ${team}` } } })
        : forbidden();
    }
    const one = path.match(/^(\/v2\/(?:droplets|firewalls|account\/keys))\/([^/]+)$/);
    if (one !== null && LISTS[path] === undefined) {
      const [, list = "", id = ""] = one;
      const action = method === "DELETE" ? "delete" : "read";
      if (!may((LISTS[list]?.[1] ?? "").replace("read", action))) return forbidden();
      const items = this.list(list, team);
      const at = items.findIndex((item) => String(item.id) === id);
      if (at < 0)
        return refusal(404, "not_found", "The resource you requested could not be found.");
      if (method === "GET") return json(200, { droplet: items[at] });
      items.splice(at, 1);
      return new Response(null, { status: 204 });
    }
    if (method === "POST") {
      const [, scope = ""] = LISTS[path] ?? [];
      return may(scope.replace("read", "create"))
        ? this.#create(path, team, body as Item)
        : forbidden();
    }
    const filter = ["type", "private"].find((name) => query.has(name));
    const listed = filter === undefined ? path : `${path}?${filter}=${query.get(filter)}`;
    const [key = "things", scope = "unknown:read"] = LISTS[listed] ?? [];
    if (!may(scope)) return forbidden();
    return this.#page(key, path === "/v2/sizes" ? this.sizes : this.list(listed, team), url);
  }

  #page(key: string, items: Item[], url: URL): Response {
    const page = Number(url.searchParams.get("page") ?? "1");
    const next = new URL(url);
    next.searchParams.set("page", String(page + 1));
    return json(200, {
      [key]: items.slice((page - 1) * this.pageSize, page * this.pageSize),
      links: page * this.pageSize < items.length ? { pages: { next: next.href } } : {},
      meta: { total: items.length },
    });
  }

  #create(path: string, team: string, body: Item): Response {
    if (path === "/v2/account/keys") {
      const taken = this.list(path, team).some((key) => key.public_key === body.public_key);
      if (taken && !this.takesKeysTwice) {
        return refusal(422, "unprocessable_entity", "SSH Key is already in use on your account");
      }
      return json(201, { ssh_key: this.add(path, body, team) });
    }
    if (path === "/v2/tags") return json(201, { tag: this.add(path, body, team) });
    if (path === "/v2/firewalls") {
      const tags = body.tags as string[];
      if (!tags.every((tag) => this.names("/v2/tags").includes(tag))) {
        return refusal(422, "unprocessable_entity", "tag not found");
      }
      const fields = { status: "waiting", inbound_rules: [], ...body };
      return json(202, { firewall: this.add(path, fields, team) });
    }
    const droplet = this.addDroplet(body.name ?? "", {
      tags: body.tags as string[],
      size_slug: body.size,
      region: { slug: body.region },
      created_at: "2026-12-24T12:30:00Z",
      status: "new",
      networks: { v4: [], v6: [] },
    });
    // DigitalOcean puts the tags on a Droplet after it made it.
    return json(202, { droplet: { ...droplet, tags: [] }, links: {} });
  }
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", date: new Date(NOW).toUTCString() },
  });
}
const refusal = (status: number, id: string, message = `refused: ${id}`) =>
  json(status, { id, message });
/** The answer to a token without the scope, from DigitalOcean's own description of its API. */
const forbidden = () =>
  refusal(403, "forbidden", "You do not have access for the attempted action.");

/**
 * What happens to a request: `lost` is carried out and its answer lost; a response replaces it; a
 * function runs just before it, and may answer it.
 */
type Fault = "lost" | Response | ((token: string) => Response | undefined);

interface Setup {
  ocean?: FakeDigitalOcean;
  /** By `<METHOD> <path>`: the fault of each request in turn. */
  faults?: Record<string, Fault[]>;
}

function setup({ ocean = new FakeDigitalOcean(), faults = {} }: Setup = {}) {
  const calls: { call: string; token: string; body: unknown }[] = [];
  const waits: number[] = [];
  const redactor = new Redactor();
  const pool = digitaloceanServerPool({
    credentials: { OPSCREW_CONTROLLER_DIGITALOCEAN_TOKEN: poolToken },
    app: "shop",
    environment: "prod",
    poolId: POOL_ID,
    location: "fra1",
    redactor,
    now: () => new Date(NOW),
    sleep: async (ms) => void waits.push(ms),
    fetch: async (input, init) => {
      const url = new URL(String(input));
      expect(url.origin).toBe("https://api.digitalocean.com");
      const method = init?.method ?? "GET";
      const call = `${method} ${url.pathname}`;
      const token = (new Headers(init?.headers).get("authorization") ?? "").replace("Bearer ", "");
      const body = init?.body === undefined ? undefined : JSON.parse(String(init.body));
      calls.push({ call, token, body });
      const next = faults[call]?.shift();
      const fault = typeof next === "function" ? next(token) : next;
      if (fault instanceof Response) return fault;
      const response = ocean.answer(method, url, token, body);
      if (fault === "lost") throw new TypeError("fetch failed");
      return response;
    },
  });
  const changes = () => calls.map(({ call }) => call).filter((call) => !call.startsWith("GET "));
  const made = (call: string) => calls.filter((one) => one.call === call);
  return { pool, ocean, calls, changes, made, waits, redactor };
}

async function failure(promise: Promise<unknown>): Promise<OpsCrewError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(OpsCrewError);
  return error as OpsCrewError;
}

const web2 = { name: "web-2", serverType: "s-1vcpu-2gb", userData: USER_DATA };
const DROPLETS = "/v2/droplets";
const KEYS = "/v2/account/keys";
const FIREWALLS = "/v2/firewalls";

describe("digitaloceanServerPool", () => {
  it("needs the pool's own token, never OpsCrew's", () => {
    const credentials = {
      OPSCREW_CONTROLLER_DIGITALOCEAN_TOKEN: " ",
      DIGITALOCEAN_TOKEN: ownToken,
    };
    const options = { credentials, app: "shop", environment: "prod", poolId: POOL_ID };
    expect(() => digitaloceanServerPool({ ...options, location: "fra1" })).toThrow(
      "OPSCREW_CONTROLLER_DIGITALOCEAN_TOKEN is not set",
    );
  });

  it("keeps the token out of texts, and names its variable when it is refused", async () => {
    const { pool, ocean, redactor } = setup();
    expect(redactor.redact(`it is ${poolToken}`)).not.toContain(poolToken);
    delete ocean.tokens[poolToken];
    const error = await failure(pool.list());
    expect(error.code).toBe("CREDENTIALS_INVALID");
    expect(error.hint).toContain("OPSCREW_CONTROLLER_DIGITALOCEAN_TOKEN");
    expect(error.hint).toContain("team");
  });
});

describe("list", () => {
  it("reads every page, and only what has the pool's id", async () => {
    const { pool, ocean } = setup();
    ocean.pageSize = 1;
    const first = ocean.addCopy("web-2");
    ocean.addCopy("web-3", { status: "new", networks: { v4: [], v6: [] } });
    for (const [, name, tags] of FOREIGN) ocean.addDroplet(name, { tags });
    ocean.addDroplet(`${PREFIX}a-web-2`);

    const { resources, readAt } = await pool.list();

    expect(resources).toEqual([
      {
        kind: "server",
        id: String(first.id),
        name: "web-2",
        serverType: "s-1vcpu-2gb",
        location: "fra1",
        createdAt: "2026-12-24T10:00:00.000Z",
        ready: true,
        ipv4: "192.0.2.7",
      },
      expect.objectContaining({ name: "web-3", ready: false }),
    ]);
    expect(resources[1]).not.toHaveProperty("ipv4");
    expect(readAt).toBe(NOW);
  });

  it.each<[string, Partial<Droplet>]>([
    ["has no tags yet", { tags: [] }],
    ["was renamed", { name: "my server" }],
  ])("keeps a server that %s", async (_what, fields) => {
    const { pool, ocean } = setup();
    ocean.addCopy("web-2", fields);
    expect((await pool.list()).resources.map(({ name }) => name)).toEqual(["web-2"]);
  });

  it.each([
    ["is off", "off"],
    ["is being put away", "archive"],
  ])("lists a server that %s as not ready", async (_what, status) => {
    const { pool, ocean } = setup();
    ocean.addCopy("web-2", { status });
    expect((await pool.list()).resources).toMatchObject([{ name: "web-2", ready: false }]);
  });

  it.each<[string, unknown]>([
    ["has no list", { links: {} }],
    ["has a server without a name", { droplets: [{ id: 1, status: "active" }] }],
    [
      "gives the same page again",
      {
        droplets: [],
        links: { pages: { next: `https://api.digitalocean.com${DROPLETS}?page=1` } },
      },
    ],
    [
      "names a next page without its number",
      { droplets: [], links: { pages: { next: DROPLETS } } },
    ],
  ])("is an error, not empty, when the answer %s", async (_what, answer) => {
    const again = () => json(200, answer);
    const { pool } = setup({ faults: { [`GET ${DROPLETS}`]: [again, again, again] } });
    expect((await failure(pool.list())).code).toBe("PROVIDER_ERROR");
  });
});

describe("create", () => {
  it("makes a server that nothing gets into, with a key that nobody has", async () => {
    const { pool, ocean, made, changes } = setup();
    const created = await pool.create(web2);

    expect(created).toEqual({
      kind: "server",
      id: String(ocean.list(DROPLETS)[0]?.id),
      name: "web-2",
      serverType: "s-1vcpu-2gb",
      location: "fra1",
      createdAt: NOW,
      ready: false,
    });
    // The key comes before the server: DigitalOcean takes each key only once.
    expect(changes()).toEqual([
      "POST /v2/tags",
      `POST ${FIREWALLS}`,
      `POST ${KEYS}`,
      `POST ${DROPLETS}`,
    ]);
    expect(made("POST /v2/tags").map(({ body }) => body)).toEqual([{ name: POOL_TAG }]);
    const everywhere = { addresses: ["0.0.0.0/0", "::/0"] };
    expect(made(`POST ${FIREWALLS}`).map(({ body }) => body)).toEqual([
      {
        name: PREFIX,
        tags: [POOL_TAG],
        inbound_rules: [],
        outbound_rules: ["tcp", "udp", "icmp"].map((protocol) => ({
          protocol,
          ports: "0",
          destinations: everywhere,
        })),
      },
    ]);
    expect(made(`POST ${KEYS}`).map(({ body }) => body)).toEqual([
      {
        name: expect.stringMatching(
          new RegExp(`^${PREFIX}-web-2 ${NOW.replace(".", "\\.")} [0-9a-f]{8}$`),
        ),
        public_key: publicKeyOfName(`${PREFIX}-web-2`),
      },
    ]);
    expect(made(`POST ${DROPLETS}`).map(({ body }) => body)).toEqual([
      {
        name: `${PREFIX}-web-2`,
        region: "fra1",
        size: "s-1vcpu-2gb",
        image: "ubuntu-24-04-x64",
        ssh_keys: [ocean.list(KEYS)[0]?.id],
        backups: false,
        ipv6: false,
        monitoring: false,
        with_droplet_agent: false,
        tags: [...APP_TAGS, POOL_TAG, "opscrew-copy:web-2"],
        user_data: USER_DATA,
      },
    ]);
  });

  it("uses the pool's firewall for the next server too", async () => {
    const { pool, ocean, made } = setup();
    await pool.create(web2);
    await pool.create({ ...web2, name: "web-3" });
    expect(made(`POST ${FIREWALLS}`)).toHaveLength(1);
    expect(ocean.names(DROPLETS)).toEqual([`${PREFIX}-web-2`, `${PREFIX}-web-3`]);
  });

  it("uses a tag and a firewall whose answers were lost", async () => {
    const { pool, ocean } = setup({
      faults: { "POST /v2/tags": ["lost"], [`POST ${FIREWALLS}`]: ["lost"] },
    });
    await pool.create(web2);
    expect(ocean.names("/v2/tags")).toEqual([POOL_TAG]);
    expect(ocean.names(FIREWALLS)).toEqual([PREFIX]);
    expect(ocean.names(DROPLETS)).toEqual([`${PREFIX}-web-2`]);
  });

  it.each<[string, Item, string]>([
    ["lets something in", { inbound_rules: [{ protocol: "tcp", ports: "22" }] }, "was changed"],
    ["isn't on the pool's servers", { tags: ["web"] }, "was changed"],
    ["failed", { status: "failed" }, "failed"],
  ])("makes no server when that firewall %s", async (_what, fields, said) => {
    const { pool, ocean, changes } = setup();
    ocean.addFirewall(fields);
    expect((await failure(pool.create(web2))).message).toContain(said);
    expect(changes()).toEqual([]);
  });

  it("returns the server that has the name already", async () => {
    const { pool, ocean, changes } = setup();
    const standing = ocean.addCopy("web-2");
    expect((await pool.create(web2)).id).toBe(String(standing.id));
    expect(changes()).toEqual([]);
  });

  it("refuses a standing server of another size", async () => {
    const { pool, ocean } = setup();
    ocean.addCopy("web-2");
    const error = await failure(pool.create({ ...web2, serverType: "s-1vcpu-1gb" }));
    expect(error.message).toContain("a s-1vcpu-2gb in fra1, not a s-1vcpu-1gb in fra1");
    expect(ocean.list(DROPLETS)).toHaveLength(1);
  });

  it("finds the server a lost answer made, and never asks for a second", async () => {
    const { pool, ocean, made, waits } = setup({ faults: { [`POST ${DROPLETS}`]: ["lost"] } });
    const { id } = await pool.create(web2);
    expect(ocean.list(DROPLETS).map((droplet) => String(droplet.id))).toEqual([id]);
    expect(made(`POST ${DROPLETS}`)).toHaveLength(1);
    expect(waits).toEqual([5000]);
  });

  describe("while a server that was made isn't on the list yet", () => {
    /** The first create got no answer, and the list doesn't show what it made. */
    async function late(more: Setup["faults"] = {}) {
      const ocean = new FakeDigitalOcean();
      const faults = { [`POST ${DROPLETS}`]: [refusal(502, "server_error")], ...more };
      const error = await failure(setup({ ocean, faults }).pool.create(web2));
      return { ...setup({ ocean }), ocean, error };
    }

    it("makes no second one", async () => {
      const { pool, made } = await late();
      const error = await failure(pool.create(web2));
      expect(error.message).toContain("doesn't show it yet");
      expect(error.hint).toContain(NOW);
      expect(made(`POST ${DROPLETS}`)).toEqual([]);
      // Another copy doesn't wait for it.
      await pool.create({ ...web2, name: "web-3" });
    });

    it("makes no second one either if DigitalOcean took the same SSH key again", async () => {
      const { pool, ocean, made } = await late();
      ocean.takesKeysTwice = true;
      expect((await failure(pool.create(web2))).message).toContain("doesn't show it yet");
      expect(made(`POST ${DROPLETS}`)).toEqual([]);
      expect(ocean.list(KEYS)).toHaveLength(1);
    });

    it.each([429, 401, 403])("holds its name when each look for it gets a %i", async (status) => {
      const refused = () => refusal(status, "refused");
      const { pool, ocean, made, error } = await late({
        [`GET ${DROPLETS}`]: [() => undefined, ...Array.from({ length: 12 }, () => refused)],
      });
      expect(error.message).toContain("HTTP 502");
      expect(ocean.list(KEYS)).toHaveLength(1);
      await failure(pool.create(web2));
      expect(made(`POST ${DROPLETS}`)).toEqual([]);
    });

    it("returns it once the list shows it", async () => {
      const { pool, ocean } = await late();
      const { id } = ocean.addDroplet(`${PREFIX}-web-2`);
      expect((await pool.create(web2)).id).toBe(String(id));
    });

    it("lets the name go after a quarter of an hour, and makes one then", async () => {
      const ocean = new FakeDigitalOcean();
      const key = ocean.addKey("web-2", "2026-12-24T12:15:01.000Z");
      const { pool, made } = setup({ ocean });
      await failure(pool.create(web2));
      expect(ocean.list(KEYS)).toEqual([key]);
      key.name = `${PREFIX}-web-2 2026-12-24T12:14:59.000Z 01234567`;
      expect((await failure(pool.create(web2))).message).toContain("left its SSH key");
      expect(made(`POST ${DROPLETS}`)).toEqual([]);
      await pool.create(web2);
      expect(ocean.names(DROPLETS)).toEqual([`${PREFIX}-web-2`]);
    });

    it("isn't misled by a delete that sees no server", async () => {
      const { pool, ocean } = await late();
      expect(await pool.delete("web-2")).toEqual([]);
      expect(ocean.list(KEYS)).toHaveLength(1);
      // The firewall stays as well: the server may still come.
      expect(ocean.names(FIREWALLS)).toEqual([PREFIX]);
    });
  });

  it("leaves a key that someone renamed, and says what to do with it", async () => {
    const { pool, ocean, made } = setup();
    ocean.addKey("web-2").name = "whose is this";
    const { hint } = await failure(pool.create(web2));
    expect(hint).toContain("delete the SSH key whose is this");
    expect(await pool.delete("web-2")).toEqual([]);
    expect(ocean.names(KEYS)).toEqual(["whose is this"]);
    expect(made(`POST ${DROPLETS}`)).toEqual([]);
  });

  it("goes on when only the answer about its key was lost", async () => {
    const { pool, ocean } = setup({ faults: { [`POST ${KEYS}`]: ["lost"] } });
    await pool.create(web2);
    expect(ocean.names(DROPLETS)).toEqual([`${PREFIX}-web-2`]);
  });

  it.each<[string, Response]>([
    ["DigitalOcean fails to take", refusal(502, "server_error")],
    [
      "DigitalOcean has, but doesn't list,",
      refusal(422, "unprocessable_entity", "SSH Key is already in use on your account"),
    ],
  ])("makes no server with a key that %s", async (_what, answer) => {
    const { pool, made } = setup({ faults: { [`POST ${KEYS}`]: [answer] } });
    await failure(pool.create(web2));
    expect(made(`POST ${DROPLETS}`)).toEqual([]);
  });

  it("lets the name go at once when DigitalOcean refuses the server, and says why", async () => {
    const message = "creating this/these droplet(s) will exceed your droplet limit";
    const { pool, ocean, waits } = setup({
      faults: { [`POST ${DROPLETS}`]: [refusal(422, "unprocessable_entity", message)] },
    });
    expect((await failure(pool.create(web2))).message).toContain(message);
    expect(waits).toEqual([]);
    expect(ocean.list(KEYS)).toEqual([]);
  });

  it.each(FOREIGN)(
    "never takes a server with %s for its own, nor deletes it",
    async (_what, name, tags) => {
      const { pool, ocean } = setup();
      const theirs = ocean.addDroplet(name, { tags });
      const { id } = await pool.create(web2);
      expect(id).not.toBe(String(theirs.id));
      await pool.delete("web-2");
      expect(await pool.delete("web-2")).toEqual([]);
      expect(ocean.list(DROPLETS)).toEqual([theirs]);
    },
  );

  it("says nothing of the token or the first-boot data in an error", async () => {
    const answer = refusal(422, "unprocessable_entity", `${poolToken} no`);
    const { pool } = setup({ faults: { [`POST ${DROPLETS}`]: [answer] } });
    const error = await failure(pool.create(web2));
    const text = JSON.stringify([error.message, error.hint, error.stack, String(error.cause)]);
    expect(text).not.toContain(poolToken);
    expect(text).not.toContain("first boot");
  });
});

describe("delete", () => {
  it("deletes the server and its key, and nothing of another copy", async () => {
    const { pool, ocean, changes } = setup();
    ocean.addFirewall();
    const { id } = ocean.addCopy("web-2");
    const [key] = ocean.list(KEYS);
    ocean.addCopy("web-22");
    expect(await pool.delete("web-2")).toEqual([]);
    expect(changes()).toEqual([`DELETE ${DROPLETS}/${id}`, `DELETE ${KEYS}/${key?.id}`]);
    expect(ocean.names(DROPLETS)).toEqual([`${PREFIX}-web-22`]);
    expect(ocean.list(KEYS)).toHaveLength(1);
    expect(ocean.list(FIREWALLS)).toHaveLength(1);
  });

  it("returns a server that the list still shows, but not its key", async () => {
    const ocean = new FakeDigitalOcean();
    const droplet = ocean.addCopy("web-2");
    const { pool } = setup({
      ocean,
      faults: { [`DELETE ${DROPLETS}/${droplet.id}`]: [new Response(null, { status: 204 })] },
    });
    expect(await pool.delete("web-2")).toMatchObject([{ kind: "server", id: String(droplet.id) }]);
    expect(ocean.list(KEYS)).toEqual([]);
    ocean.list(DROPLETS).length = 0;
    expect(await pool.delete("web-2")).toEqual([]);
  });

  it("deletes each server of a name", async () => {
    const { pool, ocean } = setup();
    ocean.addCopy("web-2");
    ocean.addDroplet(`${PREFIX}-web-2`);
    expect(await pool.delete("web-2")).toEqual([]);
    expect(ocean.list(DROPLETS)).toEqual([]);
  });

  it("deletes the pool's firewall with the last server, and may leave it", async () => {
    const ocean = new FakeDigitalOcean();
    const { id } = ocean.addFirewall();
    ocean.addFirewall({ name: "theirs" });
    ocean.addCopy("web-2");
    const { pool } = setup({
      ocean,
      faults: { [`DELETE ${FIREWALLS}/${id}`]: [refusal(422, "unprocessable_entity")] },
    });
    expect(await pool.delete("web-2")).toEqual([]);
    expect(ocean.names(FIREWALLS)).toEqual([PREFIX, "theirs"]);
    expect(await pool.delete("web-2")).toEqual([]);
    expect(ocean.names(FIREWALLS)).toEqual(["theirs"]);
  });

  it("deletes a key that a create left long ago", async () => {
    const { pool, ocean } = setup();
    ocean.addKey("web-2");
    expect(await pool.delete("web-2")).toEqual([]);
    expect(ocean.list(KEYS)).toEqual([]);
  });

  describe("with a server on the list that may be an earlier one", () => {
    const KEY_MADE_AT = "2026-12-24T12:29:00.000Z";

    it.each<[string, string, number]>([
      ["keeps the key of a create after it", "2026-12-24T12:28:59Z", 1],
      ["deletes the key it was made with", "2026-12-24T12:29:00Z", 0],
    ])("%s", async (_what, created_at, keys) => {
      const { pool, ocean } = setup();
      ocean.addFirewall();
      ocean.addKey("web-2", KEY_MADE_AT);
      ocean.addDroplet(`${PREFIX}-web-2`, { created_at });
      expect(await pool.delete("web-2")).toEqual([]);
      expect(ocean.names(DROPLETS)).toEqual([]);
      expect(ocean.list(KEYS)).toHaveLength(keys);
      expect(ocean.list(FIREWALLS)).toHaveLength(keys);
    });

    it("keeps a key that doesn't say when it was made", async () => {
      const { pool, ocean } = setup();
      ocean.addCopy("web-2");
      for (const key of ocean.list(KEYS)) key.name = "whose is this";
      expect(await pool.delete("web-2")).toEqual([]);
      expect(ocean.names(KEYS)).toEqual(["whose is this"]);
    });

    it("dates a key by DigitalOcean's clock alone", async () => {
      const ocean = new FakeDigitalOcean();
      const firewalls = [ocean.addFirewall()];
      /** An answer that doesn't say what time it is there. */
      const timeless = (body: Item) => new Response(JSON.stringify(body));
      const { pool } = setup({
        ocean,
        faults: {
          [`GET ${DROPLETS}`]: [timeless({ droplets: [] })],
          [`GET ${FIREWALLS}`]: [timeless({ firewalls })],
          [`GET ${KEYS}`]: [timeless({ ssh_keys: [] })],
        },
      });
      await pool.create(web2);
      expect(String(ocean.names(KEYS)[0])).toContain(`${PREFIX}-web-2 unknown `);
    });
  });

  it("throws a refusal, and keeps the key with the server", async () => {
    const ocean = new FakeDigitalOcean();
    const { id } = ocean.addCopy("web-2");
    const failing = (fault: Response) =>
      setup({ ocean, faults: { [`DELETE ${DROPLETS}/${id}`]: [fault] } }).pool.delete("web-2");
    expect((await failure(failing(forbidden()))).hint).toContain("team");
    expect((await failure(failing(refusal(500, "server_error")))).message).toContain("HTTP 500");
    // DigitalOcean takes one change of a Droplet at a time.
    const pending = refusal(422, "unprocessable_entity", "Droplet already has a pending event.");
    expect(await failing(pending)).toHaveLength(1);
    expect(ocean.list(KEYS)).toHaveLength(1);
  });

  it("is an error when the list after it can't be read", async () => {
    const ocean = new FakeDigitalOcean();
    ocean.addCopy("web-2");
    const faults = { [`GET ${DROPLETS}`]: [() => undefined, json(200, {})] };
    await failure(setup({ ocean, faults }).pool.delete("web-2"));
  });
});

describe("hourlyPrice", () => {
  const PRICED = { slug: "s-1vcpu-2gb", price_hourly: 0.01786 };

  it("is the size's own", async () => {
    const { pool } = setup();
    expect(await pool.hourlyPrice("s-1vcpu-2gb")).toEqual({ amount: 0.01786, currency: "USD" });
  });

  it.each<[string, Item[]]>([
    ["a size that DigitalOcean doesn't have", []],
    ["no hourly price", [{ slug: "s-1vcpu-2gb", regions: ["fra1"] }]],
    ["a price that isn't one", [{ slug: "s-1vcpu-2gb", price_hourly: 0, regions: ["fra1"] }]],
    ["a size that isn't sold in the region", [{ ...PRICED, regions: ["nyc3"] }]],
  ])("is an error with %s", async (_what, sizes) => {
    const { pool, ocean } = setup();
    ocean.sizes = sizes;
    await failure(pool.hourlyPrice("s-1vcpu-2gb"));
  });
});
describe("probe", () => {
  const PROVISIONING = { DIGITALOCEAN_TOKEN: ownToken };
  /** DigitalOcean with the app's own Droplet, in the team of OpsCrew's own token. */
  function withApp() {
    const ocean = new FakeDigitalOcean();
    const app = ocean.addDroplet("shop", {}, OWN_TEAM);
    return { ocean, app };
  }
  const reasonOf = async (world: ReturnType<typeof setup>) => {
    const result = await world.pool.probe(PROVISIONING);
    return result.ok ? "" : result.reason;
  };

  it("passes for a token of the pool's team alone, and changes nothing", async () => {
    const { ocean, app } = withApp();
    ocean.addCopy("web-2");
    ocean.addFirewall();
    ocean.add("/v2/vpcs", { id: "vpc-1", name: "default-fra1", default: true });
    const { pool, calls, changes } = setup({ ocean });
    expect(await pool.probe(PROVISIONING)).toEqual({ ok: true });
    const tried = calls.filter(({ call }) => call === `GET ${DROPLETS}/${app.id}`);
    expect(tried.map(({ token }) => token)).toEqual([poolToken, ownToken]);
    expect(changes()).toEqual([]);
  });

  it("takes the other name of OpsCrew's own token too", async () => {
    const { ocean } = withApp();
    const { pool } = setup({ ocean });
    expect(await pool.probe({ DIGITALOCEAN_ACCESS_TOKEN: ownToken })).toEqual({ ok: true });
  });

  it("passes with more read scopes that go with Droplets, as long as there is nothing", async () => {
    const { ocean } = withApp();
    const more = ["load_balancer:read", "block_storage:read", "reserved_ip:read"];
    ocean.tokens[poolToken] = { team: POOL_TEAM, scopes: [...SCOPES, ...more] };
    ocean.add("/v2/vpcs", { id: "vpc-1", name: "default-fra1", default: true });
    expect(await setup({ ocean }).pool.probe(PROVISIONING)).toEqual({ ok: true });
  });

  it("refuses OpsCrew's own token, and another token of its team", async () => {
    const { ocean } = withApp();
    const { pool } = setup({ ocean });
    expect(await pool.probe({ DIGITALOCEAN_TOKEN: poolToken })).toMatchObject({
      ok: false,
      reason: expect.stringContaining("is the token OpsCrew itself uses (DIGITALOCEAN_TOKEN)"),
    });
    ocean.tokens[poolToken] = { team: OWN_TEAM, scopes: SCOPES };
    expect(await reasonOf(setup({ ocean }))).toContain(`the team The ${OWN_TEAM}`);
  });

  it("refuses a token with Full Access", async () => {
    const { ocean } = withApp();
    ocean.tokens[poolToken] = { team: POOL_TEAM, scopes: ["all"] };
    const reason = await reasonOf(setup({ ocean }));
    expect(reason).toMatch(/also reads billing, Spaces keys, .* and \d+ more\. /);
    expect(reason).toContain("custom scopes");
    expect(reason).toContain("actions, regions, sizes, image, snapshot and vpc");
  });

  it("refuses one that may read databases, though there are none", async () => {
    const { ocean } = withApp();
    ocean.tokens[poolToken] = { team: POOL_TEAM, scopes: [...SCOPES, "database:read"] };
    expect(await reasonOf(setup({ ocean }))).toContain("databases");
  });

  it.each(NEEDLESS)("refuses one with %s, though nothing is at %s", async (scope, _path, named) => {
    const { ocean } = withApp();
    ocean.tokens[poolToken] = { team: POOL_TEAM, scopes: [...SCOPES, scope] };
    expect(await reasonOf(setup({ ocean }))).toContain(`it also reads ${named}. `);
  });

  it.each<[string, Item, string, string]>([
    ["/v2/droplets", { name: "thing" }, "droplet:read", "Droplet thing"],
    ["/v2/droplets?type=gpus", { name: "thing" }, "droplet:read", "Droplet thing"],
    ["/v2/droplets/autoscale", { name: "thing" }, "droplet:read", "autoscale pool thing"],
    ["/v2/snapshots", { name: "thing" }, "snapshot:read", "snapshot thing"],
    ["/v2/images?private=true", { name: "thing" }, "image:read", "image thing"],
    ["/v2/volumes", { name: "thing" }, "block_storage:read", "volume thing"],
    ["/v2/account/keys", { name: "thing" }, "ssh_key:read", "SSH key thing"],
    ["/v2/firewalls", { name: "thing" }, "firewall:read", "firewall thing"],
    ["/v2/reserved_ips", { id: undefined, ip: "192.0.2.9" }, "reserved_ip:read", "192.0.2.9"],
    ["/v2/reserved_ipv6", { id: undefined, ip: "2001:db8::9" }, "reserved_ip:read", "2001:db8::9"],
    ["/v2/load_balancers", { name: "thing" }, "load_balancer:read", "load balancer thing"],
    ["/v2/certificates", { name: "thing" }, "certificate:read", "certificate thing"],
    ["/v2/vpcs", { name: "thing", default: false }, "vpc:read", "VPC network thing"],
  ])("refuses a team with something else in %s", async (path, fields, scope, named) => {
    const { ocean } = withApp();
    ocean.tokens[poolToken] = { team: POOL_TEAM, scopes: [...SCOPES, scope] };
    if (path === "/v2/droplets") ocean.addDroplet("thing");
    else ocean.add(path, fields);
    const reason = await reasonOf(setup({ ocean }));
    expect(reason).toContain("reaches more than the servers of this pool");
    expect(reason).toContain(named);
  });

  it("names the servers of another pool of this app apart", async () => {
    const { ocean } = withApp();
    for (const [, name, tags] of FOREIGN) ocean.addDroplet(name, { tags });
    ocean.addDroplet("shop-prod-eeeeeeeeeeee-web-2");
    const reason = await reasonOf(setup({ ocean }));
    expect(reason).toContain("with the tags or names of shop (prod)");
    expect(reason).toContain(`without the id of this pool (${POOL_ID})`);
    for (const name of ["shop-prod-web-2", "ffffffffffff-web-2", "eeeeeeeeeeee-web-2"]) {
      expect(reason).toContain(name);
    }
    expect(reason).not.toContain("reaches more than");
  });

  it("refuses one that reads the app's Droplet", async () => {
    const { ocean, app } = withApp();
    const faults = { [`GET ${DROPLETS}/${app.id}`]: [json(200, { droplet: app })] };
    expect(await reasonOf(setup({ ocean, faults }))).toContain(`Droplet shop (id ${app.id})`);
  });

  it("stops without OpsCrew's own token, and without a Droplet of the user's to try", async () => {
    expect((await failure(setup().pool.probe({}))).code).toBe("CREDENTIALS_MISSING");
    const error = await failure(setup().pool.probe(PROVISIONING));
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.hint).toContain("DIGITALOCEAN_TOKEN");
  });

  it("takes no Droplet for proof that only OpsCrew's own list still has", async () => {
    const ocean = new FakeDigitalOcean();
    const { id } = ocean.addDroplet("gone", {}, OWN_TEAM);
    const gone = () => refusal(404, "not_found");
    const probed = () => {
      const faults = { [`GET ${DROPLETS}/${id}`]: [gone, gone] };
      return setup({ ocean, faults }).pool.probe(PROVISIONING);
    };
    expect((await failure(probed())).code).toBe("PHASE_PRECONDITION");
    const app = ocean.addDroplet("shop", {}, OWN_TEAM);
    expect(await probed()).toEqual({ ok: true });
    const faults = {
      [`GET ${DROPLETS}/${id}`]: [gone, gone],
      [`GET ${DROPLETS}/${app.id}`]: [json(200, { droplet: app })],
    };
    expect(await reasonOf(setup({ ocean, faults }))).toContain(`Droplet shop (id ${app.id})`);
  });

  it.each<[string, string, () => Response]>([
    ["the pool's own list is refused", `GET ${DROPLETS}`, forbidden],
    ["the account isn't readable", "GET /v2/account", forbidden],
    [
      "the account names no team",
      "GET /v2/account",
      () => json(200, { account: { status: "active" } }),
    ],
    ["a list has nothing it can read", "GET /v2/volumes", () => json(200, {})],
    ["a kind fails", "GET /v2/certificates", () => refusal(500, "server_error")],
    [
      "a refusal isn't DigitalOcean's",
      "GET /v2/databases",
      () => new Response("<html>blocked</html>", { status: 403 }),
    ],
    ["billing fails", "GET /v2/customers/my/balance", () => refusal(500, "server_error")],
    ["billing answers oddly", "GET /v2/customers/my/balance", () => refusal(400, "bad_request")],
  ])("stops when %s", async (_what, call, answer) => {
    const { ocean } = withApp();
    const { pool } = setup({ ocean, faults: { [call]: Array(5).fill(answer) } });
    await failure(pool.probe(PROVISIONING));
  });

  it.each<[string, () => Response, boolean]>([
    ["that it isn't there", () => refusal(404, "not_found"), true],
    ["that the token may not", forbidden, true],
    ["a 403 of something else", () => new Response("blocked", { status: 403 }), false],
    ["a 404 of something else", () => refusal(404, "no_such_route"), false],
    ["a failure", () => refusal(500, "server_error"), false],
    ["a rate limit", () => refusal(429, "too_many_requests"), false],
  ])("takes %s about the app's Droplet as DigitalOcean means it", async (_what, answer, ok) => {
    const { ocean, app } = withApp();
    const poolsOnly = (token: string) => (token === poolToken ? answer() : undefined);
    const faults = { [`GET ${DROPLETS}/${app.id}`]: Array(5).fill(poolsOnly) };
    const { pool } = setup({ ocean, faults });
    if (ok) expect(await pool.probe(PROVISIONING)).toEqual({ ok: true });
    else await failure(pool.probe(PROVISIONING));
  });
});
