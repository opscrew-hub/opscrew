import { randomBytes } from "node:crypto";
import type {
  CreatedServer,
  CreateServerRequest,
  Money,
  PoolListing,
  PoolProbeResult,
  ServerPoolApi,
  ServerPoolOptions,
} from "@opscrew/contracts";
import {
  changedApiHint,
  createOnce,
  DeleteSteps,
  escapeRegExp,
  fewText,
  inBatches,
  isPoolRefusal,
  keyWithoutServer,
  NAME_HELD_MS,
  OpsCrewError,
  OutsidePool,
  PoolClient,
  type PoolRefusalWords,
  PoolRequestError,
  publicKeyOfName,
  quietly,
  Redactor,
  realSleep,
  requireAsked,
  serverMayExist,
} from "@opscrew/core";
import { z } from "zod";
import declaration from "../declaration.json";
import { DIGITALOCEAN_API_URL, readToken, SCOPE_HINT } from "./client";

/** The variable that holds the token of the pool's team. */
const [TOKEN_VAR = ""] = declaration.controllerToken.envVars;

const FIX =
  "Make a DigitalOcean team for this pool alone, and in it a token with custom scopes: create, read and delete for droplet, ssh_key, firewall and tag, and read for account, actions, regions, sizes, image, snapshot and vpc.";
const HINT = `${FIX} Then set ${TOKEN_VAR} to it.`;

const PER_PAGE = 200;
/** The code this file gives a refusal because DigitalOcean is still at an earlier change. */
const PENDING = "pending event";

const DROPLETS = "/v2/droplets";
const SSH_KEYS = "/v2/account/keys";
const FIREWALLS = "/v2/firewalls";
const TAGS = "/v2/tags";

const slug = z.object({ slug: z.string() });

const dropletSchema = z.object({
  id: z.number(),
  name: z.string(),
  status: z.string(),
  created_at: z.iso.datetime({ offset: true }),
  size_slug: z.string(),
  region: slug,
  tags: z.array(z.string()).nullish(),
  networks: z
    .object({
      v4: z.array(z.object({ ip_address: z.string(), type: z.string() })).nullish(),
    })
    .nullish(),
});
type Droplet = z.infer<typeof dropletSchema>;

const firewallSchema = z.object({
  id: z.string(),
  name: z.string(),
  status: z.string(),
  inbound_rules: z.array(z.unknown()).nullish(),
  tags: z.array(z.string()).nullish(),
});

const keySchema = z.object({ id: z.number(), name: z.string(), public_key: z.string() });

const sizeSchema = slug.extend({
  price_hourly: z.number().optional(),
  regions: z.array(z.string()),
});

const accountSchema = z.object({
  account: z.object({ team: z.object({ uuid: z.string().min(1), name: z.string().nullish() }) }),
});

/** Anything a team has, as far as the probe reads it. A reserved IP has no id. */
const thingSchema = z
  .object({
    id: z.union([z.string(), z.number()]).optional(),
    ip: z.string().optional(),
    name: z.string().nullish(),
    tags: z.array(z.string()).nullish(),
    /** On a VPC network: DigitalOcean made it by itself. */
    default: z.boolean().optional(),
  })
  .refine(({ id, ip }) => id !== undefined || ip !== undefined, { message: "has no id" });
type Thing = z.infer<typeof thingSchema>;

/**
 * What the scopes of a pool's token show, and what goes with Droplets. All of it may be looked at, but
 * nothing may be there besides the pool's own. By DigitalOcean's own description of its API (read on
 * 2026-12-24).
 */
const KINDS: readonly {
  what: string;
  path: string;
  key: string;
  query?: Record<string, string>;
}[] = [
  { what: "Droplet", path: DROPLETS, key: "droplets" },
  { what: "GPU Droplet", path: DROPLETS, key: "droplets", query: { type: "gpus" } },
  { what: "autoscale pool", path: "/v2/droplets/autoscale", key: "autoscale_pools" },
  { what: "snapshot", path: "/v2/snapshots", key: "snapshots" },
  { what: "image", path: "/v2/images", key: "images", query: { private: "true" } },
  { what: "volume", path: "/v2/volumes", key: "volumes" },
  { what: "SSH key", path: SSH_KEYS, key: "ssh_keys" },
  { what: "firewall", path: FIREWALLS, key: "firewalls" },
  { what: "reserved IP address", path: "/v2/reserved_ips", key: "reserved_ips" },
  { what: "reserved IP address", path: "/v2/reserved_ipv6", key: "reserved_ipv6s" },
  { what: "load balancer", path: "/v2/load_balancers", key: "load_balancers" },
  { what: "certificate", path: "/v2/certificates", key: "certificates" },
  { what: "VPC network", path: "/v2/vpcs", key: "vpcs" },
];

/**
 * What a pool's token has no use for. An answer means that it has too many scopes: DigitalOcean gives a
 * scope that changes something only together with the one that reads it.
 */
const NEEDLESS: readonly { what: string; path: string; query?: Record<string, string> }[] = [
  { what: "billing", path: "/v2/customers/my/balance" },
  { what: "Spaces keys", path: "/v2/spaces/keys" },
  { what: "databases", path: "/v2/databases" },
  { what: "Kubernetes clusters", path: "/v2/kubernetes/clusters" },
  { what: "apps", path: "/v2/apps" },
  { what: "functions", path: "/v2/functions/namespaces" },
  { what: "container registries", path: "/v2/registries" },
  { what: "domains", path: "/v2/domains" },
  { what: "CDN endpoints", path: "/v2/cdn/endpoints" },
  { what: "AI agents", path: "/v2/gen-ai/agents" },
  { what: "monitoring alerts", path: "/v2/monitoring/alerts" },
  { what: "uptime checks", path: "/v2/uptime/checks" },
  { what: "NAT gateways", path: "/v2/vpc_nat_gateways" },
  { what: "VPC peerings", path: "/v2/vpc_peerings" },
  { what: "projects", path: "/v2/projects" },
  { what: "NFS shares", path: "/v2/nfs", query: { region: "nyc3" } },
  { what: "MicroVMs", path: "/v2/microvms" },
  { what: "sandboxes", path: "/v2/sandboxes" },
  { what: "sandbox templates", path: "/v2/sandboxes/templates" },
  { what: "sandbox workspaces", path: "/v2/sandboxes/workspaces" },
  { what: "AI agent sessions", path: "/v2/harness-runtime/sessions" },
  { what: "Action Gateway endpoints", path: "/v2/action-gateway/endpoints" },
  { what: "AI model deployments", path: "/v2/dedicated-inferences" },
  { what: "marketplace add-ons", path: "/v2/add-ons/saas" },
  { what: "IP prefixes", path: "/v2/byoip_prefixes" },
  { what: "partner network connections", path: "/v2/partner_network_connect/attachments" },
  { what: "security products", path: "/v2/security/secrets" },
  { what: "Insights dashboards", path: "/v2/insights/dashboards" },
];
/** How many of them a reason names. */
const MAX_NEEDLESS = 10;

/**
 * The servers a controller creates and deletes at DigitalOcean, in a team of their own
 * (`ServerPoolApi`). The pool's id is in a tag, `opscrew-pool-id`, and in every name,
 * `<app>-<environment>-<pool id>-<server>`: DigitalOcean puts the tags on a Droplet after it made it.
 *
 * - A Droplet's disk and its public address go with it.
 * - Names of Droplets aren't unique. So each server has an SSH key that follows from its name, added
 *   just before it, and while the team has that key, no other create makes the server. Nobody has the
 *   key's other half.
 * - The pool's own firewall lets nothing in. It holds for every Droplet with the pool's tag, costs
 *   nothing, and goes with the last server.
 */
export function digitaloceanServerPool(options: ServerPoolOptions): ServerPoolApi {
  const redactor = options.redactor ?? new Redactor();
  const token = options.credentials[TOKEN_VAR]?.trim() ?? "";
  if (token === "") {
    throw new OpsCrewError("CREDENTIALS_MISSING", `${TOKEN_VAR} is not set.`, { hint: HINT });
  }
  redactor.addLiteral(token, TOKEN_VAR);
  const { app, environment, poolId, location, sleep = realSleep } = options;

  const clientOf = (bearer: string, hint: string) =>
    new PoolClient({
      ...(options.fetch !== undefined && { fetch: options.fetch }),
      ...(options.version !== undefined && { version: options.version }),
      provider: "DigitalOcean",
      baseUrl: DIGITALOCEAN_API_URL,
      headers: () => ({ Authorization: `Bearer ${bearer}` }),
      credentialHint: hint,
      statusPage: "https://status.digitalocean.com",
      redactor,
      readError,
      sleep,
      ...(options.now !== undefined && { now: options.now }),
    });
  const client = clientOf(token, HINT);

  const poolTag = `opscrew-pool-id:${poolId}`;
  const copyTag = "opscrew-copy:";
  const appTags = [`opscrew-pool:${app}`, `opscrew-environment:${environment}`];
  const prefix = `${app}-${environment}-${poolId}`;
  /** The names of any pool that an app with this name and environment has or had. */
  const anyPools = new RegExp(
    `^${escapeRegExp(`${app}-${environment}-`)}[0-9a-f]{${poolId.length}}(?:-|$)`,
  );
  const fullName = (name: string) => `${prefix}-${name}`;

  const isPools = ({ name, tags }: Pick<Thing, "name" | "tags">) =>
    tags?.includes(poolTag) === true || name?.startsWith(`${prefix}-`) === true;
  /** The pool's own name for a server. Someone may have changed the Droplet's. */
  const copyOf = ({ name, tags }: Droplet) =>
    tags?.find((tag) => tag.startsWith(copyTag))?.slice(copyTag.length) ??
    (name.startsWith(`${prefix}-`) ? name.slice(prefix.length + 1) : name);

  const servers = async () =>
    (await listWhole(client, DROPLETS, "droplets", dropletSchema)).filter(isPools);
  /** The servers of a name, the oldest first. */
  const serversOf = async (name: string) =>
    (await servers())
      .filter((droplet) => copyOf(droplet) === name)
      .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.id - b.id);

  function described(droplet: Droplet): CreatedServer {
    const ipv4 = droplet.networks?.v4?.find(({ type }) => type === "public")?.ip_address;
    return {
      kind: "server",
      id: String(droplet.id),
      name: copyOf(droplet),
      serverType: droplet.size_slug,
      location: droplet.region.slug,
      createdAt: new Date(droplet.created_at).toISOString(),
      ready: droplet.status === "active",
      ...(ipv4 !== undefined && { ipv4 }),
    };
  }

  const firewalls = async () =>
    (await listWhole(client, FIREWALLS, "firewalls", firewallSchema)).filter(
      ({ name }) => name === prefix,
    );

  /** Makes sure of the firewall that lets no new connection in, for every Droplet with the pool's tag. */
  async function closeAll(): Promise<void> {
    const find = async () => (await firewalls())[0];
    let firewall = await find();
    if (firewall === undefined) {
      // A firewall can only name a tag that exists.
      await requirePoolTag();
      const outbound = (protocol: string) => ({
        protocol,
        ports: "0",
        destinations: { addresses: ["0.0.0.0/0", "::/0"] },
      });
      const body = {
        name: prefix,
        tags: [poolTag],
        inbound_rules: [],
        outbound_rules: ["tcp", "udp", "icmp"].map(outbound),
      };
      firewall = await createOnce({
        create: async () => {
          const schema = z.object({ firewall: firewallSchema });
          return (await client.send("POST", FIREWALLS, schema, { body })).data.firewall;
        },
        find,
        sleep,
      });
    }
    const said = `The firewall of the servers on demand at DigitalOcean (${prefix})`;
    const letsIn = (firewall.inbound_rules ?? []).length > 0;
    if (letsIn || firewall.tags?.includes(poolTag) !== true) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `${said} was changed: it ${letsIn ? "lets connections in" : `isn't on Droplets with the tag ${poolTag}`}.`,
        {
          hint: "Undo that in DigitalOcean's control panel, or delete the firewall there: OpsCrew makes a new one.",
        },
      );
    }
    if (firewall.status === "failed") {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `${said} isn't in force: DigitalOcean says that it failed.`,
        {
          hint: "Delete it in DigitalOcean's control panel, then try again: OpsCrew makes a new one.",
        },
      );
    }
  }

  async function requirePoolTag(): Promise<void> {
    const named = z.object({ name: z.string() });
    const find = async () =>
      (await listWhole(client, TAGS, "tags", named)).find(({ name }) => name === poolTag);
    if ((await find()) !== undefined) return;
    await createOnce({
      create: async () => {
        const body = { name: poolTag };
        return (await client.send("POST", TAGS, z.object({ tag: named }), { body })).data.tag;
      },
      find,
      sleep,
    });
  }

  /** The SSH key of a server's name, with when it was made: DigitalOcean only keeps what it is called. */
  async function keyOf(name: string) {
    const wanted = keyPart(publicKeyOfName(fullName(name)));
    const key = (await listWhole(client, SSH_KEYS, "ssh_keys", keySchema)).find(
      ({ public_key }) => keyPart(public_key) === wanted,
    );
    if (key === undefined) return undefined;
    const said = key.name.startsWith(`${fullName(name)} `) ? key.name.split(" ")[1] : undefined;
    const madeAt = z.iso.datetime().safeParse(said).data;
    return { ...key, madeAt };
  }
  const deleteKey = (id: number) => client.send("DELETE", `${SSH_KEYS}/${id}`, z.unknown());
  /** Whether a create that left this key behind can't bring a server any more. By DigitalOcean's clock. */
  const isOld = ({ madeAt }: { madeAt: string | undefined }) =>
    madeAt !== undefined &&
    client.answeredAt !== undefined &&
    Date.parse(client.answeredAt) - Date.parse(madeAt) > NAME_HELD_MS;

  /**
   * Adds the SSH key of a server's name, and returns its id. A create that finds the key there stops: an
   * earlier one may still bring the server. DigitalOcean's documentation doesn't say that it refuses a
   * key the team has already, so the list is read first.
   */
  async function takeName(name: string): Promise<number> {
    const body = {
      name: `${fullName(name)} ${client.answeredAt ?? "unknown"} ${randomBytes(4).toString("hex")}`,
      public_key: publicKeyOfName(fullName(name)),
    };
    let standing = await keyOf(name);
    if (standing === undefined) {
      try {
        const schema = z.object({ ssh_key: keySchema });
        return (await client.send("POST", SSH_KEYS, schema, { body })).data.ssh_key.id;
      } catch (error) {
        if (!(error instanceof PoolRequestError)) throw error;
        standing = await keyOf(name);
        if (standing === undefined) throw error;
        // Only the answer was lost.
        if (standing.name === body.name) return standing.id;
      }
    }
    if (isOld(standing)) {
      await deleteKey(standing.id);
      throw keyWithoutServer("DigitalOcean", name);
    }
    throw serverMayExist("DigitalOcean", name, standing);
  }

  async function create(request: CreateServerRequest): Promise<CreatedServer> {
    const { name, serverType, userData } = request;
    const asAsked = (droplet: Droplet) =>
      requireAsked("DigitalOcean", described(droplet), request, location);
    const [standing] = await serversOf(name);
    if (standing !== undefined) return asAsked(standing);

    await closeAll();
    const key = await takeName(name);
    const body = {
      name: fullName(name),
      region: location,
      size: serverType,
      image: declaration.defaultImage,
      // Without a key, DigitalOcean sends a root password by email.
      ssh_keys: [key],
      backups: false,
      ipv6: false,
      monitoring: false,
      with_droplet_agent: false,
      tags: ["managed-by:opscrew", ...appTags, poolTag, `${copyTag}${name}`],
      user_data: userData,
    };
    let made: Droplet;
    try {
      made = await createOnce({
        create: async () => {
          const schema = z.object({ droplet: dropletSchema });
          return (await client.send("POST", DROPLETS, schema, { body })).data.droplet;
        },
        find: async () => (await serversOf(name))[0],
        sleep,
      });
    } catch (error) {
      // Refused, such as at the team's Droplet limit: there is no server, so the name is free. After an
      // answer that says neither, the key stays, and keeps the next create from making a second one.
      if (isPoolRefusal(error)) await quietly(() => deleteKey(key));
      throw error;
    }
    return asAsked(made);
  }

  async function deleteAll(name: string): Promise<readonly CreatedServer[]> {
    const steps = new DeleteSteps([PENDING]);
    const standing = await serversOf(name);
    /** Those that DigitalOcean deletes, or has no more. The list may still show them for a while. */
    const going = new Set<number>();
    for (const { id } of standing) {
      await steps.run(async () => {
        try {
          await client.send("DELETE", `${DROPLETS}/${id}`, z.unknown());
        } catch (error) {
          if (!isGone(error)) throw error;
        }
        going.add(id);
      });
    }
    const left = await serversOf(name);
    const staying = left.some(({ id }) => !going.has(id));
    if (staying && steps.problem !== undefined) throw steps.problem;
    if (!staying) {
      await quietly(async () => {
        const key = await keyOf(name);
        if (key === undefined) return;
        const madeAt = Date.parse(key.madeAt ?? "");
        // An older server isn't the one the key was made for: the list may show one again that is gone.
        const seen = standing.some(({ created_at }) => Date.parse(created_at) >= madeAt);
        // With its server not seen, a create may still bring it, so the key stays for a while.
        if (seen || isOld(key)) await deleteKey(key.id);
      });
    }
    if (left.length > 0) return left.map(described);
    await quietly(async () => {
      // The firewall goes with the last server, and with the last key that may still bring one. It is
      // free, so it may stay as well.
      if ((await servers()).length > 0) return;
      const keys = await listWhole(client, SSH_KEYS, "ssh_keys", keySchema);
      if (keys.some(isPools)) return;
      for (const { id } of await firewalls()) {
        await client.send("DELETE", `${FIREWALLS}/${id}`, z.unknown());
      }
    });
    return [];
  }

  async function hourlyPrice(serverType: string): Promise<Money> {
    const size = (await listWhole(client, "/v2/sizes", "sizes", sizeSchema)).find(
      (one) => one.slug === serverType,
    );
    if (size === undefined || !size.regions.includes(location)) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `DigitalOcean doesn't offer ${serverType} in ${location}.`,
        { hint: "It may not be offered there any more: choose another server type or location." },
      );
    }
    const { price_hourly: amount = 0 } = size;
    if (amount <= 0) throw unclear(`has no hourly price for ${serverType}`);
    return { amount, currency: "USD" };
  }

  async function probe(
    provisioning: Readonly<Record<string, string | undefined>>,
  ): Promise<PoolProbeResult> {
    const own = readToken(provisioning);
    if (own === undefined) {
      throw new OpsCrewError(
        "CREDENTIALS_MISSING",
        `Without OpsCrew's own DigitalOcean token, nothing can show that the one in ${TOKEN_VAR} is refused what is outside the pool.`,
        { hint: SCOPE_HINT },
      );
    }
    redactor.addLiteral(own.token, own.envVar);
    const refuse = (reason: string): PoolProbeResult => ({
      ok: false,
      reason: redactor.redact(reason),
    });
    if (own.token === token) {
      return refuse(`${TOKEN_VAR} is the token OpsCrew itself uses (${own.envVar}). ${FIX}`);
    }
    // The token has to reach the pool itself: one without any scope is refused everything too.
    await servers();
    const ownClient = clientOf(own.token, SCOPE_HINT);
    const teamOf = async (one: PoolClient) =>
      (await one.read("/v2/account", accountSchema)).account.team;
    const team = await teamOf(client);
    if (team.uuid === (await teamOf(ownClient)).uuid) {
      return refuse(
        `${TOKEN_VAR} is a token of the team ${team.name || team.uuid}, which OpsCrew's own token (${own.envVar}) belongs to as well. ${FIX}`,
      );
    }

    const found = new OutsidePool();
    await inBatches(KINDS, 4, async ({ what, path, key, query }) => {
      for (const thing of await reached(path, key, query)) {
        const { id = thing.ip, name, tags } = thing;
        const ours =
          path === FIREWALLS
            ? name === prefix
            : (path === DROPLETS || path === SSH_KEYS) && isPools(thing);
        if (ours || thing.default === true) continue;
        const namesake =
          anyPools.test(name ?? "") || appTags.every((tag) => tags?.includes(tag) === true);
        found.add({ what, id, name }, namesake);
      }
    });
    const needless = (
      await inBatches(NEEDLESS, 4, async ({ what, path, query }) =>
        (await reads(client, path, query)) ? [what] : [],
      )
    ).flat();

    let tried = false;
    for (const { id, name } of await listWhole(ownClient, DROPLETS, "droplets", dropletSchema)) {
      const path = `${DROPLETS}/${id}`;
      const read = await reads(client, path);
      if (read) found.add({ what: "Droplet", id, name });
      // The list has a deleted Droplet for a while, and that one is refused to everybody.
      tried = read || (await reads(ownClient, path));
      if (tried) break;
    }

    const reasons: string[] = [];
    if (needless.length > 0) {
      reasons.push(
        `${TOKEN_VAR} has more scopes than a pool needs: it also reads ${fewText(needless, MAX_NEEDLESS)}. ${FIX}`,
      );
    }
    const words = { token: TOKEN_VAR, app, environment, poolId, marks: "tags or names", fix: FIX };
    const reason = found.reason(words);
    if (reason !== undefined) reasons.push(reason);
    if (reasons.length > 0) return refuse(reasons.join(" "));
    if (!tried) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `The DigitalOcean team of OpsCrew's own token has no Droplet, so nothing can show that ${TOKEN_VAR} is refused there.`,
        {
          hint: `Servers on demand at DigitalOcean need a Droplet of yours there in another team, such as the one app runs on. If there is one, set ${own.envVar} to a token of its team.`,
        },
      );
    }
    return { ok: true };
  }

  /** What the pool's token lists at `path`; nothing when it has no scope for it. */
  async function reached(path: string, key: string, query?: Record<string, string>) {
    try {
      return await listWhole(client, path, key, thingSchema, query);
    } catch (error) {
      if (isForbidden(error)) return [];
      throw error;
    }
  }
  /** Whether a token gets an answer to `path`, rather than that it may not or that there is none. */
  async function reads(
    one: PoolClient,
    path: string,
    query?: Record<string, string>,
  ): Promise<boolean> {
    try {
      await one.read(path, z.unknown(), query);
      return true;
    } catch (error) {
      if (isForbidden(error) || isGone(error)) return false;
      throw error;
    }
  }

  return {
    async list(): Promise<PoolListing> {
      client.answeredAt = undefined;
      const listed = await servers();
      const readAt = client.answeredAt as string | undefined;
      return { resources: listed.map(described), ...(readAt !== undefined && { readAt }) };
    },
    create,
    delete: deleteAll,
    hourlyPrice,
    probe,
  };
}

/** The key itself in a line of OpenSSH's format, without its type and comment. */
const keyPart = (publicKey: string) => publicKey.trim().split(/\s+/)[1];

const linksSchema = z
  .object({ pages: z.object({ next: z.string().nullish() }).nullish() })
  .nullish();

/** Every page of a list. DigitalOcean gives the address of the next one, which has its number. */
async function listWhole<T>(
  client: PoolClient,
  path: string,
  key: string,
  item: z.ZodType<T>,
  query: Record<string, string> = {},
): Promise<T[]> {
  const schema = z.object({ [key]: z.array(item), links: linksSchema });
  const out: T[] = [];
  for (let page = 1; ; page += 1) {
    const data = await client.read(path, schema, {
      ...query,
      page: String(page),
      per_page: String(PER_PAGE),
    });
    out.push(...(data[key] as T[]));
    const next = (data.links as z.infer<typeof linksSchema>)?.pages?.next;
    if (!next) return out;
    if (!new RegExp(`[?&]page=${page + 1}(?:&|$)`).test(next)) {
      throw unclear(`names no next page after page ${page} of GET ${path}`);
    }
  }
}

const unclear = (what: string) =>
  new OpsCrewError("PROVIDER_ERROR", `DigitalOcean's answer can't be relied on: it ${what}.`, {
    hint: changedApiHint("DigitalOcean"),
  });

/**
 * The token has no scope for it: DigitalOcean answers 403 then, with words of its own. A page of
 * something in between has none.
 */
function isForbidden(error: unknown): boolean {
  return isPoolRefusal(error) && error.status === 403 && error.apiCode !== undefined;
}

/** DigitalOcean says that it doesn't exist, or not for this token. */
function isGone(error: unknown): boolean {
  return isPoolRefusal(error) && error.status === 404 && error.apiCode === "not_found";
}

/** DigitalOcean's id and words for an error. Not every part of its API gives the id. */
function readError(body: unknown): PoolRefusalWords {
  const words = z.object({ id: z.string().optional(), message: z.string().optional() });
  const { id, message } = words.safeParse(body).data ?? {};
  const pending = /\bpending event\b/i.test(message ?? "");
  return { code: pending ? PENDING : (id ?? message), message };
}
