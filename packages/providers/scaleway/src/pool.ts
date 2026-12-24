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
  DeleteSteps,
  fewText,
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

/** A rule of a security group. */
const ruleSchema = z.object({ direction: z.string(), action: z.string() });

/** Where Scaleway has Instances. */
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
  "it-mil-1",
];

/** A list of the Instance API. Its path has a `*` for the zone. */
interface InstanceKind {
  what: string;
  path: string;
  key: string;
  /** The pool makes such things itself. */
  pool?: true;
  query?: Record<string, string>;
}
const instanceKind = (
  what: string,
  key: string,
  more: Pick<InstanceKind, "pool" | "query"> = {},
): InstanceKind => ({ what, path: `/instance/v1/zones/*/${key}`, key, ...more });

const SERVERS = instanceKind("server", "servers", { pool: true });

/**
 * What InstancesFullAccess reaches, by the paths and zones of Scaleway's own SDK (`scaleway-sdk-go`,
 * read on 2026-12-24).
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
 * One list of each other product that Scaleway's documentation has a permission set for that is given
 * on a project (read on 2026-12-24), with its path in the same SDK. A key made as the guide says is
 * refused all of them. A permission set is for every zone and region, so one place says enough, unless
 * the policy has a condition, which no answer shows. Object Storage isn't among them: it takes signed
 * requests of its own.
 */
const PRODUCTS: readonly { what: string; path: string; needsProject?: true }[] = [
  { what: "Block Storage volumes", path: "/block/v1/zones/fr-par-1/volumes" },
  { what: "file systems", path: "/file/v1alpha1/regions/fr-par/filesystems" },
  { what: "container registries", path: "/registry/v1/regions/fr-par/namespaces" },
  { what: "databases", path: "/rdb/v1/regions/fr-par/instances" },
  {
    what: "serverless databases",
    path: "/serverless-sqldb/v1alpha1/regions/fr-par/databases",
    needsProject: true,
  },
  { what: "Redis clusters", path: "/redis/v1/zones/fr-par-1/clusters" },
  { what: "MongoDB databases", path: "/mongodb/v1/regions/fr-par/instances" },
  { what: "OpenSearch databases", path: "/searchdb/v1alpha1/regions/fr-par/deployments" },
  { what: "data warehouses", path: "/datawarehouse/v1beta1/regions/fr-par/deployments" },
  { what: "data labs", path: "/datalab/v1beta1/regions/fr-par/datalabs" },
  { what: "Kafka clusters", path: "/kafka/v1alpha1/regions/fr-par/clusters" },
  { what: "message queues", path: "/mnq/v1beta1/regions/fr-par/nats-accounts" },
  { what: "IoT hubs", path: "/iot/v1/regions/fr-par/hubs" },
  {
    what: "autoscaling groups",
    path: "/autoscaling/v1alpha2/zones/fr-par-1/groups",
    needsProject: true,
  },
  { what: "Kubernetes clusters", path: "/k8s/v1/regions/fr-par/clusters" },
  { what: "serverless containers", path: "/containers/v1/regions/fr-par/namespaces" },
  { what: "serverless functions", path: "/functions/v1beta1/regions/fr-par/namespaces" },
  { what: "serverless jobs", path: "/serverless-jobs/v1alpha2/regions/fr-par/job-definitions" },
  { what: "AI model deployments", path: "/inference/v1/regions/fr-par/deployments" },
  { what: "quantum sessions", path: "/qaas/v1alpha1/sessions", needsProject: true },
  { what: "Elastic Metal servers", path: "/baremetal/v1/zones/fr-par-1/servers" },
  { what: "Apple silicon servers", path: "/apple-silicon/v1alpha1/zones/fr-par-3/servers" },
  { what: "Dedibox servers", path: "/dedibox/v1/zones/fr-par-1/servers" },
  { what: "VPCs", path: "/vpc/v2/regions/fr-par/vpcs" },
  { what: "private networks", path: "/vpc/v2/regions/fr-par/private-networks" },
  { what: "IPAM addresses", path: "/ipam/v1/regions/fr-par/ips" },
  { what: "public gateways", path: "/vpc-gw/v2/zones/fr-par-1/gateways" },
  { what: "InterLinks", path: "/interlink/v1beta1/regions/fr-par/links" },
  { what: "VPN gateways", path: "/s2s-vpn/v1alpha1/regions/fr-par/vpn-gateways" },
  { what: "load balancers", path: "/lb/v1/zones/fr-par-1/lbs" },
  { what: "Edge Services", path: "/edge-services/v1beta1/pipelines" },
  { what: "DNS zones", path: "/domain/v2beta1/dns-zones" },
  { what: "web hosting", path: "/webhosting/v1/regions/fr-par/hostings" },
  { what: "email domains", path: "/transactional-email/v1alpha1/regions/fr-par/domains" },
  { what: "sent emails", path: "/transactional-email/v1alpha1/regions/fr-par/emails" },
  { what: "mailboxes", path: "/mailbox/v1alpha1/mailboxes" },
  {
    what: "Cockpit's metrics and logs",
    path: "/cockpit/v1/regions/fr-par/data-sources",
    needsProject: true,
  },
  { what: "secrets", path: "/secret-manager/v1beta1/regions/fr-par/secrets" },
  { what: "encryption keys", path: "/key-manager/v1alpha1/regions/fr-par/keys" },
  { what: "SSH keys", path: "/iam/v1alpha1/ssh-keys" },
];
/** How many of them a reason names. */
const MAX_PRODUCTS = 10;

/**
 * What only an owner or an administrator of the organization reads, or a key with a permission set of
 * the organization's own, such as BillingReadOnly or AuditTrailReadOnly.
 */
const ORGANIZATION_KINDS = [
  { what: "users", path: "/iam/v1alpha1/users" },
  { what: "applications", path: "/iam/v1alpha1/applications" },
  { what: "groups", path: "/iam/v1alpha1/groups" },
  { what: "policies", path: "/iam/v1alpha1/policies" },
  { what: "API keys", path: "/iam/v1alpha1/api-keys" },
  { what: "billing", path: "/billing/v2beta1/consumptions" },
  { what: "audit trail", path: "/audit-trail/v1alpha1/regions/fr-par/events" },
];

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

  /** Changes something that may be gone already, which is as good. */
  async function ifThere(method: "PATCH" | "DELETE", path: string, body?: unknown): Promise<void> {
    try {
      await client.send(method, `${zone}/${path}`, z.unknown(), body === undefined ? {} : { body });
    } catch (error) {
      if (!isPoolRefusal(error) || error.status !== 404) throw error;
    }
  }

  /** Tags a server's disk as the server is, so that it is the pool's without the server too. */
  async function tagDisks(server: ScalewayServer): Promise<void> {
    const tags = tagsOf(nameOf(server));
    for (const { id } of disksOf(server)) await ifThere("PATCH", `volumes/${id}`, { tags });
  }

  /** Deletes a stopped server, and the disk that Scaleway keeps then. The disk has the tags first. */
  async function discard(server: ScalewayServer): Promise<void> {
    await tagDisks(server);
    await ifThere("DELETE", `servers/${server.id}`);
    for (const { id } of disksOf(server)) await ifThere("DELETE", `volumes/${id}`);
  }

  const act = (server: ScalewayServer, action: "poweron" | "poweroff" | "terminate") =>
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
    const rules = await listWhole(
      client,
      `${zone}/security_groups/${group.id}/rules`,
      "rules",
      ruleSchema,
    );
    if (
      !group.stateful ||
      group.inbound_default_policy !== "drop" ||
      rules.some(({ direction, action }) => direction !== "outbound" && action !== "drop")
    ) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `The security group of the servers on demand at Scaleway (id ${group.id}) was changed: it doesn't refuse new connections any more.`,
        {
          hint: "In Scaleway's console, make it stateful with the inbound default policy drop and remove its inbound rules, or delete it: OpsCrew makes a new one.",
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
    const steps = new DeleteSteps(NOT_YET);
    const mine = async () => (await resources()).filter((resource) => resource.name === name);

    const standing = await serversOf(name);
    for (const server of standing) {
      const { state, allowed_actions } = server;
      if (state === "stopped") await steps.run(() => discard(server));
      else if (allowed_actions.includes("terminate")) {
        await steps.run(() => act(server, "terminate"));
      } else if (allowed_actions.includes("poweroff")) {
        // Such as one that was stopped in place. The next delete finds it stopped.
        await steps.run(() => act(server, "poweroff"));
      }
      // One that takes neither starts, stops or is locked. It stays on the list, for the next delete.
    }
    let left = await mine();
    if (left.length > 0 && left.every((resource) => resource.kind === "disk")) {
      for (const { id } of left) {
        await steps.run(() => client.send("DELETE", `${zone}/volumes/${id}`, z.unknown()));
      }
      left = await mine();
    }
    if (left.length > 0) {
      if (steps.problem !== undefined) throw steps.problem;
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
   * Whether Scaleway lets the pool's key ask for `path`: also when nothing is there, since the key
   * keeps its rights when something is made later. Any answer that says neither is an error, such as for
   * a product that Scaleway closed.
   */
  async function isAllowed(
    what: string,
    path: string,
    query: Record<string, string> = {},
  ): Promise<boolean> {
    try {
      await client.read(path, z.unknown(), query);
      return true;
    } catch (error) {
      if (isDenied(error)) return false;
      if (!(error instanceof PoolRequestError)) throw error;
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `OpsCrew couldn't check whether ${SECRET_VAR} has a right to ${what}: ${error.message}`,
        {
          hint: "Nothing was installed or changed. Try again later. If it still says this, update OpsCrew, and report it to OpsCrew when that doesn't help either.",
          cause: error,
        },
      );
    }
  }

  /** The servers outside the pool that OpsCrew's own key sees: in every project, or else in its own. */
  async function outsideServers(own: PoolClient, project: string) {
    const listed =
      (await listEverywhere(own, SERVERS, ownServerSchema, {})) ??
      (await listEverywhere(own, SERVERS, ownServerSchema, { project }));
    if (listed === undefined) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        "Scaleway refuses OpsCrew's own Scaleway key the list of servers in its project.",
        { hint: SCALEWAY_CREDENTIALS_HINT },
      );
    }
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
    const ownClient = clientOf(own.secretKey, SCALEWAY_CREDENTIALS_HINT);
    const outside = await outsideServers(ownClient, own.projectId);

    const found = new OutsidePool();
    const products = new Set<string>();
    // Without a project, Scaleway may refuse the list to a key that reaches some of them, so each
    // project that is known is asked for as well.
    const projects = [
      undefined,
      ...new Set([projectId, own.projectId, ...outside.map((server) => server.project)]),
    ];
    const looks = projects.flatMap((project) => [
      ...INSTANCE_KINDS.map((kind) => async () => {
        const filter: Record<string, string> = project === undefined ? {} : { project };
        const things = await listEverywhere(client, kind, instanceThingSchema, filter);
        for (const thing of things ?? []) {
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
      ...PRODUCTS.map(({ what, path, needsProject }) => async () => {
        if (project === undefined && needsProject) return;
        const query: Record<string, string> = project ? { project_id: project } : {};
        if (await isAllowed(what, path, query)) products.add(what);
      }),
    ]);
    await inBatches(looks, 4, (look) => look());

    // One server of each project. All of it is refused, or the key reaches more than the pool.
    const tried = new Set<string>();
    for (const { id, name, project, tags, zone } of outside) {
      if (tried.has(project)) continue;
      const path = `/instance/v1/zones/${zone}/servers/${id}`;
      const read = await reads(client, path);
      if (read) found.add({ what: "server", id, name }, isNamesake(tags));
      // The list may still have a server that is gone, and that one is refused to everybody.
      if (read || (await reads(ownClient, path))) tried.add(project);
    }

    const reasons: string[] = [];
    const manages = await organizationKinds(outside.map((server) => server.organization));
    if (manages.length > 0) {
      reasons.push(
        `${SECRET_VAR} can read the ${listText(manages)} of the Scaleway organization, which a key for this pool has no right to. ${FIX}`,
      );
    }
    if (products.size > 0) {
      const named = PRODUCTS.map(({ what }) => what).filter((what) => products.has(what));
      reasons.push(
        `Scaleway lets ${SECRET_VAR} list ${fewText(named, MAX_PRODUCTS)}, which a key for this pool has no right to. ${FIX}`,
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
    if (tried.size === 0) {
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

  /** Whether a key gets an answer to `path`, rather than that it may not or that there is none. */
  async function reads(one: PoolClient, path: string): Promise<boolean> {
    try {
      await one.read(path, z.unknown());
      return true;
    } catch (error) {
      if (isHidden(error)) return false;
      throw error;
    }
  }

  /** What of the organizations' own the pool's key reads: nothing, unless it administers one. */
  async function organizationKinds(known: readonly string[]): Promise<string[]> {
    const read = new Set<string>();
    for (const organization_id of new Set(known)) {
      for (const { what, path } of ORGANIZATION_KINDS) {
        if (await isAllowed(what, path, { organization_id })) read.add(what);
      }
    }
    if (await isAllowed("projects", `/account/v3/projects/${projectId}`)) read.add("projects");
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

/** What there is of `kind` in every zone; undefined when Scaleway refuses the key in all of them. */
async function listEverywhere<T>(
  client: PoolClient,
  { path, key, query }: InstanceKind,
  item: z.ZodType<T>,
  filter: Record<string, string>,
): Promise<T[] | undefined> {
  const lists = await inBatches(ZONES, 4, async (zone) => {
    try {
      return await listWhole(client, path.replace("*", zone), key, item, { ...query, ...filter });
    } catch (error) {
      if (isDenied(error)) return undefined;
      throw error;
    }
  });
  const denied = lists.filter((list) => list === undefined).length;
  if (denied === lists.length) return undefined;
  if (denied > 0) {
    throw new OpsCrewError(
      "PROVIDER_ERROR",
      `Scaleway answers GET ${path} in some zones and refuses it in others, so it doesn't show what the key reaches.`,
      {
        hint: "A new policy can take a minute to work: try again then. If this stays, remove the condition from the key's policy.",
      },
    );
  }
  return lists.flatMap((list) => list ?? []);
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
