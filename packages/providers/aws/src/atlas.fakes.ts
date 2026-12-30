/**
 * An in-memory MongoDB Atlas for tests (feature 114), driven through its Admin API v2 as the real
 * connector calls it. It holds to what Atlas documents and to what a mock forgets: users belong to
 * the project and open every cluster unless they have a scope, and can't sign in while a change is
 * pending; names and tags have rules; a copy gets its private address after it is ready; a snapshot
 * and a temporary user expire. Two things Atlas's documentation leaves open are taken as the worse
 * one here: a user's scope can't name a cluster that isn't there, and a region whose first cluster
 * was made without a network container has Atlas's own from then on, so that no other can be made.
 *
 * Sources, read 2026-12-30: https://www.mongodb.com/docs/atlas/reference/atlas-limits/ (names),
 * .../docs/atlas/tags/ (tags), .../docs/atlas/reference/amazon-aws/ (disks), and the Admin API's
 * reference for `databaseUsers`, `clusters/{name}/status` and `backup/*`.
 */

/** The largest disk of each tier at AWS, in GB, copied here so that the connector's own is checked. */
const TIER_DISKS: Readonly<Record<string, number>> = {
  ...{ M10: 128, M20: 255, M30: 512, M40: 1024 },
  ...{ M50: 4096, M60: 4096, M80: 4096, M140: 4096, M200: 4096, M300: 4096 },
};
const CLUSTER_NAME = /^([a-zA-Z0-9]([a-zA-Z0-9-]){0,21}(?<!-)([\w]{0,42}))$/;
const TAG = /^[A-Za-z0-9 ;@_.+-]{1,255}$/;
const DAY_MS = 86_400_000;

export interface FakeAtlasCluster {
  readonly name: string;
  readonly tier: string;
  readonly diskGb: number;
  readonly region: string;
  readonly version: string;
  readonly tags: Record<string, string>;
  protected: boolean;
  /** The polls left until it is ready, and until it has its private address after that. */
  creating: number;
  private: number;
  deleting?: number;
  /** What its database holds: any text, which a restore copies. */
  data: string;
  /** The restore state that OpsCrew's data task keeps in the database, as `<run> <at>`. */
  state?: string;
}
export interface FakeAtlasUser {
  readonly username: string;
  readonly databaseName: string;
  readonly awsIAMType: string;
  password?: string;
  roles: readonly { readonly roleName: string; readonly databaseName: string }[];
  scopes: readonly { readonly name: string; readonly type: string }[];
  deleteAfterDate?: string;
  description?: string;
  labels?: readonly { readonly key: string; readonly value: string }[];
}
export interface FakeAtlasSnapshot {
  readonly id: string;
  readonly description?: string;
  readonly snapshotType: "scheduled" | "onDemand";
  readonly createdAt: string;
  expiresAt: string;
  readonly data: string;
  readonly state?: string;
  pending: number;
}
export interface FakeAtlasSchedule {
  readonly restoreWindowDays: number;
  readonly policies: readonly {
    readonly policyItems: readonly {
      readonly frequencyType: string;
      readonly frequencyInterval: number;
      readonly retentionUnit: string;
      readonly retentionValue: number;
    }[];
  }[];
}

interface Request {
  readonly method: string;
  /** The path after `/api/atlas/v2`. */
  readonly path: string;
  readonly body?: Record<string, unknown>;
}

/** An answer of Atlas that a test forces. */
type Forced = { readonly status: number; readonly body: string } | undefined;

/** The part of a run of the data task that signs in to a database. */
interface DataTaskVariables {
  readonly variables: Readonly<Record<string, string>>;
  readonly password: string;
  readonly run: string;
}

export interface FakeAtlasOptions {
  readonly projectId?: string;
  readonly now?: () => Date;
  /** What a test forces Atlas to answer. */
  readonly failOn?: (request: Request) => Forced;
  /** The cluster never gets an address of its own that the app's network reaches. */
  readonly noPrivateAddress?: boolean;
  readonly restoreNeverFinishes?: boolean;
  /** How the app's network reaches the clusters. */
  readonly network?: "peering" | "privatelink";
}

class Refused extends Error {
  constructor(
    readonly status: number,
    readonly errorCode: string,
    detail: string,
  ) {
    super(detail);
  }
}

/** Creates the fake; its `fetch` is what the connector gets, and the rest is what a test looks at. */
export function createFakeAtlas(options: FakeAtlasOptions = {}) {
  const projectId = options.projectId ?? "65a1b2c3d4e5f60718293a4b";
  const now = options.now ?? (() => new Date());
  const clusters = new Map<string, FakeAtlasCluster>();
  const users = new Map<string, FakeAtlasUser>();
  const snapshots = new Map<string, FakeAtlasSnapshot[]>();
  const schedules = new Map<string, FakeAtlasSchedule>();
  const jobs = new Map<
    string,
    { source: string; target: string; left: number; take: () => void }
  >();
  const requests: Request[] = [];
  /** Every cluster that was ever made here, as a bill would show it. */
  const made: string[] = [];
  /** The clusters that Atlas changes just now, which go on working. */
  const updating = new Set<string>();
  /** The address block of each region's network container: a project has one for each. */
  const containers = new Map<string, string>();
  /** The logins that a change is on its way for, with the polls left until the clusters have it. */
  const pending = new Map<string, number>();
  let count = 0;
  const id = (prefix: string) =>
    `${prefix}${(++count).toString(16).padStart(24 - prefix.length, "0")}`;

  const cluster = (name: string): FakeAtlasCluster => {
    const found = clusters.get(name);
    if (found === undefined || (found.deleting ?? 1) <= 0) {
      throw new Refused(404, "CLUSTER_NOT_FOUND", `No cluster named ${name} exists in the group.`);
    }
    return found;
  };
  const stateOf = (one: FakeAtlasCluster) =>
    one.deleting !== undefined ? "DELETING" : one.creating > 0 ? "CREATING" : "IDLE";
  const hosts = ({ name }: Pick<FakeAtlasCluster, "name">) => {
    const base = name.toLowerCase();
    return {
      public: `${base}.abc12.mongodb.net`,
      private: `${base}-${options.network === "privatelink" ? "pl-0" : "pri"}.abc12.mongodb.net`,
    };
  };
  const hasPrivate = (one: FakeAtlasCluster) =>
    stateOf(one) === "IDLE" && one.private <= 0 && options.noPrivateAddress !== true;
  const shown = (one: FakeAtlasCluster) => {
    const at = hosts(one);
    const privately = `mongodb+srv://${at.private}`;
    return {
      name: one.name,
      stateName: stateOf(one) === "IDLE" && updating.has(one.name) ? "UPDATING" : stateOf(one),
      mongoDBVersion: one.version,
      clusterType: "REPLICASET",
      backupEnabled: schedules.has(one.name),
      terminationProtectionEnabled: one.protected,
      tags: Object.entries(one.tags).map(([key, value]) => ({ key, value })),
      connectionStrings:
        stateOf(one) === "CREATING"
          ? {}
          : {
              standardSrv: `mongodb+srv://${at.public}`,
              ...(!hasPrivate(one)
                ? {}
                : options.network === "privatelink"
                  ? { privateEndpoint: [{ srvConnectionString: privately }] }
                  : { privateSrv: privately }),
            },
      replicationSpecs: [
        {
          regionConfigs: [
            {
              providerName: "AWS",
              regionName: one.region,
              electableSpecs: { instanceSize: one.tier, diskSizeGB: one.diskGb, nodeCount: 3 },
            },
          ],
        },
      ],
    };
  };
  /** Each look at a cluster is a moment later. */
  const later = (one: FakeAtlasCluster) => {
    if (one.deleting !== undefined) one.deleting -= 1;
    else if (one.creating > 0) one.creating -= 1;
    else if (one.private > 0) one.private -= 1;
  };

  const add = (input: {
    readonly name: string;
    readonly tier?: string;
    readonly diskGb?: number;
    readonly region?: string;
    readonly version?: string;
    readonly tags?: Record<string, string>;
    readonly protected?: boolean;
    readonly data?: string;
    /** Whether it still has to be made. */
    readonly creating?: boolean;
  }): FakeAtlasCluster => {
    const { name, tier = "M10", diskGb = 10, tags = {} } = input;
    if (name.length > 64 || !CLUSTER_NAME.test(name)) {
      throw new Refused(400, "INVALID_ATTRIBUTE", `The cluster name ${name} is invalid.`);
    }
    const short = (one: string) => one.slice(0, 23).toLowerCase();
    if ([...clusters.keys()].some((other) => short(other) === short(name))) {
      throw new Refused(400, "DUPLICATE_CLUSTER_NAME", `${name} isn't unique in 23 characters.`);
    }
    for (const [key, value] of Object.entries(tags)) {
      if (!TAG.test(key) || !TAG.test(value)) {
        throw new Refused(400, "INVALID_RESOURCE_TAG", `The tag ${key}=${value} is invalid.`);
      }
    }
    const largest = TIER_DISKS[tier];
    if (largest === undefined || diskGb < 10 || diskGb > largest) {
      throw new Refused(400, "DISK_SIZE_GB_INVALID", `${tier} can't have a disk of ${diskGb} GB.`);
    }
    const one: FakeAtlasCluster = {
      ...{ name, tier, diskGb, tags },
      region: input.region ?? "US_EAST_1",
      version: input.version ?? "8.0.4",
      protected: input.protected ?? false,
      creating: input.creating === true ? 2 : 0,
      private: input.creating === true ? 2 : 0,
      data: input.data ?? "",
    };
    clusters.set(name, one);
    if (!containers.has(one.region)) containers.set(one.region, "192.168.248.0/21");
    made.push(name);
    return one;
  };

  /** Makes the network container of `region`, which peering connects. */
  const addContainer = (region: string, block: string) => {
    if (containers.has(region)) {
      throw new Refused(409, "CONTAINER_ALREADY_EXISTS", `${region} has a container already.`);
    }
    containers.set(region, block);
  };

  const userOf = (body: Record<string, unknown>, old?: FakeAtlasUser): FakeAtlasUser => {
    for (const { name, type } of (body.scopes as FakeAtlasUser["scopes"] | undefined) ?? []) {
      if (type === "CLUSTER") cluster(name);
    }
    const until = body.deleteAfterDate as string | undefined;
    if (until !== undefined) {
      const left = Date.parse(until) - now().getTime();
      if (!(left > 0 && left <= 7 * DAY_MS)) {
        throw new Refused(400, "INVALID_DELETE_AFTER_DATE", "It must be within one week.");
      }
    }
    const password = body.password as string | undefined;
    if (password !== undefined && password.length < 8) {
      throw new Refused(400, "PASSWORD_TOO_SHORT", "The password is too short.");
    }
    if (((body.description as string | undefined) ?? "").length > 100) {
      throw new Refused(400, "INVALID_ATTRIBUTE", "The description is too long.");
    }
    return {
      username: old?.username ?? String(body.username),
      databaseName: old?.databaseName ?? String(body.databaseName),
      awsIAMType: String(body.awsIAMType ?? old?.awsIAMType ?? "NONE"),
      roles: (body.roles as FakeAtlasUser["roles"] | undefined) ?? old?.roles ?? [],
      scopes: (body.scopes as FakeAtlasUser["scopes"] | undefined) ?? old?.scopes ?? [],
      ...((password ?? old?.password) === undefined ? {} : { password: password ?? old?.password }),
      ...((until ?? old?.deleteAfterDate) === undefined
        ? {}
        : { deleteAfterDate: until ?? old?.deleteAfterDate }),
      ...((body.description ?? old?.description) === undefined
        ? {}
        : { description: String(body.description ?? old?.description) }),
      labels: (body.labels as FakeAtlasUser["labels"] | undefined) ?? old?.labels ?? [],
    } as FakeAtlasUser;
  };
  const dropExpired = () => {
    const at = now().getTime();
    for (const [name, { deleteAfterDate: until }] of users) {
      if (until !== undefined && Date.parse(until) <= at) users.delete(name);
    }
    for (const [name, list] of snapshots) {
      snapshots.set(
        name,
        list.filter(({ expiresAt }) => Date.parse(expiresAt) > at),
      );
    }
  };
  const snapshotShown = (one: FakeAtlasSnapshot) => ({
    id: one.id,
    description: one.description ?? "",
    snapshotType: one.snapshotType,
    createdAt: one.createdAt,
    expiresAt: one.expiresAt,
    status: one.pending > 0 ? "inProgress" : "completed",
    storageSizeBytes: 2 * 1024 ** 3,
  });
  const addSnapshot = (
    name: string,
    input: Partial<Omit<FakeAtlasSnapshot, "data">> & { readonly keepsDays?: number } = {},
  ): FakeAtlasSnapshot => {
    const { data, state } = cluster(name);
    const createdAt = input.createdAt ?? now().toISOString();
    const one: FakeAtlasSnapshot = {
      id: input.id ?? id("5a"),
      ...(input.description === undefined ? {} : { description: input.description }),
      snapshotType: input.snapshotType ?? "scheduled",
      createdAt,
      expiresAt:
        input.expiresAt ??
        new Date(Date.parse(createdAt) + (input.keepsDays ?? 7) * DAY_MS).toISOString(),
      data,
      ...(state === undefined ? {} : { state }),
      pending: input.pending ?? 0,
    };
    snapshots.set(name, [one, ...(snapshots.get(name) ?? [])]);
    return one;
  };

  /** Restores into `target` once the job is done. */
  const restore = (source: string, body: Record<string, unknown>) => {
    const target = cluster(String(body.targetClusterName));
    if (body.targetGroupId !== projectId) throw new Refused(404, "GROUP_NOT_FOUND", "No group.");
    if (stateOf(target) !== "IDLE") {
      throw new Refused(409, "CLUSTER_NOT_READY", `${target.name} isn't ready.`);
    }
    if (target.diskGb < cluster(source).diskGb) {
      throw new Refused(400, "TARGET_DISK_TOO_SMALL", "The target's disk is smaller.");
    }
    let held: Pick<FakeAtlasSnapshot, "data" | "state">;
    if (body.deliveryType === "pointInTime") {
      const since = now().getTime() - Number(body.pointInTimeUTCSeconds) * 1000;
      const days = schedules.get(source)?.restoreWindowDays ?? 0;
      if (since < 0 || since > days * DAY_MS) {
        throw new Refused(400, "POINT_IN_TIME_OUT_OF_WINDOW", `The window is ${days} days.`);
      }
      held = { ...cluster(source) };
    } else {
      const found = (snapshots.get(source) ?? []).find((one) => one.id === body.snapshotId);
      if (found === undefined || found.pending > 0) {
        throw new Refused(404, "SNAPSHOT_NOT_FOUND", "There is no such finished snapshot.");
      }
      held = found;
    }
    const job = id("9b");
    jobs.set(job, {
      ...{ source, target: target.name, left: options.restoreNeverFinishes === true ? 1e9 : 2 },
      take: () => {
        target.data = held.data;
        if (held.state === undefined) delete target.state;
        else target.state = held.state;
      },
    });
    return { id: job, deliveryType: body.deliveryType, targetClusterName: target.name };
  };

  const answer = (request: Request): { status: number; data?: unknown } => {
    const { method, path, body = {} } = request;
    dropExpired();
    const parts = path.split("/").slice(1).map(decodeURIComponent);
    if (parts[0] !== "groups" || parts[1] !== projectId) {
      throw new Refused(404, "GROUP_NOT_FOUND", `No group with ID ${parts[1]} exists.`);
    }
    const [, , what, first = "", second = "", third = "", fourth = ""] = parts;
    if (what === "databaseUsers") {
      if (method === "GET" && first === "")
        return {
          status: 200,
          data: { results: [...users.values()].map(({ password: _hidden, ...one }) => one) },
        };
      if (method === "POST") {
        const one = userOf(body);
        if (users.has(one.username)) throw new Refused(409, "USER_ALREADY_EXISTS", "It exists.");
        users.set(one.username, one);
        pending.set(one.username, 2);
        return { status: 201, data: { username: one.username } };
      }
      const old = users.get(second);
      if (old === undefined || old.databaseName !== first) {
        throw new Refused(404, "USERNAME_NOT_FOUND", `No user ${second} exists.`);
      }
      pending.set(second, 2);
      if (method === "DELETE") {
        users.delete(second);
        return { status: 204 };
      }
      users.set(second, userOf(body, old));
      return { status: 200, data: { username: second } };
    }
    if (what !== "clusters") throw new Refused(404, "RESOURCE_NOT_FOUND", path);
    if (first === "") {
      if (method === "GET") {
        const there = [...clusters.values()].filter((one) => {
          later(one);
          if ((one.deleting ?? 1) > 0) return true;
          clusters.delete(one.name);
          return false;
        });
        return { status: 200, data: { results: there.map(shown) } };
      }
      const [spec] = body.replicationSpecs as { regionConfigs: Record<string, unknown>[] }[];
      const config = spec?.regionConfigs[0] ?? {};
      const size = config.electableSpecs as { instanceSize: string; diskSizeGB: number };
      const one = add({
        name: String(body.name),
        tier: size.instanceSize,
        diskGb: size.diskSizeGB,
        region: String(config.regionName),
        version: `${String(body.mongoDBMajorVersion)}.4`,
        tags: Object.fromEntries(
          ((body.tags as { key: string; value: string }[] | undefined) ?? []).map((tag) => [
            tag.key,
            tag.value,
          ]),
        ),
        creating: true,
      });
      return { status: 201, data: shown(one) };
    }
    const one = cluster(first);
    if (second === "") {
      if (method === "GET") {
        later(one);
        return { status: 200, data: shown(cluster(first)) };
      }
      if (method === "PATCH") {
        if (typeof body.terminationProtectionEnabled === "boolean") {
          one.protected = body.terminationProtectionEnabled;
        }
        return { status: 200, data: shown(one) };
      }
      if (one.protected) {
        throw new Refused(
          400,
          "CANNOT_TERMINATE_CLUSTER_WHEN_TERMINATION_PROTECTION_ENABLED",
          "Termination protection is on.",
        );
      }
      if (stateOf(one) === "CREATING") throw new Refused(409, "CLUSTER_NOT_READY", "Not ready.");
      one.deleting = 2;
      return { status: 202 };
    }
    if (second === "status") {
      for (const [name, left] of pending) {
        if (left > 1) pending.set(name, left - 1);
        else pending.delete(name);
      }
      return { status: 200, data: { changeStatus: pending.size > 0 ? "PENDING" : "APPLIED" } };
    }
    if (second === "backup" && third === "schedule") {
      const schedule = schedules.get(first);
      if (schedule === undefined) throw new Refused(404, "BACKUP_NOT_ENABLED", "No backups.");
      return { status: 200, data: { clusterName: first, ...schedule } };
    }
    if (second === "backup" && third === "snapshots") {
      const list = snapshots.get(first) ?? [];
      if (method === "GET") {
        const data = { results: list.map(snapshotShown) };
        for (const each of list) if (each.pending > 0) each.pending -= 1;
        return { status: 200, data };
      }
      if (method === "POST") {
        const keepsDays = Number(body.retentionInDays);
        if (!Number.isInteger(keepsDays) || keepsDays < 1) {
          throw new Refused(400, "INVALID_ATTRIBUTE", "retentionInDays must be at least 1.");
        }
        const taken = addSnapshot(first, {
          description: String(body.description ?? ""),
          snapshotType: "onDemand",
          keepsDays,
          pending: 1,
        });
        return { status: 200, data: { ...snapshotShown(taken), status: "queued" } };
      }
      if (!list.some((each) => each.id === fourth)) throw new Refused(404, "NOT_FOUND", "None.");
      snapshots.set(
        first,
        list.filter((each) => each.id !== fourth),
      );
      return { status: 204 };
    }
    if (second === "backup" && third === "restoreJobs") {
      if (method === "POST") return { status: 200, data: restore(first, body) };
      const job = jobs.get(fourth);
      if (job === undefined || job.source !== first) throw new Refused(404, "NOT_FOUND", "None.");
      job.left -= 1;
      if (job.left > 0) return { status: 200, data: { id: fourth } };
      job.take();
      return { status: 200, data: { id: fourth, finishedAt: now().toISOString() } };
    }
    throw new Refused(404, "RESOURCE_NOT_FOUND", path);
  };

  const fetch = async (url: unknown, init?: { method?: string; body?: unknown }) => {
    const { pathname } = new URL(String(url));
    const json = (status: number, data: unknown) =>
      new Response(data === undefined ? null : JSON.stringify(data), { status });
    if (pathname === "/api/oauth/token") {
      return json(200, { access_token: "in-memory-atlas", expires_in: 3600, token_type: "Bearer" });
    }
    const method = init?.method ?? "GET";
    const request: Request = {
      method,
      path: pathname.replace(/^\/api\/atlas\/v2/, ""),
      ...(typeof init?.body === "string" ? { body: JSON.parse(init.body) } : {}),
    };
    requests.push(request);
    const forced = options.failOn?.(request);
    if (forced !== undefined) return new Response(forced.body, { status: forced.status });
    try {
      const { status, data } = answer(request);
      return json(status, data);
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      const { status, errorCode, message: detail } = error;
      return json(status, { error: status, errorCode, detail });
    }
  };

  /** The cluster that answers at `host`, as the app's network finds it, for a login that opens it. */
  const signIn = (host: string, user: string, password: string): FakeAtlasCluster | string => {
    dropExpired();
    const at = [...clusters.values()].find((one) => hosts(one).private === host && hasPrivate(one));
    if (at === undefined) return "unreachable";
    const login = users.get(user);
    const opens =
      login !== undefined &&
      !pending.has(user) &&
      login.awsIAMType === "NONE" &&
      login.password === password &&
      (login.scopes.length === 0 ||
        login.scopes.some(({ name, type }) => type === "CLUSTER" && name === at.name));
    return opens ? at : "login";
  };

  /** OpsCrew's data task on these clusters: what its program for Atlas prints for a run. */
  const dataTask = ({ variables: v, password, run }: DataTaskVariables): { lines: string[] } => {
    const job = v.DATA_JOB ?? "";
    const say = (...lines: string[]) => ({ lines: lines.map((line) => `opscrew-data ${line}`) });
    const failed = (step: string, reason: string) =>
      say(`failed job=${job} step=${step} reason=${reason} app=in`);
    const live = signIn(v.DATA_HOST ?? "", v.DATA_USER ?? "", password);
    if (typeof live === "string") return failed("look", live);
    const rows = (data: string) => `tables=${data === "" ? 0 : 1} rows=${data.length}`;
    const [who = "-", at = ""] = live.state?.split(" ") ?? [];
    switch (job) {
      case "look": {
        const found =
          at === "emptied"
            ? "at=part app=in back=no free=yes"
            : at === "ready"
              ? "at=loaded app=in back=no free=no"
              : // As the data task of another database says it: at Atlas nothing closes the app out.
                at === "closed"
                ? "at=- app=out back=yes free=yes"
                : "at=- app=in back=yes free=yes";
        return say(`done job=look run=${who} ${found} bytes=${live.data.length} others=0`);
      }
      case "check":
        return say(
          `count of=live database=app ${rows(live.data)}`,
          `done job=check databases=1 ${rows(live.data)}`,
        );
      case "copy": {
        const source = signIn(v.DATA_SOURCE_HOST ?? "", v.DATA_USER ?? "", password);
        if (typeof source === "string") return failed("source", source);
        live.data = source.data;
        live.state = `${run} ready`;
        return say(
          `count of=source ${rows(source.data)} bytes=${source.data.length}`,
          `count of=live ${rows(live.data)}`,
          `done job=copy ${rows(live.data)}`,
        );
      }
      case "finish":
        delete live.state;
        return say("done job=finish");
      default:
        if (at === "closed") delete live.state;
        return at === "" || at === "closed"
          ? say("done job=undo back=no")
          : failed("undo", "no-way-back");
    }
  };

  return {
    ...{ projectId, clusters, users, snapshots, schedules, requests, made, fetch },
    ...{ updating, containers, addContainer, add, addSnapshot, dataTask, hosts, signIn },
  };
}

export type FakeAtlas = ReturnType<typeof createFakeAtlas>;
