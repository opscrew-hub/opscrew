/**
 * The servers a controller may create and delete at a provider (feature 100, T10018; ADR 0042,
 * amendment of 2026-12-23, points 5, 7 and 13).
 *
 * A pool belongs to one app and one environment, and has a credential of its own that reaches
 * nothing else. The provider's list is the only record of what exists: nothing here remembers a
 * server between two calls, and each call can be made again after a lost answer.
 *
 * **A pool's mark is its own id** (`specs/100-worker-autoscaling/plan.md`, point 13). The user may
 * have another project with an app of the same name and environment, so names and the app's labels
 * never prove that OpsCrew made a server. Everything the pool makes carries the id, and only what
 * carries it is listed, used or deleted. A provider puts the app's and the environment's names next
 * to it where it can, for people and so that `probe` can say whose servers it found.
 *
 * **What each provider needs from this contract.**
 *
 * - **Hetzner Cloud**
 *   - Credential: one token, which Hetzner binds to one project. No project id.
 *   - Mark: the id in a label (`opscrew-pool-id`), on the server and its address.
 *   - Comes with a server: a primary IPv4, a resource of its own that is billed apart and can
 *     outlive the server; its disk is part of it.
 *   - Price: `GET /pricing`. A started hour is billed whole.
 *   - Gone: both are off the list.
 * - **Scaleway**
 *   - Credential: a secret key and the pool's project id, which each create names.
 *   - Mark: the id in a tag, on the server and its disk.
 *   - Comes with a server: a local disk, a volume of its own that outlives only a server that never
 *     ran, and a dynamic address that goes with it. The first boot is a second call before the first
 *     start. Names aren't unique, so nothing is started before another look at the list.
 *   - Price: the public product catalogue. A started hour is billed whole.
 *   - Gone: `terminate`, then both are off the list.
 * - **OVHcloud Public Cloud**
 *   - Credential: a service account's id and secret, and the project id.
 *   - Mark: the id as a part of the names of the server and of its SSH key: servers have no tags.
 *   - Comes with a server: an SSH key of its name. OVHcloud gives a key's name once, so a second
 *     create of the server stops there. Address and disk are part of the server.
 *   - Price: the public catalogue. Billed by the second.
 *   - Gone: `DELETING`, then off the list.
 * - **DigitalOcean**
 *   - Credential: one token, of a team that has only the pool. No project id.
 *   - Mark: the id in a tag, and as a part of the server's name: the tags come after the server.
 *   - Comes with a server: an SSH key that follows from its name. A second create of the server finds
 *     the key and stops there. Address and disk are part of the server.
 *   - Price: `GET /v2/sizes`. Billed by the second.
 *   - Gone: off the list.
 * - **Linode (Akamai Cloud)**
 *   - Credential: one Personal Access Token, of a second Akamai account that has only the pool,
 *     with only Linodes (Read/Write) and Firewalls (Read/Write). No project id.
 *   - Mark: the id in a tag (`opscrew-pool-id:<poolId>`), on the Linode and its Cloud Firewall.
 *   - Comes with a server: a per-copy deny-all Cloud Firewall whose unique label acts as the create
 *     lock. Address and disk are part of the Linode.
 *   - Price: `GET /v4/linode/types` (with regional overrides). A started hour is billed whole.
 *   - Gone: off the list, and its firewall deleted.
 *
 * **No pool**, since the documentation doesn't rule out that the credential makes itself more access
 * (point 13):
 *
 * - **UpCloud**: a sub-account's token would be held to the pool, but a sub-account may modify its
 *   own details, its rights among them (https://developers.upcloud.com/1.3/3-accounts/).
 * - **IONOS Cloud**: a sub-user's token would be held to one data centre, but any token can make
 *   more tokens of its user, which stay valid when the first one is deleted
 *   (https://docs.ionos.com/cloud/api-reference/security/authentication/tokens/create-new-tokens).
 *
 * So the contract holds: several credential values by name, an id the package puts where its
 * provider has room for it, addresses and disks as resources of their own, a create of several calls
 * that a second one finishes, a delete of several steps, and a provider without a price. How hours
 * are billed is the definition's `offering.billing`.
 */
import type { Money } from "./common";
import type { ProviderConnectorDeps } from "./provider";

/** Whose pool it is, where its servers are, and what may be injected. */
export interface ServerPoolOptions extends Omit<ProviderConnectorDeps, "env"> {
  /**
   * The pool's own credential by variable name: those its provider's `controllerToken.envVars`
   * declares. Never OpsCrew's own credential. Other names are ignored.
   */
  credentials: Readonly<Record<string, string | undefined>>;
  app: string;
  environment: string;
  /**
   * The pool's own id: 12 random characters of `0-9a-f`, made by the first `provision` and the same
   * for as long as the pool exists. They are few enough to be a part of a name. The app's and the
   * environment's names never replace it: without the id, nothing is the pool's.
   */
  poolId: string;
  /** The provider's own name of the location, as `scaling.pool.location` has it. */
  location: string;
}

/** A server of the pool, as the provider lists it. */
export interface CreatedServer {
  kind: "server";
  /** The provider's id. */
  id: string;
  /** The copy it is for, as the plan names it (`web-2`), not the provider's name of the server. */
  name: string;
  serverType: string;
  location: string;
  /** When the provider says it was made (ISO 8601): its billed hours count from here. */
  createdAt: string;
  /** Whether the provider is done making it and has started it. The first boot may still run. */
  ready: boolean;
  /**
   * Set on one that must not be given a copy, such as one that costs more than was approved: it
   * then counts as not `ready`. One that has a copy already keeps it.
   */
  unfit?: true;
  /** Its public IPv4 address, once it has one. */
  ipv4?: string;
}

/** An address or a disk that the provider lists, and bills, apart from its server. */
export interface CreatedAddition {
  kind: "address" | "disk";
  id: string;
  /** The copy it was made for. Its server may be gone, or never have been made. */
  name: string;
}

export type PoolResource = CreatedServer | CreatedAddition;

/** Everything of the pool at the provider. */
export interface PoolListing {
  resources: readonly PoolResource[];
  /**
   * The provider's own clock when it answered (ISO 8601), to compare with `createdAt`, since the
   * clock of the computer that asks may be wrong. Absent when the provider didn't say.
   */
  readAt?: string;
}

/** A server to create. */
export interface CreateServerRequest {
  /** The copy's name in the plan. */
  name: string;
  serverType: string;
  /** What the server runs at its first boot. It holds the copy's private key: never log it. */
  userData: string;
}

/** Whether the pool's credential reaches the pool and nothing else. */
export type PoolProbeResult =
  | { ok: true }
  /** `reason` is plain English for the user, and holds no secret. */
  | { ok: false; reason: string };

/** The calls a controller makes with the pool's credential. */
export interface ServerPoolApi {
  /**
   * Everything that carries the pool's id, from every page, and nothing else.
   * @throws OpsCrewError when any of it can't be read. A list is never partly read.
   */
  list(): Promise<PoolListing>;
  /**
   * Makes the server, or finishes and returns the one that has the name already, so it is safe to
   * call again. After a lost answer it looks for what it made, by the pool's id, instead of making
   * a second. It doesn't wait until the server is `ready`: the list says that.
   *
   * When the provider refuses the server, the address made for it may stay. The list shows it, the
   * next create uses it, `delete` removes it, and it costs at most what the slot was approved for.
   * @throws OpsCrewError when no server was made, or none could be found after a lost answer (the
   * list then shows what is left), when the pool's server of that name is of another type or in
   * another location, and when something without the pool's id has the name at the provider.
   */
  create(request: CreateServerRequest): Promise<CreatedServer>;
  /**
   * Deletes what the pool has under this name, server, address and disks, as far as the provider
   * lets it now, and returns what the list still shows of it. It is deleted only when that is
   * empty: until then, call again. What lacks the pool's id is never touched, whatever its name and
   * its other labels.
   */
  delete(name: string): Promise<readonly PoolResource[]>;
  /**
   * What an hour of such a server costs in the pool's location, with its address and its disk,
   * before VAT and in the provider's currency. Undefined only at a provider whose API has no
   * prices.
   * @throws OpsCrewError when the provider has prices and this one can't be read.
   */
  hourlyPrice(serverType: string): Promise<Money | undefined>;
  /**
   * Checks, without changing anything, that the credential reaches the pool and nothing else
   * (point 13). `provisioning` holds OpsCrew's own credentials by variable name: with them it looks
   * for a server outside the pool, which the pool's credential must be refused.
   *
   * Outside the pool is all that lacks its id. `reason` names each such thing with its id at the
   * provider, and says which have this app's name and environment: another project's, or those of an
   * earlier pool of this app whose id is lost. The user may have to find and delete them there.
   * @throws OpsCrewError for any answer it doesn't expect. An install stops then too.
   */
  probe(provisioning: Readonly<Record<string, string | undefined>>): Promise<PoolProbeResult>;
}
