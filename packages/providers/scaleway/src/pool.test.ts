import { OpsCrewError, Redactor } from "@opscrew/core";
import { fakeToken } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { scalewayServerPool } from "./pool";

/** Scaleway's keys, projects and organizations all have ids of this form. */
const uuid = (label: string) =>
  fakeToken("{{hex:8}}-{{hex:4}}-4{{hex:3}}-8{{hex:3}}-{{hex:12}}", label);
const poolKey = uuid("pool key");
const ownKey = uuid("own key");
const POOL_PROJECT = uuid("pool project");
const OWN_PROJECT = uuid("own project");
const THIRD_PROJECT = uuid("third project");
const ORGANIZATION = uuid("organization");
const USER_DATA = "#cloud-config\n# first boot\n";
const ZONE = "/instance/v1/zones/fr-par-1";

const POOL_ID = "0a1b2c3d4e5f";
/** What another project of the user can have too: its app has the same name and environment. */
const NAMESAKE = ["managed-by:opscrew", "opscrew-pool:shop", "opscrew-environment:prod"];
const POOLS = [...NAMESAKE, `opscrew-pool-id:${POOL_ID}`];
/** The tags of a server that isn't this pool's, with the same app, environment and copy. */
const FOREIGN: [string, string[]][] = [
  ["no pool id", [...NAMESAKE, "opscrew-copy:web-2"]],
  ["another pool's id", [...NAMESAKE, "opscrew-pool-id:ffffffffffff", "opscrew-copy:web-2"]],
];

interface Item {
  id: string;
  project: string;
  tags: string[];
  [field: string]: unknown;
}

/** What a key may do: with Instances in its projects, and with nothing else unless named. */
interface Rights {
  projects: string[] | "all";
  /** Other products by the start of their path, such as `/rdb/`, or `/` for all. */
  products?: string[];
  /** A list that names no project has what the key reaches, instead of being refused. */
  filters?: true;
}

/** Scaleway, as far as a pool's calls see it: every project of it, and two keys. */
class FakeScaleway {
  /** By the path that lists them. */
  readonly lists = new Map<string, Item[]>();
  readonly rights: Record<string, Rights> = {
    [poolKey]: { projects: [POOL_PROJECT] },
    [ownKey]: { projects: "all" },
  };
  /** What a server gets at its first boot, by its id. */
  readonly userData = new Map<string, string>();
  pageSize = 100;
  types: Record<string, unknown> = {
    "DEV1-S": {
      arch: "x86_64",
      ncpus: 2,
      ram: 2_147_483_648,
      volumes_constraint: { min_size: 0, max_size: 20_000_000_000 },
    },
  };
  products: unknown[] = [
    price("/instance/server/dev1_s/fr-par-1", 8_976_000, "DEV1-S"),
    price("/instance/volume/l_ssd/fr-par-1", 49_000),
    price("/network/ipam/ipv4/fr-par-1", 5_000_000),
  ];
  images: unknown[] = [
    { id: "arm-image", arch: "arm64", compatible_commercial_types: ["DEV1-S"] },
    { id: "ubuntu-image", arch: "x86_64", compatible_commercial_types: ["DEV1-S", "GP1-XS"] },
  ];
  #id = 0;

  list(path: string): Item[] {
    const items = this.lists.get(path) ?? [];
    this.lists.set(path, items);
    return items;
  }

  add(path: string, name: string | undefined, fields: Partial<Item> = {}): Item {
    const kind = path.split("/").at(-1)?.replace(/s$/, "") ?? "thing";
    this.#id += 1;
    const item: Item = {
      id: `${kind}-${this.#id}`,
      name,
      project: POOL_PROJECT,
      tags: [],
      ...fields,
    };
    this.list(path).push(item);
    return item;
  }

  /** A server with its local disk. */
  addServer(name: string, fields: Partial<Item> = {}, zone = "fr-par-1"): Item {
    const path = `/instance/v1/zones/${zone}`;
    const { project = POOL_PROJECT } = fields;
    const volume = this.add(`${path}/volumes`, "Ubuntu 24.04", { project });
    const server = this.add(`${path}/servers`, name, {
      commercial_type: "DEV1-S",
      zone,
      state: "running",
      creation_date: "2026-12-24T10:00:00.123456+00:00",
      organization: ORGANIZATION,
      public_ips: [{ address: "192.0.2.7", family: "inet" }],
      volumes: { "0": { id: volume.id, volume_type: "l_ssd" } },
      allowed_actions: ["poweroff", "terminate", "reboot"],
      ...fields,
    });
    volume.server = { id: server.id, name };
    return server;
  }

  /** A server of the pool with its disk, as an earlier create left them. */
  addCopy(name: string, fields: Partial<Item> = {}): Item {
    const tags = [...POOLS, `opscrew-copy:${name}`];
    const server = this.addServer(`shop-${name}`, { tags, ...fields });
    const volume = this.list(`${ZONE}/volumes`).at(-1);
    if (volume !== undefined) volume.tags = tags;
    return server;
  }

  names(kind: string): unknown[] {
    return this.list(`${ZONE}/${kind}`).map((item) => item.name);
  }

  /** What Scaleway was doing is done: servers have started, or are gone with their disks. */
  settle(): void {
    for (const server of [...this.list(`${ZONE}/servers`)]) {
      if (server.state === "starting") {
        Object.assign(server, { state: "running", allowed_actions: ["poweroff", "terminate"] });
      }
      if (server.state !== "stopping") continue;
      this.#remove(`${ZONE}/servers`, server);
      for (const volume of this.#disks(server)) this.#remove(`${ZONE}/volumes`, volume);
    }
  }

  #disks(server: Item): Item[] {
    return this.list(`${ZONE}/volumes`).filter(
      (volume) => (volume.server as { id: string } | null)?.id === server.id,
    );
  }

  #remove(path: string, item: Item): void {
    this.lists.set(
      path,
      this.list(path).filter((one) => one !== item),
    );
  }

  answer(method: string, url: URL, key: string, body: unknown): Response {
    const { pathname: path, searchParams: query } = url;
    if (path.endsWith("/products/servers")) return json(200, { servers: this.types });
    if (path.startsWith("/product-catalog/")) {
      return json(200, { products: this.products, total_count: this.products.length });
    }
    const rights = this.rights[key];
    if (rights === undefined) return refusal(401, "denied_authentication");
    if (path === "/marketplace/v2/local-images") {
      return json(200, { local_images: this.images, total_count: this.images.length });
    }
    if (path.startsWith("/account/v3/projects/")) {
      return hasProduct(rights, path)
        ? json(200, { id: path.split("/").at(-1), organization_id: ORGANIZATION })
        : refusal(403, "permissions_denied");
    }
    const [, list = path, id, rest] =
      path.match(/^(\/instance\/v1\/zones\/[^/]+\/[^/]+)(?:\/([^/]+))?(?:\/(.+))?$/) ?? [];
    if (id !== undefined) return this.#one(method, list, id, rest, rights, body);
    if (method === "POST") return this.#create(list, body as Record<string, unknown>);
    return this.#page(list, rights, query);
  }

  #page(path: string, rights: Rights, query: URLSearchParams): Response {
    const isInstance = path.startsWith("/instance/");
    const project = query.get("project") ?? query.get("project_id");
    const { projects } = rights;
    const reaches = (one: string) => projects === "all" || projects.includes(one);
    if (
      (!isInstance && !hasProduct(rights, path)) ||
      (project === null ? projects !== "all" && !rights.filters : !reaches(project))
    ) {
      return refusal(403, "permissions_denied");
    }
    const tags = (query.get("tags") ?? "").split(",").filter((tag) => tag !== "");
    const found = this.list(path).filter(
      (item) =>
        reaches(item.project) &&
        (project === null || item.project === project) &&
        tags.every((tag) => item.tags.includes(tag)),
    );
    const from = (Number(query.get("page")) - 1) * this.pageSize;
    const key = path.split("/").at(-1)?.replace("-", "_") ?? "";
    const items = found.slice(from, from + this.pageSize);
    return isInstance
      ? json(200, { [key]: items }, { "x-total-count": String(found.length) })
      : json(200, { [key]: items, total_count: found.length });
  }

  #one(
    method: string,
    list: string,
    id: string,
    rest: string | undefined,
    { projects }: Rights,
    body: unknown,
  ): Response {
    const item = this.list(list).find((one) => one.id === id);
    if (item === undefined) return refusal(404, "not_found");
    if (projects !== "all" && !projects.includes(item.project)) {
      return refusal(403, "permissions_denied");
    }
    const kind = list.split("/").at(-1);
    if (rest === "user_data/cloud-init") {
      this.userData.set(id, String(body));
      return new Response(null, { status: 204 });
    }
    if (rest === "rules") {
      const { rules = [] } = item as { rules?: unknown[] };
      return json(200, { rules }, { "x-total-count": String(rules.length) });
    }
    if (rest === "action") {
      const { action } = body as { action: string };
      const states: Record<string, string> = { poweron: "stopped", terminate: "running" };
      if (item.state !== (states[action] ?? item.state)) {
        return refusal(400, "invalid_request_error");
      }
      const next: Record<string, string> = { poweron: "starting", terminate: "stopping" };
      item.state = next[action] ?? "stopped";
      item.allowed_actions = [];
      return json(202, { task: { status: "pending" } });
    }
    if (method === "PATCH") Object.assign(item, body);
    if (method !== "DELETE") return json(200, { [kind?.replace(/s$/, "") ?? ""]: item });
    if (kind === "servers") {
      if (item.state !== "stopped") return refusal(400, "invalid_request_error");
      for (const volume of this.#disks(item)) volume.server = null;
    } else if (kind === "volumes" && item.server) {
      return refusal(400, "precondition_failed");
    }
    this.#remove(list, item);
    return new Response(null, { status: 204 });
  }

  #create(path: string, body: Record<string, unknown>): Response {
    const fields = body as unknown as Partial<Item>;
    if (path.endsWith("/security_groups")) {
      return json(201, { security_group: this.add(path, String(body.name), fields) });
    }
    const server = this.addServer(String(body.name), {
      project: body.project as string,
      tags: body.tags as string[],
      commercial_type: body.commercial_type,
      state: "stopped",
      public_ips: [],
      allowed_actions: ["poweron", "backup"],
    });
    return json(201, { server });
  }
}

const hasProduct = ({ products }: Rights, path: string) =>
  products?.some((start) => path.startsWith(start)) === true;

function price(sku: string, nanos: number, offer?: string, currency = "EUR") {
  return {
    sku,
    status: "general_availability",
    unit_of_measure: { unit: offer === undefined ? "gigabyte" : "hour", size: 1 },
    price: { retail_price: { currency_code: currency, units: 0, nanos } },
    ...(offer !== undefined && { properties: { instance: { offer_id: offer } } }),
  };
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      date: "Thu, 24 Dec 2026 12:30:00 GMT",
      ...headers,
    },
  });
}

function refusal(status: number, type: string, message = `refused: ${type}`): Response {
  return json(status, { type, message });
}

/**
 * What happens to a request: `lost` is carried out and its answer lost; a response replaces it; a
 * function runs just before it, and may answer it.
 */
type Fault = "lost" | Response | (() => Response | undefined);

interface Setup {
  scaleway?: FakeScaleway;
  /**
   * By `<METHOD> <path>`, without the pool's zone in the path: the fault of each such request in
   * turn, then none.
   */
  faults?: Record<string, Fault[]>;
}

function setup({ scaleway = new FakeScaleway(), faults = {} }: Setup = {}) {
  const calls: { call: string; key: string; query: URLSearchParams; body: unknown }[] = [];
  const waits: number[] = [];
  const redactor = new Redactor();
  const pool = scalewayServerPool({
    credentials: {
      OPSCREW_CONTROLLER_SCW_SECRET_KEY: poolKey,
      OPSCREW_CONTROLLER_SCW_PROJECT_ID: POOL_PROJECT,
    },
    app: "shop",
    environment: "prod",
    poolId: POOL_ID,
    location: "fr-par-1",
    redactor,
    sleep: async (ms) => void waits.push(ms),
    fetch: async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      const call = `${method} ${url.pathname.replace(ZONE, "")}`;
      const key = headers.get("x-auth-token") ?? "";
      const text = init?.body === undefined ? undefined : String(init.body);
      const body =
        text !== undefined && headers.get("content-type") === "application/json"
          ? JSON.parse(text)
          : text;
      calls.push({ call, key, query: url.searchParams, body });
      const next = faults[call]?.shift();
      const fault = typeof next === "function" ? next() : next;
      if (fault instanceof Response) return fault;
      const response = scaleway.answer(method, url, key, body);
      if (fault === "lost") throw new TypeError("fetch failed");
      return response;
    },
  });
  const changes = () => calls.map(({ call }) => call).filter((call) => !call.startsWith("GET "));
  const made = (call: string) => calls.filter((one) => one.call === call);
  return { pool, scaleway, calls, changes, made, waits, redactor };
}

async function failure(promise: Promise<unknown>): Promise<OpsCrewError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(OpsCrewError);
  return error as OpsCrewError;
}

const web2 = { name: "web-2", serverType: "DEV1-S", userData: USER_DATA };

describe("scalewayServerPool", () => {
  const make = (credentials: Record<string, string>) => () =>
    scalewayServerPool({
      credentials,
      app: "shop",
      environment: "prod",
      poolId: POOL_ID,
      location: "fr-par-1",
    });

  it("needs the pool's own key and its project, never OpsCrew's", () => {
    const own = { SCW_SECRET_KEY: ownKey, SCW_DEFAULT_PROJECT_ID: OWN_PROJECT };
    expect(make(own)).toThrow("OPSCREW_CONTROLLER_SCW_SECRET_KEY is not set");
    expect(make({ ...own, OPSCREW_CONTROLLER_SCW_SECRET_KEY: poolKey })).toThrow(
      "OPSCREW_CONTROLLER_SCW_PROJECT_ID is not set",
    );
  });

  it.each([
    ["no id", "shop"],
    ["the secret key", poolKey],
  ])("refuses %s as the project, and doesn't repeat it", (_what, project) => {
    const create = make({
      OPSCREW_CONTROLLER_SCW_SECRET_KEY: poolKey,
      OPSCREW_CONTROLLER_SCW_PROJECT_ID: project,
    });
    expect(create).toThrow("OPSCREW_CONTROLLER_SCW_PROJECT_ID isn't the ID of a Scaleway project.");
  });

  it("registers the key with the redactor", () => {
    expect(setup().redactor.redact(`key ${poolKey}`)).not.toContain(poolKey);
  });
});

describe("list", () => {
  it("reads every page, and only what has the pool's id", async () => {
    const { pool, scaleway } = setup();
    scaleway.pageSize = 1;
    const first = scaleway.addCopy("web-2");
    scaleway.addCopy("web-3", { state: "starting", public_ips: [] });
    scaleway.addServer("shop-web-4");
    for (const [, tags] of FOREIGN) scaleway.addServer("shop-web-5", { tags });

    const { resources, readAt } = await pool.list();

    expect(resources.map(({ kind, name }) => `${kind} ${name}`)).toEqual([
      "server web-2",
      "server web-3",
      "disk web-2",
      "disk web-3",
    ]);
    expect(resources[0]).toEqual({
      kind: "server",
      id: first.id,
      name: "web-2",
      serverType: "DEV1-S",
      location: "fr-par-1",
      createdAt: "2026-12-24T10:00:00.123Z",
      ready: true,
      ipv4: "192.0.2.7",
    });
    expect(resources[1]).toMatchObject({ ready: false });
    expect(resources[1]).not.toHaveProperty("ipv4");
    expect(readAt).toBe("2026-12-24T12:30:00.000Z");
  });

  it("asks for the pool's project alone", async () => {
    const { pool, calls } = setup();
    await pool.list();
    expect(calls.map(({ query }) => query.get("project"))).toEqual([POOL_PROJECT, POOL_PROJECT]);
  });

  it("leaves out what Scaleway lists without the tag, whatever the filter says", async () => {
    const volumes = [{ id: "volume-9", name: "db", tags: NAMESAKE }];
    const { pool } = setup({
      faults: { "GET /volumes": [json(200, { volumes }, { "x-total-count": "1" })] },
    });
    expect((await pool.list()).resources).toEqual([]);
  });

  it.each<[string, unknown, Record<string, string>]>([
    ["doesn't say how many there are", { servers: [] }, {}],
    ["says it in no number", { servers: [] }, { "x-total-count": "many" }],
    ["has fewer entries than Scaleway counts", { servers: [] }, { "x-total-count": "3" }],
    ["has a server without tags", { servers: [{ id: "x", name: "x" }] }, { "x-total-count": "1" }],
    ["isn't a list", { servers: null }, { "x-total-count": "0" }],
  ])("is an error, not empty, when the answer %s", async (_what, body, headers) => {
    const { pool } = setup({ faults: { "GET /servers": [json(200, body, headers)] } });
    expect((await failure(pool.list())).code).toBe("PROVIDER_ERROR");
  });

  it("is an error when a server goes between two pages, which hides another", async () => {
    const scaleway = new FakeScaleway();
    scaleway.pageSize = 2;
    for (const name of ["web-2", "web-3", "web-4", "web-5"]) scaleway.addCopy(name);
    const { pool } = setup({
      scaleway,
      faults: {
        "GET /servers": [
          () => undefined,
          () => {
            const servers = scaleway.list(`${ZONE}/servers`);
            scaleway.lists.set(`${ZONE}/servers`, servers.slice(1));
            return undefined;
          },
        ],
      },
    });
    expect((await failure(pool.list())).message).toContain("changed while");
  });

  it("names the pool's variables when Scaleway refuses the key", async () => {
    for (const [status, type, code] of [
      [401, "denied_authentication", "CREDENTIALS_INVALID"],
      [403, "permissions_denied", "PROVIDER_ERROR"],
    ] as const) {
      const { pool } = setup({ faults: { "GET /servers": [refusal(status, type)] } });
      const error = await failure(pool.list());
      expect(error.code).toBe(code);
      expect(error.hint).toContain("OPSCREW_CONTROLLER_SCW_SECRET_KEY");
    }
  });
});

describe("create", () => {
  it("makes one stopped server, gives it its first boot, and only then starts it", async () => {
    const { pool, scaleway, changes, made } = setup();
    const server = await pool.create(web2);

    expect(server).toMatchObject({ kind: "server", name: "web-2", serverType: "DEV1-S" });
    expect(server.ready).toBe(false);
    const [standing] = scaleway.list(`${ZONE}/servers`);
    const [disk] = scaleway.list(`${ZONE}/volumes`);
    expect(changes()).toEqual([
      "POST /security_groups",
      "POST /servers",
      `PATCH /volumes/${disk?.id}`,
      `PATCH /servers/${standing?.id}/user_data/cloud-init`,
      `POST /servers/${standing?.id}/action`,
    ]);
    const tags = [...POOLS, "opscrew-copy:web-2"];
    expect(made("POST /servers").map((call) => call.body)).toEqual([
      {
        name: "shop-web-2",
        commercial_type: "DEV1-S",
        image: "ubuntu-image",
        project: POOL_PROJECT,
        tags,
        security_group: scaleway.list(`${ZONE}/security_groups`)[0]?.id,
        dynamic_ip_required: true,
        volumes: { "0": { boot: false, size: 20_000_000_000, volume_type: "l_ssd" } },
      },
    ]);
    expect(disk?.tags).toEqual(tags);
    expect(scaleway.userData.get(server.id)).toBe(USER_DATA);
    expect(standing?.state).toBe("starting");
    // The app's own server lookup goes by an `opscrew-app` tag.
    expect(tags.join()).not.toContain("opscrew-app");
  });

  it("puts every server in one group of the pool that lets nothing in", async () => {
    const { pool, scaleway, made } = setup();
    await pool.create(web2);
    await pool.create({ ...web2, name: "web-3" });
    expect(made("POST /security_groups").map((call) => call.body)).toEqual([
      {
        name: "shop-prod-pool",
        description: expect.any(String),
        project: POOL_PROJECT,
        tags: POOLS,
        stateful: true,
        inbound_default_policy: "drop",
        outbound_default_policy: "accept",
        enable_default_security: false,
        project_default: false,
      },
    ]);
    expect(scaleway.names("servers")).toEqual(["shop-web-2", "shop-web-3"]);
  });

  const GROUP = { tags: POOLS, stateful: true, inbound_default_policy: "drop" };
  it.each([
    { stateful: false },
    { inbound_default_policy: "accept" },
    {
      rules: [
        { direction: "outbound", action: "drop" },
        { direction: "inbound", action: "accept" },
      ],
    },
  ])("makes no server when that group was opened: %o", async (change) => {
    const { pool, scaleway, made } = setup();
    scaleway.add(`${ZONE}/security_groups`, "shop-prod-pool", { ...GROUP, ...change });
    expect((await failure(pool.create(web2))).message).toContain("was changed");
    expect(made("POST /servers")).toEqual([]);
  });

  it("takes a group whose rules open nothing", async () => {
    const { pool, scaleway } = setup();
    const rules = [
      { direction: "inbound", action: "drop" },
      { direction: "outbound", action: "accept" },
    ];
    scaleway.add(`${ZONE}/security_groups`, "shop-prod-pool", { ...GROUP, rules });
    await pool.create(web2);
    expect(scaleway.names("servers")).toEqual(["shop-web-2"]);
  });

  it("returns the server that has the name already", async () => {
    const { pool, scaleway, changes } = setup();
    const standing = scaleway.addCopy("web-2");
    expect((await pool.create(web2)).id).toBe(standing.id);
    expect(changes()).toEqual([]);
  });

  it("refuses a standing server of another type, and one Scaleway is deleting", async () => {
    const { pool, scaleway } = setup();
    const standing = scaleway.addCopy("web-2");
    const error = await failure(pool.create({ ...web2, serverType: "GP1-XS" }));
    expect(error.message).toContain("a DEV1-S in fr-par-1, not a GP1-XS in fr-par-1");
    standing.state = "stopping";
    expect((await failure(pool.create(web2))).message).toContain("still deleting");
    expect(scaleway.names("servers")).toEqual(["shop-web-2"]);
  });

  it("finds the server a lost answer made, and never asks for a second", async () => {
    const { pool, scaleway, made, waits } = setup({ faults: { "POST /servers": ["lost"] } });
    const { id } = await pool.create(web2);
    expect(made("POST /servers")).toHaveLength(1);
    expect(scaleway.names("servers")).toEqual(["shop-web-2"]);
    expect(scaleway.userData.get(id)).toBe(USER_DATA);
    expect(made(`POST /servers/${id}/action`)).toHaveLength(1);
    expect(waits).toEqual([5000]);
  });

  it("finishes a server that an earlier create left before its first boot", async () => {
    const { pool, scaleway } = setup({
      faults: { "PATCH /servers/server-3/user_data/cloud-init": [refusal(500, "unknown")] },
    });
    await failure(pool.create(web2));
    expect(scaleway.list(`${ZONE}/servers`).map(({ id, state }) => [id, state])).toEqual([
      ["server-3", "stopped"],
    ]);
    expect((await pool.create(web2)).id).toBe("server-3");
    expect(scaleway.userData.get("server-3")).toBe(USER_DATA);
    expect(scaleway.names("servers")).toEqual(["shop-web-2"]);
  });

  /** A server of the name that a create without an answer made, and that the list didn't show yet. */
  function late(state: string) {
    const scaleway = new FakeScaleway();
    let theirs: Item | undefined;
    const world = setup({
      scaleway,
      faults: {
        "POST /servers": [
          () => {
            theirs = scaleway.addCopy("web-2", {
              state,
              creation_date: "2026-12-24T09:00:00+00:00",
            });
            return undefined;
          },
        ],
      },
    });
    return { ...world, theirs: () => theirs };
  }

  it("never starts a second server when one that runs turns up late", async () => {
    const { pool, scaleway, theirs, changes } = late("running");
    expect((await pool.create(web2)).id).toBe(theirs()?.id);
    expect(scaleway.list(`${ZONE}/servers`).map(({ id }) => id)).toEqual([theirs()?.id]);
    expect(scaleway.list(`${ZONE}/volumes`)).toHaveLength(1);
    expect(changes().filter((call) => call.endsWith("/action"))).toEqual([]);
  });

  it("starts one and deletes the other when one that never ran turns up late", async () => {
    const { pool, scaleway, changes } = late("stopped");
    const { id } = await pool.create(web2);
    expect(scaleway.list(`${ZONE}/servers`).map((server) => server.id)).toEqual([id]);
    expect(scaleway.list(`${ZONE}/volumes`)).toHaveLength(1);
    expect(changes().filter((call) => call.endsWith("/action"))).toEqual([
      `POST /servers/${id}/action`,
    ]);
  });

  it("starts nothing while the late one can't be deleted", async () => {
    const scaleway = new FakeScaleway();
    scaleway.addCopy("web-2", { state: "stopped" });
    const other = scaleway.addCopy("web-2", { state: "stopped" });
    const { pool, changes } = setup({
      scaleway,
      faults: { [`DELETE /servers/${other.id}`]: [refusal(400, "invalid_request_error")] },
    });
    await failure(pool.create(web2));
    expect(changes().filter((call) => call.endsWith("/action"))).toEqual([]);
  });

  it("takes a start without an answer as done when the server starts", async () => {
    const { pool, scaleway } = setup({ faults: { "POST /servers/server-3/action": ["lost"] } });
    expect((await pool.create(web2)).id).toBe("server-3");
    expect(scaleway.names("servers")).toEqual(["shop-web-2"]);
  });

  it("deletes a server that Scaleway refuses to start, with its disk", async () => {
    const { pool, scaleway } = setup({
      faults: { "POST /servers/server-3/action": [refusal(412, "out_of_stock")] },
    });
    const { message, hint } = await failure(pool.create(web2));
    expect(message).toContain("out_of_stock");
    expect(hint).toContain("another server type or location");
    expect(scaleway.names("servers")).toEqual([]);
    expect(scaleway.names("volumes")).toEqual([]);
  });

  it("keeps a server whose start got no clear answer, for the next create", async () => {
    const { pool, scaleway } = setup({
      faults: { "POST /servers/server-3/action": [refusal(500, "unknown")] },
    });
    await failure(pool.create(web2));
    expect((await pool.create(web2)).id).toBe("server-3");
    expect(scaleway.names("servers")).toEqual(["shop-web-2"]);
  });

  it("says what Scaleway names when it refuses the server", async () => {
    const { pool, waits } = setup({
      faults: {
        "POST /servers": [
          json(403, {
            type: "quotas_exceeded",
            message: "quota exceeded",
            details: [{ resource: "instances_servers_count", quota: 10, current: 10 }],
          }),
        ],
      },
    });
    const { message, hint } = await failure(pool.create(web2));
    expect(message).toContain("quota exceeded (instances_servers_count, 10, 10)");
    expect(hint).toContain("quota");
    expect(hint).not.toContain("OPSCREW_CONTROLLER");
    expect(waits).toEqual([]);
  });

  it.each([
    ["a type Scaleway doesn't list", { types: {} }],
    ["no image for the type", { images: [] }],
  ])("makes nothing with %s", async (_what, change) => {
    const { pool, scaleway, changes } = setup();
    Object.assign(scaleway, change);
    await failure(pool.create(web2));
    expect(changes()).toEqual([]);
  });

  it.each(FOREIGN)(
    "never takes a server with %s for its own, nor deletes it",
    async (_what, tags) => {
      const { pool, scaleway } = setup();
      const theirs = scaleway.addServer("shop-web-2", { tags });
      const { id } = await pool.create(web2);
      expect(id).not.toBe(theirs.id);
      scaleway.settle();
      await pool.delete("web-2");
      scaleway.settle();
      expect(await pool.delete("web-2")).toEqual([]);
      expect(scaleway.list(`${ZONE}/servers`)).toEqual([theirs]);
      expect(theirs.state).toBe("running");
      expect(scaleway.names("volumes")).toHaveLength(1);
    },
  );

  it("says nothing of the key or the first-boot data in an error", async () => {
    const { pool } = setup({
      faults: { "POST /servers": [refusal(403, "denied", `key ${poolKey} may not`)] },
    });
    const error = await failure(pool.create(web2));
    const text = JSON.stringify([error.message, error.hint, error.stack, String(error.cause)]);
    expect(text).not.toContain(poolKey);
    expect(text).not.toContain("first boot");
  });
});

describe("delete", () => {
  it("deletes the server with its disk, and nothing of another copy", async () => {
    const { pool, scaleway, changes } = setup();
    const { id } = scaleway.addCopy("web-2");
    scaleway.addCopy("web-22");
    scaleway.add(`${ZONE}/security_groups`, "shop-prod-pool", {
      tags: POOLS,
      stateful: true,
      inbound_default_policy: "drop",
    });
    // Scaleway takes a while: the list says when it is gone.
    expect((await pool.delete("web-2")).map(({ kind }) => kind)).toEqual(["server", "disk"]);
    expect(await pool.delete("web-2")).toHaveLength(2);
    scaleway.settle();
    expect(await pool.delete("web-2")).toEqual([]);
    expect(changes()).toEqual([`POST /servers/${id}/action`]);
    expect(scaleway.names("servers")).toEqual(["shop-web-22"]);
    expect(scaleway.names("volumes")).toHaveLength(1);
    expect(scaleway.names("security_groups")).toEqual(["shop-prod-pool"]);
  });

  it("deletes a server that never ran, then the disk that Scaleway keeps", async () => {
    const { pool, scaleway } = setup();
    scaleway.addCopy("web-2", { state: "stopped" });
    // A create that stopped before it tagged the disk.
    for (const volume of scaleway.list(`${ZONE}/volumes`)) volume.tags = [];
    expect(await pool.delete("web-2")).toEqual([]);
    expect(scaleway.names("servers")).toEqual([]);
    expect(scaleway.names("volumes")).toEqual([]);
  });

  it("deletes a server that never ran and whose disk is gone already", async () => {
    const { pool, scaleway } = setup();
    scaleway.addCopy("web-2", { state: "stopped" });
    scaleway.lists.delete(`${ZONE}/volumes`);
    expect(await pool.delete("web-2")).toEqual([]);
    expect(scaleway.names("servers")).toEqual([]);
  });

  it("powers off a server that it can't delete as it is, then deletes it", async () => {
    const { pool, scaleway, changes, made } = setup();
    const { id } = scaleway.addCopy("web-2", {
      state: "stopped in place",
      allowed_actions: ["poweron", "poweroff"],
    });
    expect(await pool.delete("web-2")).toHaveLength(2);
    expect(changes()).toEqual([`POST /servers/${id}/action`]);
    expect(made(`POST /servers/${id}/action`)[0]?.body).toEqual({ action: "poweroff" });
    expect(await pool.delete("web-2")).toEqual([]);
    expect(scaleway.names("volumes")).toEqual([]);
  });

  it("returns a server that Scaleway locked, without a change", async () => {
    const { pool, scaleway, changes } = setup();
    scaleway.addCopy("web-2", { state: "locked", allowed_actions: [] });
    expect(await pool.delete("web-2")).toHaveLength(2);
    expect(changes()).toEqual([]);
  });

  it("deletes a disk that outlived its server", async () => {
    const { pool, scaleway } = setup();
    const tags = [...POOLS, "opscrew-copy:web-2"];
    scaleway.add(`${ZONE}/volumes`, "Ubuntu 24.04", { tags, server: null });
    expect(await pool.delete("web-2")).toEqual([]);
    expect(scaleway.names("volumes")).toEqual([]);
  });

  it("deletes the pool's group with the last server, and may leave it", async () => {
    const scaleway = new FakeScaleway();
    const group = { stateful: true, inbound_default_policy: "drop" };
    const own = scaleway.add(`${ZONE}/security_groups`, "own", { ...group, tags: POOLS });
    scaleway.add(`${ZONE}/security_groups`, "Default security group", { ...group });
    const { pool } = setup({
      scaleway,
      faults: { [`DELETE /security_groups/${own.id}`]: [refusal(400, "precondition_failed")] },
    });
    expect(await pool.delete("web-2")).toEqual([]);
    expect(scaleway.names("security_groups")).toHaveLength(2);
    expect(await pool.delete("web-2")).toEqual([]);
    expect(scaleway.names("security_groups")).toEqual(["Default security group"]);
  });

  it("believes the list, not a lost answer", async () => {
    const scaleway = new FakeScaleway();
    const { id } = scaleway.addCopy("web-2", { state: "stopped" });
    const { pool } = setup({ scaleway, faults: { [`DELETE /servers/${id}`]: ["lost"] } });
    expect(await pool.delete("web-2")).toEqual([]);
  });

  it("throws a failure that left the server, and a refusal that waiting won't change", async () => {
    const scaleway = new FakeScaleway();
    const { id } = scaleway.addCopy("web-2");
    const failing = (fault: Response) =>
      setup({ scaleway, faults: { [`POST /servers/${id}/action`]: [fault] } }).pool.delete("web-2");
    expect((await failure(failing(refusal(500, "unknown")))).message).toContain("HTTP 500");
    expect((await failure(failing(refusal(403, "permissions_denied")))).message).toContain(
      "permissions_denied",
    );
    expect(await failing(refusal(409, "transient_state"))).toHaveLength(2);
    expect(scaleway.names("servers")).toEqual(["shop-web-2"]);
  });

  it("is an error when the list after it can't be read", async () => {
    const scaleway = new FakeScaleway();
    scaleway.addCopy("web-2");
    const { pool } = setup({
      scaleway,
      faults: { "GET /servers": [() => undefined, json(200, { servers: [] })] },
    });
    await failure(pool.delete("web-2"));
  });
});

describe("hourlyPrice", () => {
  it("adds the server, its disk and its address in the pool's zone", async () => {
    const { pool, calls } = setup();
    // 0.008976 + 20 GB of 0.000049 + 0.005.
    expect(await pool.hourlyPrice("DEV1-S")).toEqual({ amount: 0.014956, currency: "EUR" });
    // Scaleway shows them to everyone.
    expect(calls.map(({ key }) => key).join("")).toBe("");
  });

  it.each([
    ["an unknown type", "GP1-XS", undefined],
    ["no price of the disk", "DEV1-S", "l_ssd"],
    ["no price of the address", "DEV1-S", "ipv4"],
    ["no price of the server", "DEV1-S", "dev1_s"],
  ])("is an error with %s", async (_what, serverType, missing) => {
    const { pool, scaleway } = setup();
    scaleway.products = scaleway.products.filter(
      (product) => missing === undefined || !JSON.stringify(product).includes(missing),
    );
    await failure(pool.hourlyPrice(serverType));
  });

  it("is an error in another currency", async () => {
    const { pool, scaleway } = setup();
    scaleway.products[0] = price("/instance/server/dev1_s/fr-par-1", 8_976_000, "DEV1-S", "USD");
    await failure(pool.hourlyPrice("DEV1-S"));
  });
});

/** What a key made as the guide says is refused, by the list that is asked for. */
const PRODUCTS: [string, string][] = [
  ["/block/v1/zones/fr-par-1/volumes", "Block Storage volumes"],
  ["/file/v1alpha1/regions/fr-par/filesystems", "file systems"],
  ["/registry/v1/regions/fr-par/namespaces", "container registries"],
  ["/rdb/v1/regions/fr-par/instances", "databases"],
  ["/serverless-sqldb/v1alpha1/regions/fr-par/databases", "serverless databases"],
  ["/redis/v1/zones/fr-par-1/clusters", "Redis clusters"],
  ["/mongodb/v1/regions/fr-par/instances", "MongoDB databases"],
  ["/searchdb/v1alpha1/regions/fr-par/deployments", "OpenSearch databases"],
  ["/datawarehouse/v1beta1/regions/fr-par/deployments", "data warehouses"],
  ["/datalab/v1beta1/regions/fr-par/datalabs", "data labs"],
  ["/kafka/v1alpha1/regions/fr-par/clusters", "Kafka clusters"],
  ["/mnq/v1beta1/regions/fr-par/nats-accounts", "message queues"],
  ["/iot/v1/regions/fr-par/hubs", "IoT hubs"],
  ["/autoscaling/v1alpha2/zones/fr-par-1/groups", "autoscaling groups"],
  ["/k8s/v1/regions/fr-par/clusters", "Kubernetes clusters"],
  ["/containers/v1/regions/fr-par/namespaces", "serverless containers"],
  ["/functions/v1beta1/regions/fr-par/namespaces", "serverless functions"],
  ["/serverless-jobs/v1alpha2/regions/fr-par/job-definitions", "serverless jobs"],
  ["/inference/v1/regions/fr-par/deployments", "AI model deployments"],
  ["/qaas/v1alpha1/sessions", "quantum sessions"],
  ["/baremetal/v1/zones/fr-par-1/servers", "Elastic Metal servers"],
  ["/apple-silicon/v1alpha1/zones/fr-par-3/servers", "Apple silicon servers"],
  ["/dedibox/v1/zones/fr-par-1/servers", "Dedibox servers"],
  ["/vpc/v2/regions/fr-par/vpcs", "VPCs"],
  ["/vpc/v2/regions/fr-par/private-networks", "private networks"],
  ["/ipam/v1/regions/fr-par/ips", "IPAM addresses"],
  ["/vpc-gw/v2/zones/fr-par-1/gateways", "public gateways"],
  ["/interlink/v1beta1/regions/fr-par/links", "InterLinks"],
  ["/s2s-vpn/v1alpha1/regions/fr-par/vpn-gateways", "VPN gateways"],
  ["/lb/v1/zones/fr-par-1/lbs", "load balancers"],
  ["/edge-services/v1beta1/pipelines", "Edge Services"],
  ["/domain/v2beta1/dns-zones", "DNS zones"],
  ["/webhosting/v1/regions/fr-par/hostings", "web hosting"],
  ["/transactional-email/v1alpha1/regions/fr-par/domains", "email domains"],
  ["/transactional-email/v1alpha1/regions/fr-par/emails", "sent emails"],
  ["/mailbox/v1alpha1/mailboxes", "mailboxes"],
  ["/cockpit/v1/regions/fr-par/data-sources", "Cockpit's metrics and logs"],
  ["/secret-manager/v1beta1/regions/fr-par/secrets", "secrets"],
  ["/key-manager/v1alpha1/regions/fr-par/keys", "encryption keys"],
  ["/iam/v1alpha1/ssh-keys", "SSH keys"],
];
/** Those that Scaleway lists for one project at a time. */
const NEEDS_PROJECT = [
  "/serverless-sqldb/v1alpha1/regions/fr-par/databases",
  "/autoscaling/v1alpha2/zones/fr-par-1/groups",
  "/qaas/v1alpha1/sessions",
  "/cockpit/v1/regions/fr-par/data-sources",
];

const CONSUMPTIONS = "/billing/v2beta1/consumptions";
const AUDIT_EVENTS = "/audit-trail/v1alpha1/regions/fr-par/events";

describe("probe", () => {
  const PROVISIONING = {
    SCW_ACCESS_KEY: fakeToken("SCW{{upper:17}}", "own access key"),
    SCW_SECRET_KEY: ownKey,
    SCW_DEFAULT_PROJECT_ID: OWN_PROJECT,
  };
  /** Scaleway with the app's own server, in the project OpsCrew's key is for. */
  function withApp() {
    const scaleway = new FakeScaleway();
    const app = scaleway.addServer("shop", { project: OWN_PROJECT }, "nl-ams-1");
    return { scaleway, app };
  }
  const reasonOf = async (world: ReturnType<typeof setup>) => {
    const result = await world.pool.probe(PROVISIONING);
    return result.ok ? "" : result.reason;
  };

  it.each<[string, Partial<Rights>]>([
    ["refuses", {}],
    ["filters", { filters: true }],
  ])(
    "passes for a key of the pool's project alone, where Scaleway %s a list of all",
    async (_how, more) => {
      const { scaleway, app } = withApp();
      scaleway.rights[poolKey] = { projects: [POOL_PROJECT], ...more };
      const copy = scaleway.addCopy("web-2");
      // What comes with a server without the pool's tags.
      scaleway.add(`${ZONE}/ips`, undefined, { address: "192.0.2.7", server: { id: copy.id } });
      scaleway.add(`${ZONE}/security_groups`, "Default security group", { project_default: true });
      const { pool, calls, changes, made } = setup({ scaleway });
      expect(await pool.probe(PROVISIONING)).toEqual({ ok: true });
      const tried = made(`GET /instance/v1/zones/nl-ams-1/servers/${app.id}`);
      expect(tried.map(({ key }) => key)).toEqual([poolKey, ownKey]);
      expect(changes()).toEqual([]);
      expect(calls.some(({ key }) => key === "")).toBe(false);
    },
  );

  it("asks for each kind of thing in all, in the pool's project and in each project it knows", async () => {
    const { scaleway } = withApp();
    scaleway.addServer("blog", { project: THIRD_PROJECT }, "pl-waw-3");
    const { pool, made } = setup({ scaleway });
    expect(await pool.probe(PROVISIONING)).toEqual({ ok: true });
    const asked = (path: string, name: string) =>
      new Set(
        made(`GET ${path}`)
          .filter(({ key }) => key === poolKey)
          .map(({ query }) => query.get(name)),
      );
    const known = [POOL_PROJECT, OWN_PROJECT, THIRD_PROJECT];
    for (const kind of ["servers", "volumes", "ips", "snapshots", "images", "security_groups"]) {
      expect(asked(`/${kind}`, "project"), kind).toEqual(new Set([null, ...known]));
    }
    for (const [path] of PRODUCTS) {
      const all = NEEDS_PROJECT.includes(path) ? known : [null, ...known];
      expect(asked(path, "project_id"), path).toEqual(new Set(all));
    }
    for (const path of ["/iam/v1alpha1/users", CONSUMPTIONS, AUDIT_EVENTS]) {
      expect(asked(path, "organization_id"), path).toEqual(new Set([ORGANIZATION]));
    }
  });

  it.each([
    ["the app's own project", OWN_PROJECT, "shop"],
    ["a third project", THIRD_PROJECT, "blog"],
  ])("refuses a key that reaches %s too", async (_what, project, name) => {
    const { scaleway } = withApp();
    const blog = scaleway.addServer("blog", { project: THIRD_PROJECT }, "pl-waw-3");
    scaleway.rights[poolKey] = { projects: [POOL_PROJECT, project] };
    const reason = await reasonOf(setup({ scaleway }));
    expect(reason).toContain("OPSCREW_CONTROLLER_SCW_SECRET_KEY reaches more than");
    expect(reason).toContain(`server ${name} (id `);
    expect(reason.includes(`(id ${blog.id})`)).toBe(name === "blog");
    expect(reason).toContain("InstancesFullAccess on that project and nothing else.");
  });

  it.each<[string, Partial<Item>, string]>([
    ["servers", {}, "server thing"],
    ["servers", { tags: [...NAMESAKE.slice(1), "managed-by:someone"] }, "server thing"],
    ["volumes", { server: null }, "volume thing"],
    ["security_groups", { project_default: false }, "security group thing"],
    ["ips", { name: undefined, address: "192.0.2.9" }, "IP address 192.0.2.9"],
    ["snapshots", {}, "snapshot thing"],
    // Nothing the pool makes: its tags don't excuse it.
    ["snapshots", { tags: POOLS }, "snapshot thing"],
    ["images", { public: false }, "image thing"],
    ["placement_groups", {}, "placement group thing"],
  ])("refuses a project with something else in %s, in any zone", async (kind, fields, named) => {
    const { scaleway } = withApp();
    const path = `/instance/v1/zones/it-mil-1/${kind}`;
    const { id } =
      kind === "servers"
        ? scaleway.addServer("thing", fields, "it-mil-1")
        : scaleway.add(path, "thing", fields);
    expect(await reasonOf(setup({ scaleway }))).toContain(`${named} (id ${id})`);
  });

  it.each(PRODUCTS)(
    "refuses a key with a right to %s, though nothing is there",
    async (path, named) => {
      const { scaleway } = withApp();
      scaleway.rights[poolKey] = { projects: [POOL_PROJECT], products: [path] };
      const reason = await reasonOf(setup({ scaleway }));
      expect(reason).toContain(`lets OPSCREW_CONTROLLER_SCW_SECRET_KEY list ${named},`);
      expect(reason).toContain("InstancesFullAccess on that project and nothing else.");
    },
  );

  it("refuses a key with a right to one in a project that only OpsCrew's own key shows", async () => {
    const { scaleway } = withApp();
    const databases = "/rdb/v1/regions/fr-par/instances";
    const inThatProject = () =>
      setup({
        scaleway,
        faults: {
          // In all, in the pool's project, then in the app's own.
          [`GET ${databases}`]: [
            () => undefined,
            () => undefined,
            json(200, { instances: [], total_count: 0 }),
          ],
        },
      });
    expect(await reasonOf(inThatProject())).toContain("_SECRET_KEY list databases,");
  });

  it("names a few of the products that a key for everything has a right to", async () => {
    const { scaleway } = withApp();
    scaleway.rights[poolKey] = { projects: [POOL_PROJECT], products: ["/"] };
    const reason = await reasonOf(setup({ scaleway }));
    expect(reason).toContain("Block Storage volumes, ");
    expect(reason).toMatch(/ and \d+ more, which/);
  });

  /** In all it is refused as everywhere. In the pool's project it is refused in this zone alone. */
  const mixed = () => [() => undefined, refusal(403, "permissions_denied")];
  it("doesn't pass a key that is refused in some zones and gets an answer in others", async () => {
    const { scaleway } = withApp();
    scaleway.addServer("blog", { project: THIRD_PROJECT }, "fr-par-2");
    for (const zone of ["fr-par-1", "pl-waw-3"]) {
      const { pool } = setup({
        scaleway,
        faults: { [`GET /instance/v1/zones/${zone}/volumes`.replace(ZONE, "")]: mixed() },
      });
      const { message, hint } = await failure(pool.probe(PROVISIONING));
      expect(message).toContain("in some zones");
      expect(hint).toContain("condition");
    }
  });
  it("names the refusal when OpsCrew's own key may not list servers", async () => {
    const { scaleway } = withApp();
    scaleway.rights[ownKey] = { projects: [] };
    const error = await failure(setup({ scaleway }).pool.probe(PROVISIONING));
    expect(error.message).toContain("OpsCrew's own Scaleway key");
    expect(error.hint).toContain("SCW_SECRET_KEY");
  });

  it.each(FOREIGN)("names each server of this app with %s, with its id", async (_what, tags) => {
    const { scaleway } = withApp();
    scaleway.addCopy("web-3");
    const { id } = scaleway.add(`${ZONE}/servers`, "shop-web-2", {
      ...scaleway.list(`${ZONE}/servers`)[0],
      id: "server-old",
      name: "shop-web-2",
      tags,
    });
    const reason = await reasonOf(setup({ scaleway }));
    expect(reason).toContain(
      `reaches server shop-web-2 (id ${id}) with the tags of shop (prod), but without the id of this pool (${POOL_ID})`,
    );
    expect(reason).not.toContain("web-3");
    expect(reason).not.toContain("reaches more than");
  });

  it("refuses an owner's or an administrator's key", async () => {
    const { scaleway } = withApp();
    const products = ["/iam/v1alpha1/users", "/iam/v1alpha1/api-keys", "/account/"];
    scaleway.rights[poolKey] = { projects: [POOL_PROJECT], products, filters: true };
    expect(await reasonOf(setup({ scaleway }))).toContain(
      "can read the users, API keys and projects of the Scaleway organization",
    );
  });

  it.each([
    [CONSUMPTIONS, "billing"],
    [AUDIT_EVENTS, "audit trail"],
  ])("refuses a key with a right to the organization's %s", async (path, named) => {
    const { scaleway } = withApp();
    scaleway.rights[poolKey] = { projects: [POOL_PROJECT], products: [path], filters: true };
    expect(await reasonOf(setup({ scaleway }))).toContain(
      `can read the ${named} of the Scaleway organization`,
    );
  });

  it.each([
    ["/datalab/v1beta1/regions/fr-par/datalabs", "data labs"],
    [CONSUMPTIONS, "billing"],
    [`/account/v3/projects/${POOL_PROJECT}`, "projects"],
  ])(
    "says that it couldn't check %s when Scaleway has no such list any more",
    async (path, named) => {
      for (const answer of [refusal(404, "not_found"), refusal(403, "locked")]) {
        const { scaleway } = withApp();
        const { pool } = setup({ scaleway, faults: { [`GET ${path}`]: [answer] } });
        const { message, hint } = await failure(pool.probe(PROVISIONING));
        expect(message).toContain(
          `couldn't check whether OPSCREW_CONTROLLER_SCW_SECRET_KEY has a right to ${named}`,
        );
        expect(message).toContain(`(HTTP ${answer.status})`);
        expect(hint).toMatch(/^Nothing was installed/);
        expect(hint).toContain("update OpsCrew");
        // The key isn't the trouble, nor is anything of the user's.
        expect(hint).not.toMatch(/InstancesFullAccess|deleted/);
      }
    },
  );

  it.each([
    ["key", { SCW_SECRET_KEY: ` ${poolKey} ` }, "is the key OpsCrew itself uses"],
    ["project", { SCW_DEFAULT_PROJECT_ID: POOL_PROJECT }, "is the project OpsCrew itself uses"],
  ])("refuses OpsCrew's own %s without asking Scaleway", async (_what, same, said) => {
    const { pool, calls } = setup();
    const result = await pool.probe({ ...PROVISIONING, ...same });
    const reason = result.ok ? "" : result.reason;
    expect(reason).toContain(said);
    expect(reason).not.toContain(poolKey);
    expect(calls).toEqual([]);
  });

  it("looks for a server in OpsCrew's own project when its key reaches no other", async () => {
    const { scaleway } = withApp();
    scaleway.rights[ownKey] = { projects: [OWN_PROJECT] };
    expect(await setup({ scaleway }).pool.probe(PROVISIONING)).toEqual({ ok: true });
  });

  it("stops without a server outside the pool to try, since an empty list proves nothing", async () => {
    const { pool, scaleway } = setup();
    scaleway.addCopy("web-2");
    const error = await failure(pool.probe(PROVISIONING));
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.hint).toContain("in another project");
  });

  it("takes no server for proof that only OpsCrew's own list still has", async () => {
    const scaleway = new FakeScaleway();
    const path = "GET /instance/v1/zones/nl-ams-1/servers";
    const { id } = scaleway.addServer("gone", { project: OWN_PROJECT }, "nl-ams-1");
    const gone = () => refusal(404, "not_found");
    const faults = () => ({ [`${path}/${id}`]: [gone, gone] });
    const error = await failure(setup({ scaleway, faults: faults() }).pool.probe(PROVISIONING));
    expect(error.code).toBe("PHASE_PRECONDITION");
    const app = scaleway.addServer("shop", { project: OWN_PROJECT }, "nl-ams-1");
    const passed = await setup({ scaleway, faults: faults() }).pool.probe(PROVISIONING);
    expect(passed).toEqual({ ok: true });
    const read = { ...faults(), [`${path}/${app.id}`]: [json(200, { server: app })] };
    const reason = await reasonOf(setup({ scaleway, faults: read }));
    expect(reason).toContain(`server shop (id ${app.id})`);
  });

  it("stops without OpsCrew's own key", async () => {
    const error = await failure(setup().pool.probe({}));
    expect(error.code).toBe("CREDENTIALS_MISSING");
  });

  it("stops for a key that can't read the pool's own list", async () => {
    const { scaleway } = withApp();
    scaleway.rights[poolKey] = { projects: [] };
    const error = await failure(setup({ scaleway }).pool.probe(PROVISIONING));
    expect(error.hint).toContain("OPSCREW_CONTROLLER_SCW_PROJECT_ID");
  });

  it("refuses a key that reads a server outside the pool its lists don't show", async () => {
    const { scaleway, app } = withApp();
    const call = `GET /instance/v1/zones/nl-ams-1/servers/${app.id}`;
    const world = setup({ scaleway, faults: { [call]: [json(200, { server: app })] } });
    expect(await reasonOf(world)).toContain(`server shop (id ${app.id})`);
  });

  it("takes only a documented refusal of the server outside the pool", async () => {
    const { scaleway, app } = withApp();
    const probed = (answer: Response) =>
      setup({
        scaleway,
        faults: { [`GET /instance/v1/zones/nl-ams-1/servers/${app.id}`]: [answer] },
      }).pool.probe(PROVISIONING);
    expect(await probed(refusal(404, "not_found"))).toEqual({ ok: true });
    expect(await probed(refusal(404, "unknown_resource"))).toEqual({ ok: true });
    await failure(probed(refusal(403, "quotas_exceeded")));
    await failure(probed(refusal(423, "locked")));
    await failure(probed(new Response("<html>", { status: 403 })));
    await failure(probed(new Response("<html>", { status: 404 })));
  });

  it.each([
    "/volumes",
    "/images",
    "/rdb/v1/regions/fr-par/instances",
    "/domain/v2beta1/dns-zones",
    "/iam/v1alpha1/users",
    CONSUMPTIONS,
    AUDIT_EVENTS,
    `/account/v3/projects/${POOL_PROJECT}`,
  ])(
    "throws when GET %s is answered with neither what it asks nor that it may not",
    async (path) => {
      const answers = [
        refusal(403, "locked"),
        refusal(404, "not_found"),
        new Response("<html>"),
        ...(path === "/volumes" || path === "/images" ? [json(200, {})] : []),
      ];
      for (const answer of answers) {
        const { scaleway } = withApp();
        const faults = { [`GET ${path}`]: [answer] };
        await failure(setup({ scaleway, faults }).pool.probe(PROVISIONING));
      }
    },
  );
});
