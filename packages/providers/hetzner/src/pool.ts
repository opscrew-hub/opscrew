import type {
  CreatedServer,
  CreateServerRequest,
  FetchLike,
  Money,
  PoolListing,
  PoolProbeResult,
  PoolResource,
  ServerPoolApi,
  ServerPoolOptions,
} from "@opscrew/contracts";
import { listText, OpsCrewError, Redactor, realSleep } from "@opscrew/core";
import { z } from "zod";
import declaration from "../declaration.json";
import { decimal, HETZNER_OTHER_API_URL, HetznerClient, HetznerRequestError } from "./client";

/** The variable that holds the token of the pool's own project. */
const [TOKEN_VAR = ""] = declaration.controllerToken.envVars;

const TOKEN_HINT = `Create a Read & Write API token in the pool's own project in the Hetzner Cloud Console (that project → Security → API tokens) and set it as ${TOKEN_VAR}.`;

/** How often a server or an address is looked for after a lost answer, and the wait before each. */
const LOOKS = 3;
const LOOK_DELAY_MS = 5_000;

/** Hetzner's codes for a delete it refuses only until something else has finished. */
const NOT_YET = ["conflict", "locked", "must_be_unassigned"];

/** The label that makes something the pool's. */
const ID_LABEL = "opscrew-pool-id";

/** How many things of others the probe names. It names all that have this app's labels. */
const MAX_NAMED = 10;

const labelsSchema = z.record(z.string(), z.string());

/**
 * A server, without what else Hetzner says of it. An answer to a create also has the root password
 * of a server without an SSH key: `z.object` drops it, so nothing here ever holds it.
 */
const serverSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  status: z.string(),
  created: z.iso.datetime({ offset: true }),
  labels: labelsSchema,
  server_type: z.object({ name: z.string() }),
  location: z.object({ name: z.string() }),
  public_net: z.object({ ipv4: z.object({ ip: z.string() }).nullable() }),
});
type HetznerServer = z.infer<typeof serverSchema>;

const addressSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  labels: labelsSchema,
  location: z.object({ name: z.string() }),
  assignee_id: z.number().int().nullable(),
});
type HetznerAddress = z.infer<typeof addressSchema>;

const hourlyPricesSchema = z.array(
  z.object({ location: z.string(), price_hourly: z.object({ net: decimal }) }),
);
const pricingSchema = z.object({
  pricing: z.object({
    currency: z.enum(["EUR", "USD"]),
    server_types: z.array(z.object({ name: z.string(), prices: hourlyPricesSchema })),
    primary_ips: z.array(z.object({ type: z.string(), prices: hourlyPricesSchema })),
  }),
});

/** Anything a project holds, as far as the probe reads it. An inference token has no id. */
const anythingSchema = z
  .object({
    id: z.union([z.number(), z.string()]).optional(),
    name: z.string().nullable().optional(),
    description: z.string().nullable().optional(),
    labels: labelsSchema.optional(),
  })
  .refine((item) => item.id !== undefined || typeof item.name === "string", {
    message: "has neither an id nor a name",
  });
/** A server that OpsCrew's own token sees. */
const ownServerSchema = z.object({ id: z.number().int(), name: z.string(), labels: labelsSchema });
/** An image Hetzner offers everyone is `public`, one of the project `private`. */
const isoSchema = anythingSchema.and(z.object({ type: z.enum(["public", "private"]).nullable() }));

interface ProbedKind {
  what: string;
  path: string;
  key: string;
  query?: Record<string, string>;
  /** Kinds the pool itself makes: the only ones that may be there, with its id. */
  pool?: true;
  /** On `api.hetzner.com`, which takes the same token. */
  other?: true;
}

/**
 * Every kind of thing a project can hold that either of Hetzner's two APIs lists
 * (docs.hetzner.cloud, read on 2026-12-23). Neither lists API tokens, members or projects.
 */
const PROBED_KINDS: readonly ProbedKind[] = [
  { what: "server", path: "/servers", key: "servers", pool: true },
  { what: "primary IP", path: "/primary_ips", key: "primary_ips", pool: true },
  { what: "volume", path: "/volumes", key: "volumes" },
  { what: "network", path: "/networks", key: "networks" },
  { what: "firewall", path: "/firewalls", key: "firewalls" },
  { what: "SSH key", path: "/ssh_keys", key: "ssh_keys" },
  { what: "snapshot", path: "/images", key: "images", query: { type: "snapshot" } },
  { what: "backup", path: "/images", key: "images", query: { type: "backup" } },
  { what: "load balancer", path: "/load_balancers", key: "load_balancers" },
  { what: "floating IP", path: "/floating_ips", key: "floating_ips" },
  { what: "certificate", path: "/certificates", key: "certificates" },
  { what: "placement group", path: "/placement_groups", key: "placement_groups" },
  { what: "DNS zone", path: "/zones", key: "zones" },
  { what: "Storage Box", path: "/storage_boxes", key: "storage_boxes", other: true },
  { what: "inference token", path: "/inference_tokens", key: "inference_tokens", other: true },
];

/**
 * The servers a controller creates and deletes at Hetzner Cloud, in a project of their own
 * (`ServerPoolApi`). A server has the labels below and so does its address, which is a resource of
 * its own; its disk is part of it. Only the label with the pool's id makes them the pool's. A server
 * has IPv4 only, and no SSH key.
 */
export function hetznerServerPool(options: ServerPoolOptions): ServerPoolApi {
  const token = options.credentials[TOKEN_VAR]?.trim();
  if (token === undefined || token === "") {
    throw new OpsCrewError("CREDENTIALS_MISSING", `${TOKEN_VAR} is not set.`, { hint: TOKEN_HINT });
  }
  const { app, environment, poolId, location } = options;
  const redactor = options.redactor ?? new Redactor();
  redactor.addLiteral(token, TOKEN_VAR);
  const sleep = options.sleep ?? realSleep;

  let answeredAt: string | undefined;
  /** Hetzner's clock at its last answer. */
  const readAt = () => answeredAt;
  const fetch: FetchLike = async (input, init) => {
    const response = await (options.fetch ?? globalThis.fetch)(input, init);
    const date = Date.parse(response.headers.get("date") ?? "");
    if (!Number.isNaN(date)) answeredAt = new Date(date).toISOString();
    return response;
  };
  const clientOf = (secret: string, extra: { baseUrl?: string; tokenHint?: string } = {}) =>
    new HetznerClient({
      token: secret,
      fetch,
      sleep,
      ...(options.version !== undefined && { version: options.version }),
      now: () => (options.now?.() ?? new Date()).getTime(),
      ...extra,
    });
  const client = clientOf(token, { tokenHint: TOKEN_HINT });
  const other = clientOf(token, { baseUrl: HETZNER_OTHER_API_URL, tokenHint: TOKEN_HINT });

  // No `app` label: what looks for the app's own servers never takes one of these for them.
  const appLabels = {
    "managed-by": "opscrew",
    "opscrew-pool": app,
    "opscrew-environment": environment,
  };
  const isPools = (of: Record<string, string> | undefined) => of?.[ID_LABEL] === poolId;
  /** Whether it is of an app with this name and environment. That alone doesn't make it the pool's. */
  const hasAppLabels = (of: Record<string, string> | undefined) =>
    Object.entries(appLabels).every(([key, value]) => of?.[key] === value);
  const labelsOf = (name: string) => ({
    ...appLabels,
    [ID_LABEL]: poolId,
    "opscrew-copy": name,
  });
  const nameOf = (item: { name: string; labels: Record<string, string> }) =>
    item.labels["opscrew-copy"] ?? item.name;
  const nameAtHetzner = (name: string) => `${app}-${name}`;

  /** What has the pool's id. The label is read again here: a delete depends on it. */
  async function poolsOwn<T extends { labels: Record<string, string> }>(
    path: string,
    key: string,
    item: z.ZodType<T>,
  ): Promise<T[]> {
    const listed = await client.listWhole(path, key, item, {
      label_selector: `${ID_LABEL}=${poolId}`,
    });
    return listed.filter((one) => isPools(one.labels));
  }
  const servers = () => poolsOwn("/servers", "servers", serverSchema);
  const addresses = () => poolsOwn("/primary_ips", "primary_ips", addressSchema);

  function createdServer(server: HetznerServer): CreatedServer {
    const ipv4 = server.public_net.ipv4?.ip;
    return {
      kind: "server",
      id: String(server.id),
      name: nameOf(server),
      serverType: server.server_type.name,
      location: server.location.name,
      createdAt: new Date(server.created).toISOString(),
      ready: server.status === "running",
      ...(ipv4 !== undefined && { ipv4 }),
    };
  }

  async function resources(): Promise<PoolResource[]> {
    const listed = (await servers()).map(createdServer);
    const ips = (await addresses()).map((ip) => ({
      kind: "address" as const,
      id: String(ip.id),
      name: nameOf(ip),
    }));
    return [...listed, ...ips];
  }

  async function findServer(name: string): Promise<HetznerServer | undefined> {
    return (await servers()).find((server) => nameOf(server) === name);
  }
  async function findAddress(name: string): Promise<HetznerAddress | undefined> {
    return (await addresses()).find((ip) => nameOf(ip) === name);
  }

  /**
   * Creates something with one request. When that fails, it may have been made all the same (a lost
   * answer), or by someone else at the same time (the name is taken), so it is looked for before
   * the failure is passed on.
   */
  async function createOnce<T>(
    create: () => Promise<T>,
    find: () => Promise<T | undefined>,
  ): Promise<T> {
    try {
      return await create();
    } catch (error) {
      if (isRefused(error)) {
        const found = await find();
        if (found !== undefined) return found;
        throw error.apiCode === "uniqueness_error" ? nameTaken(error) : error;
      }
      for (let look = 0; look < LOOKS; look += 1) {
        await sleep(LOOK_DELAY_MS);
        const found = await find();
        if (found !== undefined) return found;
      }
      throw error;
    }
  }

  /** The address for a server: one left by an earlier try, or a new one. */
  async function addressFor(name: string): Promise<HetznerAddress> {
    const address =
      (await findAddress(name)) ??
      (await createOnce(
        async () =>
          (
            await client.create(
              "/primary_ips",
              {
                name: nameAtHetzner(name),
                type: "ipv4",
                location,
                labels: labelsOf(name),
                auto_delete: true,
              },
              z.object({ primary_ip: addressSchema }),
            )
          ).primary_ip,
        () => findAddress(name),
      ));
    if (address.assignee_id !== null || address.location.name !== location) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `Hetzner still has an address for ${name} that ${address.assignee_id === null ? `is in ${address.location.name}, not ${location}` : "another server uses"}.`,
        { hint: "What is left of the server before has to be deleted first." },
      );
    }
    return address;
  }

  async function create(request: CreateServerRequest): Promise<CreatedServer> {
    const { name, serverType } = request;
    const standing = await findServer(name);
    if (standing?.status === "deleting") {
      throw new OpsCrewError("PROVIDER_ERROR", `Hetzner is still deleting the server ${name}.`, {
        hint: "Try again in a minute.",
      });
    }
    if (standing !== undefined) return asAsked(standing, request);
    const address = await addressFor(name);
    // When this fails the address stays: the next create uses it, and a delete removes it.
    const server = await createOnce(
      async () =>
        (
          await client.create(
            "/servers",
            {
              name: nameAtHetzner(name),
              server_type: serverType,
              image: declaration.defaultImage,
              location,
              labels: labelsOf(name),
              user_data: request.userData,
              public_net: { enable_ipv4: true, enable_ipv6: false, ipv4: address.id },
              start_after_create: true,
            },
            z.object({ server: serverSchema }),
          )
        ).server,
      () => findServer(name),
    );
    return asAsked(server, request);
  }

  function asAsked(server: HetznerServer, { name, serverType }: CreateServerRequest) {
    const created = createdServer(server);
    if (created.serverType !== serverType || created.location !== location) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `The pool already has a server ${name} at Hetzner, a ${created.serverType} in ${created.location}, not a ${serverType} in ${location}.`,
        { hint: "It has to be deleted before one of another type or location is created." },
      );
    }
    return created;
  }

  async function deleteAll(name: string): Promise<readonly PoolResource[]> {
    const mine = async () => (await resources()).filter((resource) => resource.name === name);
    let unanswered: unknown;
    const remove = async (path: string) => {
      try {
        await client.delete(path);
      } catch (error) {
        if (!(error instanceof HetznerRequestError)) throw error;
        // No clear answer: the list below says whether it is gone.
        if (!error.refused) unanswered = error;
        else if (error.status !== 404 && !NOT_YET.includes(error.apiCode ?? "")) throw error;
      }
    };
    let left = await mine();
    const standing = left.filter((resource) => resource.kind === "server");
    for (const { id } of standing) await remove(`/servers/${id}`);
    if (standing.length > 0) left = await mine();
    if (left.length > 0 && left.every((resource) => resource.kind === "address")) {
      for (const { id } of left) await remove(`/primary_ips/${id}`);
      left = await mine();
    }
    if (left.length > 0 && unanswered !== undefined) throw unanswered;
    return left;
  }

  async function hourlyPrice(serverType: string): Promise<Money> {
    const { pricing } = await client.read("/pricing", pricingSchema);
    const netIn = (prices: z.infer<typeof hourlyPricesSchema> | undefined) =>
      prices?.find((price) => price.location === location)?.price_hourly.net;
    const server = netIn(pricing.server_types.find((type) => type.name === serverType)?.prices);
    const address = netIn(pricing.primary_ips.find((ip) => ip.type === "ipv4")?.prices);
    if (server === undefined || address === undefined || server <= 0 || address < 0) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `Hetzner has no hourly price for ${server === undefined ? serverType : "a server with an IPv4 address"} in ${location}.`,
        { hint: "It may not be offered there any more: choose another server type or location." },
      );
    }
    return { amount: Math.round((server + address) * 1e6) / 1e6, currency: pricing.currency };
  }

  /** What the token's project holds besides the pool, in words: this app's by its labels, and others. */
  async function outsidePool(): Promise<{ namesakes: string[]; others: string[] }> {
    const found = { namesakes: [] as string[], others: [] as string[] };
    const add = (what: string, item: z.infer<typeof anythingSchema>) => {
      const name = item.name || item.description;
      const text = !name ? item.id : item.id === undefined ? name : `${name} (id ${item.id})`;
      const namesake = hasAppLabels(item.labels) && !isPools(item.labels);
      found[namesake ? "namesakes" : "others"].push(`${what} ${text}`);
    };
    for (const kind of PROBED_KINDS) {
      const from = kind.other ? other : client;
      for (const item of await from.listWhole(kind.path, kind.key, anythingSchema, kind.query)) {
        if (!(kind.pool && isPools(item.labels))) add(kind.what, item);
      }
    }
    for (const iso of await client.listWhole("/isos", "isos", isoSchema)) {
      if (iso.type === "private") add("private ISO", iso);
    }
    return found;
  }

  async function probe(
    provisioning: Readonly<Record<string, string | undefined>>,
  ): Promise<PoolProbeResult> {
    const own = provisioning.HCLOUD_TOKEN?.trim() || undefined;
    if (own !== undefined) redactor.addLiteral(own, "HCLOUD_TOKEN");
    const refuse = (reason: string): PoolProbeResult => ({
      ok: false,
      reason: redactor.redact(reason),
    });
    if (own === token) {
      return refuse(
        `${TOKEN_VAR} is the token OpsCrew itself uses (HCLOUD_TOKEN). Create a separate project in the Hetzner Cloud Console for the pool alone, and a token in it.`,
      );
    }
    const { namesakes, others } = await outsidePool();
    const outside: string[] = [];
    if (others.length > 0) {
      const more = others.length - MAX_NAMED;
      outside.push(
        `The Hetzner project of ${TOKEN_VAR} holds more than the servers of this pool: ${others.slice(0, MAX_NAMED).join(", ")}${more > 0 ? ` and ${more} more` : ""}. Whoever has that token could delete them. Create a project for this pool alone, and a token in it.`,
      );
    }
    if (namesakes.length > 0) {
      outside.push(
        `The Hetzner project of ${TOKEN_VAR} has ${listText(namesakes)} with the labels of ${app} (${environment}), but without the id of this pool (${poolId}), so this pool didn't make them.`,
      );
    }
    if (outside.length > 0) return refuse(outside.join(" "));
    if (own === undefined) return { ok: true };
    const [server] = (await clientOf(own).listWhole("/servers", "servers", ownServerSchema)).filter(
      (one) => !isPools(one.labels),
    );
    // Nothing to try the token on: Hetzner itself binds each token to one project, listed above.
    if (server === undefined) return { ok: true };
    try {
      await client.read(`/servers/${server.id}`, z.unknown());
    } catch (error) {
      if (isRefused(error) && ["not_found", "forbidden"].includes(error.apiCode ?? "")) {
        return { ok: true };
      }
      throw error;
    }
    return refuse(
      `${TOKEN_VAR} can read the server ${server.name}, which is outside this pool. Create a project for this pool alone in the Hetzner Cloud Console, and a token in it.`,
    );
  }

  return {
    async list(): Promise<PoolListing> {
      answeredAt = undefined;
      const listed = await resources();
      const at = readAt();
      return { resources: listed, ...(at !== undefined && { readAt: at }) };
    },
    create,
    delete: deleteAll,
    hourlyPrice,
    probe,
  };
}

function isRefused(error: unknown): error is HetznerRequestError {
  return error instanceof HetznerRequestError && error.refused;
}

/** The name is taken in the pool's project by something without the pool's id. */
function nameTaken(error: HetznerRequestError): HetznerRequestError {
  return new HetznerRequestError("PROVIDER_ERROR", error.message, {
    hint: "The pool's Hetzner project has something of that name that isn't the pool's. Look at it in the Hetzner Cloud Console, and rename or delete it there.",
    status: error.status,
    apiCode: error.apiCode,
  });
}
