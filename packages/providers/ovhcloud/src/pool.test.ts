import { OpsCrewError, Redactor } from "@opscrew/core";
import { fakeToken } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { ovhcloudServerPool } from "./pool";

const hex = (label: string) => fakeToken("{{hex:32}}", label);
const POOL_CLIENT = fakeToken("EU.{{hex:16}}", "pool client");
const OWN_CLIENT = fakeToken("EU.{{hex:16}}", "own client");
const poolSecret = hex("pool secret");
const ownSecret = hex("own secret");
const tokenOf = (client: string) => fakeToken("eyJ{{alnum:40}}", `token of ${client}`);
const POOL_PROJECT = hex("pool project");
const OWN_PROJECT = hex("own project");
const ACCOUNT = "ab1234-ovh";
const USER_DATA = "#cloud-config\n# first boot: ž\n";
const NOW = "2026-12-24T12:30:00.000Z";

const POOL_ID = "0a1b2c3d4e5f";
const PREFIX = `shop-prod-${POOL_ID}`;
/** Names of the same app, environment and copy that aren't this pool's. */
const FOREIGN: [string, string][] = [
  ["no pool id", "shop-prod-web-2"],
  ["another pool's id", "shop-prod-ffffffffffff-web-2"],
];

const urn = (type: string, id: string) => `urn:v1:eu:resource:${type}:${id}`;
const ACCOUNT_URN = urn("account", ACCOUNT);
const POOL_URN = urn("publicCloudProject", POOL_PROJECT);
const OWN_URN = urn("publicCloudProject", OWN_PROJECT);
/** What the guide has the account's policy allow. An action may end with a `*`. */
const POLICY = ["get", "instance/*", "reference/*", "securityGroup/*", "sshKey/*"].map(
  (action) => `publicCloudProject:apiovh:${action}`,
);

interface Resource {
  urn: string;
  type: string;
  name: string;
  displayName: string;
}
interface Item {
  id: string;
  [field: string]: unknown;
}
interface Instance extends Item {
  resourceStatus: string;
  targetSpec: { name: string; sshKeyName: string | null; [field: string]: unknown };
  currentState: Record<string, unknown> | null;
}

/** OVHcloud Europe, as far as a pool's calls see it: one account, two service accounts. */
class FakeOvhcloud {
  /** What each project has, by the project and the path that lists it. */
  readonly lists = new Map<string, Item[]>();
  /** The rights of a service account: by the resource's URN, all of its actions or a policy's. */
  readonly rights: Record<string, Record<string, "all" | string[]>> = {
    [POOL_CLIENT]: { [POOL_URN]: POLICY },
    [OWN_CLIENT]: { [OWN_URN]: "all" },
  };
  /** What IAM lists to everyone who asks. */
  resources: Resource[] = [
    { urn: ACCOUNT_URN, type: "account", name: ACCOUNT, displayName: ACCOUNT },
    { urn: POOL_URN, type: "publicCloudProject", name: POOL_PROJECT, displayName: "Pool" },
    { urn: OWN_URN, type: "publicCloudProject", name: OWN_PROJECT, displayName: "Shop" },
  ];
  actions: Record<string, string[]> = {
    account: ["account:apiovh:me/bill/get", "account:apiovh:me/api/oauth2/client/create"],
    publicCloudProject: [
      ...["get", "instance/get", "instance/create", "reference/instance/flavor/get"],
      ...["securityGroup/create", "sshKey/create", "volume/get", "user/create"],
    ].map((action) => `publicCloudProject:apiovh:${action}`),
    vps: ["vps:apiovh:reboot"],
  };
  pageSize = 100;
  flavors = [flavor("d2-4", "flavor-d2-4"), flavor("b3-8", "flavor-b3-8")];
  images: Item[] = [
    image("image-old", "Ubuntu 24.04", "2026-10-01T00:00:00Z"),
    image("image-new", "Ubuntu 24.04", "2026-12-01T00:00:00Z"),
    image("image-off", "Ubuntu 24.04", "2026-12-20T00:00:00Z", { status: "DEACTIVATED" }),
    image("image-own", "Ubuntu 24.04", "2026-12-20T00:00:00Z", { visibility: "PRIVATE" }),
    image("image-other", "Debian 13", "2026-12-20T00:00:00Z"),
  ];
  catalogue: unknown = {
    locale: { currencyCode: "EUR" },
    addons: [
      { planCode: "d2-4.consumption", pricings: [{ capacities: ["consumption"], price: 2060000 }] },
      { planCode: "d2-4.monthly.postpaid", pricings: [] },
    ],
  };
  #id = 0;

  list(path: string, project = POOL_PROJECT): Item[] {
    const key = `${project}/${path}`;
    const items = this.lists.get(key) ?? [];
    this.lists.set(key, items);
    return items;
  }

  add(path: string, fields: Record<string, unknown>, project = POOL_PROJECT): Item {
    this.#id += 1;
    const item = { id: `${path.split("/").at(-1)}-${this.#id}`, createdAt: NOW, ...fields };
    this.list(path, project).push(item);
    return item;
  }

  addServer(name: string, fields: Partial<Instance> = {}, project = POOL_PROJECT): Instance {
    const { targetSpec, ...more } = fields;
    return this.add(
      "compute/instance",
      {
        createdAt: "2026-12-24T10:00:00.123456Z",
        resourceStatus: "READY",
        currentTasks: [],
        targetSpec: {
          name,
          sshKeyName: name,
          flavor: { id: "flavor-d2-4" },
          location: { region: "GRA11" },
          ...targetSpec,
        },
        currentState: running(),
        ...more,
      },
      project,
    ) as Instance;
  }

  /** A server of the pool with its key, as an earlier create left them. */
  addCopy(copy: string, fields: Partial<Instance> = {}): Instance {
    this.addKey(copy);
    return this.addServer(`${PREFIX}-${copy}`, fields);
  }

  addKey(copy: string, createdAt = "2026-12-24T09:59:00Z"): Item {
    const publicKey = `ssh-ed25519 ${Buffer.from(`key of ${copy}`).toString("base64")} x`;
    return this.add("sshKey", { name: `${PREFIX}-${copy}`, publicKey, createdAt });
  }

  names(path: string): unknown[] {
    return this.list(path).map((item) => item.name ?? (item as Instance).targetSpec.name);
  }

  /** What OVHcloud was doing is done. */
  settle(): void {
    for (const [key, items] of this.lists) {
      this.lists.set(
        key,
        items.filter((item) => item.resourceStatus !== "DELETING"),
      );
    }
    for (const item of this.list("compute/instance") as Instance[]) {
      if (item.resourceStatus !== "CREATING") continue;
      Object.assign(item, { resourceStatus: "READY", currentTasks: [], currentState: running() });
    }
  }

  may(client: string, on: string, action: string): boolean {
    const granted = this.rights[client]?.[on];
    const covers = (one: string) =>
      one === action || (one.endsWith("*") && action.startsWith(one.slice(0, -1)));
    return granted === "all" || granted?.some(covers) === true;
  }

  answer(method: string, url: URL, client: string, body: unknown, headers: Headers): Response {
    const { pathname: path, searchParams: query } = url;
    if (path === "/v1/order/catalog/public/cloud") return json(200, this.catalogue);
    if (this.rights[client] === undefined) return refusal(401, "Client::Unauthorized", "no token");
    const page = (items: unknown[]) => this.#page(items, headers);
    if (path === "/v1/auth/details") {
      return json(200, { account: ACCOUNT, method: "oauth2_client_credentials", roles: ["NONE"] });
    }
    if (path === "/v2/iam/resource") return page(this.resources);
    if (path === "/v2/iam/reference/action") {
      const type = query.get("resourceType") ?? "";
      return page((this.actions[type] ?? []).map((action) => ({ action, resourceType: type })));
    }
    if (path === "/v2/iam/authorization/check") {
      const { resourceURNs, actions } = body as { resourceURNs: string[]; actions: string[] };
      return json(
        200,
        resourceURNs.map((resourceURN) => ({
          resourceURN,
          authorizedActions: actions.filter((action) => this.may(client, resourceURN, action)),
          unauthorizedActions: actions.filter((action) => !this.may(client, resourceURN, action)),
        })),
      );
    }
    const get = "publicCloudProject:apiovh:get";
    if (path === "/v2/publicCloud/project") {
      return page(
        this.resources
          .filter(({ type, urn: on }) => type === "publicCloudProject" && this.may(client, on, get))
          .map(({ name, displayName }) => ({ id: name, name: displayName })),
      );
    }
    const [, project = "", rest = ""] =
      path.match(/^\/v2\/publicCloud\/project\/([^/]+)\/(.+)$/) ?? [];
    if (project === "") return refusal(404, "Client::NotFound", "no such route");
    const right = rightOf(method, rest);
    if (!this.may(client, urn("publicCloudProject", project), right)) return denied(right);
    if (rest === "reference/instance/flavor") return page(this.flavors);
    if (rest === "reference/instance/image") return page(this.images);
    const one = rest.match(/^(compute\/instance|securityGroup|sshKey)\/(.+)$/);
    if (one !== null) return this.#one(method, project, one[1] ?? "", one[2] ?? "");
    if (method === "POST") return this.#create(project, rest, body as Record<string, unknown>);
    return page(this.list(rest, project));
  }

  #page(items: unknown[], headers: Headers): Response {
    const from = Number(headers.get("x-pagination-cursor") ?? "0");
    const next = from + this.pageSize;
    return json(
      200,
      items.slice(from, next),
      next < items.length ? { "x-pagination-cursor-next": String(next) } : {},
    );
  }

  #one(method: string, project: string, path: string, id: string): Response {
    const item = this.list(path, project).find((one) => (one.name ?? one.id) === id);
    if (item === undefined) return refusal(404, "Client::NotFound::DoesNotExist");
    if (method === "DELETE" && path === "sshKey") {
      const others = this.list(path, project).filter((one) => one !== item);
      this.lists.set(`${project}/${path}`, others);
      return json(200, item);
    }
    if (method === "DELETE") {
      if (item.resourceStatus === "DELETING") {
        return refusal(409, "Client::Conflict::ResourceAlreadyBeingDeleted");
      }
      item.resourceStatus = "DELETING";
      return json(200, item);
    }
    // A group is made in the background, and is ready the next time that one looks.
    if (path === "securityGroup" && item.resourceStatus === "CREATING") {
      item.resourceStatus = "READY";
    }
    return json(200, item);
  }

  #create(project: string, path: string, body: Record<string, unknown>): Response {
    if (path === "sshKey") {
      if (this.list(path, project).some((key) => key.name === body.name)) {
        return refusal(409, "Client::Conflict::NameAlreadyInUse");
      }
      return json(200, this.add(path, body, project));
    }
    const { targetSpec } = body as { targetSpec: Instance["targetSpec"] };
    if (path === "securityGroup") {
      const fields = { targetSpec, resourceStatus: "CREATING", currentState: null };
      return json(200, this.add(path, fields, project));
    }
    const { userData: _never, ...shown } = targetSpec;
    return json(
      200,
      this.addServer(
        targetSpec.name,
        {
          targetSpec: shown as Instance["targetSpec"],
          createdAt: NOW,
          resourceStatus: "CREATING",
          currentTasks: [{ id: "task", type: "instance/create", status: "RUNNING" }],
          currentState: null,
        },
        project,
      ),
    );
  }
}

function flavor(name: string, id: string, regionActivated = true) {
  return { id, name, location: { region: "GRA11", regionActivated } };
}
function image(id: string, name: string, createdAt: string, more: Partial<Item> = {}): Item {
  return { id, name, createdAt, status: "ACTIVE", visibility: "PUBLIC", ...more };
}
const addresses = [
  { ip: "2001:db8::7", version: 6, type: "FIXED" },
  { ip: "192.0.2.7", version: 4, type: "FIXED" },
];
const running = (powerState = "ACTIVE") => ({
  flavor: { id: "flavor-d2-4", name: "d2-4" },
  powerState,
  networks: [
    { id: "private", addresses: [{ ip: "10.0.0.7", version: 4, type: "FIXED" }] },
    { id: null, addresses },
  ],
});

/** The right that a call in a project needs, by OVHcloud's own description of its API. */
function rightOf(method: string, path: string): string {
  const kind = path
    .replace(/^(compute\/instance|securityGroup|sshKey)\/.+$/, "$1")
    .replace("compute/instance", "instance")
    .replace("compute/snapshot", "instance/snapshot");
  const verb = { POST: "create", DELETE: "delete" }[method] ?? "get";
  return `publicCloudProject:apiovh:${kind}/${verb}`;
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", date: new Date(NOW).toUTCString(), ...headers },
  });
}
const refusal = (status: number, type: string, message = `refused: ${type}`, details = {}) =>
  json(status, { class: type, message, details });
/** What OVHcloud's guide on IAM shows for a right that is missing. */
const denied = (action: string) =>
  refusal(403, "Client::Forbidden", "User not granted for this request", {
    unauthorizedActionsByAuthentication: "",
    unauthorizedActionsByIAM: action,
  });

/**
 * What happens to a request: `lost` is carried out and its answer lost; a response replaces it; a
 * function runs just before it, and may answer it.
 */
type Fault = "lost" | Response | ((client: string) => Response | undefined);

interface Setup {
  ovh?: FakeOvhcloud;
  /** By `<METHOD> <path>`, without the pool's project: the fault of each request in turn. */
  faults?: Record<string, Fault[]>;
}

function setup({ ovh = new FakeOvhcloud(), faults = {} }: Setup = {}) {
  const calls: { call: string; client: string; body: unknown }[] = [];
  const waits: number[] = [];
  const signIns: string[] = [];
  const redactor = new Redactor();
  const secrets: Record<string, string> = { [POOL_CLIENT]: poolSecret, [OWN_CLIENT]: ownSecret };
  const pool = ovhcloudServerPool({
    credentials: {
      OPSCREW_CONTROLLER_OVH_CLIENT_ID: POOL_CLIENT,
      OPSCREW_CONTROLLER_OVH_CLIENT_SECRET: poolSecret,
      OPSCREW_CONTROLLER_OVH_PROJECT_ID: POOL_PROJECT,
    },
    app: "shop",
    environment: "prod",
    poolId: POOL_ID,
    location: "GRA11",
    redactor,
    now: () => new Date(NOW),
    sleep: async (ms) => void waits.push(ms),
    fetch: async (input, init) => {
      const url = new URL(String(input));
      const headers = new Headers(init?.headers);
      const text = init?.body === undefined ? "" : String(init.body);
      if (url.host === "auth.eu.ovhcloud.com") {
        const form = new URLSearchParams(text);
        const id = form.get("client_id") ?? "";
        signIns.push(id);
        return secrets[id] === form.get("client_secret")
          ? json(200, { access_token: tokenOf(id), expires_in: 3599 })
          : json(401, { error: "invalid_client" });
      }
      const method = init?.method ?? "GET";
      const path = url.pathname.replace(`/v2/publicCloud/project/${POOL_PROJECT}`, "");
      const call = `${method} ${path}`;
      const sent = headers.get("authorization");
      const client = Object.keys(secrets).find((id) => sent === `Bearer ${tokenOf(id)}`) ?? "";
      const body = text === "" ? undefined : JSON.parse(text);
      calls.push({ call, client, body });
      const next = faults[call]?.shift();
      const fault = typeof next === "function" ? next(client) : next;
      if (fault instanceof Response) return fault;
      const response = ovh.answer(method, url, client, body, headers);
      if (fault === "lost") throw new TypeError("fetch failed");
      return response;
    },
  });
  const changes = () => calls.map(({ call }) => call).filter((call) => !call.startsWith("GET "));
  const made = (call: string) => calls.filter((one) => one.call === call);
  return { pool, ovh, calls, changes, made, waits, signIns, redactor };
}

async function failure(promise: Promise<unknown>): Promise<OpsCrewError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(OpsCrewError);
  return error as OpsCrewError;
}

const web2 = { name: "web-2", serverType: "d2-4", userData: USER_DATA };
const SERVERS = "/compute/instance";

describe("ovhcloudServerPool", () => {
  const POOLS = {
    OPSCREW_CONTROLLER_OVH_CLIENT_ID: POOL_CLIENT,
    OPSCREW_CONTROLLER_OVH_CLIENT_SECRET: poolSecret,
    OPSCREW_CONTROLLER_OVH_PROJECT_ID: POOL_PROJECT,
  };

  it.each(Object.keys(POOLS))("needs %s, never OpsCrew's own account", (name) => {
    const credentials = {
      ...POOLS,
      [name]: " ",
      OVH_CLIENT_ID: OWN_CLIENT,
      OVH_CLIENT_SECRET: ownSecret,
      OVH_CLOUD_PROJECT_SERVICE: OWN_PROJECT,
    };
    const options = { credentials, app: "shop", environment: "prod", poolId: POOL_ID };
    expect(() => ovhcloudServerPool({ ...options, location: "GRA11" })).toThrow(
      `${name} is not set`,
    );
  });

  it("signs in once for many calls, and names the pool's variables when that is refused", async () => {
    const { pool, signIns, redactor } = setup();
    await pool.list();
    await pool.list();
    expect(signIns).toEqual([POOL_CLIENT]);
    for (const secret of [poolSecret, tokenOf(POOL_CLIENT), POOL_PROJECT]) {
      expect(redactor.redact(`it is ${secret}`)).not.toContain(secret);
    }
    const wrong = ovhcloudServerPool({
      credentials: { ...POOLS, OPSCREW_CONTROLLER_OVH_CLIENT_SECRET: hex("wrong") },
      app: "shop",
      environment: "prod",
      poolId: POOL_ID,
      location: "GRA11",
      fetch: async () => json(401, { error: "invalid_client" }),
    });
    const error = await failure(wrong.list());
    expect(error.code).toBe("CREDENTIALS_INVALID");
    expect(error.hint).toContain("OPSCREW_CONTROLLER_OVH_CLIENT_SECRET");
    expect(error.hint).not.toContain("OVH_CLOUD_PROJECT_SERVICE");
  });
});

describe("list", () => {
  it("reads every page, and only what has the pool's id", async () => {
    const { pool, ovh } = setup();
    ovh.pageSize = 1;
    const first = ovh.addCopy("web-2");
    ovh.addCopy("web-3", { resourceStatus: "CREATING", currentState: null });
    for (const [, name] of FOREIGN) ovh.addServer(name);
    ovh.addServer(`${PREFIX}a-web-2`);

    const { resources, readAt } = await pool.list();

    expect(resources).toEqual([
      {
        kind: "server",
        id: first.id,
        name: "web-2",
        serverType: "d2-4",
        location: "GRA11",
        createdAt: "2026-12-24T10:00:00.123Z",
        ready: true,
        ipv4: "192.0.2.7",
      },
      expect.objectContaining({ name: "web-3", serverType: "d2-4", ready: false }),
    ]);
    expect(resources[1]).not.toHaveProperty("ipv4");
    expect(readAt).toBe(NOW);
  });

  it("keeps a server whose name was changed: its key's name can't be", async () => {
    const { pool, ovh } = setup();
    const { targetSpec } = ovh.addCopy("web-2");
    targetSpec.name = "my server";
    expect((await pool.list()).resources.map(({ name }) => name)).toEqual(["web-2"]);
  });

  it.each([
    ["runs while something is done to it", { resourceStatus: "UPDATING" }, true],
    ["is stopped", { currentState: running("SHUTOFF") }, false],
    ["failed", { resourceStatus: "ERROR" }, false],
    ["is being deleted", { resourceStatus: "DELETING" }, false],
  ])("lists a server that %s", async (_what, fields, ready) => {
    const { pool, ovh } = setup();
    ovh.addCopy("web-2", fields);
    expect((await pool.list()).resources).toMatchObject([{ name: "web-2", ready }]);
  });

  it.each<[string, Response]>([
    ["isn't a list", json(200, { instances: [] })],
    ["has a server without a name", json(200, [{ id: "x", resourceStatus: "READY" }])],
    ["gives the same page again", json(200, [], { "x-pagination-cursor-next": "1" })],
  ])("is an error, not empty, when the answer %s", async (_what, answer) => {
    const again = () => answer.clone();
    const { pool } = setup({ faults: { [`GET ${SERVERS}`]: [again, again, again] } });
    expect((await failure(pool.list())).code).toBe("PROVIDER_ERROR");
  });

  it("names the right that is missing, and the pool's variables", async () => {
    const { pool, ovh } = setup();
    ovh.rights[POOL_CLIENT] = {};
    const error = await failure(pool.list());
    expect(error.message).toContain("publicCloudProject:apiovh:instance/get");
    expect(error.hint).toContain("OPSCREW_CONTROLLER_OVH_CLIENT_ID");
  });
});

describe("create", () => {
  it("makes a server that nothing gets into, with a key that nobody has", async () => {
    const { pool, ovh, made, changes } = setup();
    const created = await pool.create(web2);

    expect(created).toEqual({
      kind: "server",
      id: ovh.list("compute/instance")[0]?.id,
      name: "web-2",
      serverType: "d2-4",
      location: "GRA11",
      createdAt: NOW,
      ready: false,
    });
    // The key comes before the server: its name is the only one that OVHcloud gives once.
    expect(changes()).toEqual(["POST /securityGroup", "POST /sshKey", `POST ${SERVERS}`]);
    const [group] = ovh.list("securityGroup");
    expect(made("POST /securityGroup").map(({ body }) => body)).toEqual([
      {
        targetSpec: {
          name: PREFIX,
          description: "Servers that OpsCrew makes on demand: nothing gets in",
          location: { region: "GRA11" },
          rules: [],
        },
      },
    ]);
    expect(made("POST /sshKey").map(({ body }) => body)).toEqual([
      { name: `${PREFIX}-web-2`, publicKey: expect.stringMatching(/^ssh-ed25519 [\w+/=]+ /) },
    ]);
    expect(made(`POST ${SERVERS}`).map(({ body }) => body)).toEqual([
      {
        targetSpec: {
          name: `${PREFIX}-web-2`,
          flavor: { id: "flavor-d2-4" },
          image: { id: "image-new" },
          location: { region: "GRA11" },
          networks: [{ autoAssignPublicIp: true }],
          securityGroups: [{ id: group?.id }],
          sshKeyName: `${PREFIX}-web-2`,
          userData: Buffer.from(USER_DATA).toString("base64"),
        },
      },
    ]);
  });

  it("waits for a new group, and uses it for the next server too", async () => {
    const { pool, ovh, waits, made } = setup();
    await pool.create(web2);
    expect(waits).toEqual([3000]);
    await pool.create({ ...web2, name: "web-3" });
    expect(made("POST /securityGroup")).toHaveLength(1);
    expect(ovh.names("compute/instance")).toEqual([`${PREFIX}-web-2`, `${PREFIX}-web-3`]);
  });

  it("makes no server with a group that isn't ready in time", async () => {
    const { pool, ovh, made } = setup();
    ovh.add("securityGroup", { targetSpec: { name: PREFIX }, resourceStatus: "ERROR" });
    expect((await failure(pool.create(web2))).message).toContain("security group");
    expect(made(`POST ${SERVERS}`)).toEqual([]);
  });

  it.each(["targetSpec", "currentState"])(
    "makes no server when %s of that group lets something in",
    async (where) => {
      const { pool, ovh, made } = setup();
      const rules = [{ direction: "EGRESS" }, { direction: "INGRESS" }];
      const group = ovh.add("securityGroup", {
        targetSpec: { name: PREFIX, rules: [] },
        currentState: { rules: [] },
        resourceStatus: "READY",
      });
      Object.assign(group[where] as object, { rules });
      expect((await failure(pool.create(web2))).message).toContain("was changed");
      expect(made(`POST ${SERVERS}`)).toEqual([]);
    },
  );

  it("returns the server that has the name already", async () => {
    const { pool, ovh, changes } = setup();
    const standing = ovh.addCopy("web-2");
    expect((await pool.create(web2)).id).toBe(standing.id);
    expect(changes()).toEqual([]);
  });

  it("refuses a standing server of another type, and one OVHcloud is deleting", async () => {
    const { pool, ovh } = setup();
    const standing = ovh.addCopy("web-2");
    const error = await failure(pool.create({ ...web2, serverType: "b3-8" }));
    expect(error.message).toContain("a d2-4 in GRA11, not a b3-8 in GRA11");
    standing.resourceStatus = "DELETING";
    expect((await failure(pool.create(web2))).message).toContain("still deleting");
    expect(ovh.list("compute/instance")).toHaveLength(1);
  });

  it("finds the server a lost answer made, and never asks for a second", async () => {
    const { pool, ovh, made, waits } = setup({ faults: { [`POST ${SERVERS}`]: ["lost"] } });
    const { id } = await pool.create(web2);
    expect(ovh.list("compute/instance").map((server) => server.id)).toEqual([id]);
    expect(made(`POST ${SERVERS}`)).toHaveLength(1);
    expect(waits.slice(1)).toEqual([5000]);
  });

  describe("while a server that was made isn't on the list yet", () => {
    /** The first create got no answer, and the list doesn't show what it made. */
    async function late(faults: Setup["faults"] = {}) {
      const ovh = new FakeOvhcloud();
      const { pool } = setup({
        ovh,
        faults: { [`POST ${SERVERS}`]: [refusal(502, "Server::BadGateway")], ...faults },
      });
      const error = await failure(pool.create(web2));
      ovh.settle();
      return { ...setup({ ovh }), ovh, error };
    }

    it("makes no second one", async () => {
      const { pool, made } = await late();
      const error = await failure(pool.create(web2));
      expect(error.message).toContain("doesn't show it yet");
      expect(made(`POST ${SERVERS}`)).toEqual([]);
      // Another copy doesn't wait for it.
      await pool.create({ ...web2, name: "web-3" });
    });

    it.each([429, 401, 403])("holds its name when each look for it gets a %i", async (status) => {
      const refused = () => refusal(status, "Client::Refused");
      const { pool, ovh, made, error } = await late({
        [`GET ${SERVERS}`]: [() => undefined, ...Array.from({ length: 12 }, () => refused)],
      });
      expect(error.message).toContain("HTTP 502");
      expect(ovh.names("sshKey")).toEqual([`${PREFIX}-web-2`]);
      await failure(pool.create(web2));
      expect(made(`POST ${SERVERS}`)).toEqual([]);
    });

    it("returns it once the list shows it", async () => {
      const { pool, ovh } = await late();
      const { id } = ovh.addServer(`${PREFIX}-web-2`);
      expect((await pool.create(web2)).id).toBe(id);
    });

    it("lets the name go after a quarter of an hour, and makes one then", async () => {
      const ovh = new FakeOvhcloud();
      const key = ovh.addKey("web-2", "2026-12-24T12:15:01Z");
      const { pool, made } = setup({ ovh });
      await failure(pool.create(web2));
      expect(key.resourceStatus).toBeUndefined();
      key.createdAt = "2026-12-24T12:14:59Z";
      expect((await failure(pool.create(web2))).hint).toContain("minute");
      expect(made(`POST ${SERVERS}`)).toEqual([]);
      ovh.settle();
      await pool.create(web2);
      expect(ovh.names("compute/instance")).toEqual([`${PREFIX}-web-2`]);
    });

    it("isn't misled by a delete that sees no server", async () => {
      const { pool, ovh } = await late();
      expect(await pool.delete("web-2")).toEqual([]);
      ovh.settle();
      expect(ovh.names("sshKey")).toEqual([`${PREFIX}-web-2`]);
    });
  });

  it("keeps the key of a server that is there when its type can't be read", async () => {
    const ovh = new FakeOvhcloud();
    const { pool } = setup({
      ovh,
      faults: {
        [`POST ${SERVERS}`]: [
          () => {
            const targetSpec = { name: `${PREFIX}-web-2`, sshKeyName: null, flavor: { id: "new" } };
            ovh.addServer(targetSpec.name, { targetSpec, currentState: null });
            return refusal(502, "Server::BadGateway");
          },
        ],
        "GET /reference/instance/flavor": [() => undefined, denied("reference/instance/flavor")],
      },
    });
    expect((await failure(pool.create(web2))).message).toContain("HTTP 403");
    ovh.settle();
    expect(ovh.names("sshKey")).toEqual([`${PREFIX}-web-2`]);
  });

  it("goes on when only the answer about its key was lost", async () => {
    const { pool, ovh } = setup({ faults: { "POST /sshKey": ["lost"] } });
    await pool.create(web2);
    expect(ovh.names("compute/instance")).toEqual([`${PREFIX}-web-2`]);
  });

  it("makes no server without its key", async () => {
    const { pool, made } = setup({ faults: { "POST /sshKey": [refusal(502, "Server::Error")] } });
    await failure(pool.create(web2));
    expect(made(`POST ${SERVERS}`)).toEqual([]);
  });

  it("lets the name go at once when OVHcloud refuses the server, and says why", async () => {
    const { pool, ovh, waits } = setup({
      faults: { [`POST ${SERVERS}`]: [refusal(400, "Client::BadRequest", "Quota exceeded")] },
    });
    const { message } = await failure(pool.create(web2));
    expect(message).toContain("Quota exceeded");
    expect(waits.slice(1)).toEqual([]);
    ovh.settle();
    expect(ovh.names("sshKey")).toEqual([]);
  });

  it.each<[string, Partial<FakeOvhcloud>, string]>([
    ["a type OVHcloud doesn't have there", { flavors: [] }, "d2-4"],
    [
      "a region that isn't activated",
      { flavors: [flavor("d2-4", "flavor-d2-4", false)] },
      "isn't activated",
    ],
    ["no image", { images: [image("x", "Ubuntu 24.10", NOW)] }, "Ubuntu 24.04"],
  ])("makes nothing with %s", async (_what, change, said) => {
    const { pool, ovh, changes } = setup();
    Object.assign(ovh, change);
    expect((await failure(pool.create(web2))).message).toContain(said);
    expect(changes()).toEqual([]);
  });

  it.each(FOREIGN)(
    "never takes a server with %s for its own, nor deletes it",
    async (_what, name) => {
      const { pool, ovh } = setup();
      const theirs = ovh.addServer(name);
      const { id } = await pool.create(web2);
      expect(id).not.toBe(theirs.id);
      ovh.settle();
      await pool.delete("web-2");
      ovh.settle();
      expect(await pool.delete("web-2")).toEqual([]);
      expect(ovh.list("compute/instance")).toEqual([theirs]);
      expect(theirs.resourceStatus).toBe("READY");
    },
  );

  it("says nothing of the secret or the first-boot data in an error", async () => {
    const { pool } = setup({
      faults: { [`POST ${SERVERS}`]: [refusal(400, "Client::BadRequest", `${poolSecret} no`)] },
    });
    const error = await failure(pool.create(web2));
    const text = JSON.stringify([error.message, error.hint, error.stack, String(error.cause)]);
    expect(text).not.toContain(poolSecret);
    expect(text).not.toContain("first boot");
    expect(text).not.toContain(Buffer.from(USER_DATA).toString("base64"));
  });
});

describe("delete", () => {
  it("deletes the server and its key, and nothing of another copy", async () => {
    const { pool, ovh, changes } = setup();
    const { id } = ovh.addCopy("web-2");
    ovh.addCopy("web-22");
    ovh.add("securityGroup", { targetSpec: { name: PREFIX }, resourceStatus: "READY" });
    // OVHcloud takes a while: the list says when it is gone.
    expect(await pool.delete("web-2")).toMatchObject([{ kind: "server", id }]);
    expect(await pool.delete("web-2")).toHaveLength(1);
    ovh.settle();
    expect(await pool.delete("web-2")).toEqual([]);
    expect(changes().filter((call) => call.includes("instance"))).toEqual([
      `DELETE ${SERVERS}/${id}`,
    ]);
    expect(ovh.names("compute/instance")).toEqual([`${PREFIX}-web-22`]);
    expect(ovh.names("sshKey")).toEqual([`${PREFIX}-web-22`]);
    expect(ovh.list("securityGroup")).toHaveLength(1);
  });

  it("deletes the pool's group with the last server, and may leave it", async () => {
    const ovh = new FakeOvhcloud();
    const { id } = ovh.add("securityGroup", {
      targetSpec: { name: PREFIX },
      resourceStatus: "READY",
    });
    ovh.add("securityGroup", { targetSpec: { name: "default" }, resourceStatus: "READY" });
    const { pool } = setup({
      ovh,
      faults: { [`DELETE /securityGroup/${id}`]: [refusal(409, "Client::Conflict")] },
    });
    expect(await pool.delete("web-2")).toEqual([]);
    ovh.settle();
    expect(ovh.list("securityGroup")).toHaveLength(2);
    expect(await pool.delete("web-2")).toEqual([]);
    ovh.settle();
    expect(ovh.names("securityGroup")).toEqual(["default"]);
  });

  it.each<[string, (ovh: FakeOvhcloud) => unknown]>([
    [
      "another server stands",
      (ovh) => {
        const { targetSpec } = ovh.addServer(`${PREFIX}-web-3`);
        targetSpec.sshKeyName = null;
      },
    ],
    ["another server may still come", (ovh) => ovh.addKey("web-3")],
  ])("keeps the pool's group while %s", async (_what, arrange) => {
    const { pool, ovh, changes } = setup();
    ovh.add("securityGroup", { targetSpec: { name: PREFIX }, resourceStatus: "READY" });
    arrange(ovh);
    expect(await pool.delete("web-2")).toEqual([]);
    expect(changes()).toEqual([]);
  });

  it("deletes the key and then the group of a last server that is gone at once", async () => {
    const ovh = new FakeOvhcloud();
    const { id } = ovh.addCopy("web-2");
    ovh.add("securityGroup", { targetSpec: { name: PREFIX }, resourceStatus: "READY" });
    const gone = () => {
      ovh.list("compute/instance").length = 0;
      return json(200, {});
    };
    const { pool } = setup({ ovh, faults: { [`DELETE ${SERVERS}/${id}`]: [gone] } });
    expect(await pool.delete("web-2")).toEqual([]);
    ovh.settle();
    expect(ovh.names("sshKey")).toEqual([]);
    expect(ovh.names("securityGroup")).toEqual([]);
  });

  it("deletes a key that a create left long ago", async () => {
    const { pool, ovh } = setup();
    ovh.addKey("web-2");
    expect(await pool.delete("web-2")).toEqual([]);
    ovh.settle();
    expect(ovh.names("sshKey")).toEqual([]);
  });

  it.each<[string, string, string[]]>([
    [
      "keeps the key of a create after the server on the list",
      "2026-12-24T12:20:01Z",
      [`${PREFIX}-web-2`],
    ],
    ["deletes the key that a server was made with", "2026-12-24T12:20:00Z", []],
  ])("%s", async (_what, keyMadeAt, keys) => {
    const { pool, ovh } = setup();
    ovh.addServer(`${PREFIX}-web-2`, { createdAt: "2026-12-24T12:20:00.123456Z" });
    ovh.addKey("web-2", keyMadeAt);
    expect(await pool.delete("web-2")).toHaveLength(1);
    expect(ovh.names("sshKey")).toEqual(keys);
    ovh.settle();
    expect(await pool.delete("web-2")).toEqual([]);
    expect(ovh.names("sshKey")).toEqual(keys);
  });

  it("throws a refusal that waiting won't change, and keeps the key with the server", async () => {
    const ovh = new FakeOvhcloud();
    const { id } = ovh.addCopy("web-2");
    const failing = (fault: Response) =>
      setup({ ovh, faults: { [`DELETE ${SERVERS}/${id}`]: [fault] } }).pool.delete("web-2");
    const inUse = refusal(409, "Client::Conflict::ResourceInUse", "It has autobackups");
    expect((await failure(failing(inUse))).message).toContain("It has autobackups");
    expect((await failure(failing(refusal(500, "Server::Error")))).message).toContain("HTTP 500");
    expect(await failing(refusal(409, "Client::Conflict::ResourceInInvalidState"))).toHaveLength(1);
    ovh.settle();
    expect(ovh.names("sshKey")).toEqual([`${PREFIX}-web-2`]);
  });

  it("is an error when the list after it can't be read", async () => {
    const ovh = new FakeOvhcloud();
    ovh.addCopy("web-2");
    const { pool } = setup({
      ovh,
      faults: { [`GET ${SERVERS}`]: [() => undefined, json(200, {})] },
    });
    await failure(pool.delete("web-2"));
  });
});

describe("hourlyPrice", () => {
  it("is the type's in the public catalogue, asked for without the credential", async () => {
    const { pool, calls, signIns } = setup();
    expect(await pool.hourlyPrice("d2-4")).toEqual({ amount: 0.0206, currency: "EUR" });
    expect(calls.map(({ client }) => client)).toEqual([""]);
    expect(signIns).toEqual([]);
  });

  it.each([
    ["a type the catalogue doesn't have", "c3-8", undefined],
    ["another currency", "d2-4", { locale: { currencyCode: "GBP" }, addons: [] }],
    [
      "no hourly price",
      "d2-4",
      {
        locale: { currencyCode: "EUR" },
        addons: [{ planCode: "d2-4.consumption", pricings: [] }],
      },
    ],
  ])("is an error with %s", async (_what, serverType, catalogue) => {
    const { pool, ovh } = setup();
    if (catalogue !== undefined) ovh.catalogue = catalogue;
    await failure(pool.hourlyPrice(serverType));
  });
});

describe("probe", () => {
  const PROVISIONING = {
    OVH_ENDPOINT: "ovh-eu",
    OVH_CLIENT_ID: OWN_CLIENT,
    OVH_CLIENT_SECRET: ownSecret,
    OVH_CLOUD_PROJECT_SERVICE: OWN_PROJECT,
  };
  const CHECK = "POST /v2/iam/authorization/check";
  /** OVHcloud with the app's own server, in the project of OpsCrew's own service account. */
  function withApp() {
    const ovh = new FakeOvhcloud();
    const app = ovh.addServer("shop", {}, OWN_PROJECT);
    return { ovh, app };
  }
  const reasonOf = async (world: ReturnType<typeof setup>) => {
    const result = await world.pool.probe(PROVISIONING);
    return result.ok ? "" : result.reason;
  };

  it("passes for a service account that has the pool's project alone", async () => {
    const { ovh, app } = withApp();
    ovh.addCopy("web-2");
    ovh.add("securityGroup", { targetSpec: { name: PREFIX } });
    ovh.add("securityGroup", { targetSpec: { name: "default" } });
    const { pool, calls, changes } = setup({ ovh });
    expect(await pool.probe(PROVISIONING)).toEqual({ ok: true });
    const tried = calls.filter(({ call }) => call.endsWith(`${SERVERS}/${app.id}`));
    expect(tried.map(({ client }) => client)).toEqual([POOL_CLIENT, OWN_CLIENT]);
    // It changes nothing: the check only asks what the account may do.
    expect(new Set(changes())).toEqual(new Set([CHECK]));
  });

  it("asks for every action on everything that OVHcloud knows of", async () => {
    const { ovh } = withApp();
    ovh.pageSize = 2;
    const vps = Array.from({ length: 45 }, (_, i) => `vps-${i}`);
    for (const name of vps) {
      ovh.resources.push({ urn: urn("vps", name), type: "vps", name, displayName: name });
    }
    const { pool, made } = setup({ ovh });
    expect(await pool.probe(PROVISIONING)).toEqual({ ok: true });
    const asked = new Map<string, Set<string>>();
    for (const { client, body } of made(CHECK)) {
      expect(client).toBe(POOL_CLIENT);
      const { resourceURNs, actions } = body as { resourceURNs: string[]; actions: string[] };
      expect(resourceURNs.length).toBeLessThanOrEqual(20);
      for (const on of resourceURNs) {
        const all = asked.get(on) ?? new Set();
        for (const action of actions) all.add(action);
        asked.set(on, all);
      }
    }
    const { account = [], publicCloudProject = [], vps: ofVps = [] } = ovh.actions;
    expect(asked).toEqual(
      new Map([
        [ACCOUNT_URN, new Set(account)],
        [POOL_URN, new Set(publicCloudProject)],
        [OWN_URN, new Set(publicCloudProject)],
        ...vps.map((name) => [urn("vps", name), new Set(ofVps)] as const),
      ]),
    );
  });

  it("asks about the account itself even when IAM doesn't list it", async () => {
    const { ovh } = withApp();
    ovh.resources = ovh.resources.filter(({ type }) => type !== "account");
    ovh.rights[POOL_CLIENT] = { [POOL_URN]: POLICY, [ACCOUNT_URN]: "all" };
    expect(await reasonOf(setup({ ovh }))).toContain("account itself");
  });

  it("refuses a service account that has rights on the account itself", async () => {
    const { ovh } = withApp();
    const right = "account:apiovh:me/api/oauth2/client/create";
    ovh.rights[POOL_CLIENT] = { [POOL_URN]: POLICY, [ACCOUNT_URN]: [right] };
    const reason = await reasonOf(setup({ ovh }));
    expect(reason).toContain(`has rights on your OVHcloud account itself (${right})`);
    for (const action of POLICY) expect(reason).toContain(action);
  });

  it.each<[string, "all" | string[]]>([
    ["every right", "all"],
    ["one right too many", [...POLICY, "publicCloudProject:apiovh:user/create"]],
  ])("refuses one that has %s in the pool's own project", async (_what, rights) => {
    const { ovh } = withApp();
    ovh.rights[POOL_CLIENT] = { [POOL_URN]: rights };
    const reason = await reasonOf(setup({ ovh }));
    expect(reason).toContain("has more rights in its project than a pool needs (");
    expect(reason).toContain("publicCloudProject:apiovh:user/create)");
    expect(reason).toContain("make a user there");
    for (const action of POLICY) expect(reason).toContain(action);
  });

  it("refuses one that has a single right on anything else, and names that", async () => {
    const { ovh } = withApp();
    const name = "vps-5b48d78b.vps.ovh.net";
    ovh.resources.push({ urn: urn("vps", name), type: "vps", name, displayName: "mail" });
    ovh.rights[POOL_CLIENT] = {
      [POOL_URN]: POLICY,
      [urn("vps", name)]: ["vps:apiovh:reboot"],
      [OWN_URN]: ["publicCloudProject:apiovh:instance/create"],
    };
    const reason = await reasonOf(setup({ ovh }));
    expect(reason).toContain("in OPSCREW_CONTROLLER_OVH_CLIENT_ID reaches more than");
    expect(reason).toContain(`vps mail (id ${name})`);
    expect(reason).toContain("project Shop (id ");
  });

  it("refuses one that lists another project, though IAM's list leaves that out", async () => {
    const { ovh } = withApp();
    const projects = [
      { id: POOL_PROJECT, name: "Pool" },
      { id: "third", name: "Blog" },
    ];
    const faults = { "GET /v2/publicCloud/project": [json(200, projects)] };
    expect(await reasonOf(setup({ ovh, faults }))).toContain(
      "reaches more than the servers of this pool: project Blog (id third). ",
    );
  });

  it("refuses one that reads the app's server, whatever IAM says about it", async () => {
    const { ovh, app } = withApp();
    ovh.resources = ovh.resources.filter((one) => one.urn !== OWN_URN);
    ovh.rights[POOL_CLIENT] = {
      [POOL_URN]: POLICY,
      [OWN_URN]: ["publicCloudProject:apiovh:instance/get"],
    };
    expect(await reasonOf(setup({ ovh }))).toContain(`server shop (id ${app.id})`);
  });

  it.each<[string, Record<string, unknown>, string]>([
    ["compute/instance", {}, "server thing"],
    ["compute/snapshot", { targetSpec: { name: "thing" } }, "snapshot thing"],
    ["securityGroup", { targetSpec: { name: "thing" } }, "security group thing"],
    ["sshKey", { id: undefined, name: "thing" }, "SSH key thing"],
  ])("refuses a project with something else in %s", async (path, fields, named) => {
    const { ovh } = withApp();
    if (path === "compute/instance") ovh.addServer("thing");
    else ovh.add(path, fields);
    expect(await reasonOf(setup({ ovh }))).toContain(named);
  });

  it("goes on when the account may not even look at such things", async () => {
    const { ovh } = withApp();
    ovh.rights[POOL_CLIENT] = { [POOL_URN]: ["publicCloudProject:apiovh:instance/get"] };
    expect(await setup({ ovh }).pool.probe(PROVISIONING)).toEqual({ ok: true });
  });

  it("names the servers of another pool of this app apart", async () => {
    const { ovh } = withApp();
    const { id } = ovh.addServer("shop-prod-ffffffffffff-web-2");
    ovh.addServer("shop-prod-web-2");
    const reason = await reasonOf(setup({ ovh }));
    expect(reason).toContain(
      `server shop-prod-ffffffffffff-web-2 (id ${id}) with the names of shop (prod), but without the id of this pool (${POOL_ID})`,
    );
    expect(reason).toContain("reaches more than the servers of this pool: server shop-prod-web-2");
  });

  it("refuses OpsCrew's own service account, and the project it is for", async () => {
    const own = (over: Record<string, string>) => setup().pool.probe({ ...PROVISIONING, ...over });
    expect(await own({ OVH_CLIENT_ID: POOL_CLIENT })).toMatchObject({
      ok: false,
      reason: expect.stringContaining("OPSCREW_CONTROLLER_OVH_CLIENT_ID is the service account"),
    });
    expect(await own({ OVH_CLOUD_PROJECT_SERVICE: POOL_PROJECT })).toMatchObject({
      ok: false,
      reason: expect.stringContaining("OPSCREW_CONTROLLER_OVH_PROJECT_ID is the project"),
    });
  });

  it("stops without OpsCrew's own credentials, and without a server of the user's to try", async () => {
    expect((await failure(setup().pool.probe({}))).code).toBe("CREDENTIALS_MISSING");
    const error = await failure(setup().pool.probe(PROVISIONING));
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.hint).toContain("OVH_CLOUD_PROJECT_SERVICE");
  });

  it("takes no server for proof that only OpsCrew's own list still has", async () => {
    const ovh = new FakeOvhcloud();
    const path = `GET /v2/publicCloud/project/${OWN_PROJECT}${SERVERS}`;
    const { id } = ovh.addServer("gone", {}, OWN_PROJECT);
    const gone = () => refusal(404, "Client::NotFound::DoesNotExist");
    const faults = () => ({ [`${path}/${id}`]: [gone, gone] });
    const error = await failure(setup({ ovh, faults: faults() }).pool.probe(PROVISIONING));
    expect(error.code).toBe("PHASE_PRECONDITION");
    const app = ovh.addServer("shop", {}, OWN_PROJECT);
    expect(await setup({ ovh, faults: faults() }).pool.probe(PROVISIONING)).toEqual({ ok: true });
    const read = { ...faults(), [`${path}/${app.id}`]: [json(200, app)] };
    expect(await reasonOf(setup({ ovh, faults: read }))).toContain(`server shop (id ${app.id})`);
  });

  it.each<[string, string, Response]>([
    ["the pool's own list is refused", `GET ${SERVERS}`, denied("instance/get")],
    ["a kind isn't known any more", "GET /compute/snapshot", refusal(404, "Client::NotFound")],
    ["a refusal names no right", "GET /sshKey", refusal(403, "Client::Forbidden")],
    ["IAM lists nothing it can read", "GET /v2/iam/resource", json(200, {})],
    ["IAM knows of no action", "GET /v2/iam/reference/action", json(200, [])],
    ["IAM refuses the check", CHECK, refusal(400, "Client::BadRequest")],
    ["IAM answers about nothing", CHECK, json(200, [])],
    [
      "IAM leaves out an action",
      CHECK,
      json(200, [
        { resourceURN: ACCOUNT_URN, authorizedActions: [], unauthorizedActions: ["account:x"] },
      ]),
    ],
  ])("stops when %s", async (_what, call, answer) => {
    const { ovh } = withApp();
    await failure(setup({ ovh, faults: { [call]: [answer] } }).pool.probe(PROVISIONING));
  });

  it.each<[string, Response, boolean]>([
    ["that it isn't there", refusal(404, "Client::NotFound::ProjectDoesNotExist"), true],
    ["a 404 of something else", refusal(404, "Http::RouteNotFound"), false],
    ["a refusal without the right", refusal(403, "Client::Forbidden"), false],
    ["a failure", refusal(500, "Server::Error"), false],
    ["a rate limit", refusal(429, "Client::TooManyRequests"), false],
  ])("takes %s about the app's server as OVHcloud means it", async (_what, answer, ok) => {
    const { ovh, app } = withApp();
    const call = `GET /v2/publicCloud/project/${OWN_PROJECT}${SERVERS}/${app.id}`;
    const again = (client: string) => (client === POOL_CLIENT ? answer.clone() : undefined);
    const { pool } = setup({ ovh, faults: { [call]: [again, again, again, again, again] } });
    if (ok) expect(await pool.probe(PROVISIONING)).toEqual({ ok: true });
    else await failure(pool.probe(PROVISIONING));
  });
});
