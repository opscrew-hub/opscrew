import { createHash, randomBytes } from "node:crypto";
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
  NAME_HELD_MS,
  OpsCrewError,
  OutsidePool,
  PoolClient,
  type PoolRefusalWords,
  PoolRequestError,
  publicKeyOfNobody,
  quietly,
  Redactor,
  realSleep,
  requireAsked,
  stillDeleting,
  UnusableServerError,
} from "@opscrew/core";
import { z } from "zod";
import declaration from "../declaration.json";
import { LINODE_API_URL, LINODE_TOKEN_ENV, LINODE_TOKEN_HINT, readLinodeToken } from "./client";

/** The variable that holds the token of the pool's dedicated Akamai account. */
export const LINODE_CONTROLLER_TOKEN_ENV: string = declaration.controllerToken.envVars[0] ?? "";

const FIX =
  "Open a second Akamai account for this pool alone, and create a Personal Access Token with only Linodes and Firewalls set to Read and Write and an expiry you will renew.";
const HINT = `${FIX} Then set ${LINODE_CONTROLLER_TOKEN_ENV} to it.`;

const PAGE_SIZE = 100;
const MAX_PAGES = 100;
/** Akamai's documented maximum byte length for base64-encoded `metadata.user_data`. */
const MAX_USER_DATA_BYTES = 65_535;
/** The code this file gives a refusal because Linode is still busy with an earlier change. */
const BUSY = "linode_busy";
/** How often a server that is not to stay is asked to go, and how long to wait in between. */
const DISCARD_TRIES = 6;
const DISCARD_DELAY_MS = 5_000;
/** How often a new server's firewall is looked for, and how long to wait in between. */
const GUARD_LOOKS = 5;
const GUARD_DELAY_MS = 5_000;
/** What Akamai calls a server that it deletes: the list has it for a while. */
const DELETING = "deleting";

const INSTANCES = "/linode/instances";
const FIREWALLS = "/networking/firewalls";
const TYPES = "/linode/types";
const REGIONS = "/regions";
const PROFILE = "/profile";

const instanceSchema = z.object({
  id: z.number(),
  label: z.string(),
  status: z.string(),
  created: z.string(),
  type: z.string(),
  region: z.string(),
  ipv4: z.array(z.string()).nullish(),
  tags: z.array(z.string()).nullish(),
  backups: z.object({ enabled: z.boolean().nullish() }).nullish(),
});
type LinodeInstance = z.infer<typeof instanceSchema>;

const firewallSchema = z.object({
  id: z.number(),
  label: z.string(),
  status: z.string(),
  created: z.string().optional(),
  tags: z.array(z.string()).nullish(),
  rules: z
    .object({
      inbound_policy: z.string(),
      outbound_policy: z.string(),
      inbound: z.array(z.unknown()).nullish(),
      outbound: z.array(z.unknown()).nullish(),
    })
    .optional(),
});
type LinodeFirewall = z.infer<typeof firewallSchema>;

const profileSchema = z.object({
  username: z.string().min(1),
  restricted: z.boolean().optional(),
});

const typeSchema = z.object({
  id: z.string(),
  price: z.object({
    hourly: z.number().nullable().optional(),
    monthly: z.number().nullable().optional(),
  }),
  region_prices: z
    .array(
      z.object({
        id: z.string(),
        hourly: z.number().nullable().optional(),
        monthly: z.number().nullable().optional(),
      }),
    )
    .optional(),
});

const regionSchema = z.object({
  id: z.string(),
  capabilities: z.array(z.string()).optional(),
});

const availabilitySchema = z.array(
  z.object({
    region: z.string(),
    plan: z.string(),
    available: z.boolean(),
  }),
);

const extraComputeItemSchema = z.object({
  id: z.union([z.string(), z.number()]).optional(),
  label: z.string().nullish(),
  region: z.string().nullish(),
});

/** Other listable compute resources visible under `linodes:read_write` (ADR 0042 point 13). */
const EXTRA_COMPUTE_KINDS: readonly { what: string; path: string }[] = [
  { what: "placement group", path: "/placement/groups" },
  { what: "VLAN", path: "/networking/vlans" },
];

/**
 * Out-of-scope Akamai Cloud product endpoints gated behind non-pool OAuth scopes (R45).
 * Every one must be refused (`401` or `403`) to the pool token.
 * Public `GET /v4/images` is intentionally omitted because it returns public images without scope.
 */
const NEEDLESS: readonly { what: string; path: string }[] = [
  { what: "account details", path: "/account" },
  { what: "account users", path: "/account/users" },
  { what: "API tokens", path: "/profile/tokens" },
  { what: "profile SSH keys", path: "/profile/sshkeys" },
  { what: "volumes", path: "/volumes" },
  { what: "NodeBalancers", path: "/nodebalancers" },
  { what: "VPCs", path: "/vpcs" },
  { what: "domains", path: "/domains" },
  { what: "LKE clusters", path: "/lke/clusters" },
  { what: "managed databases", path: "/databases/instances" },
  { what: "Object Storage keys", path: "/object-storage/keys" },
  { what: "account events", path: "/account/events" },
  { what: "Longview clients", path: "/longview/clients" },
  { what: "networking IPs", path: "/networking/ips" },
];
const MAX_NEEDLESS = 10;

/**
 * Normalizes Akamai API v4 timestamps (which are UTC without a trailing `"Z"`) to ISO-8601 UTC.
 */
export function normalizeLinodeUtc(raw: string): string {
  const trimmed = raw.trim();
  const withZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmed) ? trimmed : `${trimmed}Z`;
  const ms = Date.parse(withZone);
  if (Number.isNaN(ms)) {
    throw unclear(`returned an invalid timestamp "${raw}"`);
  }
  return new Date(ms).toISOString();
}

/**
 * Deterministic 3–64 char Linode instance label with no `--` and collision-free SHA-256 shortening
 * when `<app>-<env>-<poolId>-<name>` exceeds 64 chars or contains `--`.
 */
export function linodeInstanceLabel(
  app: string,
  environment: string,
  poolId: string,
  name: string,
): string {
  const raw = `${app}-${environment}-${poolId}-${name}`;
  if (raw.length <= 64 && !raw.includes("--")) return raw;
  const hash = createHash("sha256")
    .update(`${app}/${environment}/${poolId}/${name}`)
    .digest("hex")
    .slice(0, 8);
  const clean = raw.replace(/-+/g, "-").replace(/^-+|-+$/g, "");
  const maxPrefix = 64 - 1 - hash.length;
  const prefix = clean.slice(0, maxPrefix).replace(/-+$/, "");
  return prefix.length > 0 ? `${prefix}-${hash}` : `op-${hash}`;
}

/**
 * Deterministic 3–32 char Linode Cloud Firewall label (unique per account, no `--`).
 * Falls back to a collision-free SHA-256 suffix when `name` contains `--` or length exceeds 32.
 */
export function linodeFirewallLabel(poolId: string, name: string): string {
  const raw = `op-${poolId}-${name}`;
  if (raw.length <= 32 && !raw.includes("--")) return raw;
  const hash = createHash("sha256").update(`${poolId}/${name}`).digest("hex").slice(0, 8);
  const base = `op-${poolId}-`;
  const cleanName = name.replace(/-+/g, "-").replace(/^-+|-+$/g, "");
  const maxName = 32 - base.length - 1 - hash.length;
  const shortName = cleanName.slice(0, maxName).replace(/-+$/, "");
  return shortName.length > 0 ? `${base}${shortName}-${hash}` : `${base}${hash}`;
}

/**
 * The servers a controller creates and deletes at Akamai Cloud (Linode), in a dedicated second
 * Akamai account (`ServerPoolApi`, Feature 117, ADR 0042).
 *
 * - Ownership is proven solely by the `opscrew-pool-id:<poolId>` tag.
 * - Each copy gets a per-copy deny-all Cloud Firewall whose unique 3–32 char label acts as the
 *   atomic create lock (enforcing `NAME_HELD_MS` against Akamai's HTTP `Date` header).
 * - Instances are created with `interface_generation: "legacy_config"` and `firewall_id` attached
 *   at create, followed by `GET /v4/linode/instances/{id}/firewalls` verification (deleting the
 *   instance and failing closed if attachment cannot be confirmed). The list never calls a server
 *   `ready` that lacks the firewall, so one that couldn't be deleted, or whose create was cut off
 *   before that look, never gets a copy and is deleted as one that never got ready.
 * - The account's own setting may put paid backups on every new Linode, whatever the create asks.
 *   The pool's token can't read that setting (`account:read_only`), so the answer is looked at.
 */
export function linodeServerPool(options: ServerPoolOptions): ServerPoolApi {
  const redactor = options.redactor ?? new Redactor();
  const token = options.credentials[LINODE_CONTROLLER_TOKEN_ENV]?.trim() ?? "";
  if (token === "") {
    throw new OpsCrewError("CREDENTIALS_MISSING", `${LINODE_CONTROLLER_TOKEN_ENV} is not set.`, {
      hint: HINT,
    });
  }
  redactor.addLiteral(token, LINODE_CONTROLLER_TOKEN_ENV);
  const { app, environment, poolId, location, sleep = realSleep } = options;

  const clientOf = (bearer: string, hint: string) =>
    new PoolClient({
      ...(options.fetch !== undefined && { fetch: options.fetch }),
      ...(options.version !== undefined && { version: options.version }),
      provider: "Akamai Cloud (Linode)",
      baseUrl: LINODE_API_URL,
      headers: () => ({ Authorization: `Bearer ${bearer}` }),
      credentialHint: hint,
      statusPage: "https://status.linode.com",
      redactor,
      readError,
      sleep,
      ...(options.now !== undefined && { now: options.now }),
    });
  const client = clientOf(token, HINT);

  const poolTag = `opscrew-pool-id:${poolId}`;
  const copyTag = "opscrew-copy:";
  const appTags = [fitTag("opscrew-pool:", app), fitTag("opscrew-environment:", environment)];
  const anyPools = new RegExp(
    `^${escapeRegExp(`${app}-${environment}-`)}[0-9a-f]{${poolId.length}}(?:-|$)`,
  );

  const isPools = (tags: readonly string[] | null | undefined) => tags?.includes(poolTag) === true;

  const copyOf = (instance: LinodeInstance) =>
    instance.tags?.find((tag) => tag.startsWith(copyTag))?.slice(copyTag.length) ?? instance.label;

  const servers = async () =>
    (await listWhole(client, INSTANCES, instanceSchema)).filter(({ tags }) => isPools(tags));

  /** The servers of a copy name, oldest first. */
  const serversOf = async (name: string) =>
    (await servers())
      .filter((instance) => copyOf(instance) === name)
      .sort(
        (a, b) =>
          Date.parse(normalizeLinodeUtc(a.created)) - Date.parse(normalizeLinodeUtc(b.created)) ||
          a.id - b.id,
      );

  function described(instance: LinodeInstance, guarded = true): CreatedServer {
    const ipv4 = (instance.ipv4 ?? []).find(isPublicIpv4);
    return {
      kind: "server",
      id: String(instance.id),
      name: copyOf(instance),
      serverType: instance.type,
      location: instance.region,
      createdAt: normalizeLinodeUtc(instance.created),
      ready: instance.status === "running" && guarded,
      // One that a create was cut off from before it was checked.
      ...(instance.backups?.enabled === true && { unfit: true as const }),
      ...(ipv4 !== undefined && { ipv4 }),
    };
  }

  /**
   * Whether a firewall lock is older than `NAME_HELD_MS` (15 min), measured against Akamai's HTTP
   * `Date` response header (`client.answeredAt`), never local wall clock `now`.
   */
  function isOld(created: string | undefined): boolean {
    if (created === undefined || client.answeredAt === undefined) return false;
    const createdMs = Date.parse(normalizeLinodeUtc(created));
    const nowMs = Date.parse(client.answeredAt);
    return !Number.isNaN(createdMs) && !Number.isNaN(nowMs) && nowMs - createdMs > NAME_HELD_MS;
  }

  const deleteFirewall = (id: number) =>
    client.send("DELETE", `${FIREWALLS}/${id}`, z.unknown()).catch((error: unknown) => {
      if (!isGone(error)) throw error;
    });

  /** The pool's firewalls that Akamai has on a server. */
  const firewallsOn = async (id: number) =>
    (await listWhole(client, `${INSTANCES}/${id}/firewalls`, firewallSchema)).filter(({ tags }) =>
      isPools(tags),
    );

  /** Whether a server on the list has a firewall of the pool. Only one that runs is asked about. */
  async function isGuarded({ id, status }: LinodeInstance): Promise<boolean> {
    if (status !== "running") return true;
    try {
      return (await firewallsOn(id)).length > 0;
    } catch (error) {
      // Deleted since the list was read.
      if (isGone(error)) return false;
      throw error;
    }
  }

  function assertDenyAllFirewall(firewall: LinodeFirewall): void {
    const said = `The firewall of the server on demand at Akamai Cloud (Linode) (${firewall.label})`;
    if (firewall.status !== "enabled") {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `${said} is not enabled (status: ${firewall.status}).`,
        {
          hint: "Re-enable or delete the firewall in Akamai Cloud Manager, then try again: OpsCrew makes a new one.",
        },
      );
    }
    if (!dropsInbound(firewall)) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `${said} was changed: it no longer drops all inbound traffic.`,
        {
          hint: "Undo that in Akamai Cloud Manager, or delete the firewall there: OpsCrew makes a new one.",
        },
      );
    }
  }

  async function findCopyFirewall(fwLabel: string): Promise<LinodeFirewall | undefined> {
    return (await listWhole(client, FIREWALLS, firewallSchema)).find(
      ({ label }) => label === fwLabel,
    );
  }

  /**
   * Acquires the per-copy deny-all Cloud Firewall create lock.
   * Because Akamai enforces unique firewall labels per account, an existing firewall without an
   * instance holds the slot for `NAME_HELD_MS` (measured against HTTP `Date`).
   */
  async function takeFirewallLock(name: string): Promise<LinodeFirewall> {
    const fwLabel = linodeFirewallLabel(poolId, name);
    let standing = await findCopyFirewall(fwLabel);
    if (standing === undefined) {
      // Tells the firewall of this create from that of another one at the same moment.
      const mark = `opscrew-lock:${randomBytes(8).toString("hex")}`;
      const body = {
        label: fwLabel,
        rules: {
          inbound_policy: "DROP",
          outbound_policy: "ACCEPT",
          inbound: [],
        },
        tags: ["managed-by:opscrew", ...appTags, poolTag, fitTag(copyTag, name), mark],
      };
      try {
        const created = (await client.send("POST", FIREWALLS, firewallSchema, { body })).data;
        assertDenyAllFirewall(created);
        return created;
      } catch (error) {
        if (!(error instanceof PoolRequestError)) throw error;
        standing = await findCopyFirewall(fwLabel);
        if (standing === undefined) throw error;
        if (!isPools(standing.tags)) {
          throw new OpsCrewError(
            "PROVIDER_ERROR",
            `Akamai Cloud (Linode) already has a firewall named ${fwLabel} without this pool's id (${poolId}).`,
            {
              hint: "Delete or rename that firewall in Akamai Cloud Manager, then try again.",
            },
          );
        }
        assertDenyAllFirewall(standing);
        // Only the answer was lost: the firewall is this create's own.
        if (standing.tags?.includes(mark) === true) return standing;
      }
    }

    if (!isPools(standing.tags)) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `Akamai Cloud (Linode) already has a firewall named ${fwLabel} without this pool's id (${poolId}).`,
        {
          hint: "Delete or rename that firewall in Akamai Cloud Manager, then try again.",
        },
      );
    }
    assertDenyAllFirewall(standing);
    if (isOld(standing.created)) {
      await deleteFirewall(standing.id);
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `An earlier create of the server ${name} at Akamai Cloud (Linode) left its firewall (${fwLabel}) without a server. OpsCrew deleted the firewall.`,
        { hint: "The name is free again: try again." },
      );
    }
    const madeAt =
      standing.created !== undefined ? normalizeLinodeUtc(standing.created) : undefined;
    throw new OpsCrewError(
      "PROVIDER_ERROR",
      `Akamai Cloud (Linode) may have made the server ${name} already, but doesn't show it yet, so OpsCrew makes no second one.`,
      {
        hint:
          madeAt === undefined
            ? `Look in Akamai Cloud Manager. If the server isn't there, delete the firewall ${fwLabel}, then try again.`
            : `Its firewall ${fwLabel} was made at ${madeAt}. A quarter of an hour after that, OpsCrew takes it that there is no server.`,
      },
    );
  }

  /**
   * Deletes a server that can't stay. Akamai refuses that while it is still busy
   * making it, so it is asked a few times. Returns why the server is still there, if it is.
   */
  async function discard(id: number): Promise<PoolRequestError | undefined> {
    for (let tries = 1; ; tries += 1) {
      try {
        await client.send("DELETE", `${INSTANCES}/${id}`, z.unknown());
        return undefined;
      } catch (error) {
        if (isGone(error)) return undefined;
        if (!(error instanceof PoolRequestError)) throw error;
        if ((error.refused && error.apiCode !== BUSY) || tries === DISCARD_TRIES) return error;
      }
      await sleep(DISCARD_DELAY_MS);
    }
  }

  /** Deletes the firewall that holds a name. It is free, so it may stay as well. */
  const freeName = (name: string) =>
    quietly(async () => {
      const firewall = await findCopyFirewall(linodeFirewallLabel(poolId, name));
      if (firewall !== undefined && isPools(firewall.tags)) await deleteFirewall(firewall.id);
    });

  /** Whether the server's closed firewall is on it. Akamai's answer may fail, or come before it is. */
  async function isClosed(id: number): Promise<boolean> {
    for (let looks = 1; ; looks += 1) {
      try {
        if ((await firewallsOn(id)).some((firewall) => letsNothingIn(firewall))) return true;
      } catch (error) {
        if (!(error instanceof PoolRequestError)) throw error;
      }
      if (looks === GUARD_LOOKS) return false;
      await sleep(GUARD_DELAY_MS);
    }
  }

  /** Returns a server that may stay. Any other is deleted, and what became of it is thrown. */
  async function checked(instance: LinodeInstance, name: string): Promise<LinodeInstance> {
    const said = `Akamai Cloud (Linode) created the server ${name} (id ${instance.id})`;
    let problem: string;
    let hint: string;
    const closed = await isClosed(instance.id);
    if (!closed) {
      problem = `${said}, but OpsCrew could not confirm its deny-all firewall (${linodeFirewallLabel(poolId, name)}) was attached`;
      hint = "If it comes back, look at the account's firewalls in Akamai Cloud Manager.";
    } else if (instance.backups?.enabled === true) {
      problem = `${said} with Akamai's paid backups, which the approved price doesn't have: the account has them on for every new Linode`;
      hint =
        "In Akamai Cloud Manager, open Administration > Account Settings of the pool's account and turn off automatic backups for new Linodes.";
    } else {
      return instance;
    }
    const madeAt = normalizeLinodeUtc(instance.created);
    const standing = await discard(instance.id);
    if (standing !== undefined) {
      throw new UnusableServerError(
        `${problem}, and could not delete the server either. It may still be there${closed ? "" : ", open to the internet"}, and it costs money until it is deleted. ${standing.message}`,
        {
          hint: `Delete the instance ${instance.label} (id ${instance.id}) in Akamai Cloud Manager. ${hint}`,
          madeAt,
          cause: standing,
        },
      );
    }
    await freeName(name);
    throw new UnusableServerError(`${problem}, so the server was deleted.`, { hint, madeAt });
  }

  async function create(request: CreateServerRequest): Promise<CreatedServer> {
    const { name, serverType, userData } = request;
    if (userData.length > 0) redactor.addLiteral(userData, "user-data");
    const userDataB64 = Buffer.from(userData, "utf8").toString("base64");
    if (userDataB64.length > 0) redactor.addLiteral(userDataB64, "user-data-base64");
    if (Buffer.byteLength(userDataB64, "utf8") > MAX_USER_DATA_BYTES) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `The first-boot user data for ${name} exceeds Akamai Cloud (Linode)'s ${MAX_USER_DATA_BYTES}-byte base64 limit.`,
        { hint: "Shorten the server's first-boot script or cloud-init configuration." },
      );
    }

    const asAsked = (instance: LinodeInstance) =>
      requireAsked("Akamai Cloud (Linode)", described(instance), request, location);
    const [standing] = await serversOf(name);
    if (standing?.status === DELETING) throw stillDeleting("Akamai Cloud (Linode)", name);
    // A create that was cut off, or a delete that failed, may have left it without its firewall.
    if (standing !== undefined) return asAsked(await checked(standing, name));

    const firewall = await takeFirewallLock(name);
    const label = linodeInstanceLabel(app, environment, poolId, name);
    const rootPass = `Op1!${randomBytes(24).toString("base64url")}aZ9#`;
    redactor.addLiteral(rootPass, "linode-root-pass");

    const body = {
      region: location,
      type: serverType,
      image: declaration.defaultImage,
      label,
      interface_generation: "legacy_config",
      firewall_id: firewall.id,
      backups_enabled: false,
      booted: true,
      private_ip: false,
      tags: ["managed-by:opscrew", ...appTags, poolTag, fitTag(copyTag, name)],
      authorized_keys: [publicKeyOfNobody(label)],
      root_pass: rootPass,
      metadata: { user_data: userDataB64 },
    };

    let made: LinodeInstance;
    try {
      made = await createOnce({
        create: async () => (await client.send("POST", INSTANCES, instanceSchema, { body })).data,
        find: async () => (await serversOf(name)).find(({ status }) => status !== DELETING),
        sleep,
      });
    } catch (error) {
      // Clean 4xx refusal: no server was created, so free the firewall lock immediately.
      if (isPoolRefusal(error)) await quietly(() => deleteFirewall(firewall.id));
      throw error;
    }

    return asAsked(await checked(made, name));
  }

  async function deleteAll(name: string): Promise<readonly CreatedServer[]> {
    const steps = new DeleteSteps([BUSY]);
    const standing = await serversOf(name);
    /** Those that Akamai deletes, or has no more. The list may still show them for a while. */
    const going = new Set<number>();
    for (const { id, status } of standing) {
      if (status === DELETING) {
        going.add(id);
        continue;
      }
      await steps.run(async () => {
        try {
          await client.send("DELETE", `${INSTANCES}/${id}`, z.unknown());
        } catch (error) {
          if (!isGone(error)) throw error;
        }
        going.add(id);
      });
    }
    const left = await serversOf(name);
    const staying = left.some(({ id, status }) => status !== DELETING && !going.has(id));
    if (staying && steps.problem !== undefined) throw steps.problem;
    if (!staying) {
      // Nothing deletes the firewall once the list is without the server, and it holds the name.
      await quietly(async () => {
        const firewall = await findCopyFirewall(linodeFirewallLabel(poolId, name));
        if (firewall === undefined || !isPools(firewall.tags)) return;
        const madeAt =
          firewall.created === undefined ? 0 : Date.parse(normalizeLinodeUtc(firewall.created));
        // An older server isn't the one the firewall was made for: the list may show one again that
        // is gone. With its server not seen, a create may still bring it, so it stays for a while.
        const seen = standing.some(
          ({ created }) => Date.parse(normalizeLinodeUtc(created)) >= madeAt,
        );
        if (seen || isOld(firewall.created)) await deleteFirewall(firewall.id);
      });
      await sweepFirewalls(going);
    }
    return left.map((instance) => described(instance));
  }

  /**
   * With the last server go the firewalls of creates that never brought one. One of the last quarter
   * of an hour stays, as its server may still come.
   */
  const sweepFirewalls = (going: ReadonlySet<number>) =>
    quietly(async () => {
      // The list still shows one for a while after its delete.
      if ((await servers()).some(({ id, status }) => status !== DELETING && !going.has(id))) return;
      for (const { id, tags, created } of await listWhole(client, FIREWALLS, firewallSchema)) {
        if (isPools(tags) && isOld(created)) await deleteFirewall(id);
      }
    });

  async function hourlyPrice(serverType: string): Promise<Money> {
    let region: z.infer<typeof regionSchema>;
    try {
      region = await client.read(`${REGIONS}/${encodeURIComponent(location)}`, regionSchema);
    } catch (error) {
      if (isGone(error)) {
        throw new OpsCrewError(
          "PROVIDER_ERROR",
          `Akamai Cloud (Linode) doesn't offer region ${location}.`,
          { hint: "Choose a valid Linode region that supports Metadata." },
        );
      }
      throw error;
    }
    if (!(region.capabilities ?? []).includes("Metadata")) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `Akamai Cloud (Linode) region ${location} does not support Metadata (cloud-init user_data) for servers on demand.`,
        { hint: "Choose another Linode region that supports Metadata." },
      );
    }

    const availability = await client.read(
      `${REGIONS}/${encodeURIComponent(location)}/availability`,
      availabilitySchema,
    );
    const isAvailable = availability.some(
      (row) => row.region === location && row.plan === serverType && row.available === true,
    );
    if (!isAvailable) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `Akamai Cloud (Linode) doesn't offer ${serverType} in ${location}.`,
        { hint: "It may not be offered there any more: choose another server type or location." },
      );
    }

    const type = (await listWhole(client, TYPES, typeSchema)).find((one) => one.id === serverType);
    if (type === undefined) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `Akamai Cloud (Linode) doesn't offer ${serverType} in ${location}.`,
        { hint: "It may not be offered there any more: choose another server type or location." },
      );
    }

    const regional = (type.region_prices ?? []).find((r) => r.id === location);
    // When a regional override exists (even with hourly: null), never leak the base hourly rate.
    const amount = regional !== undefined ? (regional.hourly ?? 0) : (type.price.hourly ?? 0);
    if (amount <= 0) throw unclear(`has no hourly price for ${serverType} in ${location}`);
    return { amount, currency: "USD" };
  }

  async function probe(
    provisioning: Readonly<Record<string, string | undefined>>,
  ): Promise<PoolProbeResult> {
    const ownToken = readLinodeToken(provisioning);
    if (ownToken === undefined) {
      throw new OpsCrewError(
        "CREDENTIALS_MISSING",
        `Without OpsCrew's own Akamai Cloud (Linode) token, nothing can show that the one in ${LINODE_CONTROLLER_TOKEN_ENV} is refused what is outside the pool.`,
        { hint: LINODE_TOKEN_HINT },
      );
    }
    redactor.addLiteral(ownToken, LINODE_TOKEN_ENV);
    const refuse = (reason: string): PoolProbeResult => ({
      ok: false,
      reason: redactor.redact(reason),
    });

    if (ownToken === token) {
      return refuse(
        `${LINODE_CONTROLLER_TOKEN_ENV} is the token OpsCrew itself uses (${LINODE_TOKEN_ENV}). ${FIX}`,
      );
    }

    // Confirm the pool token can list instances and firewalls (proves linodes + firewall scopes).
    const poolInstances = await listWhole(client, INSTANCES, instanceSchema);
    const poolFirewalls = await listWhole(client, FIREWALLS, firewallSchema);

    const ownClient = clientOf(ownToken, LINODE_TOKEN_HINT);
    const poolProfile = await client.read(PROFILE, profileSchema);
    const ownProfile = await ownClient.read(PROFILE, profileSchema);

    // Fail closed: require restricted === false explicitly so restricted sub-users (or a missing
    // restricted field) cannot pass as a dedicated second Akamai account (R45).
    if (poolProfile.restricted !== false) {
      return refuse(
        poolProfile.restricted === true
          ? `${LINODE_CONTROLLER_TOKEN_ENV} belongs to a restricted Akamai sub-user ("${poolProfile.username}") rather than a dedicated second Akamai account. ${FIX}`
          : `${LINODE_CONTROLLER_TOKEN_ENV} could not be confirmed as an unrestricted user of a dedicated second Akamai account. ${FIX}`,
      );
    }
    if (poolProfile.username === ownProfile.username) {
      return refuse(
        `${LINODE_CONTROLLER_TOKEN_ENV} belongs to the Akamai user "${poolProfile.username}", which OpsCrew's own token (${LINODE_TOKEN_ENV}) belongs to as well. ${FIX}`,
      );
    }

    const found = new OutsidePool();
    const isNamesake = (
      label: string | null | undefined,
      tags: readonly string[] | null | undefined,
    ) => anyPools.test(label ?? "") || appTags.every((tag) => tags?.includes(tag) === true);

    for (const instance of poolInstances) {
      if (isPools(instance.tags)) continue;
      found.add(
        { what: "Linode", id: instance.id, name: instance.label },
        isNamesake(instance.label, instance.tags),
      );
    }
    for (const firewall of poolFirewalls) {
      if (isPools(firewall.tags)) continue;
      found.add(
        { what: "firewall", id: firewall.id, name: firewall.label },
        isNamesake(firewall.label, firewall.tags),
      );
    }

    await inBatches(EXTRA_COMPUTE_KINDS, 2, async ({ what, path }) => {
      for (const item of await reached(path)) {
        found.add({ what, id: item.id, name: item.label ?? item.region });
      }
    });

    const needless = (
      await inBatches(NEEDLESS, 4, async ({ what, path }) =>
        (await readsScope(client, path)) ? [what] : [],
      )
    ).flat();

    let tried = false;
    for (const instance of await listWhole(ownClient, INSTANCES, instanceSchema)) {
      if (isPools(instance.tags)) continue;
      const path = `${INSTANCES}/${instance.id}`;
      const read = await readsOutside(client, path);
      if (read) found.add({ what: "Linode", id: instance.id, name: instance.label });
      // Confirm the outside Linode still exists (was not deleted mid-probe).
      tried = read || (await readsOutside(ownClient, path));
      if (tried) break;
    }

    const reasons: string[] = [];
    if (needless.length > 0) {
      reasons.push(
        `${LINODE_CONTROLLER_TOKEN_ENV} has more scopes than a pool needs: it also reads ${fewText(needless, MAX_NEEDLESS)}. ${FIX}`,
      );
    }
    const words = {
      token: LINODE_CONTROLLER_TOKEN_ENV,
      app,
      environment,
      poolId,
      marks: "tags or labels",
      fix: FIX,
    };
    const reason = found.reason(words);
    if (reason !== undefined) reasons.push(reason);
    if (reasons.length > 0) return refuse(reasons.join(" "));

    if (!tried) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `The Akamai Cloud (Linode) account of OpsCrew's own token has no Linode outside this pool, so nothing can show that ${LINODE_CONTROLLER_TOKEN_ENV} is refused there.`,
        {
          hint: `Servers on demand at Linode need a Linode of yours in your main account, such as the one app runs on. If there is one, set ${LINODE_TOKEN_ENV} to a token of that account.`,
        },
      );
    }
    return { ok: true };
  }

  /** Lists extra compute resources under `linodes:read_write`; returns `[]` if refused (401/403). */
  async function reached(path: string) {
    try {
      return await listWhole(client, path, extraComputeItemSchema);
    } catch (error) {
      if (isScopeRefusal(error)) return [];
      throw error;
    }
  }

  /** True when the pool token gets a 2xx for an out-of-scope product; false on 401/403. */
  async function readsScope(one: PoolClient, path: string): Promise<boolean> {
    try {
      await one.read(path, z.unknown());
      return true;
    } catch (error) {
      if (isScopeRefusal(error)) return false;
      throw error;
    }
  }

  /** True when a token reads an outside Linode; false on 403/404. */
  async function readsOutside(one: PoolClient, path: string): Promise<boolean> {
    try {
      await one.read(path, z.unknown());
      return true;
    } catch (error) {
      if (isPoolRefusal(error) && (error.status === 403 || error.status === 404)) return false;
      throw error;
    }
  }

  return {
    async list(): Promise<PoolListing> {
      client.answeredAt = undefined;
      const listed = await servers();
      const readAt = client.answeredAt as string | undefined;
      const resources = await inBatches(listed, 4, async (instance) =>
        described(instance, await isGuarded(instance)),
      );
      return { resources, ...(readAt !== undefined && { readAt }) };
    },
    create,
    delete: deleteAll,
    hourlyPrice,
    probe,
  };
}

/** Whether a firewall drops everything that comes in, and lets out what a server sends. */
function dropsInbound({ rules }: LinodeFirewall): boolean {
  return (
    rules?.inbound_policy === "DROP" &&
    rules.outbound_policy === "ACCEPT" &&
    (rules.inbound ?? []).length === 0
  );
}

/** Whether a firewall is on and drops everything that comes in. */
const letsNothingIn = (firewall: LinodeFirewall) =>
  firewall.status === "enabled" && dropsInbound(firewall);

/** Truncates `<prefix><value>` to Akamai's 50-character tag limit. */
function fitTag(prefix: string, value: string): string {
  return `${prefix}${value}`.slice(0, 50);
}

/** True when `ip` is a public (non-RFC1918, non-loopback, non-link-local, non-CGNAT) IPv4. */
function isPublicIpv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a = 0, b = 0] = parts;
  if (a === 10 || a === 127 || a === 0) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 169 && b === 254) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  return true;
}

/** Reads every page of an Akamai Cloud (Linode) API v4 paginated list. */
async function listWhole<T>(
  client: PoolClient,
  path: string,
  item: z.ZodType<T>,
  query: Record<string, string> = {},
): Promise<T[]> {
  const schema = z.object({
    data: z.array(item),
    page: z.number().int().min(1),
    pages: z.number().int().min(0),
  });
  const out: T[] = [];
  for (let page = 1; ; page += 1) {
    const result = await client.read(path, schema, {
      ...query,
      page: String(page),
      page_size: String(PAGE_SIZE),
    });
    if (result.page !== page) {
      throw unclear(`returned page ${result.page} when page ${page} of GET ${path} was asked for`);
    }
    out.push(...result.data);
    if (result.pages === 0 || page >= result.pages) return out;
    if (page >= MAX_PAGES) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `Akamai Cloud (Linode) pagination reached the limit of ${MAX_PAGES} pages (of ${result.pages}) for GET ${path}; refusing to return an incomplete list.`,
        { hint: "Check the pool's Akamai account for unexpected resources." },
      );
    }
  }
}

const unclear = (what: string) =>
  new OpsCrewError(
    "PROVIDER_ERROR",
    `Akamai Cloud (Linode)'s answer can't be relied on: it ${what}.`,
    { hint: changedApiHint("Akamai Cloud (Linode)") },
  );

/** Token lacks scope (401 or 403). */
function isScopeRefusal(error: unknown): boolean {
  return isPoolRefusal(error) && (error.status === 401 || error.status === 403);
}

/** Resource does not exist (404). */
function isGone(error: unknown): boolean {
  return isPoolRefusal(error) && error.status === 404;
}

/** Akamai Cloud (Linode) API v4 error envelope: `{ errors: [{ reason, field? }] }`. */
function readError(body: unknown): PoolRefusalWords {
  const envelope = z.object({
    errors: z
      .array(z.object({ reason: z.string(), field: z.string().optional() }))
      .min(1)
      .optional(),
  });
  const errors = envelope.safeParse(body).data?.errors;
  if (errors === undefined) return {};
  const message = errors.map((e) => (e.field ? `${e.field}: ${e.reason}` : e.reason)).join("; ");
  const busy = /\b(busy|cloning|provisioning|restoring|locked|in progress|currently being)\b/i.test(
    message,
  );
  return { code: busy ? BUSY : undefined, message };
}
