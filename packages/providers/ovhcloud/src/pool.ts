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
  inBatches,
  isPoolRefusal,
  OpsCrewError,
  OutsidePool,
  PoolClient,
  type PoolRefusalWords,
  PoolRequestError,
  publicKeyOfNobody,
  Redactor,
  realSleep,
  requireAsked,
  stillDeleting,
} from "@opscrew/core";
import { z } from "zod";
import declaration from "../declaration.json";
import { hourlyPriceEur } from "./catalog";
import {
  errorBodySchema,
  OVHCLOUD_API_URL,
  OVHCLOUD_CREDENTIALS_HINT,
  OVHCLOUD_ENV,
  OvhcloudSession,
  readOvhcloudCredentials,
} from "./client";

/** The variables of the pool's service account, and of the project it is for. */
const [ID_VAR = "", SECRET_VAR = "", PROJECT_VAR = ""] = declaration.controllerToken.envVars;

const FIX =
  "Make a Public Cloud project for this pool alone, and a service account whose IAM policy has that project as its only resource and publicCloudProject:apiovh:* as its only action.";
const HINT = `${FIX} Then set ${ID_VAR} and ${SECRET_VAR} to the account's ID and secret, and ${PROJECT_VAR} to the project's ID.`;

/** OVHcloud's codes for a delete that has to wait until something else is done. */
const NOT_YET = [
  "Client::Conflict::ResourceAlreadyBeingDeleted",
  "Client::Conflict::ResourceInInvalidState",
];
/** The code this file gives a refusal that names the IAM right that is missing. */
const NOT_GRANTED = "IAM right missing";

/** How long the name of a server whose create got no clear answer stays taken. */
const NAME_HELD_MS = 15 * 60_000;

/** The wait between two looks at a security group that is being made, and how many there are. */
const GROUP_WAIT_MS = 3_000;
const GROUP_LOOKS = 20;
const IN_PROGRESS = ["CREATING", "CREATION_PLANNED", "UPDATING"];

/** What one call may ask IAM about. OVHcloud states no limit. */
const URNS_A_CHECK = 20;
const ACTIONS_A_CHECK = 100;
/** How many rights on the account itself a reason names. */
const MAX_RIGHTS = 5;

const named = z.object({ id: z.string(), name: z.string() });

const serverSchema = z.object({
  id: z.string(),
  createdAt: z.iso.datetime({ offset: true }),
  resourceStatus: z.string(),
  targetSpec: z.object({
    name: z.string(),
    sshKeyName: z.string().nullish(),
    flavor: z.object({ id: z.string() }),
    location: z.object({ region: z.string() }),
  }),
  /** Null until OVHcloud has made it. */
  currentState: z
    .object({
      flavor: named,
      powerState: z.string(),
      networks: z
        .array(
          z.object({
            /** The public interface has none. */
            id: z.string().nullish(),
            addresses: z
              .array(z.object({ ip: z.string(), version: z.number(), type: z.string() }))
              .nullish(),
          }),
        )
        .nullish(),
    })
    .nullable(),
});
type OvhcloudServer = z.infer<typeof serverSchema>;

const rulesSchema = z.array(z.object({ direction: z.string() })).nullish();
const groupSchema = z.object({
  id: z.string(),
  resourceStatus: z.string(),
  targetSpec: z.object({ name: z.string(), rules: rulesSchema }),
  currentState: z.object({ rules: rulesSchema, defaultRules: rulesSchema }).nullish(),
});
type SecurityGroup = z.infer<typeof groupSchema>;

const keySchema = z.object({
  name: z.string(),
  publicKey: z.string(),
  createdAt: z.iso.datetime({ offset: true }),
});

const flavorSchema = named.extend({
  location: z.object({ region: z.string(), regionActivated: z.boolean() }),
});

const imageSchema = named.extend({
  createdAt: z.iso.datetime({ offset: true }),
  status: z.string(),
  visibility: z.string(),
});

/** Anything a project has, as far as the probe reads it. An SSH key has no id. */
const thingSchema = z
  .object({
    id: z.string().optional(),
    name: z.string().nullish(),
    targetSpec: z
      .object({
        name: z.string().nullish(),
        description: z.string().nullish(),
        sshKeyName: z.string().nullish(),
      })
      .nullish(),
    spec: z.object({ name: z.string().nullish() }).nullish(),
  })
  .refine((thing) => thing.id !== undefined || thing.name, {
    message: "has neither an id nor a name",
  });
type Thing = z.infer<typeof thingSchema>;

const resourceSchema = z.object({
  urn: z.string(),
  type: z.string(),
  name: z.string(),
  displayName: z.string(),
});
type Resource = z.infer<typeof resourceSchema>;

const checkSchema = z.array(
  z.object({
    resourceURN: z.string(),
    authorizedActions: z.array(z.string()),
    unauthorizedActions: z.array(z.string()),
  }),
);

/**
 * What a Public Cloud project can hold, by OVHcloud's own description of its API
 * (`eu.api.ovh.com/v2/publicCloud.json`, read on 2026-12-24). Not here: networks, OpenStack users and
 * the servers' own public addresses, which are free and which OVHcloud may make by itself.
 */
const SERVERS = "compute/instance";
const SECURITY_GROUPS = "securityGroup";
const SSH_KEYS = "sshKey";
const KINDS: readonly { what: string; path: string }[] = [
  { what: "server", path: SERVERS },
  { what: "server snapshot", path: "compute/snapshot" },
  { what: "volume", path: "storage/block/volume" },
  { what: "volume snapshot", path: "storage/block/snapshot" },
  { what: "volume backup", path: "storage/block/backup" },
  { what: "file storage", path: "storage/file/share" },
  { what: "file storage snapshot", path: "storage/file/snapshot" },
  { what: "bucket", path: "storage/object/bucket" },
  { what: "storage container", path: "storage/swift/container" },
  { what: "database", path: "managedDatabase/service" },
  { what: "analytics service", path: "managedAnalytics/service" },
  { what: "Kubernetes cluster", path: "managedKubernetes" },
  { what: "container registry", path: "managedRegistry" },
  { what: "Rancher", path: "rancher" },
  { what: "load balancer", path: "loadbalancer" },
  { what: "gateway", path: "gateway" },
  { what: "additional IP address", path: "publicIp/additional" },
  { what: "floating IP address", path: "publicIp/floating" },
  { what: "secret", path: "keyManager/secret" },
  { what: "security group", path: SECURITY_GROUPS },
  { what: "SSH key", path: SSH_KEYS },
];
/** What the older version of the API lists (`eu.api.ovh.com/v1/cloud.json`). */
const AI_KINDS: typeof KINDS = [
  { what: "AI app", path: "ai/app" },
  { what: "AI training job", path: "ai/job" },
  { what: "AI notebook", path: "ai/notebook" },
];

/** The two types of resource that the probe can't do without. */
const ACCOUNT = "account";
const PROJECT = "publicCloudProject";
const urnOf = (type: string, name: string) => `urn:v1:eu:resource:${type}:${name}`;

/**
 * The servers a controller creates and deletes at OVHcloud, in a Public Cloud project of their own
 * (`ServerPoolApi`). OVHcloud has no tags for servers, so the pool's id is part of every name:
 * `<app>-<environment>-<pool id>-<server>`.
 *
 * - A server's disk and its public address go with it.
 * - Names of servers aren't unique, but names of SSH keys are. Each server has a key of its name, made
 *   just before it, so whoever can't make the key makes no server. Nobody has the key's other half.
 * - The key's name also says whose a server is when someone renames the server.
 * - The pool's own security group lets nothing in. It costs nothing, and goes with the last server.
 */
export function ovhcloudServerPool(options: ServerPoolOptions): ServerPoolApi {
  const redactor = options.redactor ?? new Redactor();
  const credential = (name: string): string => {
    const value = options.credentials[name]?.trim() ?? "";
    if (value === "") {
      throw new OpsCrewError("CREDENTIALS_MISSING", `${name} is not set.`, { hint: HINT });
    }
    redactor.addLiteral(value, name);
    return value;
  };
  const clientId = credential(ID_VAR);
  const clientSecret = credential(SECRET_VAR);
  const projectId = credential(PROJECT_VAR);
  const { app, environment, poolId, location, sleep = realSleep } = options;
  const now = options.now ?? (() => new Date());

  const deps = {
    ...(options.fetch !== undefined && { fetch: options.fetch }),
    ...(options.version !== undefined && { version: options.version }),
  };
  const clientOf = (credentials: { clientId: string; clientSecret: string }, hint: string) => {
    const session = new OvhcloudSession({
      ...deps,
      credentials,
      redactor,
      hint,
      now: () => now().getTime(),
    });
    return new PoolClient({
      ...deps,
      provider: "OVHcloud",
      baseUrl: OVHCLOUD_API_URL,
      headers: async () => ({ Authorization: `Bearer ${await session.token()}` }),
      credentialHint: hint,
      statusPage: "https://public-cloud.status-ovhcloud.com",
      redactor,
      readError,
      sleep,
      now,
    });
  };
  const client = clientOf({ clientId, clientSecret }, HINT);
  const project = projectPath(projectId);

  const prefix = `${app}-${environment}-${poolId}`;
  /** The names of any pool that an app with this name and environment has or had. */
  const anyPools = new RegExp(
    `^${escapeRegExp(`${app}-${environment}-`)}[0-9a-f]{${poolId.length}}(?:-|$)`,
  );
  const fullName = (name: string) => `${prefix}-${name}`;
  /** The pool's own name for a server, or undefined for one that isn't the pool's. */
  function copyOf(names: {
    name?: string | null | undefined;
    sshKeyName?: string | null | undefined;
  }) {
    return [names.sshKeyName, names.name]
      .find((name) => name?.startsWith(`${prefix}-`))
      ?.slice(prefix.length + 1);
  }

  /** The names of the server types that were read, by the id OVHcloud gives each in a region. */
  const flavorNames = new Map<string, string>();
  async function flavors(query: Record<string, string> = {}) {
    const path = `${project}/reference/instance/flavor`;
    const listed = await listWhole(client, path, flavorSchema, query);
    for (const { id, name } of listed) flavorNames.set(id, name);
    return listed;
  }

  const servers = async () =>
    (await listWhole(client, `${project}/${SERVERS}`, serverSchema)).filter(
      ({ targetSpec }) => copyOf(targetSpec) !== undefined,
    );
  /** The servers of a name, the one that counts first: one that stays, then the oldest. */
  async function serversOf(name: string): Promise<OvhcloudServer[]> {
    const rank = (server: OvhcloudServer) =>
      `${isGoing(server) ? 1 : 0} ${new Date(server.createdAt).toISOString()} ${server.id}`;
    return (await servers())
      .filter(({ targetSpec }) => copyOf(targetSpec) === name)
      .sort((a, b) => (rank(a) < rank(b) ? -1 : 1));
  }

  /** The servers as the pool knows them. OVHcloud names the type only of one that it has made. */
  async function described(listed: readonly OvhcloudServer[]): Promise<CreatedServer[]> {
    const nameless = listed.filter(({ currentState }) => currentState === null);
    if (nameless.some(({ targetSpec }) => !flavorNames.has(targetSpec.flavor.id))) await flavors();
    return listed.map((server) => {
      const { id, createdAt, resourceStatus, targetSpec, currentState } = server;
      const ipv4 = currentState?.networks
        ?.filter((network) => !network.id)
        .flatMap((network) => network.addresses ?? [])
        .find(({ version, type }) => version === 4 && type === "FIXED")?.ip;
      return {
        kind: "server",
        id,
        name: copyOf(targetSpec) ?? targetSpec.name,
        serverType:
          currentState?.flavor.name ??
          flavorNames.get(targetSpec.flavor.id) ??
          targetSpec.flavor.id,
        location: targetSpec.location.region,
        createdAt: new Date(createdAt).toISOString(),
        ready:
          currentState?.powerState === "ACTIVE" &&
          !["CREATING", "CREATION_PLANNED", "DELETING", "ERROR"].includes(resourceStatus),
        ...(ipv4 !== undefined && { ipv4 }),
      };
    });
  }

  const groups = async (query: Record<string, string> = {}) =>
    (await listWhole(client, `${project}/${SECURITY_GROUPS}`, groupSchema, query)).filter(
      (group) => group.targetSpec.name === prefix && !isGoing(group),
    );

  /** The group that lets no new connection in, on every server of the pool. */
  async function securityGroup(): Promise<string> {
    const find = async () => (await groups({ region: location }))[0];
    let group =
      (await find()) ??
      (await createOnce({
        create: async () => {
          const body = {
            targetSpec: {
              name: prefix,
              description: "Servers that OpsCrew makes on demand: nothing gets in",
              location: { region: location },
              rules: [],
            },
          };
          const path = `${project}/${SECURITY_GROUPS}`;
          return (await client.send("POST", path, groupSchema, { body })).data;
        },
        find,
        sleep,
      }));
    for (
      let look = 0;
      look < GROUP_LOOKS && IN_PROGRESS.includes(group.resourceStatus);
      look += 1
    ) {
      await sleep(GROUP_WAIT_MS);
      group = await client.read(`${project}/${SECURITY_GROUPS}/${group.id}`, groupSchema);
    }
    const said = `The security group of the servers on demand at OVHcloud (${prefix})`;
    if (letsSomethingIn(group)) {
      throw new OpsCrewError("PROVIDER_ERROR", `${said} was changed: it lets connections in.`, {
        hint: "Remove its inbound rules in OVHcloud's control panel, or delete it there: OpsCrew makes a new one.",
      });
    }
    if (group.resourceStatus !== "READY") {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `${said} isn't ready: OVHcloud says ${group.resourceStatus}.`,
        {
          hint: "Try again in a minute. If it stays so, delete it in OVHcloud's control panel: OpsCrew makes a new one.",
        },
      );
    }
    return group.id;
  }

  /** The SSH key of a server's name, or undefined when OVHcloud says that there is none. */
  async function keyOf(name: string) {
    try {
      const path = `${project}/${SSH_KEYS}/${encodeURIComponent(fullName(name))}`;
      return await client.read(path, keySchema);
    } catch (error) {
      if (isGone(error)) return undefined;
      throw error;
    }
  }
  const deleteKey = (name: string) =>
    client.send(
      "DELETE",
      `${project}/${SSH_KEYS}/${encodeURIComponent(fullName(name))}`,
      z.unknown(),
    );
  /** Whether a create that left this key behind can't bring a server any more. By OVHcloud's clock. */
  const isOld = (key: { createdAt: string }) =>
    Date.parse(client.answeredAt ?? now().toISOString()) - Date.parse(key.createdAt) > NAME_HELD_MS;

  /**
   * Makes the SSH key of a server's name. OVHcloud gives the name of a key once, so of two creates of
   * the same server, only one gets past this.
   */
  async function takeName(name: string): Promise<void> {
    const publicKey = publicKeyOfNobody(fullName(name));
    try {
      await client.send("POST", `${project}/${SSH_KEYS}`, z.unknown(), {
        body: { name: fullName(name), publicKey },
      });
    } catch (error) {
      if (!(error instanceof PoolRequestError)) throw error;
      const standing = await keyOf(name);
      if (standing === undefined) throw error;
      // Only the answer was lost.
      if (keyPart(standing.publicKey) === keyPart(publicKey)) return;
      if (isOld(standing)) {
        await deleteKey(name);
        throw new OpsCrewError(
          "PROVIDER_ERROR",
          `An earlier create of the server ${name} at OVHcloud left its SSH key without a server. OpsCrew deleted the key.`,
          { hint: "The name is free again in about a minute: try again then." },
        );
      }
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `OVHcloud may have made the server ${name} already, but doesn't show it yet, so OpsCrew makes no second one.`,
        {
          hint: `Its SSH key ${fullName(name)} was made at ${standing.createdAt}. A quarter of an hour after that, OpsCrew takes it that there is no server.`,
        },
      );
    }
  }

  async function create(request: CreateServerRequest): Promise<CreatedServer> {
    const { name, serverType, userData } = request;
    const asAsked = async (server: OvhcloudServer): Promise<CreatedServer> => {
      if (isGoing(server)) throw stillDeleting("OVHcloud", name);
      const [made] = await described([server]);
      return requireAsked("OVHcloud", made as CreatedServer, request, location);
    };
    const [standing] = await serversOf(name);
    if (standing !== undefined) return asAsked(standing);

    const flavor = await flavorOf(serverType);
    const image = await newestImage();
    const group = await securityGroup();
    await takeName(name);
    const body = {
      targetSpec: {
        name: fullName(name),
        flavor: { id: flavor },
        image: { id: image },
        location: { region: location },
        networks: [{ autoAssignPublicIp: true }],
        securityGroups: [{ id: group }],
        sshKeyName: fullName(name),
        userData: Buffer.from(userData).toString("base64"),
      },
    };
    try {
      return await asAsked(
        await createOnce({
          create: async () =>
            (await client.send("POST", `${project}/${SERVERS}`, serverSchema, { body })).data,
          find: async () => (await serversOf(name))[0],
          sleep,
        }),
      );
    } catch (error) {
      // Refused, such as when the quota is used up: there is no server, so the name is free. After an
      // answer that says neither, the key stays, and keeps the next create from making a second one.
      if (isPoolRefusal(error)) await quietly(() => deleteKey(name));
      throw error;
    }
  }

  async function flavorOf(serverType: string): Promise<string> {
    const flavor = (await flavors({ region: location, name: serverType })).find(
      (one) => one.name === serverType && one.location.region === location,
    );
    if (flavor === undefined) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `OVHcloud doesn't offer ${serverType} in ${location}.`,
        { hint: "It may not be offered there any more: choose another server type or location." },
      );
    }
    if (!flavor.location.regionActivated) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `The region ${location} isn't activated in the project of the servers on demand at OVHcloud.`,
        { hint: "Activate it for that project in OVHcloud's control panel, then try again." },
      );
    }
    return flavor.id;
  }

  /** OVHcloud's newest image of the system OpsCrew uses. It gives each new version an id of its own. */
  async function newestImage(): Promise<string> {
    const path = `${project}/reference/instance/image`;
    const [newest] = (await listWhole(client, path, imageSchema, { region: location }))
      .filter(
        ({ name, status, visibility }) =>
          name === declaration.defaultImage && status === "ACTIVE" && visibility === "PUBLIC",
      )
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    if (newest === undefined) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `OVHcloud has no ${declaration.defaultImage} image in ${location}.`,
        { hint: "It may not be offered there any more: choose another location." },
      );
    }
    return newest.id;
  }

  async function deleteAll(name: string): Promise<readonly CreatedServer[]> {
    const steps = new DeleteSteps(NOT_YET);
    const standing = await serversOf(name);
    for (const server of standing) {
      if (isGoing(server)) continue;
      await steps.run(() =>
        client.send("DELETE", `${project}/${SERVERS}/${server.id}`, z.unknown()),
      );
    }
    const left = await serversOf(name);
    const staying = left.some((server) => !isGoing(server));
    if (staying && steps.problem !== undefined) throw steps.problem;
    if (!staying) await dropKey(name, standing.length + left.length > 0);
    if (left.length > 0) return described(left);
    await quietly(async () => {
      if ((await servers()).length > 0) return;
      // The pool's security group goes with its last server. It is free, so it may stay as well.
      for (const { id } of await groups()) {
        await client.send("DELETE", `${project}/${SECURITY_GROUPS}/${id}`, z.unknown());
      }
    });
    return [];
  }

  /**
   * Deletes the key of a server that is gone. When no server was `seen`, a create may still bring one,
   * so its key stays for a while.
   */
  const dropKey = (name: string, seen: boolean) =>
    quietly(async () => {
      const key = await keyOf(name);
      if (key !== undefined && (seen || isOld(key))) await deleteKey(name);
    });

  /** What the pool's account lists at `path`; nothing when it has no right to it. */
  async function reached<T>(path: string, item: z.ZodType<T>): Promise<T[]> {
    try {
      return await listWhole(client, path, item);
    } catch (error) {
      if (isDenied(error)) return [];
      throw error;
    }
  }

  async function probe(
    provisioning: Readonly<Record<string, string | undefined>>,
  ): Promise<PoolProbeResult> {
    const read = readOvhcloudCredentials(provisioning, redactor);
    if ("problem" in read) {
      throw new OpsCrewError(
        "CREDENTIALS_MISSING",
        `Without OpsCrew's own OVHcloud service account, nothing can show that the one in ${ID_VAR} is refused what is outside the pool.`,
        { hint: read.problem },
      );
    }
    const { credentials: own } = read;
    const refuse = (reason: string): PoolProbeResult => ({
      ok: false,
      reason: redactor.redact(reason),
    });
    if (own.clientId === clientId) {
      return refuse(
        `${ID_VAR} is the service account OpsCrew itself uses (${OVHCLOUD_ENV.clientId}). ${FIX}`,
      );
    }
    if (own.projectId === projectId) {
      return refuse(
        `${PROJECT_VAR} is the project OpsCrew itself uses (${OVHCLOUD_ENV.projectId}). ${FIX}`,
      );
    }
    // The account has to reach the pool itself: one without any rights is refused everything too.
    await servers();
    const ownClient = clientOf(own, OVHCLOUD_CREDENTIALS_HINT);
    const found = new OutsidePool();

    for (const { id, name } of await reached("/v2/publicCloud/project", thingSchema)) {
      if (id !== projectId) found.add({ what: "project", id, name });
    }
    const accountRights = await rightsOutside(ownClient, own.projectId, found);
    await findInProject(found);

    // OVHcloud's own answers above are what it says about rights. This is what it does.
    const [outside] = await listWhole(
      ownClient,
      `${projectPath(own.projectId)}/${SERVERS}`,
      serverSchema,
    );
    if (outside !== undefined && (await reads(outside, own.projectId))) {
      found.add({ what: "server", id: outside.id, name: outside.targetSpec.name });
    }

    const token = `The service account in ${ID_VAR}`;
    const reasons: string[] = [];
    if (accountRights.length > 0) {
      const more = accountRights.length - MAX_RIGHTS;
      reasons.push(
        `${token} has rights on your OVHcloud account itself (${accountRights.slice(0, MAX_RIGHTS).join(", ")}${more > 0 ? ` and ${more} more` : ""}). ${FIX}`,
      );
    }
    const reason = found.reason({ token, app, environment, poolId, marks: "names", fix: FIX });
    if (reason !== undefined) reasons.push(reason);
    if (reasons.length > 0) return refuse(reasons.join(" "));
    if (outside === undefined) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `OpsCrew's own OVHcloud project has no server, so nothing can show that the service account in ${ID_VAR} is refused there.`,
        {
          hint: `Servers on demand at OVHcloud need a server of yours there in another project, such as the one app runs on. If there is one, set ${OVHCLOUD_ENV.projectId} to its project.`,
        },
      );
    }
    return { ok: true };
  }

  /** Whether the pool's account reads a server of OpsCrew's own project. */
  async function reads(server: OvhcloudServer, ownProject: string): Promise<boolean> {
    try {
      await client.read(`${projectPath(ownProject)}/${SERVERS}/${server.id}`, z.unknown());
      return true;
    } catch (error) {
      if (isDenied(error) || isGone(error)) return false;
      throw error;
    }
  }

  /**
   * Asks OVHcloud's IAM for every right that the pool's account has outside the pool's project, on
   * everything that IAM lists for it and for OpsCrew's own account. Rights on other things are added
   * to `found`. Returns the rights on the customer account itself, which an administrator has.
   */
  async function rightsOutside(
    ownClient: PoolClient,
    ownProject: string,
    found: OutsidePool,
  ): Promise<string[]> {
    const resources = new Map<string, Resource>();
    const add = (type: string, name: string) => {
      const urn = urnOf(type, name);
      resources.set(urn, { urn, type, name, displayName: name });
    };
    for (const one of [client, ownClient]) {
      add(ACCOUNT, (await one.read("/v1/auth/details", z.object({ account: z.string() }))).account);
    }
    add(PROJECT, ownProject);
    for (const one of [client, ownClient]) {
      for (const resource of await listWhole(one, "/v2/iam/resource", resourceSchema)) {
        resources.set(resource.urn, resource);
      }
    }
    const pools = urnOf(PROJECT, projectId);
    const byType = new Map<string, string[]>();
    for (const { urn, type } of resources.values()) {
      if (urn === pools || urn.startsWith(`${pools}/`)) continue;
      byType.set(type, [...(byType.get(type) ?? []), urn]);
    }

    const checks: { urns: string[]; actions: string[] }[] = [];
    for (const [type, listed] of byType) {
      const actions = (
        await listWhole(client, "/v2/iam/reference/action", z.object({ action: z.string() }), {
          resourceType: type,
        })
      ).map(({ action }) => action);
      if (actions.length === 0 && [ACCOUNT, PROJECT].includes(type)) {
        throw unclear(`names no action for the type ${type}`);
      }
      for (const urns of chunks(listed, URNS_A_CHECK)) {
        for (const some of chunks(actions, ACTIONS_A_CHECK)) checks.push({ urns, actions: some });
      }
    }
    const accountRights = new Set<string>();
    await inBatches(checks, 4, async ({ urns, actions }) => {
      const { data } = await client.send("POST", "/v2/iam/authorization/check", checkSchema, {
        body: { resourceURNs: urns, actions },
      });
      for (const urn of urns) {
        const answer = data.find((one) => one.resourceURN === urn);
        const granted = answer?.authorizedActions ?? [];
        const said = new Set([...granted, ...(answer?.unauthorizedActions ?? [])]);
        if (!actions.every((action) => said.has(action))) {
          throw unclear("doesn't say about everything whether the service account may do it");
        }
        const { type, name, displayName } = resources.get(urn) as Resource;
        if (granted.length === 0) continue;
        if (type === ACCOUNT) for (const action of granted) accountRights.add(action);
        else {
          const what = type === PROJECT ? "project" : type;
          found.add({ what, id: name, name: displayName === name ? undefined : displayName });
        }
      }
    });
    return [...accountRights];
  }

  /** Adds what the pool's project has besides the pool's own. */
  async function findInProject(found: OutsidePool): Promise<void> {
    const look = (base: string) => async (kind: (typeof KINDS)[number]) => {
      for (const thing of await reached(`${base}/${kind.path}`, thingSchema)) {
        const name = nameOf(thing);
        if (isPools(kind.path, thing)) continue;
        const namesake = [thing.targetSpec?.sshKeyName, name].some((one) =>
          anyPools.test(one ?? ""),
        );
        found.add({ what: kind.what, id: thing.id, name }, namesake);
      }
    };
    await inBatches(KINDS, 4, look(project));
    const older = `/v1/cloud/project/${encodeURIComponent(projectId)}`;
    if (await mayHaveAi(older)) await inBatches(AI_KINDS, 4, look(older));
  }
  function isPools(path: string, thing: Thing): boolean {
    const name = nameOf(thing);
    if (path === SERVERS) return copyOf(thing.targetSpec ?? {}) !== undefined;
    if (path === SSH_KEYS) return copyOf({ name }) !== undefined;
    // Every project has a group called default in each region.
    return path === SECURITY_GROUPS && (name === prefix || name === "default");
  }
  /** Whether the project may use OVHcloud's AI products, which has to be turned on for each project. */
  async function mayHaveAi(base: string): Promise<boolean> {
    try {
      const schema = z.object({ authorized: z.boolean() });
      return (await client.read(`${base}/ai/authorization`, schema)).authorized;
    } catch (error) {
      if (isDenied(error)) return true;
      throw error;
    }
  }

  return {
    async list(): Promise<PoolListing> {
      client.answeredAt = undefined;
      const listed = await servers();
      const readAt = client.answeredAt as string | undefined;
      return { resources: await described(listed), ...(readAt !== undefined && { readAt }) };
    },
    create,
    delete: deleteAll,
    async hourlyPrice(serverType): Promise<Money> {
      const amount = await hourlyPriceEur(serverType, location, options.fetch);
      return { amount, currency: "EUR" };
    },
    probe,
  };
}

const projectPath = (id: string) => `/v2/publicCloud/project/${encodeURIComponent(id)}`;

const isGoing = ({ resourceStatus }: { resourceStatus: string }) => resourceStatus === "DELETING";

const letsSomethingIn = ({ targetSpec, currentState }: SecurityGroup) =>
  [targetSpec.rules, currentState?.rules, currentState?.defaultRules].some((rules) =>
    rules?.some((rule) => rule.direction !== "EGRESS"),
  );

/** The key itself in a line of OpenSSH's format, without its type and comment. */
const keyPart = (publicKey: string) => publicKey.trim().split(/\s+/)[1];

const nameOf = ({ name, targetSpec, spec }: Thing) =>
  name || targetSpec?.name || targetSpec?.description || spec?.name || undefined;

function chunks<T>(items: readonly T[], size: number): T[][] {
  return Array.from({ length: Math.ceil(items.length / size) }, (_, i) =>
    items.slice(i * size, (i + 1) * size),
  );
}

/** Runs what may as well stay undone: a refusal or a lost answer changes nothing. */
async function quietly(run: () => Promise<unknown>): Promise<void> {
  try {
    await run();
  } catch (error) {
    if (!(error instanceof PoolRequestError)) throw error;
  }
}

/** Every page of a list. OVHcloud gives the place of the next one in a header. */
async function listWhole<T>(
  client: PoolClient,
  path: string,
  item: z.ZodType<T>,
  query: Record<string, string> = {},
): Promise<T[]> {
  const schema = z.array(item);
  const out: T[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  do {
    const page: { data: T[]; headers: Headers } = await client.send("GET", path, schema, {
      query,
      ...(cursor !== null && { headers: { "X-Pagination-Cursor": cursor } }),
    });
    out.push(...page.data);
    cursor = page.headers.get("x-pagination-cursor-next");
    if (cursor !== null) {
      if (seen.has(cursor)) throw unclear(`gives the same page of GET ${path} again`);
      seen.add(cursor);
    }
  } while (cursor !== null);
  return out;
}

const unclear = (what: string) =>
  new OpsCrewError("PROVIDER_ERROR", `OVHcloud's answer can't be relied on: it ${what}.`, {
    hint: changedApiHint("OVHcloud"),
  });

/** The account has no right to it, by the only answer that OVHcloud's IAM gives for that. */
function isDenied(error: unknown): boolean {
  return isPoolRefusal(error) && error.status === 403 && error.apiCode === NOT_GRANTED;
}

/** OVHcloud says that it doesn't exist. */
function isGone(error: unknown): boolean {
  return (
    isPoolRefusal(error) &&
    error.status === 404 &&
    error.apiCode?.startsWith("Client::NotFound") === true
  );
}

/** OVHcloud's class and words for an error, with the rights that its IAM says are missing. */
function readError(body: unknown): PoolRefusalWords {
  const parsed = errorBodySchema.safeParse(body);
  if (!parsed.success) return {};
  const { class: code, message = code, details } = parsed.data;
  const missing = details?.unauthorizedActionsByIAM;
  return typeof missing === "string" && missing !== ""
    ? { code: NOT_GRANTED, message: `${message} (${missing})` }
    : { code, message };
}
