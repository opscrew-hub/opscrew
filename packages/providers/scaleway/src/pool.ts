import type {
  CreatedServer,
  CreateServerRequest,
  Money,
  PoolListing,
  PoolProbeResult,
  PoolResource,
  ServerPoolApi,
  ServerPoolOptions,
} from "@opscrew/contracts";
import {
  changedApiHint,
  createOnce,
  inBatches,
  isPoolRefusal,
  listText,
  OpsCrewError,
  OutsidePool,
  PoolClient,
  type PoolRefusalWords,
  PoolRequestError,
  Redactor,
  requireAsked,
  stillDeleting,
} from "@opscrew/core";
import { z } from "zod";
import declaration from "../declaration.json";
import { localDiskGb, zoneRates } from "./catalog";
import {
  readScalewayCredentials,
  SCALEWAY_API_URL,
  SCALEWAY_CREDENTIALS_HINT,
  SCALEWAY_ENV,
  ScalewayClient,
} from "./client";
import { roundHourlyEur, scalewayServerRateEur } from "./static-prices";

/** The variables that hold the secret key of the pool's API key, and the id of its project. */
const [SECRET_VAR = "", PROJECT_VAR = ""] = declaration.controllerToken.envVars;

const FIX =
  "Make a project for this pool alone, and an API key of an IAM application with InstancesFullAccess on that project and nothing else.";
const HINT = `${FIX} Then set ${SECRET_VAR} to the key's secret key and ${PROJECT_VAR} to the project's ID. A new policy can take a minute to work.`;

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** The most that a page of Scaleway's lists holds. */
const PAGE_SIZE = 100;

/** The tag that makes something the pool's starts so. */
const ID_TAG = "opscrew-pool-id:";
const COPY_TAG = "opscrew-copy:";

/** Scaleway's codes for a delete it refuses only until something else has finished. */
const NOT_YET = ["transient_state", "locked", "precondition_failed"];

const tagsSchema = z.array(z.string());

const serverSchema = z.object({
  id: z.string(),
  name: z.string(),
  commercial_type: z.string(),
  zone: z.string(),
  state: z.string(),
  creation_date: z.iso.datetime({ offset: true }),
  tags: tagsSchema,
  public_ips: z.array(z.object({ address: z.string().nullable(), family: z.string() })),
  volumes: z.record(z.string(), z.object({ id: z.string(), volume_type: z.string() })),
  allowed_actions: z.array(z.string()),
});
type ScalewayServer = z.infer<typeof serverSchema>;

const volumeSchema = z.object({ id: z.string(), name: z.string(), tags: tagsSchema });

const groupSchema = z.object({
  id: z.string(),
  tags: tagsSchema,
  stateful: z.boolean(),
  inbound_default_policy: z.string(),
});

const imageSchema = z.object({
  id: z.string(),
  arch: z.string(),
  compatible_commercial_types: z.array(z.string()),
});

/** What Scaleway answers instead of what was asked. What it names stands in different places. */
const errorSchema = z.object({
  type: z.string().optional(),
  message: z.string().optional(),
  details: z.unknown().optional(),
  fields: z.unknown().optional(),
  help_message: z.unknown().optional(),
});

/** A server that OpsCrew's own key sees. */
const ownServerSchema = z.object({
  id: z.string(),
  name: z.string(),
  zone: z.string(),
  project: z.string(),
  organization: z.string(),
  tags: tagsSchema,
});

/** Anything the Instance API lists, as far as the probe reads it. An address has no name. */
const instanceThingSchema = z.object({
  id: z.string(),
  name: z.string().nullish(),
  address: z.string().nullish(),
  tags: tagsSchema.nullish(),
  project: z.string().nullish(),
  server: z.object({ id: z.string() }).nullish(),
  project_default: z.boolean().nullish(),
  public: z.boolean().nullish(),
});
/** Anything of another product. A DNS zone has no id. */
const otherThingSchema = z
  .object({ id: z.string(), name: z.string().nullish(), domain: z.string(), subdomain: z.string() })
  .partial()
  .refine((thing) => thing.id !== undefined || thing.domain !== undefined, {
    message: "has neither an id nor a domain",
  });

const ZONES = [
  "fr-par-1",
  "fr-par-2",
  "fr-par-3",
  "nl-ams-1",
  "nl-ams-2",
  "nl-ams-3",
  "pl-waw-1",
  "pl-waw-2",
  "pl-waw-3",
];
const REGIONS = ["fr-par", "nl-ams", "pl-waw"];
const zonesWithout = (...missing: string[]) => ZONES.filter((zone) => !missing.includes(zone));

interface ProbedKind {
  what: string;
  /** Where it is listed, with `*` for each of `places`. */
  path: string;
  places: readonly string[];
  key: string;
  query?: Record<string, string>;
}

const instanceKind = (
  what: string,
  key: string,
  more: { pool?: true; query?: Record<string, string> } = {},
) => ({
  what,
  path: `/instance/v1/zones/*/${key}`,
  places: [...ZONES, "it-mil-1"],
  key,
  ...more,
});

const SERVERS = instanceKind("server", "servers", { pool: true });

/**
 * What InstancesFullAccess reaches, by the paths and zones of Scaleway's own SDK (`scaleway-sdk-go`,
 * read on 2026-12-24). `pool`: kinds the pool itself makes.
 */
const INSTANCE_KINDS = [
  SERVERS,
  instanceKind("volume", "volumes", { pool: true }),
  instanceKind("security group", "security_groups", { pool: true }),
  instanceKind("IP address", "ips"),
  instanceKind("snapshot", "snapshots"),
  instanceKind("image", "images", { query: { public: "false" } }),
  instanceKind("placement group", "placement_groups"),
];

/**
 * Scaleway's other products that hold data, run something or cost money, from the same SDK. A key
 * made as the guide says is refused all of them. No API lists what else a key may do.
 */
const OTHER_KINDS: readonly ProbedKind[] = [
  {
    what: "Block Storage volume",
    path: "/block/v1/zones/*/volumes",
    places: ZONES,
    key: "volumes",
  },
  {
    what: "Block Storage snapshot",
    path: "/block/v1/zones/*/snapshots",
    places: ZONES,
    key: "snapshots",
  },
  {
    what: "database",
    path: "/rdb/v1/regions/*/instances",
    places: REGIONS,
    key: "instances",
  },
  {
    what: "database backup",
    path: "/rdb/v1/regions/*/backups",
    places: REGIONS,
    key: "database_backups",
  },
  {
    what: "Redis cluster",
    path: "/redis/v1/zones/*/clusters",
    places: zonesWithout("fr-par-3", "nl-ams-3", "pl-waw-3"),
    key: "clusters",
  },
  {
    what: "MongoDB database",
    path: "/mongodb/v1/regions/*/instances",
    places: ["fr-par"],
    key: "instances",
  },
  {
    what: "serverless database",
    path: "/serverless-sqldb/v1alpha1/regions/*/databases",
    places: ["fr-par"],
    key: "databases",
  },
  {
    what: "file system",
    path: "/file/v1alpha1/regions/*/filesystems",
    places: ["fr-par"],
    key: "filesystems",
  },
  {
    what: "Kubernetes cluster",
    path: "/k8s/v1/regions/*/clusters",
    places: REGIONS,
    key: "clusters",
  },
  {
    what: "container namespace",
    path: "/containers/v1beta1/regions/*/namespaces",
    places: REGIONS,
    key: "namespaces",
  },
  {
    what: "function namespace",
    path: "/functions/v1beta1/regions/*/namespaces",
    places: REGIONS,
    key: "namespaces",
  },
  {
    what: "container registry",
    path: "/registry/v1/regions/*/namespaces",
    places: REGIONS,
    key: "namespaces",
  },
  {
    what: "bare metal server",
    path: "/baremetal/v1/zones/*/servers",
    places: zonesWithout("fr-par-3", "nl-ams-3", "pl-waw-1"),
    key: "servers",
  },
  {
    what: "load balancer",
    path: "/lb/v1/zones/*/lbs",
    places: zonesWithout("fr-par-3"),
    key: "lbs",
  },
  {
    what: "public gateway",
    path: "/vpc-gw/v2/zones/*/gateways",
    places: zonesWithout("fr-par-3"),
    key: "gateways",
  },
  {
    what: "secret",
    path: "/secret-manager/v1beta1/regions/*/secrets",
    places: REGIONS,
    key: "secrets",
  },
  {
    what: "encryption key",
    path: "/key-manager/v1alpha1/regions/*/keys",
    places: REGIONS,
    key: "keys",
  },
  { what: "DNS zone", path: "/domain/v2beta1/dns-zones", places: [""], key: "dns_zones" },
  { what: "SSH key", path: "/iam/v1alpha1/ssh-keys", places: [""], key: "ssh_keys" },
];

/** What only an owner or an administrator of the organization reads. */
const ORGANIZATION_KINDS: readonly ProbedKind[] = [
  { what: "users", key: "users" },
  { what: "applications", key: "applications" },
  { what: "groups", key: "groups" },
  { what: "policies", key: "policies" },
  { what: "API keys", key: "api_keys" },
].map((kind) => ({
  ...kind,
  path: `/iam/v1alpha1/${kind.key.replace("_", "-")}`,
  places: [""],
}));

/**
 * The servers a controller creates and deletes at Scaleway, in a project of their own
 * (`ServerPoolApi`). Everything has the tags below. Only the one with the pool's id makes it the
 * pool's.
 *
 * - A server's disk is a local volume that goes with it, and outlives only a server that never ran.
 *   Its address is a dynamic one, which it has while it runs.
 * - Names aren't unique at Scaleway. A server is made stopped, and is started only after another look
 *   at the list, so one that turns up late never runs beside another of its name.
 * - The pool's own security group lets nothing in. It costs nothing, and goes with the last server.
 */
export function scalewayServerPool(options: ServerPoolOptions): ServerPoolApi {
  const secretKey = options.credentials[SECRET_VAR]?.trim() ?? "";
  const projectId = options.credentials[PROJECT_VAR]?.trim() ?? "";
  if (secretKey === "" || projectId === "") {
    throw new OpsCrewError(
      "CREDENTIALS_MISSING",
      `${secretKey === "" ? SECRET_VAR : PROJECT_VAR} is not set.`,
      { hint: HINT },
    );
  }
  const redactor = options.redactor ?? new Redactor();
  redactor.addLiteral(secretKey, SECRET_VAR);
  if (!UUID.test(projectId) || projectId === secretKey) {
    // Both look alike, so what stands there may be a secret: it isn't repeated.
    throw new OpsCrewError("INVALID_INPUT", `${PROJECT_VAR} isn't the ID of a Scaleway project.`, {
      hint: HINT,
    });
  }
  const { app, environment, poolId, location } = options;

  const deps = {
    ...(options.fetch !== undefined && { fetch: options.fetch }),
    ...(options.sleep !== undefined && { sleep: options.sleep }),
  };
  const clientOf = (key: string, credentialHint: string) =>
    new PoolClient({
      provider: "Scaleway",
      baseUrl: SCALEWAY_API_URL,
      headers: () => ({ "X-Auth-Token": key }),
      credentialHint,
      statusPage: "https://status.scaleway.com",
      redactor,
      readError,
      ...deps,
      ...(options.now !== undefined && { now: options.now }),
      ...(options.version !== undefined && { version: options.version }),
    });
  const client = clientOf(secretKey, HINT);
  /** Types and prices, which Scaleway shows to everyone. */
  const shop = new ScalewayClient({ ...deps, redactor });

  const zone = `/instance/v1/zones/${location}`;
  // No `opscrew-app` tag: what looks for the app's own servers never takes one of these for them.
  const appTags = [
    "managed-by:opscrew",
    `opscrew-pool:${app}`,
    `opscrew-environment:${environment}`,
  ];
  const idTag = `${ID_TAG}${poolId}`;
  const isPools = (tags: readonly string[] | null | undefined) => tags?.includes(idTag) === true;
  /** Whether it is of an app with this name and environment. That alone doesn't make it the pool's. */
  const isNamesake = (tags: readonly string[] | null | undefined) =>
    !isPools(tags) && appTags.every((tag) => tags?.includes(tag));
  const tagsOf = (name: string) => [...appTags, idTag, `${COPY_TAG}${name}`];
  const nameOf = (item: { name: string; tags: readonly string[] }) =>
    item.tags.find((tag) => tag.startsWith(COPY_TAG))?.slice(COPY_TAG.length) ?? item.name;

  /** What has the pool's id. The tag is read again here: a delete depends on it. */
  async function poolsOwn<T extends { tags: string[] }>(
    key: string,
    item: z.ZodType<T>,
  ): Promise<T[]> {
    const query = { project: projectId, tags: idTag };
    return (await listWhole(client, `${zone}/${key}`, key, item, query)).filter((one) =>
      isPools(one.tags),
    );
  }
  const servers = () => poolsOwn("servers", serverSchema);
  /** The servers of a name, the one that counts first: one that was started, then the oldest. */
  async function serversOf(name: string): Promise<ScalewayServer[]> {
    const rank = (server: ScalewayServer) =>
      `${server.state === "stopped" ? 1 : 0} ${new Date(server.creation_date).toISOString()} ${server.id}`;
    return (await servers())
      .filter((server) => nameOf(server) === name)
      .sort((a, b) => (rank(a) < rank(b) ? -1 : 1));
  }

  function createdServer(server: ScalewayServer): CreatedServer {
    const ipv4 = server.public_ips.find((ip) => ip.family === "inet")?.address ?? undefined;
    return {
      kind: "server",
      id: server.id,
      name: nameOf(server),
      serverType: server.commercial_type,
      location: server.zone,
      createdAt: new Date(server.creation_date).toISOString(),
      ready: server.state === "running",
      ...(ipv4 !== undefined && { ipv4 }),
    };
  }

  async function resources(): Promise<PoolResource[]> {
    const listed = (await servers()).map(createdServer);
    const disks = (await poolsOwn("volumes", volumeSchema)).map((volume) => ({
      kind: "disk" as const,
      id: volume.id,
      name: nameOf(volume),
    }));
    return [...listed, ...disks];
  }

  const disksOf = (server: ScalewayServer) =>
    Object.values(server.volumes).filter((volume) => volume.volume_type === "l_ssd");

  /** Tags a server's disk as the server is, so that it is the pool's without the server too. */
  async function tagDisks(server: ScalewayServer): Promise<void> {
    for (const { id } of disksOf(server)) {
      const body = { tags: tagsOf(nameOf(server)) };
      await client.send("PATCH", `${zone}/volumes/${id}`, z.unknown(), { body });
    }
  }

  /** Deletes a server that never ran, and the disk that Scaleway keeps then. */
  async function discard(server: ScalewayServer): Promise<void> {
    await tagDisks(server);
    await client.send("DELETE", `${zone}/servers/${server.id}`, z.unknown());
    for (const { id } of disksOf(server)) {
      await client.send("DELETE", `${zone}/volumes/${id}`, z.unknown());
    }
  }

  const act = (server: ScalewayServer, action: "poweron" | "terminate") =>
    client.send("POST", `${zone}/servers/${server.id}/action`, z.unknown(), { body: { action } });

  /** The group that lets no new connection in, on every server of the pool. */
  async function securityGroup(): Promise<string> {
    const find = async () => (await poolsOwn("security_groups", groupSchema))[0];
    const group =
      (await find()) ??
      (await createOnce({
        create: async () =>
          (
            await client.send(
              "POST",
              `${zone}/security_groups`,
              z.object({ security_group: groupSchema }),
              {
                body: {
                  name: `${app}-${environment}-pool`,
                  description: "Servers that OpsCrew makes on demand: nothing gets in",
                  project: projectId,
                  tags: [...appTags, idTag],
                  stateful: true,
                  inbound_default_policy: "drop",
                  outbound_default_policy: "accept",
                  enable_default_security: false,
                  project_default: false,
                },
              },
            )
          ).data.security_group,
        find,
        sleep: options.sleep,
      }));
    if (!group.stateful || group.inbound_default_policy !== "drop") {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `The security group of the servers on demand at Scaleway (id ${group.id}) was changed: it doesn't refuse new connections any more.`,
        {
          hint: "Make it stateful with the inbound default policy drop in Scaleway's console, or delete it there: OpsCrew makes a new one.",
        },
      );
    }
    return group.id;
  }

  /** Ubuntu's image with a local root disk, which Scaleway names by its label only in a list. */
  async function imageFor(serverType: string): Promise<string> {
    const images = await listWhole(
      client,
      "/marketplace/v2/local-images",
      "local_images",
      imageSchema,
      { image_label: declaration.defaultImage, zone: location, type: "instance_local" },
    );
    const image = images.find(
      (one) => one.arch === "x86_64" && one.compatible_commercial_types.includes(serverType),
    );
    if (image === undefined) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `Scaleway has no ${declaration.defaultImage} image for ${serverType} in ${location}.`,
        { hint: "It may not be offered there any more: choose another server type or location." },
      );
    }
    return image.id;
  }

  /** Makes a server, which doesn't run yet. */
  async function order({ name, serverType }: CreateServerRequest): Promise<ScalewayServer> {
    const size = (await shop.listProductServers(location))?.[serverType]?.volumes_constraint
      ?.max_size;
    if (!size) throw notOffered(serverType);
    const image = await imageFor(serverType);
    const group = await securityGroup();
    return createOnce({
      create: async () =>
        (
          await client.send("POST", `${zone}/servers`, z.object({ server: serverSchema }), {
            body: {
              name: `${app}-${name}`,
              commercial_type: serverType,
              image,
              project: projectId,
              tags: tagsOf(name),
              security_group: group,
              dynamic_ip_required: true,
              volumes: { "0": { boot: false, size, volume_type: "l_ssd" } },
            },
          })
        ).data.server,
      find: async () => (await serversOf(name))[0],
      sleep: options.sleep,
    });
  }

  function notOffered(serverType: string): OpsCrewError {
    return new OpsCrewError(
      "PROVIDER_ERROR",
      `Scaleway has no hourly price for ${serverType} in ${location}, or doesn't offer it there.`,
      { hint: "It may not be offered there any more: choose another server type or location." },
    );
  }

  async function create(request: CreateServerRequest): Promise<CreatedServer> {
    const { name } = request;
    const asAsked = (server: ScalewayServer) => {
      if (server.state === "stopping") throw stillDeleting("Scaleway", name);
      return requireAsked("Scaleway", createdServer(server), request, location);
    };
    const [standing] = await serversOf(name);
    const server = standing ?? (await order(request));
    const made = asAsked(server);
    if (server.state !== "stopped") return made;
    await tagDisks(server);
    // Scaleway takes the first boot in a call of its own, and only before the first start.
    await client.send("PATCH", `${zone}/servers/${server.id}/user_data/cloud-init`, z.unknown(), {
      text: request.userData,
    });
    // Another create of this name, whose answer was lost, may have been late on the list.
    const others = (await serversOf(name)).filter(({ id }) => id !== server.id);
    const started = others.find(({ state }) => state !== "stopped");
    const extras = others.filter(({ state }) => state === "stopped");
    if (started !== undefined) extras.push(server);
    for (const extra of extras) await discard(extra);
    if (started !== undefined) return asAsked(started);
    await start(server);
    return { ...made, ready: false };
  }

  async function start(server: ScalewayServer): Promise<void> {
    try {
      await act(server, "poweron");
    } catch (error) {
      // It may have started all the same.
      const now = await client
        .read(`${zone}/servers/${server.id}`, z.object({ server: serverSchema }))
        .catch(() => undefined);
      if (now !== undefined && now.server.state !== "stopped") return;
      // Refused, such as when the type is out of stock: a server that can't run keeps no slot. When
      // this fails too, the list shows it, and it is deleted as one that was never ready.
      if (isPoolRefusal(error)) await discard(server).catch(() => undefined);
      throw error;
    }
  }

  async function deleteAll(name: string): Promise<readonly PoolResource[]> {
    let refusal: PoolRequestError | undefined;
    let unanswered: PoolRequestError | undefined;
    const attempt = async (change: () => Promise<unknown>) => {
      try {
        await change();
      } catch (error) {
        if (!(error instanceof PoolRequestError)) throw error;
        // No clear answer: the list below says whether it is gone.
        if (!error.refused) unanswered ??= error;
        else if (error.status !== 404 && !NOT_YET.includes(error.apiCode ?? "")) refusal ??= error;
      }
    };
    const mine = async () => (await resources()).filter((resource) => resource.name === name);

    const standing = await serversOf(name);
    for (const server of standing) {
      if (server.state === "stopped") {
        // Its disk outlives it, so that has the tags first.
        await attempt(async () => {
          await tagDisks(server);
          await client.send("DELETE", `${zone}/servers/${server.id}`, z.unknown());
        });
      } else if (server.allowed_actions.includes("terminate")) {
        await attempt(() => act(server, "terminate"));
      }
    }
    let left = await mine();
    if (left.length > 0 && left.every((resource) => resource.kind === "disk")) {
      for (const { id } of left) {
        await attempt(() => client.send("DELETE", `${zone}/volumes/${id}`, z.unknown()));
      }
      left = await mine();
    }
    if (left.length > 0) {
      const problem = refusal ?? unanswered;
      if (problem !== undefined) throw problem;
      return left;
    }
    await dropSecurityGroup();
    return [];
  }

  /** Deletes the pool's security group with its last server. It is free, so it may stay as well. */
  async function dropSecurityGroup(): Promise<void> {
    try {
      if ((await resources()).length > 0) return;
      for (const { id } of await poolsOwn("security_groups", groupSchema)) {
        await client.send("DELETE", `${zone}/security_groups/${id}`, z.unknown());
      }
    } catch (error) {
      if (!(error instanceof PoolRequestError)) throw error;
    }
  }

  async function hourlyPrice(serverType: string): Promise<Money> {
    const [types, products] = await Promise.all([
      shop.listProductServers(location),
      shop.listPublicCatalogProducts(location),
    ]);
    const diskGb = localDiskGb(types?.[serverType]);
    const rates = zoneRates(products, location);
    const compute = rates.compute.get(serverType);
    if (diskGb === 0 || !compute || !rates.diskGb || !rates.ipv4) throw notOffered(serverType);
    const { hourly } = scalewayServerRateEur(compute, diskGb, rates.diskGb);
    return { amount: roundHourlyEur(hourly + rates.ipv4), currency: "EUR" };
  }

  /**
   * What the pool's key lists of `kind`, with `filter`, everywhere. Nothing when Scaleway refuses the
   * key: rights are given for a project, never for a zone or a region, so one answer says it for all.
   */
  async function reached<T>(
    kind: ProbedKind,
    item: z.ZodType<T>,
    filter: Record<string, string> = {},
  ): Promise<T[]> {
    try {
      return await listEverywhere(client, kind, item, filter);
    } catch (error) {
      if (isDenied(error)) return [];
      throw error;
    }
  }

  /** The servers outside the pool that OpsCrew's own key sees: in every project, or else in its own. */
  async function outsideServers(key: string, project: string) {
    const own = clientOf(key, SCALEWAY_CREDENTIALS_HINT);
    const all = (filter: Record<string, string> = {}) =>
      listEverywhere(own, SERVERS, ownServerSchema, filter);
    const listed = await all().catch((error: unknown) => {
      if (isDenied(error)) return all({ project });
      throw error;
    });
    return listed.filter((server) => !isPools(server.tags));
  }

  async function probe(
    provisioning: Readonly<Record<string, string | undefined>>,
  ): Promise<PoolProbeResult> {
    const own = readScalewayCredentials(provisioning);
    if (own === undefined) {
      throw new OpsCrewError(
        "CREDENTIALS_MISSING",
        `OpsCrew's own Scaleway key isn't set, so it can't show that ${SECRET_VAR} is refused what is outside the pool.`,
        { hint: SCALEWAY_CREDENTIALS_HINT },
      );
    }
    redactor.addLiteral(own.secretKey, SCALEWAY_ENV.secretKey);
    const refuse = (reason: string): PoolProbeResult => ({
      ok: false,
      reason: redactor.redact(reason),
    });
    if (own.secretKey === secretKey) {
      return refuse(
        `${SECRET_VAR} is the key OpsCrew itself uses (${SCALEWAY_ENV.secretKey}). ${FIX}`,
      );
    }
    if (own.projectId === projectId) {
      return refuse(
        `${PROJECT_VAR} is the project OpsCrew itself uses (${SCALEWAY_ENV.projectId}). ${FIX}`,
      );
    }
    // The key has to reach the pool itself: a key without any rights is refused everything too.
    const mine = new Set((await servers()).map((server) => server.id));
    const outside = await outsideServers(own.secretKey, own.projectId);

    const found = new OutsidePool();
    // Without a project, Scaleway may refuse the list to a key that reaches some of them, so each
    // project that is known is asked for as well.
    const projects = [
      undefined,
      ...new Set([projectId, own.projectId, ...outside.map((server) => server.project)]),
    ];
    const looks = projects.flatMap((project) => [
      ...INSTANCE_KINDS.map((kind) => async () => {
        const filter = project === undefined ? undefined : { project };
        for (const thing of await reached(kind, instanceThingSchema, filter)) {
          const pools =
            (kind.pool === true && isPools(thing.tags)) ||
            // A disk or a dynamic address of the pool's server, and the group Scaleway itself makes.
            mine.has(thing.server?.id ?? "") ||
            (thing.project_default === true && thing.project === projectId) ||
            thing.public === true;
          if (pools) continue;
          const name = thing.name || thing.address;
          found.add({ what: kind.what, id: thing.id, name }, isNamesake(thing.tags));
        }
      }),
      ...OTHER_KINDS.map((kind) => async () => {
        const filter = project === undefined ? undefined : { project_id: project };
        for (const { id, name, domain, subdomain } of await reached(
          kind,
          otherThingSchema,
          filter,
        )) {
          const dnsZone = [subdomain, domain].filter(Boolean).join(".");
          found.add({ what: kind.what, id, name: name || dnsZone });
        }
      }),
    ]);
    await inBatches(looks, 4, (look) => look());

    // One server of each project. All of it is refused, or the key reaches more than the pool.
    for (const server of new Map(outside.map((one) => [one.project, one])).values()) {
      try {
        await client.read(`/instance/v1/zones/${server.zone}/servers/${server.id}`, z.unknown());
      } catch (error) {
        if (isHidden(error)) continue;
        throw error;
      }
      found.add({ what: "server", id: server.id, name: server.name }, isNamesake(server.tags));
    }

    const reasons: string[] = [];
    const manages = await organizationKinds(outside.map((server) => server.organization));
    if (manages.length > 0) {
      reasons.push(
        `${SECRET_VAR} can read the ${listText(manages)} of the Scaleway organization, as an owner's or an administrator's key can. ${FIX}`,
      );
    }
    const more = found.reason({
      token: SECRET_VAR,
      app,
      environment,
      poolId,
      marks: "tags",
      fix: FIX,
    });
    if (more !== undefined) reasons.push(more);
    if (reasons.length > 0) return refuse(reasons.join(" "));
    if (outside.length === 0) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `OpsCrew's own Scaleway key sees no server outside this pool, so nothing can show that ${SECRET_VAR} is refused there.`,
        {
          hint: `Servers on demand at Scaleway need a server of yours there in another project, such as the one app runs on. If there is one, set ${SCALEWAY_ENV.projectId} to its project.`,
        },
      );
    }
    return { ok: true };
  }

  /** What of the organizations' own the pool's key reads: nothing, unless it administers one. */
  async function organizationKinds(known: readonly string[]): Promise<string[]> {
    const organizations = new Set(known);
    try {
      const project = await client.read(
        `/account/v3/projects/${projectId}`,
        z.object({ organization_id: z.string() }),
      );
      organizations.add(project.organization_id);
    } catch (error) {
      if (!isHidden(error)) throw error;
    }
    const read = new Set<string>();
    for (const organization_id of organizations) {
      for (const kind of ORGANIZATION_KINDS) {
        if ((await reached(kind, z.unknown(), { organization_id })).length > 0) read.add(kind.what);
      }
    }
    return [...read];
  }

  return {
    async list(): Promise<PoolListing> {
      client.answeredAt = undefined;
      const listed = await resources();
      const readAt = client.answeredAt as string | undefined;
      return { resources: listed, ...(readAt !== undefined && { readAt }) };
    },
    create,
    delete: deleteAll,
    hourlyPrice,
    probe,
  };
}

/**
 * Every page of a list. Scaleway says how many there are in all, in a header (the Instance API) or in
 * the body, so a list that changes while it is read, or that isn't whole, is an error.
 */
async function listWhole<T>(
  client: PoolClient,
  path: string,
  key: string,
  item: z.ZodType<T>,
  query: Record<string, string> = {},
): Promise<T[]> {
  const size = path.startsWith("/instance/") ? "per_page" : "page_size";
  const schema = z.object({ [key]: z.array(item), total_count: z.number().int().optional() });
  const out: T[] = [];
  let first: number | undefined;
  for (let page = 1; ; page += 1) {
    const { data, headers } = await client.send("GET", path, schema, {
      query: { ...query, page: String(page), [size]: String(PAGE_SIZE) },
    });
    const items = data[key] as T[];
    const header = headers.get("x-total-count");
    const total = header === null ? (data.total_count as number | undefined) : Number(header);
    out.push(...items);
    if (total === undefined || Number.isNaN(total)) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `Scaleway didn't say how many entries GET ${path} has, so the list may not be whole.`,
        { hint: changedApiHint("Scaleway") },
      );
    }
    first ??= total;
    if (total !== first || out.length > total || (items.length === 0 && out.length < total)) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `Scaleway's list GET ${path} changed while it was read: ${out.length} of ${total} entries came.`,
        { hint: "Try again in a minute." },
      );
    }
    if (out.length === total) return out;
  }
}

/** A kind of thing in each of its zones or regions, the first one alone: it may be refused. */
async function listEverywhere<T>(
  client: PoolClient,
  { path, places, key, query }: ProbedKind,
  item: z.ZodType<T>,
  filter: Record<string, string>,
): Promise<T[]> {
  const look = (place: string) =>
    listWhole(client, path.replace("*", place), key, item, { ...query, ...filter });
  const [first = "", ...others] = places;
  return [...(await look(first)), ...(await inBatches(others, 4, look)).flat()];
}

/** The key has no right to it. Scaleway answers nothing else for that. */
function isDenied(error: unknown): boolean {
  return isPoolRefusal(error) && error.status === 403 && error.apiCode === "permissions_denied";
}

/** The key has no right to it, or is told that it doesn't exist. */
function isHidden(error: unknown): boolean {
  return (
    isDenied(error) ||
    (isPoolRefusal(error) &&
      error.status === 404 &&
      ["not_found", "unknown_resource"].includes(error.apiCode ?? ""))
  );
}

/** What to do about a refusal that isn't about the key. */
const HINTS: Record<string, string> = {
  quotas_exceeded:
    "Ask Scaleway for a higher quota in its console, or delete servers there that you don't need.",
  out_of_stock:
    "Scaleway has none left there now. If this lasts, choose another server type or location.",
};

/** Scaleway's code and words, with what it names: the right that is missing, the field, the quota. */
function readError(body: unknown): PoolRefusalWords {
  const parsed = errorSchema.safeParse(body);
  if (!parsed.success) return {};
  const { type, message = type, details, fields, help_message } = parsed.data;
  const named = wordsIn(details ?? fields ?? help_message);
  return {
    code: type,
    message: named.length === 0 ? message : `${message} (${named.join(", ")})`,
    hint: HINTS[type ?? ""],
  };
}

function wordsIn(value: unknown): string[] {
  if (typeof value === "string") return value === "" ? [] : [value];
  if (typeof value === "number") return [String(value)];
  if (typeof value !== "object" || value === null) return [];
  return Object.values(value).flatMap(wordsIn);
}
